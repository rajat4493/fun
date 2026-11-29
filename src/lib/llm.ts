import { RawRecommendation } from "@/lib/types";
import { recordLlmUsage } from "@/lib/spend-meter";
import { extractJson, uniqueValues, withTimeout } from "@/lib/recommendation-utils";

const ANTHROPIC_TIMEOUT_MS = 25000;
// Measured real-world 3-pick generation time is 15-23s (p95), right at or over the old 15000ms
// ceiling — meaning a request that would have succeeded at 18s was being cut off and forced into
// a full retry (another 15-25s), turning a ~18s wait into a 30-44s one. Raised to give the first
// attempt a fair chance to actually finish instead of paying for two calls when one would do.
const FALLBACK_LLM_TIMEOUT_MS = 25000;
const LLM_MAX_OUTPUT_TOKENS = 3000;
const INTENT_TIMEOUT_MS = 3500;
const INTENT_MAX_OUTPUT_TOKENS = 700;

// Providers allocate/reserve generation budget roughly proportional to max_tokens, so a 1-pick
// request paying the same 3000-token ceiling as a 3-pick request wastes allocation it never uses.
// Scaled by count, capped at the original constant so the already-proven 3-pick path (count=3)
// gets exactly LLM_MAX_OUTPUT_TOKENS, unchanged from before this existed.
const LLM_TOKENS_PER_PICK = 1000;
// Tested lowering this (800 -> 400) on the theory that providers scale generation latency with
// max_tokens. Measured result directly disproved it: 6-prompt A/B showed the smaller budget was
// *slower* on average (recMs 6174ms vs 4459ms baseline), not faster. Left at the original value —
// real measurement over an unverified theory, same principle already applied to the self-mode
// parallel-intent experiment this session.
const LLM_CORE_TOKENS_PER_PICK = 800;
const LLM_TOKENS_BASE_OVERHEAD = 200;
function outputTokenBudget(count: number, includeDiscovery = true): number {
  const perPick = includeDiscovery ? LLM_TOKENS_PER_PICK : LLM_CORE_TOKENS_PER_PICK;
  return Math.min(LLM_MAX_OUTPUT_TOKENS, LLM_TOKENS_BASE_OVERHEAD + perPick * count);
}

// Reasoning-tier OpenAI models (gpt-6 family, o-series) reject `temperature` with a 400 and think
// before answering unless told not to. "none" skips the thinking step, which a latency-bound pick
// needs; OPENAI_REASONING_EFFORT overrides it for measurement. Older models keep temperature.
function openAISamplingParams(model: string, temperature: number) {
  if (/^(gpt-6|o\d)/.test(model)) {
    return { reasoning: { effort: process.env.OPENAI_REASONING_EFFORT || "none" } };
  }
  return { temperature };
}

// Primary/fallback chosen by scripts/model-bakeoff.mjs (2026-11-22, 42 live requests each):
// gpt-6-luna p50 6.5s vs gpt-4o-mini 8.7s, intent-timeout failover 1/42 vs 17/42.
// gpt-4o-mini is retired by OpenAI on 2027-01-14, so it is no longer a default anywhere.
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";
// Claude 5-generation models reject `temperature` ("deprecated for this model"); older Claude
// models still accept it. Same principle as openAISamplingParams.
function anthropicModel(): string {
  return process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";
}
// Claude Haiku 5.5 thinks before answering by default (adaptive, effort medium). A pick is a
// latency-bound single call, so thinking is switched off there, matching gpt-6-luna's effort "none".
function anthropicSamplingParams(model: string, temperature: number) {
  if (!/^claude-[a-z]+-([5-9]|\d{2})/.test(model)) return { temperature };
  return /^claude-haiku-5/.test(model) ? { thinking: { type: "disabled" } } : {};
}

// Anthropic structured outputs reject numeric, string-length and complex array constraints
// (minItems/maxItems etc.); the recommendation count is still checked after parsing.
const ANTHROPIC_UNSUPPORTED_SCHEMA_KEYS = new Set(["minItems", "maxItems", "minimum", "maximum", "multipleOf", "minLength", "maxLength", "pattern"]);
function anthropicSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(anthropicSchema);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema as Record<string, unknown>)
      .filter(([key]) => !ANTHROPIC_UNSUPPORTED_SCHEMA_KEYS.has(key))
      .map(([key, value]) => [key, anthropicSchema(value)]),
  );
}

function anthropicText(data: AnthropicResponse): string {
  return data.content?.filter((block) => block.type === "text").map((block) => block.text).join("\n") ?? "";
}

