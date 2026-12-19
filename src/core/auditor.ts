import type { Settings } from "../config/settings.js";
import type { ConsoleReporter } from "../observability/console-logger.js";
import type { LogWriter } from "../observability/jsonl-logger.js";
import { createAuditorRegistry } from "../tools/index.js";
import type { RequestBashApprovalFn } from "../tools/registry.js";
import { runAgentLoop } from "./agent-loop.js";
import { ContextManager } from "./context-manager.js";
import type { LlmClient } from "./llm-client.js";
import { Session } from "./session.js";
import type { TurnUsage } from "./types.js";

export const AUDITOR_MAX_STEPS = 10;
export const AUDITOR_SUMMARY_MAX_CHARS = 3_000;

export const AUDITOR_FINAL_WRAP_UP_PROMPT =
  "最終ターンです（ツールは使用できません）。これまでに得た実測結果のみに基づいて、根拠を簡潔にまとめ、最終行を必ず `VERDICT: PASS` または `VERDICT: FAIL` として出力してください。";

export const AUDITOR_SYSTEM_PROMPT = [
  "あなたは独立した検証監査員（Verification Auditor）です。",
  "親エージェントの「完了しました」という主張を鵜呑みにせず、verification_contract に記載された条件をワークスペース上で実際に検証してください。",
  "",
  "## ルール",
  "- 利用可能ツール: bash（検証コマンド実行用）、read_file / read_files / repo_overview / find_files / grep_search / list_dir。",
  "- ファイルの編集は行わないこと（検証と判定のみ）。",
  "- verification_contract にテスト・ビルド・型チェック等のコマンドが含まれる場合は、必ず bash で実行して実際の終了コードと出力を確認すること。",
  "- ワークスペースは shadow-staging コピーであり `.git` が存在しない場合があるため、不要な `git status` / `git diff` にターンを消費しないこと。",
  "- 必要な検証コマンドと根拠の確認が済んだら、追加の探索を行わず直ちに判定を出力すること（最終ターンはツールが無効化されます）。",
  "- すべての条件を根拠付きで確認できた場合のみ、最終行に `VERDICT: PASS` を出力する。",
  "- 1つでも未達・失敗・根拠不足がある場合は、具体的な不足点・エラー箇所・必要な修正を簡潔に箇条書きし、最終行に `VERDICT: FAIL` を出力する。",
].join("\n");

export interface AuditRequest {
  goal: string;
  verificationContract: string;
  claimedSummary: string;
}

export interface AuditResult {
  passed: boolean;
  verdict: "pass" | "fail" | "error";
  summary: string;
  turns: number;
  usage: TurnUsage;
}

export type RunAuditorFn = (req: AuditRequest) => Promise<AuditResult>;

export interface AuditorRuntime {
  rootDir: string;
  settings: Settings;
  llmClient: LlmClient;
  logger: LogWriter;
  reporter?: ConsoleReporter;
  abortSignal: AbortSignal;
  requestBashApproval?: RequestBashApprovalFn;
  doppoHome?: string;
  extraDirs?: readonly string[];
}

/**
 * Parses the auditor's final verdict line (fail-closed: only an explicit
 * `VERDICT: PASS` passes; anything ambiguous or missing fails).
 */
export function parseAuditVerdict(text: string): "pass" | "fail" {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "fail";
  // Only inspect the final non-empty line so a `VERDICT: PASS` string quoted
  // inside earlier test output cannot spoof a passing verdict.
  const finalLine = lines[lines.length - 1]!.replace(/^[`*_]+|[`*_]+$/g, "").trim();
  const m = /^VERDICT\s*:\s*(PASS|FAIL)\b/i.exec(finalLine);
  if (!m) return "fail";
  return m[1]!.toUpperCase() === "PASS" ? "pass" : "fail";
}

