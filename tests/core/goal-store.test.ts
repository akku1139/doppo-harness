import { describe, it, expect } from "vitest";
import {
  applyGoalPatch,
  autoContinueMessage,
  buildGoalContextBlock,
  defaultGoalState,
  normalizeGoalState,
  pendingWork,
  sanitizeGoalPatch,
  type GoalState,
} from "../../src/core/goal-store.js";

describe("defaultGoalState / normalizeGoalState", () => {
  it("starts idle with no goal, no tasks, auto-continue off", () => {
    const s = defaultGoalState();
    expect(s.goal).toBe("");
    expect(s.verificationContract).toBe("");
    expect(s.status).toBe("idle");
    expect(s.autoContinue).toBe(false);
    expect(s.maxAutoContinues).toBe(3);
    expect(s.tasks).toEqual([]);
    expect(s.autoContinuesUsed).toBe(0);
    expect(pendingWork(s)).toBe(false);
  });

  it("fills missing fields and rejects invalid enums on load", () => {
    const s = normalizeGoalState({
      goal: "X を直す",
      status: "bogus",
      autoContinue: "yes",
      maxAutoContinues: 99,
      tasks: [
        { id: "t1", title: "直す" },
        { title: "id なし" },
      ],
      progress: { doing: "調査中" },
    });
    expect(s.goal).toBe("X を直す");
    expect(s.status).toBe("idle");
    expect(s.autoContinue).toBe(true);
    expect(s.maxAutoContinues).toBe(10); // clamped
    expect(s.tasks).toHaveLength(2);
    expect(s.tasks[0]?.id).toBe("t1");
    expect(s.tasks[1]?.id).toBeTruthy();
    expect(s.tasks[1]?.id).not.toBe("t1");
    expect(s.progress.doing).toBe("調査中");
  });

  it("resolves duplicate task ids without hanging", () => {
    const s = normalizeGoalState({
      tasks: [
        { id: "t2-2", title: "A" },
        { id: "t2-2", title: "B" },
      ],
    });
    expect(s.tasks.map((t) => t.id)).toEqual(["t2-2", "t2-2-2"]);
    expect(new Set(s.tasks.map((t) => t.id)).size).toBe(2);
  });

  it("treats a stringified false autoContinue as off", () => {
    expect(normalizeGoalState({ autoContinue: "false" }).autoContinue).toBe(false);
    expect(normalizeGoalState({ autoContinue: "true" }).autoContinue).toBe(true);
    expect(normalizeGoalState({ autoContinue: 0 }).autoContinue).toBe(false);
  });

  it("truncates long text by code point so surrogate pairs are never split", () => {
    const s = normalizeGoalState({ goal: "😀".repeat(2500) });
    expect([...s.goal].length).toBe(2000);
    expect(s.goal).toBe("😀".repeat(2000));
    // No lone replacement character from a split surrogate pair.
    expect(s.goal.includes("\uFFFD")).toBe(false);

    const patch = sanitizeGoalPatch({ goal: "😀".repeat(2500) });
    expect([...patch.goal!].length).toBe(2000);
  });

  it("reports pending work only for todo/doing tasks or a non-done goal", () => {    let s: GoalState = { ...defaultGoalState(), status: "working" };
    expect(pendingWork(s)).toBe(true);

    s = {
      ...s,
      status: "done",
      tasks: [{ id: "t1", title: "a", status: "done" }],
    };
    expect(pendingWork(s)).toBe(false);

    s = { ...s, tasks: [{ id: "t2", title: "b", status: "todo" }] };
    expect(pendingWork(s)).toBe(true);

    s = { ...s, tasks: [{ id: "t3", title: "c", status: "blocked" }] };
    expect(pendingWork(s)).toBe(false);
  });
});

describe("applyGoalPatch", () => {
  it("updates scalars and creates sequential task ids", () => {
    const base = defaultGoalState();
    const { state } = applyGoalPatch(base, {
      goal: "バグを潰す",
      verificationContract: "npm test が全パス",
      status: "working",
      add_task: { title: "再現テストを書く" },
    });
    expect(state.goal).toBe("バグを潰す");
    expect(state.status).toBe("working");
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0]?.status).toBe("todo");
  });

  it("appends multiple tasks with unique ids and respects supplied ids", () => {
    const base = defaultGoalState();
    let state = base;
    state = applyGoalPatch(state, { add_task: { title: "a" } }).state;
    state = applyGoalPatch(state, {
      add_task: { id: "custom", title: "b" },
    }).state;
    state = applyGoalPatch(state, { add_task: { title: "c" } }).state;
    expect(state.tasks.map((t) => t.id)).toEqual(["t1", "custom", "t3"]);
  });

  it("updates task status and note", () => {
    const base = {
      ...defaultGoalState(),
      tasks: [{ id: "t1", title: "a", status: "todo" as const }],
    };
    const { state } = applyGoalPatch(base, {
      update_task: { id: "t1", status: "done", note: "完了" },
    });
    expect(state.tasks[0]).toEqual({ id: "t1", title: "a", status: "done", note: "完了" });
  });

  it("updates progress fields and reports a guard warning for done with a contract", () => {
    const base = {
      ...defaultGoalState(),
      verificationContract: "npm run typecheck && npm test",
    };
    const { state, warnings } = applyGoalPatch(base, {
      status: "done",
      progress: { completed_summary: "全テスト pass" },
    });
    expect(state.status).toBe("done");
    expect(state.progress.completedSummary).toBe("全テスト pass");
    expect(warnings.some((w) => w.includes("検証"))).toBe(true);
  });

  it("does not warn for done without a verification contract", () => {
    const { warnings } = applyGoalPatch(defaultGoalState(), { status: "done" });
    expect(warnings).toEqual([]);
  });
});

