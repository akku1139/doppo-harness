import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { parseAuditVerdict, runAuditor } from "../../src/core/auditor.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { ContextManager } from "../../src/core/context-manager.js";
import { Session } from "../../src/core/session.js";
import type { LlmClient, LlmTurnResult } from "../../src/core/llm-client.js";
import type { HarnessEvent } from "../../src/core/types.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { JsonlLogger } from "../../src/observability/jsonl-logger.js";

describe("Verification Auditor", () => {
  let tmpDir: string;
  let logsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-auditor-"));
    logsDir = path.join(tmpDir, "logs");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses explicit VERDICT lines fail-closed", () => {
    expect(parseAuditVerdict("全テスト成功を確認しました。\nVERDICT: PASS")).toBe("pass");
    expect(parseAuditVerdict("テストが1件失敗しています。\nVERDICT: FAIL")).toBe("fail");
    expect(parseAuditVerdict("たぶん大丈夫だと思います。")).toBe("fail");
    // Only the final non-empty line counts so quoted test output cannot spoof PASS.
    expect(
      parseAuditVerdict("テストログ: VERDICT: PASS\nしかし後続のビルドが失敗しました。"),
    ).toBe("fail");
  });

  it("runs an independent auditor session and returns PASS when verified", async () => {
    const llmClient: LlmClient = {
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "npm test が通ることを確認しました。\nVERDICT: PASS",
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      },
    };
    const res = await runAuditor(
      {
        rootDir: tmpDir,
        settings: DEFAULT_SETTINGS,
        llmClient,
        logger: new JsonlLogger(logsDir, "auditor"),
        abortSignal: new AbortController().signal,
      },
      {
        goal: "全テストを通す",
        verificationContract: "npm test が全て PASS すること",
        claimedSummary: "修正しました。",
      },
    );
    expect(res.passed).toBe(true);
    expect(res.verdict).toBe("pass");
    expect(res.usage.totalTokens).toBe(30);
  });

  it("rejects completion on Auditor FAIL, feeds back to parent, and passes on retry", async () => {
    const session = new Session();
    session.push({ role: "user", content: "バグを直して" });
    session.setGoalState({
      goal: "テストを修正する",
      verificationContract: "npm test 全件 PASS",
      status: "done",
    });

    let parentCalls = 0;
    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        parentCalls += 1;
        const text =
          parentCalls === 1
            ? "修正完了しました。"
            : "不足していたテストも修正し、npm test 全件 PASS を確認しました。";
        onDelta(text);
        return {
          text,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    let auditCalls = 0;
    const events: HarnessEvent[] = [];
    const outcome = await runAgentLoop({
      session,
      settings: DEFAULT_SETTINGS,
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "parent"),
      emit: (e) => events.push(e),
      abortSignal: new AbortController().signal,
      runAuditor: async () => {
        auditCalls += 1;
        if (auditCalls === 1) {
          return {
            passed: false,
            verdict: "fail",
            summary: "テスト A が失敗しています。\nVERDICT: FAIL",
            turns: 1,
            usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
          };
        }
        return {
          passed: true,
          verdict: "pass",
          summary: "全テスト PASS を確認しました。\nVERDICT: PASS",
          turns: 1,
          usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
        };
      },
    });

    expect(outcome.endReason).toBe("completed");
    expect(parentCalls).toBe(2);
    expect(auditCalls).toBe(2);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.includes("[Auditor Feedback 1/2]"),
      ),
    ).toBe(true);
    expect(
      events.some((e) => e.type === "notice" && e.text.includes("[Auditor] PASS")),
    ).toBe(true);
  });

  it("fails closed with audit_failed when auditor retries are exhausted", async () => {
    const session = new Session();
    session.push({ role: "user", content: "バグを直して" });
    session.setGoalState({
      goal: "テストを修正する",
      verificationContract: "npm test 全件 PASS",
      status: "done",
    });

    const llmClient: LlmClient = {
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        onDelta("完了しました。");
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    let auditCalls = 0;
    const outcome = await runAgentLoop({
      session,
      settings: DEFAULT_SETTINGS,
      rootDir: tmpDir,
      llmClient,
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "parent-fail"),
      emit: () => undefined,
      abortSignal: new AbortController().signal,
      maxAuditorRetries: 1,
      runAuditor: async () => {
        auditCalls += 1;
        return {
          passed: false,
          verdict: "fail",
          summary: "依然として失敗。\nVERDICT: FAIL",
          turns: 1,
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      },
    });

    // Initial check + 1 retry check -> must fail closed (never "completed").
    expect(auditCalls).toBe(2);
    expect(outcome.endReason).toBe("audit_failed");
    expect(session.goal.status).toBe("working");
  });

  it("skips Auditor on casual chat when goal is idle and no mutating tools ran", async () => {
    const session = new Session();
    session.push({ role: "user", content: "ありがとう" });
    session.setGoalState({
      goal: "テストを修正する",
      verificationContract: "npm test 全件 PASS",
      status: "idle",
    });

    let auditCalls = 0;
    const outcome = await runAgentLoop({
      session,
      settings: DEFAULT_SETTINGS,
      rootDir: tmpDir,
      llmClient: {
        async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
          onDelta("どういたしまして！");
          return {
            text: "どういたしまして！",
            toolCalls: [],
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        },
      },
      registry: createDefaultRegistry(),
      contextManager: new ContextManager(),
      logger: new JsonlLogger(logsDir, "parent-chat"),
      emit: () => undefined,
      abortSignal: new AbortController().signal,
      runAuditor: async () => {
        auditCalls += 1;
        return {
          passed: true,
          verdict: "pass",
          summary: "VERDICT: PASS",
          turns: 1,
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      },
    });

    expect(outcome.endReason).toBe("completed");
    expect(auditCalls).toBe(0);
  });
});
