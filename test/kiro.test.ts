import { describe, expect, test } from "bun:test";

import { challenge } from "./host.ts";
import {
  EFFORTS,
  FakeHost,
  baseOf,
  configOf,
  efforts,
  failed,
  header,
  modelOf,
  refreshable,
  shipped,
  tokensOf,
  valid,
} from "./provider.ts";
import { assistant, encoded, text, user } from "./turn.ts";

const kiro = await shipped("kiro");

const ARN = "arn:aws:codewhisperer:eu-central-1:699475941385:profile/EHGA3GRVQMUK";
const EAST = "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK";
const CHAT = "AmazonCodeWhispererStreamingService.GenerateAssistantResponse";
const MODELS = "KiroControlPlaneBearerService.ListAvailableModels";
const USAGE = "AmazonCodeWhispererService.GetUsageLimits";
const SEARCH = "AmazonCodeWhispererStreamingService.InvokeMCP";
const STREAMING =
  "aws-sdk-rust/1.10.0 ua/2.1 api/codewhispererstreaming/0.1.19636 os/macos lang/rust/1.94.1 md/appVersion-3.6.0 app/AmazonQ-For-CLI";
const RUNTIME =
  "aws-sdk-rust/1.10.0 ua/2.1 api/codewhispererruntime/0.1.19636 os/macos lang/rust/1.94.1 md/appVersion-3.6.0 app/AmazonQ-For-CLI";
const REFRESH = "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken";
const NOW = "2026-11-29T10:00:00Z";

const signedIn = (arn: string) => configOf({ auth: { access_token: "a", refresh_token: "r", account_id: arn } });

const listed = (value: unknown) => kiro.page(configOf(), value).models;

const model = (id: string) => modelOf(`kiro-subscription:${id}`, id);

function sent(chosen: any, effort: string) {
  const body = encoded(kiro, { model: chosen.id.split(":").pop(), effort }, chosen, signedIn(ARN)).body;
  expect(body.output_config).toBeUndefined();
  return body.additionalModelRequestFields ?? null;
}

const schema = (field: string, levels: string[]) => ({ properties: { [field]: { properties: { effort: { enum: levels } } } } });

