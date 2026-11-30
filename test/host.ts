import { createHash, randomUUID } from "node:crypto";

export type Reply = [number, unknown];

export type Sent = { method: string; url: string; headers: [string, string][]; body: string };

export type Log = {
  opened: [string, string | null][];
  sent: Sent[];
  answered: string[];
  waits: number[];
};

export const BRAND = { NAME: "Big", COMMAND: "big" };

export const EPOCH = "1970-01-01T00:00:00Z";

const textOf = (body: unknown): string => (typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body));

export const failure = (kind: string, message: string, port: number | null = null) =>
  new Error(JSON.stringify({ kind, message, port }));

export class FakeHttp {
  private readonly replies: [number, string][];
  readonly sent: Sent[] = [];

  constructor(replies: Reply[] = []) {
    this.replies = replies.map(([status, body]) => [status, textOf(body)]);
  }

  answer(status: number, body: unknown = ""): FakeHttp {
    this.replies.push([status, textOf(body)]);
    return this;
  }

  get left(): number {
    return this.replies.length;
  }

  handle(method: string, args: any): { status: number; body: string } {
    const headers: [string, string][] = Array.isArray(args?.headers) ? args.headers : [];
    const body = method === "GET" ? "" : String(args?.body ?? "");
    this.sent.push({ method, url: String(args?.url ?? ""), headers, body });
    const reply = this.replies.shift();
    if (reply === undefined) throw failure("invalid", "no reply scripted");
    return { status: reply[0], body: reply[1] };
  }
}

export type Options = {
  replies?: Reply[];
  visits?: [string, string][];
  fields?: unknown;
  now?: string;
};

export class FakeHost {
  readonly http: FakeHttp;
  readonly log: Log;
  readonly visits: [string, string][];
  fields: unknown;
  now: string;
  private count = 0;
  private listeners: { port: number; path: string }[] = [];
  private answers: ({ path: string; query: string } | null)[] = [];

  constructor(options: Options = {}) {
    this.http = new FakeHttp(options.replies ?? []);
    this.visits = [...(options.visits ?? [])];
    this.fields = options.fields ?? null;
    this.now = options.now ?? EPOCH;
    this.log = { opened: [], sent: this.http.sent, answered: [], waits: [] };
  }

  get opened() {
    return this.log.opened;
  }

  get waits() {
    return this.log.waits;
  }

  call(name: string, args: any): unknown {
    switch (name) {
      case "http.post":
        return this.http.handle("POST", args);
      case "http.get":
        return this.http.handle("GET", args);
      case "browser.open":
        this.log.opened.push([String(args?.url ?? ""), typeof args?.code === "string" ? args.code : null]);
        return null;
      case "crypto.random":
        this.count += 1;
        return `r${this.count}x${Number.isInteger(args) && args >= 0 ? args : 32}`;
      case "clock.sleep":
        this.log.waits.push(Number.isInteger(args) && args >= 0 ? args : 1);
        return null;
      case "clock.now":
        return this.now;
      case "callback.listen":
        return this.listen(args);
      case "callback.next":
        return this.next(args);
      default:
        return this.finish(name, args);
    }
  }

  private listen(args: any) {
    const asked = Number.isInteger(args?.port) && args.port >= 0 && args.port <= 65535 ? args.port : 0;
    const port = asked === 0 ? 7 : asked;
    const path = String(args?.path ?? "");
    this.listeners.push({ port, path });
    return { listener: this.listeners.length - 1, redirect: `http://localhost:${port}${path}`, port };
  }

  private next(args: any) {
    if (this.listeners[args?.listener] === undefined) throw failure("invalid", "no such callback listener");
    const visit = this.visits.shift();
    if (visit === undefined) throw failure("invalid", "the sign-in timed out");
    const [path, query] = visit;
    this.answers.push({ path, query });
    return { answer: this.answers.length - 1, path, query };
  }

  private finish(name: string, args: any) {
    const at = args?.answer;
    const answer = Number.isInteger(at) ? this.answers[at] : undefined;
    if (!answer) throw failure("invalid", "the callback was already answered");
    if (name === "callback.code") {
      const code = new URLSearchParams(answer.query).get("code");
      if (code === null) throw failure("unauthorized", "the sign-in returned no code");
      return code;
    }
    this.answers[at] = null;
    switch (name) {
      case "callback.redirect":
        this.log.answered.push(`redirect ${String(args?.to ?? "")}`);
        return null;
      case "callback.signedIn":
        this.log.answered.push("done");
        return null;
      case "callback.finish":
        this.log.answered.push(typeof args?.error === "string" ? `failed ${args.error}` : "done");
        return null;
      default:
        throw failure("invalid", `no sign-in step is called ${name}`);
    }
  }
}

