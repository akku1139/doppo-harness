import { z } from "zod";
import type { HarnessTool } from "./registry.js";

const SpawnSubagentInputSchema = z.object({
  task: z.string().trim().min(1).max(20_000),
  target_paths: z
    .array(z.string().trim().min(1).max(1024))
    .max(50)
    .optional(),
});

type SpawnSubagentInput = z.infer<typeof SpawnSubagentInputSchema>;

/**
 * Delegates a read-only investigation to an isolated child agent loop and
 * returns only a structured report (plus metadata). The heavy file reading stays
 * in the child context, so the parent's history and prefix cache stay clean.
 *
 * The child runs with a read-only toolset (no writes/bash/scratchpad and no
 * recursive `spawn_subagent`), its own session/read-tracker, a 15-turn cap, and
 * the parent's abort signal. The actual loop is injected via
 * `ctx.spawnSubagent` by the parent agent loop.
 */
export function createSpawnSubagentTool(): HarnessTool<SpawnSubagentInput> {
  return {
    name: "spawn_subagent",
    description:
      "読み取り専用の調査サブエージェントを独立コンテキストで起動し、構造化レポートだけを受け取る。複数ディレクトリの調査・観点別コードレビュー・影響範囲分析では1ターンに複数並列で呼ぶ。単一ファイルの単純確認は read_file を直接使う。",
    inputSchema: SpawnSubagentInputSchema,
    async execute(args, ctx) {
      const runner = ctx.spawnSubagent;
      if (!runner) {
        return {
          ok: false,
          output:
            "ERROR: spawn_subagent runtime is not available in this context (only the parent agent can spawn subagents).",
        };
      }
      return runner({
        task: args.task,
        ...(args.target_paths !== undefined
          ? { targetPaths: args.target_paths }
          : {}),
      });
    },
  };
}
