import { describe, expect, test } from "bun:test";

import { FakeHost, all, collect, configOf, serves, shipped } from "./provider.ts";
import { encoded } from "./turn.ts";

const ENDPOINT = "http://127.0.0.1:8080/v1";
const llamacpp = await shipped("llamacpp", { endpoint: ENDPOINT });
const providers = await all();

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

const siblings = (names: [string, number][]) => ({ siblings: names.map(([rfilename, size]) => ({ rfilename, size })) });

describe("llamacpp", () => {
  test("llamacpp declares a local chat wire and asks only for a model", () => {
    const sent = encoded(llamacpp, { model: "o/r/M.gguf" });
    expect([llamacpp.id, sent.url, sent.framing]).toEqual(["llamacpp-local", `${ENDPOINT}/chat/completions`, "sse"]);
    expect(llamacpp.needs).toEqual(["local"]);
    expect(serves(providers, llamacpp, "anything/at-all.gguf")).toBe(true);
    expect(llamacpp.fields("pt-BR").map((field) => field.name)).toEqual(["model"]);
    expect(llamacpp.base(configOf())).toBe(ENDPOINT);
    expect(llamacpp.catalog(configOf()).url).toBe(`${ENDPOINT}/models`);
  });

  test("hugging face signs in with the cli device code and keeps a refresh token", () => {
    const host = approved([[200, siblings([["M.Q4_K_M.gguf", 4]])]], { model: "owner/M-GGUF" });
    const config = llamacpp.signIn(host);
    const tokens = config.auth;
    expect([tokens.access_token, tokens.refresh_token]).toEqual(["hf_oauth_at", "rt"]);
    expect(host.opened).toEqual([["https://huggingface.co/device?user_code=ABCD-1234", "ABCD-1234"]]);
    const sent = host.log.sent;
    expect(sent[0].url).toBe("https://huggingface.co/oauth/device");
    expect(sent[0].body).toContain("client_id=26be6b09-91c5-47da-9861-d2d2bb7a7e36");
    expect(sent[2].body).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code");
    expect(host.downloads[0].headers).toEqual([["authorization", "Bearer hf_oauth_at"]]);
    const refresh = llamacpp.refresh(tokens);
    expect(refresh?.url).toBe("https://huggingface.co/oauth/token");
    expect(refresh?.body).toContain("grant_type=refresh_token");
    expect(refresh?.body).toContain("refresh_token=rt");
    expect(llamacpp.refresh({ ...tokens, refresh_token: "" })).toBeNull();
  });

  test("a denied code ends the sign-in", () => {
    const code = { device_code: "dc", user_code: "U", verification_uri: "https://huggingface.co/device" };
    const host = new FakeHost({ replies: [[200, code], [400, { error: "access_denied" }]], fields: { model: "owner/M-GGUF" } });
    expect(llamacpp.signedIn(host).error?.message).toContain("denied");
  });

  test("a repo without gguf downloads the preferred quantization of its namesake", () => {
    const base = siblings([["config.json", 1], ["model-00001-of-00002.safetensors", 9]]);
    const quantized = [{ id: "someone/Other-Finetune-GGUF" }, { id: "mradermacher/Model-X-GGUF" }];
    const files = siblings([["Model-X.Q8_0.gguf", 30], ["Model-X.Q4_K_M.gguf", 16], ["Model-X.mmproj-f16.gguf", 1], ["README.md", 1]]);
    const host = approved([[200, base], [200, quantized], [200, files]], { model: "https://huggingface.co/owner/Model-X" });
    llamacpp.signIn(host);
    expect(host.downloads).toHaveLength(1);
    expect(host.downloads[0].name).toBe("mradermacher/Model-X-GGUF/Model-X.Q4_K_M.gguf");
    expect(host.downloads[0].url).toBe("https://huggingface.co/mradermacher/Model-X-GGUF/resolve/main/Model-X.Q4_K_M.gguf");
    expect(host.downloads[0].bytes).toBe(16);
    const urls = host.log.sent.map((request) => request.url);
    expect(urls[3].endsWith("/api/whoami-v2")).toBe(true);
    expect(urls[5]).toContain("base_model:quantized:owner/Model-X");
  });

  test("an asked quantization brings every part of a split file", () => {
    const files = siblings([["Q8_0/Big-Q8_0-00002-of-00002.gguf", 5], ["Q8_0/Big-Q8_0-00001-of-00002.gguf", 5], ["Big-Q4_K_M.gguf", 4]]);
    const host = approved([[200, files]], { model: "owner/Big-GGUF:q8_0" });
    llamacpp.signIn(host);
    expect(host.downloads.map((download) => download.name)).toEqual([
      "owner/Big-GGUF/Q8_0/Big-Q8_0-00001-of-00002.gguf",
      "owner/Big-GGUF/Q8_0/Big-Q8_0-00002-of-00002.gguf",
    ]);
  });

  test("a missing model is told by name", () => {
    const host = approved([[404, "{}"]], { model: "owner/nothing" });
    expect(llamacpp.signedIn(host).error?.message).toContain("owner/nothing");
  });

  test("the catalog hides projectors and later parts and shows progress", () => {
    const listed = {
      data: [
        { id: "o/r/M.Q4_K_M.gguf", complete: true },
        { id: "o/r/M.mmproj-f16.gguf", complete: true },
        { id: "o/r/B-00001-of-00002.gguf", complete: false, received: 25, total: 100 },
        { id: "o/r/B-00002-of-00002.gguf", complete: false, received: 0, total: 100 },
      ],
    };
    const models = collect(llamacpp, configOf(), () => listed);
    expect(models.map((model) => [model.id, model.label])).toEqual([
      ["llamacpp-local:o/r/M.Q4_K_M.gguf", "M.Q4_K_M"],
      ["llamacpp-local:o/r/B-00001-of-00002.gguf", "B (25%)"],
    ]);
    expect(models[0].window).toBe(65_536);
  });

  test("every tier comes from the account's own catalog, the downloaded models first", () => {
    expect([llamacpp.declared.catalogTiers, llamacpp.declared.tierModels]).toEqual([true, undefined]);
    const listed = {
      data: [
        { id: "o/r/B.Q8_0.gguf", complete: false, received: 10, total: 100 },
        { id: "o/r/A.Q4_K_M.gguf", complete: true },
        { id: "o/r/C.Q4_K_M.gguf", complete: true },
      ],
    };
    const models = collect(llamacpp, configOf(), () => listed);
    expect(models.map((model) => model.id)).toEqual([
      "llamacpp-local:o/r/A.Q4_K_M.gguf",
      "llamacpp-local:o/r/C.Q4_K_M.gguf",
      "llamacpp-local:o/r/B.Q8_0.gguf",
    ]);
  });

  test("a turn carries the formats, the context and the effort switches", () => {
    const body = encoded(llamacpp, { model: "o/r/M.gguf", effort: "low" }).body;
    expect(body.temperature).toBe(0.6);
    expect(body.top_k).toBe(20);
    expect(body.local.context).toBe(65_536);
    expect(body.local.template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "low" });
    expect(body.local.formats[0].call.format).toBe("xml");
    expect(encoded(llamacpp, { effort: "high" }).body.local.template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "xhigh" });
  });
});
