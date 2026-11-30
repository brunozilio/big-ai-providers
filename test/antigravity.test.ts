import { describe, expect, test } from "bun:test";

import { challenge } from "./host.ts";
import {
  FakeHost,
  all,
  baseOf,
  basisOf,
  collect,
  configOf,
  failed,
  header,
  priceIn,
  refreshable,
  serves,
  shipped,
  tokensOf,
  valid,
  validate,
} from "./provider.ts";
import { encoded } from "./turn.ts";

const antigravity = await shipped("antigravity");
const providers = await all();

const CLIENT = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const SECRET = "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";
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const USERINFO = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";
const LOAD = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const ONBOARD = "https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser";
const DEFAULT_PROJECT = "rising-fact-p41fc";
const FALLBACK = 7;
const TOKENS = '{"access_token":"a","refresh_token":"r","expires_in":3599}';

const signedIn = () => configOf({ auth: { access_token: "a", refresh_token: "r", account_id: "proj-1" } });

const reply = (body: string): [number, unknown] => [200, body];

function signed(replies: [number, unknown][]) {
  const host = new FakeHost({ replies, visits: [["/oauth-callback", "code=c&state=r2x32&scope=x"]] });
  const { config, error } = antigravity.signedIn(host);
  let tokens: Record<string, any> | undefined;
  let refused = error;
  if (config) {
    try {
      tokens = refreshable(config);
    } catch (problem) {
      refused = problem as any;
    }
  }
  return { tokens, error: refused, log: host.log, host };
}

function onboardedWith(loaded: unknown) {
  const done = { done: true, response: { cloudaicompanionProject: { id: "p" } } };
  const { tokens, log } = signed([reply(TOKENS), reply(JSON.stringify(loaded)), reply(JSON.stringify(done))]);
  expect(tokens?.account_id).toBe("p");
  return log;
}

function tier(log) {
  expect(log.sent[2].url).toBe(ONBOARD);
  return JSON.parse(log.sent[2].body).tier_id;
}

const page = (value: unknown) => antigravity.page(configOf(), value).models;

