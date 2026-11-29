import { type Model, capabilities, option, positive, string } from "sdk/providers/index.ts";

export const levels = (item: any): string[] =>
  Array.isArray(item?.supported_reasoning_levels)
    ? item.supported_reasoning_levels.map((level) => level?.effort).filter((effort) => typeof effort === "string")
    : [];

const adaptive = (item: any) => item?.capabilities?.thinking?.types?.adaptive?.supported === true;

export function model(ctx, item: any, fields: { id: string; window: string } = { id: "id", window: "max_input_tokens" }): Model | null {
  const id = string(item, fields.id);
  if (id === "") return null;
  const label = string(item, "display_name");
  const found = option(ctx, id, label === "" ? id : label);
  found.window = positive(item?.[fields.window]);
  found.capabilities = capabilities({
    reasoning: item?.capabilities?.thinking?.supported === true || adaptive(item),
    adaptive_thinking: adaptive(item),
    max_output_tokens: positive(item?.max_tokens),
    auto_compact_token_limit: positive(item?.auto_compact_token_limit),
    effective_context_window_percent: positive(item?.effective_context_window_percent),
    reasoning_levels: levels(item),
  });
  return found;
}