function openAIModelChain(): string[] {
  return uniqueValues([process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL, process.env.OPENAI_FALLBACK_MODEL || "gpt-5.4-nano"]);
}

// Reads the whole body inside the caller's withTimeout window. withTimeout clears its timer as
// soon as the factory resolves, and a bare fetch() resolves on response *headers* — so a provider
// that sent headers and then stalled mid-body left the later response.json() waiting with no
// timeout at all, holding the request open until the platform killed the function.
async function bufferedFetch(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  const body = await response.arrayBuffer();
  const bodyless = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(bodyless ? null : body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

type AnthropicTextBlock = {
  type: "text";
  text: string;
};

type AnthropicResponse = {
  content?: AnthropicTextBlock[];
  stop_reason?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
};

type OpenAIResponse = {
  id?: string;
  status?: "completed" | "failed" | "incomplete" | "in_progress" | "queued";
  error?: {
    code?: string;
    message?: string;
  } | null;
  incomplete_details?: {
    reason?: string;
  } | null;
  output_text?: string;
  output?: Array<{
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
  usage?: {
    input_tokens?: number;
    input_tokens_details?: {
      cached_tokens?: number;
    };
    output_tokens?: number;
    total_tokens?: number;
  };
};

function logOpenAICacheUsage(label: string, data: OpenAIResponse): void {
  if (process.env.FUN_DEBUG_TRACES !== "1" || !data.usage) return;
  console.log(
    `[FUN OpenAI usage] ${label} input=${data.usage.input_tokens ?? 0} ` +
    `cached=${data.usage.input_tokens_details?.cached_tokens ?? 0} ` +
    `output=${data.usage.output_tokens ?? 0} total=${data.usage.total_tokens ?? 0}`,
  );
}

function openAIResponseError(data: OpenAIResponse, requestId?: string | null): Error | null {
  if (!data.status || data.status === "completed") return null;
  const detail = data.error?.message ?? data.incomplete_details?.reason ?? "No completion reason supplied";
  const identifiers = [
    data.id ? `response=${data.id}` : "",
    requestId ? `request=${requestId}` : "",
  ].filter(Boolean).join(", ");
  return new Error(`OpenAI response ${data.status}: ${detail}${identifiers ? ` (${identifiers})` : ""}`);
}

async function openAIHttpError(response: Response, model: string): Promise<Error> {
  const requestId = response.headers.get("x-request-id");
  let detail = "";
  try {
    const body = await response.json() as { error?: { message?: string; code?: string } };
    detail = body.error?.message ?? body.error?.code ?? "";
  } catch {
    // Status and request id still identify the failure when the body is not JSON.
  }
  return new Error(
    `OpenAI ${model} failed with ${response.status}${detail ? `: ${detail}` : ""}${requestId ? ` (request=${requestId})` : ""}`,
  );
}

// Standard OpenAI-compatible chat completions response.
// Supported by Groq, Mistral, Together AI, Ollama, LM Studio, Fireworks, Perplexity,
// Google Gemini (via compat layer), and any other OpenAI-compatible provider.
type ChatCompletionsResponse = {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

// Metered as soon as a response body arrives, before any validation: the provider bills a
// response we later reject just the same.
function meterOpenAI(model: string, purpose: "recommend" | "intent", data: OpenAIResponse): void {
  recordLlmUsage({
    provider: "openai",
    model,
    purpose,
    inputTokens: data.usage?.input_tokens ?? 0,
    cachedTokens: data.usage?.input_tokens_details?.cached_tokens ?? 0,
    outputTokens: data.usage?.output_tokens ?? 0,
  });
}

function meterAnthropic(purpose: "recommend" | "intent", data: AnthropicResponse): void {
  // Anthropic's input_tokens excludes cache reads/writes; normalize to "input includes cached".
  const cached = data.usage?.cache_read_input_tokens ?? 0;
  recordLlmUsage({
    provider: "anthropic",
    model: anthropicModel(),
    purpose,
    inputTokens: (data.usage?.input_tokens ?? 0) + cached + (data.usage?.cache_creation_input_tokens ?? 0),
    cachedTokens: cached,
    outputTokens: data.usage?.output_tokens ?? 0,
  });
}

function meterGeneric(purpose: "recommend" | "intent", data: ChatCompletionsResponse): void {
  recordLlmUsage({
    provider: "generic",
    model: process.env.LLM_MODEL ?? "generic",
    purpose,
    inputTokens: data.usage?.prompt_tokens ?? 0,
    cachedTokens: 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
  });
}

function parseRecommendationJson(text: string): RawRecommendation[] {
  const parsed = JSON.parse(extractJson(text)) as unknown;
  if (Array.isArray(parsed)) return hydrateRecommendationDefaults(parsed as RawRecommendation[]);
  if (parsed && typeof parsed === "object") {
    const wrapped = Object.values(parsed).find(Array.isArray);
    if (wrapped) return hydrateRecommendationDefaults(wrapped as RawRecommendation[]);
  }
  return hydrateRecommendationDefaults([parsed as RawRecommendation]);
}

function hydrateRecommendationDefaults(batch: RawRecommendation[]): RawRecommendation[] {
  return batch.map((recommendation) => ({
    ...recommendation,
    hiddenLayer: recommendation.hiddenLayer ?? {
      headline: "",
      insight: "",
      classyJab: "",
    },
    hiddenTitles: recommendation.hiddenTitles ?? [],
    alternatives: recommendation.alternatives ?? [],
  }));
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(extractJson(text)) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
}

// Generic OpenAI-compatible provider — reads LLM_BASE_URL, LLM_API_KEY, LLM_MODEL.
// Set these to use Groq, Mistral, Together AI, Ollama, Fireworks, Perplexity, Gemini, etc.
export async function recommendWithGenericLLM(
  prompt: string,
  temperature = 0.85,
  count = 3,
  includeDiscovery = true,
  timeoutMs = FALLBACK_LLM_TIMEOUT_MS,
): Promise<RawRecommendation[]> {
  const baseUrl = process.env.LLM_BASE_URL;
  const apiKey = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL;
  if (!baseUrl || !apiKey || !model) throw new Error("Missing LLM_BASE_URL, LLM_API_KEY, or LLM_MODEL");

  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const response = await withTimeout(
    (signal) => bufferedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: outputTokenBudget(count, includeDiscovery),
        messages: [{ role: "user", content: prompt }],
      }),
      signal,
    }),
    timeoutMs,
    `Generic LLM (${model})`,
  );

  if (!response.ok) throw new Error(`Generic LLM (${model}) failed with ${response.status}`);
  const data = (await response.json()) as ChatCompletionsResponse;
  meterGeneric("recommend", data);
  const text = data.choices?.[0]?.message?.content ?? "";
  return parseRecommendationJson(text);
}

