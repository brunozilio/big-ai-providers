import type { Config, Headers, Model } from "sdk/providers/index.ts";

export type Image = { media_type: string; data: string };

export type Block =
  | { type: "text"; text: string }
  | { type: "reminder"; text: string }
  | { type: "image"; media_type: string; data: string }
  | { type: "tool_use"; id: string; name: string; input: any }
  | { type: "tool_result"; id: string; content: string; is_error: boolean; images?: Image[] }
  | { type: "thinking"; text: string; payload: any; origin: string | null }
  | { type: "native"; origin: string; item: any };

export type Message = { role: "user" | "assistant"; blocks: Block[] };
export type Tool = { name: string; description: string; schema: any };
export type Intent = { cache?: "long" | "short" | "none"; priority?: "now" | "later"; key?: string } | null;

export type Turn = {
  model: string;
  system: string;
  messages: Message[];
  tools: Tool[];
  effort: string;
  max_tokens: number;
  intent: Intent;
  conversation: string;
  kept: { value: any; sent: number } | null;
};

export type EncodeInput = { turn: Turn; model: Model | null; config: Config; base: string };
export type Event = { type: string; [key: string]: unknown };
export type Refusal = { kind: string; message: string; retry_after_ms?: number };
export type State = Record<string, any>;

export class Failed {
  constructor(
    readonly kind: string,
    readonly message: string,
  ) {}
}

export const fail = (kind: string, message: string): never => {
  throw new Failed(kind, message);
};

export type Codec = {
  framing: string;
  effort: (effort: string) => string;
  body: (turn: Turn) => any;
  start?: (turn: Turn, model: Model | null) => State;
  step: (state: State, frame: any, out: Event[]) => void;
  end: (state: State, out: Event[]) => void;
  classify: (status: number, body: string) => Refusal;
};

export const say = (out: Event[], text: string) => {
  if (text !== "") out.push({ type: "text", text });
};
export const think = (out: Event[], text: string) => {
  if (text !== "") out.push({ type: "thinking", text });
};
export const seal = (out: Event[], payload: unknown, origin: string | null) => out.push({ type: "seal", payload: payload ?? null, origin });
export const cut = (out: Event[]) => out.push({ type: "break" });
export const put = (out: Event[], block: Block) => out.push({ type: "block", block });
export const finished = (state: State, out: Event[]) => {
  out.push({ type: "done" });
  state.over = true;
};

export const str = (value: unknown): string => (typeof value === "string" ? value : "");
export const count = (value: unknown): number => (typeof value === "number" && value >= 0 ? Math.floor(value) : 0);
export const isObject = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
export const dataUrl = (image: Image) => `data:${image.media_type};base64,${image.data}`;
export const json = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch (_) {
    return undefined;
  }
};

export function callInput(name: string, text: string): any {
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    return fail("provider", `the call to ${name} was not valid JSON: ${String((error as Error)?.message ?? error)}`);
  }
}

export function randomId(prefix: string): string {
  let hex = "";
  for (let at = 0; at < 32; at += 1) hex += Math.floor(Math.random() * 16).toString(16);
  return `${prefix}${hex}`;
}

export function frameWith(codec: Codec, input: { state: State | null; frames: unknown[]; end: boolean }) {
  const state: State = input.state ?? {};
  const out: Event[] = [];
  if (state.over) return { state, out };
  try {
    for (const frame of input.frames ?? []) {
      codec.step(state, frame, out);
      if (state.over) return { state, out };
    }
    if (input.end) codec.end(state, out);
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    out.push({ type: "error", kind: error.kind, message: error.message });
    state.over = true;
  }
  return { state, out };
}

export const sseData = (frame: any): string => (typeof frame === "string" ? frame : str(frame?.data));

const SHOWN = 300;

export function plainRefusal(status: number, body: string): Refusal {
  const shown = body.trim().slice(0, SHOWN);
  const message = shown === "" ? `provider returned HTTP ${status}` : `provider returned HTTP ${status}: ${shown}`;
  if (status === 401 || status === 403) return { kind: "unauthorized", message };
  if (status === 413) return { kind: "too_long", message };
  if (status === 429 || status >= 500) return { kind: "overloaded", message };
  return { kind: "provider", message };
}

export function retryAfterMs(headers: Headers): number | undefined {
  const found = (headers ?? []).find(([name]) => name.toLowerCase() === "retry-after-ms")?.[1];
  const millis = Number.parseFloat(String(found ?? "").trim());
  return Number.isFinite(millis) && millis >= 0 ? millis : undefined;
}

