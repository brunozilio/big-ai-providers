import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { flush, parsedCall, split } from "../providers/llamacpp/calls.ts";
import { config } from "../providers/llamacpp/index.ts";
import { type Listed, stopAll } from "./host.ts";
import { FakeHost, all, collect, configOf, failed, serves, shipped } from "./provider.ts";
import { encoded, framesOf, streamed, turnOf } from "./turn.ts";

const MAC = { os: "macos", arch: "aarch64" };
const llamacpp = await shipped("llamacpp", { platform: MAC });
const providers = await all();

const SHA = "a".repeat(64);
const lfs = (size: number, sha256 = SHA) => ({ size, sha256, pointerSize: 134 });
const siblings = (names: [string, number][]) => ({ siblings: names.map(([rfilename, size]) => ({ rfilename, size: 1, lfs: lfs(size) })) });

const RELEASES: any[] = [
  { tag_name: "v1.1.0", assets: [{ name: "nightly-tag.txt", digest: `sha256:${SHA}`, size: 7 }] },
  {
    tag_name: "b12849",
    assets: [
      { name: "llama-b12849-bin-macos-arm64.tar.gz", digest: `sha256:${"b".repeat(64)}`, size: 16966023, browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b12849/llama-b12849-bin-macos-arm64.tar.gz" },
      { name: "llama-b12849-bin-win-cpu-x64.zip", digest: `sha256:${"c".repeat(64)}`, size: 25418519, browser_download_url: "https://example.test/win.zip" },
    ],
  },
];

function approved(more: [number, unknown][], fields: unknown) {
  const code = {
    device_code: "dc",
    user_code: "ABCD-1234",
    verification_uri: "https://huggingface.co/device",
    verification_uri_complete: "https://huggingface.co/device?user_code=ABCD-1234",
    interval: 5,
    expires_in: 900,
  };
  const granted = { access_token: "hf_oauth_at", refresh_token: "rt", expires_in: 3600, token_type: "bearer" };
  const replies: [number, unknown][] = [[200, code], [400, { error: "authorization_pending" }], [200, granted], [200, { name: "bruno" }], ...more];
  return new FakeHost({ replies, fields });
}

const item = (name: string, state: string, files: string[] = [], more: Partial<Listed> = {}): Listed => ({
  name,
  state,
  received: 0,
  total: null,
  files: files.map((path) => ({ path, bytes: 4 })),
  ...more,
});

const folders: string[] = [];
const started: any[] = [];

afterAll(() => {
  for (const provider of started) stopAll(provider.state);
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe("llamacpp", () => {
  test("llamacpp declares a local chat wire, asks only for a model and lists what it installed without a request", async () => {
    expect([llamacpp.id, llamacpp.framing, llamacpp.declared.needs]).toEqual(["llamacpp-local", "sse", undefined]);
    expect(serves(providers, llamacpp, "anything/at-all.gguf")).toBe(true);
    expect(llamacpp.fields("pt-BR").map((field) => field.name)).toEqual(["model"]);
    expect(llamacpp.base(configOf())).toBe("");
    const listing = await shipped("llamacpp", { installs: [item("llama-server", "installed", ["llama-b1/llama-server"]), item("o--M--Q4_K_M", "installed", ["M.Q4_K_M.gguf"])] });
    const call = listing.catalog(configOf());
    expect([call.url, (call.answered as any).data.map((each) => each.name)]).toEqual(["", ["o--M--Q4_K_M"]]);
  });

  test("hugging face signs in with the cli device code, installs the official llama-server and downloads the model checked by sha256", () => {
    const host = approved([[200, siblings([["M.Q4_K_M.gguf", 4]])], [200, RELEASES]], { model: "owner/M-GGUF" });
    const config = llamacpp.signIn(host);
    const tokens = config.auth;
    expect([tokens.access_token, tokens.refresh_token]).toEqual(["hf_oauth_at", "rt"]);
    expect(host.opened).toEqual([["https://huggingface.co/device?user_code=ABCD-1234", "ABCD-1234"]]);
    const sent = host.log.sent;
    expect(sent[0].url).toBe("https://huggingface.co/oauth/device");
    expect(sent[0].body).toContain("client_id=26be6b09-91c5-47da-9861-d2d2bb7a7e36");
    expect(sent[2].body).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code");
    expect(sent[5].url).toBe("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20");
    const [server, model] = llamacpp.state.runs.splice(0);
    expect([server.name, server.program, server.waitMs]).toEqual(["llama-server", "llama-b12849/llama-server", 0]);
    expect(server.steps).toEqual([
      { download: { url: RELEASES[1].assets[0].browser_download_url, sha256: "b".repeat(64), archive: "none", to: "llama.tar.gz", bytes: 16966023 } },
      { run: { command: "tar", args: ["-xzf", "llama.tar.gz"] } },
    ]);
    expect([model.name, model.program, model.waitMs]).toEqual(["owner--M-GGUF--Q4_K_M", "M.Q4_K_M.gguf", 0]);
    expect(model.steps).toEqual([
      { download: { url: "https://huggingface.co/owner/M-GGUF/resolve/main/M.Q4_K_M.gguf", sha256: SHA, archive: "none", to: "M.Q4_K_M.gguf", headers: [["authorization", "Bearer hf_oauth_at"]], bytes: 4 } },
    ]);
    const refresh = llamacpp.refresh(tokens);
    expect(refresh?.url).toBe("https://huggingface.co/oauth/token");
    expect(refresh?.body).toContain("refresh_token=rt");
    expect(llamacpp.refresh({ ...tokens, refresh_token: "" })).toBeNull();
  });

  test("a llama-server on PATH or already installed is used and nothing else is installed but the model", async () => {
    const onPath = await shipped("llamacpp", { which: { "llama-server": "/usr/local/bin/llama-server" } });
    const host = approved([[200, siblings([["M.Q4_K_M.gguf", 4]])]], { model: "owner/M-GGUF" });
    onPath.signIn(host);
    expect(onPath.state.runs.map((run) => run.name)).toEqual(["owner--M-GGUF--Q4_K_M"]);
    expect(host.http.left).toBe(0);
    const windows = await shipped("llamacpp", { platform: { os: "windows", arch: "x86_64" } });
    windows.signIn(approved([[200, siblings([["M.Q4_K_M.gguf", 4]])], [200, RELEASES]], { model: "owner/M-GGUF" }));
    expect([windows.state.runs[0].program, windows.state.runs[0].steps[0].download.archive]).toEqual(["llama-server.exe", "zip"]);
    const linux = await shipped("llamacpp", { platform: { os: "linux", arch: "x86_64" } });
    expect(linux.signedIn(approved([[200, siblings([["M.Q4_K_M.gguf", 4]])], [200, RELEASES]], { model: "owner/M-GGUF" })).error?.message).toContain("ubuntu-x64");
  });

  test("a denied code ends the sign-in and a file without a checksum is refused", () => {
    const code = { device_code: "dc", user_code: "U", verification_uri: "https://huggingface.co/device" };
    const host = new FakeHost({ replies: [[200, code], [400, { error: "access_denied" }]], fields: { model: "owner/M-GGUF" } });
    expect(llamacpp.signedIn(host).error?.message).toContain("denied");
    const unsummed = { siblings: [{ rfilename: "M.Q4_K_M.gguf", size: 4 }] };
    expect(llamacpp.signedIn(approved([[200, unsummed], [200, RELEASES]], { model: "owner/M-GGUF" })).error?.message).toContain("no checksum");
    llamacpp.state.runs.splice(0);
  });

  test("a repo without gguf downloads the preferred quantization of its namesake", () => {
    const base = siblings([["config.json", 1], ["model-00001-of-00002.safetensors", 9]]);
    const quantized = [{ id: "someone/Other-Finetune-GGUF" }, { id: "mradermacher/Model-X-GGUF" }];
    const files = siblings([["Model-X.Q8_0.gguf", 30], ["Model-X.Q4_K_M.gguf", 16], ["Model-X.mmproj-f16.gguf", 1], ["README.md", 1]]);
    const host = approved([[200, base], [200, quantized], [200, files], [200, RELEASES]], { model: "https://huggingface.co/owner/Model-X" });
    llamacpp.signIn(host);
    const model = llamacpp.state.runs.splice(0)[1];
    expect(model.name).toBe("mradermacher--Model-X-GGUF--Q4_K_M");
    expect(model.steps.map((step) => [step.download.url, step.download.bytes])).toEqual([
      ["https://huggingface.co/mradermacher/Model-X-GGUF/resolve/main/Model-X.Q4_K_M.gguf", 16],
    ]);
    const urls = host.log.sent.map((request) => request.url);
    expect(urls[3].endsWith("/api/whoami-v2")).toBe(true);
    expect(urls[5]).toContain("base_model:quantized:owner/Model-X");
  });

  test("an asked quantization brings every part of a split file into one install", () => {
    const files = siblings([["Q8_0/Big-Q8_0-00002-of-00002.gguf", 5], ["Q8_0/Big-Q8_0-00001-of-00002.gguf", 5], ["Big-Q4_K_M.gguf", 4]]);
    llamacpp.signIn(approved([[200, files], [200, RELEASES]], { model: "owner/Big-GGUF:q8_0" }));
    const model = llamacpp.state.runs.splice(0)[1];
    expect([model.name, model.program]).toEqual(["owner--Big-GGUF--Q8_0", "Big-Q8_0-00001-of-00002.gguf"]);
    expect(model.steps.map((step) => step.download.to)).toEqual(["Big-Q8_0-00001-of-00002.gguf", "Big-Q8_0-00002-of-00002.gguf"]);
  });

  test("a missing model is told by name", () => {
    const host = approved([[404, "{}"]], { model: "owner/nothing" });
    expect(llamacpp.signedIn(host).error?.message).toContain("owner/nothing");
  });

  test("the catalog shows the installed models first, then progress and failures, and hides the server and later parts", () => {
    const listed = {
      data: [
        item("o--B--Q8_0", "installing", [], { received: 25, total: 100 }),
        item("o--M--Q4_K_M", "installed", ["M.Q4_K_M.gguf", "M.mmproj-f16.gguf"]),
        item("o--S--Q8_0", "installed", ["S-00002-of-00002.gguf", "S-00001-of-00002.gguf"]),
        item("o--X--Q4_0", "failed", [], { reason: "Could not install o--X--Q4_0: its checksum is wrong" }),
        item("o--E--Q4_0", "installed", ["README.md"]),
      ],
    };
    const models = collect(llamacpp, configOf(), () => listed);
    expect(models.map((model) => [model.id, model.label])).toEqual([
      ["llamacpp-local:o--M--Q4_K_M", "M Q4_K_M"],
      ["llamacpp-local:o--S--Q8_0", "S Q8_0"],
      ["llamacpp-local:o--B--Q8_0", "B Q8_0 (25%)"],
      ["llamacpp-local:o--X--Q4_0", "X Q4_0 (Could not install o--X--Q4_0: its checksum is wrong)"],
    ]);
    expect(models[0].window).toBe(65_536);
    expect(llamacpp.declared.catalogTiers).toBe(true);
    expect(llamacpp.declared.tierModels).toBeUndefined();
  });

  test("a tier declared light takes the lightest installed model, whatever its name, and the others the heaviest", () => {
    const sized = (name: string, files: [string, number][], state = "installed") =>
      item(name, state, [], { files: files.map(([path, bytes]) => ({ path, bytes })) });
    const listed = {
      data: [
        sized("o--Big--Q4_0", [["Big-00001-of-00002.gguf", 40], ["Big-00002-of-00002.gguf", 40], ["Big.mmproj-f16.gguf", 900]]),
        sized("o--Mid--Q4_K_M", [["Mid.Q4_K_M.gguf", 50]]),
        sized("o--Tiny--Q4_K_M", [["Tiny.Q4_K_M.gguf", 5]]),
        sized("o--Huge--Q8_0", [], "installing"),
      ],
    };
    const models = collect(llamacpp, configOf(), () => listed);
    expect(models.find((model) => model.id.endsWith("o--Big--Q4_0"))?.capabilities.bytes).toBe(80);
    const picked = ([tier, weight]: [string, string | null]) => llamacpp.invoke("tierModel", { tier, weight, way: "", models });
    const asked: [string, string | null][] = [["small", "light"], ["reviews", "light"], ["main", null], ["small", null]];
    expect(asked.map(picked)).toEqual([
      "llamacpp-local:o--Tiny--Q4_K_M",
      "llamacpp-local:o--Tiny--Q4_K_M",
      "llamacpp-local:o--Big--Q4_0",
      "llamacpp-local:o--Big--Q4_0",
    ]);
    const downloading = collect(llamacpp, configOf(), () => ({ data: [item("o--A--Q4_0", "installing", [], { received: 1, total: 9 })] }));
    expect(llamacpp.invoke("tierModel", { tier: "small", weight: "light", way: "", models: downloading })).toBeNull();
  });

  test("a turn carries the sampling and the effort switches, and a model not yet downloaded is told", async () => {
    const remote = { base_url: "http://10.0.0.9:8080/v1" };
    const sent = encoded(llamacpp, { model: "o--M--Q4_K_M", effort: "low" }, null, remote);
    expect(sent.url).toBe("http://10.0.0.9:8080/v1/chat/completions");
    expect([sent.body.temperature, sent.body.top_k, sent.body.local]).toEqual([0.6, 20, undefined]);
    expect(sent.body.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "low" });
    expect(encoded(llamacpp, { effort: "high" }, null, remote).body.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "xhigh" });
    expect(encoded(llamacpp, { effort: "none" }, null, remote).body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(failed(() => encoded(llamacpp, { model: "o--M--Q4_K_M" })).message).toContain("not downloaded");
    const downloading = await shipped("llamacpp", { installs: [item("o--M--Q4_K_M", "installing", [], { received: 1, total: 4 })] });
    expect(failed(() => encoded(downloading, { model: "o--M--Q4_K_M" })).message).toContain("(25%) is still downloading");
    const serverless = await shipped("llamacpp", { installs: [item("o--M--Q4_K_M", "installed", ["M.Q4_K_M.gguf"])] });
    expect(failed(() => encoded(serverless, { model: "o--M--Q4_K_M" })).message).toContain("llama-server is not installed");
  });

  test("a turn starts llama-server for its model on a free port, waits for /health and talks to it over the chat wire", async () => {
    const folder = mkdtempSync(join(tmpdir(), "llamacpp-"));
    folders.push(folder);
    const fake = new URL("fixtures/fake-llama-server.ts", import.meta.url).pathname;
    chmodSync(fake, 0o755);
    const installs = [
      item("llama-server", "installed", ["llama-b1/llama-server"]),
      item("o--M--Q4_K_M", "installed", ["M.Q4_K_M.gguf"]),
      item("o--N--Q8_0", "installed", ["N-00001-of-00002.gguf", "N-00002-of-00002.gguf"]),
    ];
    const local = await shipped("llamacpp", { folder, installs, given: { server: fake, gpu_layers: "99", idle_minutes: "1" } });
    started.push(local);
    const tools = [{ name: "Read", description: "Read a file", schema: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } } } }];
    const given = { model: "llamacpp-local:o--M--Q4_K_M", tools, messages: [{ role: "user", blocks: [{ type: "text", text: "use a tool" }] }] };
    const sent = encoded(local, given);
    expect(sent.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
    const launch = local.state.started[0];
    expect([launch.key, launch.port, launch.ready, launch.idleSeconds]).toEqual(["o--M--Q4_K_M", true, { http: "/health", seconds: 600 }, 60]);
    expect(launch.args).toEqual(["--model", `${folder}/o--M--Q4_K_M/M.Q4_K_M.gguf`, "--host", "127.0.0.1", "--port", "{port}", "--jinja", "--ctx-size", "65536", "--n-gpu-layers", "99"]);
    expect(encoded(local, given).url).toBe(sent.url);
    expect(local.state.started).toHaveLength(1);
    const answer = await fetch(sent.url, { method: "POST", body: JSON.stringify(sent.body), headers: { "content-type": "application/json" } });
    const folded = streamed((input) => local.invoke("frame", input), framesOf("sse", await answer.text()), sent.state, 1);
    expect(folded.error).toBeNull();
    expect(folded.blocks.map((block) => block.type)).toEqual(["thinking", "text", "tool_use"]);
    expect([folded.blocks[0].text, folded.blocks[1].text]).toEqual(["look first", "Reading."]);
    expect([folded.blocks[2].name, folded.blocks[2].input]).toEqual(["Read", { path: "a.txt", limit: 5 }]);
    expect([folded.stop, folded.usage.input, folded.usage.output]).toEqual(["tool_use", 7, 3]);
    const other = encoded(local, { model: "o--N--Q8_0" });
    expect(local.state.waited).toEqual([{ key: "o--M--Q4_K_M", unusedMs: 3000, waitMs: 600000 }]);
    expect(other.url).not.toBe(sent.url);
    expect(local.state.started[1].args[1]).toBe(`${folder}/o--N--Q8_0/N-00001-of-00002.gguf`);
    expect(local.state.running.has("o--M--Q4_K_M")).toBe(false);
    const plain = await fetch(other.url, { method: "POST", body: JSON.stringify(other.body) });
    const said = streamed((input) => local.invoke("frame", input), framesOf("sse", await plain.text()), other.state);
    expect(said.blocks.map((block) => [block.type, block.text])).toEqual([["thinking", "hm"], ["text", "served N-00001-of-00002.gguf"]]);
    const logged = readFileSync(join(folder, "fake-llama-server.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(logged[1].chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "medium" });
  });
});

describe("turns on different models", () => {
  const M = "o--M--Q4_K_M";
  const N = "o--N--Q8_0";
  const until = async (found: () => boolean) => {
    while (!found()) await Bun.sleep(10);
  };

  async function two(given: Record<string, unknown> = {}) {
    const folder = mkdtempSync(join(tmpdir(), "llamacpp-"));
    folders.push(folder);
    const fake = new URL("fixtures/fake-llama-server.ts", import.meta.url).pathname;
    const installs = [item(M, "installed", ["M.Q4_K_M.gguf"]), item(N, "installed", ["N.Q8_0.gguf"])];
    const local = await shipped("llamacpp", { folder, installs, given: { server: fake, ...given } });
    started.push(local);
    local.state.busy = (key) => key === M && existsSync(join(folder, "answering"));
    const asked = { model: M, messages: [{ role: "user", blocks: [{ type: "text", text: "a slow answer" }] }] };
    const sent = encoded(local, asked);
    const first = local.state.running.get(M)!.process;
    const reading = fetch(sent.url, { method: "POST", body: JSON.stringify(sent.body) }).then((answer) => answer.text());
    await until(() => local.state.busy(M));
    const whole = async () => streamed((input) => local.invoke("frame", input), framesOf("sse", await reading), sent.state);
    return { local, first, whole };
  }

  const said = (folded) => folded.blocks.map((block) => block.text);

  test("a turn waits for the other model to end its answer and then takes its place", async () => {
    const { local, first, whole } = await two();
    const other = encoded(local, { model: N });
    expect(local.state.busy(M)).toBe(false);
    const answer = await whole();
    expect([answer.error, answer.stop, said(answer)]).toEqual([null, "end_turn", ["hm", "served M.Q4_K_M.gguf"]]);
    await first.exited;
    expect([...local.state.running.keys()]).toEqual([N]);
    const plain = await fetch(other.url, { method: "POST", body: JSON.stringify(other.body) });
    expect(said(streamed((input) => local.invoke("frame", input), framesOf("sse", await plain.text()), other.state))).toEqual(["hm", "served N.Q8_0.gguf"]);
  }, 20000);

  test("a wait that ends first is told and the busy model answers to the end", async () => {
    const { local, first, whole } = await two({ busy_seconds: "0" });
    const refused = failed(() => encoded(local, { model: N }));
    expect(refused.message).toContain("is still answering");
    expect(local.state.started).toHaveLength(1);
    const answer = await whole();
    expect([first.exitCode, answer.error, said(answer)]).toEqual([null, null, ["hm", "served M.Q4_K_M.gguf"]]);
  }, 20000);

  test("together, both models answer at once and an unused one still gives way", async () => {
    const { local, first, whole } = await two({ when_busy: "together" });
    const other = encoded(local, { model: N });
    expect(local.state.busy(M)).toBe(true);
    expect([...local.state.running.keys()].sort()).toEqual([M, N]);
    const plain = await fetch(other.url, { method: "POST", body: JSON.stringify(other.body) });
    expect(plain.status).toBe(200);
    const answer = await whole();
    expect([first.exitCode, answer.error, said(answer)]).toEqual([null, null, ["hm", "served M.Q4_K_M.gguf"]]);
    local.state.running.get(M)!.used = 0;
    encoded(local, { model: N });
    expect([...local.state.running.keys()]).toEqual([N]);
  }, 20000);

  test("a host that does not list processes never has another model's server stopped", async () => {
    const { local, first, whole } = await two();
    local.state.lists = false;
    encoded(local, { model: N });
    expect(local.state.waited).toEqual([]);
    expect([...local.state.running.keys()].sort()).toEqual([M, N]);
    expect([first.exitCode, (await whole()).error]).toEqual([null, null]);
  }, 20000);

  test("when_busy declares its choices and waits unless told otherwise", () => {
    expect([config.when_busy.choices, config.when_busy.default]).toEqual([["wait", "together"], "wait"]);
  });
});

describe("tool calls written in the text", () => {
  test("a json call and an xml call split across pieces become calls and the rest stays text", () => {
    const scan = { kinds: { Run: { command: "string", times: "integer" } }, found: [], count: 0, held: "", body: "" };
    const shown = ["Sure.<tool", '_call>{"name": "Run", "arguments": {"command": "ls"}}</tool_call> then', "<function=Run><parameter=command>\n42\n</parameter><parameter=times>3</parameter></function>", "<think>a <tool_call> inside</think>done"]
      .map((piece) => split(scan, piece))
      .join("");
    expect(shown + flush(scan)).toBe("Sure. then<think>a <tool_call> inside</think>done");
    expect(scan.found).toEqual([
      { name: "Run", arguments: '{"command":"ls"}' },
      { name: "Run", arguments: '{"command":"42","times":3}' },
    ]);
  });

  test("a call cut off by the end is still read and a body that is no call is dropped", () => {
    const scan = { kinds: {}, found: [], count: 0, held: "", body: "" };
    expect(split(scan, '<tool_call>{"name":"Run","arguments":"{}"}') + flush(scan)).toBe("");
    expect(scan.found).toEqual([{ name: "Run", arguments: "{}" }]);
    expect(parsedCall("not a call")).toBeNull();
    expect(parsedCall('{"name": "Go", "parameters": {"to": 1}}')).toEqual({ name: "Go", arguments: '{"to":1}' });
  });

  test("the turn's text without markers passes through untouched", () => {
    const sent = encoded(llamacpp, turnOf({ model: "m" }), null, { base_url: "http://h/v1" });
    expect(sent.state.split.kinds).toEqual({});
  });
});
