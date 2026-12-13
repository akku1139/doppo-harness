import { describe, it, expect } from "vitest";
import {
  computeCacheStats,
  formatCompactTokens,
  formatTokenBadge,
  resolveRunStatus,
} from "../../src/ui/format.js";

describe("formatCompactTokens", () => {
  it("abbreviates thousands and millions", () => {
    expect(formatCompactTokens(972_000)).toBe("972k");
    expect(formatCompactTokens(1_500)).toBe("1.5k");
    expect(formatCompactTokens(12_345)).toBe("12.3k");
    expect(formatCompactTokens(1_200_000)).toBe("1.2M");
  });

  it("leaves sub-thousand counts as-is", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(480)).toBe("480");
  });

  it("rounds 999,999 up to 1M instead of 1000k", () => {
    expect(formatCompactTokens(999_999)).toBe("1M");
  });

  it("never leaks NaN/Infinity/negative counts into the header", () => {
    expect(formatCompactTokens(NaN)).toBe("0");
    expect(formatCompactTokens(Infinity)).toBe("0");
    expect(formatCompactTokens(-42)).toBe("0");
    expect(formatCompactTokens("abc" as unknown as number)).toBe("0");
  });
});

describe("computeCacheStats", () => {
  it("computes the hit rate and the truly-new input tokens", () => {
    const stats = computeCacheStats({
      inputTokens: 100_000,
      outputTokens: 2_000,
      totalTokens: 102_000,
      cachedInputTokens: 91_000,
    });
    expect(stats.cached).toBe(91_000);
    expect(stats.newInput).toBe(9_000);
    expect(stats.rate).toBe(91);
  });

  it("reports zero rate and zero cache when the provider has no cache data", () => {
    const stats = computeCacheStats({ inputTokens: 500, outputTokens: 5, totalTokens: 505 });
    expect(stats.cached).toBe(0);
    expect(stats.rate).toBe(0);
    expect(stats.newInput).toBe(500);
  });

  it("never reports a negative new-input count", () => {
    const stats = computeCacheStats({ inputTokens: 100, cachedInputTokens: 200 });
    expect(stats.newInput).toBe(0);
  });

  it("never reports a cache rate above 100%", () => {
    const stats = computeCacheStats({ inputTokens: 100, cachedInputTokens: 200 });
    expect(stats.rate).toBe(100);
  });

  it("clamps cached tokens to the input size", () => {
    const stats = computeCacheStats({ inputTokens: 100, cachedInputTokens: 200 });
    expect(stats.cached).toBe(100);
    expect(stats.newInput).toBe(0);
  });

  it("treats missing/negative/non-finite counts as zero", () => {
    expect(computeCacheStats({ inputTokens: -5, cachedInputTokens: -1 })).toEqual({
      input: 0,
      cached: 0,
      newInput: 0,
      rate: 0,
    });
    expect(computeCacheStats({ inputTokens: NaN, cachedInputTokens: Infinity })).toEqual({
      input: 0,
      cached: 0,
      newInput: 0,
      rate: 0,
    });
  });
});

describe("formatTokenBadge", () => {
  it("shows total tokens and the cache hit percentage", () => {
    expect(
      formatTokenBadge({ totalTokens: 972_000, inputTokens: 100_000, cachedInputTokens: 91_000 }),
    ).toBe("972k TOK · 91% cached");
  });

  it("omits the cache suffix when no cache tokens are reported", () => {
    expect(formatTokenBadge({ totalTokens: 15_000, inputTokens: 10_000 })).toBe("15k TOK");
  });

  it("derives the total from input + output when totalTokens is absent or zero", () => {
    expect(formatTokenBadge({ inputTokens: 1_000, outputTokens: 200 })).toBe("1.2k TOK");
    expect(formatTokenBadge({ totalTokens: 0, inputTokens: 1_000, outputTokens: 200 })).toBe(
      "1.2k TOK",
    );
    expect(formatTokenBadge(null)).toBe("0 TOK");
  });
});

describe("resolveRunStatus", () => {
  it("maps thinking and tool-running phases", () => {
    expect(resolveRunStatus({ type: "status", status: "thinking" })).toEqual({
      state: "running",
      label: "思考中",
    });
    expect(resolveRunStatus({ type: "status", status: "tool-running" })).toEqual({
      state: "running",
      label: "ツール実行中",
    });
    // idle leaves the "thinking" state but stays in the run.
    expect(resolveRunStatus({ type: "status", status: "idle" })).toEqual({
      state: "running",
      label: "実行中",
    });
  });

  it("always clears 'thinking' on the terminal done frame", () => {
    expect(resolveRunStatus({ type: "done" })).toEqual({ state: "idle", label: "待機中" });
    expect(resolveRunStatus({ type: "done" }, { hasError: true })).toEqual({
      state: "error",
      label: "エラー",
    });
  });

  it("clears to idle on stop notices and marks errors", () => {
    expect(resolveRunStatus({ type: "notice", text: "停止しました" })).toEqual({
      state: "idle",
      label: "停止",
    });
    expect(resolveRunStatus({ type: "notice", text: "その他" })).toBeNull();
    expect(resolveRunStatus({ type: "error", text: "boom" })).toEqual({
      state: "error",
      label: "エラー",
    });
  });

  it("leaves '思考中' when the thinking phase ends even though the run continues", () => {
    expect(resolveRunStatus({ type: "thinking-end" })).toEqual({
      state: "running",
      label: "応答中",
    });
  });

  it("ignores unrelated events", () => {
    expect(resolveRunStatus({ type: "delta", text: "x" })).toBeNull();
    expect(resolveRunStatus(null)).toBeNull();
  });
});
