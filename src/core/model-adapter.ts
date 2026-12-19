import { getModelPreset } from "../config/model-catalog.js";
import type { Settings } from "../config/settings.js";
import { ToolRegistry } from "../tools/registry.js";

export type ModelFamily =
  | "claude"
  | "openai"
  | "gemini"
  | "deepseek"
  | "local"
  | "generic";

export interface ModelProfile {
  family: ModelFamily;
  preferredEditTool: "edit_file" | "apply_patch";
  minReasoningMaxTokens: number;
  maxToolOutputChars: number;
  /** Static, model-specific directive. Compiled once per run to keep the prefix cache stable. */
  promptDirective: string;
  parseErrorHint: string;
  /** Tool names omitted from the model-facing tool surface for this family. */
  excludedTools: readonly string[];
}

type FamilySettings = Pick<Settings, "provider" | "model" | "compat_provider">;
type ReasoningSettings = Pick<
  Settings,
  "provider" | "model" | "reasoning_effort" | "compat_provider"
>;
type MaxTokensSettings = Pick<
  Settings,
  "provider" | "model" | "reasoning_effort" | "compat_provider" | "max_tokens"
>;

const OPENAI_MODEL_MARKERS = ["gpt-", "o1", "o3", "o4", "codex"] as const;
const LOCAL_MODEL_MARKERS = [
  "qwen",
  "llama",
  "mistral",
  "devstral",
  "codestral",
  "phi",
  "gemma",
] as const;

const REASONING_MODEL_MARKERS = [
  "o1",
  "o3",
  "o4",
  "gpt-5",
  "reasoner",
  "-r1",
  "deepseek-v4",
  "claude-opus",
  "claude-sonnet-4",
  "gemini-2.5",
  "gemini-3",
  "qwen3",
] as const;

function familyFromProvider(settings: FamilySettings): ModelFamily {
  const provider = (settings.provider ?? "").toLowerCase();
  // A `custom` endpoint borrows the capability profile of its compat provider.
  const effective =
    provider === "custom"
      ? (settings.compat_provider ?? "").toLowerCase()
      : provider;

  switch (effective) {
    case "anthropic-compatible":
      return "claude";
    case "deepseek":
      return "deepseek";
    case "gemini":
      return "gemini";
    case "openai-compatible":
      return "openai";
    case "custom":
      return "local";
    default:
      return "generic";
  }
}

/**
 * Resolves the model family from the model id first (so OpenRouter / Command
 * Code vendor-prefixed ids like `anthropic/claude-...` resolve correctly), then
 * falls back to the provider / compat-provider.
 */
export function detectModelFamily(settings: FamilySettings): ModelFamily {
  const model = (settings.model ?? "").toLowerCase();

  if (model) {
    if (model.includes("claude")) return "claude";
    if (model.includes("deepseek")) return "deepseek";
    if (model.includes("gemini")) return "gemini";
    if (OPENAI_MODEL_MARKERS.some((marker) => model.includes(marker))) {
      return "openai";
    }
    if (LOCAL_MODEL_MARKERS.some((marker) => model.includes(marker))) {
      return "local";
    }
  }

  return familyFromProvider(settings);
}

