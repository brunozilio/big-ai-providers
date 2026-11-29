import { readFileSync } from "node:fs";

import { type Context, FakeHost, type Local, type Platform, contextOf, parsedTime } from "./host.ts";

export const ROOT = new URL("../providers/", import.meta.url);

export const FOLDERS = ["antigravity", "chatgpt", "claude", "copilot", "grok", "kiro", "llamacpp"];

export class Failure extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
}

export function classed(error: unknown): Failure {
  const message = String((error as Error)?.message ?? error);
  try {
    const parsed = JSON.parse(message);
    if (parsed && parsed.kind) return new Failure(parsed.kind === "port" ? "invalid" : parsed.kind, String(parsed.message ?? ""));
  } catch (_) {}
  return new Failure("invalid", message);
}

export function failed(run: () => unknown): Failure {
  try {
    run();
  } catch (error) {
    return error instanceof Failure ? error : classed(error);
  }
  throw new Error("it did not fail");
}

export function tokensOf(given: Record<string, any> = {}): Record<string, any> {
  const tokens: Record<string, any> = {
    access_token: given.access_token ?? "",
    refresh_token: given.refresh_token ?? "",
    account_id: given.account_id ?? "",
    expires_at: given.expires_at ?? null,
  };
  if (given.expires_at != null && parsedTime(given.expires_at) === undefined) throw new Failure("invalid", `expires_at is not a time: ${given.expires_at}`);
  for (const key of ["client", "email", "subject"]) if (given[key] != null) tokens[key] = given[key];
  return tokens;
}

export const bearer = (token: string, more: Record<string, any> = {}) => tokensOf({ access_token: token, ...more });

export function configOf(given: Record<string, any> = {}): Record<string, any> {
  const config: Record<string, any> = {
    api_key: given.api_key ?? "",
    base_url: given.base_url ?? "",
    auth: given.auth ? tokensOf(given.auth) : null,
  };
  if (typeof given.method === "string" && given.method !== "") config.method = given.method;
  return config;
}

export function modelOf(id: string, label: string, more: { provider?: string; window?: number; capabilities?: Record<string, any> } = {}) {
  const model: Record<string, unknown> = { id, label, provider: more.provider ?? "" };
  if (more.window !== undefined) model.window = more.window;
  if (more.capabilities !== undefined) {
    const caps = more.capabilities;
    model.capabilities = {
      reasoning: caps.reasoning === true,
      adaptive_thinking: caps.adaptive_thinking === true,
      max_output_tokens: caps.max_output_tokens ?? null,
      auto_compact_token_limit: caps.auto_compact_token_limit ?? null,
      effective_context_window_percent: caps.effective_context_window_percent ?? null,
      reasoning_levels: caps.reasoning_levels ?? [],
      ...(Array.isArray(caps.endpoints) && caps.endpoints.length > 0 ? { endpoints: caps.endpoints } : {}),
    };
  }
  return model;
}

export type Loaded = {
  given?: Record<string, unknown>;
  endpoint?: string;
  models?: unknown;
  platform?: Platform;
};

function applied(folder: string, schema: Record<string, any> | null | undefined, given: Record<string, unknown>) {
  if (schema === null || schema === undefined) return given;
  const problems: string[] = [];
  const known = Object.keys(schema);
  for (const key of Object.keys(given)) if (!known.includes(key)) problems.push(`\`${key}\` is not one of the keys it reads (${known.join(", ")})`);
  const filled: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema)) {
    const value = given[key] ?? field?.default;
    if (value !== undefined) filled[key] = value;
    else if (field?.required) problems.push(`\`${key}\` is required`);
  }
  if (problems.length > 0) throw new Error(`the [llm.${folder}] section of config.toml does not match what its \`config\` export declares: ${problems.join("; ")}`);
  return filled;
}

const text = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

export class Shipped {
  readonly declared: Record<string, any>;
  readonly settings: Record<string, unknown>;
  readonly state: Local;
  readonly functions: string[];
  private readonly platform?: Platform;

  constructor(readonly folder: string, readonly module: Record<string, any>, options: Loaded = {}) {
    this.state = { provider: "", logs: [], endpoint: options.endpoint, models: options.models, removed: [] };
    this.platform = options.platform;
    this.settings = applied(folder, module.config, options.given ?? {});
    this.declared = this.invoke("provider", {}) as Record<string, any>;
    this.state.provider = this.id;
    this.functions = Object.keys(module).filter((name) => typeof module[name] === "function");
  }

