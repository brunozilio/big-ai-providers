import type { Model } from "sdk/providers/index.ts";
import { type Codec, type Event, type Message, type Refusal, type State, type Turn, callInput, cut, fail, finished, isObject, json, put, say, seal, str, think } from "./common.ts";

const result = (id: string, content: string, isError: boolean) => ({ toolUseId: id, content: [{ text: content }], status: isError ? "error" : "success" });

function imageValue(image) {
  const format = image.media_type.startsWith("image/") ? image.media_type.slice("image/".length) : image.media_type;
  return { format: format === "jpg" ? "jpeg" : format, source: { bytes: image.data } };
}

function user(model: string, content: string, images: unknown[], results: unknown[]) {
  const input: Record<string, unknown> = { content, modelId: model };
  if (images.length > 0) input.images = images;
  if (results.length > 0) input.userInputMessageContext = { toolResults: results };
  return { userInputMessage: input };
}

function message(message: Message, model: string) {
  const texts: string[] = [];
  const images: unknown[] = [];
  const results: unknown[] = [];
  const calls: unknown[] = [];
  for (const block of message.blocks) {
    if (block.type === "text" || block.type === "reminder") texts.push(block.text);
    else if (block.type === "image") images.push(imageValue(block));
    else if (block.type === "tool_result") {
      results.push(result(block.id, block.content, block.is_error));
      images.push(...(block.images ?? []).map(imageValue));
    } else if (block.type === "tool_use") calls.push({ toolUseId: block.id, name: block.name, input: block.input });
  }
  const content = texts.join("\n\n");
  if (message.role === "user") return user(model, content, images, results);
  const reply: Record<string, unknown> = { content };
  if (calls.length > 0) reply.toolUses = calls;
  return { assistantResponseMessage: reply };
}

export function body(turn: Turn) {
  const messages: any[] = turn.messages.map((each) => message(each, turn.model));
  const last = turn.messages[turn.messages.length - 1];
  if (!last || last.role !== "user") messages.push(user(turn.model, "Continue.", [], []));
  const first = messages.find((each) => each.userInputMessage !== undefined);
  if (first) {
    const text = str(first.userInputMessage.content);
    first.userInputMessage.content = text === "" ? turn.system : `${turn.system}\n\n${text}`;
  }
  const current = messages.pop() ?? {};
  if (turn.tools.length > 0) {
    current.userInputMessage.userInputMessageContext ??= {};
    current.userInputMessage.userInputMessageContext.tools = turn.tools.map((tool) => ({
      toolSpecification: { name: tool.name, description: tool.description, inputSchema: { json: tool.schema } },
    }));
  }
  const state: Record<string, unknown> = { chatTriggerType: "MANUAL", conversationId: turn.conversation, currentMessage: current };
  if (messages.length > 0) state.history = messages;
  return { conversationState: state, output_config: { effort: turn.effort } };
}

const STOPS: Record<string, string> = {
  TOOL_USE: "tool_use",
  MAX_TOKENS: "max_tokens",
  CONTEXT_WINDOW_OVERFLOW: "max_tokens",
  CONTENT_FILTERED: "refusal",
  GUARDRAIL_INTERVENED: "refusal",
};

const UNAUTHORIZED = ["AccessDeniedException", "UnauthorizedException", "ExpiredTokenException"];
const OVERLOADED = ["ThrottlingException", "ServiceUnavailableException", "InternalServerException"];

export function error(kind: string, given: any): Refusal {
  const message = typeof given?.message === "string" ? given.message : typeof given?.Message === "string" ? given.Message : kind;
  const named = kind.split("#").pop() ?? kind;
  if (given?.reason === "CONTENT_LENGTH_EXCEEDS_THRESHOLD" || message.includes("too long")) return { kind: "too_long", message };
  if (UNAUTHORIZED.includes(named)) return { kind: "unauthorized", message };
  if (OVERLOADED.includes(named)) return { kind: "overloaded", message };
  return { kind: "provider", message };
}

function closeText(state: State, out: Event[]) {
  if (state.textOpen) cut(out);
  state.textOpen = false;
}