const PROFILES: Record<ModelFamily, ModelProfile> = {
  claude: {
    family: "claude",
    preferredEditTool: "edit_file",
    minReasoningMaxTokens: 16_384,
    maxToolOutputChars: 16_000,
    promptDirective: [
      "<model_adaptation>",
      "- 編集は edit_file を優先し、編集前に必ず read_file で対象を確認する。",
      "- 独立した読み取りは1ターンで read_file を並列実行する。",
      "- 最終報告は実行した検証とファイルパス・行番号の根拠に基づき簡潔に述べる。",
      "</model_adaptation>",
    ].join("\n"),
    parseErrorHint:
      "ツール呼び出しは正しい JSON として出力し、文字列内のダブルクォートは必ずエスケープしてください。",
    excludedTools: ["apply_patch"],
  },
  openai: {
    family: "openai",
    preferredEditTool: "apply_patch",
    minReasoningMaxTokens: 16_384,
    maxToolOutputChars: 16_000,
    promptDirective:
      "[model_adaptation] 編集は apply_patch を優先。冗長な中間説明を避け、変更後は速やかに検証コマンドへ進む。独立した read_file は並列実行する。",
    parseErrorHint:
      "ツール引数は厳密な JSON で出力し、文字列内のダブルクォートをエスケープしてください。",
    excludedTools: [],
  },
  gemini: {
    family: "gemini",
    preferredEditTool: "edit_file",
    minReasoningMaxTokens: 16_384,
    maxToolOutputChars: 16_000,
    promptDirective:
      "[model_adaptation] 編集は edit_file を優先。ツール出力に現れた事実のみを根拠とし、スキーマに厳密に従う。推測で補完しない。",
    parseErrorHint:
      "スキーマに一致する有効な JSON のみを出力し、文字列内のダブルクォートをエスケープしてください。",
    excludedTools: ["apply_patch"],
  },
  deepseek: {
    family: "deepseek",
    preferredEditTool: "edit_file",
    minReasoningMaxTokens: 16_384,
    maxToolOutputChars: 16_000,
    promptDirective:
      "[model_adaptation] 独立した read_file は並列実行し、編集は edit_file を優先。同一ファイルを繰り返し読み直さず、最小ターンで編集と検証へ進む。",
    parseErrorHint:
      "JSON のダブルクォートをエスケープし、ファイル読み取りには read_file を使用して再試行してください。",
    excludedTools: ["apply_patch"],
  },
  local: {
    family: "local",
    preferredEditTool: "edit_file",
    minReasoningMaxTokens: 8_192,
    maxToolOutputChars: 8_000,
    promptDirective:
      "[model_adaptation] 1ステップ1目的を守り、編集は edit_file を優先。出力は簡潔に保つ。",
    parseErrorHint:
      "簡潔で有効な JSON を出力し、文字列内のダブルクォートをエスケープしてください。",
    excludedTools: ["apply_patch", "spawn_subagent", "spawn_worker"],
  },
  generic: {
    family: "generic",
    preferredEditTool: "edit_file",
    minReasoningMaxTokens: 12_288,
    maxToolOutputChars: 16_000,
    promptDirective:
      "[model_adaptation] 必要最小限の手順で進め、編集は edit_file を優先する。",
    parseErrorHint:
      "有効な JSON でツールを呼び出し、文字列内のダブルクォートをエスケープしてください。",
    excludedTools: [],
  },
};

const MAX_EFFECTIVE_OUTPUT_TOKENS = 200_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepCloneData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => deepCloneData(item));
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    copy[k] = deepCloneData(v);
  }
  return copy;
}

const DATA_ONLY_SCHEMA_KEYS = new Set([
  "default",
  "const",
  "enum",
  "examples",
]);

const SUBSCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
]);

const SUBSCHEMA_ARRAY_KEYS = new Set([
  "anyOf",
  "oneOf",
  "allOf",
  "prefixItems",
]);

const SUBSCHEMA_SINGLE_KEYS = new Set([
  "items",
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
]);

/**
 * Rewrites a JSON Schema into the subset Gemini's function-calling API accepts.
 * Deep-clones the input, then removes `$schema`, drops boolean
 * `additionalProperties`, normalizes nullable and multi-type array `type`
 * values, and expands single-branch `anyOf` / `oneOf`, while preserving literal
 * data values (`default`, `const`, `enum`, `examples`) and property names inside
 * `properties`.
 */
export function sanitizeJsonSchemaForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeJsonSchemaForGemini(item));
  }
  if (!isPlainObject(schema)) {
    return schema;
  }

  let out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema") continue;
    if (key === "additionalProperties" && typeof value === "boolean") continue;
    if (DATA_ONLY_SCHEMA_KEYS.has(key)) {
      out[key] = deepCloneData(value);
      continue;
    }
    if (SUBSCHEMA_MAP_KEYS.has(key) && isPlainObject(value)) {
      const mapped: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        mapped[propName] = sanitizeJsonSchemaForGemini(propSchema);
      }
      out[key] = mapped;
      continue;
    }
    if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      out[key] = value.map((branch) => sanitizeJsonSchemaForGemini(branch));
      continue;
    }
    if (SUBSCHEMA_SINGLE_KEYS.has(key)) {
      out[key] = sanitizeJsonSchemaForGemini(value);
      continue;
    }
    out[key] = deepCloneData(value);
  }

  if (Array.isArray(out.type)) {
    const nonNull = out.type.filter((t) => t !== "null");
    const hadNull = nonNull.length !== out.type.length;
    if (nonNull.length === 1) {
      out.type = nonNull[0];
      if (hadNull) out.nullable = true;
    } else if (nonNull.length > 1) {
      delete out.type;
      out.anyOf = nonNull.map((t) => ({ type: t }));
      if (hadNull) out.nullable = true;
    } else if (nonNull.length === 0 && out.type.length === 1) {
      out.type = out.type[0];
    }
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = out[key];
    if (Array.isArray(branches) && branches.length === 1) {
      const single = branches[0];
      if (isPlainObject(single)) {
        delete out[key];
        // Parent keys (description, default, ...) win over the single branch.
        out = { ...single, ...out };
      }
    }
  }

  return out;
}


export function getModelProfile(settings: FamilySettings): ModelProfile {
  return PROFILES[detectModelFamily(settings)];
}

/**
 * Returns a cloned registry with the profile's `excludedTools` omitted. The
 * source registry is never mutated so the shared base stays intact across runs.
 */
export function adaptRegistryForModel(
  registry: ToolRegistry,
  profile: ModelProfile,
): ToolRegistry {
  const excluded = new Set(profile.excludedTools);
  const adapted = new ToolRegistry();
  for (const t of registry.list()) {
    if (!excluded.has(t.name)) {
      adapted.register(t);
    }
  }
  return adapted;
}

/**
 * Whether the model benefits from a reasoning-sized output budget. True when the
 * user selected a non-`none` effort, the catalog marks the model as reasoning,
 * or the model id matches a known reasoning family.
 */
export function isReasoningCapableModel(settings: ReasoningSettings): boolean {
  if (settings.reasoning_effort !== "none") return true;
  if (getModelPreset(settings.provider, settings.model)?.supportsReasoning) {
    return true;
  }
  const model = (settings.model ?? "").toLowerCase();
  return REASONING_MODEL_MARKERS.some((marker) => model.includes(marker));
}

/** Safe fallback when `settings.max_tokens` is missing, NaN, or non-positive. */
const FALLBACK_MAX_TOKENS = 4096;

/**
 * Raises `max_tokens` to the profile's reasoning floor for reasoning models,
 * capped at 200k. Non-reasoning models keep the user's value untouched.
 * A non-finite or non-positive `max_tokens` (NaN, Infinity, 0, negative)
 * falls back to a safe positive default so it can never propagate into the
 * request or poison the min/max clamps.
 */
export function resolveEffectiveMaxTokens(settings: MaxTokensSettings): number {
  const configured =
    typeof settings.max_tokens === "number" &&
    Number.isFinite(settings.max_tokens) &&
    settings.max_tokens > 0
      ? settings.max_tokens
      : FALLBACK_MAX_TOKENS;
  if (!isReasoningCapableModel(settings)) return configured;
  const profile = getModelProfile(settings);
  return Math.min(
    MAX_EFFECTIVE_OUTPUT_TOKENS,
    Math.max(configured, profile.minReasoningMaxTokens),
  );
}
