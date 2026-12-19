/**
 * Pure usage-formatting helpers shared by the browser client and unit tests.
 *
 * Keeping these free of DOM access lets them run under Vitest in Node while
 * `app.js` consumes them via `window.HarnessFormat` in the browser.
 *
 * @typedef {{ inputTokens?: number, outputTokens?: number, totalTokens?: number, cachedInputTokens?: number }} Usage
 * @typedef {{ input: number, cached: number, newInput: number, rate: number }} CacheStats
 */

/**
 * Compact token count for the header badge: 972k, 1.2M, 480.
 * @param {number} n
 * @returns {string}
 */
export function formatCompactTokens(n) {
  // Negative/NaN/Infinity token counts are invalid; render them as 0 rather
  // than leaking "-5", "NaN", or "InfinityM" into the header.
  const raw = Number(n || 0);
  const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  if (v >= 1_000_000) {
    return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (v >= 1_000) {
    const k = v / 1000;
    if (k >= 100) {
      const rounded = Math.round(k);
      // 999_999 must not render as "1000k".
      return `${rounded >= 1000 ? 1 : rounded}${rounded >= 1000 ? "M" : "k"}`;
    }
    return `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(v);
}

/**
 * Cache hit ratio and the truly-new prompt tokens for a usage snapshot.
 * `inputTokens` is the total prompt size; `cachedInputTokens` is the subset the
 * provider served from its prefix cache.
 * @param {Usage | null | undefined} usage
 * @returns {CacheStats}
 */
export function computeCacheStats(usage) {
  const inputRaw = Number((usage && usage.inputTokens) || 0);
  const cachedRaw = Number((usage && usage.cachedInputTokens) || 0);
  const input = Number.isFinite(inputRaw) ? Math.max(0, inputRaw) : 0;
  const cached = Number.isFinite(cachedRaw)
    ? Math.min(input, Math.max(0, cachedRaw))
    : 0;
  const newInput = Math.max(0, input - cached);
  // A provider may report more cached than total input; never show >100%.
  const rate = input > 0 ? Math.min(100, Math.round((cached / input) * 100)) : 0;
  return { input, cached, newInput, rate };
}

/**
 * The header label for a usage snapshot, e.g. "972k TOK · 91% cached".
 * @param {Usage | null | undefined} usage
 * @returns {string}
 */
export function formatTokenBadge(usage) {
  const stats = computeCacheStats(usage);
  const explicitTotal = Number(usage && usage.totalTokens);
  const total =
    Number.isFinite(explicitTotal) && explicitTotal > 0
      ? explicitTotal
      : stats.input + Math.max(0, Number((usage && usage.outputTokens) || 0) || 0);
  const base = `${formatCompactTokens(total)} TOK`;
  return stats.cached > 0 ? `${base} · ${stats.rate}% cached` : base;
}

/**
 * Resolves the header status pill for a harness SSE event.
 *
 * Returns `{ state, label }` when the event should update the pill, or `null`
 * when it carries no status meaning. Terminal frames (`done`) always settle to
 * a non-"running" state so the pill can never be left stuck on "思考中" after a
 * response completes, errors, or is aborted.
 *
 * @param {{ type?: string, status?: string, text?: string } | null | undefined} event
 * @param {{ hasError?: boolean }} [opts]
 * @returns {{ state: string, label: string } | null}
 */
export function resolveRunStatus(event, opts) {
  if (!event || typeof event !== "object") return null;
  switch (event.type) {
    case "status":
      if (event.status === "thinking") return { state: "running", label: "思考中" };
      if (event.status === "tool-running") {
        return { state: "running", label: "ツール実行中" };
      }
      // idle: still within a run, but no longer "thinking".
      return { state: "running", label: "実行中" };
    case "thinking-end":
      // The thinking phase is over but the run continues: move the pill off
      // "思考中" so it does not look stuck while text streams in.
      return { state: "running", label: "応答中" };
    case "error":
      return { state: "error", label: "エラー" };
    case "done":
      return opts && opts.hasError
        ? { state: "error", label: "エラー" }
        : { state: "idle", label: "待機中" };
    case "notice": {
      const text = String(event.text || "").trim();
      if (
        text === "停止しました" ||
        /^最大ターン数\s*\(\d+\)\s*に達したため停止しました$/.test(text) ||
        /^\[Auto-Continue\].*停止しました/.test(text)
      ) {
        return { state: "idle", label: "停止" };
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Computes the composer TODO bar's display state from both the task list and
 * the parent GOAL status. Strictly refuses to show "すべてのタスクが完了しました"
 * or a green "done" indicator while `goalStatus` is `"working"` or `"blocked"`
 * (for example, right after the Auditor rejects completion and resets the goal
 * back to `"working"`).
 *
 * @param {Array<{ status?: string, title?: string }> | null | undefined} tasks
 * @param {string | null | undefined} goalStatus
 */
export function resolveTodoBarState(tasks, goalStatus) {
  const list = Array.isArray(tasks) ? tasks : [];
  const total = list.length;
  const done = list.filter((t) => t && t.status === "done").length;
  const allTasksDone = total > 0 && done === total;
  const doing = list.find((t) => t && t.status === "doing");
  const normalizedGoalStatus =
    typeof goalStatus === "string" ? goalStatus.trim().toLowerCase() : "";

  if (allTasksDone && normalizedGoalStatus === "working") {
    return {
      total,
      done,
      allTasksDone,
      showCompleted: false,
      label: "タスク完了・検証/作業継続中",
      dotState: "doing",
      fillState: "active",
    };
  }
  if (allTasksDone && normalizedGoalStatus === "blocked") {
    return {
      total,
      done,
      allTasksDone,
      showCompleted: false,
      label: "ブロック中",
      dotState: "idle",
      fillState: "active",
    };
  }
  if (allTasksDone) {
    return {
      total,
      done,
      allTasksDone,
      showCompleted: true,
      label: "すべてのタスクが完了しました",
      dotState: "done",
      fillState: "done",
    };
  }
  return {
    total,
    done,
    allTasksDone: false,
    showCompleted: false,
    label: doing ? doing.title || "進行中のタスク" : "",
    dotState: doing ? "doing" : "idle",
    fillState: "active",
  };
}

export function formatUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n === 0) return "$0.00";
  if (n < 0.01) return "<$0.01";
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  return `$${n.toFixed(2)}`;
}

if (typeof window !== "undefined") {
  window.HarnessFormat = {
    formatCompactTokens,
    computeCacheStats,
    formatTokenBadge,
    formatUsd,
    resolveRunStatus,
    resolveTodoBarState,
  };
}
