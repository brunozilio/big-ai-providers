import { describe, expect, test } from "bun:test";

import {
  EFFORTS,
  FakeHost,
  baseOf,
  basisOf,
  bearer,
  collect,
  configOf,
  efforts,
  failed,
  header,
  modelOf,
  priceOf,
  requestShape,
  shipped,
  tokensOf,
  valid,
} from "./provider.ts";

const claude = await shipped("claude");
const grok = await shipped("grok");

const USAGE = "https://api.anthropic.com/api/oauth/usage";
const MESSAGES = "https://api.anthropic.com/v1/messages";
const BATCHES = "https://api.anthropic.com/v1/messages/batches";
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

const subscription = () =>
  configOf({ auth: { access_token: "access-1", refresh_token: "refresh-1", account_id: "account-1", expires_at: "2099-01-01T00:00:00Z" } });

type Intent = { cache?: string; priority?: string };

function wireBody(model: string, intent: Intent = {}, tools: unknown[] = []) {
  const body: Record<string, unknown> = {
    model,
    max_tokens: 64000,
    stream: true,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "high" },
    system: [{ type: "text", text: "Help the user." }],
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    intent: { cache: intent.cache ?? "short", priority: intent.priority ?? "now", key: "k" },
  };
  if (tools.length > 0) body.tools = tools;
  return body;
}

function turn(config: Record<string, any>, model: string, intent: Intent = {}, tools: unknown[] = [], chosen: unknown = null) {
  const shaped = requestShape(claude, chosen, wireBody(model, intent, tools));
  const body = claude.bind(config, shaped);
  const url = `${baseOf(claude, config)}${claude.path(config, chosen, shaped)}`;
  return { url, headers: claude.headers(config), body };
}

const READ = { name: "Read", description: "Reads", input_schema: {} };

const cachedAs = (intent: Intent) => turn(subscription(), "claude-subscription:model-1", intent, [READ]).body;