export async function interpretIntentWithGenericLLM(prompt: string): Promise<Record<string, unknown>> {
  const baseUrl = process.env.LLM_BASE_URL;
  const apiKey = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL;
  if (!baseUrl || !apiKey || !model) throw new Error("Missing LLM_BASE_URL, LLM_API_KEY, or LLM_MODEL");

  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const response = await withTimeout(
    (signal) => bufferedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: INTENT_MAX_OUTPUT_TOKENS,
        messages: [{ role: "user", content: prompt }],
      }),
      signal,
    }),
    INTENT_TIMEOUT_MS,
    `Generic intent LLM (${model})`,
  );

  if (!response.ok) throw new Error(`Generic intent LLM (${model}) failed with ${response.status}`);
  const data = (await response.json()) as ChatCompletionsResponse;
  meterGeneric("intent", data);
  return parseJsonObject(data.choices?.[0]?.message?.content ?? "");
}

export async function recommendWithAnthropic(
  prompt: string,
  temperature = 0.85,
  count = 3,
  includeDiscovery = true,
  timeoutMs = ANTHROPIC_TIMEOUT_MS,
): Promise<RawRecommendation[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("Missing ANTHROPIC_API_KEY");

  const response = await withTimeout(
    (signal) => bufferedFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: anthropicModel(),
        // The budget was tuned on OpenAI output. Claude writes the same schema in more tokens and
        // hit the 1-pick 1000-token cap mid-JSON in the 2026-11-22 bake-off, so it gets 2x room.
        max_tokens: outputTokenBudget(count, includeDiscovery) * 2,
        ...anthropicSamplingParams(anthropicModel(), temperature),
        // Constrained decoding, same as the OpenAI path: malformed JSON was discarding every Claude
        // answer and dropping the request to the local fallback list.
        output_config: {
          format: { type: "json_schema", schema: anthropicSchema(recommendationBatchSchema(count, includeDiscovery)) },
        },
        messages: [{ role: "user", content: prompt }],
      }),
      signal,
    }),
    timeoutMs,
    "Anthropic",
  );

  if (!response.ok) throw new Error(`Anthropic failed with ${response.status}`);
  const data = (await response.json()) as AnthropicResponse;
  meterAnthropic("recommend", data);
  // A cut-off answer is invalid JSON even under structured outputs; name the real cause.
  if (data.stop_reason === "max_tokens" || data.stop_reason === "refusal") {
    throw new Error(`Anthropic stopped early (${data.stop_reason}, ${data.usage?.output_tokens ?? "?"} output tokens)`);
  }
  const text = anthropicText(data);
  return parseRecommendationJson(text);
}

