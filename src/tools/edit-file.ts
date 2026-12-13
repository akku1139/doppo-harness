import fs from "node:fs/promises";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { createBackup, resolveSafePath, restoreBackup } from "./safety/backup.js";
import { normalizeFsPath } from "./safety/path-utils.js";
import { checkSyntax } from "./safety/syntax-check.js";
import {
  applySearchReplace,
  findMatchLineNumbers,
  findNearestMatchSnippet,
} from "./safety/search-replace.js";

const EditFileInputSchema = z.object({
  path: z.string().min(1),
  search: z.string().min(1),
  replace: z.string(),
  replace_all: z.boolean().optional(),
});

type EditFileInput = z.infer<typeof EditFileInputSchema>;

/**
 * Safe search_replace editor. Enforces read-before-edit, preserves the original
 * line endings, tries exact then trailing-whitespace-insensitive matching, and
 * keeps the backup + syntax-check + auto-rollback safety net.
 */
export function createEditFileTool(): HarnessTool<EditFileInput> {
  return {
    name: "edit_file",
    description:
      "read_file 済みファイルを search_replace で編集する。CRLF を維持し、曖昧一致は拒否、構文エラーは自動ロールバックする。複数箇所・複数ファイルは apply_patch を使う。",
    inputSchema: EditFileInputSchema,
    async execute(args, ctx) {
      const target = resolveSafePath(ctx.rootDir, args.path);

      let original: string;
      try {
        original = await fs.readFile(target, "utf8");
      } catch {
        return {
          ok: false,
          output: `ERROR: file not found: ${target}. Create it with write_file first.`,
        };
      }

      if (!ctx.session.hasRead(normalizeFsPath(target))) {
        return {
          ok: false,
          output: `ERROR: read-before-edit required. Read ${target} with read_file first to confirm its current contents and line numbers, then retry edit_file.`,
        };
      }

      const hasCRLF = original.includes("\r\n");
      const content = hasCRLF ? original.replace(/\r\n/g, "\n") : original;
      const search = args.search.replace(/\r\n/g, "\n");
      const replace = args.replace.replace(/\r\n/g, "\n");

      const result = applySearchReplace(
        content,
        search,
        replace,
        Boolean(args.replace_all),
      );
      if (!result.ok) {
        const hintText =
          result.hints.length > 0 ? `\n近い行:\n${result.hints.join("\n")}` : "";
        let extra = "";
        if (result.error.includes("not found")) {
          const snippet = findNearestMatchSnippet(content, search);
          if (snippet) {
            extra =
              `\n\n${snippet}\n` +
              "上記の実ファイル行をそのまま old_string にコピーして再試行してください。";
          }
        } else if (result.error.includes("複数箇所")) {
          const matchLines = findMatchLineNumbers(content, search);
          if (matchLines.length > 0) {
            extra =
              `\n一致した行: ${matchLines.map((n) => `L${n}`).join(", ")}` +
              "\n前後の文脈行を含めて一意に指定してください。";
          }
        }
        return {
          ok: false,
          output: `ERROR: ${result.error} (${target})${hintText}${extra}`,
        };
      }

      const updated = hasCRLF
        ? result.updated.replace(/\n/g, "\r\n")
        : result.updated;

      // Validate in memory BEFORE writing or backing up so a syntax error never
      // leaves a stray .bak file behind.
      const syntax = checkSyntax(target, updated);
      if (!syntax.ok) {
        return {
          ok: false,
          output: `ERROR: syntax check failed (rolled back; nothing was written): ${syntax.error}`,
        };
      }

      const backupPath = await createBackup(target, ctx.rootDir);
      try {
        await fs.writeFile(target, updated, "utf8");
      } catch (err) {
        await restoreBackup(backupPath, target).catch(() => undefined);
        throw err;
      }

      return {
        ok: true,
        output: `edited ${target} (${result.replaced} replacement(s); backup: ${backupPath})`,
      };
    },
  };
}