describe("kiro", () => {
  test("an answer keeps the profile arn and its lifetime", () => {
    const body = JSON.stringify({ accessToken: "a", refreshToken: "r", profileArn: EAST, expiresIn: 3600 });
    const fresh = kiro.tokens(200, body, null, NOW);
    expect([fresh.access_token, fresh.refresh_token]).toEqual(["a", "r"]);
    expect(fresh.account_id).toBe(EAST);
    expect(fresh.expires_at).toBe("2026-11-29T11:00:00Z");
  });

  test("a refresh keeps what the answer omits and failures sign out", () => {
    const previous = tokensOf({ access_token: "old", refresh_token: "r0", account_id: EAST });
    const request = kiro.refresh(previous);
    expect(request?.url).toBe(REFRESH);
    expect(JSON.parse(request?.body ?? "")).toEqual({ refreshToken: "r0" });
    const fresh = kiro.tokens(200, JSON.stringify({ accessToken: "new" }), previous, NOW);
    expect([fresh.refresh_token, fresh.account_id]).toEqual(["r0", EAST]);
    expect(failed(() => kiro.tokens(401, "{}", previous, NOW)).kind).toBe("unauthorized");
    expect(() => kiro.tokens(200, JSON.stringify({ accessToken: "a", refreshToken: "r" }), null, NOW)).toThrow();
  });

  test("the profile arn picks the region of both services", () => {
    expect(baseOf(kiro, signedIn(ARN))).toBe("https://runtime.eu-central-1.kiro.dev");
    expect(kiro.catalog(signedIn(ARN)).url).toBe("https://management.eu-central-1.kiro.dev/");
    expect(baseOf(kiro, signedIn(""))).toBe("https://runtime.us-east-1.kiro.dev");
    expect(baseOf(kiro, signedIn("arn:aws:codewhisperer:evil.host/x:1:p"))).toBe("https://runtime.us-east-1.kiro.dev");
  });

  test("a turn names the bare model and the account", () => {
    const messages = [user(text("a")), assistant(text("b")), user(text("c"))];
    const body = encoded(kiro, { model: "claude-sonnet-4.5", messages }, null, signedIn(ARN)).body;
    expect(body.conversationState.currentMessage.userInputMessage.modelId).toBe("claude-sonnet-4.5");
    expect(body.conversationState.history[0].userInputMessage.modelId).toBe("claude-sonnet-4.5");
    expect(body.conversationState.history[0].userInputMessage.origin).toBe("KIRO_CLI");
    expect(body.profileArn).toBe(ARN);
    expect(body.conversationState.currentMessage.userInputMessage.origin).toBe("KIRO_CLI");
  });

  test("a turn asks a thinking model for its effort beside the conversation", () => {
    const turn = (chosen: any, effort: string) => encoded(kiro, { model: chosen.id.split(":").pop(), effort }, chosen, signedIn(ARN)).body;
    const body = turn(model("claude-opus-4.6"), "xhigh");
    expect(body.additionalModelRequestFields).toEqual({ output_config: { effort: "high" } });
    expect(body.output_config).toBeUndefined();
    const plain = turn(model("claude-sonnet-4.5"), "high");
    expect(plain.additionalModelRequestFields).toBeUndefined();
    expect(plain.output_config).toBeUndefined();
  });

  test("it is served from the profile's region with its token", () => {
    const config = signedIn(ARN);
    expect(valid(kiro, config)).toBe(true);
    expect(baseOf(kiro, config)).toBe("https://runtime.eu-central-1.kiro.dev");
    const headers = kiro.headers(config);
    expect(headers).toContainEqual(["authorization", "Bearer a"]);
    expect(headers).toContainEqual(["x-amz-target", CHAT]);
    expect(header(headers, "user-agent")).toBe(STREAMING);
    expect(header(kiro.catalog(config).headers, "user-agent")).toBe(RUNTIME);
    expect(headers).toContainEqual(["x-amz-user-agent", STREAMING]);
    expect(valid(kiro, signedIn(""))).toBe(false);
  });

  test("a page lists ids, names and limits", () => {
    const page = kiro.page(configOf(), {
      defaultModel: { modelId: "auto" },
      models: [
        { modelId: "auto", modelName: "auto", tokenLimits: { maxInputTokens: 1000000, maxOutputTokens: 64000 } },
        { modelId: "glm-5", modelName: "glm-5", tokenLimits: { maxInputTokens: 200000 } },
        { modelName: "nameless" },
      ],
      nextToken: "n2",
    });
    expect(page.models.map((found) => found.id)).toEqual(["kiro-subscription:auto", "kiro-subscription:glm-5"]);
    expect(page.models[0].window).toBe(1_000_000);
    expect(page.models[0].capabilities.max_output_tokens).toBe(64_000);
    expect(page.next).toBe("n2");
  });

  test("the catalog offers the efforts each model accepts", () => {
    const models = listed({
      models: [
        { modelId: "claude-opus-4.6", additionalModelRequestFieldsSchema: schema("output_config", ["low", "medium", "high", "max"]) },
        { modelId: "claude-opus-4.8" },
        { modelId: "claude-sonnet-4.5" },
        { modelId: "claude-haiku-4.5" },
        { modelId: "auto" },
      ],
    });
    const offered = models.map(efforts);
    expect(offered[0]).toEqual(["low", "medium", "high", "max"]);
    expect(offered[1]).toEqual(EFFORTS);
    expect(offered.slice(2).every((levels) => levels.length === 0)).toBe(true);
  });

  test("the catalog is asked of the profile's management service", () => {
    const config = configOf({ auth: { access_token: "tok", refresh_token: "r", account_id: "arn:aws:codewhisperer:us-east-1:1:profile/P" } });
    const call = kiro.catalog(config);
    expect(call.url).toBe("https://management.us-east-1.kiro.dev/");
    expect(call.headers).toContainEqual(["x-amz-target", MODELS]);
    expect(call.headers).toContainEqual(["authorization", "Bearer tok"]);
  });

  test("the request names the cli, the account and the page", () => {
    const body = (after: string) => JSON.parse(kiro.catalog(signedIn("arn:p"), after).body ?? "{}");
    expect(body("")).toEqual({ origin: "KIRO_CLI", profileArn: "arn:p" });
    expect(body("n2").nextToken).toBe("n2");
    expect(() => kiro.page(configOf(), {})).toThrow();
  });

  test("each effort goes to the output config of a claude model", () => {
    for (const effort of EFFORTS) expect(sent(model("claude-opus-4.8"), effort)).toEqual({ output_config: { effort } });
  });

  test("an effort the model lacks falls to the next one below", () => {
    const sonnet = model("claude-sonnet-4.6");
    expect(sent(sonnet, "xhigh")).toEqual({ output_config: { effort: "high" } });
    expect(sent(sonnet, "max")).toEqual({ output_config: { effort: "max" } });
  });

  test("the schema of the catalog names the field and the levels", () => {
    const opus = {
      properties: {
        output_config: { properties: { effort: { enum: ["low", "high"] } } },
        thinking: { properties: { type: { enum: ["adaptive", "disabled"] } } },
      },
    };
    const models = listed({
      models: [
        { modelId: "gpt-5.6-sol", additionalModelRequestFieldsSchema: schema("reasoning", ["none", "low", "medium", "high", "xhigh", "max"]) },
        { modelId: "claude-opus-5", additionalModelRequestFieldsSchema: opus },
        { modelId: "glm-5", additionalModelRequestFieldsSchema: { properties: {} } },
      ],
    });
    expect(sent(models[0], "low")).toEqual({ reasoning: { effort: "low" } });
    expect(sent(models[1], "medium")).toEqual({ output_config: { effort: "low" } });
    expect(models[2].capabilities.reasoning).toBe(false);
    expect(models[2].capabilities.reasoning_levels).toEqual([]);
  });

  test("models without effort controls get no extra fields", () => {
    for (const id of ["claude-sonnet-4.5", "claude-haiku-4.5", "auto", "glm-5", "claude-opus-4.1"]) expect(sent(model(id), "high")).toBeNull();
    const unchosen = encoded(kiro, { effort: "high" }, null, signedIn(ARN)).body;
    expect([unchosen.output_config, unchosen.additionalModelRequestFields]).toEqual([undefined, undefined]);
  });

  test("the known claude families read their version", () => {
    const ids = ["claude-opus-4.6", "claude-opus-5", "claude-sonnet-5.5", "claude-sonnet-4.5", "claude-haiku-5"];
    const levels = listed({ models: ids.map((modelId) => ({ modelId })) }).map((found) => found.capabilities?.reasoning_levels ?? []);
    expect(levels[0]).toEqual(["low", "medium", "high", "max"]);
    expect(levels[1]).toEqual(EFFORTS);
    expect(levels[2]).toEqual(EFFORTS);
    expect(levels[3]).toEqual([]);
    expect(levels[4]).toEqual([]);
  });

  test("credits, trial and bonus each become a window with their own reset", () => {
    const value = {
      daysUntilReset: 7,
      nextDateReset: 1_795_456_800.0,
      subscriptionInfo: { subscriptionTitle: "KIRO PRO+", type: "Q_DEVELOPER_STANDALONE_PRO_PLUS" },
      usageBreakdownList: [
        {
          resourceType: "CREDIT",
          displayName: "Credit",
          displayNamePlural: "Credits",
          currentUsage: 412,
          currentUsageWithPrecision: 412.5,
          usageLimit: 2000,
          usageLimitWithPrecision: 2000.0,
          freeTrialInfo: { freeTrialStatus: "ACTIVE", currentUsageWithPrecision: 50.0, usageLimitWithPrecision: 500.0, freeTrialExpiry: 1_795_888_800 },
          bonuses: [
            { displayName: "Welcome bonus", currentUsage: 10, usageLimit: 100, expiresAt: "2026-12-01T00:00:00Z", status: "ACTIVE" },
            { displayName: "Old bonus", currentUsage: 1, usageLimit: 10, status: "EXPIRED" },
          ],
        },
      ],
    };
    const usage = kiro.windows(value, "pt-BR");
    expect(usage.plan).toBe("KIRO PRO+");
    expect(usage.windows.map((found) => [found.id, found.label, found.used_percent, found.resets_at])).toEqual([
      ["credit", "Credits · 412.5 de 2000", 20.625, "2026-11-23T18:00:00Z"],
      ["credit_trial", "Credits (teste gratuito) · 50 de 500", 10.0, "2026-11-28T18:00:00Z"],
      ["credit_bonus_0", "Welcome bonus · 10 de 100", 10.0, "2026-12-01T00:00:00Z"],
    ]);
    expect(usage.windows[0].starts_at).toBe("2026-10-23T18:00:00Z");
  });

  test("a breakdown without a limit is skipped and the plan falls back to the type", () => {
    const value = {
      subscriptionInfo: { type: "Q_DEVELOPER_STANDALONE_FREE" },
      usageBreakdownList: [
        { resourceType: "AGENTIC_REQUEST", currentUsage: 3, usageLimit: 0 },
        { resourceType: "AGENTIC_REQUEST", displayNamePlural: "Requests", currentUsage: 30, usageLimit: 50, nextDateReset: "2026-12-01T00:00:00Z" },
      ],
    };
    const usage = kiro.windows(value, "pt-BR");
    expect(usage.plan).toBe("Q DEVELOPER STANDALONE FREE");
    expect(usage.windows).toHaveLength(1);
    expect(usage.windows[0].label).toBe("Requests · 30 de 50");
    expect(usage.windows[0].used_percent).toBeCloseTo(60, 10);
  });

  test("an answer without a breakdown is an error", () => {
    expect(() => kiro.windows({ message: "nope" }, "pt-BR")).toThrow();
  });

  test("the call goes to the profile region with the usage target", () => {
    const config = configOf({ auth: { access_token: "tok", refresh_token: "r", account_id: "arn:aws:codewhisperer:eu-central-1:1:profile/X" } });
    const call = kiro.limits(config);
    expect(call?.url).toBe("https://q.eu-central-1.amazonaws.com/");
    expect(call?.headers).toContainEqual(["x-amz-target", USAGE]);
    expect(JSON.parse(call?.body ?? "{}").profileArn).toBe("arn:aws:codewhisperer:eu-central-1:1:profile/X");
  });
});

