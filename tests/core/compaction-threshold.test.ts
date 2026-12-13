import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import { ContextManager } from "../../src/core/context-manager.js";
import type { HarnessEvent } from "../../src/core/types.js";
import type { LlmClient, LlmTurnResult } from "../../src/core/llm-client.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";

describe("auto-compaction threshold", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-thresh-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSettings(overrides: Partial<Settings> = {}): Settings {
    return { ...DEFAULT_SETTINGS, ...overrides };
  }

  function seedTurns(session: Session, count: number, outputChars: number) {
    for (let i = 1; i <= count; i++) {
      session.push({
        role: "assistant",
        content: `step ${i}`,
        calls: [{ id: `s${i}`, name: "read_file", arguments: '{"path":"x"}' }],
      });
      session.push({
        role: "tool",
        id: `s${i}`,
        name: "read_file",
        output: "Z".repeat(outputChars),
      });
    }
  }

  it("does not compact a large-but-under-180k history on the default threshold", async () => {
    const session = new Session();
    session.push({ role: "user", content: "long task" });
    // ~60k tokens of history: well above the old 32k default, below 180k.
    seedTurns(session, 3, 60_000);

    let compactionCalls = 0;
    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(req): Promise<LlmTurnResult> {
        // Internal compaction calls carry no tools and a compaction system prompt.
        if (Object.keys(req.tools).length === 0) compactionCalls += 1;
        step += 1;
        return {
          text: step === 1 ? "done" : "done",
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings(), // default 180_000 threshold
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "under"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(compactionCalls).toBe(0);
    expect(events.some((e) => e.type === "compaction")).toBe(false);
  });

  it("compacts once the history exceeds the configured threshold", async () => {
    const session = new Session();
    session.push({ role: "user", content: "long task" });
    // ~250k ASCII chars ≈ 62k tokens per tool output ×3 ≈ 187k tokens > 100k.
    seedTurns(session, 3, 250_000);

    let compactionCalls = 0;
    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta): Promise<LlmTurnResult> {
        if (Object.keys(req.tools).length === 0) {
          compactionCalls += 1;
          return {
            text: "## 1. 目的\n継続\n## 2. 完了\nseed\n## 3. 発見\nなし\n## 4. 次\n完了",
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          };
        }
        step += 1;
        onDelta("ok");
        return {
          text: "ok",
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        };
      },
    };

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings({ compaction_threshold_tokens: 100_000 }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "over"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    expect(compactionCalls).toBe(1);
    expect(events.some((e) => e.type === "compaction")).toBe(true);
  });

  it("does not re-compact on the next turn when the history is still over threshold", async () => {
    const session = new Session();
    session.push({ role: "user", content: "huge history" });
    // Keeping the last two turns still leaves ~30k tokens, well over the
    // threshold, so a naive loop would try to compact again immediately.
    for (let i = 1; i <= 4; i++) {
      session.push({
        role: "assistant",
        content: `step ${i}`,
        calls: [{ id: `s${i}`, name: "read_file", arguments: '{"path":"big.txt"}' }],
      });
      session.push({
        role: "tool",
        id: `s${i}`,
        name: "read_file",
        output: "Z".repeat(60_000),
      });
    }

    let compactionCalls = 0;
    let agentCalls = 0;
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta): Promise<LlmTurnResult> {
        if (Object.keys(req.tools).length === 0) {
          compactionCalls += 1;
          return {
            text: "## 1. 目的\n継続\n## 5. 再開手順\n- 続行",
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          };
        }
        agentCalls += 1;
        if (agentCalls === 1) {
          // Keep the loop alive so the following turn runs its compaction check
          // while the (estimated) history is still over the threshold.
          return {
            text: "",
            toolCalls: [
              { id: "r1", name: "read_file", arguments: '{"path":"big.txt"}' },
            ],
            usage: { inputTokens: 20_000, outputTokens: 10, totalTokens: 20_010 },
          };
        }
        onDelta("完了しました。");
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 200, outputTokens: 10, totalTokens: 210 },
        };
      },
    };

    fs.writeFileSync(path.join(tmpDir, "big.txt"), "ok", "utf8");
    const events: HarnessEvent[] = [];
    const result = await runAgentLoop({
      session,
      settings: makeSettings({
        auto_compaction: true,
        compaction_threshold_tokens: 4_000,
      }),
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "no-recompact"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    // Exactly one compaction despite two turns running over the threshold.
    expect(compactionCalls).toBe(1);
    expect(events.filter((e) => e.type === "compaction")).toHaveLength(1);
    expect(result.endReason).toBe("completed");
  });

  it("propagates cachedInputTokens into cumulative session usage", async () => {
    const session = new Session();
    session.push({ role: "user", content: "hi" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "done",
            toolCalls: [],
            usage: {
              inputTokens: 1000,
              outputTokens: 50,
              totalTokens: 1050,
              cachedInputTokens: 900,
            },
          };
        }
        return {
          text: "done",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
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
      logger: new JsonlLogger(logsDir, "cache"),
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    expect(session.totalUsage.inputTokens).toBe(1000);
    expect(session.totalUsage.cachedInputTokens).toBe(900);
  });
});
