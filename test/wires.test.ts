import { describe, expect, test } from "bun:test";

import { type Codec, frameWith, intoTools, nativeSearch, outputLimit, toolsInConversation } from "../providers/wires/common.ts";
import { CHAT, body as chatBody, content, partialTag } from "../providers/wires/chat.ts";
import { CLOUD_CODE, SKIP_SIGNATURE, body as cloudBody, level } from "../providers/wires/cloud_code.ts";
import { EVENT_STREAM, body as streamBody } from "../providers/wires/event_stream.ts";
import { MESSAGES, ORIGIN as ANTHROPIC, body as messagesBody } from "../providers/wires/messages.ts";
import { RESPONSES, ORIGIN as OPENAI, body as responsesBody } from "../providers/wires/responses.ts";
import { configOf, shipped } from "./provider.ts";
import {
  PIXEL,
  assistant,
  binaryFrame,
  binaryFrames,
  call,
  fixture,
  fixtureText,
  joined,
  result,
  simulate,
  sseFrames,
  streamed,
  text,
  thought,
  turnOf,
  user,
} from "./turn.ts";

const run = (codec: Codec, frames: unknown[], state: unknown = null, batch = Number.POSITIVE_INFINITY) =>
  streamed((input) => frameWith(codec, input as any), frames, state, batch);

function both(codec: Codec, frames: unknown[], state: unknown = null) {
  const whole = run(codec, frames, state);
  const single = run(codec, frames, state, 1);
  expect(single).toEqual(whole);
  return whole;
}

const sse = (name: string) => sseFrames(fixtureText(name));
const datas = (...lines: string[]) => lines.map((data) => ({ event: "", data }));
const said = (deltas: any[], kind: string) => deltas.filter((delta) => delta[kind] !== undefined).map((delta) => delta[kind]).join("");
const READ = { name: "Read", description: "Reads", schema: { type: "object" } };

describe("the messages codec", () => {
  test("a recorded answer folds into signed thinking, text and a call", () => {
    const folded = both(MESSAGES, sse("messages_tool_use.sse"));
    expect(folded.stop).toBe("tool_use");
    expect(folded.blocks).toEqual([
      thought("I should read it.", "EqQB", ANTHROPIC),
      text("Let me look."),
      call("toolu_1", "Read", { file_path: "src/main.rs" }),
    ]);
    expect(folded.deltas).toEqual([
      { thinking: "I should read it." },
      { text: "Let me " },
      { text: "look." },
      { tool_input: ["Read", '{"file_path": "src/'] },
      { tool_input: ["Read", 'main.rs"}'] },
    ]);
    expect(folded.usage).toEqual({ input: 12, output: 87, cache_read: 4000, cache_write: 0, searches: 0 });
  });

  test("a stream cut before message_stop is a network error", () => {
    const frames = sse("messages_tool_use.sse");
    expect(run(MESSAGES, frames.slice(0, -1)).error?.kind).toBe("network");
  });

  test("error events say what kind of failure it was", () => {
    const kind = (type: string, message: string) => run(MESSAGES, datas(JSON.stringify({ type: "error", error: { type, message } }))).error?.kind;
    expect(kind("overloaded_error", "busy")).toBe("overloaded");
    expect(kind("authentication_error", "bad key")).toBe("unauthorized");
    expect(kind("invalid_request_error", "prompt is too long")).toBe("too_long");
    expect(kind("invalid_request_error", "bad field")).toBe("provider");
  });

  test("a call with broken json is refused and names the tool", () => {
    const folded = run(
      MESSAGES,
      datas(
        '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"Read"}}',
        '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":"}}',
        '{"type":"content_block_stop","index":0}',
      ),
    );
    expect(folded.error?.kind).toBe("provider");
    expect(folded.error?.message).toContain("Read");
  });

  test("a block that is not an object is kept as sent", () => {
    for (const block of ["7", '"text"', "[1]", "true"]) {
      const folded = run(
        MESSAGES,
        datas(
          `{"type":"content_block_start","index":0,"content_block":${block}}`,
          '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}',
          '{"type":"content_block_stop","index":0}',
          '{"type":"message_stop"}',
        ),
      );
      expect(folded.blocks[0].type).toBe("native");
      expect(JSON.stringify(folded.blocks[0].item)).toBe(block);
    }
  });

  test("a server search is kept whole and shown as a search", () => {
    const folded = both(
      MESSAGES,
      datas(
        '{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
        '{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}}}',
        '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\": \\"rust 2026\\"}"}}',
        '{"type":"content_block_stop","index":0}',
        '{"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","content":[{"type":"web_search_result","title":"Rust","url":"https://rust-lang.org","encrypted_content":"EqgB"}]}}',
        '{"type":"content_block_stop","index":1}',
        '{"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":5,"server_tool_use":{"web_search_requests":1}}}',
        '{"type":"message_stop"}',
      ),
    );
    expect(folded.stop).toBe("pause_turn");
    expect(folded.usage.searches).toBe(1);
    expect(folded.blocks[0].item.input.query).toBe("rust 2026");
    expect(folded.blocks[1].item.content[0].encrypted_content).toBe("EqgB");
    expect(folded.blocks.every((block) => block.origin === ANTHROPIC)).toBe(true);
    expect(folded.deltas).toEqual([{ searching: ["srvtoolu_1", "rust 2026"] }, { searched: ["srvtoolu_1", "Rust\nhttps://rust-lang.org"] }]);
  });

  test("refusals name their kind and the wait the server asks for", () => {
    const refused = (type: string, message: string) => JSON.stringify({ type: "error", error: { type, message } });
    expect(MESSAGES.classify(529, refused("overloaded_error", "Overloaded"))).toEqual({ kind: "overloaded", message: "Overloaded" });
    expect(MESSAGES.classify(401, refused("authentication_error", "invalid x-api-key"))).toEqual({ kind: "unauthorized", message: "invalid x-api-key" });
    expect(MESSAGES.classify(413, "big")).toEqual({ kind: "too_long", message: "big" });
    expect(MESSAGES.classify(503, "down")).toEqual({ kind: "overloaded", message: "HTTP 503" });
    expect(MESSAGES.classify(400, "nope")).toEqual({ kind: "provider", message: "HTTP 400: nope" });
  });

  const asked = () =>
    turnOf({
      model: "claude-opus-5-5",
      system: "Be brief.",
      effort: "xhigh",
      messages: [user(text("Read a")), assistant(thought("plan", "sig", ANTHROPIC), call("t1", "Read", { file_path: "a" })), user(result("t1", "x"))],
      tools: [READ],
    });

  test("the body streams with adaptive thinking and the effort and leaves caching to the provider", () => {
    const body = messagesBody(asked() as any);
    expect(body.stream).toBe(true);
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "xhigh" });
    expect(body.cache_control).toBeUndefined();
    expect(body.system).toEqual([{ type: "text", text: "Be brief." }]);
    expect(body.temperature).toBeUndefined();
    expect((body.tools as any)[0].input_schema.type).toBe("object");
    expect(messagesBody(turnOf() as any).tools).toBeUndefined();
  });

  test("thinking goes back signed and tool results pair with their calls", () => {
    const messages = messagesBody(asked() as any).messages as any[];
    expect(messages[1].content[0]).toEqual({ type: "thinking", thinking: "plan", signature: "sig" });
    expect(messages[1].content[1].type).toBe("tool_use");
    expect(messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "x", is_error: false });
  });

  test("only its own reasoning and server searches go back", () => {
    const searched = { type: "web_search_tool_result", tool_use_id: "s1", content: [{ encrypted_content: "Eq" }] };
    const turn = asked();
    (turn.messages[1].blocks as any[]).push({ type: "native", origin: ANTHROPIC, item: searched }, { type: "native", origin: OPENAI, item: { type: "web_search_call" } });
    expect((messagesBody(turn as any).messages as any[])[1].content).toHaveLength(3);
    const reasoned = (payload: unknown, origin: string | null) =>
      JSON.stringify(messagesBody(turnOf({ messages: [user(text("q")), assistant(thought("private", payload, origin), text("Visible answer")), user(text("go"))] }) as any));
    expect(reasoned("OWN", ANTHROPIC)).toContain("OWN");
    expect(reasoned("FOREIGN", "other")).not.toContain("FOREIGN");
    expect(reasoned("UNKNOWN", null)).not.toContain("UNKNOWN");
    expect(reasoned(null, ANTHROPIC)).not.toContain("private");
  });

  test("an image in a tool result is sent visually", () => {
    const turn = turnOf({ messages: [user(text("inspect")), assistant(call("r", "Read", {})), user({ ...result("r", "screenshot"), images: [PIXEL] })] });
    expect((messagesBody(turn as any).messages as any[])[2].content[0].content[1].source.data).toBe(PIXEL.data);
  });
});

