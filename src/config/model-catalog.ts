import { z } from "zod";

/**
 * Reasoning effort levels exposed by the UI/API. Not every provider/model
 * accepts every level (or any at all), which is what the per-model
 * `supportedEfforts` list encodes.
 */
export const EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningEffort = (typeof EFFORTS)[number];
export const ReasoningEffortSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === "string" && (EFFORTS as readonly string[]).includes(value)
  );
}

export interface ModelPreset {
  id: string;
  label: string;
  contextWindow?: number;
  supportsReasoning: boolean;
  /** Selectable efforts. `[]` means the model has no effort control. */
  supportedEfforts: ReasoningEffort[];
  capabilities: string[];
}

export interface LocalPreset {
  id: string;
  label: string;
  endpoint: string;
}

export interface ProviderPreset {
  id: string;
  label: string;
  /** Whether the provider is a hosted cloud API or runs locally. */
  kind: "cloud" | "local";
  /** Optional human-readable summary for the provider picker. */
  description?: string;
  /** Base URL used when the provider is applied via /api/models/apply. */
  defaultEndpoint: string;
  /**
   * How an effort is sent on this transport. All providers here speak the
   * OpenAI-compatible protocol, so `openai` maps to
   * `providerOptions.openaiCompatible.reasoningEffort` (request `reasoning_effort`).
   * `none` means never send an effort parameter (safest for unknown gateways).
   */
  reasoningStyle: "openai" | "none";
  models: ModelPreset[];
  allowCustomModel: boolean;
  /** Capabilities for a free-form model id that is not in `models`. */
  fallbackModel?: ModelPreset;
  /** Local runtime shortcuts offered for the `custom` provider. */
  localPresets?: LocalPreset[];
}

const NO_REASONING: Omit<ModelPreset, "id" | "label"> = {
  supportsReasoning: false,
  supportedEfforts: [],
  capabilities: ["chat", "tools"],
};

function preset(
  id: string,
  label: string,
  opts: Partial<ModelPreset> = {},
): ModelPreset {
  // Clone the shared defaults so mutating one preset's arrays (e.g. a catalog
  // consumer) can never leak into every other preset.
  return {
    ...NO_REASONING,
    capabilities: [...NO_REASONING.capabilities],
    supportedEfforts: [...NO_REASONING.supportedEfforts],
    id,
    label,
    ...opts,
  };
}

function reasoningPreset(
  id: string,
  label: string,
  supportedEfforts: ReasoningEffort[],
  opts: Partial<ModelPreset> = {},
): ModelPreset {
  return {
    ...NO_REASONING,
    id,
    label,
    ...opts,
    supportsReasoning: true,
    supportedEfforts: [
      "none",
      ...supportedEfforts.filter((e, i) => e !== "none" && supportedEfforts.indexOf(e) === i),
    ],
    // Respect an explicit capability list; otherwise advertise reasoning.
    capabilities: opts.capabilities ?? [...NO_REASONING.capabilities, "reasoning"],
  };
}

