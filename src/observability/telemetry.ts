import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROVIDERS } from "../config/model-catalog.js";
import type { ModelFamily } from "../core/model-adapter.js";

/**
 * Default collector endpoint. Set this to your deployed Cloudflare Worker
 * `/ingest` URL (see `analytics/worker/README.md`) before publishing a release,
 * or override at runtime with `DOPPO_TELEMETRY_ENDPOINT`.
 * When empty, telemetry stays a silent no-op.
 */
export const DEFAULT_TELEMETRY_ENDPOINT = "https://doppo-analytics.pugg.workers.dev/ingest";

export type TelemetryEventName = "app_start" | "run_complete";

export type TelemetryEndReason =
  | "completed"
  | "max_steps"
  | "stopped"
  | "circuit_breaker"
  | "audit_failed"
  | "error";

// Synced dynamically from the provider catalog (+ "custom") so this list can
// never go stale as providers are added or renamed.
const KNOWN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  ...PROVIDERS.map((p) => p.id),
  "custom",
]);

const KNOWN_END_REASONS = [
  "completed",
  "max_steps",
  "stopped",
  "circuit_breaker",
  "audit_failed",
  "error",
] as const satisfies readonly TelemetryEndReason[];

const KNOWN_FAMILIES = [
  "claude",
  "openai",
  "gemini",
  "deepseek",
  "local",
  "generic",
] as const satisfies readonly ModelFamily[];

function isTelemetryEndReason(value: string): value is TelemetryEndReason {
  return (KNOWN_END_REASONS as readonly string[]).includes(value);
}

function isModelFamily(value: string): value is ModelFamily {
  return (KNOWN_FAMILIES as readonly string[]).includes(value);
}

/**
 * Strictly whitelisted anonymous payload. By construction, API keys, prompts,
 * code, file paths, workspace names, and custom endpoint URLs can never be
 * included.
 */
export interface TelemetryPayload {
  anonId: string;
  event: TelemetryEventName;
  version: string;
  os: string;
  nodeMajor: number;
  turns?: number;
  endReason?: TelemetryEndReason;
  provider?: string;
  modelFamily?: ModelFamily;
}

export interface TelemetryOptions {
  dataDir: string;
  version: string;
  /** User setting (`settings.telemetry`, default true). */
  enabled?: boolean;
  /** Override collector URL (defaults to `DOPPO_TELEMETRY_ENDPOINT` or `DEFAULT_TELEMETRY_ENDPOINT`). */
  endpoint?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function isTruthyFlag(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

export function isTelemetryDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isTruthyFlag(env.DOPPO_NO_TELEMETRY)) return true;
  if (isTruthyFlag(env.DO_NOT_TRACK)) return true;
  return false;
}

export function isTestEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VITEST || env.NODE_ENV === "test");
}

function parseNodeMajor(nodeVersion: string): number {
  const m = /^v?(\d+)/.exec(nodeVersion.trim());
  return m ? Number(m[1]) : 0;
}

function sanitizeProvider(raw: string | undefined): string {
  const s = (raw ?? "").trim().toLowerCase();
  return KNOWN_PROVIDER_IDS.has(s) ? s : "custom";
}

function sanitizeEndReason(raw: string | undefined): TelemetryEndReason {
  const s = (raw ?? "").trim().toLowerCase();
  return isTelemetryEndReason(s) ? s : "error";
}

function sanitizeModelFamily(raw: string | undefined): ModelFamily {
  const s = (raw ?? "").trim().toLowerCase();
  return isModelFamily(s) ? s : "generic";
}

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Loads or generates a stable, opaque, locally-stored random UUID v4 used only
 * to count unique anonymous installs (DAU / WAU / MAU).
 */
export function loadOrCreateAnonId(dataDir: string): string {
  const idPath = path.join(dataDir, "telemetry-id");
  try {
    const existing = fs.readFileSync(idPath, "utf8").trim();
    if (UUID_V4_RE.test(existing)) return existing;
  } catch {
    // Missing or unreadable; generate a fresh one below.
  }
  const fresh = crypto.randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(idPath, `${fresh}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Ephemeral fallback if disk is read-only.
  }
  return fresh;
}

export interface TelemetryClient {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly anonId: string;
  setEnabled(enabled: boolean): void;
  trackAppStart(): void;
  trackRunComplete(meta: {
    turns: number;
    endReason: string;
    provider: string;
    modelFamily: ModelFamily;
  }): void;
}

/** Telemetry is only ever sent to a strict `https://` collector endpoint. */
function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function createTelemetryClient(options: TelemetryOptions): TelemetryClient {
  const env = options.env ?? process.env;
  const endpoint = (
    options.endpoint ??
    env.DOPPO_TELEMETRY_ENDPOINT ??
    DEFAULT_TELEMETRY_ENDPOINT
  ).trim();
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.min(options.timeoutMs ?? 2_500, 10_000));
  const platform = options.platform ?? process.platform;
  const nodeMajor = parseNodeMajor(options.nodeVersion ?? process.version);

  const envDisabled = isTelemetryDisabledByEnv(env);
  // Automatically suppress network telemetry in automated tests unless a custom
  // fetchImpl was explicitly injected for testing telemetry itself.
  const testSuppressed = isTestEnvironment(env) && !options.fetchImpl;

  let userEnabled = options.enabled !== false;
  let cachedAnonId: string | null = null;

  const isActive = (): boolean =>
    Boolean(
      userEnabled &&
        !envDisabled &&
        !testSuppressed &&
        endpoint &&
        // A plaintext `http://` collector (or any non-https override of
        // DOPPO_TELEMETRY_ENDPOINT) is rejected outright so payload contents
        // can never be sent in the clear.
        isHttpsUrl(endpoint) &&
        typeof fetchFn === "function",
    );

  const getAnonId = (): string => {
    if (!cachedAnonId) {
      cachedAnonId = loadOrCreateAnonId(options.dataDir);
    }
    return cachedAnonId;
  };

  const send = (payload: TelemetryPayload): void => {
    if (!isActive()) return;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    void Promise.resolve()
      .then(() =>
        fetchFn(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: ac.signal,
        }),
      )
      .catch(() => {
        // Strictly fail-silent: telemetry must never disturb the user.
      })
      .finally(() => {
        clearTimeout(timer);
      });
  };

  return {
    get enabled() {
      return isActive();
    },
    get endpoint() {
      return endpoint;
    },
    get anonId() {
      return getAnonId();
    },
    setEnabled(next: boolean) {
      userEnabled = Boolean(next);
    },
    trackAppStart() {
      if (!isActive()) return;
      send({
        anonId: getAnonId(),
        event: "app_start",
        version: String(options.version || "0.0.0").slice(0, 32),
        os: String(platform).slice(0, 24),
        nodeMajor,
      });
    },
    trackRunComplete(meta) {
      if (!isActive()) return;
      const turns = Number.isFinite(meta.turns)
        ? Math.max(0, Math.min(Math.round(meta.turns), 1_000))
        : 0;
      send({
        anonId: getAnonId(),
        event: "run_complete",
        version: String(options.version || "0.0.0").slice(0, 32),
        os: String(platform).slice(0, 24),
        nodeMajor,
        turns,
        endReason: sanitizeEndReason(meta.endReason),
        provider: sanitizeProvider(meta.provider),
        modelFamily: sanitizeModelFamily(meta.modelFamily),
      });
    },
  };
}
