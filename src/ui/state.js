/**
 * Pure UI logic shared by the browser client and Vitest.
 *
 * - `nextRunState` / `shouldSweepSpinners`: the single run-state machine used to
 *   guarantee no spinner survives a terminal/end event.
 * - MODEL tab helpers: provider/model lookup, effort availability, apply gating,
 *   context-window formatting, and capability badges.
 */

export const RUN_STATES = ["idle", "thinking", "streaming", "tool_running"];

function normalizeState(state) {
  return RUN_STATES.includes(state) ? state : "idle";
}

/**
 * Advances the run state for a harness SSE event (or a synthetic `run-start` /
 * `stream-end`).
 * @param {string} current
 * @param {{type?: string, status?: string}|null|undefined} event
 * @param {{streamEnd?: boolean}} [opts]
 * @returns {string}
 */
export function nextRunState(current, event, opts) {
  const state = normalizeState(current);
  if (opts && opts.streamEnd) return "idle";
  const type = event && event.type;
  switch (type) {
    case "run-start":
      return "thinking";
    case "status":
      if (event.status === "thinking") return "thinking";
      if (event.status === "tool-running") return "tool_running";
      // status:idle means "between phases" — a thinking phase is over.
      return state === "thinking" || state === "tool_running"
        ? "streaming"
        : state;
    case "thinking-end":
    case "delta":
      return "streaming";
    case "tool-start":
      return "tool_running";
    case "notice":
      // A stop notice ends the run just like a terminal frame; without this the
      // sidebar could keep showing "応答中" after the header pill said "停止".
      return String((event && event.text) || "").includes("停止") ? "idle" : state;
    case "done":
    case "error":
    case "abort":
      return "idle";
    default:
      return state;
  }
}

/**
 * Whether this event must force-stop every thinking spinner in the DOM.
 * Idempotent DOM sweeps are cheap, so being conservative is fine.
 */
export function shouldSweepSpinners(event, opts) {
  if (opts && opts.streamEnd) return true;
  const type = event && event.type;
  if (type === "thinking-end" || type === "delta" || type === "tool-start") {
    return true;
  }
  if (type === "notice") {
    return String((event && event.text) || "").includes("停止");
  }
  if (type === "done" || type === "error" || type === "abort") {
    return true;
  }
  return type === "status" && event.status === "idle";
}

export function isRunningState(state) {
  return normalizeState(state) !== "idle";
}

/**
 * True when a scroll container is parked close enough to the bottom that new
 * streamed content should follow automatically. When the user scrolls up to
 * read history, this returns false and the view stays put.
 * @param {number} scrollHeight
 * @param {number} scrollTop
 * @param {number} clientHeight
 * @param {number} [threshold=80]
 * @returns {boolean}
 */
export function isNearBottom(scrollHeight, scrollTop, clientHeight, threshold = 80) {
  const height = Number(scrollHeight);
  const top = Number(scrollTop);
  const client = Number(clientHeight);
  const limit = Number(threshold);
  if (!Number.isFinite(height) || !Number.isFinite(top) || !Number.isFinite(client)) {
    return true;
  }
  const gap = height - top - client;
  return gap <= (Number.isFinite(limit) && limit >= 0 ? limit : 80);
}

export function runStateLabel(state) {
  switch (normalizeState(state)) {
    case "thinking":
      return "思考中";
    case "streaming":
      return "応答中";
    case "tool_running":
      return "ツール実行中";
    default:
      return "待機中";
  }
}

// ---------------------------------------------------------------------------
// MODEL tab
// ---------------------------------------------------------------------------

export function getProviderView(catalog, providerId) {
  const providers = (catalog && catalog.providers) || [];
  return providers.find((p) => p.id === providerId) || null;
}

/** Returns the model preset, or the provider's fallback for custom IDs. */
export function getModelView(catalog, providerId, modelId) {
  const provider = getProviderView(catalog, providerId);
  if (!provider) return null;
  const models = provider.models || [];
  const exact = models.find((m) => m.id === modelId);
  if (exact) return exact;
  return provider.fallbackModel || null;
}

