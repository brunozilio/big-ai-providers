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
  methodOf,
  modelOf,
  needsRefresh,
  parse,
  refreshable,
  requestShape,
  shipped,
  tokensOf,
  valid,
} from "./provider.ts";

const grok = await shipped("grok");

const CLIENT = "b1a00492-073a-47ea-816f-4c329264a828";
const CODE = "https://auth.x.ai/oauth2/device/code";
const TOKEN = "https://auth.x.ai/oauth2/token";

const signedIn = () => configOf({ auth: tokensOf({ access_token: "a", refresh_token: "r" }) });

const code = (interval: number, expiresIn: number): [number, unknown] => [
  200,
  {
    device_code: "dc",
    user_code: "AB-12",
    verification_uri: "https://accounts.x.ai/device",
    verification_uri_complete: "https://accounts.x.ai/device?code=AB-12",
    interval,
    expires_in: expiresIn,
  },
];

const granted = (): [number, unknown] => [200, { access_token: "at", refresh_token: "rt", expires_in: 21600 }];

function signed(replies: [number, unknown][]) {
  const host = new FakeHost({ replies });
  return { ...grok.signedIn(host), host };
}

const sent = (model: string, effort: string, chosen: unknown = null) =>
  requestShape(grok, chosen, { model, reasoning: { effort, summary: "auto" } });

describe("grok loads", () => {
  test("grok loads and answers through its script", () => {
    expect([grok.id, grok.wire(), grok.path(), grok.rank]).toEqual(["grok-subscription", "responses", "/responses", 60]);
    expect(grok.logo.startsWith("<svg")).toBe(true);
    const config = signedIn();
    expect(valid(grok, config)).toBe(true);
    expect(baseOf(grok, config)).toBe("https://api.x.ai/v1");
    expect(grok.headers(config)).toContainEqual(["authorization", "Bearer a"]);
    expect(grok.refresh(config.auth)?.body).toContain("refresh_token=r");
    const page = { data: [{ id: "grok-4.6", context_windows: [256000, 500000] }, { id: "grok-imagine" }] };
    const models = collect(grok, configOf(), () => page);
    expect(models).toHaveLength(1);
    expect(models[0].window).toBe(500000);
  });

  test("grok signs in with a device code", () => {
    const { config, host } = signed([code(5, 600), [400, { error: "slow_down" }], granted()]);
    expect(config?.auth.access_token).toBe("at");
    expect(host.waits).toEqual([5, 10]);
  });

  test("a provider runs here only when the build offers all it needs", () => {
    expect(grok.needs).toEqual([]);
  });
});