export const OFFERED = [
  "http.post",
  "http.get",
  "browser.open",
  "crypto.random",
  "clock.sleep",
  "clock.now",
  "callback.listen",
  "callback.next",
  "callback.code",
  "callback.finish",
  "callback.redirect",
  "callback.signedIn",
];

const LIMIT_MS = 253402300799999;

export const valid = (ms: number) => Number.isFinite(ms) && Math.abs(ms) <= LIMIT_MS;

export function shown(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.replace(/\.(\d*?)0*Z$/, (_, digits) => (digits === "" ? "Z" : `.${digits}Z`));
}

export function saved(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.endsWith(".000Z") ? iso.replace(".000Z", "Z") : iso;
}

const STAMP = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}(:?\d{2})?)$/;

export function parsedTime(text: unknown): number | undefined {
  if (typeof text !== "string" || !STAMP.test(text.trim())) return undefined;
  const ms = Date.parse(text.trim());
  return Number.isNaN(ms) ? undefined : ms;
}

const field = (args: any, name: string): string => (typeof args?.[name] === "string" ? args[name] : "");

const integer = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) ? value : 0);

function bytesOf(text: string, from: string): Buffer {
  switch (from) {
    case "":
    case "text":
      return Buffer.from(text, "utf8");
    case "base64":
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) throw new Error("Invalid input");
      return Buffer.from(text, "base64");
    case "base64url":
      return Buffer.from(text.replace(/=+$/, ""), "base64url");
    default:
      throw new Error(`no encoding is called ${from}`);
  }
}

function convert(args: any): string {
  const bytes = bytesOf(field(args, "data"), field(args, "from"));
  switch (field(args, "to")) {
    case "":
    case "text":
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    case "base64":
      return bytes.toString("base64");
    case "base64url":
      return bytes.toString("base64url");
    default:
      throw new Error(`no encoding is called ${field(args, "to")}`);
  }
}

function claimsOf(jwt: unknown): any {
  if (typeof jwt !== "string") return null;
  const payload = jwt.split(".")[1];
  if (payload === undefined) return null;
  try {
    return JSON.parse(Buffer.from(payload.replace(/=+$/, ""), "base64url").toString("utf8"));
  } catch (_) {
    return null;
  }
}

function json(body: string): any {
  try {
    return JSON.parse(body);
  } catch (_) {
    return undefined;
  }
}

export function accountLabel(body: string): string | null {
  const value = json(body);
  if (value === undefined) return null;
  const [id, access] = [claimsOf(value?.id_token), claimsOf(value?.access_token)];
  const found = [value?.email, id?.email, access?.email];
  const label = found.find((text) => typeof text === "string" && text.trim().includes("@") && text.trim().length <= 254);
  return label === undefined ? null : label.trim();
}

function accountSubject(body: string): string | null {
  const value = json(body);
  if (value === undefined) return null;
  const found = [claimsOf(value?.id_token)?.sub, claimsOf(value?.access_token)?.sub];
  const subject = found.find((text) => typeof text === "string" && text.trim() !== "" && text.trim().length <= 256);
  return subject === undefined ? null : subject.trim();
}

const moment = (args: any, name: string): number => parsedTime(args?.[name]) ?? Date.now();

function standard(args: any) {
  const unauthorized = (message: string) => failure("unauthorized", message);
  const status = integer(args?.status);
  if (status !== 200) throw unauthorized(`token endpoint returned HTTP ${status}`);
  const body = field(args, "body");
  const value = json(body);
  if (value === undefined) throw unauthorized("invalid token response");
  const access = typeof value?.access_token === "string" && value.access_token !== "" ? value.access_token : undefined;
  if (access === undefined) throw unauthorized("token response has no access_token");
  const previous = args?.previous && typeof args.previous === "object" ? args.previous : null;
  const refresh = typeof value.refresh_token === "string" && value.refresh_token !== "" ? value.refresh_token : previous?.refresh_token ?? "";
  const at = moment(args, "now") + integer(value.expires_in) * 1000;
  const tokens: Record<string, unknown> = {
    access_token: access,
    refresh_token: refresh,
    account_id: "",
    expires_at: valid(at) ? saved(at) : null,
  };
  const told = typeof args?.email === "string" && args.email.includes("@") ? args.email.trim() : null;
  const email = told ?? accountLabel(body) ?? previous?.email ?? null;
  const subject = accountSubject(body) ?? previous?.subject ?? null;
  if (email !== null) tokens.email = email;
  if (subject !== null) tokens.subject = subject;
  return tokens;
}

