import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHarnessApp } from "../../src/server/app.js";
import type { LlmClient, LlmTurnResult } from "../../src/core/llm-client.js";

describe("slash-command APIs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-cmd-"));
    const uiDir = path.join(tmpDir, "ui");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, "index.html"), "<h1>ok</h1>", "utf8");
    // a skill fixture so /api/skills has something to discover
    const skillDir = path.join(tmpDir, "skills", "demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Use when you need a demo.\n---\n\n# Demo Skill\n\n1. Do the demo thing.\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeApp(llm?: LlmClient) {
    return createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      createLlmClient: () =>
        llm ?? {
          async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
            onDelta("hello");
            return {
              text: "hello",
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          },
        },
    });
  }

  function json(): Record<string, string> {
    return { "Content-Type": "application/json" };
  }

  it("POST /api/btw answers without touching the main history", async () => {
    const { app, state } = makeApp();
    const session = state.session;
    session.push({ role: "user", content: "メイン作業" });
    const before = JSON.stringify(session.messages);
    const beforeLen = session.messages.length;

    const res = await app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ question: "この設計で問題ありませんか？" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: string };
    expect(body.answer).toContain("hello");

    // The side Q&A never lands in the main conversation history.
    expect(JSON.stringify(session.messages)).toBe(before);
    expect(session.messages.length).toBe(beforeLen);
  });

  it("POST /api/btw can read workspace files via the read-only tool loop", async () => {
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), "合言葉は ringo です", "utf8");
    let step = 0;
    const { app, state } = makeApp({
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ id: "b1", name: "read_file", arguments: '{"path":"notes.txt"}' }],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        onDelta("合言葉は ringo です");
        return {
          text: "合言葉は ringo です",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    });
    const session = state.session;
    session.push({ role: "user", content: "メイン作業" });
    const before = JSON.stringify(session.messages);

    const res = await app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ question: "notes.txt に合言葉が書いてある？" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: string };
    expect(body.answer).toContain("ringo");

    // Tool round-trips happened in the ephemeral context only.
    expect(JSON.stringify(session.messages)).toBe(before);
  });

  it("POST /api/btw cannot invoke mutating tools", async () => {
    let step = 0;
    const { app, state } = makeApp({
      async streamTurn(): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "b2",
                name: "write_file",
                arguments: JSON.stringify({ path: "hacked.txt", content: "boom" }),
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "書き込みツールは使えませんでした。",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    });
    const res = await app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ question: "hacked.txt を作って" }),
    });
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(tmpDir, "hacked.txt"))).toBe(false);
  });

  it("POST /api/btw validates the question", async () => {
    const { app } = makeApp();
    const missing = await app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);
    const empty = await app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ question: "   " }),
    });
    expect(empty.status).toBe(400);
  });

  it("POST /api/threads/:id/fork clones state and keeps the original intact", async () => {
    const { app, state } = makeApp();
    const original = state.threads.getActiveThread();
    original.session.push({ role: "user", content: "元スレッドの履歴" });
    original.session.setScratchpad("元スクラッチパッド");
    original.session.setGoalState({ goal: "元ゴール", status: "working" });
    original.session.setExtraDirs([path.join(tmpDir, "ref")]);
    const originalBefore = JSON.stringify(original.session.messages);

    const res = await app.request(`/api/threads/${original.id}/fork`, {
      method: "POST",
      headers: json(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { threadId: string; activeThreadId: string };
    expect(body.threadId).toBe(body.activeThreadId);

    // The original is byte-identical and still exists.
    const originalAfter = state.threads.getThread(original.id)!;
    expect(JSON.stringify(originalAfter.session.messages)).toBe(originalBefore);
    expect(originalAfter.session.scratchpad).toBe("元スクラッチパッド");

    // The fork holds a full independent copy.
    const forked = state.threads.getThread(body.threadId)!;
    expect(forked.session.messages).toEqual(original.session.messages);
    expect(forked.session.scratchpad).toBe("元スクラッチパッド");
    expect(forked.session.goal.goal).toBe("元ゴール");
    expect(forked.session.extraDirs).toEqual(original.session.extraDirs);
    expect(forked.id).not.toBe(original.id);

    // Mutating the fork cannot bleed into the original.
    forked.session.push({ role: "user", content: "fork 側の追記" });
    const originalNow = state.threads.getThread(original.id)!;
    expect(
      originalNow.session.messages.some(
        (m) => m.role === "user" && m.content === "fork 側の追記",
      ),
    ).toBe(false);
    expect(originalNow.session.messages).toHaveLength(1);

    // Unknown thread → 404.
    const unknown = await app.request("/api/threads/thr_nope/fork", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({}),
    });
    expect(unknown.status).toBe(404);
  });

  it("extra read-only dirs: add / list / remove with validation", async () => {
    const { app, state } = makeApp();
    const refDir = path.join(tmpDir, "ref-dir");
    fs.mkdirSync(refDir, { recursive: true });

    const bad = await app.request("/api/workspace/extra-dirs", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ path: path.join(tmpDir, "does-not-exist") }),
    });
    expect(bad.status).toBe(400);

    const fileAsDir = await app.request("/api/workspace/extra-dirs", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ path: path.join(tmpDir, "ui") === "" ? "" : path.join(tmpDir, "skills", "demo-skill", "SKILL.md") }),
    });
    expect(fileAsDir.status).toBe(400);

    const add = await app.request("/api/workspace/extra-dirs", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ path: refDir }),
    });
    expect(add.status).toBe(200);
    expect(((await add.json()) as { extraDirs: string[] }).extraDirs).toHaveLength(1);

    // idempotent re-add
    const reAdd = await app.request("/api/workspace/extra-dirs", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ path: refDir }),
    });
    expect(((await reAdd.json()) as { added: boolean }).added).toBe(false);

    const list = await app.request("/api/workspace/extra-dirs");
    expect(((await list.json()) as { extraDirs: string[] }).extraDirs[0]).toContain("ref-dir");

    const remove = await app.request("/api/workspace/extra-dirs/remove", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ path: refDir }),
    });
    expect(remove.status).toBe(200);
    const afterRemove = ((await (
      await app.request("/api/workspace/extra-dirs")
    ).json()) as { extraDirs: string[] }).extraDirs;
    expect(afterRemove).toHaveLength(0);
    expect(state.session.extraDirs).toHaveLength(0);
  });

  it("POST /api/clear wipes history + usage but keeps scratchpad/goal", async () => {
    const { app, state } = makeApp();
    const session = state.session;
    session.push({ role: "user", content: "履歴A" });
    session.push({ role: "assistant", content: null, calls: [] });
    session.addUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    session.setScratchpad("残すスクラッチ");
    session.setGoalState({ goal: "残すゴール", status: "working" });

    const res = await app.request("/api/clear", { method: "POST", headers: json(), body: "{}" });
    expect(res.status).toBe(200);

    expect(session.messages).toHaveLength(0);
    expect(session.totalUsage.totalTokens).toBe(0);
    expect(session.lastTurn).toBe(0);
    expect(session.scratchpad).toBe("残すスクラッチ");
    expect(session.goal.goal).toBe("残すゴール");
    // settings and workspace are separate state — untouched by construction
    expect(state.configPath).toContain("harness-config.json");
  });

  it("GET /api/skills lists discovered skills; apply / unknown skill handled", async () => {
    const { app, state } = makeApp();
    const list = await app.request("/api/skills");
    expect(list.status).toBe(200);
    const { skills } = (await list.json()) as { skills: Array<{ name: string }> };
    expect(skills.map((s) => s.name)).toContain("demo-skill");

    const apply = await app.request(`/api/threads/${state.threads.getActiveThread().id}/skill`, {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ name: "demo-skill" }),
    });
    expect(apply.status).toBe(200);
    expect(state.session.activeSkill?.name).toBe("demo-skill");
    expect(state.session.activeSkill?.content).toContain("Do the demo thing");

    const inspector = await app.request("/api/inspector");
    expect(((await inspector.json()) as { activeSkillName: string | null }).activeSkillName).toBe("demo-skill");

    const unknown = await app.request(`/api/threads/${state.threads.getActiveThread().id}/skill`, {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ name: "no-such-skill" }),
    });
    expect(unknown.status).toBe(404);
  });

  it("POST /api/btw parses and executes text-protocol tool calls", async () => {
    fs.writeFileSync(path.join(tmpDir, "secret.txt"), "合言葉は banana", "utf8");
    let step = 0;
    const { app, state } = makeApp({
      async streamTurn(req): Promise<LlmTurnResult> {
        step += 1;
        if (step === 1) {
          // Text mode sends no native tools; the call is embedded in the body.
          expect(Object.keys(req.tools)).toHaveLength(0);
          return {
            text: '<tool_use>{"name":"read_file","arguments":{"path":"secret.txt"}}</tool_use>',
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          text: "合言葉は banana",
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    });
    state.settings.tool_protocol = "text";

    const res = await app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ question: "secret.txt の合言葉は？" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: string };
    expect(body.answer).toContain("banana");
    expect(step).toBe(2);
  });

  it("POST /api/btw aborts the in-flight LLM call when the client disconnects", async () => {
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });
    let sawAbort = false;
    const { app } = makeApp({
      async streamTurn(req): Promise<LlmTurnResult> {
        startedResolve();
        await new Promise<void>((resolve) => {
          if (req.abortSignal.aborted) {
            sawAbort = true;
            resolve();
            return;
          }
          req.abortSignal.addEventListener(
            "abort",
            () => {
              sawAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        throw new Error("client aborted");
      },
    });

    const ac = new AbortController();
    const pending = app.request("/api/btw", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ question: "..." }),
      signal: ac.signal,
    });
    await started;
    ac.abort();
    const res = await pending;

    expect(sawAbort).toBe(true);
    expect(res.status).toBe(500);
  });

  it("POST /api/threads/:id/fork awaits the active run before copying state", async () => {
    const { ToolRegistry } = await import("../../src/tools/index.js");
    const { z } = await import("zod");
    let toolStarted!: () => void;
    const toolStartedPromise = new Promise<void>((r) => {
      toolStarted = r;
    });
    let toolSettled = false;

    const registry = new ToolRegistry();
    registry.register({
      name: "hang_until_abort",
      description: "waits for abort then settles asynchronously",
      inputSchema: z.object({}),
      execute(_args, ctx) {
        toolStarted();
        return new Promise((resolve) => {
          ctx.abortSignal.addEventListener(
            "abort",
            () => {
              // Delay the settlement so a fork that only aborts (without
              // awaiting the run) would copy state before this runs.
              setTimeout(() => {
                toolSettled = true;
                resolve({ ok: false, output: "aborted" });
              }, 25);
            },
            { once: true },
          );
        });
      },
    });

    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      registry,
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "",
            toolCalls: [{ id: "c1", name: "hang_until_abort", arguments: "{}" }],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    const threadId = state.threads.getActiveThread().id;
    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({ text: "start" }),
    });
    expect(runRes.status).toBe(200);
    await toolStartedPromise;

    const forkRes = await app.request(`/api/threads/${threadId}/fork`, {
      method: "POST",
      headers: json(),
      body: JSON.stringify({}),
    });
    expect(forkRes.status).toBe(200);
    // The fork must wait until the aborted run's finally has executed.
    expect(toolSettled).toBe(true);
    expect(state.activeRuns.has(threadId)).toBe(false);

    await runRes.text();
  }, 20_000);
});