  get id(): string {
    return this.declared.id;
  }
  get name(): string {
    return this.declared.name;
  }
  get label(): string {
    return this.declared.label || this.declared.name;
  }
  get access(): string {
    return this.declared.access ?? "key";
  }
  get subscription(): boolean {
    return this.access !== "key";
  }
  get rank(): number {
    return this.declared.rank ?? 0;
  }
  get slot(): bigint {
    const digits = String(this.declared.slot ?? "").replace(/^0x/, "").replaceAll("_", "");
    return digits === "" ? 0n : BigInt(`0x${digits}`);
  }
  get logo(): string {
    return this.file(this.declared.logo ?? "");
  }
  get holder(): string | null {
    const holder = typeof this.declared.holder === "string" ? this.declared.holder.trim() : "";
    return holder === "" ? null : holder;
  }
  get shared(): boolean {
    return this.declared.shared === true;
  }
  get owns(): string[] {
    return this.declared.owns ?? [];
  }
  get makers(): [string, string][] {
    return (this.declared.makers ?? []).map(([word, logo]) => [word, this.file(logo)]);
  }
  get smallModel(): string | null {
    return this.declared.smallModel ?? null;
  }
  get servesAll(): boolean {
    return this.declared.servesAll === true;
  }
  get needs(): string[] {
    return this.declared.needs ?? [];
  }
  get prices(): Record<string, any> {
    return this.declared.prices ?? {};
  }
  get priceDate(): string {
    return String(this.declared.priceDate ?? "").trim();
  }
  get laterDiscount(): number | null {
    const discount = this.declared.laterDiscount;
    return typeof discount === "number" && discount >= 0 && discount <= 1 ? discount : null;
  }
  get searchPrice(): number | null {
    const usd = this.declared.searchPrice;
    return typeof usd === "number" && usd >= 0 ? Math.round(usd * 1_000_000) : null;
  }
  get basis(): string {
    return this.declared.basis ?? (this.subscription ? "subscription" : "api");
  }
  get framing(): string {
    return this.declared.framing || "ndjson";
  }
  alias(name: string): string | null {
    return this.declared.aliases?.[name] ?? null;
  }

  file(logo: string): string {
    if (logo === "" || logo.trimStart().startsWith("<")) return logo;
    try {
      return text(`${this.folder}/${logo}`);
    } catch (_) {
      return "";
    }
  }

  context(host?: FakeHost): any {
    const context: Context = { config: this.settings, state: this.state, host, platform: this.platform };
    return contextOf(context);
  }

  invoke(name: string, input: unknown, host?: FakeHost): any {
    const target = this.module[name];
    if (typeof target !== "function") return target === undefined ? null : JSON.parse(JSON.stringify(target));
    const given = input === undefined ? null : JSON.parse(JSON.stringify(input));
    let value: unknown;
    try {
      value = target(given, this.context(host));
    } catch (error) {
      throw classed(error);
    }
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
  }

  offers(name: string): boolean {
    return this.functions.includes(name);
  }

  quiet<T>(name: string, input: unknown, fallback: T): T {
    if (!this.offers(name)) return fallback;
    try {
      return (this.invoke(name, input) ?? fallback) as T;
    } catch (_) {
      return fallback;
    }
  }

