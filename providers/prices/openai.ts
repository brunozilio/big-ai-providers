import { type CacheWrite, type Prices, from, over, usd } from "sdk/providers/index.ts";

export const OPENAI_PRICE_DATE = "2026-11-30";

const THIRTY_MINUTES = 1.25;
const TWELVE_HOURS = 2.5;

const written = (input: number): CacheWrite => ({ short: input * THIRTY_MINUTES, "12h": input * TWELVE_HOURS });

export const SOL_PROMOTION = usd(4, 20, 0.4, written(4), over(272_000, 8, 30, 0.8, written(8)));

export const OPENAI: Prices = {
  "gpt-6.2-astra": usd(8, 40, 0.4, written(8), over(272_000, 16, 60, 0.8, written(16))),
  "gpt-6.2-sol": usd(2, 10, 0.1, written(2), over(272_000, 4, 15, 0.2, written(4))),
  "gpt-6-astra": usd(10, 50, 1, written(10), over(272_000, 20, 75, 2, written(20))),
  "gpt-6-sol": usd(2, 10, 0.2, written(2), over(272_000, 4, 15, 0.4, written(4))),
  "gpt-6.1-sol": usd(2, 10, 0.1, written(2), over(272_000, 4, 15, 0.2, written(4))),
  "gpt-6.1-terra": usd(1, 5, 0.05, written(1), over(272_000, 2, 7.5, 0.1, written(2))),
  "gpt-6-luna": usd(0.1, 0.5, 0.01, written(0.1), over(272_000, 0.2, 0.75, 0.02, written(0.2))),
  "gpt-5.6-sol": [SOL_PROMOTION, from("2026-12-01", usd(5, 30, 0.5, written(5), over(272_000, 10, 45, 1, written(10))))],
  "gpt-5.6-terra": usd(2, 12, 0.2, written(2), over(272_000, 4, 18, 0.4, written(4))),
  "gpt-5.6-luna": usd(0.2, 1.2, 0.02, written(0.2), over(272_000, 0.4, 1.8, 0.04, written(0.4))),
  "gpt-5.5": usd(5, 30, 0.5, 0, over(272_000, 10, 45, 1, 0)),
  "gpt-5.4": usd(2.5, 15, 0.25, 0, over(272_000, 5, 22.5, 0.5, 0)),
  "gpt-5.4-mini": usd(0.75, 4.5, 0.075, 0),
  "gpt-5.4-nano": usd(0.2, 1.25, 0.02, 0),
  "gpt-5.3-codex": usd(1.75, 14, 0.175, 0),
};
