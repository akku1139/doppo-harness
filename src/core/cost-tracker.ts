import { finiteNonNegativeInt, type TurnUsage } from "./types.js";

export interface ModelPricing {
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
  isEstimated?: boolean;
}

export interface CostBreakdown {
  inputUsd: number;
  cachedInputUsd: number;
  outputUsd: number;
  totalUsd: number;
  totalJpy: number;
  cacheHitRate: number | null;
  knownPricing: boolean;
}

export const DEFAULT_USD_TO_JPY = 155;

const ZERO_PRICING: ModelPricing = {
  inputPerMillion: 0,
  cachedInputPerMillion: 0,
  outputPerMillion: 0,
};

/**
 * Fallback rates used when a model is not in the pricing table. The returned
 * breakdown still sets `knownPricing: false` so callers can flag it as a rough
 * estimate rather than silently showing $0.
 */
const UNKNOWN_MODEL_PRICING: ModelPricing = {
  inputPerMillion: 1,
  cachedInputPerMillion: 0.25,
  outputPerMillion: 5,
  isEstimated: true,
};

interface PricingEntry {
  match: string;
  pricing: ModelPricing;
}

/**
 * Prefix-matched pricing table (USD per 1M tokens). Entries are sorted by
 * match length at lookup time so more specific IDs (e.g. `gpt-4.1-mini`) win
 * over shorter prefixes (e.g. `gpt-4.1`).
 */
