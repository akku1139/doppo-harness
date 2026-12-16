import fs from "node:fs/promises";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { createBackup, resolveSafePath, restoreBackup } from "./safety/backup.js";
import { normalizeFsPath } from "./safety/path-utils.js";
import { checkSyntax } from "./safety/syntax-check.js";
import {
  formatDiagnosticsBlock,
  getTypeScriptDiagnostics,
} from "./safety/diagnostics.js";
import {
  applySearchReplace,
  findMatchLineNumbers,
  findNearestMatchSnippet,
} from "./safety/search-replace.js";

const EditSchema = z.object({
  path: z.string().min(1),
  search: z.string().min(1),
  replace: z.string(),
  replace_all: z.boolean().optional(),
});

const ApplyPatchInputSchema = z.object({
  edits: z.array(EditSchema).min(1),
});

type ApplyPatchInput = z.infer<typeof ApplyPatchInputSchema>;

interface FileState {
  path: string;
  target: string;
  original: string;
  hasCRLF: boolean;
  contentLf: string;
  replacements: number;
}

interface PreparedWrite {
  state: FileState;
  updated: string;
  backupPath: string;
}

/**
 * Applies many search_replace hunks across one or more files in a single call.
 *
 * Safety mirrors `edit_file`, extended to a transaction across all files:
 * every target must already be read, all hunks are applied in memory first,
 * each changed file is backed up before writing, and a syntax error in any
 * file rolls every file in the batch back to its original contents.
 */
