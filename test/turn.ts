import { readFileSync } from "node:fs";

import { type Shipped, baseOf, configOf } from "./provider.ts";

export type Folded = {
  blocks: any[];
  stop: string;
  usage: { input: number; output: number; cache_read: number; cache_write: number; searches: number };
  served: string | null;
  kept: unknown;
  deltas: any[];
  error: { kind: string; message: string; retry_after_ms?: number } | null;
  done: boolean;
};

export const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url));
export const fixtureText = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");

export function turnOf(given: Record<string, any> = {}) {
  return {
    model: "model-1",
    system: "Help the user.",
    messages: [{ role: "user", blocks: [{ type: "text", text: "hello" }] }],
    tools: [],
    effort: "medium",
    max_tokens: 64_000,
    intent: { cache: "short", priority: "now", key: "conversation-1" },
    conversation: "00000000-0000-4000-8000-000000000001",
    kept: null,
    ...given,
  };
}

export const user = (...blocks: any[]) => ({ role: "user", blocks });
export const assistant = (...blocks: any[]) => ({ role: "assistant", blocks });
export const text = (value: string) => ({ type: "text", text: value });
export const call = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
export const result = (id: string, content: string, isError = false) => ({ type: "tool_result", id, content, is_error: isError });
export const thought = (value: string, payload: unknown, origin: string | null) => ({ type: "thinking", text: value, payload, origin });
export const PIXEL = { media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6wAAAABJRU5ErkJggg==" };

export function encoded(provider: Shipped, given: Record<string, any> = {}, model: unknown = null, config: Record<string, any> = {}) {
  const configured = configOf(config);
  return provider.invoke("encode", { turn: turnOf(given), model, config: configured, base: baseOf(provider, configured) });
}

export function sseFrames(text: string): { event: string; data: string }[] {
  const frames: { event: string; data: string }[] = [];
  let event = "";
  let data: string[] = [];
  const flush = () => {
    if (data.length > 0) frames.push({ event, data: data.join("\n") });
    event = "";
    data = [];
  };
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") flush();
    else if (!line.startsWith(":")) {
      const at = line.indexOf(":");
      const [field, value] = at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 1).replace(/^ /, "")];
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
  }
  flush();
  return frames;
}

const SIZES: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };

function headersOf(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.length) {
    const nameLength = bytes[at];
    const name = new TextDecoder().decode(bytes.slice(at + 1, at + 1 + nameLength));
    at += 1 + nameLength;
    const kind = bytes[at];
    at += 1;
    if (kind === 6 || kind === 7) {
      const length = view.getUint16(at);
      if (kind === 7) out[name] = new TextDecoder().decode(bytes.slice(at + 2, at + 2 + length));
      at += 2 + length;
    } else if (SIZES[kind] !== undefined) at += SIZES[kind];
    else throw new Error("invalid event stream header");
  }
  return out;
}

export function binaryFrames(bytes: Uint8Array): { headers: Record<string, string>; payload: string }[] {
  const frames: { headers: Record<string, string>; payload: string }[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.length) {
    if (bytes.length - at < 12) throw new Error("the event stream was cut short");
    const total = view.getUint32(at);
    const headerLength = view.getUint32(at + 4);
    if (total > 16 << 20 || total < 16 + headerLength) throw new Error(`invalid event stream message length ${total}`);
    if (at + total > bytes.length) throw new Error("the event stream was cut short");
    const headers = headersOf(bytes.slice(at + 12, at + 12 + headerLength));
    const payload = new TextDecoder().decode(bytes.slice(at + 12 + headerLength, at + total - 4));
    frames.push({ headers, payload });
    at += total;
  }
  return frames;
}

export function binaryFrame(headers: [string, string][], payload: string): Uint8Array {
  const encoder = new TextEncoder();
  const head: number[] = [];
  for (const [name, value] of headers) {
    const named = encoder.encode(name);
    const valued = encoder.encode(value);
    head.push(named.length, ...named, 7, valued.length >> 8, valued.length & 255, ...valued);
  }
  const body = encoder.encode(payload);
  const total = 12 + head.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, head.length);
  out.set(head, 12);
  out.set(body, 12 + head.length);
  return out;
}

export const joined = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

export function framesOf(framing: string, body: string | Uint8Array): unknown[] {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const asText = () => new TextDecoder().decode(bytes);
  if (framing === "sse") return sseFrames(asText());
  if (framing === "binary") return binaryFrames(bytes);
  if (framing === "raw") return [asText()];
  return asText()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

export function emptyFold(): Folded {
  return { blocks: [], stop: "end_turn", usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, searches: 0 }, served: null, kept: null, deltas: [], error: null, done: false };
}

