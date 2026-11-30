import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { localOf, repoOf } from "../providers/hub/locals.ts";
import { sha256 } from "../providers/hub/sha256.ts";
import { chosen, installName, labelOf, runtimeSteps, serverArgs, serverEnv, tierModel } from "../providers/mlx/index.ts";
import { type Listed, stopAll } from "./host.ts";
import { FakeHost, configOf, failed, shipped } from "./provider.ts";

const MAC = { os: "macos", arch: "aarch64" };
const SHA = "a".repeat(64);
const weights = (rfilename: string, size: number) => ({ rfilename, size, lfs: { size, sha256: SHA, pointerSize: 134 } });
const small = (rfilename: string) => ({ rfilename, size: 10 });
const two = { siblings: [small("README.md"), ...["M-12GB", "M-16GB"].flatMap((folder) => [small(`${folder}/config.json`), small(`${folder}/run.py`), weights(`${folder}/model.safetensors`, 9)])] };
const file = (name: string) => ({ name, size: 1, sha256: SHA });
const item = (name: string, state: string, more: Partial<Listed> = {}): Listed => ({ name, state, received: 0, total: null, files: [], ...more }) as Listed;

const started: any[] = [];

afterAll(() => {
  for (const provider of started) stopAll(provider.state);
});

function signing(model: string, more: [number, unknown][]) {
  const code = { device_code: "dc", user_code: "AB", verification_uri_complete: "https://huggingface.co/device?user_code=AB", interval: 5, expires_in: 900 };
  const granted = { access_token: "at", refresh_token: "rt", expires_in: 3600, token_type: "bearer" };
  return new FakeHost({ replies: [[200, code], [200, granted], [200, { name: "ana" }], ...more], fields: { model } });
}

