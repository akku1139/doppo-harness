import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { ProjectMemoryStore } from "../../src/core/memory-store.js";
import type { ToolContext } from "../../src/tools/registry.js";
import { createReadMemoryTool, createWriteMemoryTool } from "../../src/tools/memory.js";
import { createUpdateGoalStateTool } from "../../src/tools/goal-state.js";

describe("read_memory / write_memory tools", () => {
  let tmpDir: string;
  let workspace: string;
  let store: ProjectMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-memtools-"));
    workspace = path.join(tmpDir, "ws");
    fs.mkdirSync(workspace, { recursive: true });
    store = new ProjectMemoryStore(path.join(tmpDir, "data", "memory"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ctx(): ToolContext {
    return {
      rootDir: workspace,
      session: new Session(),
      abortSignal: new AbortController().signal,
      memoryStore: store,
    };
  }

  it("read_memory shows the empty state before any write", async () => {
    const res = await createReadMemoryTool().execute({}, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("empty");
  });

  it("write_memory appends a section and read_memory returns numbered lines", async () => {
    const write = createWriteMemoryTool();
    const r1 = await write.execute(
      { content: "# Memory\n\n## Build\n- npm run build\n" },
      ctx(),
    );
    expect(r1.ok).toBe(true);

    const r2 = await write.execute(
      { section: "Build", content: "- npm run typecheck" },
      ctx(),
    );
    expect(r2.ok).toBe(true);

    const read = await createReadMemoryTool().execute({}, ctx());
    expect(read.ok).toBe(true);
    expect(read.output).toContain("1 | # Memory");
    expect(read.output).toContain("npm run typecheck");
  });

  it("write_memory mirrors the new body into the session for tail injection", async () => {
    const c = ctx();
    await createWriteMemoryTool().execute({ content: "## Rules\n- TDD\n" }, c);
    expect(c.session.projectMemory).toContain("TDD");
  });

  it("rejects writes beyond the cap with an explanatory error", async () => {
    const res = await createWriteMemoryTool().execute(
      { content: "x".repeat(12001) },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("12000");
  });

  it("replace mode swaps the whole file", async () => {
    const write = createWriteMemoryTool();
    await write.execute({ content: "# Old\n" }, ctx());
    const res = await write.execute({ mode: "replace", content: "# New\n- fresh" }, ctx());
    expect(res.ok).toBe(true);
    expect((await createReadMemoryTool().execute({}, ctx())).output).toContain("# New");
  });

  it("errors clearly when no memory store is injected", async () => {
    const noStore: ToolContext = {
      rootDir: workspace,
      session: new Session(),
      abortSignal: new AbortController().signal,
    };
    const read = await createReadMemoryTool().execute({}, noStore);
    const write = await createWriteMemoryTool().execute({ content: "x" }, noStore);
    expect(read.ok).toBe(false);
    expect(read.output).toContain("memory store");
    expect(write.ok).toBe(false);
  });
});

describe("update_goal_state tool", () => {
  function ctx(): ToolContext {
    return { rootDir: "/tmp/w", session: new Session(), abortSignal: new AbortController().signal };
  }

  it("sets goal, contract, status and adds tasks", async () => {
    const tool = createUpdateGoalStateTool();
    const r1 = await tool.execute(
      {
        goal: "API を安定させる",
        verification_contract: "npm test 全パス",
        status: "working",
        add_task: { title: "失敗テスト修正" },
      },
      ctx(),
    );
    expect(r1.ok).toBe(true);
  });

  it("walks a task todo → doing → done and updates progress", async () => {
    const tool = createUpdateGoalStateTool();
    const c = ctx();
    await tool.execute({ add_task: { title: "タスクA" } }, c);
    await tool.execute({ update_task: { id: "t1", status: "doing" } }, c);
    await tool.execute(
      { update_task: { id: "t1", status: "done" }, progress: { completed_summary: "A 完了" } },
      c,
    );
    expect(c.session.goal.tasks[0]?.status).toBe("done");
    expect(c.session.goal.progress.completedSummary).toBe("A 完了");
  });

  it("warns when declaring done with an unverified verification contract", async () => {
    const tool = createUpdateGoalStateTool();
    const c = ctx();
    await tool.execute(
      { verification_contract: "npm run typecheck && npm test 全パス" },
      c,
    );
    const res = await tool.execute({ status: "done" }, c);
    expect(res.ok).toBe(true);
    expect(res.output).toContain("検証");
    expect(res.output).toContain("npm run typecheck");
  });

  it("reports missing task ids and unknown goal fields gracefully", async () => {
    const res = await createUpdateGoalStateTool().execute(
      { update_task: { id: "nope", status: "done" } },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("nope");
  });
});
