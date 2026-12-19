/**
 * Structured per-thread goal / task / progress state ("GOAL" system).
 *
 * Pure data + transitions only: no I/O and no LLM types, so it is unit-testable
 * and safe to import from both `types.ts` and the UI-facing server routes.
 *
 * Design constraint: the full goal state is NEVER baked into the static system
 * prefix. It reaches the model exclusively via tail-injected context
 * (`GoalContextProvider`) or tool results, so the provider prefix cache stays
 * warm across turns.
 */

export type GoalStatus = "idle" | "working" | "done" | "paused";
export type GoalTaskStatus = "todo" | "doing" | "done" | "blocked";

export interface GoalTask {
  id: string;
  title: string;
  status: GoalTaskStatus;
  note?: string;
}

export interface GoalProgress {
  doing: string;
  completedSummary: string;
  blockers: string;
}

export interface GoalState {
  goal: string;
  /** Objective completion evidence, e.g. "npm run typecheck && npm test all pass". */
  verificationContract: string;
  status: GoalStatus;
  autoContinue: boolean;
  /** Anti-runaway cap on consecutive auto-continue turns within one run. */
  maxAutoContinues: number;
  tasks: GoalTask[];
  progress: GoalProgress;
  /** Consecutive auto-continues already spent in the current run. */
  autoContinuesUsed: number;
}

export interface GoalTaskInput {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  note?: unknown;
}

const GOAL_STATUSES: readonly GoalStatus[] = ["idle", "working", "done", "paused"];
const TASK_STATUSES: readonly GoalTaskStatus[] = ["todo", "doing", "done", "blocked"];
export const MAX_TASK_TITLE_CHARS = 500;
export const MAX_GOAL_TEXT_CHARS = 2000;
export const MAX_AUTO_CONTINUES_LIMIT = 10;

function asString(v: unknown, maxChars: number): string {
  if (typeof v !== "string") return "";
  if (v.length <= maxChars) return v;
  // Truncate by code point so a cap never splits a surrogate pair.
  return Array.from(v).slice(0, maxChars).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict boolean coercion: only real booleans and the trimmed, case-insensitive
 * strings "true"/"false"/"1"/"0" are accepted. Everything else falls back to
 * `fallback` — never `Boolean(v)`, so junk like `"yes"`/`[]` cannot flip a flag.
 */
function asBool(v: unknown, fallback: boolean = false): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const trimmed = v.trim().toLowerCase();
    if (trimmed === "true" || trimmed === "1") return true;
    if (trimmed === "false" || trimmed === "0") return false;
  }
  return fallback;
}

function asEnum<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v)
    ? (v as T)
    : fallback;
}

export function normalizeGoalTask(raw: GoalTaskInput, index: number, usedIds: Set<string>): GoalTask | null {
  const title = asString(raw.title, MAX_TASK_TITLE_CHARS).trim();
  if (!title) return null;
  let id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `t${index + 1}`;
  if (usedIds.has(id)) {
    const base = id;
    let suffix = 2;
    while (usedIds.has(id)) id = `${base}-${suffix++}`;
  }
  usedIds.add(id);
  const task: GoalTask = {
    id,
    title,
    status: asEnum(raw.status, TASK_STATUSES, "todo"),
  };
  const note = asString(raw.note, MAX_TASK_TITLE_CHARS).trim();
  if (note) task.note = note;
  return task;
}

export function normalizeGoalState(raw: unknown): GoalState {
  const r = isRecord(raw) ? raw : {};
  const tasks: GoalTask[] = [];
  const usedIds = new Set<string>();
  if (Array.isArray(r.tasks)) {
    for (let i = 0; i < r.tasks.length; i++) {
      const rawTask = r.tasks[i];
      if (!isRecord(rawTask)) continue;
      const task = normalizeGoalTask(rawTask, i, usedIds);
      if (task) tasks.push(task);
    }
  }
  const p = isRecord(r.progress) ? r.progress : {};
  const maxAuto = typeof r.maxAutoContinues === "number" && Number.isFinite(r.maxAutoContinues)
    ? Math.max(1, Math.min(MAX_AUTO_CONTINUES_LIMIT, Math.floor(r.maxAutoContinues)))
    : 3;
  return {
    goal: asString(r.goal, MAX_GOAL_TEXT_CHARS),
    verificationContract: asString(r.verificationContract, MAX_GOAL_TEXT_CHARS),
    status: asEnum(r.status, GOAL_STATUSES, "idle"),
    autoContinue: asBool(r.autoContinue),
    maxAutoContinues: maxAuto,
    tasks,
    progress: {
      doing: asString(p.doing, MAX_GOAL_TEXT_CHARS),
      completedSummary: asString(p.completedSummary, MAX_GOAL_TEXT_CHARS),
      blockers: asString(p.blockers, MAX_GOAL_TEXT_CHARS),
    },
    autoContinuesUsed:
      typeof r.autoContinuesUsed === "number" && Number.isFinite(r.autoContinuesUsed)
        ? Math.max(0, Math.floor(r.autoContinuesUsed))
        : 0,
  };
}