export function createApplyPatchTool(): HarnessTool<ApplyPatchInput> {
  return {
    name: "apply_patch",
    description:
      "複数ファイル・複数箇所を1回で編集する（edits: [{path, search, replace, replace_all?}]）。各ファイルは read_file 済みが前提。CRLF を維持し、構文エラー時は全ファイルを一括ロールバックする。単一箇所の編集は edit_file を使う。",
    inputSchema: ApplyPatchInputSchema,
    async execute(args, ctx) {
      const states = new Map<string, FileState>();

      // Phase 1: load + validate every touched file, then apply hunks in memory.
      for (const edit of args.edits) {
        const target = resolveSafePath(ctx.rootDir, edit.path);
        const key = normalizeFsPath(target);

        if (!ctx.session.hasRead(key)) {
          return {
            ok: false,
            output: `ERROR: read-before-edit required. Read ${target} with read_file first, then retry apply_patch.`,
          };
        }

        let state = states.get(key);
        if (!state) {
          let original: string;
          try {
            original = await fs.readFile(target, "utf8");
          } catch {
            return {
              ok: false,
              output: `ERROR: file not found: ${target}. Create it with write_file first.`,
            };
          }
          const hasCRLF = original.includes("\r\n");
          state = {
            path: edit.path,
            target,
            original,
            hasCRLF,
            contentLf: hasCRLF ? original.replace(/\r\n/g, "\n") : original,
            replacements: 0,
          };
          states.set(key, state);
        }

        const search = edit.search.replace(/\r\n/g, "\n");
        const replace = edit.replace.replace(/\r\n/g, "\n");
        const result = applySearchReplace(
          state.contentLf,
          search,
          replace,
          Boolean(edit.replace_all),
        );
        if (!result.ok) {
          const hintText =
            result.hints.length > 0
              ? `\n近い行:\n${result.hints.join("\n")}`
              : "";
          let extra = "";
          if (result.error.includes("not found")) {
            const snippet = findNearestMatchSnippet(state.contentLf, search);
            if (snippet) {
              extra =
                `\n\n${snippet}\n` +
                "上記の実ファイル行をそのまま search にコピーして再試行してください。";
            }
          } else if (result.error.includes("複数箇所")) {
            const matchLines = findMatchLineNumbers(state.contentLf, search);
            if (matchLines.length > 0) {
              extra = `\n一致した行: ${matchLines
                .map((n) => `L${n}`)
                .join(", ")}`;
            }
          }
          return {
            ok: false,
            output: `ERROR: ${result.error} (${target})${hintText}${extra}\n(apply_patch: no files were modified)`,
          };
        }
        state.contentLf = result.updated;
        state.replacements += result.replaced;
      }

      // Phase 2: syntax-check every file that actually changes BEFORE writing
      // anything. Files whose hunks leave the content byte-identical are skipped
      // entirely so we never create a pointless backup or touch their mtime.
      const writes: PreparedWrite[] = [];
      const unchanged: FileState[] = [];
      for (const state of states.values()) {
        const updated = state.hasCRLF
          ? state.contentLf.replace(/\n/g, "\r\n")
          : state.contentLf;
        if (updated === state.original) {
          unchanged.push(state);
          continue;
        }
        const syntax = checkSyntax(state.target, updated);
        if (!syntax.ok) {
          return {
            ok: false,
            output: `ERROR: syntax check failed: ${syntax.error} (${state.target})\n(apply_patch: no files were modified)`,
          };
        }
        writes.push({ state, updated, backupPath: "" });
      }

      // Back up only the files we are about to modify.
      for (const write of writes) {
        write.backupPath = await createBackup(write.state.target, ctx.rootDir);
      }

      const rollbackWrites = async (targets: readonly PreparedWrite[]): Promise<string[]> => {
        const failures: string[] = [];
        for (const w of targets) {
          try {
            await restoreBackup(w.backupPath, w.state.target);
          } catch (restoreErr) {
            const detail =
              restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
            failures.push(`${w.state.target}: ${detail}`);
          }
        }
        return failures;
      };

      const rollbackNote = (failures: string[]): string =>
        failures.length === 0
          ? "rolled back all files"
          : `rollback incomplete for ${failures.length} file(s): ${failures.join("; ")}`;

      // Phase 3: write changed files; roll back every attempted file on failure.
      const attempted: PreparedWrite[] = [];
      const written: PreparedWrite[] = [];
      for (const write of writes) {
        attempted.push(write);
        try {
          await fs.writeFile(write.state.target, write.updated, "utf8");
          written.push(write);
        } catch (err) {
          const rollbackFailures = await rollbackWrites(attempted);
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            output: `ERROR: write failed (${rollbackNote(rollbackFailures)}): ${msg}`,
          };
        }
      }

      // Re-run the syntax check against what actually landed on disk; a failure
      // here (e.g. encoding surprise, or the file vanished mid-verify) rolls
      // every written file back.
      for (const write of written) {
        let onDisk: string;
        try {
          onDisk = await fs.readFile(write.state.target, "utf8");
        } catch (err) {
          const rollbackFailures = await rollbackWrites(written);
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            output: `ERROR: verify failed after write (${rollbackNote(rollbackFailures)}): ${msg}`,
          };
        }
        const syntax = checkSyntax(write.state.target, onDisk);
        if (!syntax.ok) {
          const rollbackFailures = await rollbackWrites(written);
          return {
            ok: false,
            output: `ERROR: syntax check failed after write (${rollbackNote(rollbackFailures)}): ${syntax.error}`,
          };
        }
      }

      const lines = writes.map(
        (w) =>
          `patched ${w.state.target} (${w.state.replacements} replacement(s); backup: ${w.backupPath})`,
      );
      for (const state of unchanged) {
        lines.push(`unchanged ${state.target} (no diff; skipped backup/write)`);
      }
      if (writes.length === 0) {
        return {
          ok: true,
          output: lines.join("\n") || "apply_patch: no files were modified",
        };
      }
      let output = lines.join("\n");
      for (const write of writes) {
        const diagnostics = getTypeScriptDiagnostics(
          write.state.target,
          ctx.rootDir,
        );
        output += formatDiagnosticsBlock(
          write.state.target,
          ctx.rootDir,
          diagnostics,
        );
      }
      return { ok: true, output };
    },
  };
}
