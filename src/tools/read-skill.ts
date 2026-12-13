import fs from "node:fs/promises";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import {
  truncateSkillBody,
  type SkillEntry,
} from "../core/skill-index.js";

const ReadSkillInputSchema = z.object({
  name: z.string().min(1),
});

type ReadSkillInput = z.infer<typeof ReadSkillInputSchema>;

/**
 * Loads a skill's full SKILL.md on demand, keyed by the name advertised in the
 * static skill index. Resolves only against the discovered entries, so the model
 * can never read an arbitrary path through this tool.
 */
export function createReadSkillTool(entries: readonly SkillEntry[]): HarnessTool<ReadSkillInput> {
  const byName = new Map(entries.map((e) => [e.name, e]));

  return {
    name: "read_skill",
    description:
      "利用可能なスキルの全文（SKILL.md）を名前で読み込む。システムプロンプトの索引に載っている名前のみ有効。必要なときだけ呼び、全文を常時コンテキストに載せない。",
    inputSchema: ReadSkillInputSchema,
    async execute(args) {
      const entry = byName.get(args.name.trim());
      if (!entry) {
        const available = [...byName.keys()].join(", ") || "(なし)";
        return {
          ok: false,
          output: `ERROR: unknown skill: ${args.name}. Available: ${available}`,
        };
      }
      let body: string;
      try {
        body = await fs.readFile(entry.path, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `ERROR: failed to read skill ${entry.name}: ${msg}` };
      }
      const capped = truncateSkillBody(body);
      const header = `===== SKILL: ${entry.name} (${entry.path}) =====`;
      return { ok: true, output: `${header}\n${capped.text}` };
    },
  };
}
