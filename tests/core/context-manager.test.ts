import { describe, it, expect } from "vitest";
import { Session } from "../../src/core/session.js";
import {
  COMPACTION_SYSTEM_PROMPT,
  ContextManager,
  buildCompactionUserPrompt,
  estimateTokens,
  splitMessagesForCompaction,
  truncateHeadTail,
} from "../../src/core/context-manager.js";

describe("truncateHeadTail", () => {
  it("returns short text unchanged", () => {
    const res = truncateHeadTail("hello", 100);
    expect(res).toEqual({ text: "hello", truncated: false });
  });

  it("keeps head (60%) and tail (40%) with Japanese characters", () => {
    const head = "あ".repeat(100);
    const middle = "い".repeat(100);
    const tail = "う".repeat(100);
    const res = truncateHeadTail(head + middle + tail, 100);
    expect(res.truncated).toBe(true);
    expect(res.text.startsWith("あ".repeat(60))).toBe(true);
    expect(res.text.endsWith("う".repeat(40))).toBe(true);
    expect(res.text).toContain("200 文字省略");
  });

  it("never grows the text or reports a negative omission for a zero/negative limit", () => {
    expect(truncateHeadTail("abcdef", 0)).toEqual({ text: "", truncated: true });
    expect(truncateHeadTail("abcdef", -5)).toEqual({ text: "", truncated: true });
    expect(truncateHeadTail("", 0)).toEqual({ text: "", truncated: false });
  });
});

describe("buildCompactionUserPrompt", () => {
  it("asks for the same five headings the compaction system prompt defines", () => {
    const prompt = buildCompactionUserPrompt(
      [{ role: "user", content: "do the thing" }],
      "",
    );
    expect(prompt).toContain("## 1〜5");
    expect(prompt).not.toContain("## 1〜4");
    for (const heading of ["## 1.", "## 2.", "## 3.", "## 4.", "## 5."]) {
      expect(COMPACTION_SYSTEM_PROMPT).toContain(heading);
    }
  });
});