export function classifyWith(codec: Codec, input: { status: number; headers: Headers; body: string }): Refusal {
  const refusal: Refusal = codec.classify(input.status, String(input.body ?? ""));
  const wait = retryAfterMs(input.headers);
  return wait === undefined ? refusal : { ...refusal, retry_after_ms: wait };
}

export const UNDECLARED_OUTPUT_LIMIT = 8192;

export function outputLimit(model: Model | null | undefined, body: any): number {
  const declared = model?.capabilities?.max_output_tokens;
  const asked = body?.max_tokens;
  if (typeof declared !== "number") return UNDECLARED_OUTPUT_LIMIT;
  return Number.isInteger(asked) && asked >= 0 ? Math.min(declared, asked) : declared;
}

export const WEB_SEARCH = "WebSearch";

export function nativeSearch(native: unknown, body: any) {
  if (!isObject(native) || !Array.isArray(body?.tools)) return body;
  const at = body.tools.findIndex((tool) => tool?.name === WEB_SEARCH || tool?.function?.name === WEB_SEARCH);
  if (at < 0) return body;
  const replaced: Record<string, unknown> = { ...native };
  if (body.tools[at].cache_control !== undefined) replaced.cache_control = body.tools[at].cache_control;
  body.tools[at] = replaced;
  return body;
}

export type Hooks = {
  codec: (model: Model | null) => Codec;
  path: (config: Config, model: Model | null, body: any) => string;
  headers: (config: Config) => Headers;
  shape?: (model: Model | null, body: any, effort: string, intent: Intent) => any;
  bind?: (config: Config, body: any) => any;
  turnHeaders?: (model: Model | null, body: any) => Headers;
  webSearch?: (name: string) => unknown;
  inConversation?: (name: string) => boolean;
};

export function encodeWith(hooks: Hooks, input: EncodeInput) {
  const { turn, model, config } = input;
  const codec = hooks.codec(model);
  let body = codec.body(turn);
  if (hooks.webSearch) nativeSearch(hooks.webSearch(turn.model), body);
  if (!hooks.inConversation?.(turn.model)) intoTools(body);
  if (hooks.shape) body = hooks.shape(model, body, codec.effort(turn.effort), turn.intent ?? null);
  const extra = hooks.turnHeaders?.(model, body) ?? [];
  const url = `${input.base}${hooks.path(config, model, body)}`;
  if (hooks.bind) body = hooks.bind(config, body);
  const state = codec.start?.(turn, model) ?? {};
  return { url, headers: [...hooks.headers(config), ...extra], body, state, framing: codec.framing };
}

export function intoTools(body: any) {
  if (!Array.isArray(body?.input)) return body;
  const added: unknown[] = [];
  body.input = body.input.filter((item) => {
    if (item?.type !== "additional_tools") return true;
    added.push(...(Array.isArray(item.tools) ? item.tools : []));
    return false;
  });
  if (added.length === 0) return body;
  if (!Array.isArray(body.tools)) body.tools = [];
  body.tools.push(...added);
  return body;
}

export function toolsInConversation(model: string): boolean {
  const name = model.split(":").pop() ?? "";
  if (!name.startsWith("gpt-")) return false;
  const version = name.slice(4).split("-")[0];
  const [major, minor = "0"] = version.includes(".") ? version.split(/\.(.*)/s) : [version, "0"];
  if (!/^\d+$/.test(major) || !/^\d+$/.test(minor)) return false;
  return Number(major) > 5 || (Number(major) === 5 && Number(minor) >= 4);
}

export const TOOL_SEARCH = "ToolSearch";
export const LOADED = "Loaded; call them from now on:\n";
export const WAITING = "\n\nNot loaded yet: ";

export function loadedNames(result: string): string[] {
  if (!result.startsWith(LOADED)) return [];
  const shown = result.slice(LOADED.length);
  const cut = shown.indexOf(WAITING);
  const listed = json(cut < 0 ? shown : shown.slice(0, cut));
  return Array.isArray(listed) ? listed.map((tool) => tool?.name).filter((name) => typeof name === "string") : [];
}

export const toolUses = (message: Message) => message.blocks.filter((block) => block.type === "tool_use") as Extract<Block, { type: "tool_use" }>[];
export const textOf = (message: Message) =>
  message.blocks
    .filter((block) => block.type === "text")
    .map((block) => (block as { text: string }).text)
    .join("");