describe("claude", () => {
  test("a turn goes to the messages api signed in", () => {
    const { url, headers, body } = turn(subscription(), "claude-subscription:model-1");
    expect(body.model).toBe("model-1");
    expect(url).toBe(MESSAGES);
    expect(header(headers, "x-api-key")).toBeUndefined();
    expect(header(headers, "anthropic-beta")).toBe("claude-code-20250219,oauth-2025-04-20");
    expect(header(headers, "anthropic-client-platform")).toBe("claude_code_cli");
    expect(header(headers, "anthropic-client-version")).toBe("2.1.330");
    expect(header(headers, "user-agent")).toBe("claude-cli/2.1.330 (external, cli)");
    expect(body.system[0].text).toBe(IDENTITY);
    expect(body.system[1].text).toBe("Help the user.");
  });

  test("the system prompt, the tools and the conversation are cached for the short lifetime", () => {
    const body = cachedAs({});
    const short = { type: "ephemeral", ttl: "5m" };
    expect(body.cache_control).toEqual(short);
    expect(body.system[0].cache_control).toBeUndefined();
    expect(body.system[1].cache_control).toEqual(short);
    expect(body.tools[0].cache_control).toEqual(short);
    expect(body.intent).toBeUndefined();
  });

  test("a session turn keeps its cache for the configured long lifetime", () => {
    const body = cachedAs({ cache: "long" });
    expect(body.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(body.tools[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("a one-off call marks nothing to cache", () => {
    const body = cachedAs({ cache: "none" });
    expect(body.cache_control).toBeUndefined();
    expect(body.system[1].cache_control).toBeUndefined();
    expect(body.tools[0].cache_control).toBeUndefined();
  });

  test("the chosen effort reaches an adaptive model", () => {
    const chosen = modelOf("claude-subscription:claude-opus-5-5", "claude-opus-5-5", { provider: "claude-subscription" });
    const body = turn(subscription(), "claude-opus-5-5", {}, [], chosen).body;
    expect(body.output_config.effort).toBe("high");
    expect(body.thinking.type).toBe("adaptive");
  });

  test("the fallback catalog needs a valid empty answer", () => {
    expect(collect(claude, subscription(), () => ({ data: [] }))).toHaveLength(4);
    expect(failed(() => collect(claude, subscription(), () => ({}))).kind).toBe("invalid");
  });

  test("each window with a utilization is kept and nulls are skipped", () => {
    const value = {
      five_hour: { utilization: 42.0, resets_at: "2026-11-23T18:00:00.123+00:00" },
      seven_day: { utilization: 10, resets_at: null },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: null, resets_at: "2026-11-28T00:00:00+00:00" },
      extra_usage: { is_enabled: false },
    };
    const usage = claude.windows(value, "pt-BR");
    expect(usage.plan).toBeNull();
    expect(usage.windows.map((w) => [w.id, w.label, w.used_percent, w.resets_at])).toEqual([
      ["five_hour", "Sessão (5 h)", 42, "2026-11-23T18:00:00.123Z"],
      ["seven_day", "Semana", 10, null],
    ]);
    expect(usage.windows[0].starts_at).toBe("2026-11-23T13:00:00.123Z");
  });

  test("a body that is not an object is refused", () => {
    expect(failed(() => claude.windows([], "pt-BR")).kind).toBe("invalid");
  });

  test("the call asks for json with the subscription token", () => {
    const call = claude.limits(configOf({ auth: tokensOf({ access_token: "a", refresh_token: "r" }) }));
    expect(call?.url).toBe(USAGE);
    expect(call?.headers).toContainEqual(["authorization", "Bearer a"]);
    expect(call?.headers).toContainEqual(["accept", "application/json"]);
    expect(call?.headers.some(([name, value]) => name === "anthropic-beta" && value.includes("oauth-2025-04-20"))).toBe(true);
  });

  test("the client asks the usage once and a provider without limits asks nothing", () => {
    const call = claude.limits(subscription());
    expect(call?.url).toBe(USAGE);
    expect(header(call?.headers ?? [], "authorization")).toBe("Bearer access-1");
    expect(claude.windows({ five_hour: { utilization: 7, resets_at: null } }, "pt-BR").windows).toHaveLength(1);
    expect(grok.limits(configOf({ api_key: "xai-1", auth: { access_token: "xai-1" } }))).toBeNull();
  });

  test("a refused side call tells what the provider said and only a lost session asks to sign in", () => {
    const refused = (kind: string, message: string) => JSON.stringify({ type: "error", error: { type: kind, message } });
    expect(claude.refusal(403, refused("permission_error", "OAuth token does not meet scope requirement user:profile"))).toEqual({
      kind: "",
      message: "OAuth token does not meet scope requirement user:profile",
    });
    expect(claude.refusal(403, refused("authentication_error", "token revoked"))).toEqual({ kind: "unauthorized", message: "token revoked" });
    expect(claude.refusal(429, refused("rate_limit_error", "slow down"))).toEqual({ kind: "overloaded", message: "slow down" });
    expect(claude.refusal(403, JSON.stringify("blocked"))).toBeNull();
    expect(claude.refusal(401, "{}")).toBeNull();
  });

  test("the browser is sent with the profile and inference scopes and the code is exchanged as json with the state", () => {
    const host = new FakeHost({
      replies: [[200, { access_token: "a", refresh_token: "r", expires_in: 3600 }]],
      visits: [["/callback", "code=c&state=r2x32"]],
    });
    const config = claude.signIn(host);
    expect(config.auth.access_token).toBe("a");
    const url = host.opened[0][0];
    expect(url.startsWith("https://claude.com/cai/oauth/authorize?code=true&client_id=")).toBe(true);
    expect(url).toContain("scope=user%3Aprofile+user%3Ainference&");
    expect(host.log.sent[0].url).toBe("https://platform.claude.com/v1/oauth/token");
    const body = JSON.parse(host.log.sent[0].body);
    expect([body.state, body.client_id, body.code]).toEqual(["r2x32", "9d1c250a-e61b-44d9-88ed-5944d1962f5e", "c"]);
    expect(host.log.answered).toEqual(["done"]);
  });

  test("it speaks as claude code", () => {
    const body = requestShape(claude, null, { model: "claude-subscription:claude-sonnet-4-5", system: [{ type: "text", text: "x" }] });
    expect(body.system[0].text).toBe(IDENTITY);
    expect(body.max_tokens).toBe(8192);
  });

  test("the output limit is the smaller of what the model declares and what the request asks", () => {
    const shaped = (declared: number | null, asked: number) => {
      const model = modelOf("claude-subscription:claude-sonnet-4-5", "Sonnet", { capabilities: { max_output_tokens: declared } });
      return requestShape(claude, model, { model: "claude-subscription:claude-sonnet-4-5", max_tokens: asked }).max_tokens;
    };
    expect(shaped(32_000, 64_000)).toBe(32_000);
    expect(shaped(128_000, 64_000)).toBe(64_000);
    expect(shaped(null, 64_000)).toBe(8192);
  });

  test("an empty catalog falls back to the current priced family", () => {
    const models = collect(claude, configOf(), () => ({ data: [] }));
    expect(models).toHaveLength(4);
    expect(() => collect(claude, configOf(), () => ({}))).toThrow();
    for (const model of models) expect(priceOf(claude, model.id.split(":").pop())).toBeDefined();
  });

  test("it needs both tokens", () => {
    expect(valid(claude, configOf({ auth: bearer("a") }))).toBe(false);
    expect(valid(claude, configOf({ auth: tokensOf({ access_token: "a", refresh_token: "r" }) }))).toBe(true);
  });

  const thought = (model: string, effort: string, chosen: unknown = null) =>
    requestShape(claude, chosen, { model: `claude-subscription:${model}`, output_config: { effort }, max_tokens: 4096 });

  test("modern claude models think adaptively with the effort", () => {
    for (const model of ["claude-opus-5", "claude-sonnet-5-5", "claude-opus-4-6", "claude-haiku-5-5"]) {
      const body = thought(model, "low");
      expect(body.thinking).toEqual({ type: "adaptive" });
      expect(body.output_config).toEqual({ effort: "low" });
    }
    const dialed = thought("claude-opus-4-5", "high");
    expect(dialed.output_config).toEqual({ effort: "high" });
    expect(dialed.thinking).toBeUndefined();
    for (const model of ["claude-opus-50", "claude-sonnet-4-5", "claude-fable-5-1"]) {
      const plain = thought(model, "high");
      expect(plain.thinking).toBeUndefined();
      expect(plain.output_config).toBeUndefined();
    }
  });

  test("an effort the catalog does not list is refused and adaptive follows the catalog", () => {
    const model = modelOf("claude-subscription:claude-next", "Next", { capabilities: { adaptive_thinking: true, reasoning_levels: ["low"] } });
    expect(failed(() => thought("claude-next", "high", model)).message).toContain("does not support");
    expect(thought("claude-next", "low", model).thinking).toEqual({ type: "adaptive" });
  });

  test("the fallback models offer efforts only where claude takes them", () => {
    const models = collect(claude, subscription(), () => ({ data: [] }));
    expect(models.map((model) => [model.id, efforts(model)])).toEqual([
      ["claude-subscription:claude-opus-5-5", EFFORTS],
      ["claude-subscription:claude-sonnet-5-5", EFFORTS],
      ["claude-subscription:claude-haiku-5-5", EFFORTS],
      ["claude-subscription:claude-fable-5-1", []],
    ]);
  });
});

describe("claude batches", () => {
  const state = (done: boolean) => ({ id: "msgbatch_1", processing_status: done ? "ended" : "in_progress", results_url: `${BATCHES}/msgbatch_1/results` });

  const succeeded = (id: string, text: string) =>
    JSON.stringify({
      custom_id: id,
      result: {
        type: "succeeded",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "model-1",
          content: [
            { type: "thinking", thinking: "hm", signature: "sig" },
            { type: "text", text },
            { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.rs" } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    });

  const later = () => {
    const config = subscription();
    const body = claude.bind(config, requestShape(claude, null, wireBody("claude-subscription:model-1", { cache: "none", priority: "later" })));
    return { config, body };
  };

  const events = (stream: string) =>
    stream
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

  test("a call that can wait goes as a batch and folds like a stream", () => {
    const { config, body } = later();
    const submit = claude.batch("batchSubmit", { config, requests: [{ id: "call-0", body }] });
    expect(submit.url).toBe(BATCHES);
    const submitted = JSON.parse(submit.body);
    expect(submitted.requests[0].custom_id).toBe("call-0");
    const params = submitted.requests[0].params;
    expect(params.model).toBe("model-1");
    expect(params.stream).toBeUndefined();
    expect(params.intent).toBeUndefined();
    expect(claude.batch("batchState", { value: state(false) })).toEqual({ id: "msgbatch_1", done: false, results: `${BATCHES}/msgbatch_1/results` });
    expect(claude.batch("batchPoll", { config, id: "msgbatch_1" }).url).toBe(`${BATCHES}/msgbatch_1`);
    expect(claude.batch("batchPoll", { config, id: "msgbatch_1" }).body).toBeNull();
    const ended = claude.batch("batchState", { value: state(true) });
    expect(ended.done).toBe(true);
    expect(claude.batch("batchResults", { config, url: ended.results }).url).toBe(`${BATCHES}/msgbatch_1/results`);
    const answers = claude.batch("batchAnswers", { text: `${succeeded("call-0", "the recap")}\n` });
    expect(answers).toHaveLength(1);
    expect(answers[0].id).toBe("call-0");
    const folded = events(answers[0].stream);
    expect(folded.some((event) => event.delta?.text === "the recap")).toBe(true);
    expect(folded.some((event) => event.delta?.partial_json === JSON.stringify({ path: "a.rs" }))).toBe(true);
    const delta = folded.find((event) => event.type === "message_delta");
    expect(delta.delta.stop_reason).toBe("tool_use");
    expect([delta.usage.input_tokens, delta.usage.output_tokens]).toEqual([10, 5]);
  });

  test("a call that cannot wait never batches", () => {
    const { url, body } = turn(subscription(), "claude-subscription:model-1");
    expect(url).toBe(MESSAGES);
    expect(body.intent).toBeUndefined();
  });

  test("a refused batch falls back to the call now", () => {
    expect(claude.refusal(400, "{}")).toBeNull();
    expect(turn(subscription(), "claude-subscription:model-1", { cache: "none", priority: "later" }).url).toBe(MESSAGES);
  });

  test("a batch that does not end in time is cancelled and the call goes now", () => {
    const cancel = claude.batch("batchCancel", { config: subscription(), id: "msgbatch_1" });
    expect(cancel.url).toBe(`${BATCHES}/msgbatch_1/cancel`);
    expect(cancel.body).toBe("{}");
  });

  test("calls that wait together go in one batch and each gets its own answer", () => {
    const { config, body } = later();
    const submit = claude.batch("batchSubmit", { config, requests: [{ id: "call-0", body }, { id: "call-1", body }] });
    expect(JSON.parse(submit.body).requests).toHaveLength(2);
    const answers = claude.batch("batchAnswers", { text: `${succeeded("call-0", "first")}\n${succeeded("call-1", "second")}\n` });
    const texts = answers.map((answer) => [answer.id, events(answer.stream).find((event) => event.delta?.type === "text_delta").delta.text]);
    expect(texts).toEqual([
      ["call-0", "first"],
      ["call-1", "second"],
    ]);
  });

  test("claude declares the discount of its batches", () => {
    expect(claude.batches()).toBe(true);
    expect(claude.laterDiscount).toBe(0.5);
  });
});

describe("claude api key", () => {
  const pasted = (key: string, more: Record<string, unknown> = {}) => claude.pasted("api_key", { key, ...more });

  test("an anthropic api key speaks the messages api without the subscription headers", () => {
    const config = pasted("sk-ant-api03-1");
    const { url, headers, body } = turn(config, "claude-subscription:model-1");
    expect(url).toBe(MESSAGES);
    expect(header(headers, "authorization")).toBe("Bearer sk-ant-api03-1");
    expect(header(headers, "anthropic-version")).toBe("2026-10-21");
    for (const absent of ["x-api-key", "anthropic-beta", "x-app", "anthropic-workspace-id"]) expect(header(headers, absent)).toBeUndefined();
    const system = JSON.stringify(body.system);
    expect(system).not.toContain("Claude Code");
    expect(system).toContain("Help the user.");
    expect(basisOf(claude, config)).toBe("api");
  });

  test("a subscription turn keeps the subscription basis", () => {
    expect(basisOf(claude, subscription())).toBe("subscription");
  });

  test("each api key lists the vendor's models", () => {
    const call = claude.catalog(pasted("sk-ant-api03-1"));
    expect(call.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(call.headers).toContainEqual(["authorization", "Bearer sk-ant-api03-1"]);
    const scoped = pasted("sk-ant-admin-1", { workspace: " wrkspc_1 " });
    expect(claude.headers(scoped)).toContainEqual(["anthropic-workspace-id", "wrkspc_1"]);
  });

  test("a subscription turn of claude keeps its own version and oauth headers", () => {
    const { headers } = turn(subscription(), "claude-subscription:model-1");
    expect(header(headers, "anthropic-version")).toBe("2023-06-01");
    expect(header(headers, "authorization")).toBe("Bearer access-1");
    expect(header(headers, "anthropic-beta")).toBeDefined();
  });
});
