import { type Codec, type Event, type Message, type Refusal, type State, type Tool, type Turn, count, cut, fail, finished, isObject, json, put, say, seal, sseData, str, think } from "./common.ts";

export const ORIGIN = "cloud_code";
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

export const level = (effort: string) => (effort === "low" || effort === "medium" ? effort : "high");

function clean(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(clean);
  if (!isObject(schema)) return schema;
  return Object.fromEntries(Object.entries(schema).filter(([key]) => !key.startsWith("$")).map(([key, value]) => [key, clean(value)]));
}

function declaration(tool: Tool) {
  const cleaned = clean(tool.schema);
  const schema: Record<string, any> = isObject(cleaned) ? cleaned : {};
  schema.type = "object";
  if (!isObject(schema.properties) || Object.keys(schema.properties).length === 0) {
    schema.properties = { _placeholder: { type: "boolean", description: "Placeholder. Always pass true." } };
  }
  return { name: tool.name, description: tool.description, parametersJsonSchema: schema };
}

const inline = (image) => ({ inlineData: { mimeType: image.media_type, data: image.data } });

function answer(id: string, content: string, isError: boolean, names: Map<string, string>) {
  const response = isError ? { error: content } : { output: content };
  return { functionResponse: { id, name: names.get(id) ?? "unknown", response } };
}

function user(message: Message, names: Map<string, string>): unknown[] {
  const parts: unknown[] = [];
  for (const block of message.blocks) {
    if ((block.type === "text" || block.type === "reminder") && block.text !== "") parts.push({ text: block.text });
    else if (block.type === "image") parts.push(inline(block));
    else if (block.type === "tool_result") {
      parts.push(answer(block.id, block.content, block.is_error, names));
      parts.push(...(block.images ?? []).map(inline));
    }
  }
  return parts;
}

export const isServerTool = (part) => isObject(part?.toolCall) || isObject(part?.toolResponse);

function model(message: Message): unknown[] {
  const parts: Record<string, unknown>[] = [];
  let pending: unknown = null;
  let called = false;
  for (const block of message.blocks) {
    if (block.type === "thinking" && block.origin === ORIGIN) {
      if (block.text === "") pending = block.payload ?? null;
      else parts.push({ thought: true, text: block.text, thoughtSignature: block.payload ?? SKIP_SIGNATURE });
    } else if (block.type === "text" && block.text !== "") {
      const part: Record<string, unknown> = { text: block.text };
      if (pending !== null) part.thoughtSignature = pending;
      pending = null;
      parts.push(part);
    } else if (block.type === "native" && block.origin === ORIGIN) {
      parts.push(block.item);
    } else if (block.type === "tool_use") {
      const part: Record<string, unknown> = { functionCall: { id: block.id, name: block.name, args: block.input } };
      if (pending !== null) part.thoughtSignature = pending;
      else if (!called) part.thoughtSignature = SKIP_SIGNATURE;
      pending = null;
      called = true;
      parts.push(part);
    }
  }
  return parts;
}

function contents(messages: Message[]) {
  const names = new Map<string, string>();
  for (const message of messages) for (const block of message.blocks) if (block.type === "tool_use") names.set(block.id, block.name);
  const listed = messages
    .map((message) => ({ role: message.role === "user" ? "user" : "model", parts: message.role === "user" ? user(message, names) : model(message) }))
    .filter((content) => content.parts.length > 0);
  if (listed.length === 0 || listed[listed.length - 1].role !== "user") listed.push({ role: "user", parts: [{ text: "Continue." }] });
  return listed;
}

