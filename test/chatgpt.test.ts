import { describe, expect, test } from "bun:test";

import {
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
  needsRefresh,
  parse,
  shipped,
  tokensOf,
  valid,
} from "./provider.ts";
import { assistant, call, encoded as encodedTurn, result, text, user } from "./turn.ts";

const chatgpt = await shipped("chatgpt");

const CODEX = "You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI on a user's computer.";

const encoded = (claims: unknown) => Buffer.from(JSON.stringify(claims)).toString("base64url");

const jwt = (claims: unknown) => `h.${encoded(claims)}.s`;

const now = () => new Date().toISOString();

const shown = (usage: any) => usage.windows.map((window) => [window.id, window.label, window.used_percent, window.resets_at]);

describe("chatgpt", () => {
  test("a conversation's cache key also names its session", () => {
    const config = configOf({ auth: bearer("a", { account_id: "acct" }) });
    expect(encodedTurn(chatgpt, { intent: { cache: "short", priority: "now", key: "c-1" } }, null, config).headers).toContainEqual(["session_id", "c-1"]);
    expect(encodedTurn(chatgpt, { intent: { cache: "short", priority: "now" } }, null, config).headers.some(([name]) => name === "session_id")).toBe(false);
  });

  test("the account comes from any of the three claims", () => {
    const account = (access: string) => {
      const body = JSON.stringify({ access_token: access, refresh_token: "r", expires_in: 3600 });
      return chatgpt.tokens(200, body, null, now()).account_id;
    };
    expect(account(jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "a1" } }))).toBe("a1");
    expect(account(jwt({ chatgpt_account_id: "a2" }))).toBe("a2");
    expect(account(jwt({ organizations: [{ id: "a3" }] }))).toBe("a3");
    expect(failed(() => account("not-a-jwt")).kind).toBe("unauthorized");
  });

  test("the code is exchanged with a form without state", () => {
    const answer = { access_token: jwt({ chatgpt_account_id: "acct" }), refresh_token: "r", expires_in: 3600 };
    const host = new FakeHost({ replies: [[200, answer]], visits: [["/auth/callback", "code=c&state=r2x16"]] });
    const config = chatgpt.signIn(host);
    expect(config.auth.account_id).toBe("acct");
    expect(host.opened[0][0].startsWith("https://auth.openai.com/oauth/authorize?")).toBe(true);
    const { url, body } = host.log.sent[0];
    expect(url).toBe("https://auth.openai.com/oauth/token");
    expect(body).toContain("client_id=app_EMoamEEZ73f0CkXaXp7hrann");
    expect(body).not.toContain("state");
    expect(body).toContain("redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback");
    expect(host.log.answered).toEqual(["done"]);
  });

  test("a refresh keeps the account the answer omits", () => {
    const previous = tokensOf({ access_token: "old", refresh_token: "r0", account_id: "acct" });
    const at = Date.parse("2026-11-29T12:00:00Z");
    const fresh = chatgpt.tokens(200, JSON.stringify({ access_token: "new", expires_in: 60 }), previous, new Date(at).toISOString());
    expect([fresh.refresh_token, fresh.account_id]).toEqual(["r0", "acct"]);
    expect(Date.parse(fresh.expires_at)).toBe(at + 60_000);
  });

  test("a refresh is a form with the client", () => {
    const request = chatgpt.refresh(tokensOf({ access_token: "a", refresh_token: "r0" }));
    expect([request?.url, request?.contentType]).toEqual(["https://auth.openai.com/oauth/token", "application/x-www-form-urlencoded"]);
    expect(request?.body).toContain("grant_type=refresh_token");
    expect(request?.body).toContain("refresh_token=r0");
  });

  test("the account id is required", () => {
    expect(valid(chatgpt, configOf({ auth: tokensOf({ access_token: "a", refresh_token: "r" }) }))).toBe(false);
  });

  test("codex gets its instructions, effort and no strict tools", () => {
    const tools = [{ name: "t", description: "", schema: {} }];
    const body = encodedTurn(chatgpt, { model: "gpt-5", system: "be brief", effort: "max", tools }, null, configOf({ auth: bearer("a", { account_id: "acct" }) })).body;
    expect(body.instructions.startsWith(CODEX)).toBe(true);
    expect(body.instructions.endsWith("be brief")).toBe(true);
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.tool_choice).toBeUndefined();
    expect(body.tools[0].strict).toBeUndefined();
  });

  test("the catalog reads slugs, windows and levels", () => {
    const page = { models: [{ slug: "gpt-5", context_window: 272000, supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }] };
    const models = collect(chatgpt, configOf(), () => page);
    expect(models[0].id).toBe("openai-subscription:gpt-5");
    expect(models[0].window).toBe(272000);
    expect(models[0].capabilities.reasoning).toBe(true);
    expect(models[0].capabilities.reasoning_levels).toEqual(["low", "high"]);
  });

  test("hidden models stay out of the catalog", () => {
    const page = { models: [{ slug: "gpt-5", visibility: "list" }, { slug: "codex-auto-review", visibility: "hide" }] };
    expect(collect(chatgpt, configOf(), () => page).map((model) => model.id)).toEqual(["openai-subscription:gpt-5"]);
  });

  test("the tokens and the account go in the headers", () => {
    const config = configOf({ auth: bearer("a", { account_id: "acct" }) });
    expect(chatgpt.headers(config)).toContainEqual(["chatgpt-account-id", "acct"]);
    expect(baseOf(chatgpt, config)).toBe("https://chatgpt.com/backend-api/codex");
  });

  test("the id token names the account when the access token does not", () => {
    const response = (idToken: unknown) => JSON.stringify({ access_token: jwt({}), id_token: jwt(idToken), refresh_token: "r", expires_in: 3600 });
    const account = (body: string) => chatgpt.tokens(200, body, null, now()).account_id;
    expect(account(response({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-id" } }))).toBe("acct-id");
    expect(account(response({ chatgpt_account_id: "acct-flat" }))).toBe("acct-flat");
    expect(account(response({ organizations: [{ id: "org-1" }] }))).toBe("org-1");
    expect(failed(() => account(response({}))).kind).toBe("unauthorized");
  });

  test("openai's own providers keep tools a search loaded in the conversation", () => {
    const loaded = `Loaded; call them from now on:\n${JSON.stringify([{ name: "a" }])}`;
    const messages = [user(text("go")), assistant(call("s1", "ToolSearch", {})), user(result("s1", loaded))];
    const tools = [{ name: "ToolSearch", description: "", schema: {} }, { name: "a", description: "", schema: {} }];
    const body = (model: string) => encodedTurn(chatgpt, { model, messages, tools }, null, configOf({ auth: bearer("x", { account_id: "acct" }) })).body;
    expect(body("gpt-5.6-sol").input.map((item) => item.type)).toContain("additional_tools");
    expect(body("gpt-5.6-sol").tools.map((tool) => tool.name)).toEqual(["ToolSearch"]);
    expect(body("gpt-5").input.map((item) => item.type)).not.toContain("additional_tools");
    expect(body("gpt-5").tools.map((tool) => tool.name)).toEqual(["ToolSearch", "a"]);
  });

  test("both windows are named by their length and reset at their epoch", () => {
    const value = {
      plan_type: "pro",
      rate_limit: {
        allowed: true,
        primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 60, reset_at: 1_795_456_800 },
        secondary_window: { used_percent: 10.5, limit_window_seconds: 604_800, reset_at: 1_795_888_800 },
      },
    };
    const usage = chatgpt.windows(value, "pt-BR");
    expect(usage.plan).toBe("Pro");
    expect(shown(usage)).toEqual([
      ["primary", "Sessão (5 h)", 42, "2026-11-23T18:00:00Z"],
      ["secondary", "Semana", 10.5, "2026-11-28T18:00:00Z"],
    ]);
    expect(usage.windows[0].starts_at).toBe("2026-11-23T13:00:00Z");
  });

  test("a missing window is skipped and a relative reset still gives an instant", () => {
    const value = {
      plan_type: null,
      rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 10_800, reset_after_seconds: 30 }, secondary_window: null },
    };
    const usage = chatgpt.windows(value, "pt-BR");
    expect(usage.plan).toBeNull();
    expect(usage.windows).toHaveLength(1);
    expect(usage.windows[0].label).toBe("3 h");
    expect(usage.windows[0].resets_at).not.toBeNull();
  });

  test("the call carries the account and asks for json", () => {
    const call = chatgpt.limits(configOf({ auth: bearer("a", { account_id: "acct" }) }));
    expect(call?.url).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(call?.headers).toContainEqual(["chatgpt-account-id", "acct"]);
    expect(call?.headers).toContainEqual(["accept", "application/json"]);
  });

  test("a reasoning family without listed levels offers the four it accepts", () => {
    const page = { models: [{ slug: "gpt-5.5" }, { slug: "gpt-4o" }, { slug: "codex-x" }] };
    expect(collect(chatgpt, configOf(), () => page).map(efforts)).toEqual([["low", "medium", "high", "xhigh"], [], []]);
  });
});

