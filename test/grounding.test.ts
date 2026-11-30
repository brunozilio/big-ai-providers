import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

import { CLOUD_CODE } from "../providers/wires/cloud_code.ts";
import { type Codec, frameWith } from "../providers/wires/common.ts";
import { configOf, priceIn, priceOf, shipped } from "./provider.ts";
import { assistant, call, encoded, result, streamed, text, user } from "./turn.ts";

function run(codec: Codec, frames: unknown[]) {
  const of = (batch: number) => streamed((input) => frameWith(codec, input as any), frames, null, batch);
  const whole = of(Number.POSITIVE_INFINITY);
  expect(of(1)).toEqual(whole);
  return whole;
}

const antigravity = await shipped("antigravity");
const copilot = await shipped("copilot");
const chatgpt = await shipped("chatgpt");
const key = () => antigravity.pasted("api_key", { key: "AIza-1" });
const subscription = () => configOf({ auth: { access_token: "a", refresh_token: "r", account_id: "proj-1" } });

const SEARCH = { name: "WebSearch", description: "Searches", schema: { type: "object" } };
const WEATHER = { name: "getWeather", description: "Weather", schema: { type: "object", properties: { city: { type: "string" } } } };

const sent = (model: string, tools: unknown[], config: any = key(), messages: unknown[] = [user(text("hi"))]) => encoded(antigravity, { model, tools, messages }, null, config).body;
const declared = (body: any) => body.tools.flatMap((tool: any) => (tool.functionDeclarations ?? []).map((item: any) => item.name));

describe("google search on the gemini api key", () => {
  test("takes the place of the WebSearch tool next to the other functions from Gemini 3 on", () => {
    const body = sent("gemini-4-hydrogen", [SEARCH, WEATHER]);
    expect(body.tools[0]).toEqual({ googleSearch: {} });
    expect(declared(body)).toEqual(["getWeather"]);
    expect(body.toolConfig).toEqual({ includeServerSideToolInvocations: true });
  });

  test("is off without the WebSearch tool", () => {
    const body = sent("gemini-4-hydrogen", [WEATHER]);
    expect(declared(body)).toEqual(["getWeather"]);
    expect(body.toolConfig).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("googleSearch");
    expect(sent("gemini-4-hydrogen", []).tools).toBeUndefined();
  });

  test("a Gemini 2.5 model, which cannot combine it with functions, keeps WebSearch as a function next to others", () => {
    expect(declared(sent("gemini-2.5-pro", [SEARCH, WEATHER]))).toEqual(["WebSearch", "getWeather"]);
    const alone = sent("gemini-2.5-pro", [SEARCH]);
    expect(alone.tools).toEqual([{ googleSearch: {} }]);
    expect(alone.toolConfig).toBeUndefined();
  });

  test("the app's own search answers when the section says so", async () => {
    const app = await shipped("antigravity", { given: { web_search: "app" } });
    const body = encoded(app, { model: "gemini-4-hydrogen", tools: [SEARCH, WEATHER] }, null, key()).body;
    expect(declared(body)).toEqual(["WebSearch", "getWeather"]);
    expect(JSON.stringify(body)).not.toContain("googleSearch");
  });

  test("a search the server reports only in the metadata is shown with an id of its own answer", () => {
    const folded = run(CLOUD_CODE, [chunk(grounded(["who won euro 2024"]), "gemini-2.5-flash")]);
    expect(folded.deltas[1]).toEqual({ searching: ["search_r1_1", "who won euro 2024"] });
    expect(folded.deltas[2].searched[0]).toBe("search_r1_1");
  });

  test("the subscription keeps WebSearch as a function", () => {
    const body = sent("gemini-4-argon-high", [SEARCH, WEATHER], subscription());
    expect(declared(body.request)).toEqual(["WebSearch", "getWeather"]);
    expect(JSON.stringify(body)).not.toContain("googleSearch");
  });
});

