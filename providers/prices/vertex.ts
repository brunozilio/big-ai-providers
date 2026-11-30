import { type Price, type Prices, from, modal, over, usd } from "sdk/providers/index.ts";

export const VERTEX_PRICE_DATE = "2026-11-30";

const FLASH = usd(0.75, 3.75, 0.075, 0);
const FLASH_FROM_2027 = from("2027-01-01", usd(1.5, 7.5, 0.15, 0));
const GEMINI_4 = usd(2, 10, 0.1, 0);
const GEMINI_4_FROM_DECEMBER = from("2026-12-01", usd(4, 20, 0.2, 0));
const CACHE_WRITE_FROM = "2027-01-12";

export const VERTEX: Prices = {
  "gemini-4-neon": [usd(3, 15, 0.15, 0), from(CACHE_WRITE_FROM, usd(3, 15, 0.15, 3.75))],
  "gemini-4-carbon": [GEMINI_4, GEMINI_4_FROM_DECEMBER],
  "gemini-4-argon": [GEMINI_4, GEMINI_4_FROM_DECEMBER],
  "gemini-4-hydrogen": [usd(1.5, 7.5, 0.075, 0), from(CACHE_WRITE_FROM, usd(1.5, 7.5, 0.075, 1.875))],
  "gemini-3.8-flash": [FLASH, FLASH_FROM_2027],
  "gemini-3.7-flash": [FLASH, FLASH_FROM_2027],
  "gemini-3.6-flash": [FLASH, FLASH_FROM_2027],
  "gemini-3.5-flash": usd(1.5, 9, 0.15, 0),
  "gemini-3.5-flash-lite": usd(0.3, 2.5, 0.03, 0),
  "gemini-3.1-flash-lite": modal("audio", { input: 0.5, cacheRead: 0.05 }, usd(0.25, 1.5, 0.025, 0)),
  "gemini-3.1-pro-preview": usd(2, 12, 0.2, 0, over(200_000, 4, 18, 0.4, 0)),
};

export const VERTEX_PARTNERS: Prices = {
  "claude-opus-5-5": usd(4, 20, 0.2, { short: 5, long: 8 }),
  "claude-sonnet-5-5": usd(2, 10, 0.1, { short: 2.5, long: 4 }),
};

export function withSuffixes(prices: Prices, suffixes: string[]): Prices {
  const named = ([model, price]: [string, Price | Price[]]) => ["", ...suffixes.map((suffix) => `-${suffix}`)].map((suffix) => [`${model}${suffix}`, price]);
  return Object.fromEntries(Object.entries(prices).flatMap(named));
}