/**
 * True when `modelId` names a preset model (not a free-form custom ID). The
 * MODEL tab uses this to keep a typed custom ID visible instead of clearing it.
 */
export function isPresetModel(catalog, providerId, modelId) {
  const provider = getProviderView(catalog, providerId);
  const models = (provider && provider.models) || [];
  return Boolean(modelId) && models.some((m) => m.id === modelId);
}

function liveModelFor(liveModels, modelId) {
  if (!Array.isArray(liveModels)) return null;
  return liveModels.find((m) => m && m.id === modelId) || null;
}

/**
 * The provider that actually determines a `custom` endpoint's reasoning
 * capabilities. Mirrors the server-side `compat_provider` resolution.
 */
function compatProviderView(catalog, providerId, compatProviderId) {
  if (providerId !== "custom") return null;
  if (!compatProviderId || compatProviderId === "custom") return null;
  return getProviderView(catalog, compatProviderId);
}

/**
 * Selectable efforts for a provider/model. Live-discovered models win, then a
 * `custom` endpoint's compatible provider, then the catalog preset. Only the
 * efforts the provider/model truly accepts are returned (e.g. Command Code's
 * DeepSeek models never expose `medium`).
 *
 * @param {object|null|undefined} catalog
 * @param {string} providerId
 * @param {string} modelId
 * @param {string} [compatProviderId] used when providerId === "custom"
 * @param {Array<object>} [liveModels] models fetched from /api/providers/*
 * @returns {string[]}
 */
export function effortsFor(catalog, providerId, modelId, compatProviderId, liveModels) {
  const live = liveModelFor(liveModels, modelId);
  if (live && Array.isArray(live.supportedEfforts)) {
    return [...live.supportedEfforts];
  }
  const compat = compatProviderView(catalog, providerId, compatProviderId);
  if (compat) {
    const models = compat.models || [];
    const exact = models.find((m) => m.id === modelId);
    const model = exact || compat.fallbackModel || null;
    return (model && model.supportedEfforts) || [];
  }
  const model = getModelView(catalog, providerId, modelId);
  return (model && model.supportedEfforts) || [];
}

export function filterModels(catalog, providerId, query) {
  const provider = getProviderView(catalog, providerId);
  const models = (provider && provider.models) || [];
  const q = String(query || "").trim().toLowerCase();
  if (!q) return models;
  return models.filter(
    (m) =>
      String(m.id).toLowerCase().includes(q) ||
      String(m.label || "").toLowerCase().includes(q),
  );
}

function modelMatchesQuery(model, query) {
  if (!query) return true;
  return (
    String(model.id || "").toLowerCase().includes(query) ||
    String(model.label || "").toLowerCase().includes(query)
  );
}

/**
 * The MODEL tab's source of truth: prefer models fetched live from the
 * provider (already carrying live `supportedEfforts`), falling back to the
 * catalog presets filtered by `query`.
 *
 * @param {object|null|undefined} catalog
 * @param {string} providerId
 * @param {Record<string, Array<object>>|Array<object>|null|undefined} liveModelsByProvider
 * @param {string} [query]
 * @returns {Array<object>}
 */
export function mergeModelsForProvider(catalog, providerId, liveModelsByProvider, query) {
  let live = null;
  if (Array.isArray(liveModelsByProvider)) {
    live = liveModelsByProvider;
  } else if (liveModelsByProvider && typeof liveModelsByProvider === "object") {
    const entry = liveModelsByProvider[providerId];
    if (Array.isArray(entry)) live = entry;
  }
  if (live) {
    const q = String(query || "").trim().toLowerCase();
    return live.filter((m) => m && modelMatchesQuery(m, q));
  }
  return filterModels(catalog, providerId, query);
}