const CALLED = { thoughtSignature: "s1", toolCall: { toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["northernmost city in the United States"] }, id: "a7b3k9p2" } };
const ANSWERED = { thoughtSignature: "s2", toolResponse: { toolType: "GOOGLE_SEARCH_WEB", response: { search_suggestions: "..." }, id: "a7b3k9p2" } };
const WEATHER_CALL = { functionCall: { name: "getWeather", args: { city: "Utqiagvik" }, id: "m4q8z1v6" }, thoughtSignature: "s3" };

const chunk = (candidate: unknown, modelVersion = "gemini-4-hydrogen", usageMetadata?: unknown) => ({ data: JSON.stringify({ candidates: [candidate], modelVersion, responseId: "r1", usageMetadata }) });
const parts = (...given: unknown[]) => ({ content: { role: "model", parts: given } });
const EURO = "Spain won Euro 2024.";
const CHUNKS = [
  { web: { uri: "https://vertexaisearch.cloud.google.com/1", title: "aljazeera.com" } },
  { web: { uri: "https://vertexaisearch.cloud.google.com/2", title: "uefa.com" } },
];
const grounded = (queries: string[], groundingChunks: unknown[] = CHUNKS) => ({ ...parts({ text: EURO }), finishReason: "STOP", groundingMetadata: { webSearchQueries: queries, groundingChunks } });

describe("google search in the answer", () => {
  test("the server's own call and answer are kept whole, shown as a search and sent back as they came", () => {
    const folded = run(CLOUD_CODE, [chunk(parts(CALLED, ANSWERED, WEATHER_CALL)), chunk({ ...parts(), finishReason: "STOP" })]);
    expect(folded.stop).toBe("tool_use");
    expect(folded.usage.searches).toBe(1);
    expect(folded.blocks[0]).toEqual({ type: "native", origin: "cloud_code", item: CALLED });
    expect(folded.blocks[1]).toEqual({ type: "native", origin: "cloud_code", item: ANSWERED });
    expect(folded.deltas[0]).toEqual({ searching: ["a7b3k9p2", "northernmost city in the United States"] });
    const history = [user(text("weather?")), assistant(...folded.blocks), user(result("m4q8z1v6", "Very cold."))];
    const body = sent("gemini-4-hydrogen", [SEARCH, WEATHER], key(), history);
    expect(body.contents[1].parts).toEqual([CALLED, ANSWERED, { ...WEATHER_CALL, functionCall: { id: "m4q8z1v6", name: "getWeather", args: { city: "Utqiagvik" } } }]);
    expect(sent("gemini-4-hydrogen", [], key(), history).toolConfig).toEqual({ includeServerSideToolInvocations: true });
    for (const other of [sent("gemini-2.5-pro", [WEATHER], key(), history), sent("gemini-4-argon-high", [WEATHER], subscription(), history)]) {
      expect(JSON.stringify(other)).not.toContain("toolCall");
      expect(JSON.stringify(other)).not.toContain("toolResponse");
      expect(JSON.stringify(other)).not.toContain("includeServerSideToolInvocations");
    }
  });

  test("from Gemini 3 on each unique query that is not empty counts, in the call or in the metadata", () => {
    const folded = run(CLOUD_CODE, [chunk(parts(CALLED)), chunk(grounded(["UEFA Euro 2024 winner", "who won euro 2024", "", " ", "UEFA Euro 2024 winner", "northernmost city in the United States"]))]);
    expect(folded.usage.searches).toBe(3);
    expect(folded.deltas.at(-1)).toEqual({ searched: ["a7b3k9p2", "aljazeera.com\nhttps://vertexaisearch.cloud.google.com/1\n\nuefa.com\nhttps://vertexaisearch.cloud.google.com/2"] });
  });

  test("an answer without a search counts none", () => {
    const folded = run(CLOUD_CODE, [chunk({ ...parts({ text: "42" }), finishReason: "STOP", groundingMetadata: {} })]);
    expect(folded.usage.searches).toBe(0);
    expect(folded.deltas).toEqual([{ text: "42" }]);
  });

  test("a Gemini 2.5 answer counts only when it brought a source, on whatever chunk it came", () => {
    const of = (model: string, ...candidates: unknown[]) => run(CLOUD_CODE, candidates.map((candidate) => chunk(candidate, model))).usage.searches;
    expect(of("gemini-2.5-flash-lite", grounded(["a"], []))).toBe(0);
    expect(of("gemini-2.5-flash-lite", grounded(["a", "b"]))).toBe(2);
    expect(of("gemini-2.5-flash-lite", { ...parts({ text: "Spain" }), groundingMetadata: { webSearchQueries: ["a"] } }, { ...parts(), finishReason: "STOP", groundingMetadata: { groundingChunks: CHUNKS } })).toBe(1);
    expect(of("gemini-3.8-flash", grounded(["a"], []))).toBe(1);
  });
});

