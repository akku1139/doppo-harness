import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "../src/core/session.js";
import { capOutput, createBashTool } from "../src/tools/bash.js";
import { createEditFileTool } from "../src/tools/edit-file.js";
import { createUpdateGoalStateTool } from "../src/tools/goal-state.js";
import { createReadFileTool } from "../src/tools/read-file.js";
import { ToolRegistry } from "../src/tools/registry.js";

describe("tool contracts", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-tool-contract-"));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function context(abortSignal = new AbortController().signal) {
    return { rootDir, abortSignal, session: new Session() };
  }

  it("bounds shell output even when the earlier stream buffer already clipped it", () => {
    const text = "始😀" + "x".repeat(90) + "😺終";
    for (const available of [text, text.slice(0, 12) + text.slice(-12)]) {
      const result = capOutput(available, 50, 1000);
      expect(result.truncated).toBe(true);
      expect(Array.from(result.text).length).toBeLessThanOrEqual(50);
      expect(result.text).toMatch(/^始😀[\s\S]*省略[\s\S]*😺終$/u);
    }
    expect(capOutput("abc", 0)).toEqual({ text: "", truncated: true });
  });

  it("reports a real shell timeout and executes the next command successfully", async () => {
    const bash = createBashTool();
    // `node -e` is dynamic execution: bash now defaults fail-closed to the
    // "dangerous" approval mode when `bashApprovalMode` is omitted, so this
    // test must explicitly opt out of approval to observe the real timeout.
    const ctx = { ...context(), bashApprovalMode: "never" as const };
    const timeout = await bash.execute({
      command: 'node -e "setTimeout(() => {}, 30000)"',
      timeout_ms: 1_000,
    }, ctx);
    expect(timeout).toMatchObject({ ok: false, output: expect.stringContaining("タイムアウト") });
    const next = await bash.execute({ command: 'node -e "console.log(process.version)"' }, ctx);
    expect(next).toMatchObject({ ok: true, output: expect.stringContaining(process.version) });
  }, 10_000);

  it("fails closed on a dangerous command when bashApprovalMode is omitted", async () => {
    const bash = createBashTool();
    // The omitted-mode default is "dangerous" (not "always"): a safe command
    // still executes without any approval handler present.
    const safe = await bash.execute({ command: "node --version" }, context());
    expect(safe).toMatchObject({ ok: true, output: expect.stringContaining("v") });
    // A dangerous dynamic command with no approval handler must be refused —
    // never silently executed.
    const denied = await bash.execute(
      { command: "node -e \"console.log('should never run')\"" },
      context(),
    );
    expect(denied.ok).toBe(false);
    expect(denied.output).toContain("approval denied");
    expect(denied.output).toContain("動的なコマンド実行");
  }, 10_000);

  it("honors a denied shell approval without running the command", async () => {
    const requestBashApproval = vi.fn(async () => ({ approved: false }));
    const result = await createBashTool().execute({ command: "node --version" }, {
      ...context(), bashApprovalMode: "always", requestBashApproval,
    });
    expect(requestBashApproval).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining("approval denied") });
  });

  it("does not edit an unread file and preserves Unicode after reading and editing", async () => {
    const ctx = context();
    const file = path.join(rootDir, "notes.txt");
    fs.writeFileSync(file, "始😀\nold\n終\n");
    const args = { path: "notes.txt", search: "old", replace: "new" };
    const edit = createEditFileTool();
    expect((await edit.execute(args, ctx)).ok).toBe(false);
    expect((await createReadFileTool().execute({ path: "notes.txt" }, ctx)).ok).toBe(true);
    expect((await edit.execute(args, ctx)).ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("始😀\nnew\n終\n");
  });

  it("validates task batches atomically, then accepts a corrected request", async () => {
    const ctx = context();
    const registry = new ToolRegistry();
    registry.register(createUpdateGoalStateTool());
    const valid = { id: "run", title: "Run checks", status: "doing" };
    const invalid = await registry.execute("update_goal_state", { add_task: [valid, { title: "" }] }, ctx);
    expect(invalid.ok).toBe(false);
    expect(ctx.session.goal.tasks).toEqual([]);
    const corrected = await registry.execute("update_goal_state", {
      add_task: [valid, { title: "Report" }],
    }, ctx);
    expect(corrected.ok).toBe(true);
    expect(ctx.session.goal.tasks.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "run", status: "doing" },
      { id: "t2", status: "todo" },
    ]);
  });
});
