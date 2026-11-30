import { describe, expect, test } from "bun:test";

import { MESSAGES } from "../providers/wires/messages.ts";
import { RESPONSES } from "../providers/wires/responses.ts";
import { priced, shipped } from "./provider.ts";

const claude = await shipped("claude");
const chatgpt = await shipped("chatgpt");
const copilot = await shipped("copilot");
const grok = await shipped("grok");

function usageOf(codec: typeof MESSAGES, frame: unknown) {
  const out: any[] = [];
  codec.step({}, { event: "", data: JSON.stringify(frame) }, out);
  return out.find((event) => event.type === "usage" && event.input !== undefined);
}

describe("cache writes", () => {
  test("the messages API reports what each lifetime wrote", () => {
    const usage = { input_tokens: 2048, cache_read_input_tokens: 1800, cache_creation_input_tokens: 248, output_tokens: 503, cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 } };
    expect(usageOf(MESSAGES, { type: "message_start", message: { usage } })).toEqual({ type: "usage", input: 2048, output: 503, cache_read: 1800, cache_write: 248, cache_writes: { short: 148, long: 100 } });
    const { cache_creation, ...whole } = usage;
    expect(usageOf(MESSAGES, { type: "message_start", message: { usage: whole } }).cache_writes).toBeUndefined();
  });

  test("the responses API reports writes inside the input and what each lifetime wrote", () => {
    const of = (details: unknown) =>
      usageOf(RESPONSES, { type: "response.completed", response: { status: "completed", output: [{ id: "m", type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 12000, output_tokens: 5, input_tokens_details: details } } });
    const split = { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 };
    expect(of({ cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: split })).toEqual({ type: "usage", input: 1000, output: 5, cache_read: 4000, cache_write: 7000, cache_writes: { short: 3000, "12h": 4000 }, searches: 0 });
    expect(of({ cached_tokens: 12000, cache_write_tokens: 0 })).toMatchObject({ input: 0, cache_write: 0 });
    expect(of({ cached_tokens: 800 })).toEqual({ type: "usage", input: 11200, output: 5, cache_read: 800, cache_write: 0, searches: 0 });
  });

  const write = (provider: typeof claude, model: string, cache: "short" | "long", prompt = 0) => priced(provider, model, prompt, cache, "2026-11-30")?.cache_write;

  test("claude charges each lifetime by the published rate, by prompt size too", () => {
    for (const [model, short, long] of [["claude-fable-5-2", 10, 16], ["claude-fable-5-1", 12.5, 20], ["claude-opus-5-5", 5, 8], ["claude-opus-5", 6.25, 10], ["claude-opus-4-1", 18.75, 30], ["claude-sonnet-5-5", 2.5, 4], ["claude-sonnet-4-5", 3.75, 6], ["claude-haiku-4-5", 1.25, 2], ["claude-haiku-5-5", 0.125, 0.2]] as const) {
      expect([model, write(claude, model, "short"), write(claude, model, "long")]).toEqual([model, short * 1_000_000, long * 1_000_000]);
    }
    expect([write(claude, "claude-haiku-5-5", "short", 100_001), write(claude, "claude-haiku-5-5", "long", 100_001)]).toEqual([625_000, 1_000_000]);
  });

  test("openai charges writes from gpt-5.6 on, and the 12 hour rate never stands for a write nobody asked for", () => {
    for (const [model, usd] of [["gpt-6.2-astra", 10], ["gpt-6.2-sol", 2.5], ["gpt-6-astra", 12.5], ["gpt-6.1-terra", 1.25], ["gpt-6-luna", 0.125], ["gpt-5.6-sol", 5], ["gpt-5.6-luna", 0.25]] as const) {
      expect([model, write(chatgpt, model, "short"), write(chatgpt, model, "long")]).toEqual([model, usd * 1_000_000, usd * 1_000_000]);
    }
    for (const [model, usd] of [["gpt-6.2-astra", 20], ["gpt-6-astra", 25], ["gpt-6.2-sol", 5]] as const) {
      expect([model, (chatgpt.prices[model].cacheWrite as any)["12h"]]).toEqual([model, usd]);
    }
    expect(write(chatgpt, "gpt-6.2-astra", "short", 272_001)).toBe(20_000_000);
    for (const model of ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex"]) expect(write(chatgpt, model, "short")).toBe(0);
  });

  test("copilot never asks for the hour and keeps the single rate its page gives", () => {
    expect([write(copilot, "claude-opus-5.5", "short"), write(copilot, "claude-opus-5.5", "long")]).toEqual([5_000_000, 5_000_000]);
    expect(write(copilot, "claude-haiku-5.5", "long", 100_001)).toBe(625_000);
  });

  test("each table says the day it was read", () => {
    for (const provider of [claude, chatgpt, grok]) expect(provider.priceDate).toBe("2026-11-30");
  });
});
