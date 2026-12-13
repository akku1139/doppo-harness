import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import { ContextManager } from "../../src/core/context-manager.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import type { LlmClient } from "../../src/core/llm-client.js";
import type { HarnessEvent } from "../../src/core/types.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";

describe("thinking-end lifecycle", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-thinking-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function run(llmClient: LlmClient, signal = new AbortController().signal): Promise<HarnessEvent[]> {
    const session = new Session();
    session.push({ role: "user", content: "調べて" });
    const events: HarnessEvent[] = [];
    return runAgentLoop({
      session,
      settings: { ...DEFAULT_SETTINGS, max_steps: 4 },
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "thinking-end"),
      emit: (e) => events.push(e),
      abortSignal: signal,
    }).then(() => events);
  }

  it("emits thinking-end exactly once before the first text delta", async () => {
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta) {
        onDelta("結論です。");
        return {
          text: "結論です。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events = await run(llmClient);
    const endIdx = events.findIndex((e) => e.type === "thinking-end");
    expect(endIdx).toBeGreaterThan(-1);
    const end = events[endIdx];
    expect(end?.type === "thinking-end" && typeof end.elapsedMs).toBe("number");
    expect(end?.type === "thinking-end" && end.elapsedMs >= 0).toBe(true);

    // thinking status -> thinking-end -> idle -> delta -> ... -> done
    const thinkingIdx = events.findIndex(
      (e) => e.type === "status" && e.status === "thinking",
    );
    const deltaIdx = events.findIndex((e) => e.type === "delta" && e.text.length > 0);
    expect(thinkingIdx).toBeGreaterThan(-1);
    expect(thinkingIdx).toBeLessThan(endIdx);
    expect(endIdx).toBeLessThan(deltaIdx);

    // Exactly one thinking-end for one model request, and it precedes done.
    expect(events.filter((e) => e.type === "thinking-end")).toHaveLength(1);
    expect(endIdx).toBeLessThan(events.findIndex((e) => e.type === "done"));
    // No re-entry into "thinking" after the phase closed.
    expect(
      events
        .slice(endIdx + 1)
        .some((e) => e.type === "status" && e.status === "thinking"),
    ).toBe(false);
  });

  it("closes thinking before tool-running even when the model returns no text", async () => {
    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn() {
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

    const events = await run(llmClient);
    const toolStartIdx = events.findIndex((e) => e.type === "tool-start");
    const firstEndIdx = events.findIndex((e) => e.type === "thinking-end");
    expect(toolStartIdx).toBeGreaterThan(-1);
    expect(firstEndIdx).toBeGreaterThan(-1);
    expect(firstEndIdx).toBeLessThan(toolStartIdx);
    // One per model request (tool turn + final text turn).
    expect(events.filter((e) => e.type === "thinking-end")).toHaveLength(2);
  });

  it("emits thinking-end when the run is aborted mid-request", async () => {
    const controller = new AbortController();
    const llmClient: LlmClient = {
      streamTurn(req) {
        // Abort once the request is in flight, i.e. while thinking is active.
        setTimeout(() => controller.abort(), 10);
        return new Promise((_resolve, reject) => {
          if (req.abortSignal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          req.abortSignal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      },
    };

    const events = await run(llmClient, controller.signal);

    const ends = events.filter((e) => e.type === "thinking-end");
    expect(ends.length).toBeGreaterThanOrEqual(1);
    const endIdx = events.findIndex((e) => e.type === "thinking-end");
    expect(events.some((e) => e.type === "notice" && e.text.includes("停止"))).toBe(
      true,
    );
    expect(events[events.length - 1]).toEqual({ type: "done" });
    // Terminal idle comes after the thinking-end, so the UI can settle.
    const lastIdleIdx = events.findLastIndex(
      (e) => e.type === "status" && e.status === "idle",
    );
    expect(lastIdleIdx).toBeGreaterThan(endIdx);
  });

  it("does not re-enter the thinking phase for reasoning that arrives after the first text delta", async () => {
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta, onReasoning) {
        onDelta("回答です。");
        // A provider that interleaves a late reasoning delta after text must not
        // leave the UI stuck on "thinking" with no following thinking-end.
        onReasoning?.("遅れて届いた推論");
        return {
          text: "回答です。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const events = await run(llmClient);
    const endIdx = events.findIndex((e) => e.type === "thinking-end");
    expect(endIdx).toBeGreaterThan(-1);
    expect(
      events
        .slice(endIdx + 1)
        .some((e) => e.type === "status" && e.status === "thinking"),
    ).toBe(false);
  });
});
