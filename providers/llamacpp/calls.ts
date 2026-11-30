import { type Codec, type Event, type State, type Turn, isObject, json, sseData, str } from "../wires/common.ts";
import { partialTag } from "../wires/chat.ts";

type Region = { open: string; close: string; kind: "think" | "call" | "function" };

const REGIONS: Region[] = [
  { open: "<think>", close: "</think>", kind: "think" },
  { open: "<tool_call>", close: "</tool_call>", kind: "call" },
  { open: "<function=", close: "</function>", kind: "function" },
];

const FIRST = 1000;

export type Call = { name: string; arguments: string };

type Kinds = Record<string, Record<string, string>>;

function between(text: string, open: string, close: string): [string, string] | null {
  const start = text.indexOf(open);
  if (start < 0) return null;
  const from = start + open.length;
  const end = text.indexOf(close, from);
  if (end < 0) return null;
  return [text.slice(from, end), text.slice(end + close.length)];
}

const unwrapped = (value: string) => value.replace(/^\n/, "").replace(/\n$/, "");

function xmlCall(body: string, kinds: Kinds): Call | null {
  const named = between(body, "<function=", ">");
  if (named === null) return null;
  const name = named[0].trim();
  let rest = named[1];
  const values: Record<string, unknown> = {};
  for (;;) {
    const key = between(rest, "<parameter=", ">");
    if (key === null) break;
    const after = key[1];
    const closed = [after.indexOf("</parameter>"), after.indexOf("</function>")].filter((at) => at >= 0);
    const end = closed.length > 0 ? Math.min(...closed) : after.length;
    const raw = unwrapped(after.slice(0, end));
    const parameter = key[0].trim();
    const parsed = kinds[name]?.[parameter] === "string" ? undefined : json(raw);
    values[parameter] = parsed === undefined ? raw : parsed;
    rest = after.slice(end);
  }
  return { name, arguments: JSON.stringify(values) };
}

function jsonCall(body: string): Call | null {
  const value = json(body.trim());
  if (!isObject(value) || typeof value.name !== "string") return null;
  const given = value.arguments ?? value.parameters;
  const shown = typeof given === "string" ? given : given === undefined || given === null ? "{}" : JSON.stringify(given);
  return { name: value.name, arguments: shown };
}

export function parsedCall(body: string, kinds: Kinds = {}): Call | null {
  return body.trim().startsWith("{") ? jsonCall(body) : xmlCall(body, kinds);
}

export function kindsOf(turn: Turn): Kinds {
  const kinds: Kinds = {};
  for (const tool of turn.tools ?? []) {
    const properties = isObject(tool.schema?.properties) ? tool.schema.properties : {};
    kinds[tool.name] = Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, str((value as any)?.type)]));
  }
  return kinds;
}

function opened(rest: string): [number, Region] | null {
  let best: [number, Region] | null = null;
  for (const region of REGIONS) {
    const at = rest.indexOf(region.open);
    if (at >= 0 && (best === null || at < best[0])) best = [at, region];
  }
  return best;
}

function finishCall(scan: State, region: Region, body: string) {
  const whole = region.kind === "function" ? `<function=${body}</function>` : body;
  const call = parsedCall(whole, scan.kinds ?? {});
  if (call !== null) scan.found.push(call);
}

export function split(scan: State, piece: string): string {
  let rest = (scan.held ?? "") + piece;
  let shown = "";
  for (;;) {
    const region: Region | undefined = scan.region === undefined ? undefined : REGIONS.find((each) => each.kind === scan.region);
    if (region === undefined) {
      const found = opened(rest);
      if (found !== null) {
        shown += rest.slice(0, found[0]);
        rest = rest.slice(found[0] + found[1].open.length);
        scan.region = found[1].kind;
        scan.body = "";
        if (found[1].kind === "think") shown += found[1].open;
        continue;
      }
      const keep = Math.max(...REGIONS.map((each) => partialTag(rest, each.open)));
      scan.held = rest.slice(rest.length - keep);
      return shown + rest.slice(0, rest.length - keep);
    }
    const at = rest.indexOf(region.close);
    if (at < 0) {
      const keep = partialTag(rest, region.close);
      const now = rest.slice(0, rest.length - keep);
      if (region.kind === "think") shown += now;
      else scan.body += now;
      scan.held = rest.slice(rest.length - keep);
      return shown;
    }
    if (region.kind === "think") shown += rest.slice(0, at) + region.close;
    else finishCall(scan, region, scan.body + rest.slice(0, at));
    rest = rest.slice(at + region.close.length);
    scan.region = undefined;
    scan.body = "";
  }
}

export function flush(scan: State): string {
  const held = scan.held ?? "";
  scan.held = "";
  const region = REGIONS.find((each) => each.kind === scan.region);
  if (region === undefined || region.kind === "think") return held;
  finishCall(scan, region, scan.body + held);
  scan.region = undefined;
  scan.body = "";
  return "";
}

function calls(scan: State) {
  const found: Call[] = scan.found.splice(0);
  return found.map((call) => {
    scan.count += 1;
    return { index: FIRST + scan.count, id: "", type: "function", function: { name: call.name, arguments: call.arguments } };
  });
}

function rewritten(state: State, frame: unknown): unknown {
  const chunk = json(sseData(frame));
  const delta = isObject(chunk) && Array.isArray(chunk.choices) ? chunk.choices[0]?.delta : undefined;
  if (!isObject(delta) || typeof delta.content !== "string") return frame;
  delta.content = split(state.split, delta.content);
  const found = calls(state.split);
  if (found.length > 0) delta.tool_calls = [...(Array.isArray(delta.tool_calls) ? delta.tool_calls : []), ...found];
  return { event: "", data: JSON.stringify(chunk) };
}

function closing(state: State): unknown {
  const content = flush(state.split);
  const tool_calls = calls(state.split);
  return { event: "", data: JSON.stringify({ choices: [{ delta: { content, tool_calls } }] }) };
}

const fresh = (kinds: Kinds = {}) => ({ kinds, found: [], count: 0, held: "", body: "" });

export function withTextCalls(codec: Codec): Codec {
  const start = (turn: Turn, model) => ({ ...(codec.start?.(turn, model) ?? {}), split: fresh(kindsOf(turn)) });
  const step = (state: State, frame: unknown, out: Event[]) => {
    state.split ??= fresh();
    if (sseData(frame).trim() !== "[DONE]") return codec.step(state, rewritten(state, frame), out);
    codec.step(state, closing(state), out);
    if (!state.over) codec.step(state, frame, out);
  };
  const end = (state: State, out: Event[]) => {
    state.split ??= fresh();
    codec.step(state, closing(state), out);
    if (!state.over) codec.end(state, out);
  };
  return { ...codec, start, step, end };
}
