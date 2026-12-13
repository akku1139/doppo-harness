import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import { ContextManager } from "../../src/core/context-manager.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import {
  runSubagent,
  SUBAGENT_SYSTEM_PROMPT,
  type SubagentRuntime,
} from "../../src/core/subagent.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import type { LlmClient } from "../../src/core/llm-client.js";
import type { HarnessEvent } from "../../src/core/types.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";

describe("parallel spawn_subagent", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-parallel-sub-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("runs multiple subagents concurrently and returns every report to the parent", async () => {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const safety = setTimeout(() => release(), 1500);

    let parentStep = 0;
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta) {
        if (req.system === SUBAGENT_SYSTEM_PROMPT) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (active >= 2) release();
          await gate;
          active -= 1;

          const last = req.messages[req.messages.length - 1];
          const content = last && last.role === "user" ? last.content : "";
          const task = /タスク:\s*(.+)/.exec(content)?.[1]?.trim() ?? "unknown";
          const text = `## ①結論・要約\n${task} の調査が完了しました。\n## ②根拠（ファイルパス:行番号）\nsrc/a.ts:1\n## ③問題点・注意点\nなし`;
          onDelta(text);
          return {
            text,
            toolCalls: [],
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 50 },
          };
        }

        parentStep += 1;
        if (parentStep === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "s1", name: "spawn_subagent", arguments: '{"task":"alpha","target_paths":["src"]}' },
              { id: "s2", name: "spawn_subagent", arguments: '{"task":"beta"}' },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        onDelta("完了しました。");
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        };
      },
    };

    const settings = { ...DEFAULT_SETTINGS, max_steps: 5 };
    const logger = new JsonlLogger(logsDir, "parallel-sub");
    const runtime: SubagentRuntime = {
      rootDir: tmpDir,
      settings,
      llmClient,
      logger,
      abortSignal: new AbortController().signal,
    };

    const session = new Session();
    session.push({ role: "user", content: "並列で調査して" });
    const events: HarnessEvent[] = [];

    await runAgentLoop({
      session,
      settings,
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger,
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
      spawnSubagent: (req) => runSubagent(runtime, req),
    });
    clearTimeout(safety);

    // Both children overlapped: the barrier only releases when 2 are running.
    expect(maxActive).toBeGreaterThanOrEqual(2);

    const ends = events.filter(
      (e): e is Extract<HarnessEvent, { type: "tool-end" }> =>
        e.type === "tool-end" && e.name === "spawn_subagent",
    );
    expect(ends).toHaveLength(2);
    const outputs = ends.map((e) => e.output);
    expect(outputs.every((o) => o.includes("status=completed"))).toBe(true);
    expect(outputs.every((o) => o.includes("turns=1"))).toBe(true);
    expect(outputs.some((o) => o.includes("alpha"))).toBe(true);
    expect(outputs.some((o) => o.includes("beta"))).toBe(true);
    // Meta is present in each returned report.
    expect(outputs.every((o) => /^\[subagent status=completed /.test(o))).toBe(true);

    // Parent session.totalUsage rolls up parent turns (15 + 15) + 2 subagents (120 + 120) = 270.
    expect(session.totalUsage.totalTokens).toBe(270);
    expect(session.totalUsage.cachedInputTokens).toBe(100);
  }, 10_000);
});
