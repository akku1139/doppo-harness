import crypto from "node:crypto";
import {
  minimalReasoningEffort,
  type ReasoningEffort,
} from "../config/model-catalog.js";
import type { Settings } from "../config/settings.js";
import type { ConsoleReporter } from "../observability/console-logger.js";
import type { LogWriter } from "../observability/jsonl-logger.js";
import type { ToolExecutionResult } from "../tools/registry.js";
import { createReadOnlyRegistry } from "../tools/index.js";
import { runAgentLoop, type AgentLoopResult } from "./agent-loop.js";
import { ContextManager } from "./context-manager.js";
import type { LlmClient } from "./llm-client.js";
import { Session } from "./session.js";
import type { TurnUsage } from "./types.js";

export const SUBAGENT_MAX_TURNS = 15;
export const SUBAGENT_REPORT_MAX_CHARS = 8_000;

/**
 * Caps a read-only investigation subagent's reasoning effort to the lowest
 * supported level (e.g. `low`) so parallel subagents do not burn `high`/`max`
 * reasoning tokens on file reads and searches. Preserves `none` when the parent
 * already disabled reasoning effort.
 */
export function resolveSubagentEffort(
  settings: Pick<Settings, "provider" | "model" | "reasoning_effort" | "compat_provider">,
): ReasoningEffort {
  if (!settings.reasoning_effort || settings.reasoning_effort === "none") {
    return "none";
  }
  return minimalReasoningEffort(
    settings.provider,
    settings.model,
    settings.compat_provider,
  );
}

/**
 * Lightweight investigation-only system prompt. Deliberately does NOT include the
 * skill index or the parent's task prompt: the child stays small, read-only, and
 * cache-friendly, and returns a report in a fixed shape the parent can trust.
 */
export const SUBAGENT_FINAL_WRAP_UP_PROMPT = [
  "最終ターンです（ツールは使用できません）。これまでに確認した事実のみに基づいて、次の3見出しで最終レポートを簡潔に出力してください:",
  "## ①結論・要約",
  "## ②根拠（ファイルパス:行番号）",
  "## ③問題点・注意点",
].join("\n");

export const SUBAGENT_SYSTEM_PROMPT = [
  "あなたは親エージェントから委譲された読み取り専用の調査サブエージェントです。ファイルの変更・作成・削除やコマンド実行は行いません。",
  "利用可能なツールは read_file / read_files / repo_overview / find_files / grep_search / list_dir / file_outline / go_to_definition / find_references です。",
  "1ターンで複数の read_file や grep_search を並列に呼び出し、4〜8ターン以内に調査を終えてください（最終ターンはツールが無効化されます）。",
  "読み取った内容だけを根拠に結論を出し、推測は「推測」と明示してください。",
  "最終応答は必ず次の3見出しで簡潔に出力してください:",
  "## ①結論・要約",
  "## ②根拠（ファイルパス:行番号）",
  "## ③問題点・注意点",
].join("\n");

export type SubagentStatus = "completed" | "max_steps" | "aborted" | "error";

export interface SpawnSubagentRequest {
  task: string;
  targetPaths?: string[];
}

export interface SubagentRuntime {
  /** Active workspace root (the parent's staging copy) — boundary is enforced. */
  rootDir: string;
  settings: Settings;
  llmClient: LlmClient;
  logger: LogWriter;
  reporter?: ConsoleReporter;
  abortSignal: AbortSignal;
  /** Read-only extra directories registered on the parent session via /add-dir. */
  extraDirs?: readonly string[];
}

function lastAssistantText(session: Session): string {
  const last = session.messages[session.messages.length - 1];
  if (last && last.role === "assistant" && last.calls.length === 0) {
    return last.content ? last.content.trim() : "";
  }
  // On non-completed exits, fall back to the most recent assistant message with
  // non-empty text (never stop at an empty tool-calling assistant turn).
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i]!;
    if (m.role === "assistant" && m.content && m.content.trim()) {
      return m.content.trim();
    }
  }
  return "";
}

function capText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (chars.length <= limit) return text;
  if (limit === 0) return "";
  // Shrink the retained head until the truncation notice fits inside the same
  // budget; otherwise the returned string can exceed maxChars by the notice.
  for (let headLen = limit; headLen >= 0; headLen -= 1) {
    const suffix = `\n…(${chars.length - headLen} 文字省略)…`;
    if (headLen + Array.from(suffix).length <= limit) {
      return chars.slice(0, headLen).join("") + suffix;
    }
  }
  return Array.from(`…(${chars.length} 文字省略)…`).slice(0, limit).join("");
}

