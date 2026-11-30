import type { ConfigSchema } from "sdk/providers/index.ts";
import { type Config, type Tokens, account, invalid, parsed, refreshable, regional, text, unauthorized } from "sdk/providers/index.ts";
import { BEDROCK } from "../prices/bedrock.ts";
import { type EncodeInput, classifyWith, encodeWith, frameWith } from "../wires/common.ts";
import { EVENT_STREAM } from "../wires/event_stream.ts";
import { OPENAI } from "../prices/openai.ts";
import { PRICE_DATE } from "../prices/date.ts";
import { pickEffort, page as pageOf } from "./models.ts";
import { tokens as socialTokens, refresh as socialRefresh } from "./auth.ts";
import { tokens as organizationTokens, refresh as organizationRefresh, clientOf } from "./idc.ts";
import { windows as windowsOf } from "./limits.ts";
import { signIn as signInWith } from "./sign_in.ts";

export const config: ConfigSchema = {
  user_agent_streaming: { default: "aws-sdk-rust/1.10.0 ua/2.1 api/codewhispererstreaming/0.1.19636 os/macos lang/rust/1.94.1 md/appVersion-3.6.0 app/AmazonQ-For-CLI", description: "The user agent of the streaming API" },
  user_agent_runtime: { default: "aws-sdk-rust/1.10.0 ua/2.1 api/codewhispererruntime/0.1.19636 os/macos lang/rust/1.94.1 md/appVersion-3.6.0 app/AmazonQ-For-CLI", description: "The user agent of the runtime API" },
  portal_url: { default: "https://app.kiro.dev/signin", description: "Where the portal sign-in starts" },
  token_url: { default: "https://prod.us-east-1.auth.desktop.kiro.dev/oauth/token", description: "Where tokens are issued and renewed" },
  refresh_url: { default: "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken", description: "Where portal tokens are renewed" },
  builder_id_url: { default: "https://view.awsapps.com/start", description: "The Builder ID start URL" },
  oidc_url: { default: "https://oidc.{region}.amazonaws.com", description: "The OIDC service, with {region}" },
  q_url: { default: "https://q.{region}.amazonaws.com/", description: "The Q service, with {region}" },
  runtime_url: { default: "https://runtime.{region}.kiro.dev", description: "The runtime service, with {region}" },
  management_url: { default: "https://management.{region}.kiro.dev", description: "The management service, with {region}" },
  scopes: { default: "codewhisperer:completions codewhisperer:analysis codewhisperer:conversations", description: "The OAuth scopes, separated by spaces" },
  callback_port: { default: "49153", description: "The port the sign-in listens on (0 picks a free one)" },
  callback_path: { default: "/oauth/callback", description: "The path the sign-in returns to" },
  organization_redirect: { default: "http://127.0.0.1:{port}/oauth/callback", description: "Where the organization sign-in returns, with {port}" },
  region: { default: "us-east-1", description: "The default region" },
  profile_regions: { default: "us-east-1 eu-central-1", description: "The regions searched for profiles, separated by spaces" },
  client_name: { default: "Kiro CLI", description: "The name the OIDC client registers with" },
  origin: { default: "KIRO_CLI", description: "The origin sent" },
};

export const CHAT = "AmazonCodeWhispererStreamingService.GenerateAssistantResponse";
export const MODELS = "KiroControlPlaneBearerService.ListAvailableModels";
export const SEARCH = "AmazonCodeWhispererStreamingService.InvokeMCP";
export const USAGE = "AmazonCodeWhispererService.GetUsageLimits";
export const PROFILES = "AmazonCodeWhispererService.ListAvailableProfiles";
const ID = "kiro-subscription";

export function provider() {
  return {
    id: ID,
    name: "Kiro Subscription",
    label: "Kiro",
    wayName: { en: "Subscription", es: "Suscripción", pt: "Assinatura" },
    logo: "logo.svg",
    tierModels: { main: "claude-opus-5.5", plan: "claude-opus-5.5", explore: "claude-haiku-4.5", small: "claude-haiku-4.5", background: "claude-haiku-4.5" },
    access: "browser",
    rank: 70,
    slot: "0x7072_6f76_6964_6572_0000_0000_0000_0007",
    window: 200_000,
    framing: "binary",
    prices: { ...BEDROCK, ...OPENAI },
    pricePrefixes: ["global.", "us.", "eu.", "apac.", "anthropic.", "openai."],
    priceDate: PRICE_DATE,
    region: "unknown",
    dataHandling: { training: "unknown", retention: "unknown" },
  };
}

const regionName = (text: string) => text !== "" && /^[a-z0-9-]+$/.test(text);

export function region(ctx, profileArn: string): string {
  const found = profileArn.split(":")[3] ?? "";
  return regionName(found) ? found : ctx.config.region;
}

export const runtime = (ctx, profileArn: string) => regional(ctx.config.runtime_url, region(ctx, profileArn));

export const management = (ctx, profileArn: string) => regional(ctx.config.management_url, region(ctx, profileArn));

export function userAgent(ctx, target: string): string {
  return target.startsWith("AmazonCodeWhispererStreamingService.") ? ctx.config.user_agent_streaming : ctx.config.user_agent_runtime;
}

export function signed(ctx, accessToken: string, target: string): [string, string][] {
  const agent = userAgent(ctx, target);
  return [
    ["authorization", `Bearer ${accessToken}`],
    ["content-type", "application/x-amz-json-1.0"],
    ["x-amz-target", target],
    ["user-agent", agent],
    ["x-amz-user-agent", agent],
  ];
}