function later(args: any): string | null {
  const at = moment(args, "at") + integer(args?.seconds) * 1000;
  return valid(at) ? shown(at) : null;
}

function query(args: any): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(field(args, "query")).entries());
}

function form(args: any): string {
  const pairs: [string, string][] = Array.isArray(args) ? args : [];
  return new URLSearchParams(pairs.map(([key, value]) => [String(key), String(value)])).toString();
}

export function challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export const KEYS = ["reasoning", "adaptive_thinking", "max_output_tokens", "auto_compact_token_limit", "effective_context_window_percent", "reasoning_levels"];

export function capabilitiesOf(given: Record<string, any> = {}) {
  const shaped: Record<string, unknown> = {
    reasoning: given.reasoning === true,
    adaptive_thinking: given.adaptive_thinking === true,
    max_output_tokens: given.max_output_tokens ?? null,
    auto_compact_token_limit: given.auto_compact_token_limit ?? null,
    effective_context_window_percent: given.effective_context_window_percent ?? null,
    reasoning_levels: Array.isArray(given.reasoning_levels) ? given.reasoning_levels : [],
  };
  if (Array.isArray(given.endpoints) && given.endpoints.length > 0) shaped.endpoints = given.endpoints;
  return shaped;
}

export function optionOf(provider: string, id: string, label: string) {
  return { id: `${provider}:${id}`, label, provider };
}

const positiveOf = (value: unknown, most = Number.MAX_SAFE_INTEGER) =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= most ? value : null;

const trimmed = (item: any, key: string): string => (typeof item?.[key] === "string" ? item[key].trim() : "");



const HOUR = 3600;
const DAY = 24 * HOUR;

export function span(seconds: number, language: string): string {
  const pick = (english: string, spanish: string, portuguese: string) =>
    language === "en" ? english : language === "es" ? spanish : portuguese;
  if (seconds === 604_800) return pick("Week", "Semana", "Semana");
  if (seconds === DAY) return pick("1 day", "1 día", "1 dia");
  if (seconds > DAY && seconds % DAY === 0) {
    const days = seconds / DAY;
    return pick(`${days} days`, `${days} días`, `${days} dias`);
  }
  if (seconds >= HOUR) return `${Math.trunc(seconds / HOUR)} h`;
  return `${Math.max(1, Math.trunc(seconds / 60))} min`;
}

function instant(text: unknown): string | null {
  const given = typeof text === "string" ? text.trim() : "";
  if (given === "") return null;
  const ms = parsedTime(given) ?? parsedTime(`${given}T00:00:00Z`);
  return ms === undefined ? null : shown(ms);
}

const epoch = (seconds: number): string | null => (valid(seconds * 1000) ? shown(seconds * 1000) : null);

function titled(text: unknown): string | null {
  const given = (typeof text === "string" ? text : "").trim().replace(/[_-]/g, " ");
  if (given === "") return null;
  return given.charAt(0).toUpperCase() + given.slice(1);
}

function windowOf(value: any): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || typeof value.label !== "string" || typeof value.used_percent !== "number") return null;
  return { id: value.id, label: value.label, used_percent: value.used_percent, resets_at: value.resets_at ?? null, starts_at: value.starts_at ?? null };
}

function lasting(args: any) {
  const window = windowOf(args?.window);
  if (window === null) return null;
  const reset = parsedTime(window.resets_at);
  const start = reset === undefined ? undefined : reset - integer(args?.seconds) * 1000;
  window.starts_at = start !== undefined && valid(start) ? shown(start) : null;
  return window;
}

