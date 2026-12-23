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
  /** Test/override fetch for the models.dev capability DB. */
  modelsDevFetchImpl?: typeof fetch;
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
async function fetchProviderModelsFromProvider(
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

// ---------------------------------------------------------------------------
// models.dev capability DB
//
// The provider's own /models list usually publishes ids/names/context only.
// models.dev carries reasoning flags, effort levels and modalities for the same
// API hosts. The provider list remains authoritative for membership; models.dev
// only fills fields the live/catalog entry left unknown.
// ---------------------------------------------------------------------------

const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 60 * 60_000;
const MODELS_DEV_NEGATIVE_TTL_MS = 5 * 60_000;

type ModelsDevModel = {
  id?: unknown;
  name?: unknown;
  reasoning?: unknown;
  reasoning_options?: unknown;
  limit?: { context?: unknown };
};

type ModelsDevProvider = {
  id?: unknown;
  api?: unknown;
  models?: Record<string, ModelsDevModel>;
};

type ModelsDevSnapshot = {
  at: number;
  providers: Map<string, ModelsDevProvider>;
  negative?: boolean;
};

let modelsDevCache: ModelsDevSnapshot | undefined;
let modelsDevInFlight: Promise<ModelsDevSnapshot> | undefined;

function modelsDevHostOf(baseUrl: string | undefined): string {
  try {
    return new URL(String(baseUrl ?? "")).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Finds the models.dev provider record for an API host. Host match is primary;
 * when several records share a host (e.g. opencode.ai split by API path), the
 * longest matching path, then the larger catalogue, wins.
 */
export function providerForModelsDev(
  providers: Map<string, ModelsDevProvider>,
  baseUrl: string | undefined,
): ModelsDevProvider | undefined {
  const host = modelsDevHostOf(baseUrl);
  if (!host) return undefined;
  const sameHost = [...providers.values()].filter(
    (p) => modelsDevHostOf(typeof p.api === "string" ? p.api : undefined) === host,
  );
  if (sameHost.length <= 1) return sameHost[0];

  let path = "";
  try {
    path = new URL(String(baseUrl ?? "")).pathname;
  } catch {
    path = "";
  }

  const scored = sameHost
    .map((p) => {
      const apiPath = (() => {
        try {
          return new URL(String(p.api ?? "")).pathname;
        } catch {
          return "";
        }
      })();
      let common = 0;
      for (
        let i = 0;
        i < Math.min(apiPath.length, path.length) && apiPath[i] === path[i];
        i++
      ) {
        common++;
      }
      return {
        p,
        common,
        models: p.models ? Object.keys(p.models).length : 0,
      };
    })
    .sort((a, b) => b.common - a.common || b.models - a.models);
  return scored[0]?.p ?? sameHost[0];
}

function modelsDevEfforts(model: ModelsDevModel): ReasoningEffort[] {
  const options = Array.isArray(model.reasoning_options)
    ? model.reasoning_options
    : [];
  const values = options
    .filter(
      (o): o is { type?: unknown; values?: unknown } =>
        typeof o === "object" && o !== null,
    )
    .filter((o) => o.type === "effort")
    .flatMap((o) => (Array.isArray(o.values) ? o.values : []))
    .filter((v): v is string => typeof v === "string")
    .filter(isReasoningEffort);
  return [...new Set(values)];
}

function metaFromModelsDev(id: string, model: ModelsDevModel): ExtractedLiveModel {
  const efforts = modelsDevEfforts(model);
  const context = model.limit?.context;
  return {
    id,
    ...(typeof model.name === "string" && model.name.trim()
      ? { label: model.name.trim() }
      : {}),
    ...(typeof context === "number" && Number.isFinite(context) && context > 0
      ? { contextWindow: Math.floor(context) }
      : {}),
    // undefined means "unknown": a provider/live value must be able to win.
    ...(model.reasoning === true ? { supportsReasoning: true } : {}),
    ...(efforts.length > 0 ? { supportedEfforts: efforts } : {}),
  };
}

async function loadModelsDev(
  fetchImpl: typeof fetch = fetch,
): Promise<ModelsDevSnapshot> {
  const now = Date.now();
  if (
    modelsDevCache &&
    now - modelsDevCache.at <
      (modelsDevCache.negative ? MODELS_DEV_NEGATIVE_TTL_MS : MODELS_DEV_TTL_MS)
  ) {
    return modelsDevCache;
  }
  if (modelsDevInFlight) return modelsDevInFlight;

  const task = (async (): Promise<ModelsDevSnapshot> => {
    try {
      const response = await fetchImpl(MODELS_DEV_URL, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const json = (await response.json()) as Record<string, ModelsDevProvider>;
      const providers = new Map<string, ModelsDevProvider>();
      for (const [key, value] of Object.entries(json)) {
        if (value && typeof value === "object") providers.set(key, value);
      }
      const snapshot: ModelsDevSnapshot = { at: Date.now(), providers };
      modelsDevCache = snapshot;
      return snapshot;
    } catch {
      // Negative-cache failures briefly so an unreachable models.dev does not
      // add an 8s timeout to every model-list request.
      const snapshot: ModelsDevSnapshot = {
        at: Date.now(),
        providers: new Map(),
        negative: true,
      };
      modelsDevCache = snapshot;
      return snapshot;
    }
  })();

  modelsDevInFlight = task;
  try {
    return await task;
  } finally {
    modelsDevInFlight = undefined;
  }
}

function enrichResultWithModelsDev(
  result: FetchProviderModelsResult,
  snapshot: ModelsDevSnapshot,
  endpointUrl: string,
): FetchProviderModelsResult {
  if (snapshot.providers.size === 0) return result;
  const provider = providerForModelsDev(snapshot.providers, endpointUrl);
  if (!provider?.models) return result;

  const dbById = new Map<string, ExtractedLiveModel>();
  for (const [key, model] of Object.entries(provider.models)) {
    const id = typeof model.id === "string" && model.id ? model.id : key;
    if (!id) continue;
    dbById.set(id, metaFromModelsDev(id, model));
  }
  if (dbById.size === 0) return result;

  let changed = false;
  const models = result.models.map((entry) => {
    // SCOPE: this is successful-live-response enrichment only, not a
    // /models-failure list fallback. Static catalog/fallback entries are
    // curated and already carry doppo's effort vocabulary; when the provider
    // /models request fails, catalogFallback() remains the fallback and this
    // pass intentionally leaves those non-live entries untouched.
    if (entry.source !== "live") return entry;
    const db = dbById.get(entry.id);
    if (!db) return entry;

    changed = true;
    const next: FetchedModelEntry = { ...entry };
    if (!next.label && db.label) next.label = db.label;
    if (next.contextWindow === undefined && db.contextWindow !== undefined) {
      next.contextWindow = db.contextWindow;
    }

    const dbEfforts = db.supportedEfforts ?? [];
    if (next.supportedEfforts.length === 0 && dbEfforts.length > 0) {
      next.supportedEfforts = [...dbEfforts];
      next.supportsReasoning = true;
    } else if (!next.supportsReasoning && db.supportsReasoning === true) {
      next.supportsReasoning = true;
      if (dbEfforts.length > 0) next.supportedEfforts = [...dbEfforts];
    }
    if (
      next.supportsReasoning &&
      !next.capabilities.includes("reasoning")
    ) {
      next.capabilities = [...next.capabilities, "reasoning"];
    }
    return next;
  });

  return changed ? { ...result, models } : result;
}

export async function fetchProviderModels(
  params: FetchProviderModelsParams,
): Promise<FetchProviderModelsResult> {
  const modelsDevPromise = loadModelsDev(params.modelsDevFetchImpl).catch(
    (): ModelsDevSnapshot => ({
      at: Date.now(),
      providers: new Map(),
      negative: true,
    }),
  );
  const [modelsDev, result] = await Promise.all([
    modelsDevPromise,
    fetchProviderModelsFromProvider(params),
  ]);
  return enrichResultWithModelsDev(result, modelsDev, params.endpointUrl);
}