function closeThinking(state: State, out: Event[]) {
  if (state.thinkingOpen) {
    seal(out, state.signature ?? null, null);
    cut(out);
  }
  state.thinkingOpen = false;
  state.signature = null;
}

function closeTool(state: State, out: Event[]) {
  const tool = state.tool;
  if (!tool) return;
  state.tool = null;
  state.called = true;
  put(out, { type: "tool_use", id: tool.id, name: tool.name, input: callInput(tool.name, tool.json) });
}

function text(state: State, piece: string, out: Event[]) {
  if (piece === "") return;
  closeThinking(state, out);
  state.chars = (state.chars ?? 0) + [...piece].length;
  state.textOpen = true;
  say(out, piece);
}

function reasoning(state: State, given: any, out: Event[]) {
  const piece = str(given.text);
  if (piece !== "") {
    closeText(state, out);
    state.thinkingOpen = true;
    think(out, piece);
  }
  if (str(given.signature) !== "") state.signature = given.signature;
}

function tool(state: State, given: any, out: Event[]) {
  const id = str(given.toolUseId);
  if (state.tool && state.tool.id !== id) closeTool(state, out);
  if (!state.tool) {
    closeText(state, out);
    closeThinking(state, out);
    state.tool = { id, name: str(given.name), json: "" };
  }
  const piece = str(given.input);
  state.chars = (state.chars ?? 0) + [...piece].length;
  state.tool.json += piece;
  if (given.stop === true) closeTool(state, out);
}

function event(state: State, kind: string, payload: any, out: Event[]) {
  if (kind !== "initial-response") state.events = (state.events ?? 0) + 1;
  if (str(payload.modelId) !== "") out.push({ type: "served", model: payload.modelId });
  if (kind === "assistantResponseEvent") text(state, str(payload.content), out);
  else if (kind === "reasoningContentEvent") reasoning(state, payload, out);
  else if (kind === "toolUseEvent") tool(state, payload, out);
  else if (kind === "metadataEvent" && typeof payload.stopReason === "string") state.stop = STOPS[payload.stopReason] ?? "end_turn";
  else if (kind === "contextUsageEvent" && typeof payload.contextUsagePercentage === "number") state.context = payload.contextUsagePercentage;
  else if (kind === "invalidStateEvent") fail("provider", str(payload.message));
}

export function step(state: State, frame: any, out: Event[]) {
  const headers = frame?.headers ?? {};
  const parsed = json(str(frame?.payload));
  const payload = isObject(parsed) ? parsed : {};
  const type = headers[":message-type"];
  if (type === "exception" || type === "error") {
    const found = error(str(headers[":exception-type"] ?? headers[":error-code"]), payload);
    fail(found.kind, found.message);
  }
  if (type === "event") event(state, str(headers[":event-type"]), payload, out);
}

export function end(state: State, out: Event[]) {
  if ((state.events ?? 0) === 0) fail("network", "the answer stopped before it was complete");
  closeThinking(state, out);
  closeText(state, out);
  closeTool(state, out);
  const stop = state.stop ?? (state.called ? "tool_use" : "end_turn");
  const window = typeof state.window === "number" ? state.window : null;
  const input = typeof state.context === "number" && window !== null ? Math.round((Math.min(100, Math.max(0, state.context)) / 100) * window) : 0;
  out.push({ type: "usage", input, output: Math.ceil((state.chars ?? 0) / 4), cache_read: 0, cache_write: 0 });
  out.push({ type: "stop", reason: stop });
  finished(state, out);
}

export function classify(status: number, text: string): Refusal {
  const parsed = json(text) ?? {};
  const found = error(str(parsed.__type), parsed);
  if (found.kind === "provider" && (status === 401 || status === 403)) return { kind: "unauthorized", message: text };
  if (found.kind === "provider" && (status === 429 || status >= 500)) return { kind: "overloaded", message: found.message };
  if (found.kind === "provider") return { kind: "provider", message: `HTTP ${status}: ${found.message}` };
  return found;
}

const start = (_turn: Turn, model: Model | null) => ({ window: typeof model?.window === "number" ? model.window : null });

export const EVENT_STREAM: Codec = { framing: "binary", effort: (effort) => effort, body, start, step, end, classify };
