import { describe, expect, test } from "bun:test";

import { FakeHost, baseOf, bearer, collect, configOf, header, modelOf, needsRefresh, parse, shipped } from "./provider.ts";
import { PIXEL, assistant, call, encoded, result, text, user } from "./turn.ts";

const copilot = await shipped("copilot");

const CLIENT = "Ov23ctDVkRmgkPke0Mmm";
const DEVICE = "https://github.com/login/device/code";
const TOKEN = "https://github.com/login/oauth/access_token";
const USER = "https://api.github.com/copilot_internal/user";

const served = (endpoints: string[], caps: Record<string, unknown> = {}, id = "m") =>
  modelOf(`copilot-subscription:${id}`, id === "m" ? "M" : id, { provider: "copilot-subscription", capabilities: { ...caps, endpoints } });

const listed = (page: unknown) => collect(copilot, configOf(), () => page);

const code = (interval: number, expiresIn: number): [number, unknown] => [
  200,
  { device_code: "dc", user_code: "AB12-CD34", verification_uri: "https://github.com/login/device", interval, expires_in: expiresIn },
];

const answer = (body: unknown): [number, unknown] => [200, body];

const granted = (): [number, unknown][] => [code(5, 900), answer({ access_token: "gho_1", token_type: "bearer" }), answer({ login: "u" })];

function signed(replies: [number, unknown][]) {
  const host = new FakeHost({ replies });
  return { ...copilot.signedIn(host), host };
}

const SIGNED = configOf({ auth: bearer("gho_x") });

const sent = (model: unknown, given: Record<string, unknown> = {}) => encoded(copilot, given, model, SIGNED);