function cacheRate(usage: TurnUsage): number {
  const input = usage.inputTokens ?? 0;
  const cached = usage.cachedInputTokens ?? 0;
  return input > 0 ? Math.round((cached / input) * 100) : 0;
}

function buildMeta(
  status: SubagentStatus,
  turns: number,
  usage: TurnUsage,
  durationMs: number,
): string {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cached = usage.cachedInputTokens ?? 0;
  const total = usage.totalTokens ?? input + output;
  return `[subagent status=${status} turns=${turns} in=${input} out=${output} cache=${cached} (${cacheRate(usage)}%) total=${total} ${durationMs}ms]`;
}

function mapStatus(result: AgentLoopResult, aborted: boolean): SubagentStatus {
  if (aborted || result.endReason === "stopped") return "aborted";
  if (result.endReason === "max_steps") return "max_steps";
  if (result.endReason === "completed") return "completed";
  return "error";
}

/**
 * Runs one isolated, read-only investigation loop and returns a capped report
 * with a metadata header. The child has its own session/history/read-tracker, a
 * read-only registry (no writes, no bash, no recursive spawn), a 15-turn cap, and
 * shares the parent's abort signal so a stop propagates immediately.
 */
export async function runSubagent(
  runtime: SubagentRuntime,
  request: SpawnSubagentRequest,
): Promise<ToolExecutionResult> {
  const id = crypto.randomBytes(3).toString("hex");
  const startedAt = Date.now();
  runtime.reporter?.subagentStart?.({ id, task: request.task });

  const session = new Session();
  if (runtime.extraDirs && runtime.extraDirs.length > 0) {
    session.setExtraDirs(runtime.extraDirs);
  }
  const lines = [`タスク: ${request.task.trim()}`];
  if (request.targetPaths && request.targetPaths.length > 0) {
    lines.push("", "優先的に調査するパス:");
    for (const p of request.targetPaths) lines.push(`- ${p}`);
  }
  session.push({ role: "user", content: lines.join("\n") });

  const childSettings: Settings = {
    ...runtime.settings,
    system_prompt: SUBAGENT_SYSTEM_PROMPT,
    max_steps: SUBAGENT_MAX_TURNS,
    auto_compaction: false,
  };

  const childLogger = runtime.logger.forSubagent
    ? runtime.logger.forSubagent(id)
    : runtime.logger;

  let result: AgentLoopResult;
  try {
    result = await runAgentLoop({
      session,
      settings: childSettings,
      rootDir: runtime.rootDir,
      llmClient: runtime.llmClient,
      registry: createReadOnlyRegistry(),
      contextManager: new ContextManager(),
      logger: childLogger,
      emit: () => {
        // Subagent internals stay out of the parent SSE stream.
      },
      abortSignal: runtime.abortSignal,
      finalTurnWrapUpPrompt: SUBAGENT_FINAL_WRAP_UP_PROMPT,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - startedAt;
    // Turns that already completed before the failure still consumed tokens;
    // report the child's accumulated usage so the parent's rollup stays accurate
    // instead of silently dropping it on an unexpected throw.
    const usage: TurnUsage = { ...session.totalUsage };
    const turns = session.lastTurn;
    runtime.reporter?.subagentEnd?.({
      id,
      status: "error",
      turns,
      usage,
      durationMs,
    });
    return {
      ok: false,
      output: `${buildMeta("error", turns, usage, durationMs)}\nERROR: ${message}`,
      usage,
    };
  }

  const durationMs = Date.now() - startedAt;
  const status = mapStatus(result, runtime.abortSignal.aborted);
  const rawReport = lastAssistantText(session);
  const report =
    rawReport ||
    (status === "aborted"
      ? "(中止されました。レポートはありません)"
      : "(サブエージェントは最終レポートを返しませんでした)");

  runtime.reporter?.subagentEnd?.({
    id,
    status,
    turns: result.totalTurns,
    usage: result.usage,
    durationMs,
  });

  const meta = buildMeta(status, result.totalTurns, result.usage, durationMs);
  const budget = Math.max(
    256,
    SUBAGENT_REPORT_MAX_CHARS - Array.from(meta).length - 1,
  );
  const output = `${meta}\n${capText(report, budget)}`;
  return {
    ok: status === "completed" && rawReport.length > 0,
    output,
    usage: result.usage,
  };
}
