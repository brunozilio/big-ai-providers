import {
  type Codec,
  type Event,
  type Image,
  type Message,
  type Refusal,
  type State,
  type Turn,
  callInput,
  cut,
  dataUrl,
  fail,
  finished,
  isObject,
  json,
  put,
  randomId,
  sseData,
  str,
  textOf,
  toolUses,
} from "./common.ts";

const OPEN = "<think>";
const CLOSE = "</think>";

const failedAnswer = (error: any) => str(error?.message) || "the local model failed";

function user(message: Message, messages: unknown[]) {
  let text = "";
  const images: Image[] = [];
  for (const block of message.blocks) {
    if (block.type === "tool_result") {
      messages.push({ role: "tool", tool_call_id: block.id, content: block.is_error ? `Error: ${block.content}` : block.content });
      images.push(...(block.images ?? []));
    } else if (block.type === "text") text += block.text;
    else if (block.type === "reminder") text += text === "" ? block.text : `\n\n${block.text}`;
    else if (block.type === "image") images.push(block);
  }
  if (images.length > 0) {
    const parts: unknown[] = text === "" ? [] : [{ type: "text", text }];
    parts.push(...images.map((image) => ({ type: "image_url", image_url: { url: dataUrl(image) } })));
    messages.push({ role: "user", content: parts });
  } else if (text !== "") messages.push({ role: "user", content: text });
}

function assistant(message: Message) {
  const calls = toolUses(message).map((use) => ({
    id: use.id,
    type: "function",
    function: { name: use.name, arguments: use.input === null || use.input === undefined ? "{}" : JSON.stringify(use.input) },
  }));
  const text = textOf(message);
  const turn: Record<string, unknown> = { role: "assistant", content: text === "" ? null : text };
  if (calls.length > 0) turn.tool_calls = calls;
  return turn;
}

export function body(turn: Turn) {
  const messages: unknown[] = [];
  if (turn.system !== "") messages.push({ role: "system", content: turn.system });
  for (const message of turn.messages) {
    if (message.role === "user") user(message, messages);
    else messages.push(assistant(message));
  }
  const sent: Record<string, unknown> = {
    model: turn.model,
    messages,
    max_tokens: turn.max_tokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (turn.tools.length > 0) {
    sent.tools = turn.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.schema } }));
  }
  return sent;
}

function trimmed(state: State, key: string, piece: string, out: Event[], kind: string) {
  const held = state[key] ?? { started: false, held: "" };
  state[key] = held;
  let text = held.started ? piece : piece.trimStart();
  if (text === "") return;
  held.started = true;
  text = held.held + text;
  const tail = /\s*$/.exec(text)?.[0] ?? "";
  held.held = tail;
  const now = text.slice(0, text.length - tail.length);
  if (now !== "") out.push({ type: kind, text: now });
}

const emitText = (state: State, text: string, out: Event[]) =>
  trimmed(state, state.inThink ? "thinking" : "text", text, out, state.inThink ? "thinking" : "text");

export function partialTag(text: string, tag: string): number {
  for (let n = tag.length - 1; n >= 1; n -= 1) {
    if (text.length >= n && tag.startsWith(text.slice(text.length - n))) return n;
  }
  return 0;
}

export function content(state: State, piece: string, out: Event[]) {
  let rest = (state.held ?? "") + piece;
  for (;;) {
    const tag = state.inThink ? CLOSE : OPEN;
    const at = rest.indexOf(tag);
    if (at >= 0) {
      emitText(state, rest.slice(0, at), out);
      state.inThink = !state.inThink;
      rest = rest.slice(at + tag.length);
      if (!state.inThink) rest = rest.trimStart();
      continue;
    }
    const keep = partialTag(rest, tag);
    emitText(state, rest.slice(0, rest.length - keep), out);
    state.held = rest.slice(rest.length - keep);
    return;
  }
}

function call(state: State, given: any) {
  state.calls ??= [];
  const index = typeof given?.index === "number" ? given.index : 0;
  const last = state.calls[state.calls.length - 1];
  if (!last || last.index !== index) state.calls.push({ index, id: "", name: "", arguments: "" });
  const current = state.calls[state.calls.length - 1];
  if (str(given?.id) !== "") current.id = given.id;
  if (str(given?.function?.name) !== "") current.name = given.function.name;
  current.arguments += str(given?.function?.arguments);
}

function usage(given: any, out: Event[]) {
  const cached = typeof given.prompt_tokens_details?.cached_tokens === "number" ? given.prompt_tokens_details.cached_tokens : 0;
  const prompt = typeof given.prompt_tokens === "number" ? given.prompt_tokens : 0;
  const output = typeof given.completion_tokens === "number" ? given.completion_tokens : 0;
  out.push({ type: "usage", input: Math.max(0, prompt - cached), output, cache_read: cached });
}

function complete(state: State, out: Event[]) {
  const held = state.held ?? "";
  state.held = "";
  emitText(state, held, out);
  cut(out);
  const calls = state.calls ?? [];
  for (const each of calls) {
    put(out, { type: "tool_use", id: each.id === "" ? randomId("call_") : each.id, name: each.name, input: callInput(each.name, each.arguments) });
  }
  const reason = calls.length > 0 ? "tool_use" : state.finish === "length" ? "max_tokens" : "end_turn";
  out.push({ type: "stop", reason });
  finished(state, out);
}

export function step(state: State, frame: unknown, out: Event[]) {
  const data = sseData(frame);
  if (data.trim() === "[DONE]") return complete(state, out);
  const chunk = json(data);
  if (!isObject(chunk)) return;
  if (isObject(chunk.error)) fail("provider", failedAnswer(chunk.error));
  if (isObject(chunk.usage)) usage(chunk.usage, out);
  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  if (choice === undefined) return;
  const delta = choice.delta ?? {};
  for (const key of ["reasoning_content", "reasoning"]) {
    if (str(delta[key]) !== "") trimmed(state, "thinking", delta[key], out, "thinking");
  }
  if (typeof delta.content === "string") content(state, delta.content, out);
  for (const each of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) call(state, each);
  if (typeof choice.finish_reason === "string") state.finish = choice.finish_reason;
}

export function end(state: State, out: Event[]) {
  if (state.finish === undefined) fail("network", "the answer stopped before it was complete");
  complete(state, out);
}

export function classify(status: number, text: string): Refusal {
  const parsed = json(text);
  const reason = isObject(parsed?.error) ? failedAnswer(parsed.error) : text;
  if (status === 401 || status === 403) return { kind: "unauthorized", message: reason };
  if (status === 413) return { kind: "too_long", message: reason };
  if (reason.includes("context length") || reason.includes("context_length")) return { kind: "too_long", message: reason };
  if (status === 429 || status >= 500) return { kind: "overloaded", message: reason };
  return { kind: "provider", message: reason };
}

export const CHAT: Codec = { framing: "sse", effort: (effort) => effort, body, step, end, classify };