function shapedMessages(caps: Record<string, unknown>, effort: string) {
  const body = sent(served(["/v1/messages"], caps), { effort, max_tokens: 64000, intent: { cache: "none", priority: "now" } }).body;
  return Object.fromEntries(["max_tokens", "thinking", "output_config"].filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
}

describe("copilot", () => {
  test("claude through copilot marks the system, the tools and the conversation unless asked not to", () => {
    const tools = [{ name: "a", description: "", schema: {} }];
    const shaped = sent(served(["/v1/messages"]), { tools, intent: { cache: "long", priority: "now" } }).body;
    expect(shaped.cache_control).toEqual({ type: "ephemeral" });
    expect(shaped.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(shaped.tools[0].cache_control).toEqual({ type: "ephemeral" });
  });

  test("claude with reasoning effort thinks adaptively at an offered effort", () => {
    const body = shapedMessages({ reasoning_levels: ["low", "medium", "high"], max_output_tokens: 32000 }, "max");
    expect(body).toEqual({ max_tokens: 32000, thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } });
    const adaptive = shapedMessages({ adaptive_thinking: true }, "xhigh");
    expect(adaptive.output_config).toEqual({ effort: "xhigh" });
    expect(adaptive.max_tokens).toBe(8192);
  });

  test("claude with thinking only gets the copilot cli budget", () => {
    const medium = shapedMessages({ reasoning: true }, "medium");
    expect(medium.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(medium.output_config).toBeUndefined();
    expect(shapedMessages({ reasoning: true }, "low").thinking.budget_tokens).toBe(1024);
    expect(shapedMessages({ reasoning: true }, "max").thinking.budget_tokens).toBe(8191);
    expect(shapedMessages({}, "high")).toEqual({ max_tokens: 8192 });
  });

  test("responses reason at the nearest offered level", () => {
    const model = served(["/responses"], { reasoning_levels: ["low", "medium", "high"] });
    expect(sent(model, { effort: "max" }).body.reasoning).toEqual({ effort: "high", summary: "auto" });
    const plain = sent(served(["/responses"]), { effort: "high" }).body;
    expect(plain.reasoning).toBeUndefined();
    expect(plain.include).toBeUndefined();
  });

  test("chat stays within the model output limit", () => {
    expect(sent(served([], { max_output_tokens: 4096 }), { max_tokens: 64000 }).body.max_tokens).toBe(4096);
  });

  test("the device code is asked for with the copilot cli client", () => {
    const { config, host } = signed(granted());
    expect(config).toBeDefined();
    expect([host.log.sent[0].url, host.log.sent[0].body]).toEqual([DEVICE, `client_id=${CLIENT}&scope=read%3Auser`]);
    expect(host.log.sent[1].url).toBe(TOKEN);
    expect(host.log.sent[1].body.endsWith("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code")).toBe(true);
  });

  test("a device answer gives the code to type", () => {
    const { config, host } = signed(granted());
    expect(config).toBeDefined();
    expect(host.opened).toEqual([["https://github.com/login/device", "AB12-CD34"]]);
    expect(host.waits).toEqual([6]);
    expect(signed([[400, code(5, 899)[1]]]).error).toBeDefined();
    expect(signed([answer({})]).error).toBeDefined();
  });

  test("polling waits, slows down or gets the token", () => {
    const { config, host } = signed([code(5, 900), answer({ error: "authorization_pending" }), ...granted().slice(1)]);
    expect(config?.auth.access_token).toBe("gho_1");
    expect(host.log.sent).toHaveLength(4);
    const refused = signed([code(5, 900), answer({ error: "access_denied", error_description: "The user said no" })]);
    expect([refused.error?.kind, refused.error?.message]).toEqual(["unauthorized", "The user said no"]);
    expect(signed([code(5, 900), [500, ""]]).error).toBeDefined();
  });

  test("pacing follows the copilot cli", () => {
    const { config, host } = signed([
      code(5, 900),
      answer({ error: "slow_down", interval: 10 }),
      answer({ error: "slow_down" }),
      answer({ error: "slow_down", interval: 58 }),
      answer({ access_token: "gho_1" }),
      answer({ login: "u" }),
    ]);
    expect(config).toBeDefined();
    expect(host.waits).toEqual([6, 15, 15, 60]);
  });

  test("the api base comes from the copilot user", () => {
    const base = (user: [number, unknown]) => {
      const replies = granted();
      replies[2] = user;
      const { config, error } = signed(replies);
      if (error) throw error;
      return baseOf(copilot, config ?? {});
    };
    expect(base(answer({ login: "u", endpoints: { api: "https://api.business.githubcopilot.com/" } }))).toBe("https://api.business.githubcopilot.com");
    expect(base(answer({ login: "u" }))).toBe("https://api.githubcopilot.com");
    expect(base(answer({ endpoints: { api: "http://evil" } }))).toBe("https://api.githubcopilot.com");
    const replies = granted();
    replies[2] = [404, ""];
    expect(signed(replies).error?.kind).toBe("unauthorized");
  });

  test("limited quotas are used percent and unlimited ones are skipped", () => {
    const value = {
      copilot_plan: "individual_pro",
      quota_reset_date: "2026-12-01",
      quota_snapshots: {
        premium_interactions: { entitlement: 300, percent_remaining: 62.5, unlimited: false },
        chat: { entitlement: 0, percent_remaining: 100, unlimited: true },
        completions: { percent_remaining: 100.0, unlimited: false },
      },
    };
    const usage = copilot.windows(value, "pt-BR");
    expect(usage.plan).toBe("Individual pro");
    const reset = "2026-12-01T00:00:00Z";
    expect(usage.windows.map((window) => [window.id, window.label, window.used_percent, window.resets_at])).toEqual([
      ["premium_interactions", "Requisições premium", 37.5, reset],
      ["completions", "Autocompletar", 0, reset],
    ]);
    expect(usage.windows[0].starts_at).toBe("2026-11-01T00:00:00Z");
  });

  test("the utc reset wins and a user without quotas has no windows", () => {
    const usage = copilot.windows({ quota_reset_date_utc: "2026-12-01T00:00:00.000Z", quota_reset_date: "2026-11-30" }, "pt-BR");
    expect(usage.windows).toEqual([]);
    expect(usage.plan).toBeNull();
    expect(() => copilot.windows("x", "pt-BR")).toThrow();
  });

  test("the call goes to the github user with the github token", () => {
    const call = copilot.limits(configOf({ auth: bearer("gho_x") }));
    expect(call?.url).toBe(USER);
    expect(call?.headers).toContainEqual(["authorization", "Bearer gho_x"]);
  });

  test("each model is served on the best api it offers", () => {
    const all = ["/chat/completions", "/responses", "/v1/messages"];
    const codec = (model: unknown) => sent(model).state.codec;
    expect(codec(served(all))).toBe("messages");
    expect(codec(served(all.slice(0, 2)))).toBe("responses");
    expect(codec(served(all.slice(0, 1)))).toBe("chat");
    expect(codec(null)).toBe("chat");
    expect(sent(served(all)).url).toBe("https://api.githubcopilot.com/v1/messages");
  });

  test("a bare github token is taken but not a classic one", () => {
    const config = parse(copilot, " gho_abc ");
    expect(config.auth.access_token).toBe("gho_abc");
    expect(needsRefresh(copilot, config, true)).toBe(false);
    expect(() => parse(copilot, "ghp_classic")).toThrow();
    expect(() => parse(copilot, "")).toThrow();
    expect(copilot.headers(config)).toContainEqual(["authorization", "Bearer gho_abc"]);
    expect(baseOf(copilot, config)).toBe("https://api.githubcopilot.com");
  });

  test("the catalog lists its data page once", () => {
    const page = { data: [{ id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" }, { id: "x", custom_model: true }] };
    expect(listed(page).map((model) => model.id)).toEqual(["copilot-subscription:claude-sonnet-4.5"]);
  });

  test("calls carry the copilot cli identity", () => {
    const sent = copilot.headers(configOf({ auth: bearer("gho_x") }));
    expect(header(sent, "authorization")).toBe("Bearer gho_x");
    expect(header(sent, "copilot-integration-id")).toBe("copilot-developer-cli");
    expect(header(sent, "openai-intent")).toBe("conversation-agent");
    expect(header(sent, "x-github-api-version")).toBe("2026-06-01");
    expect(header(sent, "editor-version")).toBe("copilot/1.0.62");
  });

  test("only a turn the user started is billed as theirs", () => {
    const messages = served(["/v1/messages"]);
    const responses = served(["/responses"]);
    const turn = (model: unknown, ...messages: unknown[]) => sent(model, { messages }).headers;
    expect(header(turn(null, user(text("x")), assistant(text("hi")), user(text("go"))), "x-initiator")).toBe("user");
    const used = assistant(call("t1", "Read", {}));
    expect(header(turn(null, user(text("x")), used, user(result("t1", "ok"), text("note"))), "x-initiator")).toBe("agent");
    expect(header(turn(messages, user(text("x")), used, user(result("t1", "ok"))), "x-interaction-type")).toBe("conversation-agent");
    expect(header(turn(messages, user(text("x"))), "anthropic-version")).toBe("2023-06-01");
    expect(header(turn(responses, user(text("x")), used, user(result("t1", "ok"))), "x-initiator")).toBe("agent");
    const fresh = turn(responses, user({ type: "image", ...PIXEL }));
    expect([header(fresh, "x-initiator"), header(fresh, "copilot-vision-request")]).toEqual(["user", "true"]);
  });

  test("an entry gives its window, limits, effort and apis", () => {
    const entry = {
      id: "gpt-5",
      name: "GPT-5",
      model_picker_enabled: true,
      capabilities: {
        type: "chat",
        limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 },
        supports: { tool_calls: true, reasoning_effort: ["low", "medium", "high"] },
      },
      supported_endpoints: ["/chat/completions", "/responses"],
    };
    const found = listed({ data: [entry] }).pop();
    expect([found.id, found.label]).toEqual(["copilot-subscription:gpt-5", "GPT-5"]);
    expect(found.window).toBe(400000);
    expect(found.capabilities.reasoning).toBe(true);
    expect([found.capabilities.max_output_tokens, found.capabilities.reasoning_levels.length]).toEqual([128000, 3]);
    expect(found.capabilities.endpoints).toEqual(["/chat/completions", "/responses"]);
  });

  test("the picker hides custom, disabled and non-chat models", () => {
    const hidden = {
      data: [
        { id: "c", custom_model: true },
        { id: "d", model_picker_enabled: false, policy: { state: "unconfigured" } },
        { id: "e", capabilities: { type: "embeddings" } },
        { id: "" },
      ],
    };
    expect(listed(hidden)).toHaveLength(0);
    const enabled = { data: [{ id: "o", model_picker_enabled: false, policy: { state: "enabled" } }] };
    expect(listed(enabled).map((model) => model.label)).toEqual(["o"]);
  });

  test("the device flow waits for approval and finds the account api", () => {
    const { config, host } = signed([
      code(5, 900),
      answer({ error: "authorization_pending" }),
      answer({ error: "slow_down", interval: 10 }),
      answer({ access_token: "gho_new", token_type: "bearer" }),
      answer({ login: "u", endpoints: { api: "https://api.individual.githubcopilot.com" } }),
    ]);
    expect(host.opened).toEqual([["https://github.com/login/device", "AB12-CD34"]]);
    expect(host.waits).toEqual([6, 6, 15]);
    expect(config?.auth.access_token).toBe("gho_new");
    expect(baseOf(copilot, config ?? {})).toBe("https://api.individual.githubcopilot.com");
    expect(host.log.sent[0].body).toBe(`client_id=${CLIENT}&scope=read%3Auser`);
    expect([host.log.sent[4].method, host.log.sent[4].url]).toEqual(["GET", USER]);
  });

  test("a refused or expired code ends the sign-in", () => {
    const denied = signed([code(5, 10), answer({ error: "access_denied", error_description: "denied" })]);
    expect(denied.error?.message).toContain("denied");
    const pending = answer({ error: "authorization_pending" });
    expect(signed([code(5, 10), pending, pending]).error?.message).toContain("expired");
  });

  test("a pasted github token is a person's way because it spends their copilot seat", () => {
    const ways = copilot.ways("en");
    expect([ways[0].key, ways[0].holder]).toEqual(["github_token", "person"]);
    expect(copilot.pasted("github_token", { token: " github_pat_1 " }).auth.access_token).toBe("github_pat_1");
  });
});

describe("copilot client", () => {
  const key = () => configOf({ auth: { access_token: "gho_token" }, base_url: "https://api.business.githubcopilot.com" });

  test("claude goes to messages on the account api", () => {
    const claude = served(["/chat/completions", "/v1/messages"], { adaptive_thinking: true }, "claude-sonnet-4.5");
    const config = key();
    const turn = encoded(copilot, { model: "claude-sonnet-4.5", effort: "high" }, claude, config);
    const body = turn.body;
    expect(turn.url).toBe("https://api.business.githubcopilot.com/v1/messages");
    expect(header(turn.headers, "authorization")).toBe("Bearer gho_token");
    expect(header(turn.headers, "anthropic-version")).toBe("2023-06-01");
    expect(body.model).toBe("claude-sonnet-4.5");
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "high" });
  });

  test("gpt goes to responses with an offered effort", () => {
    const gpt = served(["/chat/completions", "/responses"], { reasoning_levels: ["low", "medium"] }, "gpt-5");
    const config = key();
    const turn = encoded(copilot, { model: "gpt-5", effort: "high" }, gpt, config);
    const body = turn.body;
    expect(turn.url).toBe("https://api.business.githubcopilot.com/responses");
    expect(body.reasoning).toEqual({ effort: "medium", summary: "auto" });
  });

  test("the catalog lists what the picker shows", () => {
    const config = key();
    const page = {
      data: [
        { id: "gpt-4.1", name: "GPT-4.1", supported_endpoints: ["/chat/completions"], capabilities: { type: "chat", limits: { max_context_window_tokens: 128000 } } },
        { id: "text-embedding-3-small", capabilities: { type: "embeddings" } },
      ],
    };
    const models = collect(copilot, config, () => page);
    expect(models.map((model) => model.id)).toEqual(["copilot-subscription:gpt-4.1"]);
    expect(models[0].window).toBe(128000);
    const call = copilot.catalog(config);
    expect(call.url).toBe("https://api.business.githubcopilot.com/models");
    expect(header(call.headers, "copilot-integration-id")).toBe("copilot-developer-cli");
  });

  test("a turn without known endpoints goes to chat completions", () => {
    const config = configOf({ auth: { access_token: "access-1", refresh_token: "refresh-1", account_id: "account-1", expires_at: "2099-01-01T00:00:00Z" } });
    const turn = encoded(copilot, {}, null, config);
    const body = turn.body;
    expect(body.model).toBe("model-1");
    expect(turn.url).toBe("https://api.githubcopilot.com/chat/completions");
    expect(header(copilot.headers(config), "authorization")).toBe("Bearer access-1");
    expect(header(copilot.headers(config), "copilot-integration-id")).toBe("copilot-developer-cli");
    expect(header(turn.headers, "x-initiator")).toBe("user");
    expect(body.messages[0]).toEqual({ role: "system", content: "Help the user." });
  });
});