const PRICING_TABLE: PricingEntry[] = [
  // OpenAI
  {
    match: "gpt-5.4",
    pricing: {
      inputPerMillion: 2.5,
      cachedInputPerMillion: 0.25,
      outputPerMillion: 15,
      isEstimated: true,
    },
  },
  {
    match: "gpt-5",
    pricing: {
      inputPerMillion: 1.25,
      cachedInputPerMillion: 0.125,
      outputPerMillion: 10,
    },
  },
  {
    match: "gpt-4.1-mini",
    pricing: {
      inputPerMillion: 0.4,
      cachedInputPerMillion: 0.1,
      outputPerMillion: 1.6,
    },
  },
  {
    match: "gpt-4.1",
    pricing: {
      inputPerMillion: 2,
      cachedInputPerMillion: 0.5,
      outputPerMillion: 8,
    },
  },
  {
    match: "gpt-4o-mini",
    pricing: {
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0.075,
      outputPerMillion: 0.6,
    },
  },
  {
    match: "gpt-4o",
    pricing: {
      inputPerMillion: 2.5,
      cachedInputPerMillion: 1.25,
      outputPerMillion: 10,
    },
  },
  {
    match: "o3-mini",
    pricing: {
      inputPerMillion: 1.1,
      cachedInputPerMillion: 0.55,
      outputPerMillion: 4.4,
    },
  },
  {
    match: "o3",
    pricing: {
      inputPerMillion: 2,
      cachedInputPerMillion: 0.5,
      outputPerMillion: 8,
    },
  },
  {
    match: "o4-mini",
    pricing: {
      inputPerMillion: 1.1,
      cachedInputPerMillion: 0.275,
      outputPerMillion: 4.4,
    },
  },
  // Anthropic
  {
    match: "claude-opus-4",
    pricing: {
      inputPerMillion: 15,
      cachedInputPerMillion: 1.5,
      outputPerMillion: 75,
    },
  },
  {
    match: "claude-sonnet-4",
    pricing: {
      inputPerMillion: 3,
      cachedInputPerMillion: 0.3,
      outputPerMillion: 15,
    },
  },
  {
    match: "claude-haiku-4",
    pricing: {
      inputPerMillion: 1,
      cachedInputPerMillion: 0.1,
      outputPerMillion: 5,
    },
  },
  {
    match: "claude-3-5-sonnet",
    pricing: {
      inputPerMillion: 3,
      cachedInputPerMillion: 0.3,
      outputPerMillion: 15,
    },
  },
  {
    match: "claude-3-7-sonnet",
    pricing: {
      inputPerMillion: 3,
      cachedInputPerMillion: 0.3,
      outputPerMillion: 15,
    },
  },
  // Google Gemini
  {
    match: "gemini-2.5-pro",
    pricing: {
      inputPerMillion: 1.25,
      cachedInputPerMillion: 0.3125,
      outputPerMillion: 10,
    },
  },
  {
    match: "gemini-2.5-flash",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.075,
      outputPerMillion: 2.5,
    },
  },
  {
    match: "gemini-3",
    pricing: {
      inputPerMillion: 2,
      cachedInputPerMillion: 0.2,
      outputPerMillion: 12,
      isEstimated: true,
    },
  },
  // DeepSeek
  {
    match: "deepseek-v4",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.03,
      outputPerMillion: 1.2,
      isEstimated: true,
    },
  },
  {
    match: "deepseek-v3",
    pricing: {
      inputPerMillion: 0.28,
      cachedInputPerMillion: 0.028,
      outputPerMillion: 0.42,
    },
  },
  {
    match: "deepseek-chat",
    pricing: {
      inputPerMillion: 0.28,
      cachedInputPerMillion: 0.028,
      outputPerMillion: 0.42,
    },
  },
  {
    match: "deepseek-reasoner",
    pricing: {
      inputPerMillion: 0.28,
      cachedInputPerMillion: 0.028,
      outputPerMillion: 0.42,
    },
  },
  // xAI
  {
    match: "grok-3-mini",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.075,
      outputPerMillion: 0.5,
    },
  },
  {
    match: "grok-3",
    pricing: {
      inputPerMillion: 3,
      cachedInputPerMillion: 0.75,
      outputPerMillion: 15,
    },
  },
  {
    match: "grok-code-fast-1",
    pricing: {
      inputPerMillion: 0.2,
      cachedInputPerMillion: 0.02,
      outputPerMillion: 1.5,
    },
  },
  // Groq
  {
    match: "llama-3.3-70b-versatile",
    pricing: {
      inputPerMillion: 0.59,
      cachedInputPerMillion: 0.59,
      outputPerMillion: 0.79,
      isEstimated: true,
    },
  },
  {
    match: "qwen3-32b",
    pricing: {
      inputPerMillion: 0.29,
      cachedInputPerMillion: 0.29,
      outputPerMillion: 0.59,
      isEstimated: true,
    },
  },
  {
    match: "qwen3-coder",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.3,
      outputPerMillion: 0.9,
      isEstimated: true,
    },
  },
  {
    match: "gpt-oss-120b",
    pricing: {
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0.15,
      outputPerMillion: 0.75,
      isEstimated: true,
    },
  },
  // Mistral
  {
    match: "mistral-large",
    pricing: {
      inputPerMillion: 2,
      cachedInputPerMillion: 2,
      outputPerMillion: 6,
      isEstimated: true,
    },
  },
  {
    match: "codestral",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.3,
      outputPerMillion: 0.9,
      isEstimated: true,
    },
  },
  {
    match: "devstral-small",
    pricing: {
      inputPerMillion: 0.1,
      cachedInputPerMillion: 0.1,
      outputPerMillion: 0.3,
      isEstimated: true,
    },
  },
  // OpenCode Go / Z.AI / Moonshot / MiniMax / Qwen
  {
    match: "glm-5",
    pricing: {
      inputPerMillion: 1.4,
      cachedInputPerMillion: 0.26,
      outputPerMillion: 4.4,
      isEstimated: true,
    },
  },
  {
    match: "kimi-k3",
    pricing: {
      inputPerMillion: 0.6,
      cachedInputPerMillion: 0.1,
      outputPerMillion: 2.5,
      isEstimated: true,
    },
  },
  {
    match: "minimax-m4",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.03,
      outputPerMillion: 1.2,
      isEstimated: true,
    },
  },
  {
    match: "minimax-m3",
    pricing: {
      inputPerMillion: 0.3,
      cachedInputPerMillion: 0.03,
      outputPerMillion: 1.2,
      isEstimated: true,
    },
  },
  {
    match: "qwen4-max",
    pricing: {
      inputPerMillion: 1.2,
      cachedInputPerMillion: 0.12,
      outputPerMillion: 4.8,
      isEstimated: true,
    },
  },
  {
    match: "qwen3.8",
    pricing: {
      inputPerMillion: 0.5,
      cachedInputPerMillion: 0.05,
      outputPerMillion: 2.0,
      isEstimated: true,
    },
  },
  {
    match: "gpt-6",
    pricing: {
      inputPerMillion: 2.5,
      cachedInputPerMillion: 0.25,
      outputPerMillion: 15,
      isEstimated: true,
    },
  },
  {
    match: "grok-4",
    pricing: {
      inputPerMillion: 3,
      cachedInputPerMillion: 0.75,
      outputPerMillion: 15,
      isEstimated: true,
    },
  },
];

const LOCAL_MODEL_PATTERN = /(ollama|lmstudio|vllm|qwen|llama|phi|gemma)/i;
const LOCAL_PROVIDERS = new Set(["custom", "local", "ollama", "lmstudio", "vllm"]);

/**
 * Strips vendor prefixes such as `openai/`, `anthropic/`, `google/`, or
 * `deepseek-ai/` and lowercases the model id for matching.
 */
function normalizeModelId(model: string): string {
  if (typeof model !== "string") return "";
  let normalized = model.trim().toLowerCase();
  // Drop any leading vendor/org path segments (e.g. `qwen/qwen3...`).
  normalized = normalized.replace(/^(?:[^/]+\/)+/, "");
  // Ignore OpenRouter-style routing suffixes such as `:free` or `:nitro`.
  normalized = normalized.replace(/:[^/]+$/, "");
  return normalized;
}

