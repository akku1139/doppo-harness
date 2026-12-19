import net from "node:net";
import {
  isReasoningEffort,
  type ModelPreset,
  type ReasoningEffort,
} from "../config/model-catalog.js";
import { normalizeEndpointBaseUrl } from "../config/settings.js";
import { isPrivateOrReservedIp } from "../tools/read-url.js";

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_MODELS = 200;
/** Manual redirect hops followed (max) when private-network egress is denied. */
const MAX_REDIRECT_HOPS = 3;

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

interface ExtractedLiveModel {
  id: string;
  label?: string;
  contextWindow?: number;
  supportsReasoning?: boolean;
  supportedEfforts?: ReasoningEffort[];
}

function liveEntry(
  modelId: string,
  preset: ModelPreset | undefined,
  fallback: ModelPreset | undefined,
  liveMeta?: ExtractedLiveModel,
): FetchedModelEntry {
  if (preset) {
    return {
      id: modelId,
      label: preset.label,
      ...(preset.contextWindow !== undefined
        ? { contextWindow: preset.contextWindow }
        : liveMeta?.contextWindow !== undefined
          ? { contextWindow: liveMeta.contextWindow }
          : {}),
      supportsReasoning: preset.supportsReasoning,
      supportedEfforts: [...preset.supportedEfforts],
      capabilities: [...preset.capabilities],
      source: "live",
    };
  }
  const meta = fallback ?? DEFAULT_UNKNOWN_MODEL;
  const supportsReasoning =
    liveMeta?.supportsReasoning !== undefined
      ? liveMeta.supportsReasoning
      : meta.supportsReasoning;
  const efforts = supportsReasoning
    ? [...(liveMeta?.supportedEfforts ?? meta.supportedEfforts)]
    : [];
  const contextWindow = liveMeta?.contextWindow ?? fallback?.contextWindow;
  return {
    id: modelId,
    label: liveMeta?.label || modelId,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    supportsReasoning,
    supportedEfforts: efforts,
    capabilities: supportsReasoning
      ? Array.from(new Set([...meta.capabilities, "reasoning"]))
      : meta.capabilities.filter((capability) => capability !== "reasoning"),
    source: "live",
  };
}

function extractLiveModels(payload: unknown): ExtractedLiveModel[] {
  let raw: unknown[] = [];
  if (Array.isArray(payload)) {
    raw = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      raw = obj.data;
    } else if (Array.isArray(obj.models)) {
      raw = obj.models;
    }
  }

  const models: ExtractedLiveModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let candidate: unknown;
    let label: string | undefined;
    let contextWindow: number | undefined;
    let supportsReasoning: boolean | undefined;
    let supportedEfforts: ReasoningEffort[] | undefined;

    if (typeof entry === "string") {
      candidate = entry;
    } else if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      // Skip non-chat or unsupported-SDK models (e.g. OpenCode Go embeddings / systemone).
      const typeVal = typeof record.type === "string" ? record.type.toLowerCase() : "";
      const recApi =
        typeof record.recommended_api === "string"
          ? record.recommended_api.toLowerCase()
          : "";
      if (
        typeVal === "embedding" ||
        typeVal === "embeddings" ||
        recApi === "embeddings" ||
        recApi === "systemone"
      ) {
        continue;
      }
      candidate = record.id ?? record.name ?? record.model;
      if (typeof record.name === "string" && record.name.trim()) {
        label = record.name.trim();
      }
      const limit = record.limit as Record<string, unknown> | undefined;
      if (limit && typeof limit.context === "number" && Number.isFinite(limit.context) && limit.context > 0) {
        contextWindow = Math.floor(limit.context);
      }
      const caps = record.capabilities as Record<string, unknown> | undefined;
      const reasoning = caps?.reasoning as Record<string, unknown> | undefined;
      if (reasoning && typeof reasoning.supported === "boolean") {
        supportsReasoning = reasoning.supported;
        if (!reasoning.supported) {
          supportedEfforts = [];
        } else if (Array.isArray(reasoning.effort)) {
          const validEfforts = new Set(reasoning.effort.filter(isReasoningEffort));
          supportedEfforts = validEfforts.size > 0
            ? [...new Set<ReasoningEffort>(["none", ...validEfforts])]
            : [];
        }
      }
    }
    if (typeof candidate !== "string") continue;
    const id = candidate.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      ...(label ? { label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
      ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
    });
  }
  return models;
}

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function blockedHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (
    BLOCKED_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  return net.isIP(host) !== 0 && isPrivateOrReservedIp(host);
}

/**
 * Re-runs the SSRF guard against a redirect target with the same
 * URL/host/protocol rules as the initial request, so a `302` from an allowed
 * host can never pivot the fetch to `127.0.0.1`, cloud metadata, or a
 * non-http(s) scheme.
 */