describe("ContextManager", () => {
  it("injects runtime state at the message tail only, leaving the system prefix intact", () => {
    const session = new Session();
    session.push({ role: "user", content: "最初の質問" });
    session.push({ role: "assistant", content: "確認します", calls: [] });
    session.push({ role: "user", content: "最新の指示" });
    session.setRuntime({
      workspaceMode: "default-workspace",
      workspaceName: "doppo-workspace",
      workspacePath: "/tmp/doppo-workspace",
      task: "src/core を読む",
    });

    const cm = new ContextManager();
    const built = cm.buildPrompt("FIXED_SYSTEM", session);

    // Static prefix is byte-for-byte unchanged.
    expect(built.system).toBe("FIXED_SYSTEM");
    // Runtime state is ephemeral: it is appended as the last user message.
    const last = built.messages[built.messages.length - 1];
    expect(last?.role).toBe("user");
    expect(last?.role === "user" && last.content).toContain("<runtime>");
    expect(last?.role === "user" && last.content).toContain("default-workspace");
    expect(last?.role === "user" && last.content).toContain("/tmp/doppo-workspace");
    expect(last?.role === "user" && last.content).toContain("src/core を読む");
    // ...and it is never written into the persisted history.
    expect(session.messages).toHaveLength(3);
    expect(
      session.messages.some(
        (m) => m.role === "user" && m.content.includes("<runtime>"),
      ),
    ).toBe(false);
  });

  it("combines scratchpad and runtime state into one tail block", () => {
    const session = new Session();
    session.push({ role: "user", content: "go" });
    session.setScratchpad("進捗メモ");
    session.setRuntime({ workspacePath: "/work/app" });

    const built = new ContextManager().buildPrompt("SYS", session);
    const last = built.messages[built.messages.length - 1];
    expect(last?.role === "user" && last.content).toContain("<scratchpad>");
    expect(last?.role === "user" && last.content).toContain("<runtime>");
  });

  it("appends the scratchpad as the absolute tail without touching the prefix", () => {
    const session = new Session();
    session.push({ role: "user", content: "最初の質問" });
    session.push({ role: "assistant", content: "確認します", calls: [] });
    session.push({ role: "user", content: "最新の指示" });

    const cm = new ContextManager();
    const before = cm.buildPrompt("FIXED_SYSTEM", session);
    expect(before.system).toBe("FIXED_SYSTEM");
    expect(before.messages).toHaveLength(3);

    session.setScratchpad("重要メモ: foo.ts を修正中");
    const after = cm.buildPrompt("FIXED_SYSTEM", session);

    // System prompt must remain byte-for-byte identical for prompt caching
    expect(after.system).toBe("FIXED_SYSTEM");
    expect(after.messages).toHaveLength(4);
    // The cached prefix is unchanged; the dynamic block is appended last.
    expect(after.messages.slice(0, 3)).toEqual(before.messages);
    expect(after.messages[3]).toEqual({
      role: "user",
      content: "<scratchpad>\n重要メモ: foo.ts を修正中\n</scratchpad>",
    });
  });

  it("never places the scratchpad between an assistant tool-call and its tool results", () => {
    const session = new Session();
    session.push({ role: "user", content: "read it" });
    session.push({
      role: "assistant",
      content: null,
      calls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.push({ role: "tool", id: "c1", name: "read_file", output: "FULL" });
    session.setScratchpad("メモ");

    const built = new ContextManager().buildPrompt("SYS", session);
    const msgs = built.messages;

    const assistantIdx = msgs.findIndex(
      (m) => m.role === "assistant" && m.calls.length > 0,
    );
    expect(assistantIdx).toBeGreaterThan(-1);

    // The assistant tool-call block and its tool result must stay adjacent.
    const next = msgs[assistantIdx + 1];
    expect(next?.role).toBe("tool");
    expect(next?.role === "tool" && next.id).toBe("c1");

    // And the scratchpad sits at the absolute tail, never inside the block.
    const last = msgs[msgs.length - 1];
    expect(last?.role === "user" && last.content.includes("<scratchpad>")).toBe(true);
  });

  it("repairs an externally-corrupted [assistant, user, tool] order before sending", () => {
    const session = new Session();
    session.push({ role: "user", content: "go" });
    session.push({
      role: "assistant",
      content: null,
      calls: [{ id: "c1", name: "read_file", arguments: "{}" }],
    });
    // Corrupted history: a user message wedged between the call and its result.
    session.push({ role: "user", content: "<scratchpad>stale</scratchpad>" });
    session.push({ role: "tool", id: "c1", name: "read_file", output: "data" });

    const { messages } = new ContextManager().buildPrompt("SYS", session);
    const ai = messages.findIndex((m) => m.role === "assistant" && m.calls.length > 0);
    expect(messages[ai + 1]?.role).toBe("tool");
    expect(messages[ai + 1]?.role === "tool" && messages[ai + 1].id).toBe("c1");
  });

  it("synthesizes a tool result for a dangling assistant call before appending context", () => {
    const session = new Session();
    session.push({ role: "user", content: "go" });
    session.push({
      role: "assistant",
      content: null,
      calls: [{ id: "c9", name: "bash", arguments: "{}" }],
    });
    session.setScratchpad("memo");

    const { messages } = new ContextManager().buildPrompt("SYS", session);

    const toolMsg = messages.find((m) => m.role === "tool" && m.id === "c9");
    expect(toolMsg).toBeDefined();
    const last = messages[messages.length - 1];
    expect(last?.role === "user" && last.content.includes("<scratchpad>")).toBe(true);
  });

  it("keeps earlier history byte-identical as new turns append (prefix-cache safe)", () => {
    const session = new Session();
    session.push({ role: "user", content: "start" });
    for (let i = 1; i <= 6; i++) {
      session.push({
        role: "assistant",
        content: `t${i}`,
        calls: [
          { id: `c${i}`, name: "read_file", arguments: '{"path":"a.ts"}' },
        ],
      });
      session.push({
        role: "tool",
        id: `c${i}`,
        name: "read_file",
        output: "X".repeat(500),
      });
    }

    const cm = new ContextManager();
    const first = cm.buildPrompt("SYS", session).messages;

    // Historical tool outputs must not be rewritten to "omitted" placeholders.
    expect(
      first.every((m) => m.role !== "tool" || m.output === "X".repeat(500)),
    ).toBe(true);

    session.push({
      role: "assistant",
      content: "t7",
      calls: [{ id: "c7", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.push({
      role: "tool",
      id: "c7",
      name: "read_file",
      output: "Y".repeat(10),
    });
    const second = cm.buildPrompt("SYS", session).messages;

    // Appending later turns must not perturb the cached prefix.
    expect(second.slice(0, first.length)).toEqual(first);
  });

  it("does not mutate the session messages it renders", () => {
    const session = new Session();
    session.push({ role: "user", content: "go" });
    session.push({
      role: "assistant",
      content: null,
      calls: [{ id: "c1", name: "read_file", arguments: "{}" }],
    });
    session.push({ role: "tool", id: "c1", name: "read_file", output: "data" });
    const snapshot = JSON.stringify(session.messages);

    new ContextManager().buildPrompt("SYS", session);

    expect(JSON.stringify(session.messages)).toBe(snapshot);
  });

  it("estimates tokens, splits on turn boundaries, and compacts session while preserving scratchpad and fileChanges", () => {
    const session = new Session();
    session.setScratchpad("重要メモ: テスト実行中");
    session.recordFileChange({
      path: "src/app.ts",
      action: "edited",
      timestamp: "2026-12-06T00:00:00.000Z",
    });

    session.push({ role: "user", content: "初期ゴール" });
    for (let i = 1; i <= 4; i++) {
      session.push({
        role: "assistant",
        content: `step ${i}`,
        calls: [{ id: `c${i}`, name: "read_file", arguments: '{"path":"a.ts"}' }],
      });
      session.push({
        role: "tool",
        id: `c${i}`,
        name: "read_file",
        output: "x".repeat(500),
      });
    }

    const beforeTokens = estimateTokens(session.messages, "FIXED_SYS");
    const { older, recent } = splitMessagesForCompaction(session.messages, 2);
    expect(older).toHaveLength(5); // user + turns 1..2
    expect(recent).toHaveLength(4); // turns 3..4 (assistant+tool pairs intact)
    expect(recent[0]?.role).toBe("assistant");

    const prompt = buildCompactionUserPrompt(older, session.scratchpad);
    expect(prompt).toContain("重要メモ: テスト実行中");
    expect(prompt).toContain("初期ゴール");

    session.compact("## 1. ユーザーの目的・ゴール\n初期ゴール完了", 2);

    const afterTokens = estimateTokens(session.messages, "FIXED_SYS");
    expect(afterTokens).toBeLessThan(beforeTokens);
    expect(session.messages).toHaveLength(5); // 1 summary + 4 recent
    expect(session.messages[0]?.role).toBe("user");
    expect(
      session.messages[0]?.role === "user" &&
        session.messages[0].content.includes("[COMPACTED CONVERSATION SUMMARY]"),
    ).toBe(true);
    // Scratchpad & fileChanges must remain intact
    expect(session.scratchpad).toBe("重要メモ: テスト実行中");
    expect(session.fileChanges).toHaveLength(1);
  });
});