export function defaultGoalState(): GoalState {
  return {
    goal: "",
    verificationContract: "",
    status: "idle",
    autoContinue: false,
    maxAutoContinues: 3,
    tasks: [],
    progress: { doing: "", completedSummary: "", blockers: "" },
    autoContinuesUsed: 0,
  };
}

/** Anything left for the agent to do: open tasks, or a goal still in progress. */
export function pendingWork(state: GoalState): boolean {
  if (state.tasks.some((t) => t.status === "todo" || t.status === "doing")) {
    return true;
  }
  if (state.status === "done") return false;
  // A genuinely started goal (working/paused with a goal text) counts as
  // unfinished work; the pristine idle default does not.
  return state.status !== "idle" || state.goal.trim().length > 0;
}

interface GoalTaskAddition {
  id?: string;
  title: string;
  status?: "todo" | "doing";
}

export interface AgentGoalPatch {
  goal?: string;
  /** Agent tools use snake_case; mixed UI patches may use camelCase. */
  verification_contract?: string;
  verificationContract?: string;
  status?: GoalStatus;
  auto_continue?: boolean;
  autoContinue?: boolean;
  max_auto_continues?: number;
  maxAutoContinues?: number;
  add_task?: GoalTaskAddition | GoalTaskAddition[];
  update_task?: { id: string; status?: GoalTaskStatus; note?: string; title?: string };
  progress?: Partial<GoalProgress>;
  /** Reserved for the loop itself (run-start reset / spend accounting). */
  autoContinuesUsed?: number;
}