function monthly(args: any) {
  const window = windowOf(args);
  if (window === null) return null;
  const reset = parsedTime(window.resets_at);
  if (reset === undefined) {
    window.starts_at = null;
    return window;
  }
  const at = new Date(reset);
  const year = at.getUTCMonth() === 0 ? at.getUTCFullYear() - 1 : at.getUTCFullYear();
  const month = (at.getUTCMonth() + 11) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const start = Date.UTC(year, month, Math.min(at.getUTCDate(), last), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds(), at.getUTCMilliseconds());
  window.starts_at = shown(start);
  return window;
}

function limit(name: string, args: any): { found: boolean; value?: unknown } {
  const seconds = integer(args?.seconds);
  switch (name) {
    case "limits.span":
      return { found: true, value: span(seconds, ["en", "es", "pt-BR"].includes(field(args, "language")) ? field(args, "language") : "pt-BR") };
    case "limits.instant":
      return { found: true, value: instant(args) };
    case "limits.epoch":
      return { found: true, value: epoch(seconds) };
    case "limits.after":
      return { found: true, value: epoch(Math.floor(Date.now() / 1000) + seconds) };
    case "limits.titled":
      return { found: true, value: titled(args) };
    case "limits.lasting":
      return { found: true, value: lasting(args) };
    case "limits.monthly":
      return { found: true, value: monthly(args) };
    default:
      return { found: false };
  }
}

export type Listed = { name: string; state: string; reason?: string; received: number; total: number | null; files: { path: string; bytes: number }[] };

export type Running = { process: ReturnType<typeof Bun.spawn>; port: number; used: number };

export type Local = {
  provider: string;
  logs: string[];
  folder: string;
  installs: Listed[];
  runs: any[];
  which: Record<string, string>;
  running: Map<string, Running>;
  started: any[];
  busy: (key: string) => boolean;
  waited: any[];
  lists: boolean;
};

export function emptyLocal(provider = "", folder = "/data/plugins/provider"): Local {
  return { provider, logs: [], folder, installs: [], runs: [], which: {}, running: new Map(), started: [], busy: () => false, waited: [], lists: true };
}

export function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

const answersOk = (port: number, path: string) => Bun.spawnSync(["curl", "-sf", "-o", "/dev/null", `http://127.0.0.1:${port}${path}`]).exitCode === 0;

function start(state: Local, args: any) {
  const key = field(args, "key");
  const known = state.running.get(key);
  if (known) known.used = Date.now();
  if (known && known.process.exitCode === null) return { state: "running", started: false, port: known.port };
  const port = args?.port === true ? freePort() : 0;
  const put = (text: string) => String(text).replaceAll("{port}", String(port));
  const process = Bun.spawn([field(args, "command"), ...(args?.args ?? []).map(put)], { cwd: state.folder, stdout: "ignore", stderr: "ignore" });
  state.started.push(args);
  state.running.set(key, { process, port, used: Date.now() });
  const deadline = Date.now() + 1000 * (args?.ready?.seconds ?? 60);
  while (args?.ready?.http && !answersOk(port, args.ready.http)) {
    if (process.exitCode !== null) throw new Error(`${key} stopped before it was ready`);
    if (Date.now() > deadline) throw new Error(`${args.ready.http} did not answer`);
    Bun.sleepSync(20);
  }
  return { state: "running", started: true, port: args?.port === true ? port : null };
}

function stopped(state: Local, key: string) {
  state.running.get(key)?.process.kill();
  state.running.delete(key);
  return true;
}

function stop(state: Local, args: any) {
  const key = field(args, "key");
  if (typeof args?.unusedMs !== "number") return stopped(state, key);
  state.waited.push(args);
  const deadline = Date.now() + (args.waitMs ?? 0);
  let busyUntil = 0;
  for (;;) {
    const known = state.running.get(key);
    if (known === undefined) return true;
    if (state.busy(key)) busyUntil = Date.now();
    else if (Date.now() - Math.max(known.used, busyUntil) >= args.unusedMs) return stopped(state, key);
    if (Date.now() >= deadline) return false;
    Bun.sleepSync(20);
  }
}

function list(state: Local) {
  if (!state.lists) throw new Error("ctx.process.list is not a function");
  return [...state.running.entries()].map(([key, known]) => ({
    key,
    state: known.process.exitCode === null ? "running" : "absent",
    busy: state.busy(key),
    unusedMs: Date.now() - known.used,
    port: known.port,
  }));
}

export function stopAll(state: Local) {
  for (const key of [...state.running.keys()]) stopped(state, key);
}