export async function interpretIntentWithAnthropic(prompt: string): Promise<Record<string, unknown>> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("Missing ANTHROPIC_API_KEY");

  const response = await withTimeout(
    (signal) => bufferedFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: anthropicModel(),
        max_tokens: INTENT_MAX_OUTPUT_TOKENS,
        ...anthropicSamplingParams(anthropicModel(), 0.1),
        messages: [{ role: "user", content: prompt }],
      }),
      signal,
    }),
    INTENT_TIMEOUT_MS,
    "Anthropic intent",
  );

  if (!response.ok) throw new Error(`Anthropic intent failed with ${response.status}`);
  const data = (await response.json()) as AnthropicResponse;
  meterAnthropic("intent", data);
  const text = anthropicText(data);
  return parseJsonObject(text);
}

function openAIText(data: OpenAIResponse): string {
  if (data.output_text) return data.output_text;
  return data.output
    ?.flatMap((item) => item.content ?? [])
    .map((content) => content.text ?? "")
    .join("\n") ?? "";
}

// OpenAI Structured Outputs (strict mode) — the model provider uses constrained decoding so the
// response is guaranteed to match this shape exactly; malformed/truncated JSON becomes structurally
// impossible rather than something we catch after the fact. This targets a real, observed failure
// mode ("Expected double-quoted property name in JSON at position 1373") — though it only fixes
// *structural* validity, not *semantic* correctness (a schema-valid response can still declare the
// wrong format/genre), so the trust layer's content checks remain necessary and unchanged.
// Strict mode requires every property listed in "required" (no true-optional fields — arrays that
// are conceptually optional are just allowed to be empty) and "additionalProperties": false on
// every object, including nested ones.
const PARSED_INTENT_SCHEMA = {
  type: "object",
  properties: {
    primary: { type: "string", enum: ["scare", "cry", "comedy", "thriller", "romance", "weird", "comfort", "gore", "drama", "discovery", "unknown"] },
    secondary: { type: "array", items: { type: "string" } },
    hardAvoids: { type: "array", items: { type: "string" } },
    softAvoids: { type: "array", items: { type: "string" } },
    format: { type: "string", enum: ["film", "series", "episode", "any"] },
    language: { type: "string" },
    situation: { type: "array", items: { type: "string" } },
    intensity: { type: "string", enum: ["safe", "curious", "bold", "unhinged"] },
    ambiguity: { type: "string" },
  },
  required: ["primary", "secondary", "hardAvoids", "softAvoids", "format", "language", "situation", "intensity", "ambiguity"],
  additionalProperties: false,
};

const RECOMMENDATION_ITEM_SCHEMA = {
  type: "object",
  properties: {
    parsedIntent: PARSED_INTENT_SCHEMA,
    title: { type: "string" },
    year: { type: "string" },
    format: { type: "string", enum: ["Film", "Series", "Episode", "Documentary", "Unknown"] },
    runtime: { type: "string" },
    vibe: { type: "string" },
    contentCategory: { type: "array", items: { type: "string" } },
    emotionalEffect: { type: "array", items: { type: "string" } },
    confidence: { type: "number" },
    oneLine: { type: "string" },
    whyItFits: { type: "array", items: { type: "string" } },
    whereToWatch: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["unverified"] },
        primary: { type: "string" },
        note: { type: "string" },
      },
      required: ["status", "primary", "note"],
      additionalProperties: false,
    },
    hiddenLayer: {
      type: "object",
      properties: {
        headline: { type: "string" },
        insight: { type: "string" },
        classyJab: { type: "string" },
      },
      required: ["headline", "insight", "classyJab"],
      additionalProperties: false,
    },
    hiddenTitles: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          year: { type: "string" },
        },
        required: ["title", "year"],
        additionalProperties: false,
      },
    },
    alternatives: { type: "array", items: { type: "string" } },
  },
  required: ["parsedIntent", "title", "year", "format", "runtime", "vibe", "contentCategory", "emotionalEffect", "confidence", "oneLine", "whyItFits", "whereToWatch", "hiddenLayer", "hiddenTitles", "alternatives"],
  additionalProperties: false,
};

