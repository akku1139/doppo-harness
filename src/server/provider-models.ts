import net from "node:net";
import type { ModelPreset, ReasoningEffort } from "../config/model-catalog.js";
import { normalizeEndpointBaseUrl } from "../config/settings.js";
import { isPrivateOrReservedIp } from "../tools/read-url.js";

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_MODELS = 200;

export interface FetchedModelEntry {
  id: string;
  label: string;
  contextWindow?: number;
  supportsReasoning: boolean;
  supportedEfforts: ReasoningEffort[];
  capabilities: string[];
  source: "live" | "catalog";
}

export interface FetchProviderModelsParams {
  providerId: string;
  endpointUrl: string;
  apiKey?: string;
  compatProviderId?: string;
  catalogModels: ModelPreset[];
  fallbackModel?: ModelPreset;
  allowPrivateNetwork: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FetchProviderModelsResult {
  models: FetchedModelEntry[];
  fetched: boolean;
  fetchError?: string;
}

const DEFAULT_UNKNOWN_MODEL: Pick<
  ModelPreset,
  "supportsReasoning" | "supportedEfforts" | "capabilities"
> = {
  supportsReasoning: false,
  supportedEfforts: [],
  capabilities: ["chat", "tools"],
};

function catalogFallback(
  catalogModels: ModelPreset[],
  error?: string,
): FetchProviderModelsResult {
  const models = catalogModels.slice(0, MAX_MODELS).map(
    (model): FetchedModelEntry => ({
      id: model.id,
      label: model.label,
      ...(model.contextWindow !== undefined
        ? { contextWindow: model.contextWindow }
        : {}),
      supportsReasoning: model.supportsReasoning,
      supportedEfforts: [...model.supportedEfforts],
      capabilities: [...model.capabilities],
      source: "catalog",
    }),
  );
  return {
    models,
    fetched: false,
    ...(error ? { fetchError: error } : {}),
  };
}

function liveEntry(modelId: string, preset: ModelPreset | undefined, fallback: ModelPreset | undefined): FetchedModelEntry {
  if (preset) {
    return {
      id: modelId,
      label: preset.label,
      ...(preset.contextWindow !== undefined
        ? { contextWindow: preset.contextWindow }
        : {}),
      supportsReasoning: preset.supportsReasoning,
      supportedEfforts: [...preset.supportedEfforts],
      capabilities: [...preset.capabilities],
      source: "live",
    };
  }
  const meta = fallback ?? DEFAULT_UNKNOWN_MODEL;
  return {
    id: modelId,
    label: modelId,
    ...(fallback?.contextWindow !== undefined
      ? { contextWindow: fallback.contextWindow }
      : {}),
    supportsReasoning: meta.supportsReasoning,
    supportedEfforts: [...meta.supportedEfforts],
    capabilities: [...meta.capabilities],
    source: "live",
  };
}

function extractModelIds(payload: unknown): string[] {
  const raw: unknown[] = [];
  if (Array.isArray(payload)) {
    raw.push(...payload);
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      raw.push(...obj.data);
    } else if (Array.isArray(obj.models)) {
      raw.push(...obj.models);
    }
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let candidate: unknown;
    if (typeof entry === "string") {
      candidate = entry;
    } else if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      candidate = record.id ?? record.name ?? record.model;
    }
    if (typeof candidate !== "string") continue;
    const id = candidate.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function blockedHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  return net.isIP(host) !== 0 && isPrivateOrReservedIp(host);
}

/**
 * Fetches the provider's OpenAI-compatible `/models` list and merges live ids
 * with catalog metadata. Any failure falls back to the catalog instead of
 * throwing, so callers can always render a usable model list.
 */
export async function fetchProviderModels(
  params: FetchProviderModelsParams,
): Promise<FetchProviderModelsResult> {
  const baseUrl = normalizeEndpointBaseUrl(params.endpointUrl);

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return catalogFallback(params.catalogModels, `invalid endpoint URL: ${params.endpointUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return catalogFallback(params.catalogModels, `unsupported URL protocol: ${parsed.protocol}`);
  }
  if (!params.allowPrivateNetwork && blockedHost(parsed.hostname)) {
    return catalogFallback(
      params.catalogModels,
      `SSRF blocked: private or local endpoint "${parsed.hostname}" is not allowed`,
    );
  }

  const modelsUrl = `${baseUrl}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  const apiKey = params.apiKey?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(modelsUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "AbortError"
        ? `request timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
    return catalogFallback(params.catalogModels, reason);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const status = response.statusText
      ? `HTTP ${response.status} ${response.statusText}`
      : `HTTP ${response.status}`;
    return catalogFallback(params.catalogModels, status);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return catalogFallback(params.catalogModels, "invalid JSON response from /models");
  }

  const liveIds = extractModelIds(payload);
  if (liveIds.length === 0) {
    return catalogFallback(params.catalogModels, "provider returned no models");
  }

  const catalogById = new Map(params.catalogModels.map((model) => [model.id, model]));
  const liveSet = new Set(liveIds);

  const ordered: FetchedModelEntry[] = [];
  const recommended = new Set<string>();
  for (const preset of params.catalogModels) {
    if (recommended.has(preset.id)) continue;
    if (liveSet.has(preset.id) && ordered.length < MAX_MODELS) {
      ordered.push(liveEntry(preset.id, preset, params.fallbackModel));
      recommended.add(preset.id);
    }
  }
  const rest = liveIds.filter((id) => !recommended.has(id)).sort((a, b) => a.localeCompare(b));
  for (const id of rest) {
    if (ordered.length >= MAX_MODELS) break;
    ordered.push(liveEntry(id, catalogById.get(id), params.fallbackModel));
  }

  return { models: ordered, fetched: true };
}
