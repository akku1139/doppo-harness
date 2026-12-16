import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { resolveReadPath } from "./safety/read-paths.js";
import { isWithinRoot } from "./safety/path-utils.js";

const DEFAULT_LIMIT = 50;
const MAX_FILE_BYTES = 1_000_000;
const MAX_LINE_CHARS = 300;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".harness-backups",
  "dist",
  "coverage",
]);

const GrepSearchInputSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

type GrepSearchInput = z.infer<typeof GrepSearchInputSchema>;

async function walkFiles(
  dir: string,
  visit: (abs: string) => Promise<void>,
  isStopped: () => boolean,
  depth = 0,
): Promise<void> {
  if (depth > 12 || isStopped()) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (isStopped()) return;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      await walkFiles(
        path.join(dir, entry.name),
        visit,
        isStopped,
        depth + 1,
      );
    } else if (entry.isFile()) {
      await visit(path.join(dir, entry.name));
    }
  }
}

/**
 * Line-oriented regex search returning `file:line:content`, capped by `limit`.
 * One call replaces many read_file round-trips over the same files.
 */
export function createGrepSearchTool(): HarnessTool<GrepSearchInput> {
  return {
    name: "grep_search",
    description:
      "正規表現でファイル内容を検索し「ファイル:行: 内容」を返す。node_modules/.git/dist は除外、行は300文字で省略。",
    inputSchema: GrepSearchInputSchema,
    async execute(args, ctx) {
      let regex: RegExp;
      try {
        regex = new RegExp(args.pattern);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `ERROR: invalid regex: ${msg}` };
      }

      const baseDir = args.path
        ? resolveReadPath(ctx.rootDir, ctx.session.extraDirs, args.path)
        : ctx.rootDir;
      const limit = args.limit ?? DEFAULT_LIMIT;
      const results: string[] = [];
      let truncated = false;

      const baseStat = await fs.stat(baseDir).catch(() => null);
      const isFile = baseStat?.isFile() ?? false;
      // Workspace-internal hits stay root-relative (stable, testable);
      // extra-directory hits are relative to the registered extraDir so the
      // agent can read them back consistently.
      const matchingExtra = isFile
        ? (ctx.session.extraDirs ?? []).find((dir) => isWithinRoot(dir, baseDir))
        : undefined;
      const relBase = isWithinRoot(ctx.rootDir, baseDir)
        ? ctx.rootDir
        : isFile
          ? matchingExtra ?? path.dirname(baseDir)
          : baseDir;

      const processFile = async (abs: string): Promise<void> => {
        if (truncated || ctx.abortSignal.aborted) return;
        let stat;
        try {
          stat = await fs.stat(abs);
        } catch {
          return;
        }
        if (stat.size > MAX_FILE_BYTES) return;

        let content: string;
        try {
          const buf = await fs.readFile(abs);
          if (buf.includes(0)) return; // skip binary
          // Drop a leading UTF-8 BOM so `^` anchors and line 1 match correctly.
          content = buf.toString("utf8").replace(/^\uFEFF/, "");
        } catch {
          return;
        }

        const rel = path
          .relative(relBase, abs)
          .split(path.sep)
          .join("/");
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (regex.test(line)) {
            if (results.length >= limit) {
              truncated = true;
              return;
            }
            // Slice by code points so an astral character (emoji) is never cut
            // in half, leaving a lone surrogate in the output.
            const lineChars = Array.from(line);
            const shown =
              lineChars.length > MAX_LINE_CHARS
                ? `${lineChars.slice(0, MAX_LINE_CHARS).join("")}…`
                : line;
            results.push(`${rel}:${i + 1}: ${shown}`);
          }
        }
      };

      const isStopped = () => truncated || ctx.abortSignal.aborted;
      if (isFile) {
        // A single file path: search it directly instead of letting readdir
        // fail with ENOTDIR and silently return "(no matches)".
        await processFile(baseDir);
      } else {
        await walkFiles(baseDir, processFile, isStopped);
      }

      if (results.length === 0) {
        return { ok: true, output: "(no matches)" };
      }

      const lines = [...results];
      if (truncated) {
        lines.push(`…(truncated at ${limit} matches)`);
      }
      return { ok: true, output: lines.join("\n") };
    },
  };
}
