import { pick, span } from "sdk/providers/index.ts";

const SESSION = 18_000;

export const spanned = (ctx, seconds: number, language: string): string =>
  seconds === SESSION ? pick(language, "Session (5 h)", "Sesión (5 h)", "Sessão (5 h)") : span(ctx, seconds, language);
