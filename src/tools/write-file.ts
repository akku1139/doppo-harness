import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { createBackup, resolveSafePath, restoreBackup } from "./safety/backup.js";
import { checkSyntax } from "./safety/syntax-check.js";
import {
  formatDiagnosticsBlock,
  getTypeScriptDiagnostics,
} from "./safety/diagnostics.js";

const WriteFileInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

type WriteFileInput = z.infer<typeof WriteFileInputSchema>;

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes text to a file (creating parent directories as needed).
 * Existing files are backed up before writing and rolled back if syntax check fails.
 */
export function createWriteFileTool(): HarnessTool<WriteFileInput> {
  return {
    name: "write_file",
    description:
      "テキストをファイルに書き込む。親ディレクトリは自動で作成される。既存ファイルの場合はバックアップを作成し、構文エラー時はロールバックする。",
    inputSchema: WriteFileInputSchema,
    async execute(args, ctx) {
      const dest = resolveSafePath(ctx.rootDir, args.path);

      // Validate in memory BEFORE touching the filesystem so a syntax error
      // never leaves a stray .bak file or an empty parent directory behind.
      const syntax = checkSyntax(dest, args.content);
      if (!syntax.ok) {
        return {
          ok: false,
          output: `ERROR: syntax check failed (rolled back; nothing was written): ${syntax.error}`,
        };
      }

      await fs.mkdir(path.dirname(dest), { recursive: true });

      const existed = await fileExists(dest);
      const backupPath = existed ? await createBackup(dest, ctx.rootDir) : null;

      try {
        await fs.writeFile(dest, args.content, "utf8");
      } catch (err) {
        if (backupPath) {
          await restoreBackup(backupPath, dest).catch(() => undefined);
        }
        throw err;
      }

      const bytes = Buffer.byteLength(args.content, "utf8");
      const diagnostics = getTypeScriptDiagnostics(dest, ctx.rootDir);
      const diagnosticBlock = formatDiagnosticsBlock(
        dest,
        ctx.rootDir,
        diagnostics,
      );
      return {
        ok: true,
        output:
          `wrote ${bytes} bytes to ${dest}${backupPath ? ` (backup: ${backupPath})` : ""}` +
          diagnosticBlock,
      };
    },
  };
}