describe("tokens by modality", () => {
  const metadata = {
    promptTokenCount: 1000,
    cachedContentTokenCount: 300,
    candidatesTokenCount: 50,
    thoughtsTokenCount: 5,
    promptTokensDetails: [{ modality: "TEXT", tokenCount: 600 }, { modality: "AUDIO", tokenCount: 400 }],
    cacheTokensDetails: [{ modality: "TEXT", tokenCount: 200 }, { modality: "AUDIO", tokenCount: 100 }],
    candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 50 }],
  };
  const usageOf = (given: unknown) => {
    const out: any[] = [];
    CLOUD_CODE.step({}, chunk({ ...parts({ text: "ok" }), finishReason: "STOP" }, "gemini-3.1-flash-lite", given), out);
    return out.find((event) => event.type === "usage" && event.input !== undefined);
  };

  test("the split the API reports goes out without the text and without counting the cached tokens twice", () => {
    expect(usageOf(metadata)).toEqual({ type: "usage", input: 700, output: 55, cache_read: 300, cache_write: 0, modalities: { audio: { input: 300, output: 0, cache_read: 100 } } });
  });

  test("an answer of text alone has no split", () => {
    expect(usageOf({ promptTokenCount: 10, candidatesTokenCount: 2, promptTokensDetails: [{ modality: "TEXT", tokenCount: 10 }] }).modalities).toBeUndefined();
    expect(usageOf({ promptTokenCount: 10, candidatesTokenCount: 2 }).modalities).toBeUndefined();
  });
});

const way = () => antigravity.ways("en").find((item: { key: string }) => item.key === "api_key");
const api = (model: string, day: string) => priceIn(way().usage.prices, model, day);
const vertex = (model: string, day: string) => priceOf(antigravity, model, day);