  wire(model: unknown = null): string {
    if (!this.offers("wire")) return this.declared.wire ?? "";
    const chosen = this.quiet("wire", { model }, "");
    return chosen === "" ? this.declared.wire ?? "" : chosen;
  }
  base(config: Record<string, any>): string {
    return this.quiet("base", { config: configOf(config) }, "");
  }
  headers(config: Record<string, any>): [string, string][] {
    return this.quiet("headers", { config: configOf(config) }, []);
  }
  path(config: Record<string, any> = {}, model: unknown = null, body: unknown = null): string {
    if (!this.offers("path")) return this.declared.path ?? "";
    const chosen = this.quiet("path", { model, config: configOf(config), body }, "");
    return chosen === "" ? this.declared.path ?? "" : chosen;
  }
  shape(model: unknown, body: unknown, effort: string, intent: unknown = null): any {
    if (!this.offers("shape")) return body;
    return this.invoke("shape", { model, body, effort, intent });
  }
  catalog(config: Record<string, any>, after = ""): { url: string; headers: [string, string][]; body: string | null } {
    const value = this.quiet<any>("catalog", { config: configOf(config), after }, null);
    if (typeof value?.url !== "string" || value.url === "") return { url: "", headers: [], body: null };
    return { url: value.url, headers: value.headers ?? [], body: typeof value.body === "string" ? value.body : null };
  }
  page(config: Record<string, any>, value: unknown): { models: any[]; next: string | null } {
    const page = this.invoke("page", { value, config: configOf(config) });
    if (!Array.isArray(page?.models)) throw new Failure("invalid", `${this.id} page: no models`);
    return { models: page.models, next: typeof page.next === "string" ? page.next : null };
  }
  bare(raw: string): Record<string, any> {
    if (!this.offers("bare")) return configOf({ api_key: raw.trim() });
    return configOf(this.quiet("bare", { raw }, {}));
  }
  check(config: Record<string, any>): void {
    if (this.offers("check")) this.invoke("check", { config: configOf(config) });
  }
  fields(language: string): any {
    return this.quiet("fields", { language }, null);
  }
  ways(language: string): any {
    return this.quiet("ways", { language }, null);
  }
  pasted(method: string, fields: unknown): Record<string, any> {
    if (!this.offers("connect")) throw new Failure("invalid", `${this.name} has no way to sign in called ${method}`);
    const config = configOf(this.invoke("connect", { method, fields }));
    if (method.trim() === "") delete config.method;
    else config.method = method.trim();
    return config;
  }
  bind(config: Record<string, any>, body: unknown): any {
    if (!this.offers("bind")) return body;
    return this.quiet("bind", { config: configOf(config), body }, null);
  }
  handling(name: string): Handling {
    const base = handlingOf(this.declared.region, this.declared.dataHandling);
    if (!this.offers("handling")) return base;
    return over(base, this.quiet<any>("handling", { name }, null));
  }
  webSearch(name: string): unknown {
    return this.quiet("webSearch", { name }, null);
  }
  search(config: Record<string, any>, query: string): any {
    return callOf(this.quiet("search", { config: configOf(config), query }, null));
  }
  limits(config: Record<string, any>): any {
    return callOf(this.quiet("limits", { config: configOf(config) }, null));
  }
  windows(value: unknown, language: string): any {
    if (!this.offers("windows")) throw new Failure("invalid", `${this.name} does not report plan limits`);
    return this.invoke("windows", { value, language });
  }
  hits(value: unknown): any {
    if (!this.offers("hits")) throw new Failure("invalid", `${this.name} has no web search of its own`);
    return this.invoke("hits", { value });
  }
  toolsInConversation(name: string): boolean {
    return this.quiet("toolsInConversation", { name }, false);
  }
  turnHeaders(model: unknown, body: unknown): [string, string][] {
    return this.quiet("turnHeaders", { model, body }, []);
  }
  retriesAfterRefresh(status: number): boolean {
    return this.quiet("retriesAfterRefresh", { status }, false);
  }
  refusal(status: number, body: string): any {
    return this.quiet("refusal", { status, body }, null);
  }
  frame(state: unknown, frame: unknown): any {
    if (!this.offers("frame")) throw new Failure("invalid", `${this.name} does not read stream frames`);
    return this.invoke("frame", { state, frame });
  }
  finish(config: Record<string, any>, models: any[]): any[] {
    if (!this.offers("finish")) return models;
    try {
      return this.invoke("finish", { models, config: configOf(config) });
    } catch (_) {
      return models;
    }
  }
  refresh(previous: Record<string, any>): { url: string; contentType: string; body: string } | null {
    const value = this.quiet<any>("refresh", { previous: tokensOf(previous) }, null);
    if (typeof value?.url !== "string" || value.url === "") return null;
    return { url: value.url, contentType: value.contentType ?? "application/json", body: value.body ?? "" };
  }
  tokens(status: number, body: string, previous: Record<string, any> | null, now: string): Record<string, any> {
    if (!this.offers("tokens")) throw new Failure("unauthorized", `${this.name} returned HTTP ${status} and keeps no tokens`);
    return tokensOf(this.invoke("tokens", { status, body, previous: previous ? tokensOf(previous) : null, now }));
  }
  batches(): boolean {
    return BATCH_STEPS.every((step) => this.offers(step));
  }
  batch(step: string, input: unknown): any {
    if (!this.offers(step)) throw new Failure("invalid", `${this.name} has no ${step} for batches`);
    return this.invoke(step, input);
  }
  signIn(host: FakeHost): Record<string, any> {
    if (!this.offers("signIn")) throw new Failure("invalid", `${this.name} connects with an API key`);
    const config = configOf(this.invoke("signIn", { fields: host.fields }, host));
    validate(this, config);
    return config;
  }
  signedIn(host: FakeHost): { config?: Record<string, any>; error?: Failure } {
    try {
      return { config: this.signIn(host) };
    } catch (error) {
      return { error: error instanceof Failure ? error : classed(error) };
    }
  }
}