const CORE_RECOMMENDATION_KEYS = [
  "parsedIntent",
  "title",
  "year",
  "format",
  "runtime",
  "vibe",
  "contentCategory",
  "emotionalEffect",
  "confidence",
  "oneLine",
  "whyItFits",
  "whereToWatch",
] as const;

const CORE_RECOMMENDATION_ITEM_SCHEMA = {
  ...RECOMMENDATION_ITEM_SCHEMA,
  properties: Object.fromEntries(
    CORE_RECOMMENDATION_KEYS.map((key) => [key, RECOMMENDATION_ITEM_SCHEMA.properties[key]]),
  ),
  required: [...CORE_RECOMMENDATION_KEYS],
};

function recommendationBatchSchema(count: number, includeDiscovery = true) {
  return {
    type: "object",
    properties: {
      recommendations: {
        type: "array",
        minItems: count,
        maxItems: count,
        items: includeDiscovery ? RECOMMENDATION_ITEM_SCHEMA : CORE_RECOMMENDATION_ITEM_SCHEMA,
      },
    },
    required: ["recommendations"],
    additionalProperties: false,
  };
}

export async function recommendWithOpenAI(
  prompt: string,
  temperature = 0.85,
  count = 3,
  includeDiscovery = true,
  timeoutMs = FALLBACK_LLM_TIMEOUT_MS,
): Promise<RawRecommendation[]> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Missing OPENAI_API_KEY");

  let lastError: unknown;
  const started = Date.now();
  const models = openAIModelChain();
  for (const model of models) {
    const remainingMs = timeoutMs - (Date.now() - started);
    if (remainingMs < 1000) break;
    try {
      const response = await withTimeout(
        (signal) => bufferedFetch("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            input: prompt,
            prompt_cache_key: includeDiscovery
              ? "fun-recommend-full-v1"
              : "fun-recommend-core-v1",
            ...openAISamplingParams(model, temperature),
            max_output_tokens: outputTokenBudget(count, includeDiscovery),
            text: {
              format: {
                type: "json_schema",
                name: "fun_recommendations",
                schema: recommendationBatchSchema(count, includeDiscovery),
                strict: true,
              },
            },
          }),
          signal,
        }),
        remainingMs,
        `OpenAI ${model}`,
      );

      if (!response.ok) throw await openAIHttpError(response, model);
      const data = (await response.json()) as OpenAIResponse;
      meterOpenAI(model, "recommend", data);
      logOpenAICacheUsage(`recommend:${model}`, data);
      const responseError = openAIResponseError(data, response.headers.get("x-request-id"));
      if (responseError) throw responseError;
      const text = openAIText(data);
      if (!text) {
        throw new Error(
          `OpenAI ${model} completed without output text${data.id ? ` (response=${data.id})` : ""}`,
        );
      }
      return parseRecommendationJson(text);
    } catch (error) {
      lastError = error;
      console.warn(`OpenAI ${model} failed:`, error instanceof Error ? error.message : String(error));
    }
  }

  throw lastError ?? new Error("OpenAI recommendation failed.");
}

export async function interpretIntentWithOpenAI(prompt: string): Promise<Record<string, unknown>> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Missing OPENAI_API_KEY");

  let lastError: unknown;
  const started = Date.now();
  for (const model of openAIModelChain()) {
    const remainingMs = INTENT_TIMEOUT_MS - (Date.now() - started);
    if (remainingMs < 500) break;
    try {
      const response = await withTimeout(
        (signal) => bufferedFetch("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            input: prompt,
            prompt_cache_key: "fun-intent-v1",
            ...openAISamplingParams(model, 0.1),
            max_output_tokens: INTENT_MAX_OUTPUT_TOKENS,
          }),
          signal,
        }),
        remainingMs,
        `OpenAI intent ${model}`,
      );

      if (!response.ok) throw await openAIHttpError(response, `intent ${model}`);
      const data = (await response.json()) as OpenAIResponse;
      meterOpenAI(model, "intent", data);
      logOpenAICacheUsage(`intent:${model}`, data);
      const responseError = openAIResponseError(data, response.headers.get("x-request-id"));
      if (responseError) throw responseError;
      const text = openAIText(data);
      if (!text) {
        throw new Error(
          `OpenAI intent ${model} completed without output text${data.id ? ` (response=${data.id})` : ""}`,
        );
      }
      return parseJsonObject(text);
    } catch (error) {
      lastError = error;
      console.warn(`OpenAI intent ${model} failed:`, error instanceof Error ? error.message : String(error));
    }
  }

  throw lastError ?? new Error("OpenAI intent interpretation failed.");
}