function processCall(state: Local, name: string, args: any): unknown {
  switch (name) {
    case "process.which":
      return state.which[field(args, "command")] ?? null;
    case "process.start":
      return start(state, args);
    case "process.status":
      return state.running.get(field(args, "key"))?.process.exitCode === null ? "running" : "absent";
    case "process.stop":
      return stop(state, args);
    case "process.list":
      return list(state);
    case "process.output":
      return "";
    default:
      throw new Error(`ctx.${name} is not a function`);
  }
}

function installCall(state: Local, name: string, args: any, signingIn: boolean): unknown {
  switch (name) {
    case "install.folder":
      return state.folder;
    case "install.private":
      return `${state.folder}/.private/${field(args, "name")}`;
    case "install.list":
      return state.installs;
    case "install.remove":
      state.installs = state.installs.filter((item) => item.name !== field(args, "name"));
      return null;
    case "install.status": {
      const found = state.installs.find((item) => item.name === field(args, "name"));
      return { state: found?.state ?? "absent", program: `${state.folder}/${field(args, "name")}/${field(args, "program")}`, received: found?.received ?? 0, total: found?.total ?? null };
    }
    case "install.run": {
      if (!signingIn) throw new Error(`installing ${field(args, "name")} was not approved for this call`);
      state.runs.push(args);
      const sizes = (args?.steps ?? []).map((step) => step?.download?.bytes).filter((bytes) => typeof bytes === "number");
      const total = sizes.length > 0 ? sizes.reduce((sum, bytes) => sum + bytes, 0) : null;
      return { state: "installing", program: `${state.folder}/${field(args, "name")}/${field(args, "program")}`, received: 0, total };
    }
    default:
      throw new Error(`ctx.${name} is not a function`);
  }
}

export function machine(state: Local, name: string, args: any, signingIn: boolean): { found: boolean; value?: unknown } {
  if (name.startsWith("process.")) return { found: true, value: processCall(state, name, args) };
  if (name.startsWith("install.")) return { found: true, value: installCall(state, name, args, signingIn) };
  return { found: false };
}

export function answered(state: Local, name: string, args: any): { found: boolean; value?: unknown } {
  const limited = limit(name, args);
  if (limited.found) return limited;
  const value = (() => {
    switch (name) {
      case "log":
        state.logs.push(typeof args === "string" ? args : "");
        return null;
      case "encoding.convert":
        return convert(args);
      case "oauth.challenge":
        return challenge(typeof args === "string" ? args : "");
      case "oauth.standard":
        return standard(args);
      case "oauth.form":
        return form(args);
      case "oauth.query":
        return query(args);
      case "oauth.account":
        return accountLabel(typeof args === "string" ? args : "");
      case "clock.now":
        return shown(Date.now());
      case "clock.later":
        return later(args);
      case "crypto.uuid":
        return randomUUID();
      case "catalog.option":
        return optionOf(state.provider, field(args, "id"), field(args, "label"));
      default:
        return undefined;
    }
  })();
  return value === undefined ? { found: false } : { found: true, value };
}

const carried = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

export type Platform = { os: string; arch: string };

export type Context = {
  config: Record<string, unknown>;
  state: Local;
  host?: FakeHost;
  platform?: Platform;
};

export function call(context: Context, name: string, args: unknown): unknown {
  const given = carried(args);
  if (context.host !== undefined && OFFERED.includes(name)) return carried(context.host.call(name, given));
  const ran = machine(context.state, name, given, context.host !== undefined);
  if (ran.found) return carried(ran.value);
  const found = answered(context.state, name, given);
  if (found.found) return carried(found.value);
  throw new Error(`\`${name}\` is offered only while signing in`);
}

function space(context: Context, name: string): any {
  const run = (...args: unknown[]) => call(context, name, args.length > 1 ? args : args[0]);
  return new Proxy(run, {
    get: (target, key) => (typeof key === "string" ? space(context, `${name}.${key}`) : (target as any)[key]),
  });
}

export function contextOf(context: Context): any {
  const base: Record<string, unknown> = {
    config: context.config,
    brand: BRAND,
    platform: context.platform ?? { os: "linux", arch: "x86_64" },
    call: (name: string, value: unknown) => call(context, name, value),
    log: (text: unknown) => call(context, "log", String(text)),
  };
  return new Proxy(base, { get: (target, key) => (key in target ? target[key as string] : space(context, String(key))) });
}