export const BATCH_STEPS = ["batchSubmit", "batchPoll", "batchState", "batchResults", "batchAnswers"];

function callOf(value: any): { url: string; headers: [string, string][]; body: string | null } | null {
  if (typeof value?.url !== "string" || value.url === "") return null;
  return { url: value.url, headers: value.headers ?? [], body: typeof value.body === "string" ? value.body : null };
}

export type Handling = { region: string | null; training: boolean | null; retention_days: number | null };

const regionOf = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" && value.trim().toLowerCase() !== "unknown" ? value.trim() : null;

const trainingOf = (value: unknown) => {
  const given = typeof value === "string" ? value.trim() : "";
  return given === "yes" ? true : given === "no" ? false : null;
};

const retentionOf = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : typeof value === "string" && value.trim() === "none" ? 0 : null;

export function handlingOf(region: unknown, data: any): Handling {
  return { region: regionOf(region), training: trainingOf(data?.training), retention_days: retentionOf(data?.retention) };
}

function over(base: Handling, declared: any): Handling {
  const given = (value: unknown) => value !== null && value !== undefined;
  const data = declared?.dataHandling;
  return {
    region: given(declared?.region) ? regionOf(declared.region) : base.region,
    training: given(data?.training) ? trainingOf(data.training) : base.training,
    retention_days: given(data?.retention) ? retentionOf(data.retention) : base.retention_days,
  };
}

const modules = new Map<string, Record<string, any>>();

export async function moduleOf(folder: string): Promise<Record<string, any>> {
  const known = modules.get(folder);
  if (known) return known;
  const loaded = await import(new URL(`${folder}/index.ts`, ROOT).href);
  modules.set(folder, loaded);
  return loaded;
}

export async function shipped(folder: string, options: Loaded = {}): Promise<Shipped> {
  return new Shipped(folder, await moduleOf(folder), options);
}

export async function all(options: Loaded = {}): Promise<Shipped[]> {
  return Promise.all(FOLDERS.map((folder) => shipped(folder, folder === "llamacpp" ? { endpoint: "http://127.0.0.1:8080/v1", ...options } : options)));
}

export function validate(provider: Shipped, config: Record<string, any>): void {
  const unauthorized = (message: string) => new Failure("unauthorized", message);
  if (provider.subscription) {
    if (!config.auth) throw unauthorized("subscription credential is missing");
  } else if (String(config.api_key ?? "").trim() === "" || /\s/.test(config.api_key)) {
    throw unauthorized("API key is empty or contains whitespace");
  }
  provider.check(config);
  if (config.base_url) {
    let url: URL;
    try {
      url = new URL(config.base_url);
    } catch (_) {
      throw unauthorized("invalid API endpoint");
    }
    if (!["https:", "http:"].includes(url.protocol) || url.hostname === "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      throw unauthorized("invalid API endpoint");
    }
  }
}

export function valid(provider: Shipped, config: Record<string, any>): boolean {
  try {
    validate(provider, configOf(config));
    return true;
  } catch (_) {
    return false;
  }
}

export function parse(provider: Shipped, raw: string): Record<string, any> {
  let config: Record<string, any>;
  if (raw.trimStart().startsWith("{")) {
    const value = JSON.parse(raw);
    if (typeof value.auth === "string") value.auth = JSON.parse(value.auth);
    config = "access_token" in value ? configOf({ auth: value }) : configOf(value);
  } else {
    config = provider.bare(raw);
  }
  validate(provider, config);
  return config;
}

