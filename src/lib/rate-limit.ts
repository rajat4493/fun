import { redisRestConfig } from "@/lib/redis-env";
import { spendKeys } from "@/lib/spend-meter";

// Cost/abuse safety net for the public /api/recommend endpoint — every request triggers a real
// paid LLM call, so an unthrottled endpoint is a direct billing and availability risk. Framed as
// "the free tier" ceiling: keyed by IP (server-trusted, unlike a client-generated sessionId that
// resets when localStorage is cleared) so a later paid tier can simply grant a higher/removed
// ceiling for a known identifier instead of a different mechanism.
//
// A single daily cap, deliberately no burst/sub-window layer: a real session can cost 2+ backend
// calls per visible "ask" (the main pick plus the automatic background fill call) with variable
// LLM latency, so a short burst window kept falsely blocking completely normal usage in testing.
//
// Reuses the same Upstash REST pipeline pattern as src/lib/anonymous-profile-store.ts (raw
// fetch(), no @upstash/ratelimit SDK) and fails open on Redis/network trouble — a rate limiter
// that itself takes the app down when Redis hiccups is worse than the risk it guards against.

const DAILY_LIMIT = 50;
const DAILY_UNLOCK_LIMIT = 100;
const DAILY_WINDOW_SECONDS = 86400;

// App-wide spend ceilings, checked against what src/lib/spend-meter.ts has metered (UTC day and
// month). They stop new picks instead of degrading them: the model, prompts and token budgets are
// never reduced to save money. Override per environment with FUN_DAILY_BUDGET_USD /
// FUN_MONTHLY_BUDGET_USD; provider dashboard caps remain the hard backstop.
const DEFAULT_DAILY_BUDGET_USD = 2;
const DEFAULT_MONTHLY_BUDGET_USD = 10;

function budgetMicroUsd(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Math.round((Number.isFinite(value) && value > 0 ? value : fallback) * 1_000_000);
}

function secondsUntilUtcMidnight(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(60, Math.ceil((next - now.getTime()) / 1000));
}

function secondsUntilUtcMonthEnd(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.max(60, Math.ceil((next - now.getTime()) / 1000));
}

export type RateLimitResult =
  | { limited: false }
  | { limited: true; reason: "ip" | "daily-budget" | "monthly-budget"; retryAfterSeconds: number };

function credentials() {
  const config = redisRestConfig();
  return { url: config?.url, token: config?.token };
}

export function callerIp(req: Request): string {
  const forwardedFor = req.headers.get("x-forwarded-for");
  const first = forwardedFor?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip")?.trim() || "unknown";
}

function overrideKey(ip: string): string {
  return `fun:ratelimit:override:${ip}`;
}

// Called by /api/unlock once someone leaves an email after hitting the daily cap — raises their
// ceiling for the rest of the day. Same fail-open posture as everything else here: if this write
// fails, the user just doesn't get the bonus, the app doesn't break.
export async function grantDailyUnlock(ip: string): Promise<void> {
  const { url, token } = credentials();
  if (!url || !token || !ip || ip === "unknown") return;
  try {
    await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([
        ["SET", overrideKey(ip), "1"],
        ["EXPIRE", overrideKey(ip), DAILY_WINDOW_SECONDS],
      ]),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Fail open — see module comment.
  }
}

export async function checkRateLimit(ip: string): Promise<RateLimitResult> {
  // Dev/local and production use separate Upstash instances, but this bypass stays regardless —
  // it protects local/dev iteration and the QA gate/regression suites from ever depending on
  // whatever credentials happen to be configured.
  if (process.env.NODE_ENV !== "production") return { limited: false };
  if (!ip || ip === "unknown") return { limited: false };

  const { url, token } = credentials();
  if (!url || !token) return { limited: false };

  try {
    // One round trip: check the unlock override alongside incrementing the daily counter —
    // relevant given this Redis instance is cross-region from the app's serverless functions.
    const response = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify([
        ["GET", overrideKey(ip)],
        ["INCR", `fun:ratelimit:daily:${ip}`],
        ["EXPIRE", `fun:ratelimit:daily:${ip}`, DAILY_WINDOW_SECONDS, "NX"],
        ["GET", spendKeys().day],
        ["GET", spendKeys().month],
      ]),
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error(`Rate limit check failed (${response.status})`);

    const [overrideResult, incrResult, , daySpend, monthSpend] = (await response.json()) as Array<{ result: string | number | null }>;
    if (Number(monthSpend?.result ?? 0) >= budgetMicroUsd("FUN_MONTHLY_BUDGET_USD", DEFAULT_MONTHLY_BUDGET_USD)) {
      return { limited: true, reason: "monthly-budget", retryAfterSeconds: secondsUntilUtcMonthEnd() };
    }
    if (Number(daySpend?.result ?? 0) >= budgetMicroUsd("FUN_DAILY_BUDGET_USD", DEFAULT_DAILY_BUDGET_USD)) {
      return { limited: true, reason: "daily-budget", retryAfterSeconds: secondsUntilUtcMidnight() };
    }
    const effectiveLimit = overrideResult.result ? DAILY_UNLOCK_LIMIT : DAILY_LIMIT;
    if (Number(incrResult.result) > effectiveLimit) return { limited: true, reason: "ip", retryAfterSeconds: DAILY_WINDOW_SECONDS };
    return { limited: false };
  } catch {
    // Fail open: a Redis outage should never take down recommendations for real users.
    return { limited: false };
  }
}
