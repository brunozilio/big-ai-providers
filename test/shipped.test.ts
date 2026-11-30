import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";

import {
  FOLDERS,
  ROOT,
  type Rates,
  basisOf,
  bearer,
  configOf,
  holderOf,
  laterDiscount,
  maker,
  methodOf,
  needsRefresh,
  owner,
  PERSON,
  priced,
  serves,
  shipped,
  sharedOf,
  all,
  valid,
} from "./provider.ts";
import { encoded } from "./turn.ts";

const providers = await all();
const provider = (id: string) => {
  const found = providers.find((known) => known.id === id);
  if (found === undefined) throw new Error(`no provider is called ${id}`);
  return found;
};

const REMOTE = ["claude-subscription", "openai-subscription", "grok-subscription", "copilot-subscription", "kiro-subscription", "antigravity-subscription"];

const FRAMINGS = ["sse", "ndjson", "binary", "raw"];

describe("the shipped providers", () => {
  test("the folders with an index are these, in this order", () => {
    const listed = readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(new URL(`${entry.name}/index.ts`, ROOT)))
      .map((entry) => entry.name)
      .sort();
    expect(listed).toEqual(FOLDERS);
  });

  test("the built-in providers are these in this order", () => {
    expect(providers.map((known) => known.id)).toEqual([
      "antigravity-subscription",
      "openai-subscription",
      "claude-subscription",
      "copilot-subscription",
      "grok-subscription",
      "kiro-subscription",
      "llamacpp-local",
      "mlx-local",
    ]);
    expect(providers.every((known) => known.declared.needs === undefined)).toBe(true);
  });

  test("every built-in provider has its own id, rank and secret slot", () => {
    const ids = new Set(providers.map((known) => known.id));
    const ranks = new Set(providers.map((known) => known.rank));
    const slots = new Set(providers.map((known) => known.slot));
    expect([ids.size, ranks.size, slots.size]).toEqual([providers.length, providers.length, providers.length]);
    expect(providers.every((known) => known.slot > 0n && known.rank > 0)).toBe(true);
  });

  test("every provider encodes its own turns and reads its own stream", () => {
    for (const known of providers) {
      expect(["encode", "frame", "classify"].every((name) => known.offers(name))).toBe(true);
      expect(FRAMINGS).toContain(known.framing);
      for (const gone of ["wire", "shape", "bind", "path", "turnHeaders", "webSearch", "toolsInConversation", "refusal"]) expect(known.offers(gone)).toBe(false);
    }
  });

  test("no shipped provider gets a platform section and each declares its own", () => {
    expect(providers.length).toBeGreaterThanOrEqual(6);
    for (const known of providers) {
      expect(Object.keys(known.settings).length).toBeGreaterThan(0);
      const port = known.settings.callback_port;
      if (typeof port === "string") {
        expect(/^\d+$/.test(port) && Number(port) <= 65535).toBe(true);
        expect(String(known.settings.callback_path ?? "").startsWith("/")).toBe(true);
      }
    }
  });

  test("a key the provider does not declare is refused with its section", async () => {
    const refused = await shipped("grok", { given: { extra: "x" } }).then(
      () => "",
      (error) => String(error.message),
    );
    expect(refused.startsWith("the [llm.grok] section of config.toml")).toBe(true);
    expect(refused).toContain("`extra` is not one of the keys it reads");
    const overridden = await shipped("grok", { given: { api: "https://proxy.test/v1" } });
    expect(overridden.base(configOf())).toBe("https://proxy.test/v1");
  });

  test("the shipped remote providers do not claim a region or retention they do not know", () => {
    for (const id of REMOTE) expect(provider(id).handling("any")).toEqual({ region: null, training: null, retention_days: null });
  });

  test("each provider declares its own native web search per model", () => {
    const claude = provider("claude-subscription");
    const filtering = { type: "web_search_20260209", name: "web_search" };
    const basic = { type: "web_search_20250305", name: "web_search" };
    const search = { name: "WebSearch", description: "Searches", schema: { type: "object" } };
    const tools = (id: string, model: string) => {
      const body = encoded(provider(id), { model, tools: [search] }, null, configOf({ api_key: "k", auth: { access_token: "k", account_id: "arn:p" } })).body;
      return body.tools ?? body.request?.tools ?? body.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.tools;
    };
    const cached = { type: "ephemeral", ttl: "5m" };
    for (const model of ["claude-opus-5-5", "claude-sonnet-4-6", "claude-fable-5-1", "claude-opus-4-6"]) expect(tools("claude-subscription", model)).toEqual([{ ...filtering, cache_control: cached }]);
    for (const model of ["claude-haiku-4-5", "claude-opus-4-5", "claude-sonnet-4-5"]) expect(tools("claude-subscription", model)).toEqual([{ ...basic, cache_control: cached }]);
    for (const id of ["openai-subscription", "grok-subscription"]) expect(tools(id, "any")).toEqual([{ type: "web_search" }]);
    expect(tools("copilot-subscription", "claude-opus-5-5")[0].function.name).toBe("WebSearch");
    expect(tools("antigravity-subscription", "claude-opus-5-5")[0].functionDeclarations[0].name).toBe("WebSearch");
  });

  test("a provider that declares no holder or ways takes no pasted credential", () => {
    const bare = provider("kiro-subscription");
    expect(bare.holder).toBeNull();
    expect(bare.shared).toBe(false);
    expect(sharedOf(bare, "")).toBe(false);
    expect(bare.ways("en")).toBeNull();
    expect(() => bare.pasted("api_key", null)).toThrow();
  });

  test("the grok provider declares no low-priority discount", () => {
    expect(provider("grok-subscription").laterDiscount).toBeNull();
  });
});

