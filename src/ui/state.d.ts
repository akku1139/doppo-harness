export type RunState = "idle" | "thinking" | "streaming" | "tool_running";

export interface UiEvent {
  type?: string;
  status?: string;
  text?: string;
}

export interface ModelPresetView {
  id: string;
  label: string;
  contextWindow?: number;
  supportsReasoning?: boolean;
  supportedEfforts?: string[];
  capabilities?: string[];
}

/** Local runtime shortcut offered for the `custom` provider. */
export interface LocalPresetView {
  id: string;
  label: string;
  endpoint: string;
}

export interface ProviderView {
  id: string;
  label: string;
  reasoningStyle?: string;
  kind?: "cloud" | "local";
  description?: string;
  defaultEndpoint?: string;
  models?: ModelPresetView[];
  fallbackModel?: ModelPresetView;
  localPresets?: LocalPresetView[];
}

export interface CatalogView {
  providers?: ProviderView[];
  current?: {
    provider?: string;
    model?: string;
    reasoning_effort?: string;
    compat_provider?: string;
    endpoint_url?: string;
  };
  efforts?: string[];
  connectedProviders?: string[];
}

export interface Selection {
  provider?: string;
  model?: string;
  effort?: string;
  compatProvider?: string;
  compat_provider?: string;
  endpointUrl?: string;
  endpoint_url?: string;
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
export function isNearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold?: number,
): boolean;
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
export function isPresetModel(
  catalog: CatalogView | null | undefined,
  providerId: string,
  modelId: string | null | undefined,
): boolean;
export function effortsFor(
  catalog: CatalogView | null | undefined,
  providerId: string,
  modelId: string,
  compatProviderId?: string,
  liveModels?: ModelPresetView[] | null,
): string[];
export function filterModels(
  catalog: CatalogView | null | undefined,
  providerId: string,
  query: string,
): ModelPresetView[];
export function mergeModelsForProvider(
  catalog: CatalogView | null | undefined,
  providerId: string,
  liveModelsByProvider?:
    | Record<string, ModelPresetView[]>
    | ModelPresetView[]
    | null
    | undefined,
  query?: string,
): ModelPresetView[];
export function isProviderConnected(
  catalog: CatalogView | null | undefined,
  providerId: string,
): boolean;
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
  applied?: {
    provider?: string;
    model?: string;
    reasoning_effort?: string;
    compat_provider?: string;
    endpoint_url?: string;
  },
): boolean;

declare global {
  interface Window {
    HarnessState?: {
      RUN_STATES: typeof RUN_STATES;
      nextRunState: typeof nextRunState;
      shouldSweepSpinners: typeof shouldSweepSpinners;
      isRunningState: typeof isRunningState;
      isNearBottom: typeof isNearBottom;
      runStateLabel: typeof runStateLabel;
      getProviderView: typeof getProviderView;
      getModelView: typeof getModelView;
      isPresetModel: typeof isPresetModel;
      effortsFor: typeof effortsFor;
      filterModels: typeof filterModels;
      mergeModelsForProvider: typeof mergeModelsForProvider;
      isProviderConnected: typeof isProviderConnected;
      effortLabel: typeof effortLabel;
      formatContextWindow: typeof formatContextWindow;
      capabilityBadges: typeof capabilityBadges;
      selectionSummary: typeof selectionSummary;
      applyEnabled: typeof applyEnabled;
    };
  }
}
