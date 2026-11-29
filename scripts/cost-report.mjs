// Read-only month-to-date AI spend, from the meter in src/lib/spend-meter.ts.
//   npm run cost:report                 (current UTC month)
//   npm run cost:report -- --month 2026-12
// Amounts are exact micro-dollar sums of provider-reported token usage at the prices in
// src/lib/llm-pricing.ts. Calls aborted on timeout are not visible to the meter, so reconcile the
// monthly total against the OpenAI and Anthropic billing dashboards.

const argv = process.argv;
const month = argv.includes("--month") ? argv[argv.indexOf("--month") + 1] : new Date().toISOString().slice(0, 7);
if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("--month must look like 2026-12");

const env = process.env;
let url = env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL;
let token = env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN;
if (!url || !token) {
  const prefix = Object.keys(env).filter((k) => k.endsWith("_KV_REST_API_URL")).sort()[0]?.slice(0, -"KV_REST_API_URL".length);
  if (prefix) { url = env[`${prefix}KV_REST_API_URL`]; token = env[`${prefix}KV_REST_API_TOKEN`]; }
}
if (!url || !token) throw new Error("No Redis credentials found in the environment.");

async function pipeline(commands) {
  const response = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!response.ok) throw new Error(`Redis read failed (${response.status})`);
  return (await response.json()).map((item) => item.result);
}

const [year, mon] = month.split("-").map(Number);
const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
const days = Array.from({ length: daysInMonth }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
const results = await pipeline([
  ["GET", `fun:spend:month:${month}`],
  ["HGETALL", `fun:spend:detail:${month}`],
  ...days.map((day) => ["GET", `fun:spend:day:${day}`]),
]);
const [monthMicroRaw, detailFlat, ...dayValues] = results;

const usd = (micro) => `$${(micro / 1e6).toFixed(6)}`;
const monthMicro = Number(monthMicroRaw ?? 0);

console.log(`F.U.N AI spend, ${month} (UTC), metered`);
console.log("=".repeat(48));
console.log(`Month total: ${usd(monthMicro)}  (~$${(monthMicro / 1e6).toFixed(2)})`);

console.log("\nBy day:");
let dayTotal = 0;
days.forEach((day, i) => {
  const micro = Number(dayValues[i] ?? 0);
  dayTotal += micro;
  if (micro) console.log(`  ${day}  ${usd(micro)}`);
});
if (!dayTotal) console.log("  (no metered spend yet)");

const detail = {};
for (let i = 0; i < (detailFlat ?? []).length; i += 2) detail[detailFlat[i]] = Number(detailFlat[i + 1]);
const rows = {};
const unpriced = [];
for (const [field, value] of Object.entries(detail)) {
  if (field.startsWith("unpriced:")) { unpriced.push(`${field.slice(9)} x${value}`); continue; }
  const parts = field.split(":");
  const metric = parts.pop();
  const key = parts.join(":");
  (rows[key] ??= {})[metric] = value;
}
console.log("\nBy provider : model : purpose");
for (const [key, row] of Object.entries(rows).sort()) {
  console.log(`  ${key.padEnd(40)} calls=${row.calls ?? 0} in=${row.input ?? 0} cached=${row.cached ?? 0} out=${row.output ?? 0}  ${usd(row.microUsd ?? 0)}`);
}
if (unpriced.length) console.log(`\nWARNING: unpriced models (charged at the highest known rate): ${unpriced.join(", ")}`);
if (dayTotal !== monthMicro) console.log(`\nNote: day keys sum to ${usd(dayTotal)} (day keys expire after 40 days).`);
