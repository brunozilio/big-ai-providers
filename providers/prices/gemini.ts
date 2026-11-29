import { type Prices, over, usd } from "sdk/providers/index.ts";

export const GEMINI_PRICE_DATE = "2026-11-29";

const PRO_PREVIEW = usd(2, 12, 0.2, 0, over(200_000, 4, 18, 0.4, 0));

export const GEMINI_API: Prices = {
  "gemini-4-neon": usd(3, 15, 0.15, 0),
  "gemini-4-carbon": usd(2, 10, 0.1, 0),
  "gemini-4-argon": usd(2, 10, 0.1, 0),
  "gemini-4-hydrogen": usd(1.5, 7.5, 0.075, 0),
  "gemini-3.8-flash": usd(0.75, 3.75, 0.075, 0),
  "gemini-3.6-flash": usd(0.75, 3.75, 0.075, 0),
  "gemini-3.5-flash-lite": usd(0.3, 2.5, 0.03, 0),
  "gemini-3.1-flash-lite": usd(0.25, 1.5, 0.025, 0),
  "gemini-3.1-pro-preview": PRO_PREVIEW,
  "gemini-3.1-pro-preview-customtools": PRO_PREVIEW,
  "gemini-3-flash-preview": usd(0.5, 3, 0.05, 0),
  "gemini-2.5-pro": usd(1.25, 10, 0.125, 0, over(200_000, 2.5, 15, 0.25, 0)),
  "gemini-2.5-flash": usd(0.3, 2.5, 0.03, 0),
  "gemini-2.5-flash-lite": usd(0.1, 0.4, 0.01, 0),
};
