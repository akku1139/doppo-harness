import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHarnessApp } from "../../src/server/app.js";
import { DEFAULT_THREAD_TITLE } from "../../src/core/thread-store.js";
import type { LlmClient, LlmTurnResult } from "../../src/core/llm-client.js";

interface ProviderFetchCall {
  url: string;
  init?: RequestInit;
}

/** Injects a deterministic OpenAI-compatible `/models` response. */
function makeProviderFetch(modelIds: string[]): {
  fetchImpl: typeof fetch;
  calls: ProviderFetchCall[];
} {
  const calls: ProviderFetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push({ url, init });
    return new Response(
      JSON.stringify({ data: modelIds.map((id) => ({ id })) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("Hono Harness Server", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-server-"));
    const uiDir = path.join(tmpDir, "ui");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, "index.html"), "<h1>AI Harness</h1>", "utf8");
    fs.writeFileSync(path.join(uiDir, "app.js"), "console.log('ok');", "utf8");
    fs.writeFileSync(
      path.join(uiDir, "sanitize.js"),
      "export function renderMarkdownSafely() {}",
      "utf8",
    );
    fs.writeFileSync(
      path.join(uiDir, "styles.css"),
      ":root { --canvas: #0c0e12; }",
      "utf8",
    );
    fs.writeFileSync(
      path.join(uiDir, "format.js"),
      "export function formatTokenBadge() {}\nwindow.HarnessFormat = {};\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeApp(mockClient?: LlmClient, fetchProviderModelsImpl?: typeof fetch) {
    return createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      createLlmClient: () =>
        mockClient ?? {
          async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
            onDelta("こんにちは");
            return {
              text: "こんにちは",
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          },
        },
      ...(fetchProviderModelsImpl ? { fetchProviderModelsImpl } : {}),
    });
  }

  it("serves index.html and app.js", async () => {
    const { app } = makeApp();
    const htmlRes = await app.request("/");
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("AI Harness");

    const jsRes = await app.request("/app.js");
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("application/javascript");
  });

  it("returns 404 when the UI entry files are missing", async () => {
    const { app } = makeApp();
    fs.rmSync(path.join(tmpDir, "ui", "index.html"));
    fs.rmSync(path.join(tmpDir, "ui", "app.js"));

    expect((await app.request("/")).status).toBe(404);
    expect((await app.request("/app.js")).status).toBe(404);
  });

  it("manages settings without exposing plaintext api_key", async () => {
    const { app } = makeApp();

    const saveRes = await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint_url: "http://127.0.0.1:8083/v1",
        model: "test-model",
        api_key: "super-secret",
      }),
    });
    expect(saveRes.status).toBe(200);

    // Empty api_key preserves existing key
    const updateRes = await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint_url: "http://127.0.0.1:8083/v1",
        model: "test-model-2",
        api_key: "",
      }),
    });
    expect(updateRes.status).toBe(200);

    const getRes = await app.request("/api/settings");
    const json = (await getRes.json()) as Record<string, unknown>;
    expect(json.has_key).toBe(true);
    expect(json.api_key).toBeUndefined();
    expect(json.model).toBe("test-model-2");

    const badRes = await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint_url: "invalid", model: "x" }),
    });
    expect(badRes.status).toBe(400);
  });

  it("keeps in-memory settings unchanged when persisting them fails", async () => {
    // A directory at the config path makes the atomic rename fail, so every
    // settings-writing route must 500 without mutating live state.
    const configPath = path.join(tmpDir, "blocked-config.json");
    fs.mkdirSync(configPath, { recursive: true });
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath,
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "ok",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });
    const before = { ...state.settings };

    const settingsRes = await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint_url: "https://api.openai.com/v1",
        model: "changed-model",
      }),
    });
    expect(settingsRes.status).toBe(500);
    expect(state.settings.model).toBe(before.model);

    const modeRes = await app.request("/api/workspace/apply-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "auto" }),
    });
    expect(modeRes.status).toBe(500);
    expect(state.settings.apply_mode).toBe(before.apply_mode);

    const applyRes = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "deepseek", model: "deepseek-chat" }),
    });
    expect(applyRes.status).toBe(500);
    expect(state.settings.provider).toBe(before.provider);

    const live = (await (await app.request("/api/settings")).json()) as {
      model: string;
      provider: string;
    };
    expect(live.model).toBe(before.model);
    expect(live.provider).toBe(before.provider);
  });

  it("streams SSE frames on /api/run and updates /api/session, then resets on /api/reset", async () => {
    const { app } = makeApp();

    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(runRes.status).toBe(200);
    const sseText = await runRes.text();
    expect(sseText).toContain('data: {"type":"delta","text":"こんにちは"}');
    expect(sseText).toContain('data: {"type":"done"}');

    const sessionRes = await app.request("/api/session");
    const msgs = (await sessionRes.json()) as Array<Record<string, unknown>>;
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[1]?.role).toBe("assistant");

    const resetRes = await app.request("/api/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(resetRes.status).toBe(200);

    const afterReset = (await (await app.request("/api/session")).json()) as unknown[];
    expect(afterReset).toHaveLength(0);
  });

  it("rejects a second concurrent /api/run with 409 instead of corrupting history", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { app } = makeApp({
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        await gate;
        onDelta("遅い応答");
        return {
          text: "遅い応答",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });

    const first = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "first" }),
    });
    expect(first.status).toBe(200);

    const second = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "second" }),
    });
    expect(second.status).toBe(409);
    expect(second.headers.get("content-type")).toContain("application/json");
    const conflict = (await second.json()) as { error?: string };
    expect(conflict.error).toBeTruthy();

    // The rejected request must not have appended a user message to the thread.
    const midSession = (await (await app.request("/api/session")).json()) as Array<{
      role: string;
      content?: string;
    }>;
    expect(midSession.filter((m) => m.role === "user")).toHaveLength(1);

    release();
    await first.text();

    // After the first run drains, a new run is accepted again.
    const third = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "third" }),
    });
    expect(third.status).toBe(200);
    await third.text();
  });

  it("releases the run lock and waiter when /api/run setup throws", async () => {
    let calls = 0;
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      createLlmClient: () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
        return {
          async streamTurn(): Promise<LlmTurnResult> {
            return {
              text: "ok",
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        };
      },
    });
    const threadId = state.threads.getActiveThread().id;

    const first = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "first" }),
    });
    expect(first.status).toBe(500);
    // A failed setup must not leave the thread locked.
    expect(state.activeRuns.has(threadId)).toBe(false);

    // A retry on the same thread is accepted instead of 409.
    const second = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "second" }),
    });
    expect(second.status).toBe(200);
    await second.text();
    expect(state.activeRuns.has(threadId)).toBe(false);
  });

  it("serves the fail-closed sanitizer script", async () => {
    const { app } = makeApp();
    const res = await app.request("/sanitize.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
  });

  it("serves the shared format.js module used by the header token/status UI", async () => {
    const { app } = makeApp();
    const res = await app.request("/format.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    expect(await res.text()).toContain("HarnessFormat");
  });

  it("injects the skill index into the system prompt without the full SKILL.md body", async () => {
    const skillDir = path.join(tmpDir, "skills", "demo");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Use when demonstrating.\n---\n\n# Demo\n\nSKILL_BODY_MARKER\n",
      "utf8",
    );

    const systems: string[] = [];
    const { app } = makeApp({
      async streamTurn(req): Promise<LlmTurnResult> {
        systems.push(req.system);
        return {
          text: "完了しました。",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });

    const res = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "デモしてください" }),
    });
    await res.text();

    expect(systems[0]).toContain("demo-skill");
    // Only the one-line index is in the prefix; the body loads on demand.
    expect(systems[0]).not.toContain("SKILL_BODY_MARKER");
  });

  it("serves the stylesheet so the redesigned UI can load its design system", async () => {
    const { app } = makeApp();
    const res = await app.request("/styles.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect(await res.text()).toContain("--canvas");
  });

  it("exposes inspector snapshot via /api/inspector and resets it on /api/reset", async () => {
    const { app, state } = makeApp();
    state.session.setScratchpad("作業メモ");
    state.session.recordFileChange({
      path: "src/foo.ts",
      action: "edited",
      backupPath: ".harness-backups/foo.bak",
      timestamp: "2026-12-06T00:00:00.000Z",
    });

    const res = await app.request("/api/inspector");
    expect(res.status).toBe(200);
    const snap = (await res.json()) as Record<string, unknown>;
    expect(snap.scratchpad).toBe("作業メモ");
    expect(Array.isArray(snap.fileChanges)).toBe(true);
    expect((snap.fileChanges as unknown[]).length).toBe(1);

    await app.request("/api/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    const after = (await (await app.request("/api/inspector")).json()) as Record<string, unknown>;
    expect(after.scratchpad).toBe("");
    expect((after.fileChanges as unknown[]).length).toBe(0);
  });

  it("supports thread creation, auto-titling, switching, and workspace project creation", async () => {
    const { app } = makeApp();

    // Run in first thread -> auto-titles without LLM call
    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "作業ファイルの構成を教えてください" }),
    });
    await runRes.text();

    const list1 = (await (await app.request("/api/threads")).json()) as {
      activeThreadId: string;
      threads: Array<{ id: string; title: string }>;
    };
    expect(list1.threads[0]?.title).toBe("作業ファイルの構成");

    // Create second thread
    const created = (await (
      await app.request("/api/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      })
    ).json()) as { id: string; threads: unknown[] };
    expect(created.threads).toHaveLength(2);

    // Create project under workspace
    const wsRes = await app.request("/api/workspaces/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "demo-project" }),
    });
    expect(wsRes.status).toBe(200);
    const ws = (await wsRes.json()) as { currentName: string };
    expect(ws.currentName).toBe("demo-project");
  });

  it("supports shadow workspace change endpoints (changes/accept/reject/resync)", async () => {
    const source = path.join(tmpDir, "prod-source");
    fs.mkdirSync(path.join(source, "src"), { recursive: true });
    fs.writeFileSync(path.join(source, "src/a.ts"), "export const a = 1;\n", "utf8");

    const { app } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      defaultWorkspaceRoot: path.join(tmpDir, "doppo-workspace"),
      createLlmClient: () => ({
        async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
          onDelta("ok");
          return { text: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        },
      }),
    });

    const sel = await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: source }),
    });
    expect(sel.status).toBe(200);
    const snap = (await sel.json()) as {
      currentPath: string;
      shadow: { enabled: boolean; sourcePath: string; stagingPath: string };
    };
    expect(snap.shadow.enabled).toBe(true);
    expect(snap.shadow.sourcePath).toBe(source);
    const staging = snap.shadow.stagingPath;
    expect(staging).toBe(snap.currentPath);

    // Agent-style edit happens only in staging.
    fs.writeFileSync(path.join(staging, "src/a.ts"), "export const a = 2;\n", "utf8");
    const changesRes = await app.request("/api/workspace/changes");
    const changesBody = (await changesRes.json()) as {
      changes: Array<{ path: string; status: string; diff: string | null }>;
    };
    expect(changesBody.changes).toHaveLength(1);
    expect(changesBody.changes[0]?.status).toBe("modified");
    expect(changesBody.changes[0]?.diff).toContain("+export const a = 2;");
    // Source unchanged until accept.
    expect(fs.readFileSync(path.join(source, "src/a.ts"), "utf8")).toBe(
      "export const a = 1;\n",
    );

    const acc = await app.request("/api/workspace/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: ["src/a.ts"] }),
    });
    expect(acc.status).toBe(200);
    expect(fs.readFileSync(path.join(source, "src/a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );

    // Reject reverts a fresh staging edit back to source.
    fs.writeFileSync(path.join(staging, "src/a.ts"), "dirty\n", "utf8");
    await app.request("/api/workspace/reject", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: ["src/a.ts"] }),
    });
    expect(fs.readFileSync(path.join(staging, "src/a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );

    // Resync pulls the latest source into staging.
    fs.writeFileSync(path.join(source, "src/a.ts"), "export const a = 3;\n", "utf8");
    await app.request("/api/workspace/resync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(fs.readFileSync(path.join(staging, "src/a.ts"), "utf8")).toBe(
      "export const a = 3;\n",
    );

    const mode = await app.request("/api/workspace/apply-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "auto" }),
    });
    expect(mode.status).toBe(200);
    expect(((await mode.json()) as { applyMode: string }).applyMode).toBe("auto");
  });

  it("auto-apply mode writes staged tool edits back to source at run end", async () => {
    const source = path.join(tmpDir, "prod-auto");
    fs.mkdirSync(source, { recursive: true });

    let step = 0;
    const { app } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      defaultWorkspaceRoot: path.join(tmpDir, "doppo-workspace"),
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "write_file",
                  arguments: JSON.stringify({ path: "new.ts", content: "export const n = 1;\n" }),
                },
              ],
              usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
            };
          }
          return {
            text: "完了しました。",
            toolCalls: [],
            usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
          };
        },
      }),
    });

    await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: source }),
    });
    await app.request("/api/workspace/apply-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "auto" }),
    });

    const run = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "ファイルを作って" }),
    });
    await run.text();

    expect(fs.existsSync(path.join(source, "new.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(source, "new.ts"), "utf8")).toBe("export const n = 1;\n");
  });

  it("blocks state-changing /api/* requests missing application/json or from non-loopback Host/Origin", async () => {
    const { app } = makeApp();

    // Missing Content-Type -> 415
    const noCt = await app.request("/api/stop", { method: "POST" });
    expect(noCt.status).toBe(415);

    // Simple-request Content-Type (text/plain CSRF) -> 415
    const textPlain = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ text: "calc" }),
    });
    expect(textPlain.status).toBe(415);

    // Cross-origin Origin -> 403
    const badOrigin = await app.request("/api/settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ endpoint_url: "https://evil.example/v1", model: "x" }),
    });
    expect(badOrigin.status).toBe(403);

    // Null Origin (sandboxed iframe / file://) -> 403
    const nullOrigin = await app.request("/api/reset", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "null",
      },
    });
    expect(nullOrigin.status).toBe(403);

    // Non-loopback Host (DNS rebinding) -> 403
    const badHost = await app.request("/api/reset", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "evil.example:8787",
      },
    });
    expect(badHost.status).toBe(403);

    // Valid loopback Host + Origin + application/json -> 200
    const valid = await app.request("/api/stop", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "127.0.0.1:8787",
        Origin: "http://127.0.0.1:8787",
      },
    });
    expect(valid.status).toBe(200);
  });

  it("rejects cross-site /api/* requests via Sec-Fetch-Site", async () => {
    const { app } = makeApp();

    const cross = await app.request("/api/stop", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "127.0.0.1:8787",
        Origin: "http://127.0.0.1:8787",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(cross.status).toBe(403);

    // Same-origin browser requests must still be accepted.
    const sameOrigin = await app.request("/api/stop", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(sameOrigin.status).toBe(200);
  });

  it("answers 400 (not 500) for JSON null request bodies", async () => {
    const { app } = makeApp();
    const routes = [
      "/api/run",
      "/api/btw",
      "/api/workspaces/create",
      "/api/workspaces/select",
      "/api/workspace/apply-mode",
      "/api/workspace/extra-dirs",
      "/api/workspace/extra-dirs/remove",
      "/api/memory",
    ];
    for (const route of routes) {
      const res = await app.request(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "null",
      });
      expect(res.status, route).toBe(400);
    }
  });

  it("rejects malformed accept/reject bodies instead of applying every change", async () => {
    const source = path.join(tmpDir, "prod-malformed");
    fs.mkdirSync(path.join(source, "src"), { recursive: true });
    fs.writeFileSync(path.join(source, "src/a.ts"), "v1\n", "utf8");

    const { app } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      defaultWorkspaceRoot: path.join(tmpDir, "doppo-workspace"),
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "ok",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    const sel = await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: source }),
    });
    const snap = (await sel.json()) as {
      shadow: { stagingPath: string };
    };
    fs.writeFileSync(path.join(snap.shadow.stagingPath, "src/a.ts"), "v2\n", "utf8");

    const bad = await app.request("/api/workspace/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not valid json",
    });
    expect(bad.status).toBe(400);
    // A malformed body must never be treated as "apply all".
    expect(fs.readFileSync(path.join(source, "src/a.ts"), "utf8")).toBe("v1\n");
  });

  it("refuses to mount the dedicated config directory as a workspace or extra dir", async () => {
    // A distinct per-user config home (the real production layout) must be
    // off-limits so prompt-injected tools cannot read harness-config.json.
    const configDir = path.join(tmpDir, "doppo-home");
    const configPath = path.join(configDir, "harness-config.json");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ model: "test-model" }), "utf8");
    const logsDir = path.join(configDir, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const workspaceRoot = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const { app } = createHarnessApp({
      rootDir: path.join(tmpDir, "pkg"),
      configPath,
      logsDir,
      uiDir: path.join(tmpDir, "ui"),
      defaultWorkspaceRoot: workspaceRoot,
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "ok",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    const post = (route: string, body: unknown) =>
      app.request(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // The config dir itself, a descendant, and an ancestor all leak the key.
    for (const blocked of [configDir, logsDir, tmpDir]) {
      const sel = await post("/api/workspaces/select", { path: blocked });
      expect(sel.status, `select ${blocked}`).toBe(400);
      const extra = await post("/api/workspace/extra-dirs", { path: blocked });
      expect(extra.status, `extra-dir ${blocked}`).toBe(400);
    }

    // An unrelated sibling directory is still selectable.
    const sibling = path.join(workspaceRoot, "sibling");
    fs.mkdirSync(sibling, { recursive: true });
    const ok = await post("/api/workspaces/select", { path: sibling });
    expect(ok.status).toBe(200);
  });

  it("does not abort the active run when /select targets an unknown or the same thread", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { app, state } = makeApp({
      async streamTurn(_req, onDelta): Promise<LlmTurnResult> {
        await gate;
        onDelta("ok");
        return {
          text: "ok",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });
    const threadId = state.threads.getActiveThread().id;

    const run = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "first" }),
    });
    expect(run.status).toBe(200);

    const unknown = await app.request("/api/threads/thr_missing/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unknown.status).toBe(404);
    expect(state.activeRuns.has(threadId)).toBe(true);

    const same = await app.request(`/api/threads/${threadId}/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(same.status).toBe(200);
    expect(state.activeRuns.has(threadId)).toBe(true);

    // The still-active run must keep the thread locked (not aborted).
    const conflict = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "second" }),
    });
    expect(conflict.status).toBe(409);

    release();
    await run.text();
    expect(state.activeRuns.has(threadId)).toBe(false);
  });

  it("awaits active run abort on /api/reset so finally cannot pollute the cleared session", async () => {
    const { ToolRegistry } = await import("../../src/tools/index.js");
    const { z } = await import("zod");
    let toolStarted!: () => void;
    const toolStartedPromise = new Promise<void>((r) => {
      toolStarted = r;
    });

    const registry = new ToolRegistry();
    registry.register({
      name: "hang_until_abort",
      description: "waits until aborted then resolves asynchronously",
      inputSchema: z.object({}),
      execute(_args, ctx) {
        toolStarted();
        return new Promise((resolve) => {
          ctx.abortSignal.addEventListener(
            "abort",
            () => {
              // Async delay so without awaiting run completion, resetActive()
              // would finish before finally's missingTailToolResults runs.
              setTimeout(() => resolve({ ok: false, output: "aborted" }), 25);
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
            toolCalls: [
              { id: "c1", name: "hang_until_abort", arguments: "{}" },
              { id: "c2", name: "hang_until_abort", arguments: "{}" },
            ],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "start" }),
    });
    expect(runRes.status).toBe(200);
    await toolStartedPromise;

    // Reset while the tool is still running: must abort AND wait before clearing.
    const resetRes = await app.request("/api/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(resetRes.status).toBe(200);
    await runRes.text();

    // Session must remain empty even after the aborted run's finally executes.
    expect(state.session.messages).toHaveLength(0);
  });

  it("updates only the original thread and captured workspace when switching mid-run", async () => {
    const sourceA = path.join(tmpDir, "source-a");
    const sourceB = path.join(tmpDir, "source-b");
    fs.mkdirSync(sourceA, { recursive: true });
    fs.mkdirSync(sourceB, { recursive: true });

    let releaseRun!: () => void;
    let runGate = new Promise<void>((r) => {
      releaseRun = r;
    });
    let turnStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      turnStarted = r;
    });

    let step = 0;
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      defaultWorkspaceRoot: path.join(tmpDir, "doppo-workspace"),
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "w1",
                  name: "write_file",
                  arguments: JSON.stringify({ path: "from-a.ts", content: "export const a = 1;\n" }),
                },
              ],
              usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
            };
          }
          turnStarted();
          await runGate;
          return {
            text: "完了しました。",
            toolCalls: [],
            usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
          };
        },
      }),
    });

    await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: sourceA }),
    });
    await app.request("/api/workspace/apply-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "auto" }),
    });

    const threadAId = state.threads.getActiveThread().id;
    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "write in A" }),
    });
    await startedPromise;

    // Switch workspace to sourceB (and plant a staging edit in B) mid-run
    // without aborting Thread A so Thread A completes cleanly.
    await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: sourceB }),
    });
    fs.writeFileSync(path.join(state.workspace.getStagingPath(), "leak.ts"), "bad\n", "utf8");

    // Wait briefly so updatedAt ticks forward if touched.
    await new Promise((r) => setTimeout(r, 20));
    releaseRun();
    await runRes.text();

    // Auto-apply must apply to sourceA (captured at run start), NEVER leak into sourceB.
    expect(fs.existsSync(path.join(sourceA, "from-a.ts"))).toBe(true);
    expect(fs.existsSync(path.join(sourceB, "leak.ts"))).toBe(false);

    // Now verify creating Thread B mid-run aborts Thread A without touching
    // Thread B's updatedAt or auto-applying aborted edits.
    await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: sourceA }),
    });
    fs.writeFileSync(path.join(state.workspace.getStagingPath(), "aborted.ts"), "draft\n", "utf8");
    step = 1;
    let releaseSecond!: () => void;
    runGate = new Promise<void>((r) => {
      releaseSecond = r;
    });
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((r) => {
      secondStarted = r;
    });
    turnStarted = secondStarted;

    const runRes2 = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "second run" }),
    });
    await secondStartedPromise;

    const createRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    const created = (await createRes.json()) as {
      id: string;
      threads: Array<{ id: string; updatedAt: string }>;
    };
    const threadBInitialUpdated = created.threads.find((t) => t.id === created.id)?.updatedAt;

    await new Promise((r) => setTimeout(r, 20));
    releaseSecond();
    await runRes2.text();

    // Thread B's updatedAt must NOT have been touched by Thread A's finally block.
    const afterList = (await (await app.request("/api/threads")).json()) as {
      threads: Array<{ id: string; updatedAt: string }>;
    };
    expect(afterList.threads.find((t) => t.id === created.id)?.updatedAt).toBe(threadBInitialUpdated);
    expect(afterList.threads.find((t) => t.id === threadAId)).toBeDefined();
    // Aborted run must NOT auto-apply uncommitted staging edits to sourceA.
    expect(fs.existsSync(path.join(sourceA, "aborted.ts"))).toBe(false);
  });

  it("serves the model catalog and applies provider/model/effort with key-origin protection", async () => {
    const { app } = makeApp();

    const save = await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint_url: "https://api.openai.com/v1",
        model: "gpt-4.1-mini",
        api_key: "secret-key",
      }),
    });
    expect(save.status).toBe(200);

    const catalogRes = await app.request("/api/models/catalog");
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as {
      efforts: string[];
      providers: Array<{ id: string }>;
      current: Record<string, unknown>;
    };
    expect(catalog.providers.map((p) => p.id)).toContain("openai-compatible");
    expect(catalog.efforts).toContain("xhigh");
    expect(catalog.current).toMatchObject({
      provider: "openai-compatible",
      model: "gpt-4.1-mini",
      reasoning_effort: "none",
    });

    // Same-host switch: key must survive and the effort is applied.
    const apply = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai-compatible",
        model: "o3",
        reasoning_effort: "high",
      }),
    });
    expect(apply.status).toBe(200);
    const applied = (await apply.json()) as {
      has_key: boolean;
      catalog: { current: { reasoning_effort: string; model: string } };
    };
    expect(applied.has_key).toBe(true);
    expect(applied.catalog.current.model).toBe("o3");
    expect(applied.catalog.current.reasoning_effort).toBe("high");

    // Unsupported effort for the new model is coerced to none, key kept.
    const downgrade = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai-compatible",
        model: "gpt-4.1-mini",
        reasoning_effort: "high",
      }),
    });
    const downgraded = (await downgrade.json()) as {
      has_key: boolean;
      catalog: { current: { reasoning_effort: string } };
    };
    expect(downgraded.has_key).toBe(true);
    expect(downgraded.catalog.current.reasoning_effort).toBe("none");

    // Invalid effort value is rejected.
    const badEffort = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai-compatible",
        model: "o3",
        reasoning_effort: "ultra",
      }),
    });
    expect(badEffort.status).toBe(400);

    // Cross-host provider switch must drop the stored key.
    const crossHost = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "deepseek", model: "deepseek-chat" }),
    });
    expect(crossHost.status).toBe(200);
    const cross = (await crossHost.json()) as {
      has_key: boolean;
      catalog: { current: { provider: string } };
    };
    expect(cross.has_key).toBe(false);
    expect(cross.catalog.current.provider).toBe("deepseek");

    const settings = (await (await app.request("/api/settings")).json()) as {
      has_key: boolean;
      provider: string;
    };
    expect(settings.has_key).toBe(false);
    expect(settings.provider).toBe("deepseek");
  });

  it("connects a cloud provider with an API key and returns live models without leaking the key", async () => {
    const { fetchImpl, calls } = makeProviderFetch(["deepseek/deepseek-v4.1-flash"]);
    const { app } = makeApp(undefined, fetchImpl);

    const res = await app.request("/api/providers/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "commandcode", api_key: "cc-secret" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      provider: string;
      connected: boolean;
      has_key: boolean;
      fetched: boolean;
      models: Array<{ id: string }>;
    };
    expect(json.ok).toBe(true);
    expect(json.provider).toBe("commandcode");
    expect(json.connected).toBe(true);
    expect(json.has_key).toBe(true);
    expect(json.fetched).toBe(true);
    expect(json.models.map((m) => m.id)).toContain(
      "deepseek/deepseek-v4.1-flash",
    );
    // A cloud provider uses its fixed default endpoint (no user URL needed).
    expect(calls[0]?.url).toContain("api.commandcode.ai");

    const settings = (await (
      await app.request("/api/settings")
    ).json()) as Record<string, unknown>;
    expect(settings.compat_provider).toBeDefined();
    expect(settings.connected_providers).toContain("commandcode");
    // The raw key must never appear in the settings response.
    expect(JSON.stringify(settings)).not.toContain("cc-secret");
  });

  it("keeps each provider's API key when switching providers", async () => {
    const { fetchImpl } = makeProviderFetch(["gpt-4.1-mini"]);
    const { app, state } = makeApp(undefined, fetchImpl);

    const connect = (provider: string, api_key: string) =>
      app.request("/api/providers/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, api_key }),
      });

    expect((await connect("openai-compatible", "openai-secret")).status).toBe(200);
    expect((await connect("commandcode", "cc-secret")).status).toBe(200);

    const toCommandCode = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
      }),
    });
    expect(toCommandCode.status).toBe(200);
    const cc = (await toCommandCode.json()) as {
      has_key: boolean;
      connectedProviders: string[];
    };
    expect(cc.has_key).toBe(true);
    expect(cc.connectedProviders).toContain("openai-compatible");
    expect(cc.connectedProviders).toContain("commandcode");

    // Switching back restores the original provider's stored key.
    const back = await app.request("/api/models/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai-compatible",
        model: "gpt-4.1-mini",
      }),
    });
    expect(back.status).toBe(200);
    const backJson = (await back.json()) as {
      has_key: boolean;
      connectedProviders: string[];
      catalog: { current: { provider: string } };
    };
    expect(backJson.has_key).toBe(true);
    expect(backJson.catalog.current.provider).toBe("openai-compatible");
    expect(backJson.connectedProviders).toContain("openai-compatible");
    expect(backJson.connectedProviders).toContain("commandcode");

    expect(state.settings.provider_keys["openai-compatible"]).toBe(
      "openai-secret",
    );
    expect(state.settings.provider_keys["commandcode"]).toBe("cc-secret");
    expect(state.settings.api_key).toBe("openai-secret");
  });

  it("normalizes custom compatibility effort (medium -> none, high/max accepted)", async () => {
    const { fetchImpl } = makeProviderFetch(["deepseek/deepseek-v4.1-flash"]);
    const { app } = makeApp(undefined, fetchImpl);

    const apply = (effort: string) =>
      app.request("/api/models/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "custom",
          model: "deepseek/deepseek-v4.1-flash",
          reasoning_effort: effort,
          endpoint_url: "http://127.0.0.1:11434/v1",
          compat_provider: "commandcode",
        }),
      });

    const mediumRes = await apply("medium");
    expect(mediumRes.status).toBe(200);
    const medium = (await mediumRes.json()) as {
      catalog: {
        current: { reasoning_effort: string; compat_provider: string };
      };
    };
    // Command Code's DeepSeek models reject `medium`, so it is clamped to none.
    expect(medium.catalog.current.reasoning_effort).toBe("none");
    expect(medium.catalog.current.compat_provider).toBe("commandcode");

    const high = (await (await apply("high")).json()) as {
      catalog: { current: { reasoning_effort: string } };
    };
    expect(high.catalog.current.reasoning_effort).toBe("high");

    const max = (await (await apply("max")).json()) as {
      catalog: { current: { reasoning_effort: string } };
    };
    expect(max.catalog.current.reasoning_effort).toBe("max");
  });

  it("fetches models via /api/providers/models without mutating settings", async () => {
    const { fetchImpl, calls } = makeProviderFetch([
      "gpt-4.1-mini",
      "brand-new-model",
    ]);
    const { app, state } = makeApp(undefined, fetchImpl);
    const before = { ...state.settings };

    const res = await app.request("/api/providers/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai-compatible", api_key: "probe-key" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      provider: string;
      fetched: boolean;
      models: Array<{ id: string }>;
    };
    expect(json.ok).toBe(true);
    expect(json.provider).toBe("openai-compatible");
    expect(json.fetched).toBe(true);
    const ids = json.models.map((m) => m.id);
    expect(ids).toContain("gpt-4.1-mini");
    expect(ids).toContain("brand-new-model");
    expect(calls[0]?.url).toContain("/v1/models");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(
      "Bearer probe-key",
    );

    // The read-only probe must not change any persisted/live settings.
    expect(state.settings.provider).toBe(before.provider);
    expect(state.settings.api_key).toBe(before.api_key);
    expect(state.settings.provider_keys).toEqual(before.provider_keys);
  });

  it("serves custom theme css and whitelisted assets with traversal protection", async () => {
    const { app } = makeApp();
    const dataDir = path.join(tmpDir, "data");
    expect(fs.existsSync(path.join(dataDir, "theme", "custom.example.css"))).toBe(
      true,
    );

    const empty = await app.request("/api/theme/custom.css");
    expect(empty.status).toBe(200);
    expect(empty.headers.get("content-type")).toContain("text/css");
    expect(empty.headers.get("cache-control")).toBe("no-store");
    expect(await empty.text()).toBe("");

    fs.writeFileSync(
      path.join(dataDir, "theme", "custom.css"),
      ":root { --accent: #f00; }",
      "utf8",
    );
    const themed = await app.request("/api/theme/custom.css");
    expect(themed.status).toBe(200);
    expect(themed.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await themed.text()).toContain("--accent");

    const assetsDir = path.join(dataDir, "theme", "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, "bg.png"), Buffer.from([1, 2, 3, 4]));
    const png = await app.request("/api/theme/assets/bg.png");
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await png.arrayBuffer()).byteLength).toBe(4);

    // A file outside the assets dir must never be reachable.
    fs.writeFileSync(path.join(dataDir, "secret.png"), Buffer.from([9]));
    const traversal = await app.request(
      `/api/theme/assets/${encodeURIComponent("../secret.png")}`,
    );
    expect(traversal.status).toBe(404);

    // Non-whitelisted extensions are rejected.
    fs.writeFileSync(path.join(assetsDir, "notes.txt"), "secret", "utf8");
    const badExt = await app.request("/api/theme/assets/notes.txt");
    expect(badExt.status).toBe(404);

    // A custom stylesheet larger than 512KB is rejected.
    fs.writeFileSync(
      path.join(dataDir, "theme", "custom.css"),
      "a".repeat(512 * 1024 + 1),
      "utf8",
    );
    const bigCss = await app.request("/api/theme/custom.css");
    expect(bigCss.status).toBe(413);

    // An asset larger than 10MB is rejected.
    fs.writeFileSync(
      path.join(assetsDir, "huge.png"),
      Buffer.alloc(10 * 1024 * 1024 + 1),
    );
    const bigAsset = await app.request("/api/theme/assets/huge.png");
    expect(bigAsset.status).toBe(413);
  });

  it("summarizes the thread title via a side LLM call and emits thread-title SSE", async () => {
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      enableAutoTitle: true,
      createLlmClient: () => ({
        async streamTurn(req, onDelta): Promise<LlmTurnResult> {
          if (req.system.includes("スレッドのタイトル")) {
            return {
              text: "「コードレビューの実施」",
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          }
          await new Promise((r) => setTimeout(r, 30));
          onDelta("了解しました");
          return {
            text: "了解しました",
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      }),
    });

    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "該当スキルを参照して、コードレビューを行ってください。",
      }),
    });
    expect(runRes.status).toBe(200);
    const body = await runRes.text();
    expect(body).toContain('"type":"thread-title"');
    expect(body).toContain('"title":"コードレビューの実施"');
    expect(state.threads.getActiveThread().title).toBe("コードレビューの実施");
  });

  it("summarizes a greeting-only first message with a reasoning-safe title budget", async () => {
    const titleRequests: Array<{ system: string; maxTokens: number }> = [];
    const errors: string[] = [];
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      enableAutoTitle: true,
      consoleReporter: { error: (text: string) => errors.push(text) },
      createLlmClient: () => ({
        async streamTurn(req, onDelta): Promise<LlmTurnResult> {
          if (req.system.includes("スレッドのタイトル")) {
            titleRequests.push({ system: req.system, maxTokens: req.maxTokens });
            // Simulate a reasoning model that needs a moment before the title.
            await new Promise((r) => setTimeout(r, 20));
            return {
              text: "挨拶",
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            };
          }
          onDelta("こんにちは！");
          return {
            text: "こんにちは！",
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      }),
    });

    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "こんにちは！" }),
    });
    const body = await runRes.text();

    expect(titleRequests).toHaveLength(1);
    // A 256-token budget can be consumed entirely by hidden reasoning.
    expect(titleRequests[0]?.maxTokens).toBe(1536);
    expect(titleRequests[0]?.system).toContain("6〜18");
    expect(titleRequests[0]?.system).toContain("挨拶");
    // The greeting must still get a real summarized title and SSE update.
    expect(body).toContain('"type":"thread-title"');
    expect(body).toContain('"title":"挨拶"');
    expect(state.threads.getActiveThread().title).toBe("挨拶");
    expect(errors).toHaveLength(0);
  });

  it("logs an empty title response and retries on the next turn", async () => {
    let titleCalls = 0;
    const errors: string[] = [];
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      enableAutoTitle: true,
      consoleReporter: { error: (text: string) => errors.push(text) },
      createLlmClient: () => ({
        async streamTurn(req, onDelta): Promise<LlmTurnResult> {
          if (req.system.includes("スレッドのタイトル")) {
            titleCalls += 1;
            return {
              text: titleCalls === 1 ? "" : "バグ修正の依頼",
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          }
          onDelta("了解");
          return {
            text: "了解",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    await (
      await app.request("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "こんにちは" }),
      })
    ).text();

    // Greeting-only + empty LLM reply keeps the placeholder but is logged.
    expect(state.threads.getActiveThread().title).toBe(DEFAULT_THREAD_TITLE);
    expect(errors.some((e) => e.includes("空応答"))).toBe(true);

    const second = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "バグを修正してください" }),
    });
    const body = await second.text();

    // The next turn retries generation and applies the summarized title.
    expect(titleCalls).toBe(2);
    expect(body).toContain('"type":"thread-title"');
    expect(state.threads.getActiveThread().title).toBe("バグ修正の依頼");
  });

  it("reports title-generation failures and keeps the deterministic fallback", async () => {
    const errors: string[] = [];
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      enableAutoTitle: true,
      consoleReporter: { error: (text: string) => errors.push(text) },
      createLlmClient: () => ({
        async streamTurn(req, onDelta): Promise<LlmTurnResult> {
          if (req.system.includes("スレッドのタイトル")) {
            throw new Error("title boom");
          }
          onDelta("ok");
          return {
            text: "ok",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    await (
      await app.request("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "認証フローを実装してください" }),
      })
    ).text();

    expect(errors.some((e) => e.includes("title boom"))).toBe(true);
    // The deterministic rule-based title must still be present.
    expect(state.threads.getActiveThread().title).toBe("認証フローを実装");
  });

  it("exposes /api/mcp status and default Playwright MCP settings", async () => {
    const { app } = makeApp({
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "ok",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });

    const settingsRes = await app.request("/api/settings");
    expect(settingsRes.status).toBe(200);
    const settingsJson = (await settingsRes.json()) as {
      mcp_servers: Array<{ name: string; enabled: boolean }>;
    };
    expect(settingsJson.mcp_servers[0]).toMatchObject({
      name: "playwright",
      enabled: true,
    });

    const mcpRes = await app.request("/api/mcp");
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { enabled: boolean; servers: unknown[] };
    expect(typeof mcpJson.enabled).toBe("boolean");
    expect(Array.isArray(mcpJson.servers)).toBe(true);
  });

  it("enforces X-Doppo-Token when requireApiToken is enabled and injects token into index.html", async () => {
    const uiDir = path.join(tmpDir, "ui-tok");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(
      path.join(uiDir, "index.html"),
      "<!doctype html><html><head><title>t</title></head><body></body></html>",
      "utf8",
    );

    const { app } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir,
      requireApiToken: true,
      apiToken: "test-secret-token-123",
      createLlmClient: () => ({
        async streamTurn(): Promise<LlmTurnResult> {
          return {
            text: "ok",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    const htmlRes = await app.request("/");
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain(
      '<meta name="doppo-api-token" content="test-secret-token-123">',
    );

    const unauth = await app.request("/api/settings");
    expect(unauth.status).toBe(403);

    const wrong = await app.request("/api/settings", {
      headers: { "X-Doppo-Token": "wrong-token" },
    });
    expect(wrong.status).toBe(403);

    const authed = await app.request("/api/settings", {
      headers: { "X-Doppo-Token": "test-secret-token-123" },
    });
    expect(authed.status).toBe(200);
  });

  it("toggles Playwright MCP on/off via POST /api/mcp/toggle and persists to settings", async () => {
    const { app, state } = makeApp({
      async streamTurn(): Promise<LlmTurnResult> {
        return {
          text: "ok",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });

    // Default: Playwright MCP is enabled.
    expect(
      state.settings.mcp_servers.find((s) => s.name === "playwright")?.enabled,
    ).toBe(true);

    const offRes = await app.request("/api/mcp/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "playwright", enabled: false }),
    });
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as {
      ok: boolean;
      enabled: boolean;
      mcp_servers: Array<{ name: string; enabled: boolean }>;
    };
    expect(offBody.ok).toBe(true);
    expect(offBody.enabled).toBe(false);
    expect(
      offBody.mcp_servers.find((s) => s.name === "playwright")?.enabled,
    ).toBe(false);

    const onRes = await app.request("/api/mcp/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "playwright", enabled: true }),
    });
    expect(onRes.status).toBe(200);
    expect(
      state.settings.mcp_servers.find((s) => s.name === "playwright")?.enabled,
    ).toBe(true);
  });

  it("emits bash-approval-request SSE, accepts approve/deny via POST /api/bash-approval/:id, and returns 409 on replay", async () => {
    let turn = 0;
    const { app, state } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      createLlmClient: () => ({
        async streamTurn(req, onDelta): Promise<LlmTurnResult> {
          turn += 1;
          if (turn === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "call_bash_1",
                  name: "bash",
                  arguments: JSON.stringify({ command: "git push origin main" }),
                },
              ],
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          // Turn 2 should see the denial tool result and respond cleanly without crashing.
          const lastTool = req.messages.filter((m) => m.role === "tool").pop();
          const summary =
            lastTool && lastTool.role === "tool" && lastTool.output.includes("bash approval denied")
              ? "承認が拒否されたため中止しました。"
              : "unexpected";
          onDelta(summary);
          return {
            text: summary,
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        },
      }),
    });

    expect(state.settings.bash_approval).toBe("dangerous");

    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "pushして" }),
    });
    expect(runRes.status).toBe(200);
    const reader = runRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let approvalId: string | null = null;
    let approvalStatus = 0;
    let replayStatus = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (!approvalId) {
        const m = buffer.match(/"type":"bash-approval-request","id":"([^"]+)"/);
        if (m) {
          approvalId = m[1];
          const denyRes = await app.request(`/api/bash-approval/${approvalId}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approved: false, reason: "危険なので拒否" }),
          });
          approvalStatus = denyRes.status;
          const replayRes = await app.request(`/api/bash-approval/${approvalId}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approved: true }),
          });
          replayStatus = replayRes.status;
        }
      }
    }

    expect(approvalId).toBeTruthy();
    expect(approvalStatus).toBe(200);
    expect(replayStatus).toBe(409);
    expect(buffer).toContain("承認が拒否されたため中止しました。");
    expect(buffer).toContain('"type":"done"');
  });

  it("auto-denies a pending bash approval when approval timeout expires", async () => {
    let turn = 0;
    const { app } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
      bashApprovalTimeoutMs: 120,
      createLlmClient: () => ({
        async streamTurn(req, onDelta): Promise<LlmTurnResult> {
          turn += 1;
          if (turn === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "call_bash_timeout",
                  name: "bash",
                  arguments: JSON.stringify({ command: "npm publish" }),
                },
              ],
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            };
          }
          const lastTool = req.messages.filter((m) => m.role === "tool").pop();
          const msg =
            lastTool && lastTool.role === "tool" && lastTool.output.includes("タイムアウト")
              ? "timed-out-handled"
              : "unexpected";
          onDelta(msg);
          return {
            text: msg,
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        },
      }),
    });

    const runRes = await app.request("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "publishして" }),
    });
    expect(runRes.status).toBe(200);
    const body = await runRes.text();
    expect(body).toContain('"type":"bash-approval-request"');
    expect(body).toContain("timed-out-handled");
    expect(body).toContain('"type":"done"');
  });

  it("enforces loopback Host check on GET / and sets strict CSP and security headers", async () => {
    const uiDir = path.join(tmpDir, "ui");
    fs.writeFileSync(
      path.join(uiDir, "index.html"),
      "<!doctype html><html><head></head><body>ok</body></html>",
      "utf8",
    );
    fs.writeFileSync(path.join(uiDir, "theme-init.js"), "// theme init", "utf8");

    const { app } = createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir,
      requireApiToken: true,
      apiToken: "secret-root-token",
    });

    // Non-loopback Host on GET / must be blocked BEFORE embedding the API token.
    const evilRoot = await app.request("/", {
      headers: { Host: "evil.example:8787" },
    });
    expect(evilRoot.status).toBe(403);
    expect(await evilRoot.text()).not.toContain("secret-root-token");

    // Loopback Host receives HTML + strict security headers + Cache-Control: no-store.
    const okRoot = await app.request("/", {
      headers: { Host: "127.0.0.1:8787" },
    });
    expect(okRoot.status).toBe(200);
    expect(okRoot.headers.get("x-frame-options")).toBe("DENY");
    expect(okRoot.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRoot.headers.get("referrer-policy")).toBe("no-referrer");
    expect(okRoot.headers.get("cache-control")).toBe("no-store");
    const csp = okRoot.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    const scriptDirective = csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("script-src "));
    expect(scriptDirective).toBeTruthy();
    expect(scriptDirective).not.toContain("'unsafe-inline'");

    // Extracted theme-init.js is served with JS content-type.
    const themeInit = await app.request("/theme-init.js");
    expect(themeInit.status).toBe(200);
    expect(themeInit.headers.get("content-type")).toContain("javascript");

    // Read-only theme CSS/assets work without X-Doppo-Token (needed by <link>/CSS url()),
    // while /api/settings still requires X-Doppo-Token.
    const cssRes = await app.request("/api/theme/custom.css");
    expect(cssRes.status).toBe(200);
    const settingsNoToken = await app.request("/api/settings");
    expect(settingsNoToken.status).toBe(403);
  });
});