function append(folded: Folded, kind: string, piece: string, open: { value: boolean }) {
  const last = folded.blocks[folded.blocks.length - 1];
  if (open.value && last?.type === kind) last.text += piece;
  else folded.blocks.push(kind === "text" ? { type: "text", text: piece } : { type: "thinking", text: piece, payload: null, origin: null });
  open.value = true;
  folded.deltas.push({ [kind]: piece });
}

function sealed(folded: Folded, event: any) {
  const last = folded.blocks[folded.blocks.length - 1];
  if (last?.type === "thinking") {
    last.payload = event.payload ?? null;
    last.origin = event.origin ?? null;
  } else folded.blocks.push({ type: "thinking", text: "", payload: event.payload ?? null, origin: event.origin ?? null });
}

export function fold(events: any[], folded: Folded = emptyFold(), open = { value: false }): Folded {
  for (const event of events) {
    if (folded.done || folded.error) return folded;
    if (event.type === "text" || event.type === "thinking") append(folded, event.type, event.text, open);
    else if (event.type === "seal") sealed(folded, event);
    else if (event.type === "break") open.value = false;
    else if (event.type === "block") {
      open.value = false;
      folded.blocks.push(event.block);
    } else if (event.type === "tool_input") folded.deltas.push({ tool_input: [event.name, event.piece] });
    else if (event.type === "searching") folded.deltas.push({ searching: [event.id, event.query] });
    else if (event.type === "searched") folded.deltas.push({ searched: [event.id, event.found] });
    else if (event.type === "usage") {
      for (const key of Object.keys(folded.usage)) if (typeof event[key] === "number") folded.usage[key] = event[key];
    } else if (event.type === "stop") folded.stop = event.reason;
    else if (event.type === "served") folded.served = event.model;
    else if (event.type === "keep") folded.kept = event.value;
    else if (event.type === "error") folded.error = { kind: event.kind, message: event.message };
    else if (event.type === "done") folded.done = true;
  }
  return folded;
}

export type Framer = (input: { state: unknown; frames: unknown[]; end: boolean }) => { state: unknown; out: any[] };

export function streamed(frame: Framer, frames: unknown[], state: unknown = null, batch = Number.POSITIVE_INFINITY): Folded {
  const folded = emptyFold();
  const open = { value: false };
  let current = state;
  const size = Math.max(1, Math.min(batch, frames.length || 1));
  for (let at = 0; at < frames.length && !folded.done && !folded.error; at += size) {
    const answer = frame(JSON.parse(JSON.stringify({ state: current, frames: frames.slice(at, at + size), end: false })));
    current = answer.state;
    fold(answer.out, folded, open);
  }
  if (!folded.done && !folded.error) fold(frame({ state: current, frames: [], end: true }).out, folded, open);
  if (!folded.done && !folded.error) folded.error = { kind: "network", message: "the stream ended before the turn finished" };
  return folded;
}

export const DEFAULT_REFUSAL = (status: number, body: string) => {
  const shown = body.trim().slice(0, 300);
  const message = shown === "" ? `provider returned HTTP ${status}` : `provider returned HTTP ${status}: ${shown}`;
  const kind = status === 401 || status === 403 ? "unauthorized" : status === 413 ? "too_long" : status === 429 || status >= 500 ? "overloaded" : "provider";
  return { kind, message };
};

export function classified(provider: Shipped, status: number, body: string, headers: [string, string][] = []) {
  const answer = provider.quiet<any>("classify", { status, headers, body }, null);
  if (!answer || !answer.kind) return DEFAULT_REFUSAL(status, body);
  return answer;
}

export type Answer = { status?: number; headers?: [string, string][]; body: string | Uint8Array; batch?: number };

export function simulate(provider: Shipped, given: Record<string, any>, answer: Answer, model: unknown = null, config: Record<string, any> = {}) {
  const sent = encoded(provider, given, model, config);
  const status = answer.status ?? 200;
  if (status < 200 || status >= 300) {
    const folded = emptyFold();
    folded.error = classified(provider, status, typeof answer.body === "string" ? answer.body : new TextDecoder().decode(answer.body), answer.headers ?? []);
    return { sent, folded };
  }
  const framing = sent.framing ?? provider.framing;
  const frame: Framer = (input) => provider.invoke("frame", input);
  return { sent, folded: streamed(frame, framesOf(framing, answer.body), sent.state ?? null, answer.batch) };
}
