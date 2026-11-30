import { type CacheWrite, type Price, type Prices, type Rates, over, usd } from "sdk/providers/index.ts";

export const ANTHROPIC_PRICE_DATE = "2026-11-30";

const FIVE_MINUTES = 1.25;
const ONE_HOUR = 2;

const written = (input: number): CacheWrite => ({ short: input * FIVE_MINUTES, long: input * ONE_HOUR });

export const ANTHROPIC: Prices = {
  "claude-fable-5-2": usd(8, 40, 0.2, written(8)),
  "claude-mythos-5-2": usd(8, 40, 0.2, written(8)),
  "claude-fable-5-1": usd(10, 50, 0.25, written(10)),
  "claude-mythos-5-1": usd(10, 50, 0.25, written(10)),
  "claude-fable-5": usd(10, 50, 1, written(10)),
  "claude-mythos-5": usd(10, 50, 1, written(10)),
  "claude-opus-5-5": usd(4, 20, 0.2, written(4)),
  "claude-opus-5": usd(5, 25, 0.5, written(5)),
  "claude-opus-4-8": usd(5, 25, 0.5, written(5)),
  "claude-opus-4-7": usd(5, 25, 0.5, written(5)),
  "claude-opus-4-6": usd(5, 25, 0.5, written(5)),
  "claude-opus-4-5": usd(5, 25, 0.5, written(5)),
  "claude-opus-4-1": usd(15, 75, 1.5, written(15)),
  "claude-sonnet-5-5": usd(2, 10, 0.1, written(2)),
  "claude-sonnet-5": usd(2, 10, 0.2, written(2)),
  "claude-sonnet-4-6": usd(3, 15, 0.3, written(3)),
  "claude-sonnet-4-5": usd(3, 15, 0.3, written(3)),
  "claude-haiku-5-5": usd(0.1, 0.5, 0.01, written(0.1), over(100_000, 0.5, 2.5, 0.05, written(0.5))),
  "claude-haiku-4-5": usd(1, 5, 0.1, written(1)),
};

function short<R extends Rates>(rates: R): R {
  return { ...rates, cacheWrite: typeof rates.cacheWrite === "number" ? rates.cacheWrite : (rates.cacheWrite.short ?? 0) };
}

const shortPrice = (price: Price): Price => ({ ...short(price), tiers: price.tiers.map(short) });

export function shortWrites(prices: Prices): Prices {
  return Object.fromEntries(Object.entries(prices).map(([model, price]) => [model, Array.isArray(price) ? price.map(shortPrice) : shortPrice(price)]));
}
