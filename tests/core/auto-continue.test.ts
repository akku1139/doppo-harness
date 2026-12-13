import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import { ContextManager } from "../../src/core/context-manager.js";
import { ProjectMemoryStore } from "../../src/core/memory-store.js";
import type { HarnessEvent } from "../../src/core/types.js";
import type {
  LlmClient,
  LlmTurnRequest,
  LlmTurnResult,
} from "../../src/core/llm-client.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";

describe("auto-continue", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-auto-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSettings(overrides: Partial<Settings> = {}): Settings {
    return { ...DEFAULT_SETTINGS, ...overrides };
  }

  function seededSession(): Session {
    const session = new Session();
    session.push({ role: "user", content: "テストを直して" });
    session.setGoalState({
      goal: "全テストを green にする",
      verificationContract: "npm test 全パス",
      status: "working",
      autoContinue: true,
      maxAutoContinues: 2,
      add_task: { title: "失敗テスト修正" },
    });
    return session;
  }

  function noToolClient(replies: string[]): LlmClient {
    let callIndex = 0;
    return {
      async streamTurn(_req: LlmTurnRequest, _onDelta): Promise<LlmTurnResult> {
        const text = replies[Math.min(callIndex, replies.length - 1)] ?? "継続しました。";
        callIndex += 1;
        return {
          text,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };
  }

  it("injects an [Auto-Continue n/max] user message and keeps going until the goal is done", async () => {
    const session = seededSession();
    let calls = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        calls += 1;
        if (calls === 1) {
          return {
            text: "途中まで確認しました。",
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        if (calls === 2) {
          // The continuation turns the task done and closes the goal.
          return {
            text: "",
            toolCalls: [
              {
                id: "g1",
                name: "update_goal_state",
                arguments: JSON.stringify({
                  update_task: { id: "t1", status: "done" },
                  status: "done",
                  progress: { completed_summary: "全テスト pass" },
                }),
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        onDelta("全部完了しました。");
        return {
          text: "全部完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "ac");
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(calls).toBe(3);
    const acMsg = session.messages.find(
      (m) => m.role === "user" && m.content.includes("[Auto-Continue 1/2]"),
    );
    expect(acMsg).toBeTruthy();
    expect(acMsg?.content).toContain("失敗テスト修正");
    expect(acMsg?.content).toContain("npm test 全パス");
    expect(
      events.some((e) => e.type === "notice" && e.text.includes("[Auto-Continue 1/2]")),
    ).toBe(true);
    expect(session.goal.autoContinuesUsed).toBe(1);
    expect(session.goal.status).toBe("done");
    // The continuation is logged for the terminal transcript.
    const records = fs
      .readFileSync(logger.filePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.some((r) => r.type === "auto_continue")).toBe(true);
  });

  it("stops at the maxAutoContinues cap even with tasks remaining", async () => {
    const session = seededSession(); // maxAutoContinues = 2
    let calls = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        calls += 1;
        return {
          text: "まだ作業中です。",
          toolCalls: [],
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "cap"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    // turn 1 + 2 auto-continues = 3 LLM calls, then the cap stops it.
    expect(calls).toBe(3);
    expect(session.goal.autoContinuesUsed).toBe(2);
    expect(
      events.some(
        (e) => e.type === "notice" && e.text.includes("自動継続上限"),
      ),
    ).toBe(true);
  });

  it("does not auto-continue when the goal is done, off, or aborted", async () => {
    const cases: Array<{ patch: Parameters<Session["setGoalState"]>[0]; calls: number }> = [
      { patch: { autoContinue: false, status: "working", goal: "g" }, calls: 1 },
      { patch: { autoContinue: true, status: "done", goal: "g" }, calls: 1 },
      { patch: { autoContinue: true, status: "paused", goal: "g" }, calls: 1 },
    ];
    for (const c of cases) {
      const session = new Session();
      session.push({ role: "user", content: "作業" });
      session.setGoalState(c.patch);
      let calls = 0;
      const llmClient: LlmClient = {
        async streamTurn(): Promise<LlmTurnResult> {
          calls += 1;
          return {
            text: "完了しました。",
            toolCalls: [],
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        },
      };
      await runAgentLoop({
        session,
        settings: makeSettings(),
        rootDir: tmpDir,
        llmClient,
        registry: createDefaultRegistry(),
        contextManager: new ContextManager(),
        logger: new JsonlLogger(logsDir, "off"),
        emit: () => {},
        abortSignal: new AbortController().signal,
      });
      expect(calls).toBe(c.calls);
    }
  });

  it("aborts immediately instead of auto-continuing when the signal fires", async () => {
    const session = seededSession();
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        calls += 1;
        return { text: "x", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
      },
    };
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "abort"),
      emit: () => {},
      abortSignal: controller.signal,
    });
    expect(calls).toBe(0);
  });

  it("wires memoryStore into the tool context so read_memory works mid-run", async () => {
    const memoryDir = path.join(tmpDir, "memory");
    fs.mkdirSync(memoryDir, { recursive: true });
    const store = new ProjectMemoryStore(memoryDir);
    store.write("k", "## Build\n- npm run build\n");
    // The store keys by workspace path; register the tmp workspace explicitly.
    const key = store.projectKeyForPath(tmpDir);
    store.write(key, "## Build\n- npm run build\n");

    const session = new Session();
    session.push({ role: "user", content: "メモリを読んで" });
    session.setProjectMemory(store.read(key));

    let calls = 0;
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest): Promise<LlmTurnResult> {
        calls += 1;
        if (calls === 1) {
          return {
            text: "",
            toolCalls: [{ id: "m1", name: "read_memory", arguments: "{}" }],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        void req;
        return {
          text: "メモリを確認しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "mem"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
      memoryStore: store,
    });

    const toolEnd = events.find((e) => e.type === "tool-end" && e.name === "read_memory");
    expect(toolEnd?.type === "tool-end" ? toolEnd.ok : false).toBe(true);
    expect(toolEnd?.type === "tool-end" ? toolEnd.output : "").toContain("npm run build");
  });

  it("emits goal-update after update_goal_state so the UI stays live", async () => {
    const session = new Session();
    session.push({ role: "user", content: "ゴールを立てて" });
    let calls = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        calls += 1;
        if (calls === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "g1",
                name: "update_goal_state",
                arguments: JSON.stringify({ goal: "X を直す", status: "working" }),
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "ゴールを設定しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "goal-ev"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    const goalUpdate = events.find((e) => e.type === "goal-update");
    expect(goalUpdate?.type === "goal-update" ? goalUpdate.goal.goal : "").toBe("X を直す");
    expect(session.goal.status).toBe("working");
  });
});