function uuid(): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const joined = hex.join("");
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20)}`;
}

export function body(turn: Turn) {
  const inner: Record<string, unknown> = {
    contents: contents(turn.messages),
    generationConfig: { maxOutputTokens: turn.max_tokens, thinkingConfig: { includeThoughts: true, thinkingLevel: level(turn.effort) } },
    sessionId: turn.conversation,
  };
  if (turn.system.trim() !== "") inner.systemInstruction = { role: "user", parts: [{ text: turn.system }] };
  if (turn.tools.length > 0) inner.tools = [{ functionDeclarations: turn.tools.map(declaration) }];
  return { model: turn.model, project: "", requestId: uuid(), request: inner };
}

function closeText(state: State, out: Event[]) {
  if (state.textOpen) cut(out);
  state.textOpen = false;
}

function closeThinking(state: State, out: Event[]) {
  if (state.thinkingOpen) {
    seal(out, state.signature ?? null, ORIGIN);
    cut(out);
  } else if (state.signature) put(out, { type: "thinking", text: "", payload: state.signature, origin: ORIGIN });
  state.thinkingOpen = false;
  state.signature = null;
}

function call(state: State, given: any, out: Event[]) {
  closeText(state, out);
  closeThinking(state, out);
  state.calls = (state.calls ?? 0) + 1;
  const name = str(given.name);
  const id = str(given.id) !== "" ? given.id : `call_${state.response || "cloud_code"}_${state.calls}`;
  const input = isObject(given.args) ? given.args : {};
  out.push({ type: "tool_input", name, piece: JSON.stringify(input) });
  put(out, { type: "tool_use", id, name, input });
}

const listed = (value: unknown): any[] => (Array.isArray(value) ? value : []);

function asked(state: State, queries: unknown) {
  const known: string[] = (state.queries ??= []);
  for (const query of listed(queries)) if (str(query).trim() !== "" && !known.includes(query)) known.push(query);
}

const perPrompt = (model: unknown) => /^(models\/)?gemini-2/.test(str(model));

function billed(state: State, out: Event[]) {
  const unsourced = perPrompt(state.model) && (state.sources ?? []).length === 0;
  const searches = unsourced ? 0 : (state.queries ?? []).length;
  if (searches !== (state.searches ?? 0)) out.push({ type: "usage", searches });
  state.searches = searches;
}

const searchId = (state: State, at: number) => `search_${state.response || ORIGIN}_${at}`;

function serverTool(state: State, given: any, out: Event[]) {
  closeText(state, out);
  closeThinking(state, out);
  put(out, { type: "native", origin: ORIGIN, item: given });
  const called = given.toolCall;
  if (called?.toolType !== "GOOGLE_SEARCH_WEB") return;
  asked(state, called.args?.queries);
  const id = str(called.id) !== "" ? called.id : searchId(state, listed(state.open).length + 1);
  (state.open ??= []).push(id);
  out.push({ type: "searching", id, query: listed(called.args?.queries).map(str).join("; ") });
}

function grounding(state: State, metadata: any) {
  asked(state, metadata.webSearchQueries);
  for (const chunk of listed(metadata.groundingChunks)) {
    const source = str(chunk?.web?.uri) === "" ? "" : `${str(chunk.web.title)}\n${chunk.web.uri}`;
    if (source !== "" && !listed(state.sources).includes(source)) (state.sources ??= []).push(source);
  }
}

function searched(state: State, out: Event[]) {
  const queries = listed(state.queries);
  if (queries.length > 0 && listed(state.open).length === 0) {
    state.open = [searchId(state, 1)];
    out.push({ type: "searching", id: state.open[0], query: queries.join("; ") });
  }
  for (const id of listed(state.open)) out.push({ type: "searched", id, found: listed(state.sources).join("\n\n") });
}

function part(state: State, given: any, out: Event[]) {
  if (isServerTool(given)) return serverTool(state, given, out);
  const signature = str(given?.thoughtSignature) !== "" ? given.thoughtSignature : null;
  if (given?.thought === true) {
    closeText(state, out);
    const text = str(given.text);
    if (text !== "") state.thinkingOpen = true;
    think(out, text);
    if (signature !== null) state.signature = signature;
    return;
  }
  if (signature !== null) {
    closeText(state, out);
    closeThinking(state, out);
    put(out, { type: "thinking", text: "", payload: signature, origin: ORIGIN });
  }
  if (isObject(given?.functionCall)) call(state, given.functionCall, out);
  else if (str(given?.text) !== "") {
    closeThinking(state, out);
    state.textOpen = true;
    say(out, given.text);
  }
}

function byModality(metadata: any): Record<string, { input: number; output: number; cache_read: number }> {
  const found: Record<string, { input: number; output: number; cache_read: number }> = {};
  const each = (details: unknown, add: (name: string, tokens: number) => void) => {
    for (const detail of listed(details)) {
      const name = str(detail?.modality).toLowerCase();
      if (name === "" || name === "text" || name === "modality_unspecified") continue;
      found[name] ??= { input: 0, output: 0, cache_read: 0 };
      add(name, count(detail.tokenCount));
    }
  };
  each(metadata.promptTokensDetails, (name, tokens) => (found[name].input += tokens));
  each(metadata.cacheTokensDetails, (name, tokens) => {
    found[name].cache_read += tokens;
    found[name].input = Math.max(0, found[name].input - tokens);
  });
  each(metadata.candidatesTokensDetails, (name, tokens) => (found[name].output += tokens));
  return found;
}

function usage(metadata: any, out: Event[]) {
  const read = (key: string) => (typeof metadata[key] === "number" ? metadata[key] : 0);
  const cached = read("cachedContentTokenCount");
  const modalities = byModality(metadata);
  const split = Object.keys(modalities).length > 0 ? { modalities } : {};
  out.push({ type: "usage", input: Math.max(0, read("promptTokenCount") - cached), output: read("candidatesTokenCount") + read("thoughtsTokenCount"), cache_read: cached, cache_write: 0, ...split });
}

export function step(state: State, frame: unknown, out: Event[]) {
  const parsed = json(sseData(frame));
  if (!isObject(parsed)) return;
  const chunk = isObject(parsed.response) ? parsed.response : parsed;
  if (isObject(chunk.error)) {
    const found = error(0, chunk.error);
    fail(found.kind, found.message);
  }
  if (str(chunk.modelVersion) !== "") {
    state.model = chunk.modelVersion;
    out.push({ type: "served", model: chunk.modelVersion });
  }
  if (str(chunk.responseId) !== "") state.response = chunk.responseId;
  if (isObject(chunk.usageMetadata)) usage(chunk.usageMetadata, out);
  const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
  if (candidate === undefined) return;
  for (const each of Array.isArray(candidate.content?.parts) ? candidate.content.parts : []) part(state, each, out);
  if (isObject(candidate.groundingMetadata)) grounding(state, candidate.groundingMetadata);
  billed(state, out);
  if (str(candidate.finishReason) !== "") state.finish = candidate.finishReason;
}

const REFUSED = ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"];

export function end(state: State, out: Event[]) {
  const reason = state.finish;
  if (reason === undefined) fail("network", "the answer stopped before it was complete");
  closeThinking(state, out);
  closeText(state, out);
  searched(state, out);
  if (reason === "MALFORMED_FUNCTION_CALL" || reason === "UNEXPECTED_TOOL_CALL") fail("provider", `the model ended with ${reason}`);
  const stop = reason === "MAX_TOKENS" ? "max_tokens" : REFUSED.includes(reason) ? "refusal" : (state.calls ?? 0) > 0 ? "tool_use" : "end_turn";
  out.push({ type: "stop", reason: stop });
  finished(state, out);
}

export function error(status: number, given: any): Refusal {
  const message = typeof given?.message === "string" ? given.message : "the provider refused the turn";
  const kind = str(given?.status);
  const code = status === 0 ? (typeof given?.code === "number" ? given.code : 0) : status;
  const lower = message.toLowerCase();
  if (lower.includes("token count") || lower.includes("too long") || lower.includes("exceeds the maximum number of tokens")) return { kind: "too_long", message };
  if (code === 401 || code === 403 || kind === "UNAUTHENTICATED" || kind === "PERMISSION_DENIED") return { kind: "unauthorized", message };
  if (code === 429 || (code >= 500 && code <= 599) || ["RESOURCE_EXHAUSTED", "UNAVAILABLE", "INTERNAL"].includes(kind)) return { kind: "overloaded", message };
  return { kind: "provider", message: code === 0 ? message : `HTTP ${code}: ${message}` };
}

export function classify(status: number, text: string): Refusal {
  const value = json(text) ?? {};
  const found = Array.isArray(value) && isObject(value[0]?.error) ? value[0].error : value?.error;
  if (isObject(found)) return error(status, found);
  return error(status, { message: text.trim() });
}

export const CLOUD_CODE: Codec = { framing: "sse", effort: level, body, step, end, classify };