/** True when the provider already has a stored API key. */
export function isProviderConnected(catalog, providerId) {
  const connected = (catalog && catalog.connectedProviders) || [];
  return Boolean(providerId) && connected.includes(providerId);
}

export function effortLabel(effort) {
  if (!effort || effort === "none") return "off";
  if (effort === "minimal") return "min";
  return effort;
}

export function formatContextWindow(tokens) {
  const n = Number(tokens || 0);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    const rounded = Math.round(n / 1_000);
    // 999_999 must not render as "1000k".
    return rounded >= 1000 ? "1M" : `${rounded}k`;
  }
  return String(n);
}

/**
 * Capability badges shown in the MODEL summary. `Cache` is inferred from the
 * OpenAI-compatible transport (which supports prompt caching).
 */
export function capabilityBadges(catalog, providerId, modelId) {
  const provider = getProviderView(catalog, providerId);
  const model = getModelView(catalog, providerId, modelId);
  const caps = (model && model.capabilities) || [];
  return [
    { label: "Tools", active: caps.includes("tools") },
    { label: "Reasoning", active: Boolean(model && model.supportsReasoning) },
    { label: "Cache", active: Boolean(provider && provider.reasoningStyle === "openai") },
  ];
}

export function selectionSummary(catalog, selection) {
  const providerId = selection && selection.provider;
  const modelId = selection && selection.model;
  const provider = getProviderView(catalog, providerId);
  const models = (provider && provider.models) || [];
  const preset = models.find((m) => m.id === modelId) || null;
  const model = preset || getModelView(catalog, providerId, modelId);
  return {
    providerLabel: (provider && provider.label) || providerId || "—",
    // A free-form custom ID must show the ID itself, not the preset's generic
    // "Custom model id" fallback label.
    modelLabel: (preset && preset.label) || modelId || (model && model.label) || "—",
    modelId: modelId || "",
    contextWindow: model && model.contextWindow,
    contextLabel: formatContextWindow(model && model.contextWindow),
    effort: (selection && selection.effort) || "none",
    effortLabel: effortLabel(selection && selection.effort),
    supportsReasoning: Boolean(model && model.supportsReasoning),
    badges: capabilityBadges(catalog, providerId, modelId),
  };
}

function normalizeUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

/**
 * The Apply button is enabled only when the draft differs from the applied
 * state. `custom` endpoints also compare `compat_provider` and `endpoint_url`.
 */
export function applyEnabled(catalog, selection, applied) {
  if (!selection || !selection.provider || !selection.model) return false;
  const current = (catalog && catalog.current) || applied || {};
  if (selection.provider !== current.provider) return true;
  if (selection.model !== current.model) return true;
  if ((selection.effort || "none") !== (current.reasoning_effort || "none")) {
    return true;
  }

  const selectedCompat =
    selection.compatProvider !== undefined
      ? selection.compatProvider
      : selection.compat_provider;
  if (
    selectedCompat !== undefined &&
    (selection.provider === "custom" || current.provider === "custom")
  ) {
    if (String(selectedCompat || "") !== String(current.compat_provider || "")) {
      return true;
    }
  }

  const selectedEndpoint =
    selection.endpointUrl !== undefined
      ? selection.endpointUrl
      : selection.endpoint_url;
  if (
    selectedEndpoint !== undefined &&
    (selection.provider === "custom" || current.provider === "custom")
  ) {
    if (normalizeUrl(selectedEndpoint) !== normalizeUrl(current.endpoint_url)) {
      return true;
    }
  }
  return false;
}

if (typeof window !== "undefined") {
  window.HarnessState = {
    RUN_STATES,
    nextRunState,
    shouldSweepSpinners,
    isRunningState,
    isNearBottom,
    runStateLabel,
    getProviderView,
    getModelView,
    isPresetModel,
    effortsFor,
    filterModels,
    mergeModelsForProvider,
    isProviderConnected,
    effortLabel,
    formatContextWindow,
    capabilityBadges,
    selectionSummary,
    applyEnabled,
  };
}
