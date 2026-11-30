#!/usr/bin/env bun
import { appendFileSync, rmSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const given = (name: string) => argv[argv.indexOf(name) + 1] ?? "";
const port = Number(given("--port"));
const model = given("--model");
appendFileSync("fake-llama-server.log", `${JSON.stringify(argv)}\n`);

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

function answer(body: any): string {
  const last = body?.messages?.[body.messages.length - 1]?.content ?? "";
  const pieces = String(last).includes("tool")
    ? ["<think>look", " first</think>Reading.", "<tool_", "call>\n<function=Read>\n<parameter=path>\na.txt\n</parameter>\n<parameter=limit>\n5\n</param", "eter>\n</function>\n</tool_call>"]
    : ["<think>hm</think>", `served ${model.split("/").pop()}`];
  const usage = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\n`;
  return pieces.map((content) => chunk({ content })).join("") + chunk({}, "stop") + usage + "data: [DONE]\n\n";
}

function slowly(text: string): ReadableStream {
  const half = Math.floor(text.length / 2);
  const begun = "answering";
  return new ReadableStream({
    async start(controller) {
      writeFileSync(begun, model);
      controller.enqueue(new TextEncoder().encode(text.slice(0, half)));
      await Bun.sleep(1500);
      controller.enqueue(new TextEncoder().encode(text.slice(half)));
      controller.close();
      rmSync(begun, { force: true });
    },
  });
}

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/health") return Response.json({ status: "ok" });
    if (path === "/v1/chat/completions" && request.method === "POST") {
      const body = await request.json();
      appendFileSync("fake-llama-server.log", `${JSON.stringify(body)}\n`);
      if (String(body?.messages?.[body.messages.length - 1]?.content ?? "").includes("slow")) return new Response(slowly(answer(body)), { headers: { "content-type": "text/event-stream" } });
      return new Response(answer(body), { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  },
});