describe("grok", () => {
  test("a subscription needs both tokens", () => {
    expect(valid(grok, signedIn())).toBe(true);
    expect(valid(grok, configOf({ auth: bearer("a") }))).toBe(false);
    expect(failed(() => parse(grok, "xai-key")).kind).toBe("unauthorized");
  });

  test("turns go to the xai responses api with the bearer", () => {
    const config = signedIn();
    expect(baseOf(grok, config)).toBe("https://api.x.ai/v1");
    expect(grok.headers(config)).toContainEqual(["authorization", "Bearer a"]);
    expect(grok.path()).toBe("/responses");
  });

  test("a refresh is a form to the xai token endpoint", () => {
    const request = grok.refresh(tokensOf({ access_token: "a", refresh_token: "r0" }));
    expect(request?.url).toBe(TOKEN);
    expect(request?.contentType).toBe("application/x-www-form-urlencoded");
    expect(request?.body).toContain("grant_type=refresh_token");
    expect(request?.body).toContain("refresh_token=r0");
    expect(request?.body).toContain(`client_id=${CLIENT}`);
  });

  test("a rotated refresh token replaces the old one", () => {
    const previous = tokensOf({ access_token: "old", refresh_token: "r0" });
    const body = JSON.stringify({ access_token: "new", refresh_token: "r1", expires_in: 21600 });
    const fresh = grok.tokens(200, body, previous, new Date().toISOString());
    expect([fresh.access_token, fresh.refresh_token]).toEqual(["new", "r1"]);
  });

  test("the catalog keeps grok chat models with their largest window", () => {
    const page = {
      data: [
        { id: "grok-4.6", context_windows: [256000, 500000] },
        { id: "grok-4.20-0309-non-reasoning", context_window: 2000000 },
        { id: "grok-imagine-image" },
        { id: "grok-composer-2.5-fast", supports_reasoning_effort: false },
        { id: "other-model" },
      ],
    };
    const models = collect(grok, configOf(), () => page);
    expect(models.map((model) => model.id)).toEqual([
      "grok-subscription:grok-composer-2.5-fast",
      "grok-subscription:grok-4.6",
      "grok-subscription:grok-4.20-0309-non-reasoning",
    ]);
    expect(models.map((model) => model.capabilities.reasoning)).toEqual([false, true, false]);
    expect([models[1].window, models[2].window]).toEqual([500000, 2000000]);
  });

  test("the body carries the bare model and xai's effort", () => {
    const body = requestShape(grok, null, { model: "grok-subscription:grok-4.6", reasoning: { effort: "high", summary: "auto" } });
    expect(body.model).toBe("grok-4.6");
    expect(body.reasoning).toEqual({ effort: "high" });
  });

  test("the code is asked for with the grok scopes", () => {
    const { config, host } = signed([code(5, 600), granted()]);
    expect(config).toBeDefined();
    expect(host.log.sent[0].body.startsWith(`client_id=${CLIENT}&scope=`)).toBe(true);
    expect(host.log.sent[0].body).toContain("api%3Aaccess");
    expect(host.log.sent[1].body.startsWith("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code")).toBe(true);
  });

  test("the complete link is opened when there is one", () => {
    const first = signed([code(5, 600), granted()]);
    expect(first.config).toBeDefined();
    expect(first.host.opened).toEqual([["https://accounts.x.ai/device?code=AB-12", "AB-12"]]);
    expect(first.host.waits).toEqual([5]);
    expect(signed([[400, code(5, 600)[1]]]).error).toBeDefined();
    const insecure = signed([[200, { device_code: "d", user_code: "u", verification_uri: "http://x" }]]);
    expect(insecure.error).toBeDefined();
    expect(insecure.host.opened).toEqual([]);
  });

  test("polling waits, slows down or is granted", () => {
    const polled = signed([code(5, 600), [400, { error: "authorization_pending" }], [400, { error: "slow_down" }], granted()]);
    expect(polled.config).toBeDefined();
    expect(polled.host.waits).toEqual([5, 5, 10]);
    const refused = signed([code(5, 600), [400, { error: "access_denied", error_description: "denied" }]]);
    expect(refused.error?.kind).toBe("unauthorized");
    expect(refused.error?.message).toBe("denied");
    const slowest = signed([code(58, 600), [400, { error: "slow_down" }], granted()]);
    expect(slowest.config).toBeDefined();
    expect(slowest.host.waits).toEqual([58, 60]);
  });

  test("the device flow waits for approval and keeps both tokens", () => {
    const { config, host } = signed([code(5, 600), [400, { error: "authorization_pending" }], [400, { error: "slow_down" }], granted()]);
    const tokens = refreshable(config ?? {});
    expect([tokens.access_token, tokens.refresh_token]).toEqual(["at", "rt"]);
    expect(host.opened).toEqual([["https://accounts.x.ai/device?code=AB-12", "AB-12"]]);
    expect(host.waits).toEqual([5, 5, 10]);
    expect(host.log.sent.map((request) => request.url)).toEqual([CODE, TOKEN, TOKEN, TOKEN]);
  });

  test("a refused or expired code ends the sign-in", () => {
    const denied = signed([code(5, 600), [400, { error: "access_denied", error_description: "denied" }]]);
    expect(denied.error?.message).toContain("denied");
    const pending: [number, unknown][] = Array.from({ length: 12 }, () => [400, { error: "authorization_pending" }]);
    const expired = signed([code(5, 60), ...pending]);
    expect(expired.error?.message).toContain("expired");
  });

  test("only models with an effort dial get one and never a summary", () => {
    expect(sent("grok-4.3", "medium").reasoning).toEqual({ effort: "medium" });
    expect(sent("grok-4.20-0309-non-reasoning", "high").reasoning).toBeUndefined();
    expect(sent("grok-composer-2.5-fast", "high").reasoning).toBeUndefined();
  });

  test("the highest efforts fall to what the family accepts", () => {
    expect(sent("grok-4.6", "max").reasoning.effort).toBe("xhigh");
    expect(sent("grok-4.6-fast", "xhigh").reasoning.effort).toBe("xhigh");
    expect(sent("grok-4.5", "xhigh").reasoning.effort).toBe("high");
    expect(sent("grok-4.3", "low").reasoning.effort).toBe("low");
  });

  test("the catalog's levels win over the known families", () => {
    const model = modelOf("grok-subscription:grok-9", "Grok 9", { capabilities: { reasoning: true, reasoning_levels: ["medium", "high"] } });
    expect(sent("grok-9", "low", model).reasoning).toEqual({ effort: "medium" });
  });

  test("the provider declares the levels each family offers", () => {
    const page = {
      data: [{ id: "grok-4.6" }, { id: "grok-4.5", supports_reasoning_effort: false }, { id: "grok-code", supports_reasoning_effort: true }, { id: "grok-2" }],
    };
    const models = collect(grok, configOf(), () => page);
    const offered = (id: string) => efforts(models.find((model) => model.id === `grok-subscription:${id}`));
    expect(offered("grok-4.6")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(offered("grok-4.5")).toEqual(["low", "medium", "high"]);
    expect(offered("grok-code")).toEqual(EFFORTS);
    expect(offered("grok-2")).toEqual([]);
  });

  test("the credit share used and the plan are read from the billing answer", () => {
    const value = { config: { creditUsagePercent: 37.5, currentPeriod: { end: "2026-12-01T00:00:00Z" } }, subscription_tier: "SuperGrok" };
    const usage = grok.windows(value, "pt-BR");
    expect(usage.plan).toBe("SuperGrok");
    expect(usage.windows).toHaveLength(1);
    expect(usage.windows[0].label).toBe("Créditos");
    expect(usage.windows[0].used_percent).toBe(37.5);
    expect(usage.windows[0].resets_at).toBe("2026-12-01T00:00:00Z");
  });

  test("the billing call is a json get with the subscription token", () => {
    const call = grok.limits(configOf({ auth: bearer("a") }));
    expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
    expect(call?.headers).toContainEqual(["authorization", "Bearer a"]);
    expect(call?.headers).toContainEqual(["accept", "application/json"]);
  });

  test("an xai api key is a service way sent as the bearer, never refreshed and without plan credits", () => {
    const ways = grok.ways("en");
    expect([ways[0].key, ways[0].holder]).toEqual(["api_key", "service"]);
    expect(ways[0].fields[0].name).toBe("key");
    const config = grok.pasted("api_key", { key: " xai-1 " });
    expect(valid(grok, config)).toBe(true);
    expect(grok.headers(config)).toContainEqual(["authorization", "Bearer xai-1"]);
    expect(needsRefresh(grok, config, true)).toBe(false);
    expect(grok.limits(config)).toBeNull();
    expect(grok.limits(signedIn())).not.toBeNull();
    expect(() => grok.pasted("api_key", { key: "x y" })).toThrow();
    expect(() => grok.pasted("other", { key: "xai-1" })).toThrow();
  });

  test("a key kept before ways had a method is still read as the provider's only way", () => {
    const legacy = configOf({ ...grok.pasted("api_key", { key: "xai-1" }), method: "" });
    expect(methodOf(grok, legacy)).toBe("api_key");
    expect(basisOf(grok, legacy)).toBe("api");
  });
});

describe("grok client", () => {
  const credentials = (expiresAt: string) => configOf({ auth: { access_token: "access-1", refresh_token: "refresh-1", expires_at: expiresAt } });
  const turn = (model: string) => ({ model, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }], instructions: "Help the user.", reasoning: { effort: "high", summary: "auto" }, store: false });

  test("a turn goes to the xai responses api", () => {
    const config = credentials("2099-01-01T00:00:00Z");
    expect(`${baseOf(grok, config)}${grok.path(config)}`).toBe("https://api.x.ai/v1/responses");
    expect(grok.headers(config)).toContainEqual(["authorization", "Bearer access-1"]);
    const body = requestShape(grok, null, turn("grok-subscription:model-1"));
    expect(body.model).toBe("model-1");
    expect(body.reasoning).toBeUndefined();
    expect(body.store).toBe(false);
  });

  test("a known reasoning model gets its effort alone", () => {
    expect(requestShape(grok, null, turn("grok-subscription:grok-4.6")).reasoning).toEqual({ effort: "high" });
  });

  test("an expired token is refreshed before the turn", () => {
    const config = credentials("2000-01-01T00:00:00Z");
    expect(needsRefresh(grok, config, false)).toBe(true);
    const request = grok.refresh(config.auth);
    expect(request?.url).toBe("https://auth.x.ai/oauth2/token");
    expect(request?.body).toContain("refresh_token=refresh-1");
    const fresh = grok.tokens(200, JSON.stringify({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 21600 }), config.auth, new Date().toISOString());
    expect(grok.headers(configOf({ auth: fresh }))).toContainEqual(["authorization", "Bearer access-2"]);
  });

  test("a 401 refreshes once and a refused refresh is an authentication failure", () => {
    expect(grok.retriesAfterRefresh(401)).toBe(true);
    expect(grok.retriesAfterRefresh(403)).toBe(false);
    expect(failed(() => grok.tokens(400, "{}", credentials("2099-01-01T00:00:00Z").auth, new Date().toISOString())).kind).toBe("unauthorized");
  });

  test("the catalog is the xai models list", () => {
    const config = credentials("2099-01-01T00:00:00Z");
    expect(grok.catalog(config).url).toBe("https://api.x.ai/v1/models");
    const page = { data: [{ id: "grok-4.6", context_window: 500000 }, { id: "grok-imagine-video" }] };
    expect(collect(grok, config, () => page).map((model) => model.id)).toEqual(["grok-subscription:grok-4.6"]);
  });
});