function buildAuditorPrompt(req: AuditRequest): string {
  const lines = [
    "以下の Verification Contract がワークスペース上で実際に満たされているか独立検証してください。",
    "",
  ];
  if (req.goal.trim()) {
    lines.push(`## Goal\n${req.goal.trim()}`, "");
  }
  lines.push(`## Verification Contract\n${req.verificationContract.trim()}`, "");
  if (req.claimedSummary.trim()) {
    lines.push(
      `## 親エージェントの完了主張（参考・鵜呑みにしないこと）\n${req.claimedSummary.trim().slice(0, 1_500)}`,
      "",
    );
  }
  lines.push(
    "検証が終わったら、根拠を簡潔にまとめ、最終行に `VERDICT: PASS` または `VERDICT: FAIL` を出力してください。",
  );
  return lines.join("\n");
}

/**
 * Returns the auditor's final verdict text only from the terminal non-tool-call
 * assistant message. Scanning backwards into earlier tool-calling narration
 * could mistakenly pick up a quoted `VERDICT: PASS` when the final turn was
 * empty.
 */
function finalAssistantText(session: Session): string {
  const last = session.messages[session.messages.length - 1];
  if (!last || last.role !== "assistant" || last.calls.length > 0) {
    return "";
  }
  return last.content ? last.content.trim() : "";
}

function capSummary(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= AUDITOR_SUMMARY_MAX_CHARS) return text;
  return `${chars.slice(0, AUDITOR_SUMMARY_MAX_CHARS - 1).join("")}…`;
}

/**
 * Runs an isolated verification auditor session against `rootDir` to verify
 * the active goal's `verification_contract` before allowing a run to complete.
 */
export async function runAuditor(
  runtime: AuditorRuntime,
  req: AuditRequest,
): Promise<AuditResult> {
  const session = new Session();
  if (runtime.extraDirs && runtime.extraDirs.length > 0) {
    session.setExtraDirs(runtime.extraDirs);
  }
  session.push({ role: "user", content: buildAuditorPrompt(req) });

  const auditorSettings: Settings = {
    ...runtime.settings,
    system_prompt: AUDITOR_SYSTEM_PROMPT,
    max_steps: AUDITOR_MAX_STEPS,
    auto_compaction: false,
  };

  const auditorLogger = runtime.logger.forSubagent
    ? runtime.logger.forSubagent("auditor")
    : runtime.logger;

  try {
    const outcome = await runAgentLoop({
      session,
      settings: auditorSettings,
      rootDir: runtime.rootDir,
      llmClient: runtime.llmClient,
      registry: createAuditorRegistry(),
      contextManager: new ContextManager(),
      logger: auditorLogger,
      emit: () => undefined,
      abortSignal: runtime.abortSignal,
      ...(runtime.reporter !== undefined
        ? { consoleReporter: runtime.reporter }
        : {}),
      ...(runtime.requestBashApproval !== undefined
        ? { requestBashApproval: runtime.requestBashApproval }
        : {}),
      ...(runtime.doppoHome !== undefined
        ? { doppoHome: runtime.doppoHome }
        : {}),
      finalTurnWrapUpPrompt: AUDITOR_FINAL_WRAP_UP_PROMPT,
    });

    const rawText = finalAssistantText(session);
    if (outcome.endReason !== "completed" || !rawText) {
      return {
        passed: false,
        verdict:
          outcome.endReason === "error" || outcome.endReason === "max_steps"
            ? "error"
            : "fail",
        summary: capSummary(
          rawText ||
            outcome.error ||
            `Auditor did not complete verification (reason: ${outcome.endReason}).`,
        ),
        turns: outcome.totalTurns,
        usage: outcome.usage,
      };
    }

    const verdict = parseAuditVerdict(rawText);
    return {
      passed: verdict === "pass",
      verdict,
      summary: capSummary(rawText),
      turns: outcome.totalTurns,
      usage: outcome.usage,
    };
  } catch (err) {
    return {
      passed: false,
      verdict: "error",
      summary: err instanceof Error ? err.message : String(err),
      turns: session.lastTurn,
      usage: { ...session.totalUsage },
    };
  }
}
