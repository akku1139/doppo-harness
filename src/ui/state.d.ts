export type RunState = "idle" | "thinking" | "streaming" | "tool_running";

export interface UiEvent {
  type?: string;
  status?: string;
}

export interface ModelPresetView {
  id: string;
  label: string;
  contextWindow?: number;
  supportsReasoning?: boolean;
  supportedEfforts?: string[];
  capabilities?: string[];
}

export interface ProviderView {
  id: string;
  label: string;
  reasoningStyle?: string;
  models?: ModelPresetView[];
  fallbackModel?: ModelPresetView;
}

export interface CatalogView {
  providers?: ProviderView[];
  current?: {
    provider?: string;
    model?: string;
    reasoning_effort?: string;
  };
  efforts?: string[];
}

export interface Selection {
  provider?: string;
  model?: string;
  effort?: string;
}

export const RUN_STATES: RunState[];

export function nextRunState(
  current: RunState | string,
  event: UiEvent | null | undefined,
  opts?: { streamEnd?: boolean },
): RunState;
export function shouldSweepSpinners(
  event: UiEvent | null | undefined,
  opts?: { streamEnd?: boolean },
): boolean;
export function isRunningState(state: RunState | string): boolean;
export function runStateLabel(state: RunState | string): string;

export function getProviderView(
  catalog: CatalogView | null | undefined,
  providerId: string,
): ProviderView | null;
export function getModelView(
  catalog: CatalogView | null | undefined,
  providerId: string,
  modelId: string,
): ModelPresetView | null;
export function effortsFor(
  catalog: CatalogView | null | undefined,
  providerId: string,
  modelId: string,
): string[];
export function filterModels(
  catalog: CatalogView | null | undefined,
  providerId: string,
  query: string,
): ModelPresetView[];
export function effortLabel(effort: string | null | undefined): string;
export function formatContextWindow(tokens: number | undefined): string;
export function capabilityBadges(
  catalog: CatalogView | null | undefined,
  providerId: string,
  modelId: string,
): Array<{ label: string; active: boolean }>;
export function selectionSummary(
  catalog: CatalogView | null | undefined,
  selection: Selection,
): {
  providerLabel: string;
  modelLabel: string;
  modelId: string;
  contextWindow?: number;
  contextLabel: string;
  effort: string;
  effortLabel: string;
  supportsReasoning: boolean;
  badges: Array<{ label: string; active: boolean }>;
};
export function applyEnabled(
  catalog: CatalogView | null | undefined,
  selection: Selection,
  applied?: { provider?: string; model?: string; reasoning_effort?: string },
): boolean;
