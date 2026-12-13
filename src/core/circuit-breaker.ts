function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic JSON string regardless of object key insertion order.
 */
export function canonicalizeArgs(args: unknown): string {
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      return JSON.stringify(sortValue(parsed));
    } catch {
      return args;
    }
  }
  return JSON.stringify(sortValue(args ?? null));
}

export interface CircuitCheckResult {
  tripped: boolean;
  count: number;
  key: string;
}

/**
 * Stops the agent loop when the exact same tool + arguments fail consecutively.
 */
export class CircuitBreaker {
  private lastKey: string | null = null;
  private consecutiveCount = 0;

  constructor(private readonly maxConsecutiveErrors = 3) {}

  private buildKey(toolName: string, args: unknown): string {
    return `${toolName}::${canonicalizeArgs(args)}`;
  }

  check(toolName: string, args: unknown): CircuitCheckResult {
    const key = this.buildKey(toolName, args);
    const count = this.lastKey === key ? this.consecutiveCount : 0;
    return {
      tripped: count >= this.maxConsecutiveErrors,
      count,
      key,
    };
  }

  /**
   * Any successful tool call breaks the "consecutive identical failures" streak,
   * even when its tool/args differ from the last error. This keeps the breaker's
   * notion of "consecutive" aligned with what actually happened.
   */
  recordSuccess(_toolName: string, _args: unknown): void {
    this.consecutiveCount = 0;
    this.lastKey = null;
  }

  /** Current internal state, so callers can mirror it exactly in the UI. */
  getState(): { tripped: boolean; count: number; key: string | null } {
    return {
      tripped: this.consecutiveCount >= this.maxConsecutiveErrors,
      count: this.consecutiveCount,
      key: this.lastKey,
    };
  }

  recordError(toolName: string, args: unknown): CircuitCheckResult {
    const key = this.buildKey(toolName, args);
    if (this.lastKey === key) {
      this.consecutiveCount += 1;
    } else {
      this.lastKey = key;
      this.consecutiveCount = 1;
    }
    return {
      tripped: this.consecutiveCount >= this.maxConsecutiveErrors,
      count: this.consecutiveCount,
      key,
    };
  }

  reset(): void {
    this.lastKey = null;
    this.consecutiveCount = 0;
  }
}
