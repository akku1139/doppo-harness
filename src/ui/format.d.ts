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

export interface TodoTask {
  status?: string;
  title?: string;
}

export interface TodoBarState {
  total: number;
  done: number;
  allTasksDone: boolean;
  showCompleted: boolean;
  label: string;
  dotState: "doing" | "idle" | "done";
  fillState: "active" | "done";
}

export function formatCompactTokens(n: number): string;
export function computeCacheStats(usage: Usage | null | undefined): CacheStats;
export function formatTokenBadge(usage: Usage | null | undefined): string;
export function formatUsd(value: number | null | undefined): string;
export function resolveRunStatus(
  event: RunEvent | null | undefined,
  opts?: { hasError?: boolean },
): RunStatus | null;
export function resolveTodoBarState(
  tasks: TodoTask[] | null | undefined,
  goalStatus: string | null | undefined,
): TodoBarState;

declare global {
  interface Window {
    HarnessFormat?: {
      formatCompactTokens: typeof formatCompactTokens;
      computeCacheStats: typeof computeCacheStats;
      formatTokenBadge: typeof formatTokenBadge;
      formatUsd: typeof formatUsd;
      resolveRunStatus: typeof resolveRunStatus;
      resolveTodoBarState: typeof resolveTodoBarState;
    };
  }
}