function resolveRedirectTarget(
  rawLocation: string,
  baseUrl: string,
): { url: URL } | { error: string } {
  let next: URL;
  try {
    next = new URL(rawLocation, baseUrl);
  } catch {
    return { error: `SSRF blocked: invalid redirect Location "${rawLocation}"` };
  }
  if (next.protocol !== "http:" && next.protocol !== "https:") {
    return {
      error: `SSRF blocked: redirect to unsupported protocol ${next.protocol}`,
    };
  }
  if (blockedHost(next.hostname)) {
    return {
      error: `SSRF blocked: redirect to private or local endpoint "${next.hostname}" is not allowed`,
    };
  }
  return { url: next };
}

/**
 * Fetches the provider's OpenAI-compatible `/models` list and merges live ids
 * with catalog metadata. Any failure falls back to the catalog instead of
 * throwing, so callers can always render a usable model list.
 */
export async function fetchProviderModels(
  params: FetchProviderModelsParams,
): Promise<FetchProviderModelsResult> {
  let parsed: URL;
  try {
    parsed = new URL(params.endpointUrl.trim());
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

  parsed.pathname = `${normalizeEndpointBaseUrl(parsed.pathname)}/models`;
  parsed.hash = "";
  const modelsUrl = parsed.toString();
  const headers: Record<string, string> = { Accept: "application/json" };
  const apiKey = params.apiKey?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let payload: unknown;
  try {
    let response: Response;
    let requestUrl = modelsUrl;
    let hops = 0;
    // When private-network egress is denied, redirects are followed manually
    // so every hop re-runs the same URL/host/protocol guard before being
    // fetched; local/custom endpoints keep the browser-like "follow" default.
    for (;;) {
      try {
        response = await fetchImpl(requestUrl, {
          method: "GET",
          headers,
          redirect: params.allowPrivateNetwork ? "follow" : "manual",
          signal: controller.signal,
        });
      } catch (error) {
        const reason =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError")
            ? `request timed out after ${timeoutMs}ms`
            : error instanceof Error
              ? error.message
              : String(error);
        return catalogFallback(params.catalogModels, reason);
      }

      if (
        !params.allowPrivateNetwork &&
        response.status >= 300 &&
        response.status < 400
      ) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (location === null) {
          return catalogFallback(
            params.catalogModels,
            `SSRF blocked: ${response.status} redirect without a Location header`,
          );
        }
        hops++;
        if (hops > MAX_REDIRECT_HOPS) {
          return catalogFallback(
            params.catalogModels,
            `SSRF blocked: more than ${MAX_REDIRECT_HOPS} redirect hops`,
          );
        }
        const target = resolveRedirectTarget(location, requestUrl);
        if ("error" in target) {
          return catalogFallback(params.catalogModels, target.error);
        }
        requestUrl = target.url.toString();
        continue;
      }
      break;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const status = response.statusText
        ? `HTTP ${response.status} ${response.statusText}`
        : `HTTP ${response.status}`;
      return catalogFallback(params.catalogModels, status);
    }

    try {
      // Keep the timeout active while reading/parsing the response body too.
      payload = await new Promise<unknown>((resolve, reject) => {
        const onAbort = () => {
          void response.body?.cancel().catch(() => undefined);
          reject(new Error(`request timed out after ${timeoutMs}ms`));
        };
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
        response.json().then(
          (val) => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            controller.signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } catch (error) {
      // Surface the parse failure concisely instead of discarding it.
      const reason = controller.signal.aborted
        ? `request timed out after ${timeoutMs}ms`
        : `invalid JSON response from /models: ${
            error instanceof Error ? error.message : String(error)
          }`;
      return catalogFallback(params.catalogModels, reason);
    }
  } finally {
    clearTimeout(timer);
  }

  const liveModels = extractLiveModels(payload);
  if (liveModels.length === 0) {
    return catalogFallback(params.catalogModels, "provider returned no models");
  }

  const liveById = new Map(liveModels.map((m) => [m.id, m]));

  const ordered: FetchedModelEntry[] = [];
  for (const preset of params.catalogModels) {
    if (ordered.length >= MAX_MODELS) return { models: ordered, fetched: true };
    const live = liveById.get(preset.id);
    if (!live) continue;
    ordered.push(liveEntry(preset.id, preset, params.fallbackModel, live));
    liveById.delete(preset.id);
  }
  if (ordered.length < MAX_MODELS) {
    const rest = [...liveById.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const live of rest.slice(0, MAX_MODELS - ordered.length)) {
      ordered.push(liveEntry(live.id, undefined, params.fallbackModel, live));
    }
  }

  return { models: ordered, fetched: true };
}