describe("the chat codec", () => {
  test("thinking, text and a call fold from a streamed answer", () => {
    const folded = both(CHAT, sse("chat_tool_use.sse"));
    expect(folded.stop).toBe("tool_use");
    expect(folded.blocks).toEqual([thought("Read it first.", null, null), text("Let me look."), call("call_1", "Read", { file_path: "src/main.rs" })]);
    expect([said(folded.deltas, "thinking"), said(folded.deltas, "text")]).toEqual(["Read it first.", "Let me look."]);
    expect([folded.usage.input, folded.usage.output]).toEqual([120, 40]);
  });

  test("a recorded answer with reasoning and a call folds", () => {
    const folded = both(CHAT, sse("chat_reasoning_tool_call.sse"));
    expect(folded.stop).toBe("tool_use");
    expect(folded.blocks).toEqual([
      thought("The user is asking me to list the files in the current directory. Let's run the ls command.", null, null),
      call("6a0e1e76-3e23-43de-b714-0892ec3343a0", "Bash", { command: "ls -la" }),
    ]);
    expect([folded.usage.input, folded.usage.output]).toEqual([324, 52]);
  });

  test("think tags split wherever they break", () => {
    const fold = (pieces: string[]) => {
      const frames = pieces.map((piece) => ({ data: JSON.stringify({ choices: [{ delta: { content: piece } }] }) }));
      const folded = run(CHAT, [...frames, { data: "[DONE]" }]);
      const kind = (type: string) => folded.blocks.filter((block) => block.type === type).map((block) => block.text).join("");
      return [kind("thinking"), kind("text")];
    };
    expect(fold(["<think>a</think>b"])).toEqual(["a", "b"]);
    expect(fold(["<th", "ink>a</", "think>", "b"])).toEqual(["a", "b"]);
    expect(fold(["no tags < here"])).toEqual(["", "no tags < here"]);
    expect(fold(["ends with <"])).toEqual(["", "ends with <"]);
    expect(partialTag("olá <th", "<think>")).toBe(3);
    expect(partialTag("olá", "<think>")).toBe(0);
    const out: any[] = [];
    content({}, "<think>x", out);
    expect(out).toEqual([{ type: "thinking", text: "x" }]);
  });

  test("cached prompt tokens count as cache reads, not input", () => {
    const usage = '{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":800}}}';
    expect(run(CHAT, datas(usage, "[DONE]")).usage).toEqual({ input: 200, output: 20, cache_read: 800, cache_write: 0, searches: 0 });
  });

  test("an answer cut off by its length says so, and one without an end is cut", () => {
    const half = '{"choices":[{"index":0,"delta":{"content":"Half"},"finish_reason":null}]}';
    const folded = run(CHAT, datas(half, '{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}', "[DONE]"));
    expect([folded.stop, folded.blocks]).toEqual(["max_tokens", [text("Half")]]);
    expect(run(CHAT, datas(half)).error?.kind).toBe("network");
    expect(run(CHAT, datas('{"error":{"message":"boom"}}')).error).toEqual({ kind: "provider", message: "boom" });
  });

  test("a call without an id gets one", () => {
    const folded = run(CHAT, datas('{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"Read","arguments":""}}]},"finish_reason":"tool_calls"}]}'));
    expect(folded.blocks[0].id.startsWith("call_")).toBe(true);
    expect(folded.blocks[0].input).toEqual({});
  });

  test("statuses say what kind of failure it was", () => {
    expect(CHAT.classify(401, "{}").kind).toBe("unauthorized");
    expect(CHAT.classify(403, "no").kind).toBe("unauthorized");
    expect(CHAT.classify(413, "big").kind).toBe("too_long");
    expect(CHAT.classify(400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}').kind).toBe("too_long");
    expect(CHAT.classify(400, '{"error":{"message":"context length exceeded"}}')).toEqual({ kind: "too_long", message: "context length exceeded" });
    expect(CHAT.classify(502, "starting").kind).toBe("overloaded");
    expect(CHAT.classify(429, "slow down").kind).toBe("overloaded");
    expect(CHAT.classify(400, '{"error":{"message":"unknown field"}}')).toEqual({ kind: "provider", message: "unknown field" });
  });

  test("the whole conversation and the tools are asked of the served model", () => {
    const turn = turnOf({
      model: "/models/qwen",
      system: "You are the agent.",
      max_tokens: 4096,
      messages: [user(text("Read src/main.rs")), assistant(thought("hm", null, null), text("Reading."), call("call_0", "Read", { file_path: "a" })), user(result("call_0", "no such file", true))],
      tools: [{ name: "Read", description: "Reads a file.", schema: { type: "object", properties: { file_path: { type: "string" } } } }],
    });
    const body = chatBody(turn as any);
    expect([body.model, body.stream, (body.stream_options as any).include_usage, body.max_tokens]).toEqual(["/models/qwen", true, true, 4096]);
    expect(body.messages).toEqual([
      { role: "system", content: "You are the agent." },
      { role: "user", content: "Read src/main.rs" },
      { role: "assistant", content: "Reading.", tool_calls: [{ id: "call_0", type: "function", function: { name: "Read", arguments: '{"file_path":"a"}' } }] },
      { role: "tool", tool_call_id: "call_0", content: "Error: no such file" },
    ]);
    expect((body.tools as any)[0].function.parameters.properties.file_path.type).toBe("string");
  });

  test("a prompt joined to interrupted results goes as the results then one user message", () => {
    const body = chatBody(turnOf({ system: "", messages: [user(result("t1", "interrupted", true), text("Go on"))] }) as any);
    expect(body.messages).toEqual([
      { role: "tool", tool_call_id: "t1", content: "Error: interrupted" },
      { role: "user", content: "Go on" },
    ]);
  });

  test("an image in a tool result is sent visually", () => {
    const body = chatBody(turnOf({ messages: [user(text("inspect")), assistant(call("r", "Read", {})), user({ ...result("r", "shot"), images: [PIXEL] })] }) as any);
    const visual = (body.messages as any[]).find((message) => Array.isArray(message.content));
    expect(visual.content.some((part) => part.type === "image_url" && part.image_url.url === `data:image/png;base64,${PIXEL.data}`)).toBe(true);
  });
});

describe("the responses codec", () => {
  test("a recorded answer folds into reasoning, text and a call", () => {
    const folded = both(RESPONSES, sse("responses_tool_use.sse"));
    expect(folded.stop).toBe("tool_use");
    expect(folded.blocks).toEqual([thought("Look first.", "gAAAA", OPENAI), text("Let me look."), call("call_1", "Read", { file_path: "src/main.rs" })]);
    expect(folded.deltas).toEqual([{ thinking: "Look first." }, { text: "Let me " }, { text: "look." }, { tool_input: ["Read", '{"file_path":"src/main.rs"}'] }]);
    expect(folded.usage).toEqual({ input: 12, output: 87, cache_read: 4000, cache_write: 0, searches: 0 });
  });

  test("an answer cut before completion is a network error", () => {
    expect(run(RESPONSES, sse("responses_tool_use.sse").slice(0, -1)).error?.kind).toBe("network");
  });

  test("text only given at completion is still shown", () => {
    const folded = run(
      RESPONSES,
      datas('{"type":"response.completed","response":{"status":"completed","output":[{"id":"m","type":"message","content":[{"type":"output_text","text":"Done."}]}]}}'),
    );
    expect(folded.blocks).toEqual([text("Done.")]);
    expect(folded.deltas).toEqual([{ text: "Done." }]);
  });

  test("a cut-off answer stops at max tokens", () => {
    const folded = run(RESPONSES, datas('{"type":"response.output_text.delta","delta":"Half"}', '{"type":"response.incomplete","response":{"usage":{"input_tokens":5,"output_tokens":9}}}'));
    expect([folded.stop, folded.blocks]).toEqual(["max_tokens", [text("Half")]]);
  });

  test("failures say what kind of failure it was", () => {
    const failed = (code: string) => run(RESPONSES, datas(`{"type":"response.failed","response":{"error":{"code":"${code}","message":"m"}}}`)).error?.kind;
    expect(failed("rate_limit_exceeded")).toBe("overloaded");
    expect(failed("context_length_exceeded")).toBe("too_long");
    expect(failed("invalid_api_key")).toBe("unauthorized");
    expect(failed("other")).toBe("provider");
    expect(run(RESPONSES, datas('{"type":"response.completed","response":{"status":"completed"}}')).error).toEqual({ kind: "provider", message: "empty_response" });
  });

  test("done-only events and the final output fold without duplicates", () => {
    const folded = run(RESPONSES, datas('{"type":"response.output_text.done","text":"done-only"}', '{"type":"response.done","response":{"output":[],"usage":{"input_tokens":12,"output_tokens":2}}}'));
    expect([folded.deltas, folded.blocks]).toEqual([[{ text: "done-only" }], [text("done-only")]]);
    const item = { id: "fc1", type: "function_call", call_id: "call1", name: "Read", arguments: "{}" };
    const twice = run(
      RESPONSES,
      datas(JSON.stringify({ type: "response.output_item.done", item }), JSON.stringify({ type: "response.completed", response: { output: [item], usage: {} } })),
    );
    expect(twice.blocks.filter((block) => block.type === "tool_use")).toHaveLength(1);
  });

  test("a web search call is kept whole and shown as a search", () => {
    const folded = both(
      RESPONSES,
      datas(
        '{"type":"response.output_item.done","item":{"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"rust 2026"}}}',
        '{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":2}}}',
      ),
    );
    expect([folded.blocks[0].type, folded.blocks[0].item.id, folded.blocks[0].origin]).toEqual(["native", "ws_1", OPENAI]);
    expect(folded.usage.searches).toBe(1);
    expect(folded.deltas).toEqual([{ searching: ["ws_1", "rust 2026"] }, { searched: ["ws_1", "completed"] }]);
  });

  test("reasoning summaries stream apart as they are kept", () => {
    const folded = run(
      RESPONSES,
      datas(
        '{"type":"response.reasoning_summary_part.added","summary_index":0}',
        '{"type":"response.reasoning_summary_text.delta","summary_index":0,"delta":"**Plan**"}',
        '{"type":"response.reasoning_summary_part.added","summary_index":1}',
        '{"type":"response.reasoning_summary_text.delta","summary_index":1,"delta":"**Design**"}',
      ),
    );
    expect(said(folded.deltas, "thinking")).toBe("**Plan**\n\n**Design**");
  });

  test("refusals say what kind they are", () => {
    expect(RESPONSES.classify(401, '{"detail":"Unauthorized"}').kind).toBe("unauthorized");
    const limit = '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}';
    expect(RESPONSES.classify(429, limit)).toEqual({ kind: "overloaded", message: "The usage limit has been reached" });
    expect(RESPONSES.classify(500, '{"error":{"message":"boom"}}')).toEqual({ kind: "overloaded", message: "boom" });
    expect(RESPONSES.classify(400, "nope")).toEqual({ kind: "provider", message: "HTTP 400: nope" });
    const failed = '{"type":"response.failed","response":{"error":{"code":"context_length_exceeded","message":"too long"}}}';
    expect(run(RESPONSES, datas(failed)).error).toEqual({ kind: "too_long", message: "too long" });
  });

  test("the transcript is translated into items", () => {
    const body = responsesBody(
      turnOf({
        model: "gpt-x",
        system: "Be brief.",
        effort: "max",
        messages: [user(text("Read a")), assistant(thought("plan", "enc", OPENAI), text("Reading."), call("c1", "Read", { file_path: "a" })), user(result("c1", "gone", true))],
        tools: [READ],
      }) as any,
    );
    expect([body.instructions, body.store, (body.reasoning as any).effort]).toEqual(["Be brief.", false, "high"]);
    expect((body.tools as any)[0].parameters.type).toBe("object");
    const input = body.input as any[];
    expect(input[0]).toEqual({ type: "message", role: "user", content: [{ type: "input_text", text: "Read a" }] });
    expect(input[1].encrypted_content).toBe("enc");
    expect(input[2].content[0].type).toBe("output_text");
    expect(input[3]).toEqual({ type: "function_call", call_id: "c1", name: "Read", arguments: '{"file_path":"a"}' });
    expect(input[4]).toEqual({ type: "function_call_output", call_id: "c1", output: "Error: gone" });
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.prompt_cache_key).toBeUndefined();
  });

  test("only its own reasoning and searches go back", () => {
    const call1 = { type: "web_search_call", id: "ws_1", status: "completed" };
    const body = responsesBody(turnOf({ messages: [assistant({ type: "native", origin: OPENAI, item: call1 }, { type: "native", origin: ANTHROPIC, item: { type: "x" } }, text("Found it."))] }) as any);
    expect(body.input).toEqual([call1, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Found it." }] }]);
    const reasoned = (payload: unknown, origin: string | null) =>
      JSON.stringify(responsesBody(turnOf({ messages: [user(text("q")), assistant(thought("private", payload, origin), text("Visible answer")), user(text("go"))] }) as any));
    expect(reasoned("OWN-ENCRYPTED", OPENAI)).toContain("OWN-ENCRYPTED");
    expect(reasoned("FOREIGN", "other")).not.toContain("FOREIGN");
    expect(reasoned("UNKNOWN", null)).not.toContain("UNKNOWN");
  });

  test("an image in a tool result is sent visually", () => {
    const body = responsesBody(turnOf({ messages: [user(text("inspect")), assistant(call("r", "Read", {})), user({ ...result("r", "shot"), images: [PIXEL] })] }) as any);
    const output = (body.input as any[]).find((item) => item.type === "function_call_output").output;
    expect([output[1].type, output[1].image_url]).toEqual(["input_image", `data:image/png;base64,${PIXEL.data}`]);
  });

  const found = (names: string[]) => `Loaded; call them from now on:\n${JSON.stringify(names.map((name) => ({ name, description: "", parameters: {} })), null, 2)}`;
  const spec = (name: string) => ({ name, description: `${name} does it`, schema: { type: "object" } });

  test("a tool a search loaded joins the conversation where it was loaded and leaves the tools list", () => {
    const info = "mcp__jira__atlassianUserInfo";
    const body = responsesBody(
      turnOf({
        model: "gpt-5.6-sol",
        messages: [
          user(text("who am I")),
          assistant(call("s1", "ToolSearch", { query: "x" }), call("s2", "ToolSearch", { query: "y" }), call("r1", "Read", {})),
          user(result("s1", found([info, "mcp__other__gone"])), result("s2", found([info])), result("r1", found(["Read"]))),
        ],
        tools: [spec("Read"), spec("ToolSearch"), spec(info)],
      }) as any,
    );
    expect((body.tools as any[]).map((tool) => tool.name)).toEqual(["Read", "ToolSearch"]);
    const input = body.input as any[];
    const at = input.findIndex((item) => item.call_id === "s1" && item.type === "function_call_output");
    expect(input[at + 1]).toEqual({
      type: "additional_tools",
      role: "developer",
      tools: [{ type: "function", name: info, description: `${info} does it`, parameters: { type: "object" }, strict: false }],
    });
    expect(input.filter((item) => item.type === "additional_tools")).toHaveLength(1);
  });

  test("a tool whose search failed stays declared", () => {
    const body = responsesBody(
      turnOf({ messages: [user(text("go")), assistant(call("s1", "ToolSearch", {})), user(result("s1", found(["mcp__a__b"]), true))], tools: [spec("ToolSearch"), spec("mcp__a__b")] }) as any,
    );
    expect(body.tools).toHaveLength(2);
    expect(JSON.stringify(body.input)).not.toContain("additional_tools");
  });
});

describe("the cloud code codec", () => {
  const wrapped = (parts: unknown[], finish?: string) => {
    const candidate: Record<string, unknown> = { content: { role: "model", parts } };
    if (finish) candidate.finishReason = finish;
    return { data: JSON.stringify({ response: { candidates: [candidate], modelVersion: "gemini-3.8-flash", responseId: "r1" } }) };
  };

  test("thoughts then text stream as they arrive", () => {
    const last = { data: JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "42." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 7, thoughtsTokenCount: 3 } } }) };
    const folded = both(CLOUD_CODE, [wrapped([{ thought: true, text: "hm" }]), wrapped([{ text: "It is " }]), last]);
    expect(folded.deltas).toEqual([{ thinking: "hm" }, { text: "It is " }, { text: "42." }]);
    expect(folded.stop).toBe("end_turn");
    expect(folded.blocks).toEqual([thought("hm", null, "cloud_code"), text("It is 42.")]);
    expect(folded.usage).toEqual({ input: 100, output: 10, cache_read: 20, cache_write: 0, searches: 0 });
    expect(folded.served).toBe("gemini-3.8-flash");
  });

  test("a signed call keeps its signature just before it", () => {
    const folded = both(CLOUD_CODE, [
      wrapped([{ functionCall: { name: "Read", args: { file_path: "a" } }, thoughtSignature: "sig-1" }, { functionCall: { id: "own", name: "Read", args: { file_path: "b" } } }], "STOP"),
    ]);
    expect(folded.stop).toBe("tool_use");
    expect(folded.blocks).toEqual([thought("", "sig-1", "cloud_code"), call("call_r1_1", "Read", { file_path: "a" }), call("own", "Read", { file_path: "b" })]);
    expect(folded.deltas[0]).toEqual({ tool_input: ["Read", '{"file_path":"a"}'] });
  });

  test("signed thinking that arrives in pieces stays one block", () => {
    const folded = both(CLOUD_CODE, [wrapped([{ thought: true, text: "plan" }]), wrapped([{ thought: true, text: "", thoughtSignature: "other-sig" }, { text: "Done." }], "STOP")]);
    expect(folded.blocks).toEqual([thought("plan", "other-sig", "cloud_code"), text("Done.")]);
  });

  test("a stream cut before its finish is a network failure", () => {
    expect(run(CLOUD_CODE, [wrapped([{ text: "half" }])]).error?.kind).toBe("network");
  });

  test("stops and errors are classified", () => {
    expect(run(CLOUD_CODE, [wrapped([{ text: "a" }], "MAX_TOKENS")]).stop).toBe("max_tokens");
    expect(run(CLOUD_CODE, [wrapped([], "SAFETY")]).stop).toBe("refusal");
    expect(run(CLOUD_CODE, [wrapped([], "MALFORMED_FUNCTION_CALL")]).error?.kind).toBe("provider");
    const busy = { data: JSON.stringify({ error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } }) };
    expect(run(CLOUD_CODE, [busy]).error).toEqual({ kind: "overloaded", message: "quota" });
    expect(CLOUD_CODE.classify(400, JSON.stringify({ message: "The input token count (2000000) exceeds the maximum number of tokens allowed" })).kind).toBe("too_long");
    expect(CLOUD_CODE.classify(403, '{"error":{"message":"no"}}').kind).toBe("unauthorized");
    expect(CLOUD_CODE.classify(404, '{"error":{"message":"gone"}}')).toEqual({ kind: "provider", message: "HTTP 404: gone" });
    expect(CLOUD_CODE.classify(429, '{"error":{"code":429,"message":"Resource has been exhausted","status":"RESOURCE_EXHAUSTED"}}').kind).toBe("overloaded");
    expect(CLOUD_CODE.classify(400, '[{"error":{"code":400,"message":"Unknown model.","status":"INVALID_ARGUMENT"}}]')).toEqual({ kind: "provider", message: "HTTP 400: Unknown model." });
    expect(CLOUD_CODE.classify(401, '{"error":{"code":401,"message":"bad","status":"UNAUTHENTICATED"}}').kind).toBe("unauthorized");
  });

  const asked = (messages: unknown[], tools: unknown[] = [{ name: "Read", description: "Reads", schema: { $schema: "x", type: "object", properties: { file_path: { type: "string" } } } }]) =>
    turnOf({ model: "gemini-3.8-flash-high", system: "Be terse.", messages, tools, effort: "medium", max_tokens: 8192 }) as any;

  test("a first turn carries the system prompt, the tools and the envelope", () => {
    const body = cloudBody(asked([user(text("What is in a.txt?"))]));
    expect([body.model, body.project]).toEqual(["gemini-3.8-flash-high", ""]);
    expect(body.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const inner = body.request as any;
    expect(inner.systemInstruction).toEqual({ role: "user", parts: [{ text: "Be terse." }] });
    expect(inner.contents).toEqual([{ role: "user", parts: [{ text: "What is in a.txt?" }] }]);
    const declared = inner.tools[0].functionDeclarations[0];
    expect([declared.name, declared.parametersJsonSchema.properties.file_path.type, declared.parametersJsonSchema.$schema]).toEqual(["Read", "string", undefined]);
    expect(inner.toolConfig).toBeUndefined();
    expect(inner.generationConfig).toEqual({ maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true, thinkingLevel: "medium" } });
    expect(inner.sessionId).toBe("00000000-0000-4000-8000-000000000001");
  });

  test("calls and results are paired by id and name", () => {
    const body = cloudBody(
      asked([
        user(text("Read a")),
        assistant(thought("plan", null, "cloud_code"), text("Reading."), call("t1", "Read", { file_path: "a" }), call("t2", "Read", { file_path: "b" })),
        user(result("t1", "pineapple"), result("t2", "missing", true)),
      ]),
    );
    const contents = (body.request as any).contents;
    expect(contents[1]).toEqual({
      role: "model",
      parts: [
        { thought: true, text: "plan", thoughtSignature: SKIP_SIGNATURE },
        { text: "Reading." },
        { functionCall: { id: "t1", name: "Read", args: { file_path: "a" } }, thoughtSignature: SKIP_SIGNATURE },
        { functionCall: { id: "t2", name: "Read", args: { file_path: "b" } } },
      ],
    });
    expect(contents[2].parts).toEqual([
      { functionResponse: { id: "t1", name: "Read", response: { output: "pineapple" } } },
      { functionResponse: { id: "t2", name: "Read", response: { error: "missing" } } },
    ]);
  });

  test("a kept signature goes back on the part it came with and foreign reasoning stays out", () => {
    const kept = cloudBody(asked([user(text("Read a")), assistant(thought("", "sig-1", "cloud_code"), call("t1", "Read", {})), user(text("go on"))]));
    expect((kept.request as any).contents[1].parts).toEqual([{ functionCall: { id: "t1", name: "Read", args: {} }, thoughtSignature: "sig-1" }]);
    const foreign = cloudBody(asked([user(text("hi")), assistant(thought("elsewhere", "s", null), text("hello"))]));
    expect((foreign.request as any).contents.slice(1)).toEqual([
      { role: "model", parts: [{ text: "hello" }] },
      { role: "user", parts: [{ text: "Continue." }] },
    ]);
  });

  test("the effort is the thinking level the protocol names", () => {
    expect(["low", "medium", "high", "xhigh", "max"].map(level)).toEqual(["low", "medium", "high", "high", "high"]);
  });

  test("a tool without parameters gets a placeholder and images go inline", () => {
    const body = cloudBody(asked([user({ type: "image", media_type: "image/png", data: "aGk=" }, text("Color?"))], [{ name: "Read", description: "Reads", schema: { type: "object" } }]));
    expect((body.request as any).tools[0].functionDeclarations[0].parametersJsonSchema.properties._placeholder.type).toBe("boolean");
    expect((body.request as any).contents[0].parts).toEqual([{ inlineData: { mimeType: "image/png", data: "aGk=" } }, { text: "Color?" }]);
  });
});

