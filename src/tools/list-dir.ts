import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { resolveReadPath } from "./safety/read-paths.js";

const ListDirInputSchema = z.object({
  path: z.string().min(1),
});

type ListDirInput = z.infer<typeof ListDirInputSchema>;

export function createListDirTool(): HarnessTool<ListDirInput> {
  return {
    name: "list_dir",
    description: "ディレクトリ直下の一覧を返す。再帰検索は find_files を使う。",
    inputSchema: ListDirInputSchema,
    async execute(args, ctx) {
      const dir = resolveReadPath(ctx.rootDir, ctx.session.extraDirs, args.path);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const lines: string[] = [];

      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const stat = entry.isSymbolicLink()
          ? await fs.lstat(full).catch(() => null)
          : await fs.stat(full).catch(() => null);
        const kind = entry.isSymbolicLink()
          ? "link"
          : entry.isDirectory()
            ? "dir "
            : "file";
        const size = String(stat?.size ?? 0).padStart(12, " ");
        lines.push(`${kind} ${size} ${entry.name}`);
      }

      return {
        ok: true,
        output: lines.length === 0 ? "(empty)" : lines.join("\n"),
      };
    },
  };
}