export function baseOf(provider: Shipped, config: Record<string, any>): string {
  return config.base_url ? String(config.base_url).replace(/\/+$/, "") : provider.base(config);
}

export function expired(tokens: Record<string, any>): boolean {
  const at = parsedTime(tokens.expires_at);
  return at === undefined || at - Date.now() < 60_000;
}

export function needsRefresh(provider: Shipped, config: Record<string, any>, force: boolean): boolean {
  const tokens = configOf(config).auth;
  return Boolean(tokens) && (force || expired(tokens)) && provider.refresh(tokens) !== null;
}

export function refreshable(config: Record<string, any>): Record<string, any> {
  const tokens = config.auth;
  if (!tokens) throw new Failure("unauthorized", "subscription credential is missing");
  if (!tokens.access_token || !tokens.refresh_token) throw new Failure("unauthorized", "subscription needs access_token and refresh_token");
  return tokens;
}

export function collect(provider: Shipped, config: Record<string, any>, fetch: (after: string) => unknown): any[] {
  const out: any[] = [];
  let after = "";
  const seen = new Set<string>();
  for (let at = 0; at < 100; at += 1) {
    const page = provider.page(config, fetch(after));
    out.push(...page.models);
    if (page.next === null) return provider.finish(config, out);
    if (page.next === "" || page.next === after || seen.has(page.next)) throw new Failure("invalid", "model pagination cursor did not advance");
    seen.add(page.next);
    after = page.next;
  }
  throw new Failure("invalid", "model pagination page limit exceeded");
}

const WEB_SEARCH = "web_search";

export function requestShape(provider: Shipped, model: unknown, given: Record<string, any>): any {
  const body = JSON.parse(JSON.stringify(given));
  const intent = body.intent ?? null;
  delete body.intent;
  if (typeof body.model === "string" && body.model.startsWith(`${provider.id}:`)) body.model = body.model.slice(provider.id.length + 1);
  const effort = body.reasoning?.effort ?? body.output_config?.effort ?? body.request?.generationConfig?.thinkingConfig?.thinkingLevel ?? "medium";
  const named = typeof body.model === "string" ? body.model : "";
  const native = provider.webSearch(named);
  if (native !== null && Array.isArray(body.tools)) {
    const found = body.tools.findIndex((tool) => tool?.name === WEB_SEARCH || tool?.function?.name === WEB_SEARCH);
    if (found >= 0) {
      const replaced: Record<string, unknown> = { ...(native as object) };
      if (body.tools[found].cache_control !== undefined) replaced.cache_control = body.tools[found].cache_control;
      body.tools[found] = replaced;
    }
  }
  if (!provider.toolsInConversation(named)) intoTools(body);
  return provider.shape(model, body, effort, intent);
}

function intoTools(body: Record<string, any>): void {
  if (!Array.isArray(body.input)) return;
  const added: unknown[] = [];
  body.input = body.input.filter((item) => {
    if (item?.type !== "additional_tools") return true;
    added.push(...(Array.isArray(item.tools) ? item.tools : []));
    return false;
  });
  if (added.length === 0) return;
  if (!Array.isArray(body.tools)) body.tools = [];
  body.tools.push(...added);
}

export const PERSON = "person";
export const SERVICE = "service";

const knownHolder = (text: unknown) => (typeof text === "string" && [PERSON, SERVICE].includes(text.trim()) ? text.trim() : null);

function declaredWay(provider: Shipped, method: string): any {
  const ways = provider.ways("en");
  return Array.isArray(ways) ? ways.find((way) => typeof way?.key === "string" && way.key.trim() === method) : undefined;
}

export function mainHolder(provider: Shipped): string {
  return knownHolder(provider.holder) ?? (provider.subscription ? PERSON : SERVICE);
}

export function methodOf(provider: Shipped, config: Record<string, any>): string {
  const method = String(config.method ?? "").trim();
  if (method !== "" || String(config.api_key ?? "").trim() === "" || !provider.subscription) return method;
  const ways = provider.ways("en");
  return Array.isArray(ways) && ways.length === 1 ? String(ways[0]?.key ?? "").trim() : "";
}

