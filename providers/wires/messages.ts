import {
  type Block,
  type Codec,
  type Event,
  type Message,
  type Refusal,
  type State,
  type Turn,
  callInput,
  cut,
  fail,
  finished,
  isObject,
  json,
  put,
  say,
  seal,
  sseData,
  str,
  think,
} from "./common.ts";

export const ORIGIN = "Anthropic";

const image = (block: { media_type: string; data: string }) => ({
  type: "image",
  source: { type: "base64", media_type: block.media_type, data: block.data },
});

function part(block: Block): unknown {
  switch (block.type) {
    case "text":
    case "reminder":
      return { type: "text", text: block.text };
    case "image":
      return image(block);
    case "tool_result":
      if (block.images !== undefined) {
        const parts = [{ type: "text", text: block.content }, ...block.images.map(image)];
        return { type: "tool_result", tool_use_id: block.id, content: parts, is_error: block.is_error };
      }
      return { type: "tool_result", tool_use_id: block.id, content: block.content, is_error: block.is_error };
    case "thinking":
      return { type: "thinking", thinking: block.text, signature: str(block.payload) };
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input };
    case "native":
      return block.item;
  }
}

function kept(block: Block): boolean {
  if (block.type === "thinking") return block.origin === ORIGIN && block.payload !== null && block.payload !== undefined;
  if (block.type === "native") return block.origin === ORIGIN;
  return true;
}

function message(message: Message) {
  const content = message.blocks.filter(kept).map(part);
  return content.length === 0 ? undefined : { role: message.role, content };
}

export function body(turn: Turn) {
  const sent: Record<string, unknown> = {
    model: turn.model,
    max_tokens: turn.max_tokens,
    stream: true,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: turn.effort },
    system: [{ type: "text", text: turn.system }],
    messages: turn.messages.map(message).filter((each) => each !== undefined),
  };
  if (turn.tools.length > 0) sent.tools = turn.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.schema }));
  return sent;
}

const ERRORS: Record<string, string> = {
  authentication_error: "unauthorized",
  permission_error: "unauthorized",
  overloaded_error: "overloaded",
  rate_limit_error: "overloaded",
  api_error: "overloaded",
  request_too_large: "too_long",
};

export function streamError(error: any): Refusal {
  const message = str(error?.message);
  const kind = str(error?.type);
  if (kind === "invalid_request_error" && message.includes("prompt is too long")) return { kind: "too_long", message };
  return { kind: ERRORS[kind] ?? "provider", message };
}

function usage(out: Event[], given: any) {
  if (!isObject(given)) return;
  const read: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (typeof value === "number") read[key] = value;
  };
  set("input", given.input_tokens);
  set("output", given.output_tokens);
  set("cache_read", given.cache_read_input_tokens);
  set("cache_write", given.cache_creation_input_tokens);
  set("searches", given.server_tool_use?.web_search_requests);
  const short = given.cache_creation?.ephemeral_5m_input_tokens;
  const long = given.cache_creation?.ephemeral_1h_input_tokens;
  if (typeof short === "number" && typeof long === "number") read.cache_writes = { short, long };
  if (Object.keys(read).length > 0) out.push({ type: "usage", ...read });
}

const STOPS: Record<string, string> = {
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refusal",
  pause_turn: "pause_turn",
};

function opened(block: any) {
  switch (isObject(block) ? block.type : undefined) {
    case "text":
      return { kind: "text" };
    case "thinking":
      return { kind: "thinking", signature: "" };
    case "tool_use":
      return { kind: "tool", id: str(block.id), name: str(block.name), json: "" };
    case "redacted_thinking":
      return { kind: "other" };
    default:
      return { kind: "server", block, json: "" };
  }
}

function delta(open: State, given: any, out: Event[]) {
  const kind = str(given?.type);
  if (open.kind === "text" && kind === "text_delta") say(out, str(given.text));
  else if (open.kind === "thinking" && kind === "thinking_delta") think(out, str(given.thinking));
  else if (open.kind === "thinking" && kind === "signature_delta") open.signature += str(given.signature);
  else if (open.kind === "server" && kind === "input_json_delta") open.json += str(given.partial_json);
  else if (open.kind === "tool" && kind === "input_json_delta") {
    const piece = str(given.partial_json);
    open.json += piece;
    if (piece !== "") out.push({ type: "tool_input", name: open.name, piece });
  }
}

