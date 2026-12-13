import { describe, it, expect } from "vitest";
import {
  buildResumeHandoff,
  ensureResumeHandoff,
  isEmptyTurn,
  isConclusiveAnswer,
  hasPriorToolWork,
  COMPACTION_RESUME_HEADING,
} from "../../src/core/turn-recovery.js";

describe("isConclusiveAnswer", () => {
  it("accepts report-style and past-tense answers", () => {
    expect(isConclusiveAnswer("## コードレビュー結果\n問題ありません。")).toBe(true);
    expect(isConclusiveAnswer("修正しました。")).toBe(true);
    expect(isConclusiveAnswer("変更点は以下のとおりです")).toBe(true);
    expect(isConclusiveAnswer("done")).toBe(true);
    expect(isConclusiveAnswer("x".repeat(130))).toBe(true);
  });

  it("rejects short intent fragments with no conclusion", () => {
    expect(isConclusiveAnswer("")).toBe(false);
    expect(isConclusiveAnswer("確認します")).toBe(false);
    expect(isConclusiveAnswer("次に読む")).toBe(false);
    expect(isConclusiveAnswer("うーん")).toBe(false);
  });
});

describe("isEmptyTurn", () => {
  it("is never empty when a tool was called", () => {
    expect(isEmptyTurn("確認します", 1)).toBe(false);
  });

  it("flags an empty reply and an intent-to-act fragment", () => {
    expect(isEmptyTurn("", 0)).toBe(true);
    expect(isEmptyTurn("次に読む", 0)).toBe(true);
    expect(isEmptyTurn("これから確認します", 0)).toBe(true);
  });

  it("does not nudge plain short chat before any tool work", () => {
    expect(isEmptyTurn("こんにちは", 0, false)).toBe(false);
  });

  it("flags any inconclusive reply once tool work has begun", () => {
    expect(isEmptyTurn("うーん", 0, true)).toBe(true);
  });

  it("does not flag a conclusive final answer", () => {
    expect(isEmptyTurn("すべて完了しました。", 0)).toBe(false);
  });
});

describe("hasPriorToolWork", () => {
  it("detects tool results and text-protocol results", () => {
    expect(
      hasPriorToolWork([
        { role: "user", content: "go" },
        { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
        { role: "tool", id: "c1", name: "read_file", output: "x" },
      ]),
    ).toBe(true);
    expect(
      hasPriorToolWork([
        { role: "user", content: "TOOL RESULT (read_file)\n1 | x" },
      ]),
    ).toBe(true);
    expect(hasPriorToolWork([{ role: "user", content: "hi" }])).toBe(false);
  });
});

describe("buildResumeHandoff / ensureResumeHandoff", () => {
  it("summarizes completed files and next actions", () => {
    const handoff = buildResumeHandoff({
      scratchpad: "src/app.ts を修正中",
      fileChanges: [
        {
          path: "src/app.ts",
          action: "edited",
          timestamp: "2026-12-07T00:00:00.000Z",
        },
        {
          path: "src/new.ts",
          action: "written",
          timestamp: "2026-12-07T00:00:00.000Z",
        },
      ],
      recentAssistantText: "テストを実行する",
    });
    expect(handoff).toContain(COMPACTION_RESUME_HEADING);
    expect(handoff).toContain("src/app.ts");
    expect(handoff).toContain("Scratchpad");
    expect(handoff).toContain("テストを実行する");
  });

  it("appends the handoff only when the summary is missing it", () => {
    const handoff = `${COMPACTION_RESUME_HEADING}\n- next`;
    const without = ensureResumeHandoff("## 1. 目的\nfoo", handoff);
    expect(without).toContain(COMPACTION_RESUME_HEADING);

    const withHeading = `## 1. 目的\nfoo\n${COMPACTION_RESUME_HEADING}\n- keep`;
    expect(ensureResumeHandoff(withHeading, handoff)).toBe(withHeading);
  });
});
