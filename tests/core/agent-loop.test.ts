import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import { ContextManager } from "../../src/core/context-manager.js";
import type { HarnessEvent, Msg, TurnUsage } from "../../src/core/types.js";
import type {
  LlmClient,
  LlmTurnRequest,
  LlmTurnResult,
} from "../../src/core/llm-client.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { normalizeFsPath } from "../../src/tools/safety/path-utils.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";
import { z } from "zod";

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("runAgentLoop", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-loop-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSettings(overrides: Partial<Settings> = {}): Settings {
    return { ...DEFAULT_SETTINGS, ...overrides };
  }

  it("executes tools across turns, records usage in JSONL, and emits done", async () => {
    fs.writeFileSync(path.join(tmpDir, "hello.txt"), "world", "utf8");

    const session = new Session();
    session.push({ role: "user", content: "hello.txtを読んで" });

    let callIndex = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        callIndex += 1;
        if (callIndex === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "c1", name: "read_file", arguments: '{"path":"hello.txt"}' },
            ],
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          };
        }
        onDelta("中身は world です");
        return {
          text: "中身は world です",
          toolCalls: [],
          usage: { inputTokens: 150, outputTokens: 15, totalTokens: 165 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "normal");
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

    expect(events.some((e) => e.type === "tool-start" && e.name === "read_file")).toBe(true);
    expect(events.some((e) => e.type === "tool-end" && e.output === "1 | world")).toBe(true);
    expect(events.some((e) => e.type === "delta" && e.text === "中身は world です")).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: "done" });

    const records = readJsonl(logger.filePath);
    const end = records.find((r) => r.type === "session_end");
    expect(end?.reason).toBe("completed");
    expect(end?.totalTurns).toBe(2);
    expect((end?.totalUsage as Record<string, unknown>)?.totalTokens).toBe(285);
  });

  it("emits a thinking status before the first token and clears it on first text", async () => {
    const session = new Session();
    session.push({ role: "user", content: "考えて" });

    let step = 0;
    let thinkingSeenBeforeDelta = false;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          const idx = events.findIndex((e) => e.type === "status");
          thinkingSeenBeforeDelta = idx >= 0;
          onDelta("結論です。");
          return {
            text: "結論です。",
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "終わりました。",
          toolCalls: [],
          usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "thinking");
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

    const thinking = events.filter(
      (e) => e.type === "status" && e.status === "thinking",
    );
    expect(thinking.length).toBeGreaterThan(0);
    const first = thinking[0];
    expect(first?.type === "status" && typeof first.startedAt).toBe("string");
    expect(thinkingSeenBeforeDelta).toBe(true);
    // Once text arrives the loop must leave the "thinking" state.
    const lastStatus = [...events].reverse().find((e) => e.type === "status");
    expect(
      lastStatus?.type === "status" ? lastStatus.status === "thinking" : false,
    ).toBe(false);
  });

  it("forwards reasoning deltas as status events", async () => {
    const session = new Session();
    session.push({ role: "user", content: "推論して" });

    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta, onReasoning): Promise<LlmTurnResult> {
        onReasoning?.("まず確認");
        onReasoning?.("します");
        onDelta("完了しました。");
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "reasoning");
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

    const reasoning = events.filter(
      (e) => e.type === "status" && e.reasoningDelta,
    );
    expect(reasoning.length).toBeGreaterThanOrEqual(2);
    expect(
      reasoning.every((e) => e.type === "status" && e.status === "thinking"),
    ).toBe(true);
  });

  it("emits a tool-running status before tool execution and clears it after", async () => {
    fs.writeFileSync(path.join(tmpDir, "t.txt"), "hi", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "読んで" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "これから読みます",
            toolCalls: [
              { id: "c1", name: "read_file", arguments: '{"path":"t.txt"}' },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "読了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "tool-status");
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

    const toolStartIdx = events.findIndex((e) => e.type === "tool-start");
    const runningIdx = events.findIndex(
      (e) => e.type === "status" && e.status === "tool-running",
    );
    const toolEndIdx = events.findIndex((e) => e.type === "tool-end");
    // The idle that follows the tool block (there is also an earlier idle when
    // the narration text arrives, so look past tool-end specifically).
    const idleAfterToolIdx = events.findIndex(
      (e, i) => i > toolEndIdx && e.type === "status" && e.status === "idle",
    );

    expect(runningIdx).toBeGreaterThan(-1);
    expect(runningIdx).toBeLessThan(toolStartIdx);
    expect(idleAfterToolIdx).toBeGreaterThan(toolEndIdx);
  });

  it("stops at max_steps and emits notice", async () => {
    const session = new Session();
    session.push({ role: "user", content: "loop" });

    let count = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        count += 1;
        return {
          text: "",
          toolCalls: [
            { id: `c${count}`, name: "list_dir", arguments: '{"path":"."}' },
          ],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "maxsteps");
    await runAgentLoop({
      session,
      settings: makeSettings({ max_steps: 2 }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(count).toBe(2);
    expect(events.some((e) => e.type === "notice" && e.text.includes("最大ターン数"))).toBe(true);
    const end = readJsonl(logger.filePath).find((r) => r.type === "session_end");
    expect(end?.reason).toBe("max_steps");
  });

  it("trips circuit breaker on 3 consecutive identical tool errors", async () => {
    const session = new Session();
    session.push({ role: "user", content: "read missing" });

    let turns = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        turns += 1;
        return {
          text: "",
          toolCalls: [
            {
              id: `c${turns}`,
              name: "read_file",
              arguments: '{"path":"does-not-exist.txt"}',
            },
          ],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "cb");
    await runAgentLoop({
      session,
      settings: makeSettings({ max_steps: 15 }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(turns).toBe(3);
    expect(events.some((e) => e.type === "error" && e.text.includes("サーキットブレーカー"))).toBe(true);
    const records = readJsonl(logger.filePath);
    expect(records.some((r) => r.type === "circuit_breaker")).toBe(true);
    expect(records.find((r) => r.type === "session_end")?.reason).toBe("circuit_breaker");
  });

  it("supports text tool protocol with <tool_use> blocks", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "alpha", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "read a.txt" });

    const seenSystems: string[] = [];
    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest, onDelta): Promise<LlmTurnResult> {
        seenSystems.push(req.system);
        step += 1;
        if (step === 1) {
          const reply = '<tool_use>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_use>';
          onDelta(reply);
          return {
            text: reply,
            toolCalls: [],
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          };
        }
        onDelta("done");
        return {
          text: "done",
          toolCalls: [],
          usage: { inputTokens: 25, outputTokens: 5, totalTokens: 30 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "textproto");
    await runAgentLoop({
      session,
      settings: makeSettings({ tool_protocol: "text" }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(seenSystems[0]).toContain("[TEXT TOOL PROTOCOL]");
    expect(events.some((e) => e.type === "tool-end" && e.output === "1 | alpha")).toBe(true);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.startsWith("TOOL RESULT (read_file)"),
      ),
    ).toBe(true);
  });

  it("stops immediately when AbortSignal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const session = new Session();
    session.push({ role: "user", content: "hi" });

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        throw new Error("should not be called");
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "abort");
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: controller.signal,
    });

    expect(events[0]).toEqual({ type: "circuit-status", state: "ok", count: 0, max: 3 });
    expect(events[1]).toEqual({ type: "notice", text: "停止しました" });
    // Terminal frames: a definitive idle status (clears any "thinking" pill) then done.
    expect(events[events.length - 2]).toEqual({ type: "status", status: "idle" });
    expect(events[events.length - 1]).toEqual({ type: "done" });
  });

  it("keeps the system prefix invariant across turns while appending the static skill index", async () => {
    const session = new Session();
    session.push({ role: "user", content: "作業して" });

    const seen: string[] = [];
    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest): Promise<LlmTurnResult> {
        seen.push(req.system);
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ id: "c1", name: "list_dir", arguments: '{"path":"."}' }],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const logger = new JsonlLogger(logsDir, "skill-prefix");
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: () => {},
      abortSignal: new AbortController().signal,
      systemSuffix: "## SKILL INDEX\n- alpha — path — trigger",
    });

    expect(seen).toHaveLength(2);
    const expected = `${DEFAULT_SETTINGS.system_prompt}\n\n## SKILL INDEX\n- alpha — path — trigger`;
    expect(seen[0]).toBe(expected);
    // Prefix cache: the system prompt is byte-identical on every turn.
    expect(seen[1]).toBe(seen[0]);
  });

  it("injects runtime workspace state only at the message tail, never in the system prefix", async () => {
    const session = new Session();
    session.push({ role: "user", content: "go" });
    session.setRuntime({
      workspaceName: "doppo-workspace",
      workspacePath: "/tmp/doppo-workspace",
      task: "src/core を読む",
    });

    let capturedSystem = "";
    let capturedMessages: Msg[] = [];
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest): Promise<LlmTurnResult> {
        capturedSystem = req.system;
        capturedMessages = req.messages;
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const logger = new JsonlLogger(logsDir, "runtime-tail");
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    // The runtime block is never folded into the static system prompt.
    expect(capturedSystem).toBe(DEFAULT_SETTINGS.system_prompt);
    expect(capturedSystem).not.toContain("<runtime>");
    // It arrives as an ephemeral tail message.
    const last = capturedMessages[capturedMessages.length - 1];
    expect(last?.role).toBe("user");
    expect(last?.role === "user" && last.content).toContain("<runtime>");
    expect(last?.role === "user" && last.content).toContain("/tmp/doppo-workspace");
    // ...and is not persisted into history.
    expect(
      session.messages.some((m) => m.role === "user" && m.content.includes("<runtime>")),
    ).toBe(false);
  });

  it("emits turn-status, scratchpad-update, file-change, and tool-end metadata", async () => {
    fs.writeFileSync(path.join(tmpDir, "demo.ts"), "export const v = 1;\n", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "update memo and edit demo.ts" });
    // Satisfy read-before-edit for the edit_file call below.
    session.markRead(normalizeFsPath(path.join(tmpDir, "demo.ts")));

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "c1",
                name: "update_scratchpad",
                arguments: '{"content":"- demo.ts を編集する"}',
              },
              {
                id: "c2",
                name: "edit_file",
                arguments:
                  '{"path":"demo.ts","search":"v = 1","replace":"v = 2"}',
              },
            ],
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        }
        onDelta("完了しました");
        return {
          text: "完了しました",
          toolCalls: [],
          usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "inspector");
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

    const scratchEv = events.find((e) => e.type === "scratchpad-update");
    expect(scratchEv?.type === "scratchpad-update" && scratchEv.content).toBe(
      "- demo.ts を編集する",
    );

    const fileEv = events.find((e) => e.type === "file-change");
    expect(fileEv?.type === "file-change" && fileEv.path).toBe("demo.ts");
    expect(fileEv?.type === "file-change" && fileEv.action).toBe("edited");

    const toolEnd = events.find(
      (e) => e.type === "tool-end" && e.name === "edit_file",
    );
    expect(toolEnd?.type === "tool-end" && toolEnd.ok).toBe(true);
    expect(typeof (toolEnd?.type === "tool-end" ? toolEnd.durationMs : undefined)).toBe("number");

    const turnEvents = events.filter((e) => e.type === "turn-status");
    const lastTurnEv = turnEvents[turnEvents.length - 1];
    expect(
      lastTurnEv?.type === "turn-status" && lastTurnEv.totalUsage.totalTokens,
    ).toBe(200);
  });

  it("triggers auto-compaction when threshold is exceeded and continues loop cleanly", async () => {
    fs.writeFileSync(path.join(tmpDir, "big.txt"), "A".repeat(400), "utf8");
    const session = new Session();
    session.setScratchpad("継続メモ");
    session.push({ role: "user", content: "長い作業を開始" });

    // Pre-seed 3 completed turns so compaction has older history to summarize
    for (let i = 1; i <= 3; i++) {
      session.push({
        role: "assistant",
        content: `turn ${i}`,
        calls: [{ id: `seed_${i}`, name: "read_file", arguments: '{"path":"big.txt"}' }],
      });
      session.push({
        role: "tool",
        id: `seed_${i}`,
        name: "read_file",
        output: "B".repeat(300),
      });
    }

    const callsSeen: LlmTurnRequest[] = [];
    let callIndex = 0;
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta): Promise<LlmTurnResult> {
        callsSeen.push(req);
        callIndex += 1;
        // Call 1: internal compaction call (must have empty tools!)
        if (callIndex === 1) {
          return {
            text: "## 1. ユーザーの目的・ゴール\n長い作業\n## 2. 完了した作業・変更済みファイル\nseed 1..3\n## 3. 重要な発見・前提条件・エラー経緯\nなし\n## 4. 次に実行すべきアクション\n最終報告",
            toolCalls: [],
            usage: { inputTokens: 500, outputTokens: 80, totalTokens: 580 },
          };
        }
        // Call 2: normal agent turn after compaction
        onDelta("圧縮後も正常に継続しました");
        return {
          text: "圧縮後も正常に継続しました",
          toolCalls: [],
          usage: { inputTokens: 300, outputTokens: 25, totalTokens: 325 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "compact");
    await runAgentLoop({
      session,
      settings: makeSettings({
        auto_compaction: true,
        compaction_threshold_tokens: 100, // low threshold to trigger immediately
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    // Compaction call must pass NO tools
    expect(Object.keys(callsSeen[0]?.tools ?? {})).toHaveLength(0);
    // Main turn after compaction receives compacted summary and keeps fixed system prompt
    expect(callsSeen[1]?.system).toBe(DEFAULT_SETTINGS.system_prompt);
    expect(
      callsSeen[1]?.messages[0]?.role === "user" &&
        callsSeen[1].messages[0].content.includes("[COMPACTED CONVERSATION SUMMARY]"),
    ).toBe(true);

    // SSE compaction event & JSONL compaction entry emitted
    const compactEv = events.find((e) => e.type === "compaction");
    expect(compactEv?.type === "compaction" && compactEv.beforeTokens).toBeGreaterThanOrEqual(100);
    expect(events.some((e) => e.type === "delta" && e.text === "圧縮後も正常に継続しました")).toBe(true);
    expect(session.scratchpad).toBe("継続メモ");

    const records = readJsonl(logger.filePath);
    expect(records.some((r) => r.type === "compaction")).toBe(true);
    expect(records.find((r) => r.type === "session_end")?.reason).toBe("completed");
  });

  it("retries with error feedback instead of silently completing on malformed <tool_use> JSON", async () => {
    const session = new Session();
    session.push({ role: "user", content: "review code" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          // Malformed JSON with unescaped inner quotes (exact DeepSeek failure mode)
          const bad = '<tool_use>{"name": "bash", "arguments": {"command": "node -e "console.log(1)""}}</tool_use>';
          onDelta(bad);
          return {
            text: bad,
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
          };
        }
        onDelta("## コードレビュー結果\n問題点はありません。");
        return {
          text: "## コードレビュー結果\n問題点はありません。",
          toolCalls: [],
          usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "parse-retry");
    await runAgentLoop({
      session,
      settings: makeSettings({ tool_protocol: "text" }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(step).toBe(2);
    expect(events.some((e) => e.type === "notice" && e.text.includes("パースに失敗"))).toBe(true);
    expect(events.some((e) => e.type === "delta" && e.text.includes("コードレビュー結果"))).toBe(true);
  });

  it("completes dangling tool results when aborted mid tool-block", async () => {
    const session = new Session();
    session.push({ role: "user", content: "run two tools" });

    const controller = new AbortController();
    const registry = new ToolRegistry();
    registry.register({
      name: "abort_now",
      description: "aborts the run",
      inputSchema: z.object({}),
      async execute() {
        controller.abort();
        return { ok: true, output: "aborted" };
      },
    });
    registry.register({
      name: "never_runs",
      description: "should not execute",
      inputSchema: z.object({}),
      async execute() {
        return { ok: true, output: "should not run" };
      },
    });

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "",
          toolCalls: [
            { id: "c1", name: "abort_now", arguments: "{}" },
            { id: "c2", name: "never_runs", arguments: "{}" },
          ],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const logger = new JsonlLogger(logsDir, "abort-integrity");
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry,
      contextManager: new ContextManager(),
      logger,
      emit: () => {},
      abortSignal: controller.signal,
    });

    const toolMsgs = session.messages.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => (m as { id: string }).id).sort()).toEqual(["c1", "c2"]);
    const c2 = toolMsgs.find((m) => (m as { id: string }).id === "c2") as
      | { output: string }
      | undefined;
    expect(c2?.output).toContain("Aborted");
  });

  it("repairs dangling tool results when an unexpected exception is thrown mid tool-block", async () => {
    const session = new Session();
    session.push({ role: "user", content: "run two tools" });

    const registry = new ToolRegistry();
    let executed = 0;
    for (const name of ["t1", "t2"]) {
      registry.register({
        name,
        description: "noop",
        inputSchema: z.object({}),
        async execute() {
          executed += 1;
          return { ok: true, output: "ok" };
        },
      });
    }

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "",
          toolCalls: [
            { id: "c1", name: "t1", arguments: "{}" },
            { id: "c2", name: "t2", arguments: "{}" },
          ],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const logger = new JsonlLogger(logsDir, "exception-integrity");
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry,
      contextManager: new ContextManager(),
      logger,
      emit: (e) => {
        // Simulate an unexpected crash while streaming a tool event.
        if (e.type === "tool-end" && e.id === "c1") {
          throw new Error("boom");
        }
      },
      abortSignal: new AbortController().signal,
    });

    const toolIds = session.messages
      .filter((m) => m.role === "tool")
      .map((m) => (m as { id: string }).id);
    expect(toolIds.sort()).toEqual(["c1", "c2"]);
  });

  it("nudges and continues when a tool-less turn ends without a final answer", async () => {
    const session = new Session();
    session.push({ role: "user", content: "レビューして" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          onDelta("確認します");
          return {
            text: "確認します",
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        onDelta("レビュー完了です。問題ありません。");
        return {
          text: "レビュー完了です。問題ありません。",
          toolCalls: [],
          usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "empty-retry");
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

    expect(step).toBe(2);
    expect(
      events.some((e) => e.type === "notice" && e.text.includes("空振り")),
    ).toBe(true);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.includes("タスクはまだ完了していません"),
      ),
    ).toBe(true);
    const end = readJsonl(logger.filePath).find((r) => r.type === "session_end");
    expect(end?.reason).toBe("completed");
    expect(end?.totalTurns).toBe(2);
  });

  it("stops nudging after the retry budget is exhausted", async () => {
    const session = new Session();
    session.push({ role: "user", content: "終わらない作業" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        return {
          text: "うーん",
          toolCalls: [],
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "empty-budget");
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

    // 1 initial turn + 2 nudges, then give up and finish.
    expect(step).toBe(3);
    const recoveries = events.filter(
      (e) => e.type === "notice" && e.text.includes("空振り"),
    );
    expect(recoveries).toHaveLength(2);
    const records = readJsonl(logger.filePath);
    expect(records.filter((r) => r.type === "turn_recovery")).toHaveLength(2);
  });

  it("streams narration text that accompanied tool calls before running the tool", async () => {
    fs.writeFileSync(path.join(tmpDir, "hello.txt"), "world", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "読んで" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          // Narration present but NOT streamed through onDelta.
          return {
            text: "これから hello.txt を確認します",
            toolCalls: [
              { id: "c1", name: "read_file", arguments: '{"path":"hello.txt"}' },
            ],
            usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
          };
        }
        return {
          text: "中身は world でした。",
          toolCalls: [],
          usage: { inputTokens: 25, outputTokens: 6, totalTokens: 31 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "narration");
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

    const deltaIdx = events.findIndex(
      (e) => e.type === "delta" && e.text.includes("これから hello.txt を確認します"),
    );
    const toolStartIdx = events.findIndex(
      (e) => e.type === "tool-start" && e.name === "read_file",
    );
    expect(deltaIdx).toBeGreaterThan(-1);
    expect(toolStartIdx).toBeGreaterThan(-1);
    expect(deltaIdx).toBeLessThan(toolStartIdx);
  });

  it("auto-downgrades to the text protocol when openai mode emits text-embedded calls", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "alpha", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "read a.txt" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          const reply =
            'これから読む。<tool_use>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_use>';
          onDelta(reply);
          return {
            text: reply,
            toolCalls: [],
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          };
        }
        onDelta("完了しました。");
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 22, outputTokens: 6, totalTokens: 28 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "proto-fallback");
    await runAgentLoop({
      session,
      settings: makeSettings({ tool_protocol: "openai" }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(
      events.some((e) => e.type === "notice" && e.text.includes("自動切り替え")),
    ).toBe(true);
    expect(step).toBe(2);
    expect(
      events.some((e) => e.type === "tool-end" && e.output === "1 | alpha"),
    ).toBe(true);
    const records = readJsonl(logger.filePath);
    expect(records.some((r) => r.type === "protocol_fallback")).toBe(true);
    expect(records.find((r) => r.type === "session_end")?.reason).toBe("completed");
  });

  it("carries a resume handoff into the compaction summary and resumes immediately", async () => {
    fs.writeFileSync(path.join(tmpDir, "seed.txt"), "x", "utf8");
    const session = new Session();
    session.setScratchpad("src/app.ts を修正中");
    session.recordFileChange({
      path: "src/app.ts",
      action: "edited",
      timestamp: "2026-12-07T00:00:00.000Z",
    });
    session.push({ role: "user", content: "大きめの作業" });

    for (let i = 1; i <= 3; i++) {
      session.push({
        role: "assistant",
        content: `step ${i}`,
        calls: [{ id: `s${i}`, name: "read_file", arguments: '{"path":"seed.txt"}' }],
      });
      session.push({
        role: "tool",
        id: `s${i}`,
        name: "read_file",
        output: "y".repeat(300),
      });
    }

    const callsSeen: LlmTurnRequest[] = [];
    let callIndex = 0;
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta): Promise<LlmTurnResult> {
        callsSeen.push(req);
        callIndex += 1;
        if (callIndex === 1) {
          return {
            text: "## 1. ユーザーの目的・ゴール\n大きめの作業\n## 2. 完了した作業・変更済みファイル\nstep 1..3",
            toolCalls: [],
            usage: { inputTokens: 500, outputTokens: 80, totalTokens: 580 },
          };
        }
        onDelta("再開して完了しました。");
        return {
          text: "再開して完了しました。",
          toolCalls: [],
          usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "compact-handoff");
    await runAgentLoop({
      session,
      settings: makeSettings({
        auto_compaction: true,
        compaction_threshold_tokens: 100,
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    const compactionEv = events.find((e) => e.type === "compaction");
    expect(compactionEv?.type === "compaction").toBe(true);
    if (compactionEv?.type === "compaction") {
      expect(compactionEv.summary).toContain("## 5. 再開手順");
      expect(compactionEv.summary).toContain("src/app.ts");
    }

    // The immediate post-compaction request must carry the resume instruction.
    const resumeReq = callsSeen[1];
    expect(
      resumeReq?.messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("コンテキスト圧縮が完了しました"),
      ),
    ).toBe(true);
  });

  it("does not append COMPACTION_RESUME_PROMPT when session already ends with a user message", async () => {
    fs.writeFileSync(path.join(tmpDir, "seed.txt"), "x", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "前の指示" });
    for (let i = 1; i <= 3; i++) {
      session.push({
        role: "assistant",
        content: `step ${i}`,
        calls: [{ id: `s${i}`, name: "read_file", arguments: '{"path":"seed.txt"}' }],
      });
      session.push({
        role: "tool",
        id: `s${i}`,
        name: "read_file",
        output: "y".repeat(300),
      });
    }
    session.push({ role: "assistant", content: "前の作業完了", calls: [] });
    // New user prompt at the tail when compaction triggers on turn 1
    session.push({ role: "user", content: "新しい質問です" });

    const callsSeen: LlmTurnRequest[] = [];
    let callIndex = 0;
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta): Promise<LlmTurnResult> {
        callsSeen.push(req);
        callIndex += 1;
        if (callIndex === 1) {
          return {
            text: "## 1. ユーザーの目的・ゴール\n要約\n## 5. 再開手順\n- 続行",
            toolCalls: [],
            usage: { inputTokens: 500, outputTokens: 80, totalTokens: 580 },
          };
        }
        onDelta("新しい質問への回答です。");
        return {
          text: "新しい質問への回答です。",
          toolCalls: [],
          usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 },
        };
      },
    };

    await runAgentLoop({
      session,
      settings: makeSettings({
        auto_compaction: true,
        compaction_threshold_tokens: 100,
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "compact-user-tail"),
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    const postCompactMsgs = callsSeen[1]?.messages ?? [];
    expect(
      postCompactMsgs.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("コンテキスト圧縮が完了しました"),
      ),
    ).toBe(false);
    const lastUser = [...postCompactMsgs].reverse().find((m) => m.role === "user");
    expect(lastUser?.role === "user" && lastUser.content).toContain("新しい質問です");
  });

  it("deduplicates an identical read_file call without rewriting history", async () => {
    fs.writeFileSync(path.join(tmpDir, "dup.txt"), "payload", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "read twice" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step <= 2) {
          return {
            text: "",
            toolCalls: [
              { id: `c${step}`, name: "read_file", arguments: '{"path":"dup.txt"}' },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "done",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "dedup");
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

    const reads = events.filter(
      (e) => e.type === "tool-end" && e.name === "read_file",
    );
    expect(reads).toHaveLength(2);
    expect((reads[0] as { output: string }).output).toContain("1 | payload");
    expect((reads[1] as { output: string }).output).toContain("[Deduplicated");
    // The earlier tool result is preserved byte-for-byte (append-only).
    const toolMsgs = session.messages.filter((m) => m.role === "tool");
    expect((toolMsgs[0] as { output: string }).output).toBe("1 | payload");
  });

  it("emits tool-end for already-executed parallel and aborted serial tools and updates circuit-status on parse_error", async () => {
    const controller = new AbortController();
    const registry = new ToolRegistry();
    registry.register({
      name: "read_file",
      description: "mock read",
      inputSchema: z.object({ path: z.string() }),
      async execute(args) {
        if (args.path === "fail.ts") return { ok: false, output: "ERROR: missing" };
        return { ok: true, output: `ok:${args.path}` };
      },
    });
    registry.register({
      name: "bash",
      description: "mock bash that sees abort",
      inputSchema: z.object({ command: z.string() }),
      async execute() {
        controller.abort();
        return { ok: false, output: "ERROR: bash: aborted by stop signal" };
      },
    });

    // 1) Parallel batch where first call trips circuit breaker: second already-executed call still emits tool-end.
    const session1 = new Session();
    session1.push({ role: "user", content: "parallel batch trip" });
    let s1 = 0;
    const events1: HarnessEvent[] = [];
    await runAgentLoop({
      session: session1,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient: {
        async streamTurn(): Promise<LlmTurnResult> {
          s1 += 1;
          if (s1 <= 2) {
            return {
              text: "",
              toolCalls: [{ id: `f${s1}`, name: "read_file", arguments: '{"path":"fail.ts"}' }],
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          }
          return {
            text: "",
            toolCalls: [
              { id: "f3", name: "read_file", arguments: '{"path":"fail.ts"}' },
              { id: "ok1", name: "read_file", arguments: '{"path":"good.ts"}' },
            ],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      },
      registry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "cb-parallel"),
      emit: (e) => events1.push(e),
      abortSignal: new AbortController().signal,
    });
    const ends1 = events1.filter((e) => e.type === "tool-end");
    expect(ends1.map((e) => (e as { id?: string }).id)).toEqual(["f1", "f2", "f3", "ok1"]);

    // 2) Aborted serial bash tool still emits tool-end so UI does not stay "running".
    const session2 = new Session();
    session2.push({ role: "user", content: "run bash and abort" });
    const events2: HarnessEvent[] = [];
    await runAgentLoop({
      session: session2,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient: {
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "",
            toolCalls: [{ id: "b1", name: "bash", arguments: '{"command":"sleep 10"}' }],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      },
      registry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "serial-abort"),
      emit: (e) => events2.push(e),
      abortSignal: controller.signal,
    });
    const bashEnd = events2.find((e) => e.type === "tool-end" && e.id === "b1");
    expect(bashEnd).toBeDefined();

    // 3) parse_error emits circuit-status (warning -> tripped) and updates session.circuitState.
    const session3 = new Session();
    session3.push({ role: "user", content: "bad json" });
    const events3: HarnessEvent[] = [];
    await runAgentLoop({
      session: session3,
      settings: makeSettings({ tool_protocol: "text" }),
      rootDir: tmpDir,
      llmClient: {
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "<tool_use>{broken json</tool_use>",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      },
      registry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "parse-cb"),
      emit: (e) => events3.push(e),
      abortSignal: new AbortController().signal,
    });
    const cbEvents = events3.filter((e) => e.type === "circuit-status");
    expect(cbEvents.some((e) => e.type === "circuit-status" && e.state === "warning" && e.toolName === "parse_error")).toBe(true);
    expect(cbEvents.some((e) => e.type === "circuit-status" && e.state === "tripped" && e.toolName === "parse_error")).toBe(true);
    expect(session3.circuitState.state).toBe("tripped");
  });

  it("clone() copies the read tracker so a fork can edit already-read files", () => {
    const session = new Session();
    const readPath = normalizeFsPath(path.join(tmpDir, "demo.ts"));
    session.markRead(readPath);

    const forked = session.clone();
    expect(forked.hasRead(readPath)).toBe(true);

    // The tracker itself is independent after cloning.
    const other = normalizeFsPath(path.join(tmpDir, "other.ts"));
    forked.markRead(other);
    expect(forked.hasRead(other)).toBe(true);
    expect(session.hasRead(other)).toBe(false);
  });

  it("ends at max_steps without appending a synthetic retry message on the final turn", async () => {
    const session = new Session();
    session.push({ role: "user", content: "bad json" });

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "<tool_use>{broken json</tool_use>",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const logger = new JsonlLogger(logsDir, "final-parse");
    const result = await runAgentLoop({
      session,
      settings: makeSettings({ max_steps: 1, tool_protocol: "text" }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(result.endReason).toBe("max_steps");
    expect(
      events.some((e) => e.type === "notice" && e.text.includes("最大ターン数")),
    ).toBe(true);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.startsWith("TOOL RESULT (parse_error)"),
      ),
    ).toBe(false);
    const end = readJsonl(logger.filePath).find((r) => r.type === "session_end");
    expect(end?.reason).toBe("max_steps");
  });

  it("ends at max_steps without leaving an unanswered empty-turn nudge on the final turn", async () => {
    const session = new Session();
    session.push({ role: "user", content: "終わらない作業" });

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "確認します",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const result = await runAgentLoop({
      session,
      settings: makeSettings({ max_steps: 1 }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "final-empty"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(result.endReason).toBe("max_steps");
    expect(
      events.some((e) => e.type === "notice" && e.text.includes("最大ターン数")),
    ).toBe(true);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.includes("タスクはまだ完了していません"),
      ),
    ).toBe(false);
  });

  it("ends at max_steps instead of injecting an unanswered auto-continue on the final turn", async () => {
    const session = new Session();
    session.push({ role: "user", content: "作業して" });
    session.setGoalState({
      goal: "全部やる",
      status: "working",
      autoContinue: true,
      maxAutoContinues: 3,
      add_task: { title: "残タスク" },
    });

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "まだ作業中です。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const result = await runAgentLoop({
      session,
      settings: makeSettings({ max_steps: 1 }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "final-autocontinue"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(result.endReason).toBe("max_steps");
    expect(
      events.some((e) => e.type === "notice" && e.text.includes("最大ターン数")),
    ).toBe(true);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.includes("[Auto-Continue"),
      ),
    ).toBe(false);
    expect(session.goal.autoContinuesUsed).toBe(0);
  });

  it("resets deduplication after auto-compaction so re-reads are not collapsed", async () => {
    fs.writeFileSync(path.join(tmpDir, "big.txt"), "A".repeat(400), "utf8");
    const session = new Session();
    session.push({ role: "user", content: "圧縮をまたいで再読" });
    for (let i = 1; i <= 3; i++) {
      session.push({
        role: "assistant",
        content: `seed ${i}`,
        calls: [{ id: `s${i}`, name: "read_file", arguments: '{"path":"big.txt"}' }],
      });
      session.push({
        role: "tool",
        id: `s${i}`,
        name: "read_file",
        output: "B".repeat(80),
      });
    }

    const readArgs = '{"path":"big.txt"}';
    let callIndex = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        callIndex += 1;
        if (callIndex === 1) {
          return {
            text: "",
            toolCalls: [{ id: "r1", name: "read_file", arguments: readArgs }],
            usage: { inputTokens: 5000, outputTokens: 5, totalTokens: 5005 },
          };
        }
        if (callIndex === 2) {
          return {
            text: "## 1. ユーザーの目的・ゴール\n再読\n## 5. 再開手順\n- 再読する",
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          };
        }
        if (callIndex === 3) {
          return {
            text: "",
            toolCalls: [{ id: "r2", name: "read_file", arguments: readArgs }],
            usage: { inputTokens: 200, outputTokens: 5, totalTokens: 205 },
          };
        }
        onDelta("完了");
        return {
          text: "完了",
          toolCalls: [],
          usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings({
        auto_compaction: true,
        compaction_threshold_tokens: 2000,
        max_steps: 5,
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "dedup-reset"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(events.some((e) => e.type === "compaction")).toBe(true);
    const reads = events.filter(
      (e) => e.type === "tool-end" && e.name === "read_file",
    );
    expect(reads).toHaveLength(2);
    expect((reads[0] as { output: string }).output).toContain("1 | A");
    expect((reads[1] as { output: string }).output).toContain("1 | A");
    expect((reads[1] as { output: string }).output).not.toContain("[Deduplicated");
  });

  it("keeps circuit-status counts aligned with the breaker after a success on different args", async () => {
    const session = new Session();
    session.push({ role: "user", content: "mix success and failures" });

    const registry = new ToolRegistry();
    registry.register({
      name: "read_file",
      description: "mock read",
      inputSchema: z.object({ path: z.string() }),
      async execute(args) {
        return args.path === "fail.ts"
          ? { ok: false, output: "ERROR: missing" }
          : { ok: true, output: `ok:${args.path}` };
      },
    });

    const sequence = [
      '{"path":"fail.ts"}',
      '{"path":"good.ts"}',
      '{"path":"fail.ts"}',
      '{"path":"fail.ts"}',
      '{"path":"fail.ts"}',
    ];
    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        const args = sequence[step];
        step += 1;
        if (args === undefined) {
          return {
            text: "完了しました。",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        }
        return {
          text: "",
          toolCalls: [{ id: `c${step}`, name: "read_file", arguments: args }],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    const result = await runAgentLoop({
      session,
      settings: makeSettings({ max_steps: 10 }),
      rootDir: tmpDir,
      llmClient,
      registry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "circuit-sync"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    const warningCounts = events
      .filter(
        (e) => e.type === "circuit-status" && e.state === "warning",
      )
      .map((e) => (e as { count: number }).count);
    // fail(1) -> success resets -> fail(1) -> fail(2) -> fail(3, tripped)
    expect(warningCounts).toEqual([1, 1, 2]);
    const tripped = events.find(
      (e) => e.type === "circuit-status" && e.state === "tripped",
    );
    expect(tripped?.type === "circuit-status" ? tripped.count : -1).toBe(3);
    expect(result.endReason).toBe("circuit_breaker");
  });

  it("tolerates usage objects with missing numeric fields instead of producing NaN", async () => {
    const session = new Session();
    session.push({ role: "user", content: "hi" });

    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "完了しました。",
          toolCalls: [],
          // Older/custom clients may omit output/total/cached fields.
          usage: { inputTokens: 10 } as unknown as TurnUsage,
        };
      },
    };

    const result = await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "usage-undefined"),
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    expect(Number.isNaN(session.totalUsage.totalTokens)).toBe(false);
    expect(session.totalUsage).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      totalTokens: 10,
      cachedInputTokens: 0,
    });
    expect(Number.isNaN(result.usage.totalTokens)).toBe(false);
    expect(result.usage.totalTokens).toBe(10);
  });

  it("feeds back a malformed <tool_use> block even when another block in the same turn parsed", async () => {
    fs.writeFileSync(path.join(tmpDir, "ok.txt"), "OK", "utf8");
    const session = new Session();
    session.push({ role: "user", content: "read and broken" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          const reply = [
            '<tool_use>{"name":"read_file","arguments":{"path":"ok.txt"}}</tool_use>',
            "<tool_use>{broken json</tool_use>",
          ].join("\n");
          onDelta(reply);
          return {
            text: reply,
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        onDelta("完了しました。");
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings({ tool_protocol: "text" }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "mixed-parse"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(step).toBe(2);
    // The valid block still executed.
    expect(
      events.some(
        (e) => e.type === "tool-end" && e.name === "read_file" && e.ok,
      ),
    ).toBe(true);
    // The malformed block is reported back instead of being silently dropped.
    expect(
      events.some(
        (e) => e.type === "notice" && e.text.includes("パースに失敗"),
      ),
    ).toBe(true);
    expect(
      session.messages.some(
        (m) =>
          m.role === "user" && m.content.startsWith("TOOL RESULT (parse_error)"),
      ),
    ).toBe(true);
  });

  it("raises maxTokens automatically for a reasoning-capable model", async () => {
    const session = new Session();
    session.push({ role: "user", content: "推論して" });

    const seenMaxTokens: number[] = [];
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest): Promise<LlmTurnResult> {
        seenMaxTokens.push(req.maxTokens);
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    await runAgentLoop({
      session,
      settings: makeSettings({
        provider: "anthropic-compatible",
        model: "claude-sonnet-4-5",
        max_tokens: 4096,
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "reasoning-maxtokens"),
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    // 4096 is below the 16k reasoning floor, so the request carries 16384.
    expect(seenMaxTokens).toEqual([16_384]);
  });

  it("keeps the configured maxTokens for a non-reasoning model", async () => {
    const session = new Session();
    session.push({ role: "user", content: "hi" });

    const seenMaxTokens: number[] = [];
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest): Promise<LlmTurnResult> {
        seenMaxTokens.push(req.maxTokens);
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    await runAgentLoop({
      session,
      settings: makeSettings({
        provider: "openai-compatible",
        model: "gpt-4.1-mini",
        max_tokens: 4096,
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "plain-maxtokens"),
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    expect(seenMaxTokens).toEqual([4096]);
  });

  it("applies the static model directive only when explicitly enabled", async () => {
    const session = new Session();
    session.push({ role: "user", content: "作業して" });

    const seen: string[] = [];
    const llmClient: LlmClient = {
      async streamTurn(req: LlmTurnRequest): Promise<LlmTurnResult> {
        seen.push(req.system);
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    await runAgentLoop({
      session,
      settings: makeSettings({ provider: "openai-compatible", model: "gpt-5" }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "model-directive"),
      emit: () => {},
      abortSignal: new AbortController().signal,
      enableModelAdaptation: true,
    });

    expect(seen[0]?.startsWith(DEFAULT_SETTINGS.system_prompt)).toBe(true);
    expect(seen[0]).toContain("model_adaptation");
  });
});