describe("ownership", () => {
  test("each maker declares the models it owns and a reseller serves any owned one", () => {
    const ownerOf = (model: string) => owner(providers, model)?.id;
    expect(ownerOf("claude-opus-5-5")).toBe("claude-subscription");
    expect(ownerOf("copilot-subscription:gpt-6.1-sol")).toBe("openai-subscription");
    expect(ownerOf("o3-mini")).toBe("openai-subscription");
    expect(ownerOf("Grok-4.6")).toBe("grok-subscription");
    expect(ownerOf("gemini-3.8-flash")).toBeUndefined();
    const claude = provider("claude-subscription");
    expect(serves(providers, claude, "claude-haiku-5-5") && !serves(providers, claude, "gpt-5")).toBe(true);
    const chatgpt = provider("openai-subscription");
    expect(serves(providers, chatgpt, "o4-mini") && !serves(providers, chatgpt, "claude-opus-5-5")).toBe(true);
    for (const id of ["copilot-subscription", "kiro-subscription"]) {
      const reseller = provider(id);
      for (const model of ["claude-sonnet-4.5", "gpt-6.1-sol", "grok-4"]) expect(serves(providers, reseller, model)).toBe(true);
      for (const model of ["gemini-3.8-flash", "unknown-model"]) expect(serves(providers, reseller, model)).toBe(false);
    }
    expect(serves(providers, provider("antigravity-subscription"), "anything")).toBe(true);
    expect(serves(providers, provider("llamacpp-local"), "anything/at-all.gguf")).toBe(true);
  });

  test("short names and the small model are what each provider declares", () => {
    const claude = provider("claude-subscription");
    expect(claude.alias("opus")).toBe("claude-opus-5-5");
    expect(claude.alias("sonnet")).toBe("claude-sonnet-5-5");
    expect(claude.alias("haiku")).toBe("claude-haiku-5-5");
    expect(claude.alias("gpt")).toBeNull();
    expect(provider("kiro-subscription").alias("haiku")).toBeNull();
    expect(claude.backgroundModel).toBe("claude-haiku-5-5");
    expect(provider("openai-subscription").backgroundModel).toBe("gpt-6-luna");
    expect(provider("kiro-subscription").backgroundModel).toBe("claude-haiku-4.5");
    for (const id of ["grok-subscription", "copilot-subscription", "antigravity-subscription"]) expect(provider(id).backgroundModel).toBeNull();
  });

  test("the logo of a model is its declared maker whatever account serves it", () => {
    const file = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
    const [claude, openai, google, grok] = [file("claude/logo.svg"), file("chatgpt/openai.svg"), file("antigravity/google.svg"), file("grok/logo.svg")];
    expect([claude, openai, google, grok].every((svg) => svg.startsWith("<svg"))).toBe(true);
    const cases: [string, string | null][] = [
      ["claude-sonnet-4-5", claude],
      ["gpt-5", openai],
      ["gpt-5-codex", openai],
      ["o3-mini", openai],
      ["grok-4", grok],
      ["gemini-3-pro", google],
      ["us.anthropic.claude-opus-4", claude],
      ["auto-kiro", null],
    ];
    for (const [model, logo] of cases) expect([model, maker(providers, model)]).toEqual([model, logo]);
    const kiro = provider("kiro-subscription");
    expect(kiro.logo.startsWith("<svg")).toBe(true);
    expect(maker(providers, "auto-kiro") ?? kiro.logo).toBe(kiro.logo);
    expect(maker(providers, "us.anthropic.claude-opus-4") ?? kiro.logo).toBe(claude);
  });
});

const BEFORE = readFileSync(new URL("./fixtures/prices_before.toml", import.meta.url), "utf8");

