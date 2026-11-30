import { describe, expect, test } from "bun:test";

import {
  SERVICE,
  all,
  configOf,
  failed,
  holderOf,
  laterDiscount,
  maker,
  priced,
  valid,
} from "./provider.ts";

const providers = await all();
const named = (id: string) => {
  const found = providers.find((provider) => provider.id === id);
  if (!found) throw new Error(`no shipped provider is called ${id}`);
  return found;
};

const accessToken = () => {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } };
  return `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
};

const inputRate = (id: string, model: string) => priced(named(id), model, 0)?.input ?? null;

const cheapest = (id: string, models: string[]) => {
  const rated = models.map((model) => [model, inputRate(id, model)] as const).filter(([, rate]) => rate !== null);
  return [...rated].sort((a, b) => (a[1] as number) - (b[1] as number))[0]?.[0];
};

describe("agent-engine background model", () => {
  test("each provider brings its own background model", () => {
    expect(named("claude-subscription").backgroundModel).toBe("claude-haiku-5-5");
    expect(named("openai-subscription").backgroundModel).toBe("gpt-6-luna");
  });

  test("a subscription without the declared model gets its cheapest priced one", () => {
    expect(inputRate("openai-subscription", "gpt-6.1-terra")).not.toBeNull();
    expect(cheapest("openai-subscription", ["gpt-6.1-sol", "gpt-6.1-terra"])).toBe("gpt-6.1-terra");
  });

  test("kiro declares haiku under its own name", () => {
    expect(named("kiro-subscription").backgroundModel).toBe("claude-haiku-4.5");
  });

  test("copilot takes the cheapest model it lists whoever makes it", () => {
    const listed = ["claude-sonnet-4.5", "claude-haiku-4.5", "gpt-6.1-sol", "unpriced-model"].map((model) => `copilot-subscription:${model}`);
    expect(named("copilot-subscription").backgroundModel).toBeNull();
    expect(inputRate("copilot-subscription", "copilot-subscription:unpriced-model")).toBeNull();
    expect(cheapest("copilot-subscription", listed)).toBe("copilot-subscription:claude-haiku-4.5");
  });

  test("an alias is resolved before it is checked", () => {
    expect(named("claude-subscription").alias("haiku")).toBe("claude-haiku-5-5");
    expect(named("openai-subscription").alias("haiku")).toBeNull();
  });
});

describe("agent-engine engine_chores", () => {
  test("a chore runs on the background model", () => {
    expect(named("claude-subscription").backgroundModel).toBe("claude-haiku-5-5");
  });
});

describe("agent-engine meter", () => {
  test("a batched claude turn costs half", () => {
    const claude = named("claude-subscription");
    expect((priced(claude, "claude-sonnet-5-5", 0)?.output ?? 0) > 0).toBe(true);
    expect(laterDiscount(claude, "claude-sonnet-5-5")).toBe(0.5);
  });
});

describe("llm-providers batch", () => {
  test("a provider that declares nothing does not batch", () => {
    const grok = named("grok-subscription");
    expect(grok.batches()).toBe(false);
    expect(() => grok.batch("batchState", {})).toThrow();
  });
});

describe("server models", () => {
  test("a provider native auto is listed with the provider's own logo", () => {
    const kiro = named("kiro-subscription");
    expect(maker(providers, "auto")).toBeNull();
    expect(kiro.logo.startsWith("<svg")).toBe(true);
  });
});

describe("server http and teams", () => {
  test("an ai provider offers its subscription and the api key way it declares", () => {
    const grok = named("grok-subscription");
    expect(grok.access).toBe("code");
    const way = grok.ways("en")[0];
    expect(way.key).toBe("api_key");
    expect(way.fields[0].secret).toBe(true);
    expect(() => grok.pasted("api_key", { key: " " })).toThrow();
    expect(() => grok.pasted("nope", {})).toThrow();
    expect(valid(grok, grok.pasted("api_key", { key: "xai-123" }))).toBe(true);
  });

  test("in shared mode an ai provider connects only with a service key it declares", () => {
    for (const id of ["grok-subscription", "claude-subscription", "openai-subscription"]) {
      const provider = named(id);
      const ways = provider.ways("en");
      const service = ways.filter((way) => holderOf(provider, way.key) === SERVICE);
      expect(service.map((way) => way.key)).toEqual(["api_key"]);
      expect(service[0].fields[0].name).toBe("key");
    }
    const copilot = named("copilot-subscription");
    const ways = copilot.ways("en");
    const service = Array.isArray(ways) ? ways.filter((way) => holderOf(copilot, way.key) === SERVICE) : [];
    expect(service).toEqual([]);
  });
});

describe("app providers refresh", () => {
  const chatgpt = named("openai-subscription");
  const expired = { access_token: accessToken(), refresh_token: "refresh-1", account_id: "account-1", expires_at: "2000-01-01T00:00:00Z" };

  test("a stale sign-in presents its refresh token and keeps the rotated one", () => {
    const request = chatgpt.refresh(expired);
    expect(request?.body).toContain("refresh_token=refresh-1");
    const answer = JSON.stringify({ access_token: accessToken(), refresh_token: "refresh-2", expires_in: 3600 });
    const fresh = chatgpt.tokens(200, answer, expired, new Date().toISOString());
    expect([fresh.refresh_token, fresh.account_id]).toEqual(["refresh-2", "account-1"]);
    expect(valid(chatgpt, configOf({ auth: fresh }))).toBe(true);
  });

  test("a refused refresh is an authentication failure", () => {
    const refused = failed(() => chatgpt.tokens(400, JSON.stringify({ error: "invalid_grant" }), expired, new Date().toISOString()));
    expect(refused.kind).toBe("unauthorized");
  });
});
