export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
}

export interface CacheStats {
  input: number;
  cached: number;
  newInput: number;
  rate: number;
}

export interface RunStatus {
  state: string;
  label: string;
}

export interface RunEvent {
  type?: string;
  status?: string;
  text?: string;
}

export function formatCompactTokens(n: number): string;
export function computeCacheStats(usage: Usage | null | undefined): CacheStats;
export function formatTokenBadge(usage: Usage | null | undefined): string;
export function resolveRunStatus(
  event: RunEvent | null | undefined,
  opts?: { hasError?: boolean },
): RunStatus | null;

declare global {
  interface Window {
    HarnessFormat?: {
      formatCompactTokens: typeof formatCompactTokens;
      computeCacheStats: typeof computeCacheStats;
      formatTokenBadge: typeof formatTokenBadge;
      resolveRunStatus: typeof resolveRunStatus;
    };
  }
}
