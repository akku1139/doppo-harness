import fs from "node:fs/promises";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { resolveReadPath } from "./safety/read-paths.js";
import { normalizeFsPath } from "./safety/path-utils.js";

const DEFAULT_MAX_LINES = 2000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const ReadFileInputSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
});

type ReadFileInput = z.infer<typeof ReadFileInputSchema>;

/**
 * Reads a UTF-8 file as `N | line` so the model can target edits precisely.
 * `offset` (1-based) and `limit` (line count) page large files.
 *
 * Oversized files and binary files (containing NUL bytes) are rejected before
 * their bytes are materialized as a string, so the model never pulls a huge or
 * non-text blob into its context by accident.
 */
export function createReadFileTool(): HarnessTool<ReadFileInput> {
  return {
    name: "read_file",
    description:
      "ファイルを行番号付き（N | 内容）で読む。大きなファイルは offset / limit で範囲指定。",
    inputSchema: ReadFileInputSchema,
    async execute(args, ctx) {
      const src = resolveReadPath(ctx.rootDir, ctx.session.extraDirs, args.path);

      const stat = await fs.stat(src);
      if (stat.size > MAX_FILE_BYTES) {
        return {
          ok: false,
          output: `ERROR: file too large (${stat.size} bytes; limit ${MAX_FILE_BYTES}). Narrow the search with grep_search / find_files.`,
        };
      }

      const buf = await fs.readFile(src);
      if (buf.includes(0)) {
        return {
          ok: false,
          output: `ERROR: binary file (contains NUL bytes); read_file only supports text: ${src}`,
        };
      }

      // Strip a leading UTF-8 BOM so it never shows up as part of line 1 and the
      // agent can target the first line without the invisible \uFEFF prefix.
      const raw = buf.toString("utf8").replace(/^\uFEFF/, "");
      const lines = raw.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
      }

      const total = lines.length;
      if (total === 0) {
        ctx.session.markRead(normalizeFsPath(src));
        return { ok: true, output: "(empty file)" };
      }

      const offset = args.offset ?? 1;
      const startIndex = offset - 1;
      if (startIndex >= total) {
        return {
          ok: true,
          output: `(file has ${total} line${total === 1 ? "" : "s"}; offset ${offset} is past the end)`,
        };
      }

      ctx.session.markRead(normalizeFsPath(src));

      const maxLines = args.limit ?? DEFAULT_MAX_LINES;
      const endIndex = Math.min(total, startIndex + maxLines);
      const slice = lines.slice(startIndex, endIndex);
      const numbered = slice
        .map((line, i) => `${startIndex + i + 1} | ${line}`)
        .join("\n");

      let output = numbered;
      if (endIndex < total) {
        output += `\n…(truncated: showing lines ${startIndex + 1}-${endIndex} of ${total}; use offset/limit for more)`;
      }
      return { ok: true, output };
    },
  };
}
