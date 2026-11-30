import {
  type Codec,
  type Event,
  type Message,
  type Refusal,
  type State,
  type Tool,
  type Turn,
  TOOL_SEARCH,
  callInput,
  cut,
  dataUrl,
  fail,
  finished,
  isObject,
  json,
  loadedNames,
  put,
  say,
  seal,
  sseData,
  str,
  think,
} from "./common.ts";

export const ORIGIN = "OpenAi";

export const tool = (spec: Tool) => ({ type: "function", name: spec.name, description: spec.description, parameters: spec.schema, strict: false });

type Loaded = { after: Record<string, unknown[]>; names: string[] };

export function loaded(turn: Turn): Loaded {
  const blocks = turn.messages.flatMap((message) => message.blocks);
  const searches = new Set(blocks.flatMap((block) => (block.type === "tool_use" && block.name === TOOL_SEARCH ? [block.id] : [])));
  const found: Loaded = { after: {}, names: [] };
  for (const block of blocks) {
    if (block.type !== "tool_result" || block.is_error || block.images !== undefined || !searches.has(block.id)) continue;
    const tools = loadedNames(block.content)
      .map((name) => turn.tools.find((spec) => spec.name === name))
      .filter((spec) => spec !== undefined && !found.names.includes(spec.name))
      .map((spec) => {
        found.names.push(spec.name);
        return tool(spec);
      });
    if (tools.length > 0) found.after[block.id] = tools;
  }
  return found;
}

const additional = (tools: unknown[]) => ({ type: "additional_tools", role: "developer", tools });
const inputImage = (image) => ({ type: "input_image", image_url: dataUrl(image), detail: "auto" });
const errorText = (content: string, isError: boolean) => (isError ? `Error: ${content}` : content);

function items(message: Message, found: Loaded): unknown[] {
  const out: unknown[] = [];
  let text = "";
  const flush = () => {
    if (text === "") return;
    const [role, kind] = message.role === "user" ? ["user", "input_text"] : ["assistant", "output_text"];
    out.push({ type: "message", role, content: [{ type: kind, text }] });
    text = "";
  };
  for (const block of message.blocks) {
    if (block.type === "text") {
      text += block.text;
      continue;
    }
    if (block.type === "reminder") {
      text += text === "" ? block.text : `\n\n${block.text}`;
      continue;
    }
    if (block.type === "thinking" && !(block.origin === ORIGIN && typeof block.payload === "string")) continue;
    if (block.type === "native" && block.origin !== ORIGIN) continue;
    flush();
    out.push(...item(block, found));
  }
  flush();
  return out;
}

function item(block, found: Loaded): unknown[] {
  switch (block.type) {
    case "image":
      return [{ type: "message", role: "user", content: [inputImage(block)] }];
    case "thinking":
      return [{ type: "reasoning", summary: [], encrypted_content: block.payload }];
    case "native":
      return [block.item];
    case "tool_use":
      return [{ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input) }];
    case "tool_result":
      if (block.images !== undefined) {
        const output = [{ type: "input_text", text: errorText(block.content, block.is_error) }, ...block.images.map(inputImage)];
        return [{ type: "function_call_output", call_id: block.id, output }];
      }
      return [
        { type: "function_call_output", call_id: block.id, output: errorText(block.content, block.is_error) },
        ...(found.after[block.id] ? [additional(found.after[block.id])] : []),
      ];
  }
  return [];
}

export function body(turn: Turn) {
  const found = loaded(turn);
  const sent: Record<string, unknown> = {
    model: turn.model,
    instructions: turn.system,
    input: turn.messages.flatMap((message) => items(message, found)),
    reasoning: { effort: collapsed(turn.effort), summary: "auto" },
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
  };
  if (turn.tools.length > 0) {
    sent.tools = turn.tools.filter((spec) => !found.names.includes(spec.name)).map(tool);
    sent.tool_choice = "auto";
    sent.parallel_tool_calls = true;
  }
  return sent;
}

export const collapsed = (effort: string) => (effort === "low" || effort === "medium" ? effort : "high");

const FAILURES: Record<string, string> = {
  rate_limit_exceeded: "overloaded",
  usage_limit_reached: "overloaded",
  server_error: "overloaded",
  server_is_overloaded: "overloaded",
  context_length_exceeded: "too_long",
  invalid_api_key: "unauthorized",
  token_expired: "unauthorized",
};

export function failure(error: any): Refusal {
  const message = typeof error?.message === "string" ? error.message : "the response failed";
  const code = typeof error?.code === "string" ? error.code : str(error?.type);
  return { kind: FAILURES[code] ?? "provider", message };
}

const failWith = (error: any) => {
  const found = failure(error);
  return fail(found.kind, found.message);
};

function finalText(state: State, text: string) {
  state.final ??= [];
  if (text !== "" && !state.final.includes(text)) state.final.push(text);
}

function messageItem(state: State, item: any, out: Event[]) {
  const parts = Array.isArray(item.content) ? item.content : [];
  const text = parts.map((part) => (part?.type === "output_text" ? str(part.text) : part?.type === "refusal" ? str(part.refusal) : "")).join("");
  if (text !== "" && !state.textSince) {
    say(out, text);
    state.said = true;
  }
  if (text !== "") cut(out);
  state.textSince = false;
}

function reasoningItem(state: State, item: any, out: Event[]) {
  const summary = (Array.isArray(item.summary) ? item.summary : []).filter((part) => typeof part?.text === "string").map((part) => part.text);
  const encrypted = typeof item.encrypted_content === "string" ? item.encrypted_content : null;
  if (state.thoughtSince) {
    seal(out, encrypted, ORIGIN);
    cut(out);
  } else put(out, { type: "thinking", text: summary.join("\n\n"), payload: encrypted, origin: ORIGIN });
  state.thoughtSince = false;
  state.thought = false;
  state.any = true;
}