describe("sanitizeGoalPatch (human-facing API whitelist)", () => {
  it("passes through known fields only", () => {
    const patch = sanitizeGoalPatch({
      goal: "g",
      verificationContract: "v",
      status: "paused",
      autoContinue: true,
      maxAutoContinues: 5,
      progress: { doing: "d", completedSummary: "c", blockers: "b" },
      evil: () => {},
    });
    expect(patch).toEqual({
      goal: "g",
      verificationContract: "v",
      status: "paused",
      autoContinue: true,
      maxAutoContinues: 5,
      progress: { doing: "d", completedSummary: "c", blockers: "b" },
    });
    expect(Object.keys(patch)).not.toContain("evil");
  });

  it("clamps long strings and invalid values", () => {
    const patch = sanitizeGoalPatch({
      goal: "x".repeat(5000),
      status: "not-a-status",
      autoContinue: "yes",
      maxAutoContinues: -4,
      tasks: "nope",
    });
    expect(patch.goal!.length).toBeLessThanOrEqual(2000);
    expect(patch.status).toBeUndefined();
    expect(patch.autoContinue).toBeUndefined();
    expect(patch.maxAutoContinues).toBeUndefined();
    expect(patch.tasks).toBeUndefined();
  });

  it("keeps untouched progress fields when a partial update is applied", () => {
    const before: GoalState = {
      ...defaultGoalState(),
      progress: { doing: "旧作業", completedSummary: "完了A", blockers: "障害A" },
    };
    const patch = sanitizeGoalPatch({ progress: { doing: "新作業" } });
    expect(patch.progress).toEqual({ doing: "新作業" });
    const { state } = applyGoalPatch(before, patch);
    expect(state.progress).toEqual({
      doing: "新作業",
      completedSummary: "完了A",
      blockers: "障害A",
    });
  });

  it("sanitizes a full task list replacement", () => {
    const patch = sanitizeGoalPatch({
      tasks: [
        { id: "t1", title: "a", status: "done" },
        { title: "b", status: "todo", note: "n" },
        { title: "", status: "todo" },
      ],
    });
    expect(patch.tasks).toHaveLength(2);
    expect(patch.tasks?.[0]?.id).toBe("t1");
    expect(patch.tasks?.[1]?.id).toBeTruthy();
    expect(patch.tasks?.[1]?.title).toBe("b");
  });
});

describe("autoContinueMessage", () => {
  it("lists pending tasks and the verification contract", () => {
    const state: GoalState = {
      ...defaultGoalState(),
      goal: "テストを直す",
      verificationContract: "npm test が全パス",
      status: "working",
      autoContinue: true,
      tasks: [
        { id: "t1", title: "失敗テストを修正", status: "doing" },
        { id: "t2", title: "再実行", status: "todo" },
        { id: "t3", title: "調査", status: "done" },
      ],
    };
    const msg = autoContinueMessage(state, 1, 3);
    expect(msg).toContain("[Auto-Continue 1/3]");
    expect(msg).toContain("テストを直す");
    expect(msg).toContain("失敗テストを修正");
    expect(msg).toContain("再実行");
    expect(msg).toContain("npm test が全パス");
    expect(msg).not.toContain("調査");
  });
});

describe("buildGoalContextBlock (tail injection)", () => {
  it("returns null for the untouched default state", () => {
    expect(buildGoalContextBlock(defaultGoalState())).toBeNull();
  });

  it("renders goal, status, contract, open tasks and auto-continue budget", () => {
    const state: GoalState = {
      ...defaultGoalState(),
      goal: "UI を作る",
      verificationContract: "npm run typecheck && npm test",
      status: "working",
      autoContinue: true,
      autoContinuesUsed: 2,
      maxAutoContinues: 3,
      tasks: [
        { id: "t1", title: "設計", status: "done" },
        { id: "t2", title: "実装", status: "doing", note: "半分" },
        { id: "t3", title: "検証", status: "todo" },
      ],
      progress: { doing: "実装中", completedSummary: "設計済み", blockers: "なし" },
    };
    const block = buildGoalContextBlock(state)!;
    expect(block).toMatch(/<goal-state>/);
    expect(block).toContain("UI を作る");
    expect(block).toContain("working");
    expect(block).toContain("npm run typecheck && npm test");
    expect(block).toContain("実装 (doing)");
    expect(block).toContain("検証 (todo)");
    expect(block).toContain("設計");
    expect(block).not.toContain("設計 (done)");
    expect(block).toContain("Auto-Continue: on (2/3 used)");
    expect(block).toContain("実装中");
  });
});
