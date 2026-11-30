import { type Reached, type Tokens, formRequest, invalid, parsed, standard, text, tryPost, unauthorized } from "sdk/providers/index.ts";

export type Wanted = { repo: string; quant: string | null };

const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const MAX_INTERVAL = 60;
const FORM: [string, string][] = [
  ["content-type", "application/x-www-form-urlencoded"],
  ["accept", "application/json"],
];

export function wanted(raw: unknown): Wanted {
  const typed = text(raw)?.trim() ?? invalid("say which Hugging Face model to run, as owner/repo");
  const bare = typed.replace(/^https?:\/\/(www\.)?huggingface\.co\//i, "").replace(/\/(tree|blob|resolve)\/.*$/, "").replace(/\/+$/, "");
  const [repo, quant] = bare.split(":");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) invalid(`${typed} is not a Hugging Face model; write it as owner/repo`);
  return { repo, quant: text(quant)?.trim() ?? null };
}

export const authorization = (token: string): [string, string][] => (token ? [["authorization", `Bearer ${token}`]] : []);

export function whoami(ctx, token: string): string {
  const reached = ctx.http.get({ url: `${ctx.config.hub}/api/whoami-v2`, headers: authorization(token) });
  if (reached.status === 401) unauthorized("Hugging Face refused the sign-in");
  if (reached.status !== 200) invalid(`Hugging Face answered HTTP ${reached.status} when checking the sign-in`);
  return text(parsed(reached.body)?.name) ?? invalid("Hugging Face did not say who signed in");
}

export function refresh({ previous }: { previous: Tokens }, ctx) {
  if (!previous.refresh_token) return null;
  const pairs: [string, string][] = [
    ["grant_type", "refresh_token"],
    ["refresh_token", previous.refresh_token ?? ""],
    ["client_id", ctx.config.client_id],
  ];
  return formRequest(ctx, `${ctx.config.hub}/oauth/token`, pairs);
}

export const tokens = (input, ctx) => standard(ctx, input);

function device(ctx, reached: Reached) {
  const failed = () => unauthorized(`Hugging Face refused the device sign-in (HTTP ${reached.status})`);
  if (reached.status !== 200) failed();
  const value = parsed(reached.body) ?? failed();
  const open = text(value.verification_uri_complete) ?? text(value.verification_uri) ?? failed();
  if (!open.startsWith("https://")) failed();
  return {
    device_code: text(value.device_code) ?? failed(),
    user_code: text(value.user_code) ?? failed(),
    open,
    interval: Math.max(1, Number.isInteger(value.interval) ? value.interval : 5),
    expires_in: Math.max(60, Number.isInteger(value.expires_in) ? value.expires_in : 900),
  };
}

function polled(reached: Reached): "granted" | "pending" | "slow" {
  const value = parsed(reached.body) ?? {};
  if (reached.status === 200 && text(value.access_token)) return "granted";
  if (value.error === "authorization_pending" || (reached.status >= 500 && !value.error)) return "pending";
  if (value.error === "slow_down") return "slow";
  if (value.error === "access_denied") unauthorized("the Hugging Face sign-in was denied");
  if (value.error === "expired_token") unauthorized("the Hugging Face code expired before it was approved");
  if (typeof value.error === "string") unauthorized(text(value.error_description) ?? value.error);
  return "pending";
}

function approved(ctx, code): Reached {
  const body = ctx.oauth.form([
    ["grant_type", GRANT],
    ["device_code", code.device_code],
    ["client_id", ctx.config.client_id],
  ]);
  let pause = code.interval;
  let waited = 0;
  for (;;) {
    if (waited >= code.expires_in) unauthorized("the Hugging Face code expired before it was approved");
    ctx.clock.sleep(pause);
    waited += pause;
    const reached = tryPost(ctx, `${ctx.config.hub}/oauth/token`, FORM, body);
    if (reached === undefined) continue;
    const state = polled(reached);
    if (state === "granted") return reached;
    if (state === "slow") pause = Math.min(pause + 5, MAX_INTERVAL);
  }
}

export function signedIn(ctx): Tokens {
  const body = ctx.oauth.form([["client_id", ctx.config.client_id]]);
  const code = device(ctx, ctx.http.post({ url: `${ctx.config.hub}/oauth/device`, headers: FORM, body }));
  ctx.browser.open({ url: code.open, code: code.user_code });
  const { status, body: granted } = approved(ctx, code);
  return tokens({ status, body: granted, previous: null, now: ctx.clock.now() }, ctx);
}
