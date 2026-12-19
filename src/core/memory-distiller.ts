import { truncateHeadTail } from "./context-manager.js";
import type { LlmClient } from "./llm-client.js";
import {
  MEMORY_TAGS,
  normalizeTopicName,
  type MemoryScope,
  type MemoryTag,
  type ProjectMemoryStore,
} from "./memory-store.js";
import type { Msg, TurnUsage } from "./types.js";

export interface DistilledMemoryItem {
  scope: MemoryScope;
  topic?: string;
  section: string;
  tag?: MemoryTag;
  content: string;
}

export interface DistillResult {
  savedCount: number;
  skippedCount: number;
  items: DistilledMemoryItem[];
  usage?: TurnUsage;
}

const VALID_TAGS = new Set<string>(MEMORY_TAGS);
const MAX_DISTILLED_ITEMS = 5;
const MAX_ITEM_CHARS = 400;

/** Conservative pattern guard so auto-memory never persists credentials/tokens. */
const SECRET_PATTERN =
  /(?:\b(?:sk-[a-z0-9_-]{16,}|ghp_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|npm_[a-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN [A-Z ]+ PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,})/i;

export const MEMORY_DISTILL_SYSTEM_PROMPT = [
  "あなたはコーディングエージェントの永続メモリ抽出担当です。",
  "会話履歴から、今後の別スレッドでも再利用価値の高い『永続知見』だけを最大5件まで抽出し、JSON配列のみで返してください。",
  "",
  "抽出対象（これ以外は出力しない）:",
  "- ユーザーから訂正・指定された方針や好み（全プロジェクト共通は scope:\"global\"、このリポジトリ固有は scope:\"project\"、tag:\"user\" または \"feedback\"）",
  "- 実際に成功確認できたビルド・テスト・起動コマンド（topic:\"commands\", tag:\"command\"）",
  "- ハマった環境依存エラー・仕様罠とその解決策（topic:\"gotchas\", tag:\"gotcha\"）",
  "- 重要な設計判断・制約（topic:\"decisions\" または \"architecture\", tag:\"decision\" / \"architecture\"）",
  "",
  "厳禁（含めないこと）:",
  "- 一時的な作業進捗・TODO状態・すでに解決済みの雑談",
  "- ソースコードの丸写しや未確認の推測",
  "- APIキー・トークン・パスワード等の秘密情報",
  "- 既存メモリに既に書かれている内容の重複",
  "",
  "出力形式（JSON配列のみ、前置きやコードフェンス不要。抽出すべきものがなければ []）:",
  '[{"scope":"project","topic":"commands","section":"Build & Test","tag":"command","content":"- テスト実行は npm test（PowerShell では && 不可、; を使用）"}]',
].join("\n");

function extractJsonArrayText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  return candidate.slice(start, end + 1);
}

/**
 * Deterministically parses and sanitizes a JSON array of distilled memories.
 * Rejects malformed entries, empty strings, and secret-looking tokens.
 */
