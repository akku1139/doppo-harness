import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  JsonlLogger,
  sanitizeEndpointUrl,
} from "../../src/observability/jsonl-logger.js";

describe("JsonlLogger", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-logs-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates logs directory and writes valid JSONL lines for turns, tools, and session end", async () => {
    const logsDir = path.join(tmpDir, "nested-logs");
    const logger = new JsonlLogger(logsDir, "test123");

    await logger.write({
      type: "session_start",
      timestamp: "2026-12-06T00:00:00.000Z",
      model: "gpt-4.1-mini",
      endpointUrl: "https://api.openai.com/v1",
      toolProtocol: "openai",
      maxSteps: 15,
    });

    await logger.write({
      type: "turn",
      timestamp: "2026-12-06T00:00:01.000Z",
      turn: 1,
      assistantText: "checking...",
      toolCalls: [{ id: "c1", name: "list_dir", arguments: '{"path":"."}' }],
      usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155 },
      durationMs: 420,
    });

    await logger.write({
      type: "session_end",
      timestamp: "2026-12-06T00:00:02.000Z",
      reason: "completed",
      totalTurns: 1,
      totalUsage: { inputTokens: 120, outputTokens: 35, totalTokens: 155 },
    });

    expect(fs.existsSync(logger.filePath)).toBe(true);
    const lines = fs
      .readFileSync(logger.filePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(lines).toHaveLength(3);
    expect(lines[0]?.type).toBe("session_start");
    expect(lines[1]?.type).toBe("turn");
    expect((lines[1]?.usage as Record<string, unknown>)?.totalTokens).toBe(155);
    expect(lines[2]?.reason).toBe("completed");
  });

  it("keeps a caller-supplied session id inside the logs directory", () => {
    const logsDir = path.join(tmpDir, "logs");
    const logger = new JsonlLogger(logsDir, "../../escape");
    expect(path.dirname(logger.filePath)).toBe(logsDir);
    expect(path.basename(logger.filePath)).not.toContain("..");
    expect(path.basename(logger.filePath)).toContain("escape");
  });

  it("keeps the write chain usable after a failed write", async () => {
    const logsDir = path.join(tmpDir, "logs");
    // A regular file where the directory should be makes mkdir/append fail.
    fs.writeFileSync(logsDir, "blocker", "utf8");
    const logger = new JsonlLogger(logsDir, "recover");

    await expect(
      logger.write({
        type: "session_start",
        timestamp: "2026-12-06T00:00:00.000Z",
        model: "gpt-4.1-mini",
        endpointUrl: "https://api.openai.com/v1",
        toolProtocol: "openai",
        maxSteps: 15,
      }),
    ).rejects.toBeTruthy();

    // Remove the blocker: the next write must succeed instead of inheriting
    // the permanently-rejected chain from the failed attempt.
    fs.rmSync(logsDir, { force: true });
    await logger.write({
      type: "session_end",
      timestamp: "2026-12-06T00:00:02.000Z",
      reason: "completed",
      totalTurns: 0,
      totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });

    const lines = fs
      .readFileSync(logger.filePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe("session_end");
  });
});

describe("endpoint URL sanitization", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-logs-url-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("strips credentials, query string, and fragment", () => {
    expect(
      sanitizeEndpointUrl("https://user:secret@api.example.com/v1?api_key=topsecret&x=1#frag"),
    ).toBe("https://api.example.com/v1");
    expect(sanitizeEndpointUrl("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1",
    );
    expect(sanitizeEndpointUrl("")).toBe("");
  });

  it("conservatively strips secrets from non-URL input", () => {
    expect(sanitizeEndpointUrl("not a url?token=secret")).toBe("not a url");
    expect(sanitizeEndpointUrl("//user:pass@host/path?key=x")).toBe("//host/path");
  });

  it("never persists endpoint secrets in session_start log lines", async () => {
    const logsDir = path.join(tmpDir, "logs");
    const logger = new JsonlLogger(logsDir, "sanitize");
    await logger.write({
      type: "session_start",
      timestamp: "2026-12-06T00:00:00.000Z",
      model: "gpt-4.1-mini",
      endpointUrl: "https://user:secret@api.example.com/v1?api_key=topsecret#frag",
      toolProtocol: "openai",
      maxSteps: 15,
    });

    const raw = fs.readFileSync(logger.filePath, "utf8");
    expect(raw).not.toContain("topsecret");
    expect(raw).not.toContain("secret@");
    const entry = JSON.parse(raw.trim()) as { endpointUrl: string };
    expect(entry.endpointUrl).toBe("https://api.example.com/v1");
  });
});
