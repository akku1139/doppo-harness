import { z } from "zod";
import { MEMORY_MAX_CHARS, type ProjectMemoryStore } from "../core/memory-store.js";
import type { HarnessTool, ToolContext } from "./registry.js";

const NO_STORE =
  "ERROR: memory store is not available in this context (project memory is disabled).";

function storeOf(ctx: ToolContext): ProjectMemoryStore | null {
  return ctx.memoryStore ?? null;
}

function withLineNumbers(content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const width = String(lines.length).length;
  return lines
    .map((l, i) => `${String(i + 1).padStart(width, " ")} | ${l}`)
    .join("\n");
}

const ReadMemoryInputSchema = z.object({}).passthrough();

/**
 * Read-only, parallel-safe: returns the whole persistent project memory with
 * line numbers so section edits can cite exact ranges.
 */
export function createReadMemoryTool(): HarnessTool<Record<string, unknown>> {
  return {
    name: "read_memory",
    description:
      "現在のプロジェクトの永続メモリ（ビルド/テストコマンド・設計ルール・過去のハマりどころ・ユーザー方針）全文を行番号付きで読む。読み取り専用で並列実行安全。",
    inputSchema: ReadMemoryInputSchema,
    async execute(_args, ctx) {
      const store = storeOf(ctx);
      if (!store) return { ok: false, output: NO_STORE };
      const content = store.read(ctx.rootDir);
      if (!content.trim()) {
        return {
          ok: true,
          output:
            "(empty) このプロジェクトにはまだ永続メモリがありません。write_memory で記録してください。",
        };
      }
      const chars = [...content].length;
      return {
        ok: true,
        output: withLineNumbers(content) + `\n\n(${chars} / ${MEMORY_MAX_CHARS} chars)`,
      };
    },
  };
}

const WriteMemoryInputSchema = z.object({
  content: z.string().min(1, "content は必須です"),
  /** Markdown section heading (without `##`) to append into / replace. */
  section: z.string().optional(),
  mode: z.enum(["append", "replace"]).optional(),
});

type WriteMemoryInput = z.infer<typeof WriteMemoryInputSchema>;

/**
 * Section append (default) or full/section replace of the project memory.
 * The MEMORY_MAX_CHARS cap is enforced by the store; oversized writes fail closed
 * with a trim request instead of silently dropping history.
 */
export function createWriteMemoryTool(): HarnessTool<WriteMemoryInput> {
  return {
    name: "write_memory",
    description: `プロジェクト永続メモリを更新する。content + section でセクション追記（既定）または mode:"replace" でセクション/全文置換。上限${MEMORY_MAX_CHARS}文字。セッション開始時に載るのは見出し索引のみなので、必要な詳細はここに追記し read_memory で参照する。`,
    inputSchema: WriteMemoryInputSchema,
    async execute(args, ctx) {
      const store = storeOf(ctx);
      if (!store) return { ok: false, output: NO_STORE };
      const existing = store.readStrict(ctx.rootDir);
      if (!existing.ok) return { ok: false, output: existing.error };
      const applied = store.applyWrite(existing.content, {
        mode: args.mode,
        section: args.section,
        content: args.content,
      });
      if (!applied.ok) return { ok: false, output: applied.error };
      const written = store.write(ctx.rootDir, applied.content);
      if (!written.ok) return { ok: false, output: written.error };
      // Keep the ephemeral tail-injection mirror fresh for the next request.
      ctx.session.setProjectMemory(written.content);
      return {
        ok: true,
        output: `memory updated (${args.mode === "replace" ? "replace" : "append"}${args.section ? ` @${args.section}` : ""}, total ${[...written.content].length} / ${MEMORY_MAX_CHARS} chars)`,
      };
    },
  };
}
