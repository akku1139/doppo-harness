import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import { ContextManager } from "../../src/core/context-manager.js";
import type { HarnessEvent } from "../../src/core/types.js";
import type {
  LlmClient,
  LlmTurnResult,
} from "../../src/core/llm-client.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createReadFileTool } from "../../src/tools/read-file.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";

describe("runAgentLoop parallel tool execution", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-parallel-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeSettings(overrides: Partial<Settings> = {}): Settings {
    return { ...DEFAULT_SETTINGS, ...overrides };
  }

  it("runs consecutive read-only calls concurrently and preserves call order in history", async () => {
    // A barrier that only resolves once BOTH read tools have started executing.
    // If the loop ran them serially, the first would block forever and the test
    // would time out — proving the reads are actually parallel.
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((res) => {
      release = res;
    });

    const registry = new ToolRegistry();
    const order: string[] = [];
    registry.register({
      name: "read_file",
      description: "test read",
      inputSchema: z.object({ path: z.string() }),
      async execute(args) {
        started += 1;
        order.push(`start:${args.path}`);
        if (started === 2) release();
        await bothStarted;
        order.push(`end:${args.path}`);
        return { ok: true, output: `content of ${args.path}` };
      },
    });

    const session = new Session();
    session.push({ role: "user", content: "read two files" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' },
              { id: "c2", name: "read_file", arguments: '{"path":"b.ts"}' },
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
    await runAgentLoop({
      session,
      settings: makeSettings(),
      rootDir: tmpDir,
      llmClient,
      registry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "parallel"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    // Both executions overlapped: both "start" lines precede the first "end".
    expect(order.slice(0, 2).every((o) => o.startsWith("start:"))).toBe(true);
    expect(started).toBe(2);

    // History keeps the model's call order, not completion order.
    const toolMsgs = session.messages.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => (m as { id: string }).id)).toEqual(["c1", "c2"]);
    expect((toolMsgs[0] as { output: string }).output).toBe("content of a.ts");
    expect((toolMsgs[1] as { output: string }).output).toBe("content of b.ts");

    const starts = events.filter((e) => e.type === "tool-start");
    expect(starts.map((e) => (e as { id: string }).id)).toEqual(["c1", "c2"]);
  }, 10_000);

  it("does not overlap a mutating tool with subsequent calls", async () => {
    const log: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "read_file",
      description: "test read",
      inputSchema: z.object({ path: z.string() }),
      async execute(args) {
        log.push(`read:start:${args.path}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`read:end:${args.path}`);
        return { ok: true, output: "x" };
      },
    });
    registry.register({
      name: "write_file",
      description: "test write",
      inputSchema: z.object({ path: z.string() }),
      async execute() {
        log.push("write:start");
        await new Promise((r) => setTimeout(r, 5));
        log.push("write:end");
        return { ok: true, output: "wrote" };
      },
    });

    const session = new Session();
    session.push({ role: "user", content: "write then read" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "w1", name: "write_file", arguments: '{"path":"x.ts"}' },
              { id: "r1", name: "read_file", arguments: '{"path":"y.ts"}' },
            ],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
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
      registry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "serial"),
      emit: () => {},
      abortSignal: new AbortController().signal,
    });

    // The mutating write fully completes before the following read starts.
    expect(log.indexOf("write:end")).toBeLessThan(log.indexOf("read:start:y.ts"));
  }, 10_000);

  it("executes multiple <tool_use> blocks emitted in text mode in a single turn", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "AAA", "utf8");
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "BBB", "utf8");

    const session = new Session();
    session.push({ role: "user", content: "read both" });

    let step = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          const reply = [
            '<tool_use>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_use>',
            '<tool_use>{"name": "read_file", "arguments": {"path": "b.txt"}}</tool_use>',
          ].join("\n");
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
          usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
        };
      },
    };

    const textRegistry = new ToolRegistry();
    textRegistry.register(createReadFileTool());

    const events: HarnessEvent[] = [];
    await runAgentLoop({
      session,
      settings: makeSettings({ tool_protocol: "text" }),
      rootDir: tmpDir,
      llmClient,
      registry: textRegistry,
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "text-multi"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
    });

    const ends = events.filter((e) => e.type === "tool-end");
    expect(ends).toHaveLength(2);
    expect((ends[0] as { output: string }).output).toContain("1 | AAA");
    expect((ends[1] as { output: string }).output).toContain("1 | BBB");

    const results = session.messages.filter(
      (m) => m.role === "user" && m.content.startsWith("TOOL RESULT (read_file)"),
    );
    expect(results).toHaveLength(2);
    expect((results[0] as { content: string }).content).toContain("AAA");
    expect((results[1] as { content: string }).content).toContain("BBB");
  });
});