describe("kiro client", () => {
  const key = () => configOf({ auth: { access_token: "tok-1", refresh_token: "ref-1", account_id: ARN, expires_at: "2099-01-01T00:00:00Z" } });
  test("a turn goes to the profile's runtime and folds the tool call", () => {
    const config = key();
    const sent = encoded(kiro, { model: "claude-haiku-4.5" }, null, config);
    expect(sent.url).toBe("https://runtime.eu-central-1.kiro.dev/");
    expect(sent.framing).toBe("binary");
    const headers = sent.headers;
    expect(header(headers, "authorization")).toBe("Bearer tok-1");
    expect(header(headers, "x-amz-target")).toBe(CHAT);
    expect(header(headers, "content-type")).toBe("application/x-amz-json-1.0");
    const body = sent.body;
    expect(body.profileArn).toBe(ARN);
    expect(body.conversationState.currentMessage.userInputMessage.modelId).toBe("claude-haiku-4.5");
    expect(body.conversationState.currentMessage.userInputMessage.content).toBe("Help the user.\n\nhello");
  });

  test("a rejected token is refreshed once and the turn replayed", () => {
    expect(kiro.retriesAfterRefresh(403)).toBe(true);
    expect(kiro.retriesAfterRefresh(401)).toBe(true);
    expect(kiro.retriesAfterRefresh(500)).toBe(false);
    const config = key();
    const request = kiro.refresh(config.auth);
    expect(request?.url).toBe(REFRESH);
    expect(JSON.parse(request?.body ?? "")).toEqual({ refreshToken: "ref-1" });
    const refreshed = JSON.stringify({ accessToken: "tok-2", refreshToken: "ref-2", profileArn: ARN, expiresIn: 3600 });
    const fresh = kiro.tokens(200, refreshed, config.auth, NOW);
    expect(fresh.refresh_token).toBe("ref-2");
    expect(header(kiro.headers(configOf({ auth: fresh })), "authorization")).toBe("Bearer tok-2");
  });

  test("a refused refresh signs out", () => {
    expect(failed(() => kiro.tokens(401, JSON.stringify({ message: "Bad credentials" }), key().auth, NOW)).kind).toBe("unauthorized");
  });

  test("the catalog comes from the management service", () => {
    const config = key();
    const call = kiro.catalog(config);
    expect(call.url).toBe("https://management.eu-central-1.kiro.dev/");
    expect(header(call.headers, "x-amz-target")).toBe(MODELS);
    expect(JSON.parse(call.body ?? "{}")).toEqual({ origin: "KIRO_CLI", profileArn: ARN });
    const page = {
      defaultModel: { modelId: "auto" },
      models: [
        { modelId: "auto", modelName: "auto", tokenLimits: { maxInputTokens: 1000000, maxOutputTokens: 64000 } },
        { modelId: "claude-sonnet-4.5", modelName: "claude-sonnet-4.5", tokenLimits: { maxInputTokens: 200000 } },
      ],
    };
    const models = kiro.page(config, page).models;
    expect(models.map((found) => found.id)).toEqual(["kiro-subscription:auto", "kiro-subscription:claude-sonnet-4.5"]);
    expect(models.every((found) => found.provider === "kiro-subscription")).toBe(true);
  });

  const searched = (found: unknown) => ({
    jsonrpc: "2.0",
    id: "1",
    result: { content: [{ type: "text", text: JSON.stringify(found) }], isError: false },
  });

  test("a web search is an mcp tool call on the runtime and its hits are read", () => {
    const found = {
      results: [{ title: "Rust 1.90", url: "https://blog.rust-lang.org/1.90", snippet: "Released today.", domain: "rust-lang.org" }],
      totalResults: 1,
      query: "rust 1.90",
      error: null,
    };
    expect(kiro.hits(searched(found))).toEqual([{ title: "Rust 1.90", url: "https://blog.rust-lang.org/1.90", snippet: "Released today." }]);
    const call = kiro.search(key(), "rust 1.90");
    expect(call?.url).toBe("https://runtime.eu-central-1.kiro.dev/");
    expect(header(call?.headers ?? [], "x-amz-target")).toBe(SEARCH);
    expect(header(call?.headers ?? [], "authorization")).toBe("Bearer tok-1");
    const body = JSON.parse(call?.body ?? "{}");
    expect([body.jsonrpc, body.method]).toEqual(["2.0", "tools/call"]);
    expect(body.params).toEqual({ name: "web_search", arguments: { query: "rust 1.90" } });
  });

  test("a search the service refuses is an error with its reason", () => {
    const refused = { jsonrpc: "2.0", id: "1", error: { code: -32602, message: "Invalid tool parameters provided" } };
    const error = failed(() => kiro.hits(refused));
    expect(error.kind).toBe("invalid");
    expect(error.message).toContain("Invalid tool parameters");
  });
});

