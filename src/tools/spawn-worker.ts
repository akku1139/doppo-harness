import { z } from "zod";
import type {
  HarnessTool,
  ToolExecutionResult,
} from "./registry.js";

/** Mirrors WORKER_MAX_STEPS_CAP in core/worker-subagent.ts (kept local to avoid an import cycle). */
const WORKER_MAX_STEPS_CAP = 20;

const SpawnWorkerInputSchema = z.object({
  task: z.string().trim().min(1).max(20_000),
  focus: z.string().trim().max(4_000).optional(),
  applyChanges: z.boolean().optional(),
  maxSteps: z.number().int().min(1).max(WORKER_MAX_STEPS_CAP).optional(),
});

type SpawnWorkerInput = z.infer<typeof SpawnWorkerInputSchema>;

export interface SpawnWorkerRequest {
  task: string;
  focus?: string;
  applyChanges?: boolean;
  maxSteps?: number;
}

/**
 * Injected runtime for `spawn_worker`, supplied per run by the parent agent
 * loop (it owns the LLM client, settings, logger, and abort signal).
 */
export type SpawnWorkerFn = (
  req: SpawnWorkerRequest,
) => Promise<ToolExecutionResult>;

/**
 * Delegates a writable implementation task to an isolated worker subagent that
 * edits a temporary shadow copy of the workspace and applies its net file
 * changes back to the parent workspace on clean completion. Pass
 * `applyChanges: false` for a dry-run diff summary only.
 */
export function createSpawnWorkerTool(): HarnessTool<SpawnWorkerInput> {
  return {
    name: "spawn_worker",
    description:
      "隔離された一時コピー内で作業する書き込み可能なワーカーサブエージェントを起動し、完了後に変更差分だけを親ワークスペースへ反映する。実装・修正・テスト追加などのまとまった作業を委譲できる。applyChanges=false でドライラン（差分確認のみ）も可能。",
    inputSchema: SpawnWorkerInputSchema,
    async execute(args, ctx) {
      // `spawnWorker` is typed on `ToolContext` — no structural cast needed.
      const runner = ctx.spawnWorker;
      if (!runner) {
        return {
          ok: false,
          output:
            "ERROR: spawn_worker runtime is not available in this context (only the parent agent can spawn workers).",
        };
      }
      return runner({
        task: args.task,
        ...(args.focus !== undefined ? { focus: args.focus } : {}),
        applyChanges: args.applyChanges !== false,
        ...(args.maxSteps !== undefined ? { maxSteps: args.maxSteps } : {}),
      });
    },
  };
}
