import { z } from "zod";
import { pendingWork } from "../core/goal-store.js";
import type { HarnessTool } from "./registry.js";

const GoalPatchSchema = z.object({
  goal: z.string().optional(),
  verification_contract: z.string().optional(),
  status: z.enum(["idle", "working", "done", "paused"]).optional(),
  auto_continue: z.boolean().optional(),
  max_auto_continues: z.number().int().min(1).max(10).optional(),
  add_task: z
    .object({ id: z.string().optional(), title: z.string().min(1) })
    .optional(),
  update_task: z
    .object({
      id: z.string().min(1),
      status: z.enum(["todo", "doing", "done", "blocked"]).optional(),
      note: z.string().optional(),
      title: z.string().optional(),
    })
    .optional(),
  progress: z
    .object({
      doing: z.string().optional(),
      completed_summary: z.string().optional(),
      completedSummary: z.string().optional(),
      blockers: z.string().optional(),
    })
    .optional(),
});

type GoalPatchInput = z.infer<typeof GoalPatchSchema>;

/**
 * Single control surface for the GOAL system. The completion guard is declared
 * in the description on purpose: the agent must run the verification commands
 * and confirm the evidence BEFORE reporting `status: "done"` — the tool echoes
 * the contract back as a warning whenever that transition happens.
 */
export function createUpdateGoalStateTool(): HarnessTool<GoalPatchInput> {
  return {
    name: "update_goal_state",
    description:
      "構造化ゴール管理を更新する: goal / verification_contract / status(idle|working|done|paused) / auto_continue / max_auto_continues / add_task{title} / update_task{id,status,note} / progress{doing,completed_summary,blockers}。実装・修正・調査・リファクタリングなど複数ステップのタスクの冒頭では、必ずこのツールで具体的な TODO リストを作成し（最初の項目を status:\"doing\"、残りを \"todo\"）、進捗に合わせて逐次 doing→done へ更新すること。これによりチャット欄上の TODO バーに進捗が表示される。完了ガード: verification_contract が設定されている場合、検証コマンドを実行して結果の根拠を確認するまで status:\"done\" にしてはならない。タスクは todo→doing→done/blocked で進め、検証は bash 等で実行すること。",
    inputSchema: GoalPatchSchema,
    async execute(args, ctx) {
      const { state, warnings } = ctx.session.setGoalState(args);
      const counts = {
        todo: state.tasks.filter((t) => t.status === "todo").length,
        doing: state.tasks.filter((t) => t.status === "doing").length,
        done: state.tasks.filter((t) => t.status === "done").length,
        blocked: state.tasks.filter((t) => t.status === "blocked").length,
      };
      const lines = [
        `goal state updated: status=${state.status}, tasks=${state.tasks.length} (todo ${counts.todo} / doing ${counts.doing} / done ${counts.done} / blocked ${counts.blocked}), autoContinue=${state.autoContinue ? "on" : "off"} (${state.autoContinuesUsed}/${state.maxAutoContinues})`,
        `pending work: ${pendingWork(state) ? "あり" : "なし"}`,
      ];
      for (const w of warnings) lines.push(`WARNING: ${w}`);
      return { ok: true, output: lines.join("\n") };
    },
  };
}
