import { describe, expect, test } from "bun:test";

import { tiers } from "../node_modules/@brunozilio/sdk/content/declarations/model-tiers.ts";
import { type Prices, words } from "sdk/providers/index.ts";
import { TIER_PURPOSES } from "sdk/tiers.ts";

import { all, priceIn } from "./provider.ts";

const providers = await all();
const NO_FIXED_MODEL = ["llamacpp", "mlx"];
const names = tiers.map((tier) => tier.name);

const purposes: readonly string[] = TIER_PURPOSES;

const own = (provider, prices: Prices) => (model: string) =>
  priceIn(prices, model, "2026-11-29") !== undefined || words(provider.settings.fallback_models).includes(model);

describe("tier models", () => {
  test("every provider with fixed models names one of its own for every tier", () => {
    for (const provider of providers.filter((each) => !NO_FIXED_MODEL.includes(each.folder))) {
      const declared = provider.declared.tierModels ?? {};
      const keys = Object.keys(declared).filter((key) => !purposes.includes(key));
      expect([provider.folder, keys.sort()]).toEqual([provider.folder, [...names].sort()]);
      const listed = own(provider, provider.prices);
      for (const name of Object.keys(declared)) expect([provider.folder, name, listed(declared[name])]).toEqual([provider.folder, name, true]);
    }
  });

  test("no provider declares the old smallModel field, and background is what the small tier takes", () => {
    for (const provider of providers) expect([provider.folder, provider.declared.smallModel]).toEqual([provider.folder, undefined]);
    for (const provider of providers.filter((each) => each.backgroundModel !== null)) {
      expect([provider.folder, provider.backgroundModel]).toEqual([provider.folder, provider.declared.tierModels.small]);
    }
  });

  test("a provider without fixed models takes every tier from the account's catalog", () => {
    for (const provider of providers.filter((each) => NO_FIXED_MODEL.includes(each.folder))) {
      expect([provider.folder, provider.declared.catalogTiers, provider.declared.tierModels]).toEqual([provider.folder, true, undefined]);
    }
    for (const provider of providers.filter((each) => !NO_FIXED_MODEL.includes(each.folder))) {
      expect([provider.folder, provider.declared.catalogTiers ?? false]).toEqual([provider.folder, false]);
    }
  });

  test("a way with its own catalog names its own models for every tier", () => {
    for (const provider of providers) {
      for (const way of (provider.ways("en") ?? []).filter((each) => each.tierModels !== undefined)) {
        const listed = own(provider, way.usage?.prices ?? provider.prices);
        for (const name of names) expect([provider.folder, way.key, name, listed(way.tierModels[name])]).toEqual([provider.folder, way.key, name, true]);
      }
    }
  });

  test("the Gemini API key names models of the Gemini API, not of the subscription", () => {
    const antigravity = providers.find((each) => each.folder === "antigravity");
    const way = antigravity?.ways("en").find((each) => each.key === "api_key");
    expect(way.tierModels).toEqual({ main: "gemini-4-argon", plan: "gemini-4-argon", explore: "gemini-3.8-flash", small: "gemini-3.5-flash-lite" });
    expect(antigravity?.declared.tierModels.main).toBe("gemini-4-argon-high");
  });
});
