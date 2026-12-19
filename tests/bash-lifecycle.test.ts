import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { Session } from "../src/core/session.js";
import { createBashTool } from "../src/tools/bash.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

afterEach(() => vi.useRealTimers());

it("settles a timed-out shell even if the child never emits close", async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const execution = createBashTool().execute({ command: "node --version", timeout_ms: 1_000 }, {
    rootDir: process.cwd(), abortSignal: new AbortController().signal, session: new Session(),
  });
  await vi.advanceTimersByTimeAsync(3_100);
  await expect(execution).resolves.toMatchObject({
    ok: false, output: expect.stringContaining("タイムアウト"),
  });
});
