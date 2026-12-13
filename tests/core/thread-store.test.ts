import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_THREAD_TITLE,
  ThreadStore,
  generateThreadTitle,
  sanitizeGeneratedTitle,
} from "../../src/core/thread-store.js";

describe("generateThreadTitle (zero-token rule-based)", () => {
  it("strips greetings, polite endings, and newlines", () => {
    expect(
      generateThreadTitle("こんにちは！\nTypeScript のエラーを修正してください。"),
    ).toBe("TypeScript のエラーを修正");
    expect(
      generateThreadTitle("こんにちは、作業ディレクトリの構成を教えてください。"),
    ).toBe("作業ディレクトリの構成");
  });

  it("truncates to <= 22 characters with ellipsis", () => {
    const long =
      "バックエンドのサーキットブレーカーとコンテキスト圧縮のテストを追加して動作確認する";
    const title = generateThreadTitle(long);
    expect(Array.from(title).length).toBeLessThanOrEqual(22);
    expect(title.endsWith("…")).toBe(true);
  });

  it("falls back to default title on blank input", () => {
    expect(generateThreadTitle("   \n  ")).toBe(DEFAULT_THREAD_TITLE);
  });

  it("strips markdown markers and sanitizes LLM-generated titles", () => {
    expect(generateThreadTitle("## `styles.css` の背景調整")).toBe(
      "styles.css の背景調整",
    );
    expect(sanitizeGeneratedTitle('タイトル: 「コードレビューの実施」。\n補足行')).toBe(
      "コードレビューの実施",
    );
  });

  it("titles the thread on the second message when the first was greeting-only", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-title-"));
    try {
      const store = new ThreadStore(path.join(tmp, "threads.json"));
      const first = store.recordUserMessage("こんにちは！");
      expect(first.title).toBe(DEFAULT_THREAD_TITLE);

      const second = store.recordUserMessage("スレッドタイトルのバグを修正してください");
      expect(second.title).toBe("スレッドタイトルのバグを修正");

      expect(store.renameThread(second.id, "タイトル要約修正")).toBe(true);
      expect(store.getThread(second.id)?.title).toBe("タイトル要約修正");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("ThreadStore persistence", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-threads-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists threads across reloads and auto-titles on first user message", () => {
    const storePath = path.join(tmpDir, "threads.json");
    const store1 = new ThreadStore(storePath);
    const first = store1.recordUserMessage("README.md を作成してください");
    expect(first.title).toBe("README.md を作成");

    const second = store1.createThread();
    expect(second.title).toBe(DEFAULT_THREAD_TITLE);

    const store2 = new ThreadStore(storePath);
    const summary = store2.listSummaries();
    expect(summary.threads).toHaveLength(2);
    expect(summary.activeThreadId).toBe(second.id);
    expect(summary.threads.some((t) => t.title === "README.md を作成")).toBe(
      true,
    );
  });

  it("persists /add-dir extra dirs and /skills applied skill across reloads", () => {
    const storePath = path.join(tmpDir, "threads.json");
    const store1 = new ThreadStore(storePath);
    const entry = store1.getActiveThread();
    entry.session.setExtraDirs(["C:\\ref\\docs", "D:\\specs"]);
    entry.session.setActiveSkill({ name: "demo-skill", content: "# Demo\n1. 手順" });
    entry.session.setGoalState({ goal: "ラウンドトリップ", status: "working" });
    store1.save();

    const store2 = new ThreadStore(storePath);
    const reloaded = store2.getThread(entry.id)!;
    expect(reloaded.session.extraDirs).toEqual([
      path.resolve("C:\\ref\\docs"),
      path.resolve("D:\\specs"),
    ]);
    expect(reloaded.session.activeSkill).toEqual({
      name: "demo-skill",
      content: "# Demo\n1. 手順",
    });
    expect(reloaded.session.goal.goal).toBe("ラウンドトリップ");
  });

  it("quarantines a corrupt store file instead of silently destroying it", () => {
    const storePath = path.join(tmpDir, "threads.json");
    const corrupt = "{ this is not valid json";
    fs.writeFileSync(storePath, corrupt, "utf8");

    const store = new ThreadStore(storePath);
    // A fresh thread is created and the live store is valid again.
    expect(store.listSummaries().threads).toHaveLength(1);

    const backups = fs
      .readdirSync(tmpDir)
      .filter((name) => name.includes(".corrupt."));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmpDir, backups[0]!), "utf8")).toBe(corrupt);

    const reloaded = new ThreadStore(storePath);
    expect(reloaded.listSummaries().threads).toHaveLength(1);
  });

  it("saves atomically without leaving temp files behind", () => {
    const storePath = path.join(tmpDir, "threads.json");
    const store = new ThreadStore(storePath);
    store.recordUserMessage("hello");
    const leftovers = fs
      .readdirSync(tmpDir)
      .filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
    expect(fs.existsSync(storePath)).toBe(true);
  });

  it("deleting the last thread creates a replacement with a single save", () => {
    const storePath = path.join(tmpDir, "threads.json");
    const store = new ThreadStore(storePath);
    const only = store.getActiveThread();
    const save = vi.spyOn(store, "save");

    expect(store.deleteThread(only.id)).toBe(true);
    // createThread() already persists; a trailing save() would be a duplicate write.
    expect(save).toHaveBeenCalledTimes(1);

    const remaining = store.listSummaries().threads;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).not.toBe(only.id);
    expect(store.getActiveThread().id).toBe(remaining[0]!.id);

    // The replacement is durable.
    expect(new ThreadStore(storePath).listSummaries().threads).toHaveLength(1);
  });

  it("restores sane defaults for malformed thread elements instead of crashing", () => {
    const storePath = path.join(tmpDir, "malformed.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        activeThreadId: "good",
        threads: [
          null,
          42,
          {
            id: "good",
            title: "",
            createdAt: 123,
            updatedAt: null,
            messages: [
              { role: "user", content: "ok" },
              { role: "assistant", content: "hi", calls: "not-an-array" },
              { role: "bogus", content: "drop me" },
              { role: "tool", name: "grep", output: "result" },
              { role: "user", content: 5 },
            ],
            scratchpad: 7,
            scratchpadUpdatedAt: 3,
            totalUsage: { inputTokens: "bad", outputTokens: 5 },
            lastTurn: -1,
            maxSteps: "many",
            circuitState: { state: "weird", count: -2, max: 0 },
            fileChanges: [
              { path: "a", action: "nope", timestamp: "t" },
              { path: "b", action: "edited", timestamp: "t" },
            ],
            extraDirs: ["a", 3, "b"],
            activeSkill: { name: 1, content: "x" },
          },
          { id: "good", messages: "nope" },
        ],
      }),
      "utf8",
    );

    const store = new ThreadStore(storePath);
    const summaries = store.listSummaries();
    expect(summaries.threads).toHaveLength(2);
    const ids = summaries.threads.map((t) => t.id);
    expect(ids).toContain("good");
    expect(new Set(ids).size).toBe(2);

    const good = store.getThread("good")!;
    expect(good.title).toBe(DEFAULT_THREAD_TITLE);
    expect(good.session.messages).toEqual([
      { role: "user", content: "ok" },
      { role: "assistant", content: "hi", calls: [] },
      { role: "tool", id: "", name: "grep", output: "result" },
    ]);
    expect(good.session.scratchpad).toBe("");
    expect(good.session.scratchpadUpdatedAt).toBeNull();
    expect(good.session.totalUsage).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      totalTokens: 5,
    });
    expect(good.session.lastTurn).toBe(0);
    expect(good.session.maxSteps).toBe(60);
    expect(good.session.circuitState).toEqual({ state: "ok", count: 0, max: 3 });
    expect(good.session.fileChanges).toHaveLength(1);
    expect(good.session.fileChanges[0]?.path).toBe("b");
    expect(good.session.extraDirs).toEqual(["a", "b"]);
    expect(good.session.activeSkill).toBeNull();
  });

  it("quarantines a structurally-unrecoverable store", () => {
    const storePath = path.join(tmpDir, "threads.json");
    fs.writeFileSync(storePath, JSON.stringify({ threads: [null, 42] }), "utf8");

    const store = new ThreadStore(storePath);
    expect(store.listSummaries().threads).toHaveLength(1);
    const backups = fs
      .readdirSync(tmpDir)
      .filter((name) => name.includes(".corrupt."));
    expect(backups).toHaveLength(1);
  });

  it("quarantines a valid-JSON store whose threads field is not an array", () => {
    const storePath = path.join(tmpDir, "wrong-shape.json");
    const original = JSON.stringify({ activeThreadId: "x", threads: "nope" });
    fs.writeFileSync(storePath, original, "utf8");

    // Must not silently overwrite the original bytes with a fresh store.
    const store = new ThreadStore(storePath);
    expect(store.listSummaries().threads).toHaveLength(1);

    const backups = fs
      .readdirSync(tmpDir)
      .filter((name) => name.includes(".corrupt."));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmpDir, backups[0]!), "utf8")).toBe(original);
  });

  it("forkThread clones history + state into a new active thread", () => {    const storePath = path.join(tmpDir, "threads.json");
    const store = new ThreadStore(storePath);
    const src = store.getActiveThread();
    src.session.push({ role: "user", content: "元の履歴" });
    src.session.setScratchpad("元メモ");
    src.session.setExtraDirs(["C:\\ref"]);

    const forked = store.forkThread(src.id)!;
    expect(forked.id).not.toBe(src.id);
    expect(store.getActiveThread().id).toBe(forked.id);
    expect(forked.session.messages).toEqual(src.session.messages);
    expect(forked.session.scratchpad).toBe("元メモ");
    expect(forked.session.extraDirs).toEqual(src.session.extraDirs);
    expect(forked.title.startsWith("Fork:")).toBe(true);

    // Independence: writes to the fork never reach the original.
    forked.session.push({ role: "user", content: "fork 追記" });
    expect(store.getThread(src.id)!.session.messages).toHaveLength(1);
    expect(store.getThread(src.id)!.session.messages[0]?.content).toBe("元の履歴");

    expect(store.forkThread("thr_missing")).toBeNull();
  });

  it("strips <think> blocks in sanitizeGeneratedTitle and increments resetEpoch on reset", async () => {
    const { sanitizeGeneratedTitle } = await import("../../src/core/thread-store.js");
    expect(
      sanitizeGeneratedTitle("<think>\n推論中...\n</think>\nバグ修正の調査"),
    ).toBe("バグ修正の調査");
    expect(sanitizeGeneratedTitle("<think>途切れた思考")).toBe("");

    const storePath = path.join(tmpDir, "threads-epoch.json");
    const store = new ThreadStore(storePath);
    const id = store.getActiveThread().id;
    expect(store.getResetEpoch(id)).toBe(0);
    store.resetThread(id);
    expect(store.getResetEpoch(id)).toBe(1);
  });
});