describe("mlx", () => {
  test("the checksum is the one everybody computes", () => {
    for (const text of ["", "abc", "ação 🚀 ".repeat(40), "x".repeat(55), "x".repeat(56), "x".repeat(64)]) {
      expect(sha256(text)).toBe(createHash("sha256").update(text).digest("hex"));
    }
  });

  test("a repo with more than one model asks which one and takes it by the end of its name", () => {
    const files = [file("A-12GB/config.json"), file("A-12GB/m.safetensors"), file("A-16GB/config.json"), file("A-16GB/m.safetensors"), file("A-16GB/x/tokenizer.model"), file("A-16GB/evil.py"), file("README.md")];
    const found = chosen(files, { repo: "o/A", quant: "16gb" });
    expect([found.folder, found.files.map((each) => each.name)]).toEqual(["A-16GB", ["A-16GB/config.json", "A-16GB/m.safetensors", "A-16GB/x/tokenizer.model"]]);
    expect(installName(found)).toBe("o--A--A-16GB");
    expect(() => chosen(files, { repo: "o/A", quant: null })).toThrow();
    expect(() => chosen([file("m.gguf")], { repo: "o/A", quant: null })).toThrow();
    const root = chosen([file("config.json"), file("m.safetensors")], { repo: "o/B", quant: null });
    expect([installName(root), root.files.length]).toEqual(["o--B", 2]);
  });

  test("signing in installs the runtime with uv and every file of the model with its checksum", async () => {
    const mlx = await shipped("mlx", { platform: MAC, which: { uv: "/bin/uv" } } as any);
    const config = mlx.signIn(signing("orca/M:16GB", [[200, two], [200, "{\"a\":1}"]]));
    expect(config.auth.access_token).toBe("at");
    const runs = mlx.state.runs.splice(0);
    const model = runs.find((each) => each.name === "orca--M--M-16GB");
    expect([model.program, model.steps.map((step) => step.download.to)]).toEqual(["config.json", ["config.json", "model.safetensors"]]);
    expect(model.steps[0].download.sha256).toBe(sha256('{"a":1}'));
    expect(model.steps[1].download.url).toBe("https://huggingface.co/orca/M/resolve/main/M-16GB/model.safetensors");
    expect(model.steps.every((step) => step.download.headers[0][1] === "Bearer at")).toBe(true);
  });

  test("a gated model says to accept its terms and another machine is refused", async () => {
    const mlx = await shipped("mlx", { platform: MAC });
    expect(failed(() => mlx.signIn(signing("orca/M", [[403, {}]]))).message).toContain("accept its terms");
    const linux = await shipped("mlx", { platform: { os: "linux", arch: "x86_64" } });
    expect(failed(() => linux.signIn(signing("orca/M", []))).message).toContain("Apple silicon");
  });

  test("the runtime is pinned and the server only listens on this machine", () => {
    const steps = runtimeSteps({ runtime: "mlx-vlm==0.8.1", runtime_before: "2026-11-29", python: "3.12" }) as any[];
    expect(steps[0].run.args).toContain("--relocatable");
    expect(steps[1].run.args.slice(-3)).toEqual(["--exclude-newer", "2026-11-29", "mlx-vlm==0.8.1"]);
    expect(serverArgs({ server_args: "--max-kv-size 1000" })).toEqual(["--host", "127.0.0.1", "--port", "{port}", "--max-kv-size", "1000"]);
  });

  test("the prefix cache stays in memory, goes to disk only into the folder given, and can be turned off", () => {
    expect(serverEnv({ prefix_cache: "on", prefix_cache_entries: "4" })).toMatchObject({ APC_ENABLED: "1", APC_DISK_ENABLED: "0", APC_CHECKPOINT_ENTRIES: "4", HF_HUB_OFFLINE: "1" });
    expect(serverEnv({ prefix_cache: "on", prefix_cache_entries: "x" }).APC_CHECKPOINT_ENTRIES).toBe("4");
    expect(serverEnv({ prefix_cache: "on", prefix_cache_disk_gb: "10" }, "/kept/m")).toMatchObject({ APC_DISK_ENABLED: "1", APC_DISK_PATH: "/kept/m", APC_DISK_MAX_GB: "10" });
    expect(serverEnv({ prefix_cache: "off" }, "/kept/m")).toEqual({ HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" });
  });

  test("the catalog hides the runtime, shows progress and gives the heavy and light models", async () => {
    const mlx = await shipped("mlx", { platform: MAC, installs: [item("mlx-vlm", "installed"), item("o--A", "installing", { received: 1, total: 4 })] });
    expect((mlx.catalog(configOf()).answered as any).data.map((each) => each.name)).toEqual(["o--A"]);
    expect(labelOf(item("o--A", "installing", { received: 1, total: 4 }) as any)).toBe("A (25%)");
    const sized = (id: string, bytes: number) => ({ id, capabilities: { bytes, complete: true } });
    const models: any = [sized("big", 9), sized("tiny", 1), { id: "part", capabilities: { bytes: 99, complete: false } }];
    expect([tierModel({ weight: "light", models } as any), tierModel({ weight: "heavy", models } as any)]).toEqual(["tiny", "big"]);
  });
});

describe("mlx models on this machine", () => {
  const half = { received: 1, total: 4, reason: "cut" };
  const installs = () => [item("mlx-vlm", "installed"), item("orca--M--M-16GB", "paused", half as any), item("o--A", "installed", { files: [{ path: "a", bytes: 7 }] })];

  test("each one is listed with its state, without the runtime", async () => {
    const mlx = await shipped("mlx", { platform: MAC, installs: installs() });
    const shown = (mlx as any).invoke("locals", {});
    expect(shown.map((each) => [each.key, each.name, each.detail, each.state, each.bytes])).toEqual([
      ["orca--M--M-16GB", "M-16GB", "orca/M", "paused", 4],
      ["o--A", "A", "o/A", "installed", 7],
    ]);
    expect([shown[0].reason, shown[0].received, shown[0].total]).toEqual(["cut", 1, 4]);
  });

  test("a paused one continues with the account that is signed in", async () => {
    const mlx = await shipped("mlx", { platform: MAC, installs: installs() });
    const host = new FakeHost({ replies: [[200, two], [200, "{}"]] });
    (mlx as any).invoke("resumeLocal", { key: "orca--M--M-16GB", config: { auth: { access_token: "at" } } }, host);
    expect(mlx.state.runs.map((run) => run.name)).toEqual(["orca--M--M-16GB"]);
    expect(host.opened).toEqual([]);
  });

  test("an installed one says whether it runs", () => {
    const ready = item("o--A", "installed") as any;
    const run = (state: string, busy = false) => localOf(ready, { key: "o--A", state, busy, unusedMs: 0, port: 1 } as any).run;
    expect([run("running"), run("running", true), run("starting"), run("failed"), localOf(ready).run]).toEqual(["running", "answering", "starting", null, null]);
    expect(localOf(item("o--A", "paused") as any, { key: "o--A", state: "running" } as any).run).toBeNull();
  });

  test("the repo is read back from the name", () => {
    expect([repoOf("orca--M--M-16GB"), repoOf("o--A")]).toEqual([{ repo: "orca/M", quant: "M-16GB" }, { repo: "o/A", quant: null }]);
    expect(() => repoOf("mlx-vlm")).toThrow();
  });
});

describe("mlx turns", () => {
  test("reasoning that comes under two names is read once", async () => {
    const { frame } = await import("../providers/mlx/index.ts");
    const chunk = { choices: [{ index: 0, finish_reason: null, delta: { reasoning_content: "hm", reasoning: "hm" } }] };
    const { out } = frame({ state: {}, frames: [JSON.stringify(chunk)], end: false } as any) as any;
    expect(JSON.stringify(out).match(/hm/g)?.length).toBe(1);
  });
});