describe("kiro sign-in", () => {
  const SIGNED_ARN = "arn:aws:codewhisperer:us-east-1:111122223333:profile/ABCDEF";
  const TOKEN = "https://prod.us-east-1.auth.desktop.kiro.dev/oauth/token";
  const PROFILES = "AmazonCodeWhispererService.ListAvailableProfiles";
  const REDIRECT = "http://127.0.0.1:49153/oauth/callback";
  const ORGANIZATION = "login_option=awsidc&issuer_url=https%3A%2F%2Facme.awsapps.com%2Fstart&idc_region=eu-west-1&state=r2x32";

  function signed(replies: [number, unknown][], visits: [string, string][]) {
    const host = new FakeHost({ replies, visits });
    const outcome = kiro.signedIn(host);
    let tokens: Record<string, any> | undefined;
    let error = outcome.error;
    if (outcome.config) {
      try {
        tokens = refreshable(outcome.config);
      } catch (failure) {
        error = failure as any;
      }
    }
    return { tokens, error, log: host.log };
  }

  const reply = (body: string): [number, unknown] => [200, body];

  const organization = (visit: string) =>
    signed(
      [
        reply(JSON.stringify({ clientId: "cid", clientSecret: "secret" })),
        reply(JSON.stringify({ accessToken: "a", refreshToken: "r", expiresIn: 900 })),
        [403, ""],
        reply(JSON.stringify({ profiles: [{ arn: SIGNED_ARN, profileName: "Acme" }] })),
      ],
      [
        ["/signin/callback", visit],
        ["/oauth/callback", "code=org-code&state=r4x32"],
      ],
    );

  const social = (query: string) =>
    signed([reply(JSON.stringify({ accessToken: "a", refreshToken: "r", profileArn: SIGNED_ARN }))], [["/oauth/callback", query]]);

  function refused(visit: string): string {
    const outcome = signed([], [["/signin/callback", visit]]);
    expect(outcome.log.sent).toEqual([]);
    expect(outcome.log.answered[0].startsWith("failed")).toBe(true);
    expect(outcome.error).toBeDefined();
    return outcome.error?.message ?? "";
  }

  const body = (text: string) => JSON.parse(text);

  test("the portal gets the loopback origin and the challenge", () => {
    const outcome = social("login_option=google&code=c&state=r2x32");
    expect(outcome.tokens).toBeDefined();
    expect(outcome.log.opened).toEqual([
      [
        `https://app.kiro.dev/signin?state=r2x32&code_challenge=${challenge("r1x64")}&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A49153&redirect_from=kirocli`,
        null,
      ],
    ]);
  });

  test("the code is exchanged for the redirect with the picked sign-in", () => {
    const outcome = social("login_option=google&code=c&state=s");
    expect(outcome.tokens).toBeDefined();
    expect(outcome.log.sent[0].url).toBe(TOKEN);
    expect(body(outcome.log.sent[0].body)).toEqual({
      code: "c",
      code_verifier: "r1x64",
      redirect_uri: "http://localhost:49153/oauth/callback?login_option=google",
    });
  });

  test("only google and github codes go to kiro's auth service", () => {
    const other = social("login_option=facebook&code=c");
    expect(other.error?.kind).toBe("unauthorized");
    expect(other.error?.message).toContain("facebook");
    expect(social("code=c").error).toBeDefined();
    expect(social("login_option=github&code=c").tokens).toBeDefined();
  });

  test("the portal names an organization's start url and region", () => {
    const outcome = organization(ORGANIZATION);
    expect(outcome.tokens).toBeDefined();
    expect(outcome.log.sent[0].url).toBe("https://oidc.eu-west-1.amazonaws.com/client/register");
    expect(body(outcome.log.sent[0].body).issuerUrl).toBe("https://acme.awsapps.com/start");
    expect(social("login_option=google&code=c&state=s").log.sent[0].url).toBe(TOKEN);
    const builder = organization("login_option=builderid&state=s");
    expect(builder.log.sent[0].url).toBe("https://oidc.us-east-1.amazonaws.com/client/register");
    expect(body(builder.log.sent[0].body).issuerUrl).toBe("https://view.awsapps.com/start");
  });

  test("an organization answer without its start url or region says so", () => {
    expect(refused("login_option=awsidc&issuer_url=&amplitude_device_id=")).toContain("issuer_url");
    expect(refused("login_option=awsidc&issuer_url=https%3A%2F%2Fa.example")).toContain("region");
    expect(refused("login_option=awsidc&issuer_url=https%3A%2F%2Fa.example&idc_region=evil.host%2Fx")).toContain("is not an AWS region");
    expect(refused("login_option=awsidc&issuer_url=http%3A%2F%2Fa.example&idc_region=us-east-1")).toContain("not https");
  });

  test("the client registers with the region and the browser authorizes there", () => {
    const outcome = organization(ORGANIZATION);
    expect(outcome.tokens).toBeDefined();
    const registered = body(outcome.log.sent[0].body);
    expect(registered.issuerUrl).toBe("https://acme.awsapps.com/start");
    expect(registered.clientName).toBe("Kiro CLI");
    expect(registered.redirectUris).toEqual([REDIRECT]);
    expect(registered.grantTypes).toEqual(["authorization_code", "refresh_token"]);
    expect(outcome.log.answered[0]).toBe(
      `redirect https://oidc.eu-west-1.amazonaws.com/authorize?response_type=code&client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A49153%2Foauth%2Fcallback&scopes=codewhisperer%3Acompletions+codewhisperer%3Aanalysis+codewhisperer%3Aconversations&state=r4x32&code_challenge=${challenge("r3x64")}&code_challenge_method=S256`,
    );
    const unregistered = signed([[400, "{}"]], [["/signin/callback", ORGANIZATION]]);
    expect(unregistered.error).toBeDefined();
    expect(unregistered.log.answered[0].startsWith("failed")).toBe(true);
  });

  test("the code and later the refresh token go to the region's token endpoint", () => {
    const outcome = organization(ORGANIZATION);
    const fresh = outcome.tokens ?? {};
    expect(outcome.log.sent[1].url).toBe("https://oidc.eu-west-1.amazonaws.com/token");
    expect(body(outcome.log.sent[1].body)).toEqual({
      clientId: "cid",
      clientSecret: "secret",
      grantType: "authorization_code",
      code: "org-code",
      redirectUri: REDIRECT,
      codeVerifier: "r3x64",
    });
    expect([fresh.access_token, fresh.refresh_token]).toEqual(["a", "r"]);
    expect(fresh.expires_at).toBe("1970-01-01T00:15:00Z");
    expect(fresh.client).toEqual({ region: "eu-west-1", client_id: "cid", client_secret: "secret" });
    const refresh = kiro.refresh(fresh);
    expect(refresh?.url).toBe("https://oidc.eu-west-1.amazonaws.com/token");
    expect(body(refresh?.body ?? "").grantType).toBe("refresh_token");
    expect(body(refresh?.body ?? "").refreshToken).toBe("r");
    const renewed = kiro.tokens(200, JSON.stringify({ accessToken: "b" }), fresh, NOW);
    expect([renewed.refresh_token, renewed.account_id]).toEqual(["r", SIGNED_ARN]);
    expect(renewed.client).toBeDefined();
    expect(() => kiro.tokens(400, "{}", fresh, NOW)).toThrow();
  });

  test("the profile comes from the first listed", () => {
    const outcome = organization(ORGANIZATION);
    expect(outcome.tokens?.account_id).toBe(SIGNED_ARN);
    expect(outcome.log.sent.slice(2, 4).map((sent) => sent.url)).toEqual(["https://q.us-east-1.amazonaws.com/", "https://q.eu-central-1.amazonaws.com/"]);
    const asked = outcome.log.sent[3].headers;
    expect(asked).toContainEqual(["x-amz-target", PROFILES]);
    expect(asked).toContainEqual(["authorization", "Bearer a"]);
    const empty = signed(
      [reply(JSON.stringify({ clientId: "cid", clientSecret: "secret" })), reply(JSON.stringify({ accessToken: "a", refreshToken: "r" })), [200, JSON.stringify({ profiles: [] })], [403, ""]],
      [
        ["/signin/callback", ORGANIZATION],
        ["/oauth/callback", "code=c&state=r4x32"],
      ],
    );
    expect(empty.error?.message).toContain("no Kiro profile");
  });

  test("an organization sign-in goes on to its identity center in the same tab", () => {
    const outcome = organization(ORGANIZATION);
    const tokens = outcome.tokens ?? {};
    expect([tokens.access_token, tokens.account_id]).toEqual(["a", SIGNED_ARN]);
    expect(tokens.client).toBeDefined();
    expect(outcome.log.opened[0][0].startsWith("https://app.kiro.dev/signin?")).toBe(true);
    expect(outcome.log.answered[0].startsWith("redirect https://oidc.eu-west-1.amazonaws.com/authorize?")).toBe(true);
    expect(outcome.log.answered[1]).toBe("done");
    expect(outcome.log.sent.map((sent) => sent.url)).toEqual([
      "https://oidc.eu-west-1.amazonaws.com/client/register",
      "https://oidc.eu-west-1.amazonaws.com/token",
      "https://q.us-east-1.amazonaws.com/",
      "https://q.eu-central-1.amazonaws.com/",
      "https://q.us-east-1.amazonaws.com/",
    ]);
    expect(outcome.log.sent[1].body).toContain('"code":"org-code"');
  });

  test("an organization answer without its start url fails in the tab and the terminal", () => {
    expect(refused("login_option=awsidc&issuer_url=&amplitude_device_id=&state=r2x32")).toContain("issuer_url");
  });

  test("an account without a profile is told so", () => {
    const outcome = signed(
      [reply(JSON.stringify({ clientId: "cid", clientSecret: "secret" })), reply(JSON.stringify({ accessToken: "a", refreshToken: "r" })), [403, ""], reply(JSON.stringify({ profiles: [] }))],
      [
        ["/signin/callback", "login_option=builderid&state=r2x32"],
        ["/oauth/callback", "code=c&state=r4x32"],
      ],
    );
    expect(outcome.error?.message).toContain("no Kiro profile");
  });

  test("a social sign-in exchanges its code with kiro", () => {
    const outcome = social("login_option=google&code=c&state=r2x32");
    expect(outcome.tokens?.account_id).toBe(SIGNED_ARN);
    expect(outcome.log.sent[0].url).toBe(TOKEN);
  });

  const answered = (answer: [number, unknown]) =>
    signed([reply(JSON.stringify({ accessToken: "a", refreshToken: "r", profileArn: SIGNED_ARN })), answer], [["/oauth/callback", "login_option=google&code=c&state=r2x32"]]);

  test("the account is shown by its email, which a refresh keeps", () => {
    const outcome = answered(reply(JSON.stringify({ userInfo: { email: "ana@example.com", userId: "u" } })));
    expect(outcome.tokens?.email).toBe("ana@example.com");
    const asked = outcome.log.sent[1];
    expect(asked.url).toBe("https://q.us-east-1.amazonaws.com/");
    expect(asked.headers).toContainEqual(["x-amz-target", USAGE]);
    expect(body(asked.body)).toEqual({ origin: "KIRO_CLI", profileArn: SIGNED_ARN, isEmailRequired: true });
    const renewed = kiro.tokens(200, JSON.stringify({ accessToken: "b" }), outcome.tokens as any, NOW);
    expect([renewed.email, renewed.account_id]).toEqual(["ana@example.com", SIGNED_ARN]);
    expect([outcome.tokens, renewed].map((auth) => kiro.accountKey(configOf({ auth })))).toEqual(["u", "u"]);
  });

  test("two people on the shared profile are told apart without an email", () => {
    const key = (answer: [number, unknown]) => kiro.accountKey(configOf({ auth: answered(answer).tokens }));
    const keyed = ["u-1", "u-2"].map((userId) => key(reply(JSON.stringify({ userInfo: { userId } }))));
    expect(keyed).toEqual(["u-1", "u-2"]);
    expect([key([403, ""]), key(reply("{}"))]).toEqual([null, null]);
  });

  test("without an email the account is kept by its profile and shown by the short name", () => {
    for (const answer of [[403, ""], reply("{}"), reply(JSON.stringify({ userInfo: { email: "none" } })), reply("not json")] as [number, unknown][]) {
      const outcome = answered(answer);
      expect(outcome.tokens?.email ?? null).toBeNull();
      expect(outcome.tokens?.account_id).toBe(SIGNED_ARN);
    }
    expect(organization(ORGANIZATION).tokens?.email ?? null).toBeNull();
    expect(kiro.accountName(SIGNED_ARN)).toBe("profile/ABCDEF");
    for (const kept of ["ana@example.com", "arn:short", ""]) expect(kiro.accountName(kept)).toBe(kept);
  });
});
