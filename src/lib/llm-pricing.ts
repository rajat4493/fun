// USD per 1M tokens: input, cached input, output.
// Sources (checked 2026-11-22): developers.openai.com/api/docs/pricing and
// platform.claude.com/docs/en/about-claude/pricing (Claude Haiku 5.5: prompts under 100K tokens).
// When a provider changes prices, update this table; scripts/cost-report.mjs reads the same numbers.
export type ModelPrice = { input: number; cachedInput: number; output: number };

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-5.4-nano": { input: 0.2, cachedInput: 0.02, output: 1.25 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6 },
  "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, cachedInput: 0.1, output: 10 },
  "claude-sonnet-4-6": { input: 3, cachedInput: 0.3, output: 15 },
};

// An unknown model is priced at the most expensive known rate so the budget errs on the safe side.
const FALLBACK_PRICE: ModelPrice = { input: 3, cachedInput: 0.3, output: 15 };

// Providers report dated snapshots (e.g. "gpt-6-luna-2026-10-01"); match the longest known prefix.
export function priceFor(model: string): { key: string; price: ModelPrice; known: boolean } {
  const key = Object.keys(MODEL_PRICES)
    .filter((name) => model === name || model.startsWith(`${name}-`))
    .sort((a, b) => b.length - a.length)[0];
  return key ? { key, price: MODEL_PRICES[key], known: true } : { key: model, price: FALLBACK_PRICE, known: false };
}

// Integer micro-dollars (1 = $0.000001) so daily/monthly totals add up exactly, with no float drift.
// `inputTokens` includes `cachedTokens` (OpenAI's convention; Anthropic usage is normalized to it).
export function costMicroUsd(model: string, inputTokens: number, cachedTokens: number, outputTokens: number): number {
  const { price } = priceFor(model);
  const uncached = Math.max(0, inputTokens - cachedTokens);
  return Math.ceil(uncached * price.input + cachedTokens * price.cachedInput + outputTokens * price.output);
}