describe("chatgpt client", () => {
  const token = (account: string) => `e30.${encoded({ "https://api.openai.com/auth": { chatgpt_account_id: account } })}.sig`;
  const credentials = (expiresAt = "2099-01-01T00:00:00Z") =>
    configOf({ auth: { access_token: token("account-1"), refresh_token: "refresh-1", account_id: "account-1", expires_at: expiresAt } });
  const turn = (model: string, intent: Record<string, unknown> = {}, chosen: unknown = null, config = credentials()) =>
    encodedTurn(chatgpt, { model, effort: "high", intent: { cache: "short", priority: "now", ...intent } }, chosen, config);

  test("a turn goes to the codex backend for the account", () => {
    const config = credentials();
    const sent = turn("model-1", { key: "conversation-1" }, null, config);
    const { body, headers } = sent;
    expect(body.model).toBe("model-1");
    expect(sent.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(header(headers, "chatgpt-account-id")).toBe("account-1");
    expect(header(headers, "originator")).toBe("codex_cli_rs");
    expect(header(headers, "user-agent")).toBe("codex_cli_rs/0.172.0 (Mac OS 26.2.0; arm64) Apple_Terminal/464");
    expect(header(headers, "version")).toBe("0.172.0");
    expect(body.reasoning.effort).toBe("high");
    expect(body.text.verbosity).toBe("medium");
    expect(body.store).toBe(false);
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.prompt_cache_key).toBe("conversation-1");
    expect(header(headers, "session_id")).toBe("conversation-1");
    expect(body.intent).toBeUndefined();
  });

  test("the chosen effort reaches a reasoning model", () => {
    const model = modelOf("openai-subscription:gpt-5.5", "gpt-5.5", { provider: "openai-subscription" });
    expect(turn("gpt-5.5", {}, model).body.reasoning.effort).toBe("high");
  });

  test("an effort outside the catalog fails before sending", () => {
    const model = modelOf("openai-subscription:gpt-test", "Test", { provider: "openai-subscription", capabilities: { reasoning: true, reasoning_levels: ["low"] } });
    const refused = failed(() => turn("gpt-test", {}, model));
    expect(refused.message).toContain("does not support");
  });

  test("the catalog uses the account and keeps model metadata", () => {
    const config = credentials();
    const page = {
      models: [
        {
          slug: "gpt-test",
          display_name: "GPT Test",
          context_window: 400000,
          auto_compact_token_limit: 272000,
          effective_context_window_percent: 95,
          supported_reasoning_levels: [{ effort: "high" }],
        },
      ],
    };
    const models = collect(chatgpt, config, () => page);
    expect(models[0].id).toBe("openai-subscription:gpt-test");
    expect(models[0].window).toBe(400000);
    expect(models[0].capabilities.auto_compact_token_limit).toBe(272000);
    expect(models[0].capabilities.effective_context_window_percent).toBe(95);
    expect(models[0].capabilities.reasoning_levels).toEqual(["high"]);
    expect(chatgpt.catalog(config).url).toBe("https://chatgpt.com/backend-api/codex/models?client_version=0.172.0");
    expect(header(chatgpt.catalog(config).headers, "chatgpt-account-id")).toBe("account-1");
  });

  test("expired tokens rotate once and are kept for a new client", () => {
    const config = credentials("2000-01-01T00:00:00Z");
    expect(needsRefresh(chatgpt, config, false)).toBe(true);
    expect(chatgpt.refresh(config.auth)?.body).toContain("grant_type=refresh_token");
    const body = JSON.stringify({ access_token: token("account-2"), refresh_token: "refresh-2", expires_in: 3600 });
    const fresh = chatgpt.tokens(200, body, config.auth, now());
    expect(fresh.refresh_token).toBe("refresh-2");
    expect(fresh.account_id).toBe("account-2");
    const saved = configOf({ auth: fresh });
    expect(valid(chatgpt, saved)).toBe(true);
    expect(needsRefresh(chatgpt, saved, false)).toBe(false);
  });

  test("a 401 forces one refresh and replays the same request", () => {
    const config = credentials();
    expect(chatgpt.retriesAfterRefresh(401)).toBe(true);
    const fresh = chatgpt.tokens(200, JSON.stringify({ access_token: token("account-new"), expires_in: 3600 }), config.auth, now());
    expect(fresh.refresh_token).toBe("refresh-1");
    expect(header(chatgpt.headers(configOf({ auth: fresh })), "chatgpt-account-id")).toBe("account-new");
  });

  test("a refused refresh is an authentication failure and not retried", () => {
    expect(failed(() => chatgpt.tokens(401, "{}", credentials().auth, now())).kind).toBe("unauthorized");
  });

  test("a bare key is not a subscription", () => {
    expect(() => parse(chatgpt, "sk-key")).toThrow();
  });
});

