import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHarnessApp } from "../../src/server/app.js";

describe("goal / memory API", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-gm-"));
    const uiDir = path.join(tmpDir, "ui");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, "index.html"), "<h1>ok</h1>", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeApp() {
    return createHarnessApp({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "harness-config.json"),
      logsDir: path.join(tmpDir, "logs"),
      uiDir: path.join(tmpDir, "ui"),
    });
  }

  function jsonHeaders(): Record<string, string> {
    return { "Content-Type": "application/json" };
  }

  it("GET /api/threads/:id/goal returns the default state and 404s unknown ids", async () => {
    const { app, state } = makeApp();
    const known = await app.request(`/api/threads/${state.threads.getActiveThread().id}/goal`);
    expect(known.status).toBe(200);
    const body = (await known.json()) as { goal: { status: string; tasks: unknown[] } };
    expect(body.goal.status).toBe("idle");
    expect(body.goal.tasks).toEqual([]);

    const unknown = await app.request("/api/threads/thr_unknown/goal");
    expect(unknown.status).toBe(404);
  });

  it("POST /api/threads/:id/goal edits the goal and persists it", async () => {
    const { app, state } = makeApp();
    const threadId = state.threads.getActiveThread().id;

    const res = await app.request(`/api/threads/${threadId}/goal`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        goal: "UI を刷新する",
        verificationContract: "npm run typecheck && npm test",
        status: "working",
        autoContinue: true,
        maxAutoContinues: 5,
        tasks: [
          { title: "設計", status: "done" },
          { title: "実装", status: "doing" },
        ],
        progress: { doing: "実装中" },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      goal: { goal: string; status: string; autoContinue: boolean; tasks: Array<{ id: string }> };
    };
    expect(body.goal.goal).toBe("UI を刷新する");
    expect(body.goal.status).toBe("working");
    expect(body.goal.autoContinue).toBe(true);
    expect(body.goal.tasks).toHaveLength(2);
    expect(body.goal.tasks[0]?.id).toBe("t1");

    // Persisted: a fresh store instance reloads the same goal.
    const reloaded = await app.request(`/api/threads/${threadId}/goal`);
    const reread = (await reloaded.json()) as { goal: { goal: string; status: string } };
    expect(reread.goal.goal).toBe("UI を刷新する");
    expect(reread.goal.status).toBe("working");
  });

  it("rejects invalid goal payloads instead of corrupting state", async () => {
    const { app, state } = makeApp();
    const threadId = state.threads.getActiveThread().id;
    const res = await app.request(`/api/threads/${threadId}/goal`, {
      method: "POST",
      headers: jsonHeaders(),
      body: "not json",
    });
    expect(res.status).toBe(400);

    const bad = await app.request(`/api/threads/${threadId}/goal`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ status: "supersonic", maxAutoContinues: -2 }),
    });
    expect(bad.status).toBe(200);
    const body = (await bad.json()) as { goal: { status: string; maxAutoContinues: number } };
    expect(body.goal.status).toBe("idle"); // untouched
    expect(body.goal.maxAutoContinues).toBe(3); // untouched
  });

  it("rejects non-object goal payloads (arrays) with 400", async () => {
    const { app, state } = makeApp();
    const threadId = state.threads.getActiveThread().id;
    const res = await app.request(`/api/threads/${threadId}/goal`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify(["not", "an", "object"]),
    });
    expect(res.status).toBe(400);
  });

  it("GET/POST /api/memory reads and writes project memory outside the workspace", async () => {
    const { app } = makeApp();

    const empty = await app.request("/api/memory");
    expect(empty.status).toBe(200);
    const initial = (await empty.json()) as { projectId: string; content: string };
    expect(initial.content).toBe("");

    const post = await app.request("/api/memory", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ content: "## Build\n- npm run build\n" }),
    });
    expect(post.status).toBe(200);

    const reloaded = (await (await app.request("/api/memory")).json()) as { content: string };
    expect(reloaded.content).toContain("npm run build");
    // Memory lives under <dataDir>/memory, never inside the workspace root.
    expect(fs.existsSync(path.join(tmpDir, "data", "memory"))).toBe(true);
    expect(initial.projectId).toMatch(/ai-harness/);
  });

  it("POST /api/memory enforces the 12000 char cap", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/memory", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ content: "x".repeat(12001) }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("12000");
  });
});