function sections(): Map<string, [string, string][]> {
  const found = new Map<string, [string, string][]>();
  let current = "";
  for (const line of BEFORE.split("\n").map((line) => line.trim()).filter((line) => line !== "")) {
    const named = /^\[(.+)\]$/.exec(line);
    if (named) {
      current = named[1];
      continue;
    }
    const [key, value] = line.split(" = ");
    found.set(current, [...(found.get(current) ?? []), [key, value.replace(/^"|"$/g, "")]]);
  }
  return found;
}

const micro = (usd: number) => Math.round(usd * 1_000_000);

function tier(line: string, prompt: number): Rates {
  let chosen: Rates | undefined;
  line.split("|").forEach((part, at) => {
    const words = part.trim().split(/\s+/).map(Number);
    const [above, usd] = at === 0 ? [0, words] : [words[0], words.slice(1)];
    if (at === 0 || prompt > above) chosen = { input: micro(usd[0]), output: micro(usd[1]), cache_read: micro(usd[2]), cache_write: micro(usd[3]) };
  });
  if (chosen === undefined) throw new Error(line);
  return chosen;
}

function boundaries(line: string): number[] {
  const sizes = [0, 1_000];
  for (const part of line.split("|").slice(1)) {
    const above = Number(part.trim().split(/\s+/)[0]);
    sizes.push(above, above + 1, above * 2);
  }
  return sizes;
}

describe("prices", () => {
  test("every provider declares the same prices the config listed before", () => {
    const tables = sections();
    let checked = 0;
    for (const [subscription, sources] of tables.get("pricing") ?? []) {
      const declaring = provider(subscription.replaceAll("_", "-"));
      const lines = sources.split(/\s+/).flatMap((source) => tables.get(`prices_${source}`) ?? []);
      for (const [model] of lines) {
        const line = lines.find(([known]) => known === model)?.[1] ?? "";
        for (const prompt of boundaries(line)) {
          const before = tier(line, prompt);
          const now = priced(declaring, model, prompt, "short", "2026-11-30");
          const since = before.cache_write === 0 ? { cache_write: now?.cache_write } : {};
          expect([declaring.id, model, prompt, now]).toEqual([declaring.id, model, prompt, { ...before, ...since }] as any);
          checked += 1;
        }
      }
      expect(priced(declaring, "unreviewed-model", 0, "short")).toBeNull();
    }
    expect(checked).toBeGreaterThan(100);
  });

  test("the vendors that charged for web searches still do", () => {
    expect(provider("claude-subscription").searchPrice).toBe(10_000);
    expect(provider("openai-subscription").searchPrice).toBe(10_000);
    expect(provider("grok-subscription").searchPrice).toBe(5_000);
    for (const id of ["copilot-subscription", "kiro-subscription", "antigravity-subscription"]) expect(provider(id).searchPrice).toBeNull();
  });

  test("a model's declared low-priority discount wins over the provider's", () => {
    expect(laterDiscount(provider("claude-subscription"), "claude-sonnet-5-5")).toBe(0.5);
    expect(laterDiscount(provider("grok-subscription"), "grok-4.6")).toBeNull();
  });

  test("every remote provider dates its prices", () => {
    for (const id of REMOTE) expect(/^\d{4}-\d{2}-\d{2}$/.test(provider(id).priceDate)).toBe(true);
  });
});

describe("api keys", () => {
  const VENDORS = ["claude-subscription", "openai-subscription", "antigravity-subscription", "grok-subscription"];

  test("each vendor with a public api declares an api key way held by a service", () => {
    for (const id of VENDORS) {
      const vendor = provider(id);
      const ways = vendor.ways("es");
      expect([id, ways[0].key, ways[0].holder]).toEqual([id, "api_key", "service"]);
      expect(ways[0].fields[0].secret).toBe(true);
      const config = vendor.pasted("api_key", { key: " key-1 " });
      expect([config.method, config.api_key]).toEqual(["api_key", "key-1"]);
      expect(valid(vendor, config)).toBe(true);
      expect(needsRefresh(vendor, config, true)).toBe(false);
      expect(vendor.limits(config)).toBeNull();
      expect(basisOf(vendor, config)).toBe("api");
      expect(() => vendor.pasted("api_key", { key: "a b" })).toThrow();
      expect(() => vendor.pasted("other", { key: "k" })).toThrow();
    }
  });

  test("a subscription credential has no method and is held by a person", () => {
    const claude = provider("claude-subscription");
    const subscription = configOf({ auth: bearer("a") });
    expect(methodOf(claude, subscription)).toBe("");
    expect(holderOf(claude, "")).toBe(PERSON);
    expect(basisOf(claude, subscription)).toBe("subscription");
  });
});