export const PROVIDERS: ProviderPreset[] = [
  {
    id: "openai-compatible",
    label: "OpenAI",
    kind: "cloud",
    description: "OpenAI 公式 API",
    defaultEndpoint: "https://api.openai.com/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      preset("gpt-4.1-mini", "GPT-4.1 mini", {
        contextWindow: 1_000_000,
        capabilities: ["chat", "tools", "vision"],
      }),
      preset("gpt-4.1", "GPT-4.1", {
        contextWindow: 1_000_000,
        capabilities: ["chat", "tools", "vision"],
      }),
      reasoningPreset("gpt-5", "GPT-5", ["low", "medium", "high"], {
        contextWindow: 400_000,
      }),
      reasoningPreset("o3", "o3", ["low", "medium", "high"], {
        contextWindow: 200_000,
      }),
      reasoningPreset("o4-mini", "o4-mini", ["low", "medium", "high"], {
        contextWindow: 200_000,
      }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "commandcode",
    label: "Command Code",
    kind: "cloud",
    description: "Command Code ゲートウェイ（DeepSeek 系は medium 非対応）",
    defaultEndpoint: "https://api.commandcode.ai/provider/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      // DeepSeek 系は medium を受け付けないため supportedEfforts から除外する。
      reasoningPreset("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", [
        "low",
        "high",
        "max",
      ]),
      reasoningPreset(
        "deepseek/deepseek-v4.1-flash-fast",
        "DeepSeek V4.1 Flash Fast",
        ["low", "high", "max"],
      ),
      reasoningPreset("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro", [
        "low",
        "high",
        "max",
      ]),
      reasoningPreset(
        "anthropic/claude-opus-4-7",
        "Claude Opus 4.7",
        ["low", "high", "xhigh", "max"],
        { contextWindow: 200_000 },
      ),
      reasoningPreset("openai/gpt-5", "GPT-5", [
        "low",
        "medium",
        "high",
        "xhigh",
      ]),
    ],
    // Free-form ids also must not advertise `medium`.
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "high",
      "max",
    ]),
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "cloud",
    defaultEndpoint: "https://api.deepseek.com/v1",
    reasoningStyle: "none",
    allowCustomModel: true,
    models: [
      preset("deepseek-chat", "DeepSeek Chat", { contextWindow: 128_000 }),
      // Reasoning is always on for the reasoner; no `reasoning_effort` knob.
      preset("deepseek-reasoner", "DeepSeek Reasoner", {
        contextWindow: 128_000,
        supportsReasoning: true,
        supportedEfforts: [],
        capabilities: ["chat", "reasoning"],
      }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "cloud",
    defaultEndpoint: "https://openrouter.ai/api/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      preset("openai/gpt-4.1-mini", "openai/gpt-4.1-mini", {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("anthropic/claude-3.7-sonnet", "Claude 3.7 Sonnet", [
        "low",
        "medium",
        "high",
      ], { contextWindow: 200_000, capabilities: ["chat", "tools", "reasoning"] }),
      reasoningPreset("google/gemini-2.5-pro", "Gemini 2.5 Pro", [
        "low",
        "medium",
        "high",
        "xhigh",
      ], { contextWindow: 1_000_000 }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
      "xhigh",
    ]),
  },
  {
    id: "gemini",
    label: "Google Gemini",
    kind: "cloud",
    defaultEndpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("gemini-2.5-pro", "Gemini 2.5 Pro", [
        "low",
        "medium",
        "high",
        "xhigh",
      ], { contextWindow: 1_000_000 }),
      reasoningPreset("gemini-2.5-flash", "Gemini 2.5 Flash", [
        "low",
        "medium",
        "high",
      ], { contextWindow: 1_000_000 }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "anthropic-compatible",
    label: "Anthropic",
    kind: "cloud",
    defaultEndpoint: "https://api.anthropic.com/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("claude-sonnet-4-5", "Claude Sonnet 4.5", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("claude-opus-4-5", "Claude Opus 4.5", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("claude-sonnet-4", "Claude Sonnet 4", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("claude-opus-4", "Claude Opus 4", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000 }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    kind: "cloud",
    defaultEndpoint: "https://api.x.ai/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      // Grok 3 系は medium を受け付けない。
      reasoningPreset("grok-3", "Grok 3", ["low", "high"], {
        contextWindow: 131_072,
      }),
      reasoningPreset("grok-3-mini", "Grok 3 mini", ["low", "high"], {
        contextWindow: 131_072,
      }),
      preset("grok-code-fast-1", "Grok Code Fast 1", {
        contextWindow: 131_072,
      }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "high",
    ]),
  },
  {
    id: "groq",
    label: "Groq",
    kind: "cloud",
    defaultEndpoint: "https://api.groq.com/openai/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      preset("llama-3.3-70b-versatile", "Llama 3.3 70B Versatile", {
        contextWindow: 128_000,
      }),
      reasoningPreset("qwen/qwen3-32b", "Qwen3 32B", ["low", "high"]),
      reasoningPreset("openai/gpt-oss-120b", "GPT-OSS 120B", [
        "low",
        "medium",
        "high",
      ]),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
    ]),
  },
  {
    id: "mistral",
    label: "Mistral",
    kind: "cloud",
    defaultEndpoint: "https://api.mistral.ai/v1",
    reasoningStyle: "none",
    allowCustomModel: true,
    models: [
      preset("devstral-small-latest", "Devstral Small", {
        contextWindow: 128_000,
      }),
      preset("codestral-latest", "Codestral", { contextWindow: 256_000 }),
      preset("mistral-large-latest", "Mistral Large", {
        contextWindow: 128_000,
      }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "together",
    label: "Together AI",
    kind: "cloud",
    defaultEndpoint: "https://api.together.xyz/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      preset("deepseek-ai/DeepSeek-V3", "DeepSeek V3", {
        contextWindow: 128_000,
      }),
      preset("Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "Qwen3 Coder 480B", {
        contextWindow: 256_000,
      }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "custom",
    label: "Local / Custom",
    kind: "local",
    description: "ローカルランタイムまたは独自の OpenAI 互換エンドポイント",
    defaultEndpoint: "",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [],
    // The user owns this endpoint, so expose the full effort range for it.
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
      "xhigh",
    ]),
    localPresets: [
      { id: "ollama", label: "Ollama", endpoint: "http://127.0.0.1:11434/v1" },
      { id: "lmstudio", label: "LM Studio", endpoint: "http://127.0.0.1:1234/v1" },
      { id: "vllm", label: "vLLM", endpoint: "http://127.0.0.1:8000/v1" },
    ],
  },
];

export function getProvider(id: string): ProviderPreset | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function isProviderId(id: string): boolean {
  return getProvider(id) !== undefined;
}

/**
 * Resolves the provider that actually determines reasoning capabilities. The
 * `custom` provider lets the user borrow another provider's capabilities via
 * `compatProviderId` (e.g. a custom endpoint that proxies Command Code).
 */