export function holderOf(provider: Shipped, method: string): string {
  const trimmed = method.trim();
  if (trimmed === "") return mainHolder(provider);
  return knownHolder(declaredWay(provider, trimmed)?.holder) ?? SERVICE;
}

export function sharedOf(provider: Shipped, method: string): boolean {
  const trimmed = method.trim();
  if (trimmed === "") return provider.shared;
  return declaredWay(provider, trimmed)?.shared === true;
}

export function basisOf(provider: Shipped, config: Record<string, any>): string {
  const method = methodOf(provider, config);
  if (method === "") return provider.basis;
  const named = declaredWay(provider, method)?.basis;
  if (named === "api" || named === "subscription") return named;
  return holderOf(provider, method) === SERVICE ? "api" : provider.basis;
}

const bareName = (model: string) => model.split(":").pop() ?? model;

export function owns(provider: Shipped, model: string): boolean {
  const name = bareName(model).toLowerCase();
  return provider.owns.some((prefix) => name.startsWith(prefix.toLowerCase()));
}

export const ranked = (providers: Shipped[]) => [...providers].sort((a, b) => a.rank - b.rank);

export function owner(providers: Shipped[], model: string): Shipped | undefined {
  return ranked(providers).find((provider) => owns(provider, model));
}

export function serves(providers: Shipped[], provider: Shipped, model: string): boolean {
  if (provider.servesAll) return true;
  return provider.owns.length === 0 ? owner(providers, model) !== undefined : owns(provider, model);
}

export function maker(providers: Shipped[], model: string): string | null {
  const words = model.toLowerCase().split(/[^a-z0-9]/);
  for (const provider of ranked(providers)) {
    for (const [word, logo] of provider.makers) if (words.some((said) => said.startsWith(word.toLowerCase()))) return logo;
  }
  return null;
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function efforts(model: any): string[] {
  const caps = model?.capabilities;
  if (!caps) return [];
  if (Array.isArray(caps.reasoning_levels) && caps.reasoning_levels.length > 0) return EFFORTS.filter((level) => caps.reasoning_levels.includes(level));
  return caps.reasoning || caps.adaptive_thinking ? [...EFFORTS] : [];
}

export type Rates = { input: number; output: number; cache_read: number; cache_write: number };

const priceKey = (name: string) => bareName(name).replace(/[^A-Za-z0-9]/g, "_").toLowerCase();

function* names(model: string): Generator<string> {
  let name = bareName(model);
  yield name;
  for (;;) {
    const at = name.indexOf(".");
    if (at < 0 || !/^[A-Za-z]*$/.test(name.slice(0, at))) return;
    name = name.slice(at + 1);
    yield name;
  }
}

export function priceOf(provider: Shipped, model: string): any {
  const listed = Object.entries(provider.prices).map(([name, price]) => [priceKey(name), price] as const);
  for (const name of names(model)) {
    const found = listed.find(([known]) => known === priceKey(name));
    if (found) return found[1];
  }
  return undefined;
}

const micro = (usd: number) => Math.round(usd * 1_000_000);

export function priced(provider: Shipped, model: string, prompt: number, cache: "short" | "long" = "short"): Rates | null {
  const price = priceOf(provider, model);
  if (price === undefined) return null;
  const tiers = (price.tiers ?? []).filter((tier) => prompt > tier.above);
  const rates = tiers.length > 0 ? tiers[tiers.length - 1] : price;
  const write = typeof rates.cacheWrite === "number" ? rates.cacheWrite : rates.cacheWrite?.[cache] ?? rates.cacheWrite?.short ?? Object.values(rates.cacheWrite ?? {})[0] ?? 0;
  return { input: micro(rates.input), output: micro(rates.output), cache_read: micro(rates.cacheRead), cache_write: micro(write as number) };
}

export function laterDiscount(provider: Shipped, model: string): number | null {
  const declared = priceOf(provider, model)?.laterDiscount;
  const chosen = typeof declared === "number" ? declared : provider.laterDiscount;
  return chosen !== null && chosen >= 0 && chosen <= 1 ? chosen : null;
}

export function header(headers: [string, string][], name: string): string | undefined {
  return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

export { FakeHost, FakeHttp } from "./host.ts";