function searching(block: any, out: Event[]) {
  if (block?.type === "server_tool_use" && block.name === "web_search") {
    out.push({ type: "searching", id: str(block.id), query: str(block.input?.query) });
  } else if (block?.type === "web_search_tool_result") {
    const listed = Array.isArray(block.content) ? block.content : [];
    const found = listed.filter((each) => typeof each?.title === "string" && typeof each?.url === "string").map((each) => `${each.title}\n${each.url}`);
    out.push({ type: "searched", id: str(block.tool_use_id), found: found.length > 0 ? found.join("\n\n") : str(block.content?.error_code) });
  }
}

function close(open: State, out: Event[]) {
  if (open.kind === "text") cut(out);
  else if (open.kind === "thinking") {
    seal(out, open.signature === "" ? null : open.signature, ORIGIN);
    cut(out);
  } else if (open.kind === "tool") put(out, { type: "tool_use", id: open.id, name: open.name, input: callInput(open.name, open.json) });
  else if (open.kind === "server") {
    const block = open.block;
    const input = json(open.json);
    if (input !== undefined && isObject(block)) block.input = input;
    searching(block, out);
    put(out, { type: "native", origin: ORIGIN, item: block });
  }
}

export function step(state: State, frame: unknown, out: Event[]) {
  const event = json(sseData(frame));
  if (!isObject(event)) return;
  state.open ??= {};
  const index = String(event.index ?? 0);
  switch (event.type) {
    case "message_start":
      return usage(out, event.message?.usage);
    case "content_block_start":
      state.open[index] = opened(event.content_block);
      return;
    case "content_block_delta":
      if (state.open[index]) delta(state.open[index], event.delta, out);
      return;
    case "content_block_stop": {
      const open = state.open[index];
      delete state.open[index];
      if (open) close(open, out);
      return;
    }
    case "message_delta": {
      const reason = event.delta?.stop_reason;
      if (typeof reason === "string") out.push({ type: "stop", reason: STOPS[reason] ?? "end_turn" });
      return usage(out, event.usage);
    }
    case "message_stop":
      return finished(state, out);
    case "error": {
      const error = streamError(event.error);
      return fail(error.kind, error.message);
    }
  }
}

export function end(_state: State, _out: Event[]) {
  fail("network", "the answer stopped before it was complete");
}

export function classify(status: number, text: string): Refusal {
  const error = json(text)?.error;
  if (isObject(error)) return streamError(error);
  if (status === 401 || status === 403) return { kind: "unauthorized", message: text };
  if (status === 413) return { kind: "too_long", message: text };
  if (status === 429 || status >= 500) return { kind: "overloaded", message: `HTTP ${status}` };
  return { kind: "provider", message: `HTTP ${status}: ${text}` };
}

export const MESSAGES: Codec = { framing: "sse", effort: (effort) => effort, body, step, end, classify };

export function cacheMarks(body, mark: Record<string, unknown> | null) {
  if (mark === null) return body;
  body.cache_control = { ...mark };
  for (const list of [body.system, body.tools]) {
    const last = Array.isArray(list) ? list[list.length - 1] : undefined;
    if (last && typeof last === "object") last.cache_control = { ...mark };
  }
  return body;
}

function event(data: Record<string, unknown>): string {
  return `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function blockEvents(block, index: number): string[] {
  const kind = block?.type;
  if (kind === "text") {
    return [
      event({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
      event({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text ?? "" } }),
    ];
  }
  if (kind === "thinking") {
    return [
      event({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } }),
      event({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking ?? "" } }),
      event({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature ?? "" } }),
    ];
  }
  if (kind === "tool_use") {
    return [
      event({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }),
      event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) } }),
    ];
  }
  return [event({ type: "content_block_start", index, content_block: block })];
}

export function messagesStream(message): string {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const usage = message?.usage ?? {};
  const parts = [event({ type: "message_start", message: { ...message, content: [], usage } })];
  blocks.forEach((block, index) => parts.push(...blockEvents(block, index), event({ type: "content_block_stop", index })));
  parts.push(event({ type: "message_delta", delta: { stop_reason: message?.stop_reason ?? null }, usage }));
  parts.push(event({ type: "message_stop" }));
  return parts.join("");
}