function searchItem(state: State, item: any, out: Event[]) {
  const id = str(item.id);
  const action = item.action ?? {};
  out.push({ type: "searching", id, query: typeof action.query === "string" ? action.query : str(action.url) });
  out.push({ type: "searched", id, found: str(item.status) });
  state.searches = (state.searches ?? 0) + 1;
  out.push({ type: "usage", searches: state.searches });
  put(out, { type: "native", origin: ORIGIN, item });
  state.any = true;
}

function callItem(state: State, item: any, out: Event[]) {
  const name = str(item.name);
  const input = callInput(name, str(item.arguments));
  const id = str(item.call_id) !== "" ? item.call_id : str(item.id);
  put(out, { type: "tool_use", id, name, input });
  state.called = true;
  state.any = true;
}

function outputItem(state: State, item: any, out: Event[]) {
  if (!isObject(item)) return;
  const id = str(item.id) !== "" ? item.id : JSON.stringify(item);
  state.seen ??= [];
  if (state.seen.includes(id)) return;
  state.seen.push(id);
  if (item.type === "message") messageItem(state, item, out);
  else if (item.type === "reasoning") reasoningItem(state, item, out);
  else if (item.type === "web_search_call") searchItem(state, item, out);
  else if (item.type === "function_call") callItem(state, item, out);
}

function usage(state: State, given: any, out: Event[]) {
  const details = given?.input_tokens_details;
  const cached = typeof details?.cached_tokens === "number" ? details.cached_tokens : 0;
  const written = typeof details?.cache_write_tokens === "number" ? details.cache_write_tokens : 0;
  const half = details?.cache_write_tokens_details?.ttl_30m_tokens;
  const twelve = details?.cache_write_tokens_details?.ttl_12h_tokens;
  const writes = typeof half === "number" && typeof twelve === "number" ? { cache_writes: { short: half, "12h": twelve } } : {};
  const input = typeof given?.input_tokens === "number" ? given.input_tokens : 0;
  const output = typeof given?.output_tokens === "number" ? given.output_tokens : 0;
  out.push({ type: "usage", input: Math.max(0, input - cached - written), output, cache_read: cached, cache_write: written, ...writes, searches: state.searches ?? 0 });
}

function completed(state: State, response: any, out: Event[]) {
  if (isObject(response?.error)) failWith(response.error);
  if (["failed", "cancelled", "incomplete"].includes(response?.status)) fail("provider", "the response did not complete");
  for (const each of Array.isArray(response?.output) ? response.output : []) outputItem(state, each, out);
  usage(state, response?.usage, out);
  conclude(state, out);
}

function conclude(state: State, out: Event[]) {
  if (!state.said && (state.final ?? []).length > 0) {
    say(out, state.final.join(""));
    state.said = true;
  }
  if (!state.said && !state.any) fail("provider", "empty_response");
  if (state.stop) out.push({ type: "stop", reason: state.stop });
  else if (state.called) out.push({ type: "stop", reason: "tool_use" });
  finished(state, out);
}

function delta(state: State, event: any, out: Event[]) {
  const piece = str(event.delta);
  say(out, piece);
  if (piece !== "") {
    state.said = true;
    state.textSince = true;
  }
}

export function step(state: State, frame: unknown, out: Event[]) {
  const event = json(sseData(frame));
  if (!isObject(event)) return;
  switch (event.type) {
    case "response.output_text.delta":
    case "response.refusal.delta":
      return delta(state, event, out);
    case "response.output_text.done":
      return finalText(state, str(event.text));
    case "response.refusal.done":
      return finalText(state, str(event.refusal));
    case "response.content_part.done":
      return finalText(state, str(event.part?.type === "refusal" ? event.part?.refusal : event.part?.text));
    case "response.reasoning_summary_part.added":
      if (state.thought) think(out, "\n\n");
      return;
    case "response.reasoning_summary_text.delta":
      state.thought = true;
      if (str(event.delta) !== "") state.thoughtSince = true;
      return think(out, str(event.delta));
    case "response.output_item.added":
      if (event.item?.type === "function_call") state.calling = str(event.item.name);
      return;
    case "response.function_call_arguments.delta":
      if (typeof state.calling === "string" && str(event.delta) !== "") out.push({ type: "tool_input", name: state.calling, piece: event.delta });
      return;
    case "response.output_item.done":
      return outputItem(state, event.item, out);
    case "response.completed":
    case "response.done":
      return completed(state, event.response, out);
    case "response.incomplete":
      usage(state, event.response?.usage, out);
      state.stop = "max_tokens";
      return conclude(state, out);
    case "response.failed":
      return failWith(event.response?.error);
    case "error":
      return failWith(event);
  }
}

export function end(_state: State, _out: Event[]) {
  fail("network", "the answer stopped before it was complete");
}

export function classify(status: number, text: string): Refusal {
  const parsed = json(text);
  const error = parsed === undefined ? undefined : isObject(parsed.error) ? parsed.error : parsed;
  if (status === 401 || status === 403) return { kind: "unauthorized", message: text };
  if (typeof error?.message === "string") {
    const found = failure(error);
    return found.kind === "provider" && (status === 429 || status >= 500) ? { kind: "overloaded", message: found.message } : found;
  }
  if (status === 429 || status >= 500) return { kind: "overloaded", message: `HTTP ${status}` };
  return { kind: "provider", message: `HTTP ${status}: ${text}` };
}

export const RESPONSES: Codec = { framing: "sse", effort: (effort) => effort, body, step, end, classify };

export function cacheKey(body, intent) {
  if (typeof intent?.key === "string") body.prompt_cache_key = intent.key;
  return body;
}