describe("prices of the modalities and of the searches", () => {
  test("audio has its own price where the page gives one and the text price everywhere else", () => {
    const audio = (model: string, day = "2026-11-30") => api(model, day).modalities?.audio;
    expect(audio("gemini-3.1-flash-lite")).toEqual({ input: 0.5, cacheRead: 0.05 });
    expect(audio("gemini-3-flash-preview")).toEqual({ input: 1, cacheRead: 0.1 });
    expect(audio("gemini-2.5-flash")).toEqual({ input: 1, cacheRead: 0.1 });
    expect(audio("gemini-2.5-flash", "2026-12-01")).toBeUndefined();
    expect(audio("gemini-2.5-flash-lite")).toEqual({ input: 0.3, cacheRead: 0.03 });
    for (const model of ["gemini-4-argon", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-2.5-pro"]) expect(audio(model)).toBeUndefined();
  });

  test("a search is charged per query from Gemini 3 on and per prompt on 2.5 until it is routed", () => {
    const search = (model: string, day: string) => [api(model, day).search, api(model, day).searchPer];
    expect(search("gemini-4-argon", "2026-12-01")).toEqual([0.014, "query"]);
    expect(search("gemini-2.5-pro", "2026-11-30")).toEqual([0.035, "prompt"]);
    expect(search("gemini-2.5-pro", "2026-12-01")).toEqual([0.014, "query"]);
    expect(search("gemini-2.5-flash-lite", "2027-01-01")).toEqual([0.035, "prompt"]);
  });

  test("the way says its searches are at the list price in each language", () => {
    const help = (language: string) => antigravity.ways(language).find((item: { key: string }) => item.key === "api_key").fields[0].help;
    expect(help("en")).toContain("list price");
    expect(help("es")).toContain("precio de lista");
    expect(help("pt")).toContain("preço de tabela");
  });
});

describe("the subscription's prices", () => {
  test("every model it offers but the one without an official cache price is priced, with or without its effort suffix", () => {
    expect(antigravity.priceDate).toBe("2026-11-30");
    for (const model of ["gemini-4-argon-high", "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"]) {
      expect(vertex(model, "2026-11-30")).toEqual(vertex(model.replace(/-(high|medium|low)$/, ""), "2026-11-30"));
      expect(vertex(model, "2026-11-30")).toBeDefined();
    }
    expect(vertex("claude-opus-5-5-high", "2026-11-30")).toMatchObject({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: { short: 5, long: 8 } });
    expect(vertex("claude-sonnet-5-5-high", "2026-11-30")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: { short: 2.5, long: 4 } });
    expect(vertex("gpt-oss-120b-medium", "2026-11-30")).toBeUndefined();
  });

  test("the announced changes take over on their day", () => {
    for (const model of ["gemini-4-carbon", "gemini-4-argon-high"]) {
      expect(vertex(model, "2026-11-30")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 });
      expect(vertex(model, "2026-12-01")).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
    }
    for (const model of ["gemini-3.8-flash-low", "gemini-3.7-flash", "gemini-3.6-flash"]) {
      expect(vertex(model, "2026-12-31")).toMatchObject({ input: 0.75, output: 3.75, cacheRead: 0.075 });
      expect(vertex(model, "2027-01-01")).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.15 });
    }
    for (const [model, write] of [["gemini-4-neon", 3.75], ["gemini-4-hydrogen", 1.875]] as const) {
      expect(vertex(model, "2027-01-11").cacheWrite).toBe(0);
      expect(vertex(model, "2027-01-12").cacheWrite).toBe(write);
    }
  });

  test("the promotional price of gpt-5.6-sol ends where its vendor says so and stays where none is announced", () => {
    const sol = (provider: typeof chatgpt, day: string) => priceOf(provider, "gpt-5.6-sol", day);
    expect(sol(chatgpt, "2026-11-30")).toMatchObject({ input: 4, output: 20, cacheRead: 0.4 });
    expect(sol(chatgpt, "2026-12-01")).toMatchObject({ input: 5, output: 30, cacheRead: 0.5 });
    expect(sol(chatgpt, "2026-12-01").tiers[0]).toMatchObject({ above: 272_000, input: 10, output: 45, cacheRead: 1 });
    expect(sol(copilot, "2026-12-01")).toMatchObject({ input: 4, output: 20, cacheRead: 0.4 });
  });
});

describe("explicit caches", () => {
  test("no provider creates one, so no storage is owed", () => {
    const folder = new URL("../providers/", import.meta.url);
    const sources = readdirSync(folder, { recursive: true }).map(String).filter((name) => name.endsWith(".ts"));
    expect(sources.length).toBeGreaterThan(20);
    for (const name of sources) expect([name, /cachedContents|createCachedContent|cachedContent["']?\s*:/.test(readFileSync(new URL(name, folder), "utf8"))]).toEqual([name, false]);
    for (const config of [key(), subscription()]) {
      const turn = encoded(antigravity, { model: "gemini-3.8-flash", intent: { cache: "long", priority: "now", key: "k" }, messages: [user(text("hi")), assistant(call("t1", "Read", {})), user(result("t1", "ok"))] }, null, config);
      expect(turn.url).toContain(":streamGenerateContent");
      expect(JSON.stringify(turn.body)).not.toContain("cachedContent");
    }
  });
});