describe("antigravity", () => {
  test("the browser asks google for offline access with pkce", () => {
    const { tokens, log } = signed([reply(TOKENS), reply('{"cloudaicompanionProject":"proj-1"}')]);
    expect(tokens).toBeDefined();
    const url = log.opened[0][0];
    expect(url.startsWith(`${AUTHORIZE}?client_id=${CLIENT}`)).toBe(true);
    for (const wanted of [
      "redirect_uri=http%3A%2F%2Flocalhost%3A51121%2Foauth-callback",
      "scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+",
      `code_challenge=${challenge("r1x64")}&code_challenge_method=S256&state=r2x32&access_type=offline&prompt=consent`,
    ]) {
      expect(url).toContain(wanted);
    }
  });

  test("the code and the refresh token go to google as a form", () => {
    const { tokens, log } = signed([reply(TOKENS), reply('{"cloudaicompanionProject":"proj-1"}')]);
    expect(tokens).toBeDefined();
    expect(log.sent[0].url).toBe(TOKEN);
    expect(log.sent[0].body).toContain("grant_type=authorization_code");
    expect(log.sent[0].body).toContain("code_verifier=r1x64");
    const refreshed = antigravity.refresh(tokensOf({ access_token: "a", refresh_token: "r0" }));
    expect([refreshed?.url, refreshed?.contentType]).toEqual([TOKEN, "application/x-www-form-urlencoded"]);
    expect(refreshed?.body).toContain("grant_type=refresh_token&refresh_token=r0");
    expect(refreshed?.body).toContain(`client_secret=${SECRET}`);
  });

  test("a refresh keeps the project, the refresh token and the email", () => {
    const previous = tokensOf({ access_token: "old", refresh_token: "r0", account_id: "proj-1", email: "me@example.com" });
    const now = "2026-11-29T12:00:00Z";
    const fresh = antigravity.tokens(200, '{"access_token":"new","expires_in":3599}', previous, now);
    expect([fresh.access_token, fresh.refresh_token]).toEqual(["new", "r0"]);
    expect(fresh.account_id).toBe("proj-1");
    expect(fresh.email).toBe("me@example.com");
    expect(fresh.expires_at).toBe("2026-11-29T12:59:59Z");
    expect(() => antigravity.tokens(400, '{"error":"invalid_grant"}', previous, now)).toThrow();
    expect(() => antigravity.tokens(200, '{"access_token":"a"}', null, now)).toThrow();
  });

  test("the project is read as a name or an object", () => {
    const project = (loaded: string) => signed([reply(TOKENS), reply(loaded)]).tokens?.account_id;
    expect(project('{"cloudaicompanionProject":"p-1"}')).toBe("p-1");
    expect(project('{"cloudaicompanionProject":{"id":"p-2"}}')).toBe("p-2");
    expect(signed([reply(TOKENS), reply('{"cloudaicompanionProject":""}')]).log.sent[2].url).toBe(ONBOARD);
    expect(signed([reply(TOKENS), reply("{}")]).log.sent[2].url).toBe(ONBOARD);
  });

  test("onboarding takes the default tier and waits until done", () => {
    expect(tier(onboardedWith({ allowedTiers: [{ id: "legacy-tier" }, { id: "standard-tier", isDefault: true }] }))).toBe("standard-tier");
    expect(tier(onboardedWith({ allowedTiers: [{ id: "legacy-tier" }] }))).toBe("legacy-tier");
    expect(tier(onboardedWith({ currentTier: { id: "g1-pro-tier" } }))).toBe("g1-pro-tier");
    const log = onboardedWith({});
    expect(tier(log)).toBe("free-tier");
    expect(JSON.parse(log.sent[2].body).metadata.ide_type).toBe("ANTIGRAVITY");
    expect(log.waits).toEqual([]);
  });

  test("the email comes from the user info", () => {
    const email = (info: string) => signed([reply(TOKENS), reply('{"cloudaicompanionProject":"p"}'), reply(info)]).tokens?.email ?? null;
    expect(email('{"email":"me@example.com","id":"1"}')).toBe("me@example.com");
    expect(email('{"id":"1"}')).toBeNull();
  });

  test("a turn goes to the daily host for the account's project", () => {
    const config = signedIn();
    expect(valid(antigravity, config)).toBe(true);
    const turn = encoded(antigravity, { model: "gemini-3.8-flash-high" }, null, config);
    expect(turn.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    const headers = turn.headers;
    expect(headers).toContainEqual(["authorization", "Bearer a"]);
    expect(headers.some(([name, value]) => name === "user-agent" && value.startsWith("antigravity/hub/"))).toBe(true);
    expect([turn.body.model, turn.body.project]).toEqual(["gemini-3.8-flash-high", "proj-1"]);
  });

  test("a credential without a project asks for a new sign-in", () => {
    const without = configOf({ auth: { access_token: "a", refresh_token: "r" } });
    expect(failed(() => validate(antigravity, without)).kind).toBe("unauthorized");
  });

  test("an empty catalog falls back to the known models", () => {
    expect(collect(antigravity, configOf(), () => ({ models: {} }))).toHaveLength(FALLBACK);
    expect(serves(providers, antigravity, "gemini-3.8-flash-high")).toBe(true);
    expect(serves(providers, antigravity, "claude-opus-5-5-high")).toBe(true);
  });

  test("the catalog is asked for the account's project", () => {
    const call = antigravity.catalog(configOf({ auth: { access_token: "tok", refresh_token: "r", account_id: "proj-1" } }));
    expect(call.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
    expect(call.body).toBe('{"project":"proj-1"}');
    expect(call.headers).toContainEqual(["authorization", "Bearer tok"]);
  });

  test("a map of models lists ids, names and limits without the editor's own", () => {
    const models = page({
      models: {
        "gemini-3.8-flash-high": { displayName: "Gemini 3.8 Flash (High)", maxTokens: 1_048_576, maxOutputTokens: 65_536 },
        "claude-opus-5-5-high": { displayName: "Claude Opus 5.5" },
        chat_20706: {},
        tab_flash_lite_preview: {},
        "gemini-3-pro-image": {},
      },
    });
    const ids = models.map((model) => model.id).sort();
    expect(ids).toEqual(["antigravity-subscription:claude-opus-5-5-high", "antigravity-subscription:gemini-3.8-flash-high"]);
    const gemini = models.find((model) => model.id.endsWith(":gemini-3.8-flash-high"));
    expect(gemini.label).toBe("Gemini 3.8 Flash (High)");
    expect(gemini.window).toBe(1_048_576);
    expect(gemini.capabilities.max_output_tokens).toBe(65_536);
  });

  test("a list of models and an unknown answer are read too", () => {
    const models = page({ models: [{ name: "models/gpt-oss-120b-medium" }] });
    expect(models[0].id).toBe("antigravity-subscription:gpt-oss-120b-medium");
    expect(models[0].capabilities.reasoning).toBe(false);
    expect(page({})).toEqual([]);
    expect(collect(antigravity, configOf(), () => ({}))).toHaveLength(FALLBACK);
  });

  test("a sign-in finds the account's project and email", () => {
    const { tokens, log } = signed([
      reply(TOKENS),
      reply('{"cloudaicompanionProject":"proj-1","currentTier":{"id":"free-tier"}}'),
      reply('{"email":"me@example.com"}'),
    ]);
    expect([tokens?.access_token, tokens?.account_id]).toEqual(["a", "proj-1"]);
    expect(tokens?.email).toBe("me@example.com");
    expect(log.opened[0][0].startsWith(AUTHORIZE)).toBe(true);
    expect(log.sent.map((request) => request.url)).toEqual([TOKEN, LOAD, USERINFO]);
  });

  test("an account without a project is onboarded until done", () => {
    const { tokens, log } = signed([
      reply(TOKENS),
      reply('{"allowedTiers":[{"id":"free-tier","isDefault":true}]}'),
      reply('{"done":false}'),
      reply('{"done":true,"response":{"cloudaicompanionProject":{"id":"proj-2"}}}'),
      [404, ""],
    ]);
    expect(tokens?.account_id).toBe("proj-2");
    expect(tokens?.email).toBeUndefined();
    expect(log.sent[2].body).toContain('"tier_id":"free-tier"');
    expect(log.waits).toEqual([5]);
  });

  test("without any project the shared default is used", () => {
    const { tokens } = signed([reply(TOKENS), [500, ""], [500, ""], [500, ""]]);
    expect(tokens?.account_id).toBe(DEFAULT_PROJECT);
  });

  test("a refused code fails the sign-in", () => {
    const host = new FakeHost({ replies: [[400, '{"error":"invalid_grant"}']], visits: [["/oauth-callback", "code=c&state=r2x32"]] });
    expect(antigravity.signedIn(host).error?.kind).toBe("unauthorized");
    expect(host.log.answered[0].startsWith("failed")).toBe(true);
  });

  test("each bucket reports the share of its quota already used", () => {
    const value = {
      groups: [
        {
          buckets: [
            { bucketId: "gemini-pro", displayName: "Gemini Pro", quotaInfo: { remainingFraction: 0.75, resetTime: "2026-11-29T00:00:00Z" } },
            { bucketId: "unmetered", quotaInfo: {} },
          ],
        },
      ],
    };
    const usage = antigravity.windows(value, "pt-BR");
    expect(usage.windows).toHaveLength(1);
    expect(usage.windows[0].label).toBe("Gemini Pro");
    expect(usage.windows[0].used_percent).toBe(25);
    expect(usage.windows[0].resets_at).toBe("2026-11-29T00:00:00Z");
  });

  test("a quota body that is not an object is refused", () => {
    expect(() => antigravity.windows([], "pt-BR")).toThrow();
  });
});

const READ = { name: "Read", description: "Reads", schema: { type: "object", properties: { file_path: { type: "string" } } } };

const turnOf = (model: string, effort: string, tools: boolean, most: number) => ({ model, effort, tools: tools ? [READ] : [], max_tokens: most, conversation: "SESSION" });

const credentials = configOf({ auth: { access_token: "access-1", refresh_token: "refresh-1", account_id: "account-1", expires_at: "2099-01-01T00:00:00Z" } });

function sentAtMost(model: string, effort: string, tools: boolean, most: number) {
  const body = encoded(antigravity, turnOf(model, effort, tools, most), null, credentials).body;
  const id: string = body.requestId;
  expect(id.startsWith("agent-")).toBe(true);
  expect(id.slice("agent-".length)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  body.requestId = "agent-ID";
  return body;
}

const sent = (model: string, effort: string, tools: boolean) => sentAtMost(model, effort, tools, 64000);

const WIRE: [string, string, boolean, string][] = [
  [
    "claude-opus-5-5-high",
    "medium",
    true,
    `{"model":"claude-opus-5-5-high","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"include_thoughts":true,"thinking_budget":32768}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"},"toolConfig":{"functionCallingConfig":{"mode":"VALIDATED"}},"tools":[{"functionDeclarations":[{"description":"Reads","name":"Read","parametersJsonSchema":{"properties":{"file_path":{"type":"string"}},"type":"object"}}]}]},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "claude-sonnet-5-5-thinking",
    "low",
    false,
    `{"model":"claude-sonnet-5-5-thinking","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"include_thoughts":true,"thinking_budget":8192}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"}},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "claude-sonnet-5-5",
    "high",
    true,
    `{"model":"claude-sonnet-5-5","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"},"toolConfig":{"functionCallingConfig":{"mode":"VALIDATED"}},"tools":[{"functionDeclarations":[{"description":"Reads","name":"Read","parametersJsonSchema":{"properties":{"file_path":{"type":"string"}},"type":"object"}}]}]},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gemini-3.8-flash-high",
    "medium",
    true,
    `{"model":"gemini-3.8-flash-high","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"},"tools":[{"functionDeclarations":[{"description":"Reads","name":"Read","parametersJsonSchema":{"properties":{"file_path":{"type":"string"}},"type":"object"}}]}]},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gemini-4-argon",
    "low",
    false,
    `{"model":"gemini-4-argon","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true,"thinkingLevel":"low"}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"}},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gemini-4-argon",
    "max",
    false,
    `{"model":"gemini-4-argon","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true,"thinkingLevel":"high"}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"}},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gemini-2.5-flash",
    "medium",
    false,
    `{"model":"gemini-2.5-flash","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true,"thinkingBudget":12288}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"}},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gemini-2.5-pro",
    "xhigh",
    false,
    `{"model":"gemini-2.5-pro","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true,"thinkingBudget":32768}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"}},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gemini-2.0-lite-minimal",
    "high",
    false,
    `{"model":"gemini-2.0-lite-minimal","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true,"thinkingBudget":4096}},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"}},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
  [
    "gpt-oss-120b-medium",
    "high",
    true,
    `{"model":"gpt-oss-120b-medium","project":"account-1","request":{"contents":[{"parts":[{"text":"hello"}],"role":"user"}],"generationConfig":{"maxOutputTokens":64000},"sessionId":"SESSION","systemInstruction":{"parts":[{"text":"Help the user."}],"role":"user"},"tools":[{"functionDeclarations":[{"description":"Reads","name":"Read","parametersJsonSchema":{"properties":{"file_path":{"type":"string"}},"type":"object"}}]}]},"requestId":"agent-ID","requestType":"agent","userAgent":"antigravity"}`,
  ],
];

describe("antigravity wire", () => {
  test("the body on the wire is the one sent before the rules moved to the provider", () => {
    for (const [model, effort, tools, wanted] of WIRE) {
      expect(sent(model, effort, tools)).toEqual(JSON.parse(wanted));
    }
  });

  test("a small output grows past the thinking budget", () => {
    expect(sentAtMost("claude-opus-5-5-high", "low", false, 8192).request.generationConfig).toEqual({
      maxOutputTokens: 40960,
      thinkingConfig: { include_thoughts: true, thinking_budget: 32768 },
    });
    expect(sentAtMost("gemini-4-argon", "low", false, 8192).request.generationConfig).toEqual({
      maxOutputTokens: 8192,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "low" },
    });
  });
});

describe("antigravity with a gemini api key", () => {
  const pasted = (key: string) => antigravity.pasted("api_key", { key });

  test("a gemini api key streams from the model's own path with the bare request", () => {
    const config = pasted("AIza-1");
    const turn = encoded(antigravity, turnOf("model-1", "high", false, 64000), null, config);
    const body = turn.body;
    expect(turn.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/model-1:streamGenerateContent?alt=sse",
    );
    const headers = turn.headers;
    expect(header(headers, "x-goog-api-key")).toBe("AIza-1");
    expect(header(headers, "authorization")).toBeUndefined();
    for (const absent of ["project", "model", "request", "requestId", "userAgent", "requestType", "sessionId"]) {
      expect(body[absent]).toBeUndefined();
    }
    expect(Array.isArray(body.contents)).toBe(true);
    expect(typeof body.generationConfig).toBe("object");
    expect(body.systemInstruction.parts[0].text).toBe("Help the user.");
    expect(basisOf(antigravity, config)).toBe("api");
  });

  test("a gemini api key lists the gemini models page by page", () => {
    const gemini = pasted("AIza-1");
    const first = antigravity.catalog(gemini, "");
    expect(first.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    expect(first.headers).toContainEqual(["x-goog-api-key", "AIza-1"]);
    expect(antigravity.catalog(gemini, "t 2").url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=t%202");
    const stream = ["generateContent", "streamGenerateContent"];
    const listed = {
      models: [
        { name: "models/gemini-4-neon", displayName: "Gemini 4 Neon", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, thinking: true, supportedGenerationMethods: stream },
        { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-3.1-flash-lite-image", supportedGenerationMethods: stream },
        { name: "models/gemma-4", supportedGenerationMethods: stream },
      ],
      nextPageToken: "t2",
    };
    const found = antigravity.page(gemini, listed);
    expect(found.next).toBe("t2");
    expect(found.models.map((model) => [model.label, model.window])).toEqual([["Gemini 4 Neon", 1_048_576]]);
    expect(found.models[0].id.endsWith(":gemini-4-neon")).toBe(true);
    expect(collect(antigravity, gemini, () => ({ models: [] }))).toHaveLength(0);
  });
});

describe("the short names of the ways", () => {
  test("every provider names its main way in each language", () => {
    for (const provider of providers) {
      const named = provider.declared.wayName;
      for (const language of ["en", "es", "pt"]) expect(typeof named?.[language] === "string" && named[language].trim() !== "").toBe(true);
    }
  });

  test("a way declared without the SDK helper names itself too", () => {
    const copilot = providers.find((provider) => provider.folder === "copilot");
    const ways = copilot?.ways("pt") ?? [];
    expect(ways.find((way: { key: string }) => way.key === "github_token")?.name).toBe("Token do GitHub");
  });
});

describe("the Gemini API key way", () => {
  const way = () => antigravity.ways("en").find((item: { key: string }) => item.key === "api_key");
  const on = (model: string, day: string) => priceIn(way().usage.prices, model, day);

  test("declares its own usage name, price date and pay-per-use prices", () => {
    expect(way().usage.name).toBe("Gemini API");
    expect(way().usage.priceDate).toBe("2026-11-30");
    expect(on("gemini-2.5-pro", "2026-11-30")).toMatchObject({ input: 1.25, output: 10, cacheRead: 0.125 });
    expect(on("gemini-2.5-pro", "2026-11-30").tiers[0]).toMatchObject({ above: 200_000, input: 2.5, output: 15 });
    expect(on("gemini-3.5-flash-lite", "2026-11-30")).toMatchObject({ input: 0.3, output: 2.5, cacheRead: 0.03 });
  });

  test("the announced price changes take over on their day", () => {
    for (const model of ["gemini-4-carbon", "gemini-4-argon"]) {
      expect(on(model, "2026-11-30")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 });
      expect(on(model, "2026-12-01")).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
    }
    for (const model of ["gemini-3.8-flash", "gemini-3.6-flash"]) {
      expect(on(model, "2026-12-31")).toMatchObject({ input: 0.75, output: 3.75, cacheRead: 0.075 });
      expect(on(model, "2027-01-01")).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.15 });
    }
    expect(on("gemini-4-neon", "2027-06-01")).toMatchObject({ input: 3, output: 15, cacheRead: 0.15 });
  });

  test("a model the API routes to another from a day is billed at that model's rates", () => {
    expect(on("gemini-2.5-pro", "2026-12-01")).toMatchObject({ input: 0.75, output: 3.75, cacheRead: 0.075, tiers: [] });
    expect(on("gemini-2.5-pro", "2027-01-01")).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.15 });
    expect(on("gemini-2.5-flash", "2026-12-01")).toMatchObject({ input: 0.3, output: 2.5, cacheRead: 0.03 });
  });

  test("grounding is charged per query from Gemini 3 and per grounded prompt on Gemini 2.5", () => {
    expect(on("gemini-4-argon", "2026-12-01").search).toBe(0.014);
    expect(on("gemini-3.1-flash-lite", "2026-11-30").search).toBe(0.014);
    expect(on("gemini-2.5-flash-lite", "2026-11-30").search).toBe(0.035);
    expect(on("gemini-2.5-pro", "2026-11-30").search).toBe(0.035);
    expect(on("gemini-2.5-pro", "2026-12-01").search).toBe(0.014);
  });
});