export function parseDistilledMemories(rawText: string): DistilledMemoryItem[] {
  const jsonSlice = extractJsonArrayText(rawText);
  if (!jsonSlice) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: DistilledMemoryItem[] = [];
  for (const entry of parsed) {
    if (out.length >= MAX_DISTILLED_ITEMS) break;
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawContent = typeof obj.content === "string" ? obj.content.trim() : "";
    if (!rawContent || rawContent.length < 4) continue;
    if (SECRET_PATTERN.test(rawContent)) continue;

    const scope: MemoryScope = obj.scope === "global" ? "global" : "project";
    const rawTopic = typeof obj.topic === "string" ? normalizeTopicName(obj.topic) : "";
    const rawSection =
      typeof obj.section === "string" && obj.section.trim()
        ? obj.section.trim().replace(/^#+\s*/, "").slice(0, 64)
        : rawTopic || "Notes";
    // The secret guard applies to every caller-controlled string, not just the
    // body: a secret smuggled into a topic/section heading would otherwise be
    // persisted verbatim.
    if (SECRET_PATTERN.test(rawTopic) || SECRET_PATTERN.test(rawSection)) continue;
    const rawTag =
      typeof obj.tag === "string" && VALID_TAGS.has(obj.tag.toLowerCase())
        ? (obj.tag.toLowerCase() as MemoryTag)
        : undefined;

    const clipped =
      Array.from(rawContent).length > MAX_ITEM_CHARS
        ? `${Array.from(rawContent).slice(0, MAX_ITEM_CHARS - 1).join("")}…`
        : rawContent;

    out.push({
      scope,
      ...(rawTopic ? { topic: rawTopic } : {}),
      section: rawSection,
      ...(rawTag ? { tag: rawTag } : {}),
      content: clipped,
    });
  }
  return out;
}

/**
 * Formats conversation messages + existing memory summary into a compact user
 * prompt for the side memory-distillation LLM call.
 */
export function buildMemoryDistillPrompt(
  messages: readonly Msg[],
  existingProjectSummary: string,
  existingGlobalSummary: string,
): string {
  const lines: string[] = [];
  if (existingGlobalSummary.trim()) {
    lines.push("[既存の Global Memory 要約]", existingGlobalSummary.trim(), "");
  }
  if (existingProjectSummary.trim()) {
    lines.push("[既存の Project Memory 要約]", existingProjectSummary.trim(), "");
  }
  lines.push("[対象の会話履歴]");
  for (const m of messages) {
    if (m.role === "user") {
      lines.push(`USER: ${truncateHeadTail(m.content, 1_200).text}`);
    } else if (m.role === "assistant") {
      const body = m.content ? truncateHeadTail(m.content, 1_200).text : "";
      const calls =
        m.calls.length > 0
          ? ` [tools: ${m.calls.map((c) => c.name).join(", ")}]`
          : "";
      if (body || calls) lines.push(`ASSISTANT: ${body}${calls}`);
    } else if (m.role === "tool") {
      if (m.name === "bash" || m.name === "write_memory") {
        lines.push(`TOOL (${m.name}): ${truncateHeadTail(m.output, 600).text}`);
      }
    }
  }
  return lines.join("\n");
}

/** Persists distilled items into `ProjectMemoryStore` with automatic deduplication. */
export function applyDistilledMemories(
  store: ProjectMemoryStore,
  rootDir: string,
  items: readonly DistilledMemoryItem[],
): { savedCount: number; skippedCount: number } {
  let savedCount = 0;
  let skippedCount = 0;

  for (const item of items) {
    const existing = store.readScopedStrict(rootDir, {
      scope: item.scope,
      ...(item.topic ? { topic: item.topic } : {}),
    });
    if (!existing.ok) {
      skippedCount += 1;
      continue;
    }
    const applied = store.applyWrite(existing.content, {
      mode: "append",
      section: item.section,
      content: item.content,
      ...(item.tag ? { tag: item.tag } : {}),
      dedupe: true,
      stampDate: true,
    });
    if (!applied.ok || applied.skippedDuplicate) {
      skippedCount += 1;
      continue;
    }
    const written = store.writeScoped(rootDir, applied.content, {
      scope: item.scope,
      ...(item.topic ? { topic: item.topic } : {}),
    });
    if (written.ok) {
      savedCount += 1;
    } else {
      console.warn(
        `[doppo] failed to persist distilled memory (scope=${item.scope}${item.topic ? ` topic=${item.topic}` : ""}): ${written.error}`,
      );
      skippedCount += 1;
    }
  }

  return { savedCount, skippedCount };
}

/**
 * Runs a fail-open side LLM call to distill durable memories from `messages`
 * and save them into `store`. Never throws.
 */
export async function distillMemoriesWithLlm(params: {
  llmClient: LlmClient;
  store: ProjectMemoryStore;
  rootDir: string;
  messages: readonly Msg[];
  abortSignal?: AbortSignal;
}): Promise<DistillResult> {
  const { llmClient, store, rootDir, messages, abortSignal } = params;
  if (messages.length < 2 || abortSignal?.aborted) {
    return { savedCount: 0, skippedCount: 0, items: [] };
  }
  try {
    const existingProject = store.summarize(store.read(rootDir));
    const existingGlobal = store.summarize(store.readGlobal());
    const userPrompt = buildMemoryDistillPrompt(
      messages,
      existingProject,
      existingGlobal,
    );
    const result = await llmClient.streamTurn(
      {
        system: MEMORY_DISTILL_SYSTEM_PROMPT,
        messages: [{ role: "user", content: userPrompt }],
        tools: {},
        maxTokens: 1_024,
        abortSignal: abortSignal ?? new AbortController().signal,
      },
      () => {
        // Internal background distillation; do not stream to user chat
      },
    );
    const items = abortSignal?.aborted ? [] : parseDistilledMemories(result.text);
    if (items.length === 0) {
      return { savedCount: 0, skippedCount: 0, items: [], usage: result.usage };
    }
    const { savedCount, skippedCount } = applyDistilledMemories(store, rootDir, items);
    return { savedCount, skippedCount, items, usage: result.usage };
  } catch (err) {
    // Fail-open by contract (never throws into the run loop), but leave a
    // concise diagnostic instead of silently collapsing to zero.
    console.warn(
      `[doppo] memory distillation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { savedCount: 0, skippedCount: 0, items: [] };
  }
}