describe("the event stream codec", () => {
  const event = (kind: string, payload: string) => binaryFrame([[":message-type", "event"], [":event-type", kind]], payload);
  const decode = (bytes: Uint8Array, window: number | null = null) => both(EVENT_STREAM, binaryFrames(bytes), { window });

  test("a recorded stream is read frame by frame", () => {
    const frames = binaryFrames(fixture("text.bin"));
    const kinds = frames.map((frame) => frame.headers[":event-type"]);
    expect(frames).toHaveLength(9);
    expect(kinds[0]).toBe("initial-response");
    expect(kinds.filter((kind) => kind === "assistantResponseEvent")).toHaveLength(5);
    expect(kinds[kinds.length - 1]).toBe("meteringEvent");
    expect(frames.every((frame) => frame.headers[":message-type"] === "event")).toBe(true);
  });

  test("headers of other types are skipped and a cut or oversized message is an error", () => {
    const bytes = binaryFrame([[":event-type", "x"]], "{}");
    const extra = [4, ...new TextEncoder().encode("flag"), 0];
    const view = new DataView(bytes.buffer);
    const grown = joined(bytes.slice(0, 12), new Uint8Array(extra), bytes.slice(12));
    const grownView = new DataView(grown.buffer);
    grownView.setUint32(0, grown.length);
    grownView.setUint32(4, view.getUint32(4) + extra.length);
    expect(binaryFrames(grown)).toEqual([{ headers: { ":event-type": "x" }, payload: "{}" }]);
    expect(() => binaryFrames(bytes.slice(0, bytes.length - 3))).toThrow();
    const huge = bytes.slice();
    new DataView(huge.buffer).setUint32(0, 0xffffffff);
    expect(() => binaryFrames(huge)).toThrow();
    expect(binaryFrames(new Uint8Array())).toEqual([]);
  });

  test("a recorded tool call becomes one tool use", () => {
    const folded = decode(fixture("tool_use.bin"), 200_000);
    expect(folded.deltas).toEqual([]);
    expect(folded.stop).toBe("tool_use");
    expect(folded.blocks).toEqual([call("tooluse_NIBnJChcQFKdtWOli9PNnD", "Read", { file_path: "/tmp/a.txt" })]);
    expect(folded.usage.input > 4000 && folded.usage.input < 5000).toBe(true);
    expect(decode(fixture("tool_use.bin")).served).toBeNull();
  });

  test("recorded text streams as it arrives", () => {
    const folded = decode(fixture("text.bin"));
    expect(folded.blocks).toEqual([text("It contains: `pineapple 42`")]);
    expect(folded.deltas).toHaveLength(5);
    expect([folded.stop, folded.usage.input, folded.served]).toEqual(["end_turn", 0, "claude-haiku-4.5"]);
  });

  test("reasoning comes before the text it led to", () => {
    const folded = decode(joined(event("reasoningContentEvent", '{"text":"hm"}'), event("assistantResponseEvent", '{"content":"ok"}')));
    expect(folded.deltas).toEqual([{ thinking: "hm" }, { text: "ok" }]);
    expect(folded.blocks).toEqual([thought("hm", null, null), text("ok")]);
  });

  test("streamed reasoning is thinking with its signature and never text", () => {
    const folded = decode(
      joined(
        event("reasoningContentEvent", '{"text":"Need the "}'),
        event("reasoningContentEvent", '{"text":"file."}'),
        event("reasoningContentEvent", '{"signature":"sig-1"}'),
        event("toolUseEvent", '{"toolUseId":"t1","name":"Read","input":"{}","stop":true}'),
        event("metadataEvent", '{"stopReason":"TOOL_USE"}'),
      ),
    );
    expect(folded.deltas).toEqual([{ thinking: "Need the " }, { thinking: "file." }]);
    expect(folded.blocks).toEqual([thought("Need the file.", "sig-1", null), call("t1", "Read", {})]);
    expect(folded.stop).toBe("tool_use");
  });

  test("an exception in the stream is classified and an empty stream is cut", () => {
    const thrown = binaryFrame([[":message-type", "exception"], [":exception-type", "ThrottlingException"]], '{"message":"slow down"}');
    expect(decode(thrown).error).toEqual({ kind: "overloaded", message: "slow down" });
    expect(decode(event("initial-response", "{}")).error?.kind).toBe("network");
  });

  test("refusals are classified", () => {
    expect(EVENT_STREAM.classify(429, '{"__type":"com.amazon.kiro#ThrottlingException","message":"slow"}')).toEqual({ kind: "overloaded", message: "slow" });
    expect(EVENT_STREAM.classify(400, '{"__type":"com.amazon.kiro.runtimeservice#ValidationException","message":"Invalid model ID.","reason":"INVALID_MODEL_ID"}')).toEqual({
      kind: "provider",
      message: "HTTP 400: Invalid model ID.",
    });
    expect(EVENT_STREAM.classify(403, '{"__type":"com.amazon.aws.codewhisperer#AccessDeniedException","message":"The bearer token included in the request is invalid."}').kind).toBe("unauthorized");
    expect(EVENT_STREAM.classify(400, JSON.stringify({ __type: "x#ValidationException", message: "Input is too long.", reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD" })).kind).toBe("too_long");
  });

  const asked = (messages: unknown[]) => turnOf({ model: "claude-haiku-4.5", system: "Be terse.", messages, tools: [READ], effort: "medium" }) as any;

  test("a first turn opens with the system prompt and offers the tools", () => {
    const state = (streamBody(asked([user(text("What is in a.txt?"))])) as any).conversationState;
    const current = state.currentMessage.userInputMessage;
    expect([current.content, current.modelId, state.chatTriggerType, state.history]).toEqual(["Be terse.\n\nWhat is in a.txt?", "claude-haiku-4.5", "MANUAL", undefined]);
    expect(current.userInputMessageContext.tools[0].toolSpecification.inputSchema.json.type).toBe("object");
  });

  test("tool calls go to the history and their results to the current message", () => {
    const state = (streamBody(asked([user(text("Read a")), assistant(thought("plan", null, null), text("Reading."), call("t1", "Read", { file_path: "a" })), user(result("t1", "pineapple", true))])) as any)
      .conversationState;
    expect(state.history[0].userInputMessage.content).toBe("Be terse.\n\nRead a");
    expect(state.history[1].assistantResponseMessage).toEqual({ content: "Reading.", toolUses: [{ toolUseId: "t1", name: "Read", input: { file_path: "a" } }] });
    const current = state.currentMessage.userInputMessage;
    expect(current.content).toBe("");
    expect(current.userInputMessageContext.toolResults).toEqual([{ toolUseId: "t1", content: [{ text: "pineapple" }], status: "error" }]);
    expect(Array.isArray(current.userInputMessageContext.tools)).toBe(true);
  });

  test("the conversation id, the effort and images travel with the turn", () => {
    const body = streamBody({ ...asked([user({ type: "image", media_type: "image/png", data: "aGk=" }, text("Color?"))]), effort: "xhigh" }) as any;
    expect(body.conversationState.conversationId).toBe("00000000-0000-4000-8000-000000000001");
    expect(body.output_config).toEqual({ effort: "xhigh" });
    expect(body.conversationState.currentMessage.userInputMessage.images).toEqual([{ format: "png", source: { bytes: "aGk=" } }]);
  });
});

describe("shaping shared by the providers", () => {
  test("the function tool is replaced by the provider's own and keeps its cache mark", () => {
    const body: any = { tools: [{ name: "Read", input_schema: {} }, { name: "WebSearch", input_schema: {}, cache_control: { type: "ephemeral" } }] };
    nativeSearch({ type: "native_search", name: "web_search" }, body);
    expect(body.tools[1]).toEqual({ type: "native_search", name: "web_search", cache_control: { type: "ephemeral" } });
    const functions = { tools: [{ type: "function", name: "WebSearch", parameters: {} }] };
    expect(nativeSearch({ type: "web_search" }, functions).tools).toEqual([{ type: "web_search" }]);
    expect(nativeSearch(null, { tools: [{ name: "WebSearch" }] }).tools[0].name).toBe("WebSearch");
  });

  test("gpt 5.4 and later take tools in the conversation", () => {
    for (const model of ["gpt-5.4", "gpt-5.4-mini", "gpt-5.6-sol", "gpt-6-astra", "openai-subscription:gpt-6.1"]) expect(toolsInConversation(model)).toBe(true);
    for (const model of ["gpt-5", "gpt-5.3-codex", "gpt-4.1", "o3", "claude-x", "gpt-x"]) expect(toolsInConversation(model)).toBe(false);
  });

  test("tools added in the conversation move back to the list in their order", () => {
    const body: any = {
      tools: [{ name: "Read" }],
      input: [{ type: "message" }, { type: "additional_tools", tools: [{ name: "a" }] }, { type: "function_call_output" }, { type: "additional_tools", tools: [{ name: "b" }, { name: "c" }] }],
    };
    intoTools(body);
    expect(body.tools).toEqual([{ name: "Read" }, { name: "a" }, { name: "b" }, { name: "c" }]);
    expect(body.input).toEqual([{ type: "message" }, { type: "function_call_output" }]);
    expect(intoTools({ messages: [{ role: "user" }] })).toEqual({ messages: [{ role: "user" }] });
  });

  test("the output limit is the smaller of the declared and the asked", () => {
    const declared = (most: number | null) => ({ id: "m", label: "m", capabilities: { max_output_tokens: most } });
    expect(outputLimit(declared(32_000), { max_tokens: 64_000 })).toBe(32_000);
    expect(outputLimit(declared(32_000), {})).toBe(32_000);
    expect(outputLimit(declared(null), { max_tokens: 64_000 })).toBe(8192);
  });
});

const claude = await shipped("claude");

describe("whole turns through the providers", () => {
  const signedIn = configOf({ auth: { access_token: "a", refresh_token: "r", account_id: "x", expires_at: "2099-01-01T00:00:00Z" } });

  test("a claude turn encodes, streams and folds like the host does", () => {
    const { sent, folded } = simulate(claude, { model: "claude-opus-5-5" }, { body: fixtureText("messages_tool_use.sse"), batch: 3 }, null, signedIn);
    expect([sent.url, sent.framing]).toEqual(["https://api.anthropic.com/v1/messages", "sse"]);
    expect(folded.done).toBe(true);
    expect(folded.blocks.map((block) => block.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(folded.blocks[0].payload).toBe("EqQB");
  });

  test("a refused claude turn is classified with the wait it asks for", () => {
    const busy = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
    const { folded } = simulate(claude, {}, { status: 429, headers: [["retry-after-ms", "150"]], body: busy }, null, signedIn);
    expect(folded.error).toEqual({ kind: "overloaded", message: "slow down", retry_after_ms: 150 });
  });

  test("a kiro turn reads the binary frames and estimates its input from the window", async () => {
    const kiro = await shipped("kiro");
    const model = { id: "kiro-subscription:claude-haiku-4.5", label: "Haiku", window: 200_000 };
    const config = configOf({ auth: { access_token: "a", refresh_token: "r", account_id: "arn:aws:codewhisperer:us-east-1:1:profile/P" } });
    const { sent, folded } = simulate(kiro, { model: "claude-haiku-4.5" }, { body: fixture("tool_use.bin"), batch: 2 }, model, config);
    expect(sent.state.window).toBe(200_000);
    expect(folded.blocks[0].name).toBe("Read");
    expect(folded.usage.input > 4000).toBe(true);
  });

  test("a copilot turn reads the stream of the codec its model speaks", async () => {
    const copilot = await shipped("copilot");
    const model = { id: "copilot-subscription:gpt-5", label: "GPT-5", capabilities: { endpoints: ["/responses"], reasoning_levels: [] } };
    const { sent, folded } = simulate(copilot, { model: "gpt-5" }, { body: fixtureText("responses_tool_use.sse") }, model, configOf({ auth: { access_token: "gho_1" } }));
    expect(sent.state.codec).toBe("responses");
    expect(folded.blocks.map((block) => block.type)).toEqual(["thinking", "text", "tool_use"]);
  });

  test("an antigravity turn folds its served model", async () => {
    const antigravity = await shipped("antigravity");
    const answer = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP"}],"modelVersion":"gemini-x"}}\n\n';
    const { folded } = simulate(antigravity, { model: "gemini-3.8-flash-high" }, { body: answer }, null, configOf({ auth: { access_token: "a", refresh_token: "r", account_id: "p" } }));
    expect([folded.blocks, folded.served, folded.stop]).toEqual([[text("hello")], "gemini-x", "end_turn"]);
  });
});
