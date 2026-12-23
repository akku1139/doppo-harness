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
// Derived directly from EFFORTS so the schema and the list can never drift.
export const ReasoningEffortSchema = z.enum(EFFORTS);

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
  opts: Omit<Partial<ModelPreset>, "id" | "label"> = {},
): ModelPreset {
  // Clone every array (defaults and caller-supplied alike) so mutating one
  // preset's arrays can never leak into every other preset or back into a
  // caller's shared array.
  return {
    ...NO_REASONING,
    id,
    label,
    ...opts,
    capabilities: [...(opts.capabilities ?? NO_REASONING.capabilities)],
    supportedEfforts: [
      ...(opts.supportedEfforts ?? NO_REASONING.supportedEfforts),
    ],
  };
}

function reasoningPreset(
  id: string,
  label: string,
  supportedEfforts: ReasoningEffort[],
  opts: Omit<Partial<ModelPreset>, "id" | "label"> = {},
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
    // Respect an explicit capability list (cloned so caller arrays are not
    // shared); otherwise advertise reasoning.
    capabilities: opts.capabilities
      ? [...opts.capabilities]
      : [...NO_REASONING.capabilities, "reasoning"],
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
    id: "opencode-go",
    label: "OpenCode Go",
    kind: "cloud",
    description: "OpenCode Go サブスクリプション（DeepSeek / GLM / Kimi / MiniMax / Qwen / Claude / GPT）",
    defaultEndpoint: "https://opencode.ai/zen/go/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", [
        "low",
        "high",
        "max",
      ], { contextWindow: 1_000_000, capabilities: ["chat", "tools", "vision", "reasoning"] }),
      reasoningPreset("deepseek-v4.1-flash-fast", "DeepSeek V4.1 Flash Fast", [
        "low",
        "high",
        "max",
      ], { contextWindow: 1_000_000 }),
      reasoningPreset("deepseek-v4-pro", "DeepSeek V4 Pro", [
        "high",
        "max",
      ], { contextWindow: 1_000_000 }),
      reasoningPreset("glm-5.4", "GLM-5.4", ["low", "high", "max"], {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("glm-5.3", "GLM-5.3", ["low", "high", "max"], {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("glm-5.3-flash", "GLM-5.3 Flash", ["low", "high", "max"], {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("kimi-k3.1-pro", "Kimi K3.1 Pro", ["low", "high", "max"], {
        contextWindow: 256_000,
      }),
      reasoningPreset("kimi-k3", "Kimi K3", ["max"], {
        contextWindow: 256_000,
      }),
      reasoningPreset("minimax-m4", "MiniMax M4", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 256_000 }),
      preset("minimax-m3", "MiniMax M3", { contextWindow: 256_000 }),
      reasoningPreset("qwen4-max", "Qwen4 Max", ["low", "high", "xhigh"], {
        contextWindow: 256_000,
      }),
      reasoningPreset("qwen3.8-max", "Qwen3.8 Max", ["low", "medium", "xhigh"], {
        contextWindow: 256_000,
      }),
      reasoningPreset("claude-haiku-5-5", "Claude Haiku 5.5", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("gpt-6-luna", "GPT-6 Luna", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 400_000 }),
      reasoningPreset("gpt-5.6-luna", "GPT-5.6 Luna", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 400_000 }),
      reasoningPreset("grok-4.7", "Grok 4.7", [
        "low",
        "medium",
        "high",
        "xhigh",
      ], { contextWindow: 256_000 }),
      reasoningPreset("gemini-4-argon", "Gemini 4 Argon", [
        "low",
        "medium",
        "high",
      ], { contextWindow: 1_000_000 }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]),
  },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    kind: "cloud",
    description: "OpenCode Zen / Console 従量課金ゲートウェイ（無料枠モデルあり）",
    defaultEndpoint: "https://opencode.ai/zen/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash (Free)", [
        "low",
        "high",
        "max",
      ], { contextWindow: 1_000_000 }),
      preset("mimo-v2.6-flash-free", "MiMo V2.6 Flash (Free)", {
        contextWindow: 256_000,
      }),
      preset("big-pickle", "Big Pickle", { contextWindow: 200_000 }),
      reasoningPreset("claude-opus-4-7", "Claude Opus 4.7", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("claude-sonnet-4-6", "Claude Sonnet 4.6", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("claude-haiku-4-5", "Claude Haiku 4.5", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000 }),
      reasoningPreset("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", [
        "low",
        "high",
        "max",
      ], { contextWindow: 1_000_000 }),
      reasoningPreset("deepseek-v4-pro", "DeepSeek V4 Pro", ["high", "max"], {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("gemini-4-argon", "Gemini 4 Argon", [
        "low",
        "medium",
        "high",
      ], { contextWindow: 1_000_000 }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]),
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
    label: "Anthropic (Claude)",
    kind: "cloud",
    description: "Anthropic 公式 Messages API（Claude Code と同じ Claude モデル群）",
    defaultEndpoint: "https://api.anthropic.com/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("claude-opus-4-7", "Claude Opus 4.7", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 200_000, capabilities: ["chat", "tools", "vision", "reasoning"] }),
      reasoningPreset("claude-sonnet-4-6", "Claude Sonnet 4.6", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000, capabilities: ["chat", "tools", "vision", "reasoning"] }),
      reasoningPreset("claude-haiku-4-5", "Claude Haiku 4.5", [
        "low",
        "medium",
        "high",
        "max",
      ], { contextWindow: 200_000, capabilities: ["chat", "tools", "vision", "reasoning"] }),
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
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
      "max",
    ]),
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
    id: "zai",
    label: "Z.AI (GLM Coding)",
    kind: "cloud",
    description: "Z.AI GLM Coding Plan 専用エンドポイント",
    defaultEndpoint: "https://api.z.ai/api/coding/paas/v4",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("glm-5.4", "GLM-5.4", ["low", "high", "max"], {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("glm-5.3", "GLM-5.3", ["low", "high", "max"], {
        contextWindow: 1_000_000,
      }),
      reasoningPreset("glm-5.3-flash", "GLM-5.3 Flash", ["low", "high", "max"], {
        contextWindow: 1_000_000,
      }),
      preset("glm-4.7", "GLM-4.7", { contextWindow: 200_000 }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "high",
      "max",
    ]),
  },
  {
    id: "moonshot",
    label: "Moonshot (Kimi)",
    kind: "cloud",
    description: "Moonshot AI Kimi グローバル API",
    defaultEndpoint: "https://api.moonshot.ai/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("kimi-k3.1-pro", "Kimi K3.1 Pro", ["low", "high", "max"], {
        contextWindow: 256_000,
      }),
      reasoningPreset("kimi-k3", "Kimi K3", ["max"], {
        contextWindow: 256_000,
      }),
      preset("kimi-k2.5", "Kimi K2.5", { contextWindow: 256_000 }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "high",
      "max",
    ]),
  },
  {
    id: "minimax",
    label: "MiniMax",
    kind: "cloud",
    description: "MiniMax グローバル API",
    defaultEndpoint: "https://api.minimax.io/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      reasoningPreset("MiniMax-M4", "MiniMax M4", [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ], { contextWindow: 256_000 }),
      preset("MiniMax-M3", "MiniMax M3", { contextWindow: 256_000 }),
      reasoningPreset("MiniMax-M3.1-Flash", "MiniMax M3.1 Flash", [
        "low",
        "medium",
        "high",
      ], { contextWindow: 256_000 }),
    ],
    fallbackModel: reasoningPreset("custom", "Custom model id", [
      "low",
      "medium",
      "high",
    ]),
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    kind: "cloud",
    description: "Fireworks 高速オープンウェイト推論",
    defaultEndpoint: "https://api.fireworks.ai/inference/v1",
    reasoningStyle: "openai",
    allowCustomModel: true,
    models: [
      preset("accounts/fireworks/models/deepseek-v3p1", "DeepSeek V3.1", {
        contextWindow: 163_840,
      }),
      preset(
        "accounts/fireworks/models/qwen3-coder-480b-a35b-instruct",
        "Qwen3 Coder 480B",
        { contextWindow: 256_000 },
      ),
      preset("accounts/fireworks/models/kimi-k2-instruct", "Kimi K2 Instruct", {
        contextWindow: 131_072,
      }),
    ],
    fallbackModel: preset("custom", "Custom model id", { supportsReasoning: false }),
  },
  {
    id: "cerebras",
    label: "Cerebras",
    kind: "cloud",
    description: "Cerebras 超高速コーディング推論",
    defaultEndpoint: "https://api.cerebras.ai/v1",
    reasoningStyle: "none",
    allowCustomModel: true,
    models: [
      preset("qwen-3-coder-480b", "Qwen3 Coder 480B", {
        contextWindow: 131_072,
      }),
      preset("qwen-3-235b-a22b", "Qwen3 235B", { contextWindow: 131_072 }),
      preset("llama-3.3-70b", "Llama 3.3 70B", { contextWindow: 128_000 }),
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
      { id: "litellm", label: "LiteLLM Proxy", endpoint: "http://127.0.0.1:4000/v1" },
      { id: "opencode-local", label: "OpenCode Server", endpoint: "http://127.0.0.1:4096/v1" },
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
 * Returns candidate environment variable names for a provider's API key,
 * ordered from most specific to most general. Values read from these env vars
 * are used in memory only and never persisted to `harness-config.json`.
 */
const STANDARD_PROVIDER_ENV_KEYS: Record<string, string[]> = {
  "opencode-go": ["OPENCODE_API_KEY"],
  "opencode-zen": ["OPENCODE_API_KEY"],
  "anthropic-compatible": ["ANTHROPIC_API_KEY"],
  "openai-compatible": ["OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  zai: ["ZAI_API_KEY", "ZHIPU_API_KEY"],
  moonshot: ["MOONSHOT_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  xai: ["XAI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  together: ["TOGETHER_API_KEY"],
};

export function envApiKeyCandidates(providerId: string): string[] {
  const lower = providerId.trim().toLowerCase();
  const normalized = lower
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const names: string[] = [];
  if (normalized) {
    names.push(`DOPPO_API_KEY_${normalized}`);
    if (normalized.endsWith("_COMPATIBLE")) {
      names.push(`DOPPO_API_KEY_${normalized.slice(0, -"_COMPATIBLE".length)}`);
    }
  }
  for (const std of STANDARD_PROVIDER_ENV_KEYS[lower] ?? []) {
    if (!names.includes(std)) names.push(std);
  }
  names.push("DOPPO_API_KEY");
  return names;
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
 * Clamps an effort to what the provider/model supports.
 *
 * An invalid/unset effort, or a model with no effort control, becomes "none".
 * If the requested level is valid but the selected model supports only a
 * subset (e.g. Command Code DeepSeek has no `medium`), move to the closest
 * supported level: prefer the strongest supported level below the request
 * (caps cost/latency), falling back to the weakest level above it only when no
 * lower level exists. Silently resetting to "none" would leave a reasoning
 * model on its provider default while the UI still reports the old choice.
 */
export function coerceEffort(
  providerId: string,
  modelId: string,
  effort: string | undefined,
  compatProviderId?: string,
): ReasoningEffort {
  if (!isReasoningEffort(effort) || effort === "none") return "none";
  const supported = supportedEffortsFor(providerId, modelId, compatProviderId);
  if (supported.length === 0) return "none";
  if (supported.includes(effort)) return effort;

  const ladder = EFFORTS.filter((level) => level !== "none");
  const requestedIndex = ladder.indexOf(effort);
  if (requestedIndex < 0) return "none";

  const candidates = supported.filter(
    (level): level is Exclude<ReasoningEffort, "none"> =>
      level !== "none" && ladder.includes(level),
  );
  if (candidates.length === 0) return "none";

  const indexOf = (level: Exclude<ReasoningEffort, "none">): number =>
    ladder.indexOf(level);
  const lower = candidates.filter((level) => indexOf(level) < requestedIndex);
  if (lower.length > 0) {
    return lower.reduce((best, level) =>
      indexOf(level) > indexOf(best) ? level : best,
    );
  }
  return candidates.reduce((best, level) =>
    indexOf(level) < indexOf(best) ? level : best,
  );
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
  // Walk the full ordered effort list so a model supporting only a high tier
  // (e.g. only "max", like kimi-k3) still gets that level instead of "none".
  for (const level of EFFORTS) {
    if (level !== "none" && model.supportedEfforts.includes(level)) {
      return level;
    }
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

function cloneModelPreset(preset: ModelPreset): ModelPreset {
  return {
    ...preset,
    supportedEfforts: [...preset.supportedEfforts],
    capabilities: [...preset.capabilities],
  };
}

function cloneLocalPreset(preset: LocalPreset): LocalPreset {
  return { ...preset };
}

function cloneProvider(provider: ProviderPreset): ProviderPreset {
  return {
    ...provider,
    models: provider.models.map(cloneModelPreset),
    ...(provider.fallbackModel !== undefined
      ? { fallbackModel: cloneModelPreset(provider.fallbackModel) }
      : {}),
    ...(provider.localPresets !== undefined
      ? { localPresets: provider.localPresets.map(cloneLocalPreset) }
      : {}),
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

  // `has_key` mirrors `resolveEffectiveApiKey`: a stored `api_key`, a stored
  // per-provider key, or an ambient env key for this provider all count —
  // not just `api_key`.
  const storedProviderKey = current.provider_keys?.[provider];
  const hasEnvKey = envApiKeyCandidates(provider).some(
    (name) => (process.env[name] ?? "").trim().length > 0,
  );
  const hasKey =
    apiKey.length > 0 ||
    (typeof storedProviderKey === "string" &&
      storedProviderKey.trim().length > 0) ||
    hasEnvKey;

  return {
    efforts: [...EFFORTS],
    // Deep clones so a consumer mutating the snapshot can never reach the
    // global PROVIDERS catalog.
    providers: PROVIDERS.map(cloneProvider),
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
      has_key: hasKey,
    },
  };
}