function isLocalContext(model: string, normalized: string, provider?: string): boolean {
  const providerNorm = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const rawLower = typeof model === "string" ? model.trim().toLowerCase() : "";
  const providerIsLocal =
    LOCAL_PROVIDERS.has(providerNorm) ||
    /^(ollama|lmstudio|vllm)\//.test(rawLower);
  if (providerIsLocal && LOCAL_MODEL_PATTERN.test(normalized)) {
    return true;
  }
  // Explicit local runtime prefixes are always free regardless of provider.
  return /^(ollama|lmstudio|vllm)\//.test(rawLower);
}

export function lookupModelPricing(
  model: string,
  provider?: string,
): ModelPricing | null {
  if (typeof model !== "string") return null;
  const raw = model.trim();
  if (raw.length === 0) return null;

  // OpenRouter-style free routing (`:free`, and `-free` ids) must be detected
  // on the RAW id BEFORE `normalizeModelId` strips the `:free` suffix —
  // otherwise `vendor/model:free` would resolve to the paid model's entry.
  const rawLower = raw.toLowerCase();
  const isFreeRouting =
    rawLower.endsWith(":free") || rawLower.endsWith("-free");

  const normalized = normalizeModelId(model);
  if (normalized.length === 0) return null;

  if (isFreeRouting || isLocalContext(raw, normalized, provider)) {
    return { ...ZERO_PRICING };
  }

  const sorted = [...PRICING_TABLE].sort(
    (a, b) => b.match.length - a.match.length,
  );
  for (const entry of sorted) {
    if (normalized === entry.match || normalized.startsWith(entry.match)) {
      return { ...entry.pricing };
    }
  }

  return null;
}

export function calculateUsageCost(
  model: string,
  usage: TurnUsage,
  opts?: { provider?: string; usdToJpy?: number },
): CostBreakdown {
  const inputTokens = finiteNonNegativeInt(usage?.inputTokens);
  const outputTokens = finiteNonNegativeInt(usage?.outputTokens);

  const rawCached = usage?.cachedInputTokens;
  const cachedReported =
    typeof rawCached === "number" && Number.isFinite(rawCached);
  const cachedInputTokens = cachedReported ? finiteNonNegativeInt(rawCached) : 0;

  // Cached tokens are a subset of input tokens; clamp so stale/broken provider
  // counters can never produce negative uncached usage or a hit rate > 1.
  const effectiveCached = Math.min(cachedInputTokens, inputTokens);
  const uncachedInputTokens = Math.max(0, inputTokens - effectiveCached);

  const cacheHitRate =
    inputTokens === 0 || !cachedReported
      ? null
      : Math.min(1, Math.max(0, effectiveCached / inputTokens));

  const lookedUp = lookupModelPricing(model, opts?.provider);
  const knownPricing = lookedUp !== null;
  const pricing = lookedUp ?? UNKNOWN_MODEL_PRICING;

  const inputUsd = (uncachedInputTokens / 1_000_000) * pricing.inputPerMillion;
  const cachedInputUsd =
    (effectiveCached / 1_000_000) * pricing.cachedInputPerMillion;
  const outputUsd = (outputTokens / 1_000_000) * pricing.outputPerMillion;
  const totalUsd = inputUsd + cachedInputUsd + outputUsd;

  const rawRate = opts?.usdToJpy;
  const usdToJpy =
    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0
      ? rawRate
      : DEFAULT_USD_TO_JPY;
  const totalJpy = totalUsd * usdToJpy;

  return {
    inputUsd,
    cachedInputUsd,
    outputUsd,
    totalUsd,
    totalJpy,
    cacheHitRate,
    knownPricing,
  };
}

export function formatUsd(usd: number): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) {
    return "$0.00";
  }
  if (usd >= 1) {
    return `$${usd.toFixed(2)}`;
  }
  const four = usd.toFixed(4);
  if (four !== "0.0000") {
    return `$${four}`;
  }
  const six = usd.toFixed(6);
  if (six !== "0.000000") {
    return `$${six}`;
  }
  return `$${usd.toFixed(8)}`;
}

export function formatJpy(jpy: number): string {
  if (typeof jpy !== "number" || !Number.isFinite(jpy) || jpy <= 0) {
    return "¥0";
  }
  if (jpy >= 1) {
    return `¥${Math.round(jpy)}`;
  }
  const two = jpy.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  if (two !== "0") {
    return `¥${two}`;
  }
  const four = jpy.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  if (four !== "0") {
    return `¥${four}`;
  }
  return "¥0";
}
