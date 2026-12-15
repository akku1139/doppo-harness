import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { Session } from "../../src/core/session.js";
import type { LlmClient } from "../../src/core/llm-client.js";
import type { ToolContext } from "../../src/tools/registry.js";
import { createReadOnlyRegistry } from "../../src/tools/index.js";
import {
  runSubagent,
  SUBAGENT_SYSTEM_PROMPT,
  SUBAGENT_REPORT_MAX_CHARS,
  type SubagentRuntime,
} from "../../src/core/subagent.js";
import { JsonlLogger, type LogWriter } from "../../src/observability/jsonl-logger.js";
import type { ConsoleReporter } from "../../src/observability/console-logger.js";

describe("subagent registry (read-only isolation)", () => {
  it("exposes only read tools and never spawn/write/exec tools", () => {
    const names = createReadOnlyRegistry()
      .list()
      .map((t) => t.name)
      .sort();
    expect(names).toEqual([
      "file_outline",
      "find_files",
      "grep_search",
      "list_dir",
      "read_file",
      "read_image",
      "read_url",
    ]);
    for (const forbidden of [
      "spawn_subagent",
      "write_file",
      "edit_file",
      "apply_patch",
      "bash",
      "update_scratchpad",
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });

  it("enforces the staging root boundary via resolveSafePath", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-sub-root-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-sub-out-"));
    try {
      fs.writeFileSync(path.join(root, "inside.txt"), "ok", "utf8");
      fs.writeFileSync(path.join(outside, "secret.txt"), "secret", "utf8");
      const ctx: ToolContext = {
        rootDir: root,
        session: new Session(),
        abortSignal: new AbortController().signal,
      };
      const reg = createReadOnlyRegistry();

      const ok = await reg.execute("read_file", { path: "inside.txt" }, ctx);
      expect(ok.ok).toBe(true);

      const escaped = await reg.execute(
        "read_file",
        { path: path.join(outside, "secret.txt") },
        ctx,
      );
      expect(escaped.ok).toBe(false);
      expect(escaped.output).toMatch(/traversal blocked/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("runSubagent", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-sub-run-"));
    logsDir = path.join(tmpDir, "logs");
    fs.writeFileSync(path.join(tmpDir, "a.ts"), "export const a = 1;\n", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function runtime(llmClient: LlmClient, signal: AbortSignal, reporter?: ConsoleReporter): SubagentRuntime {
    return {
      rootDir: tmpDir,
      settings: { ...DEFAULT_SETTINGS, system_prompt: "PARENT_PROMPT" },
      llmClient,
      logger: new JsonlLogger(logsDir, "subagent"),
      reporter,
      abortSignal: signal,
    };
  }

  it("returns a structured report with a metadata header and log hooks", async () => {
    const calls: string[] = [];
    const reporter: ConsoleReporter = {
      subagentStart: (info) => calls.push(`start:${info.task}`),
      subagentEnd: (info) => calls.push(`end:${info.status}:${info.turns}`),
    };

    let capturedSystem = "";
    let capturedUser = "";
    const llmClient: LlmClient = {
      async streamTurn(req, onDelta) {
        capturedSystem = req.system;
        const last = req.messages[req.messages.length - 1];
        capturedUser = last && last.role === "user" ? last.content : "";
        const text =
          "## ①結論・要約\n調査完了\n## ②根拠（ファイルパス:行番号）\na.ts:1\n## ③問題点・注意点\nなし";
        onDelta(text);
        return {
          text,
          toolCalls: [],
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedInputTokens: 800 },
        };
      },
    };

    const res = await runSubagent(
      runtime(llmClient, new AbortController().signal, reporter),
      { task: "a.ts を調査", targetPaths: ["a.ts"] },
    );

    // Lightweight investigation prompt, never the parent prompt / skill index.
    expect(capturedSystem).toBe(SUBAGENT_SYSTEM_PROMPT);
    expect(capturedSystem).not.toContain("PARENT_PROMPT");
    expect(capturedUser).toContain("a.ts を調査");
    expect(capturedUser).toContain("- a.ts");

    expect(res.ok).toBe(true);
    expect(res.output).toMatch(/^\[subagent status=completed turns=1 /);
    expect(res.output).toContain("in=1000");
    expect(res.output).toContain("out=200");
    expect(res.output).toContain("cache=800 (80%)");
    expect(res.output).toContain("ms]");
    expect(res.output).toContain("## ①結論・要約");

    expect(calls).toEqual(["start:a.ts を調査", "end:completed:1"]);
  });

  it("caps the returned report at the configured limit", async () => {
    const huge = "x".repeat(SUBAGENT_REPORT_MAX_CHARS * 3);
    const llmClient: LlmClient = {
      async streamTurn() {
        return {
          text: huge,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      },
    };
    const res = await runSubagent(runtime(llmClient, new AbortController().signal), {
      task: "big",
    });
    const length = Array.from(res.output).length;
    expect(length).toBeLessThanOrEqual(SUBAGENT_REPORT_MAX_CHARS);
    expect(res.output).toContain("文字省略");
  });

  it("stops promptly when the parent abort signal fires", async () => {
    const controller = new AbortController();
    const llmClient: LlmClient = {
      streamTurn(req) {
        return new Promise((_resolve, reject) => {
          if (req.abortSignal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          req.abortSignal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      },
    };

    const started = Date.now();
    const pending = runSubagent(runtime(llmClient, controller.signal), { task: "hang" });
    setTimeout(() => controller.abort(), 20);
    const res = await pending;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("status=aborted");
    expect(res.output).toContain("中止されました");
  });

  it("preserves usage from completed turns when the child loop throws mid-run", async () => {
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta) {
        onDelta("## ①結論・要約\nOK");
        return {
          text: "## ①結論・要約\nOK",
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
      },
    };
    // A logger that fails only on the terminal frame, after a turn has completed
    // and its usage has been accumulated into the child session.
    const throwingLogger: LogWriter = {
      async write(entry) {
        if (entry.type === "session_end") throw new Error("disk full");
      },
    };

    const res = await runSubagent(
      {
        rootDir: tmpDir,
        settings: { ...DEFAULT_SETTINGS },
        llmClient,
        logger: throwingLogger,
        abortSignal: new AbortController().signal,
      },
      { task: "throws on end" },
    );

    expect(res.ok).toBe(false);
    expect(res.output).toContain("status=error");
    // The completed turn count survives the late failure instead of resetting to 0.
    expect(res.output).toContain("turns=1");
    // The completed turn's tokens survive the late failure instead of being
    // dropped to zero.
    expect(res.usage.inputTokens).toBe(100);
    expect(res.usage.outputTokens).toBe(20);
    expect(res.usage.totalTokens).toBe(120);
  });

  it("tags subagent JSONL entries with subagentId and returns usage for parent rollup", async () => {
    const logger = new JsonlLogger(logsDir, "subagent-tagged");
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta) {
        onDelta("## ①結論・要約\nOK");
        return {
          text: "## ①結論・要約\nOK",
          toolCalls: [],
          usage: { inputTokens: 250, outputTokens: 50, totalTokens: 300, cachedInputTokens: 100 },
        };
      },
    };

    const res = await runSubagent(
      {
        rootDir: tmpDir,
        settings: { ...DEFAULT_SETTINGS },
        llmClient,
        logger,
        abortSignal: new AbortController().signal,
      },
      { task: "check logs" },
    );

    expect(res.usage).toEqual({
      inputTokens: 250,
      outputTokens: 50,
      totalTokens: 300,
      cachedInputTokens: 100,
    });

    const lines = fs
      .readFileSync(logger.filePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((entry) => typeof entry.subagentId === "string" && entry.subagentId.length > 0)).toBe(true);
  });

  it("caps subagent reasoning effort to the lowest supported level while preserving none", async () => {
    const { resolveSubagentEffort } = await import("../../src/core/subagent.js");
    // Command Code parent on high/max -> subagent capped to low.
    expect(
      resolveSubagentEffort({
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        reasoning_effort: "max",
        compat_provider: "openai-compatible",
      }),
    ).toBe("low");
    // Parent with none -> stays none.
    expect(
      resolveSubagentEffort({
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        reasoning_effort: "none",
        compat_provider: "openai-compatible",
      }),
    ).toBe("none");
    // DeepSeek direct (no effort support) -> none.
    expect(
      resolveSubagentEffort({
        provider: "deepseek",
        model: "deepseek-reasoner",
        reasoning_effort: "high",
        compat_provider: "openai-compatible",
      }),
    ).toBe("none");
  });
});
