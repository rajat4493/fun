import { after } from "next/server";
import { costMicroUsd, priceFor } from "@/lib/llm-pricing";
import { redisRestConfig } from "@/lib/redis-env";

// Meters what every paid model call actually costs, from the provider's own token counts, into
// UTC day and month totals (integer micro-dollars). The budget guard in rate-limit.ts reads the
// same keys. Writes happen after the response is sent, so metering never adds user-facing latency.
//
// Known gap: a call we abort on timeout may still be billed by the provider for tokens it already
// processed, and we never see that usage. Reconcile monthly against the provider dashboards.

export type LlmUsage = {
  provider: "openai" | "anthropic" | "generic";
  model: string;
  purpose: "recommend" | "intent";
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
};

export function spendKeys(now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  return {
    day: `fun:spend:day:${day}`,
    month: `fun:spend:month:${month}`,
    detail: `fun:spend:detail:${month}`,
  };
}

const DAY_TTL_SECONDS = 40 * 86400;
const MONTH_TTL_SECONDS = 400 * 86400;

async function writeUsage(usage: LlmUsage): Promise<void> {
  const config = redisRestConfig();
  if (!config) return;
  const micro = costMicroUsd(usage.model, usage.inputTokens, usage.cachedTokens, usage.outputTokens);
  const { key: model, known } = priceFor(usage.model);
  const keys = spendKeys();
  const field = (name: string) => `${usage.provider}:${model}:${usage.purpose}:${name}`;
  const commands: Array<Array<string | number>> = [
    ["INCRBY", keys.day, micro],
    ["EXPIRE", keys.day, DAY_TTL_SECONDS],
    ["INCRBY", keys.month, micro],
    ["EXPIRE", keys.month, MONTH_TTL_SECONDS],
    ["HINCRBY", keys.detail, field("calls"), 1],
    ["HINCRBY", keys.detail, field("input"), usage.inputTokens],
    ["HINCRBY", keys.detail, field("cached"), usage.cachedTokens],
    ["HINCRBY", keys.detail, field("output"), usage.outputTokens],
    ["HINCRBY", keys.detail, field("microUsd"), micro],
    ["EXPIRE", keys.detail, MONTH_TTL_SECONDS],
  ];
  if (!known) commands.push(["HINCRBY", keys.detail, `unpriced:${usage.model}`, 1]);
  try {
    await fetch(`${config.url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(2000),
    });
  } catch (error) {
    console.warn("[FUN spend meter write failed]", error instanceof Error ? error.message : String(error));
  }
}

export function recordLlmUsage(usage: LlmUsage): void {
  if (!usage.inputTokens && !usage.outputTokens) return;
  try {
    after(() => writeUsage(usage));
  } catch {
    // Outside a request scope (scripts, tests): write directly, still without blocking the caller.
    void writeUsage(usage);
  }
}
