import { type Price, type Prices, from, modal, over, searched, usd } from "sdk/providers/index.ts";

export const GEMINI_PRICE_DATE = "2026-11-30";

const PER_QUERY = 0.014;
const PER_GROUNDED_PROMPT = 0.035;

const gemini = (price: Price) => searched(PER_QUERY, price);
const prompted = (price: Price) => searched(PER_GROUNDED_PROMPT, price, "prompt");
const heard = (input: number, cacheRead: number, price: Price) => modal("audio", { input, cacheRead }, price);

const PRO_PREVIEW = gemini(usd(2, 12, 0.2, 0, over(200_000, 4, 18, 0.4, 0)));
const GEMINI_4_UNTIL_DECEMBER = gemini(usd(2, 10, 0.1, 0));
const GEMINI_4_FROM_DECEMBER = from("2026-12-01", gemini(usd(4, 20, 0.2, 0)));
const FLASH = gemini(usd(0.75, 3.75, 0.075, 0));
const FLASH_FROM_2027 = from("2027-01-01", gemini(usd(1.5, 7.5, 0.15, 0)));
const FLASH_LITE = gemini(usd(0.3, 2.5, 0.03, 0));

export const GEMINI_API: Prices = {
  "gemini-4-neon": gemini(usd(3, 15, 0.15, 0)),
  "gemini-4-carbon": [GEMINI_4_UNTIL_DECEMBER, GEMINI_4_FROM_DECEMBER],
  "gemini-4-argon": [GEMINI_4_UNTIL_DECEMBER, GEMINI_4_FROM_DECEMBER],
  "gemini-4-hydrogen": gemini(usd(1.5, 7.5, 0.075, 0)),
  "gemini-3.8-flash": [FLASH, FLASH_FROM_2027],
  "gemini-3.6-flash": [FLASH, FLASH_FROM_2027],
  "gemini-3.5-flash-lite": FLASH_LITE,
  "gemini-3.1-flash-lite": gemini(heard(0.5, 0.05, usd(0.25, 1.5, 0.025, 0))),
  "gemini-3.1-pro-preview": PRO_PREVIEW,
  "gemini-3.1-pro-preview-customtools": PRO_PREVIEW,
  "gemini-3-flash-preview": gemini(heard(1, 0.1, usd(0.5, 3, 0.05, 0))),
  "gemini-2.5-pro": [
    prompted(usd(1.25, 10, 0.125, 0, over(200_000, 2.5, 15, 0.25, 0))),
    from("2026-12-01", FLASH),
    FLASH_FROM_2027,
  ],
  "gemini-2.5-flash": [prompted(heard(1, 0.1, usd(0.3, 2.5, 0.03, 0))), from("2026-12-01", FLASH_LITE)],
  "gemini-2.5-flash-lite": prompted(heard(0.3, 0.03, usd(0.1, 0.4, 0.01, 0))),
};
