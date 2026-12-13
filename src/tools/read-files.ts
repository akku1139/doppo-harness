import fs from "node:fs/promises";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { resolveReadPath } from "./safety/read-paths.js";
import { normalizeFsPath } from "./safety/path-utils.js";

const MAX_FILES = 10;
const DEFAULT_MAX_LINES_PER_FILE = 400;
const MAX_TOTAL_CHARS = 24_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const ReadFilesInputSchema = z.object({
  paths: z.array(z.string().min(1)).min(1).max(MAX_FILES),
  max_lines_per_file: z.number().int().min(1).max(2000).optional(),
});

type ReadFilesInput = z.infer<typeof ReadFilesInputSchema>;

interface FileSection {
  path: string;
  absPath: string;
  body: string;
  /** Whether the file was actually read (false for read errors). */
  read: boolean;
}

async function readSection(
  rootDir: string,
  extraDirs: readonly string[],
  relPath: string,
  maxLines: number,
): Promise<FileSection> {
  let src: string;
  try {
    src = resolveReadPath(rootDir, extraDirs, relPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { path: relPath, absPath: relPath, body: `ERROR: ${msg}`, read: false };
  }
  let buf: Buffer;
  try {
    const stat = await fs.stat(src);
    if (stat.size > MAX_FILE_BYTES) {
      return {
        path: relPath,
        absPath: src,
        body: `ERROR: file too large (${stat.size} bytes; limit ${MAX_FILE_BYTES})`,
        read: false,
      };
    }
    buf = await fs.readFile(src);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { path: relPath, absPath: src, body: `ERROR: ${msg}`, read: false };
  }
  if (buf.includes(0)) {
    return {
      path: relPath,
      absPath: src,
      body: "ERROR: binary file (contains NUL bytes); read_files only supports text",
      read: false,
    };
  }

  const raw = buf.toString("utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const total = lines.length;
  if (total === 0) {
    return { path: relPath, absPath: src, body: "(empty file)", read: true };
  }

  const end = Math.min(total, maxLines);
  const numbered = lines
    .slice(0, end)
    .map((line, i) => `${i + 1} | ${line}`)
    .join("\n");
  const footer =
    end < total
      ? `\n…(truncated: showing lines 1-${end} of ${total}; read_file の offset/limit で追加取得)`
      : "";
  return { path: relPath, absPath: src, body: numbered + footer, read: true };
}

/**
 * Reads several files in one round-trip, each with `N | line` numbering, while
 * bounding per-file lines and total characters so the model's context is not
 * flooded. The single biggest lever for cutting turn count in investigations.
 */
export function createReadFilesTool(): HarnessTool<ReadFilesInput> {
  return {
    name: "read_files",
    description:
      "複数ファイル（最大10件）を一括で行番号付き（N | 内容）で読む。1ファイルずつ read_file を繰り返す代わりに使う。1ファイルは既定400行まで、合計文字数も上限あり。超過分は offset/limit 付きの read_file で追加取得する。",
    inputSchema: ReadFilesInputSchema,
    async execute(args, ctx) {
      const maxLines = args.max_lines_per_file ?? DEFAULT_MAX_LINES_PER_FILE;
      const sections: FileSection[] = [];

      for (const relPath of args.paths) {
        const section = await readSection(ctx.rootDir, ctx.session.extraDirs, relPath, maxLines);
        sections.push(section);
      }

      const parts: string[] = [];
      let used = 0;
      let omitted = 0;
      for (const section of sections) {
        const header = `===== ${section.path} =====`;
        const block = `${header}\n${section.body}`;
        if (used + block.length > MAX_TOTAL_CHARS && parts.length > 0) {
          omitted += 1;
          continue;
        }
        parts.push(block);
        used += block.length;
        // Only mark files that were actually included in the returned output.
        if (section.read) {
          ctx.session.markRead(normalizeFsPath(section.absPath));
        }
      }

      let output = parts.join("\n\n");
      if (omitted > 0) {
        output += `\n\n…(合計文字数上限 ${MAX_TOTAL_CHARS} に達したため ${omitted} ファイルを省略。read_file で個別に取得してください)`;
      }
      return { ok: true, output };
    },
  };
}