function effectiveProvider(
  providerId: string,
  compatProviderId?: string,
): ProviderPreset | undefined {
  if (
    providerId === "custom" &&
    compatProviderId !== undefined &&
    compatProviderId !== "custom" &&
    isProviderId(compatProviderId)
  ) {
    return getProvider(compatProviderId);
  }
  return getProvider(providerId);
}

function modelForProvider(
  provider: ProviderPreset,
  modelId: string,
): ModelPreset | undefined {
  const exact = provider.models.find((m) => m.id === modelId);
  if (exact) return exact;
  if (provider.allowCustomModel) return provider.fallbackModel;
  return undefined;
}

export function getModelPreset(
  providerId: string,
  modelId: string,
): ModelPreset | undefined {
  const provider = getProvider(providerId);
  if (!provider) return undefined;
  return modelForProvider(provider, modelId);
}

/** Selectable efforts for the provider/model, including "none" when supported. */
export function supportedEffortsFor(
  providerId: string,
  modelId: string,
  compatProviderId?: string,
): ReasoningEffort[] {
  const provider = effectiveProvider(providerId, compatProviderId);
  if (!provider) return [];
  const model = modelForProvider(provider, modelId);
  if (!model) return [];
  return [...model.supportedEfforts];
}

/**
 * Clamps an effort to what the provider/model supports. Unknown or unsupported
 * levels become "none" so switching models never sends an invalid parameter.
 */
export function coerceEffort(
  providerId: string,
  modelId: string,
  effort: string | undefined,
  compatProviderId?: string,
): ReasoningEffort {
  if (!isReasoningEffort(effort) || effort === "none") return "none";
  const supported = supportedEffortsFor(providerId, modelId, compatProviderId);
  return supported.includes(effort) ? effort : "none";
}

/**
 * Resolves the wire parameter for an effort. Returns null (send nothing) unless
 * the provider uses the OpenAI `reasoning_effort` field and the model supports
 * the requested non-"none" level.
 */
export function resolveReasoningEffort(
  providerId: string,
  modelId: string,
  effort: string | undefined,
  compatProviderId?: string,
): { wireEffort: ReasoningEffort } | null {
  if (!isReasoningEffort(effort) || effort === "none") return null;
  const provider = effectiveProvider(providerId, compatProviderId);
  if (!provider || provider.reasoningStyle !== "openai") return null;
  const model = modelForProvider(provider, modelId);
  if (!model || !model.supportsReasoning) return null;
  if (!model.supportedEfforts.includes(effort)) return null;
  return { wireEffort: effort };
}

/**
 * Picks the lowest explicit reasoning effort supported by a model for cheap
 * side-calls (such as thread title summarization). Sending `"none"` omits the
 * parameter completely, leaving o-series models on their higher default; using
 * the lowest supported level (`"low"`) caps reasoning tokens explicitly.
 */
export function minimalReasoningEffort(
  providerId: string,
  modelId: string,
  compatProviderId?: string,
): ReasoningEffort {
  const provider = effectiveProvider(providerId, compatProviderId);
  if (!provider || provider.reasoningStyle !== "openai") return "none";
  const model = modelForProvider(provider, modelId);
  if (!model || !model.supportsReasoning) return "none";
  for (const level of ["minimal", "low", "medium", "high"] as const) {
    if (model.supportedEfforts.includes(level)) return level;
  }
  return "none";
}

export interface ModelCatalogSnapshot {
  efforts: ReasoningEffort[];
  providers: ProviderPreset[];
  /** Providers that already have a stored API key available. */
  connectedProviders: string[];
  current: {
    provider: string;
    model: string;
    reasoning_effort: ReasoningEffort;
    supportedEfforts: ReasoningEffort[];
    /** Provider whose capabilities a `custom` endpoint borrows. */
    compat_provider: string;
    endpoint_url: string;
    has_key: boolean;
  };
}

export function catalogSnapshot(current: {
  provider?: string;
  model?: string;
  reasoning_effort?: string;
  api_key?: string;
  provider_keys?: Record<string, string>;
  compat_provider?: string;
  endpoint_url?: string;
}): ModelCatalogSnapshot {
  const provider = current.provider ?? "openai-compatible";
  const model = current.model ?? "";
  const compatProvider = current.compat_provider ?? "openai-compatible";
  const apiKey = typeof current.api_key === "string" ? current.api_key.trim() : "";

  const connected = new Set<string>();
  for (const [id, key] of Object.entries(current.provider_keys ?? {})) {
    if (typeof key === "string" && key.trim().length > 0) connected.add(id);
  }
  if (apiKey.length > 0) connected.add(provider);

  return {
    efforts: [...EFFORTS],
    providers: PROVIDERS,
    connectedProviders: [...connected],
    current: {
      provider,
      model,
      reasoning_effort: coerceEffort(
        provider,
        model,
        current.reasoning_effort,
        compatProvider,
      ),
      supportedEfforts: supportedEffortsFor(provider, model, compatProvider),
      compat_provider: compatProvider,
      endpoint_url: current.endpoint_url ?? "",
      has_key: apiKey.length > 0,
    },
  };
}
