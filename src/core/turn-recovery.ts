import { COMPACTION_RESUME_HEADING } from "./context-manager.js";
import type { FileChangeRecord, Msg } from "./types.js";

export { COMPACTION_RESUME_HEADING };

export const MAX_EMPTY_TURN_RETRIES = 2;

export const EMPTY_TURN_NUDGE =
  "タスクはまだ完了していません。次のツールを実行するか、最終レポートを出力して完了してください。途中経過の短いコメントを添えてからツールを呼び出してください。";

export const COMPACTION_RESUME_PROMPT =
  "コンテキスト圧縮が完了しました。上記の要約の「## 5. 再開手順」に従い、直ちに次のアクションを実行してください。";

/**
 * Words/phrasings that signal a genuine final statement (report, completion,
 * concluded statement). Deliberately excludes bare "〜します" intent narration,
 * which is what a model emits right before it should call a tool.
 */
const CONCLUSION_MARKERS = [
  "完了",
  "終了",
  "まとめ",
  "レポート",
  "報告",
  "結果",
  "以上",
  "変更点",
  "差分",
  "検証",
  "テスト",
  "修正しました",
  "実装しました",
  "対応しました",
  "です",
  "でした",
  "ました",
  "ありません",
  "done",
  "finished",
  "completed",
  "lgtm",
];

/**
 * Forward-looking narration ("I'll check X", "Let me look", "次に読む") that a
 * model emits when it means to act next but forgot to call the tool.
 */
const INTENT_PATTERN =
  /(確認します|実行します|調べます|見ます|読みます|進めます|始めます|やります|行います|します|しよう|する予定|確認する|実行する|調べる|見る|読む|進める|(次に|これから|まず|では|それでは))|\b(let me|i'll|i will|i'm going to|i am going to|next,? i|now i)\b/i;

/**
 * Heuristic for "the model actually finished the task". Used only to decide
 * whether a tool-less turn is an empty stub that needs a nudge, so it stays
 * generous for real answers: report headings, completion words, past-tense
 * statements, or a reasonably long body all count as final.
 */
export function isConclusiveAnswer(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 120) return true;
  if (/(^|\n)#{1,6}\s/.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  return CONCLUSION_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

function looksLikeIntent(text: string): boolean {
  const trimmed = text.trim();
  if (/(…|\.\.\.)\s*$/.test(trimmed)) return true;
  return INTENT_PATTERN.test(trimmed);
}

/**
 * Whether the session already did real work (any assistant tool call, any tool
 * result, or a text-protocol `TOOL RESULT` message). Mid-task, a short tool-less
 * reply is suspicious; at the very start it may simply be a conversational reply.
 */
export function hasPriorToolWork(messages: readonly Msg[]): boolean {
  return messages.some((m) => {
    if (m.role === "assistant") return m.calls.length > 0;
    if (m.role === "tool") return true;
    if (m.role === "user") return m.content.startsWith("TOOL RESULT");
    return false;
  });
}

/** Self-contained chat replies that are legitimately complete on their own. */
const CHAT_COMPLETE_PATTERN =
  /^(こんにちは|こんばんは|おはよう|はじめまして|ありがとう|ありがとうございます|よろしく|了解|承知|ok|okay|thanks|thank you|hi|hello|hey)/i;

/**
 * A turn that neither called a tool nor produced a final answer. To avoid
 * harassing plain chat, this only fires when there is evidence the task is
 * unfinished: an empty reply, a reply that acts mid-task with prior tool use,
 * a reply that reads like an intent to act next ("確認します"), or a dangling
 * fragment with no sentence terminator ("うーん").
 */
export function isEmptyTurn(
  text: string,
  toolCallCount: number,
  hasPriorWork = false,
): boolean {
  if (toolCallCount > 0) return false;
  if (isConclusiveAnswer(text)) return false;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (CHAT_COMPLETE_PATTERN.test(trimmed)) return false;
  if (hasPriorWork) return true;
  if (looksLikeIntent(trimmed)) return true;
  // A complete short statement (ends with punctuation) is a real answer; a bare
  // fragment ("うーん", "ふむ") is not.
  return !/[。！？.!?]\s*$/.test(trimmed);
}

/**
 * Structural handoff appended to a compaction summary so the turn immediately
 * after compression can resume without re-reading the discarded history.
 */
export function buildResumeHandoff(args: {
  scratchpad: string;
  fileChanges: readonly FileChangeRecord[];
  recentAssistantText: string | null;
}): string {
  const done: string[] = [];
  const next: string[] = [];

  const completedFiles = args.fileChanges.filter(
    (f) => f.action !== "rolled_back",
  );
  for (const f of completedFiles.slice(-10)) {
    done.push(`- ${f.action === "written" ? "作成/上書き" : "編集"}: ${f.path}`);
  }

  const scratch = args.scratchpad.trim();
  if (scratch) {
    next.push(`- Scratchpad の内容に従って継続する: ${scratch.slice(0, 600)}`);
  }

  const last = args.recentAssistantText?.trim();
  if (last) {
    done.push(`- 直近の作業メモ: ${last.slice(0, 400)}`);
  }

  if (next.length === 0) {
    next.push(
      "- 未完了のタスクを特定し、必要なツール（read_files / grep_search / edit_file / bash など）から再開する",
    );
  }

  return [
    COMPACTION_RESUME_HEADING,
    "### 圧縮直前までに完了した作業",
    ...(done.length > 0 ? done : ["- (記録なし)"]),
    "### 次に実行すべき具体的なアクション",
    ...next,
  ].join("\n");
}

/**
 * Guarantees the summary carries the resume handoff section. Providers sometimes
 * omit the last heading, which would strand the agent right after compaction.
 */
export function ensureResumeHandoff(summary: string, handoff: string): string {
  const trimmed = summary.trim();
  if (trimmed.includes(COMPACTION_RESUME_HEADING)) {
    return trimmed;
  }
  return `${trimmed}\n\n${handoff}`;
}