describe("chatgpt with an api key", () => {
  const keyed = () => chatgpt.pasted("api_key", { key: "sk-proj-1" });

  test("an openai api key speaks the public responses api without the codex headers", () => {
    const config = keyed();
    const sent = encodedTurn(chatgpt, { model: "model-1", effort: "high" }, null, config);
    const headers = sent.headers;
    expect(sent.url).toBe("https://api.openai.com/v1/responses");
    expect(header(headers, "authorization")).toBe("Bearer sk-proj-1");
    for (const absent of ["chatgpt-account-id", "originator", "openai-beta"]) expect(header(headers, absent)).toBeUndefined();
    const body = sent.body;
    expect(body.instructions).not.toContain("Codex");
    expect(body.instructions).toContain("Help the user.");
    expect(body.model).toBe("model-1");
    expect(basisOf(chatgpt, config)).toBe("api");
  });

  test("an openai api key lists the vendor's models", () => {
    const config = keyed();
    const call = chatgpt.catalog(config);
    expect(call.url).toBe("https://api.openai.com/v1/models");
    expect(call.headers).toContainEqual(["authorization", "Bearer sk-proj-1"]);
    const listed = {
      object: "list",
      data: [{ id: "gpt-6" }, { id: "o4-mini" }, { id: "text-embedding-3-large" }, { id: "gpt-realtime" }, { id: "dall-e-3" }, { id: "gpt-image-1" }],
    };
    expect(chatgpt.page(config, listed).models.map((model) => model.id.split(":").pop())).toEqual(["gpt-6", "o4-mini"]);
    expect(() => chatgpt.page(configOf({ auth: bearer("a") }), listed)).toThrow();
  });
});