/** Agent-side patch: applies atomically, returns the next state + guard warnings. */
export function applyGoalPatch(
  state: GoalState,
  patch: AgentGoalPatch,
): { state: GoalState; warnings: string[] } {
  const next: GoalState = normalizeGoalState({
    ...state,
    tasks: state.tasks.map((t) => ({ ...t })),
    progress: { ...state.progress },
  });
  const warnings: string[] = [];

  if (typeof patch.goal === "string") next.goal = asString(patch.goal, MAX_GOAL_TEXT_CHARS);
  const contract = typeof patch.verification_contract === "string"
    ? patch.verification_contract
    : (typeof patch.verificationContract === "string" ? patch.verificationContract : undefined);
  if (typeof contract === "string") {
    next.verificationContract = asString(contract, MAX_GOAL_TEXT_CHARS);
  }
  if (patch.status !== undefined && (GOAL_STATUSES as readonly string[]).includes(patch.status)) {
    next.status = patch.status;
  }
  const autoContinue = typeof patch.auto_continue === "boolean"
    ? patch.auto_continue
    : (typeof patch.autoContinue === "boolean" ? patch.autoContinue : undefined);
  if (typeof autoContinue === "boolean") next.autoContinue = autoContinue;
  const maxAuto = typeof patch.max_auto_continues === "number" && Number.isFinite(patch.max_auto_continues)
    ? patch.max_auto_continues
    : (typeof patch.maxAutoContinues === "number" && Number.isFinite(patch.maxAutoContinues)
      ? patch.maxAutoContinues
      : undefined);
  if (typeof maxAuto === "number") {
    next.maxAutoContinues = Math.max(
      1,
      Math.min(MAX_AUTO_CONTINUES_LIMIT, Math.floor(maxAuto)),
    );
  }

  if (patch.add_task) {
    const additions = Array.isArray(patch.add_task) ? patch.add_task : [patch.add_task];
    const usedIds = new Set(next.tasks.map((t) => t.id));
    for (const task of additions) {
      const title = asString(task.title, MAX_TASK_TITLE_CHARS).trim();
      if (!title) continue;
      let id = task.id?.trim() || `t${next.tasks.length + 1}`;
      while (usedIds.has(id)) id = `${id}-x${usedIds.size + 1}`;
      usedIds.add(id);
      next.tasks.push({ id, title, status: task.status === "doing" ? "doing" : "todo" });
    }
  }

  if (patch.update_task && typeof patch.update_task.id === "string") {
    const task = next.tasks.find((t) => t.id === patch.update_task!.id);
    if (task) {
      if (
        patch.update_task.status !== undefined &&
        (TASK_STATUSES as readonly string[]).includes(patch.update_task.status)
      ) {
        task.status = patch.update_task.status;
      }
      if (typeof patch.update_task.note === "string") {
        const note = asString(patch.update_task.note, MAX_TASK_TITLE_CHARS).trim();
        if (note) task.note = note;
        else delete task.note;
      }
      if (typeof patch.update_task.title === "string" && patch.update_task.title.trim()) {
        task.title = asString(patch.update_task.title, MAX_TASK_TITLE_CHARS).trim();
      }
    } else {
      warnings.push(`task ${patch.update_task.id} は見つかりません`);
    }
  }

  if (patch.progress && typeof patch.progress === "object") {
    const p = patch.progress as Record<string, unknown>;
    const doing = typeof p.doing === "string" ? p.doing : (p as { doing_summary?: unknown }).doing_summary;
    const completed = typeof p.completedSummary === "string"
      ? p.completedSummary
      : (p as { completed_summary?: unknown }).completed_summary;
    const blockers = typeof p.blockers === "string" ? p.blockers : undefined;
    if (typeof doing === "string") {
      next.progress.doing = asString(doing, MAX_GOAL_TEXT_CHARS);
    }
    if (typeof completed === "string") {
      next.progress.completedSummary = asString(completed, MAX_GOAL_TEXT_CHARS);
    }
    if (typeof blockers === "string") {
      next.progress.blockers = asString(blockers, MAX_GOAL_TEXT_CHARS);
    }
  }

  if (typeof patch.autoContinuesUsed === "number" && Number.isFinite(patch.autoContinuesUsed)) {
    next.autoContinuesUsed = Math.max(0, Math.floor(patch.autoContinuesUsed));
  }

  // Completion guard: verifying the contract and finishing open tasks are the
  // agent's duty, so make both rules impossible to miss right at the transition.
  if (next.status === "done" && next.verificationContract.trim()) {
    warnings.push(
      `検証契約「${next.verificationContract.trim()}」の実行根拠を確認しましたか？未実施の場合は status を working に戻し、検証コマンドを実行してください。`,
    );
  }
  const openTasks = next.tasks.filter((t) => t.status === "todo" || t.status === "doing");
  if (next.status === "done" && openTasks.length > 0) {
    warnings.push(
      `未完了タスクが ${openTasks.length} 件残っています（${openTasks.map((t) => t.id).join(", ")}）。完了済みであれば status:"done" に更新してください。`,
    );
  }

  return { state: next, warnings };
}

/**
 * Human-facing patch sanitizer for the REST API: strict whitelist, clamped
 * strings, enum validation, full task-list replacement support.
 */
export type SanitizedGoalPatch = Partial<Omit<GoalState, "progress">> & {
  /** Partial by design: only the fields the caller actually sent. */
  progress?: Partial<GoalProgress>;
};

export function sanitizeGoalPatch(body: unknown): SanitizedGoalPatch {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: SanitizedGoalPatch = {};
  if (typeof b.goal === "string") patch.goal = asString(b.goal, MAX_GOAL_TEXT_CHARS);
  if (typeof b.verificationContract === "string") {
    patch.verificationContract = asString(b.verificationContract, MAX_GOAL_TEXT_CHARS);
  }
  if (typeof b.status === "string" && (GOAL_STATUSES as readonly string[]).includes(b.status)) {
    patch.status = b.status as GoalStatus;
  }
  if (typeof b.autoContinue === "boolean") patch.autoContinue = b.autoContinue;
  if (
    typeof b.maxAutoContinues === "number" &&
    Number.isInteger(b.maxAutoContinues) &&
    b.maxAutoContinues >= 1 &&
    b.maxAutoContinues <= MAX_AUTO_CONTINUES_LIMIT
  ) {
    patch.maxAutoContinues = b.maxAutoContinues;
  }
  if (Array.isArray(b.tasks)) {
    const tasks: GoalTask[] = [];
    const usedIds = new Set<string>();
    for (let i = 0; i < b.tasks.length; i++) {
      const task = normalizeGoalTask((b.tasks[i] ?? {}) as GoalTaskInput, i, usedIds);
      if (task) tasks.push(task);
    }
    patch.tasks = tasks;
  }
  if (b.progress && typeof b.progress === "object") {
    const p = b.progress as Record<string, unknown>;
    // Only copy the fields the caller actually sent. Defaulting the absent ones
    // to "" would let a partial update (e.g. just `doing`) silently wipe the
    // saved completedSummary/blockers through applyGoalPatch.
    const progress: Partial<GoalProgress> = {};
    const doing = typeof p.doing === "string" ? p.doing : undefined;
    const completed =
      typeof p.completedSummary === "string" ? p.completedSummary : undefined;
    const blockers = typeof p.blockers === "string" ? p.blockers : undefined;
    if (doing !== undefined) progress.doing = asString(doing, MAX_GOAL_TEXT_CHARS);
    if (completed !== undefined) {
      progress.completedSummary = asString(completed, MAX_GOAL_TEXT_CHARS);
    }
    if (blockers !== undefined) {
      progress.blockers = asString(blockers, MAX_GOAL_TEXT_CHARS);
    }
    if (Object.keys(progress).length > 0) {
      patch.progress = progress;
    }
  }
  return patch;
}