export function check({ config }: { config: Config }) {
  if (!refreshable(config).account_id) unauthorized("Kiro profile ARN is missing");
}

export const base = ({ config }: { config: Config }, ctx) => runtime(ctx, account(config));

export const headers = ({ config }: { config: Config }, ctx) => signed(ctx, config.auth?.access_token ?? "", CHAT);

function bind(config: Config, body: Record<string, unknown>) {
  if (config.auth) body.profileArn = account(config);
  return body;
}

export const retriesAfterRefresh = ({ status }: { status: number }) => status === 401 || status === 403;

function shape(ctx, model, body, effort: string) {
  const prefix = `${ID}:`;
  const strip = (message) => {
    const input = message?.userInputMessage;
    if (typeof input?.modelId !== "string") return;
    input.modelId = input.modelId.startsWith(prefix) ? input.modelId.slice(prefix.length) : input.modelId;
    input.origin = ctx.config.origin;
  };
  const state = body.conversationState ?? {};
  strip(state.currentMessage);
  if (Array.isArray(state.history)) state.history.forEach(strip);
  delete body.output_config;
  return pickEffort(model, body, effort);
}

const hooks = (ctx) => ({
  codec: () => EVENT_STREAM,
  path: () => "/",
  headers: (config: Config) => headers({ config }, ctx),
  shape: (model, body, effort: string) => shape(ctx, model, body, effort),
  bind,
});

export const encode = (input: EncodeInput, ctx) => encodeWith(hooks(ctx), input);

export const frame = (input) => frameWith(EVENT_STREAM, input);

export const classify = (input) => classifyWith(EVENT_STREAM, input);

export function catalog({ config, after }: { config: Config; after: string }, ctx) {
  const arn = account(config);
  const body: Record<string, unknown> = { origin: ctx.config.origin, profileArn: arn };
  if (after !== "") body.nextToken = after;
  return { url: `${management(ctx, arn)}/`, headers: signed(ctx, config.auth?.access_token ?? "", MODELS), body: JSON.stringify(body) };
}

export const page = ({ value }, ctx) => pageOf(ctx, value) ?? invalid("model catalog has no model array");

export function search({ config, query }: { config: Config; query: string }, ctx) {
  const body = { jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "web_search", arguments: { query } } };
  return { url: `${runtime(ctx, account(config))}/`, headers: signed(ctx, config.auth?.access_token ?? "", SEARCH), body: JSON.stringify(body) };
}

export function hits({ value }) {
  if (value?.error !== undefined && value.error !== null) {
    invalid(`Kiro's web search refused: ${typeof value.error.message === "string" ? value.error.message : JSON.stringify(value.error)}`);
  }
  const result = value?.result ?? {};
  const text = (Array.isArray(result.content) ? result.content : []).map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  if (result.isError === true) invalid(`Kiro's web search failed: ${text}`);
  let found;
  try {
    found = JSON.parse(text);
  } catch (_) {
    invalid("Kiro's web search answered without results");
  }
  if (typeof found?.error === "string") invalid(`Kiro's web search failed: ${found.error}`);
  return (Array.isArray(found?.results) ? found.results : [])
    .filter((item) => typeof item?.url === "string" && item.url !== "")
    .map((item) => ({ title: typeof item.title === "string" ? item.title : item.url, url: item.url, snippet: typeof item.snippet === "string" ? item.snippet : "" }));
}

export function limits({ config }: { config: Config }, ctx) {
  const arn = account(config);
  return {
    url: regional(ctx.config.q_url, region(ctx, arn)),
    headers: [...signed(ctx, config.auth?.access_token ?? "", USAGE).filter(([name]) => name !== "accept"), ["accept", "application/json"]],
    body: JSON.stringify({ origin: ctx.config.origin, profileArn: arn }),
  };
}

export const windows = ({ value, language }, ctx) => windowsOf(ctx, value, language);

export function refresh({ previous }: { previous: Tokens }, ctx) {
  const client = clientOf(previous);
  return client ? organizationRefresh(ctx, client, previous) : socialRefresh(ctx, previous);
}

export function tokens(input, ctx) {
  const client = input.previous ? clientOf(input.previous) : undefined;
  return client ? organizationTokens(ctx, client, input) : socialTokens(ctx, input);
}

function person(ctx, auth: Tokens): { email: string | null; subject: string | null } {
  try {
    const call = limits({ config: { auth } as Config }, ctx);
    const { status, body } = ctx.http.post({ ...call, body: JSON.stringify({ ...JSON.parse(call.body), isEmailRequired: true }) });
    const info = status === 200 ? parsed(body)?.userInfo : undefined;
    const email = text(info?.email)?.trim();
    return { email: email?.includes("@") && email.length <= 254 ? email : null, subject: text(info?.userId)?.trim() || null };
  } catch (_) {
    return { email: null, subject: null };
  }
}

export const accountKey = ({ config }: { config: Config }) => config.auth?.subject ?? null;

export const accountName = ({ account: shown }: { account: string }) => (shown.startsWith("arn:") && shown.split(":").slice(5).join(":")) || shown;

export function signIn(_: unknown, ctx) {
  const auth = signInWith(ctx);
  return { auth: { ...auth, ...person(ctx, auth) } };
}
