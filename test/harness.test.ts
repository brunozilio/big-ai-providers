import { model } from "../providers/wires/catalog.ts";
import { expect, test } from "bun:test";

import { EPOCH, FakeHost, contextOf } from "./host.ts";
import { failed, shipped } from "./provider.ts";

const ctx = (host?: FakeHost) => contextOf({ config: {}, state: { provider: "p", logs: [], removed: [] }, host });

test("limits are formatted as the host formats them", () => {
  const limits = ctx().limits;
  expect(limits.span({ seconds: 18_000, language: "pt-BR" })).toBe("5 h");
  expect(limits.span({ seconds: 86_400 * 30, language: "es" })).toBe("30 días");
  expect(limits.span({ seconds: 7200, language: "en" })).toBe("2 h");
  expect(limits.instant("2026-11-23T15:00:00.5+00:00")).toBe("2026-11-23T15:00:00.5Z");
  expect(limits.instant("2026-12-01")).toBe("2026-12-01T00:00:00Z");
  expect(limits.instant("nope")).toBeNull();
  expect(limits.epoch({ seconds: 0 })).toBe(EPOCH);
  expect(limits.titled("super_grok-heavy")).toBe("Super grok heavy");
  const window = { id: "w", label: "W", used_percent: 10, resets_at: "2026-03-31T00:00:00Z", starts_at: null };
  expect(limits.lasting({ window, seconds: 18_000 }).starts_at).toBe("2026-03-30T19:00:00Z");
  expect(limits.monthly(window).starts_at).toBe("2026-02-28T00:00:00Z");
});

test("oauth answers are shaped as the host shapes them", () => {
  const oauth = ctx().oauth;
  expect(oauth.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  expect(oauth.form([["a", "b c"], ["scope", "x:y"]])).toBe("a=b+c&scope=x%3Ay");
  expect(oauth.query({ query: "code=1&state=s%20t" })).toEqual({ code: "1", state: "s t" });
  const claims = Buffer.from(JSON.stringify({ email: "dev@example.com", sub: "user-1" })).toString("base64url");
  const body = JSON.stringify({ access_token: "a", id_token: `h.${claims}.s`, expires_in: 60 });
  expect(oauth.standard({ status: 200, body, previous: { refresh_token: "r0" }, now: EPOCH })).toEqual({
    access_token: "a",
    refresh_token: "r0",
    account_id: "",
    expires_at: "1970-01-01T00:01:00Z",
    email: "dev@example.com",
    subject: "user-1",
  });
  expect(oauth.account(body)).toBe("dev@example.com");
  expect(() => oauth.standard({ status: 400, body: "{}", previous: null, now: EPOCH })).toThrow("token endpoint returned HTTP 400");
});

test("the catalog names a model by its provider", () => {
  const catalog = ctx().catalog;
  expect(catalog.option({ id: "m", label: "M" })).toEqual({ id: "p:m", label: "M", provider: "p" });
  const item = { id: "m", display_name: "M", max_input_tokens: 9, capabilities: { thinking: { supported: true } } };
  const found = model(ctx(), item);
  expect([found.id, found.label, found.window, found.capabilities.reasoning]).toEqual(["p:m", "M", 9, true]);
});

test("the sign-in calls reach the host and other calls are refused outside it", () => {
  const host = new FakeHost({ replies: [[200, { ok: true }]], visits: [["/cb", "code=c&state=s"]] });
  const signing = ctx(host);
  expect(signing.http.post({ url: "https://x.test", headers: [], body: "b" })).toEqual({ status: 200, body: '{"ok":true}' });
  expect(() => signing.http.get({ url: "https://x.test" })).toThrow("no reply scripted");
  const listened = signing.callback.listen({ port: 0, path: "/cb" });
  expect(listened).toEqual({ listener: 0, redirect: "http://localhost:7/cb", port: 7 });
  const next = signing.callback.next({ listener: 0, state: "s", others: [] });
  expect(signing.callback.code({ answer: next.answer })).toBe("c");
  signing.callback.finish({ answer: next.answer, error: "no" });
  expect(host.log.answered).toEqual(["failed no"]);
  expect([signing.crypto.random(64), signing.crypto.random(16)]).toEqual(["r1x64", "r2x16"]);
  expect(signing.clock.now()).toBe(EPOCH);
  expect(() => ctx().http.post({ url: "https://x.test" })).toThrow("`http.post` is offered only while signing in");
});

test("a thrown sdk error keeps its kind", async () => {
  const grok = await shipped("grok");
  expect(failed(() => grok.pasted("api_key", { key: "" }))).toMatchObject({ kind: "unauthorized" });
  expect(failed(() => grok.pasted("other", {}))).toMatchObject({ kind: "invalid" });
});