/** Synthetic user instruction injected when an auto-continue turn fires. */
export function autoContinueMessage(state: GoalState, used: number, max: number): string {
  const open = state.tasks.filter((t) => t.status === "todo" || t.status === "doing");
  const lines = [
    `[Auto-Continue ${used}/${max}]`,
    `現在のゴール: ${state.goal || "(未設定)"}`,
  ];
  if (open.length > 0) {
    lines.push("残タスク:");
    for (const t of open) lines.push(`- [${t.status}] ${t.id}: ${t.title}`);
  }
  if (state.progress.doing) lines.push(`進行中: ${state.progress.doing}`);
  if (state.progress.blockers) lines.push(`ブロッカー: ${state.progress.blockers}`);
  if (state.verificationContract.trim()) {
    lines.push(
      `検証契約: ${state.verificationContract.trim()} — 完了申告の前に必ず実行して根拠を確認してください。`,
    );
  }
  lines.push("上記を踏まえて作業を継続してください。");
  return lines.join("\n");
}

/**
 * Tail-injected goal block. Ephemeral by construction: it is joined into the
 * synthetic last user message at request time and never persisted to history.
 */
export function buildGoalContextBlock(state: GoalState): string | null {
  const touched =
    state.goal.trim() ||
    state.verificationContract.trim() ||
    state.tasks.length > 0 ||
    state.progress.doing ||
    state.progress.completedSummary ||
    state.progress.blockers ||
    state.status !== "idle";
  if (!touched) return null;

  const lines: string[] = ["<goal-state>"];
  lines.push(`Goal: ${state.goal.trim() || "(未設定)"}`);
  lines.push(`Status: ${state.status}`);
  lines.push(
    "ゴールは保持された作業状態です。今回のユーザー指示で依頼された範囲だけを実行してください。ゴール・進捗・適用先の確認だけなら、既知の状態を答えて終了してください。確認のために作業を再開したり、ゴールを更新したり、テストや適用を実行したりしないでください。",
  );
  if (state.verificationContract.trim()) {
    lines.push(
      `Verification contract: ${state.verificationContract.trim()}（完了の前に必ず検証し、根拠を最終レポートに含めてください）`,
    );
  }
  const open = state.tasks.filter((t) => t.status === "todo" || t.status === "doing");
  if (state.tasks.length > 0) {
    lines.push(
      `Tasks: ${state.tasks.length} 件 (${state.tasks.filter((t) => t.status === "done").length} done, ${open.length} open)`,
    );
    for (const t of open) {
      const note = t.note ? ` — ${t.note}` : "";
      lines.push(`- ${t.title} (${t.status})${note}`);
    }
    for (const t of state.tasks) {
      if (t.status !== "done" || !t.note) continue;
      lines.push(`- [done] ${t.id}: ${t.title} — ${t.note}`);
    }
  }
  if (state.progress.doing) lines.push(`Doing: ${state.progress.doing}`);
  if (state.progress.completedSummary) lines.push(`Completed: ${state.progress.completedSummary}`);
  if (state.progress.blockers) lines.push(`Blockers: ${state.progress.blockers}`);
  if (state.autoContinue) {
    lines.push(
      `Auto-Continue: on (${state.autoContinuesUsed}/${state.maxAutoContinues} used)`,
    );
  }
  lines.push("</goal-state>");
  return lines.join("\n");
}
