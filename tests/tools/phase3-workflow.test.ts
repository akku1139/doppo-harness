import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { pruneOldToolOutputs } from "../../src/core/context-manager.js";
import { toModelMessages } from "../../src/core/llm-client.js";
import type { Msg } from "../../src/core/types.js";
import {
  BackgroundProcessManager,
  createReadProcessOutputTool,
  createStartBackgroundProcessTool,
  createStopBackgroundProcessTool,
} from "../../src/tools/background-process.js";
import { createReadImageTool } from "../../src/tools/read-image.js";

describe("Phase 3: background process, multimodal image, and micro-compaction", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-p3-"));
    session = new Session();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore lingering lock on Windows
    }
  });

  it("starts, reads output from, and stops a background process cleanly", async () => {
    const bg = new BackgroundProcessManager();
    const ctx = {
      rootDir: tmpDir,
      session,
      abortSignal: new AbortController().signal,
      backgroundProcesses: bg,
    };

    try {
      const startTool = createStartBackgroundProcessTool();
      const readTool = createReadProcessOutputTool();
      const stopTool = createStopBackgroundProcessTool();

      const command =
        process.platform === "win32"
          ? "Write-Output 'SERVER_READY_8899'; Start-Sleep -Seconds 10"
          : "echo SERVER_READY_8899; sleep 10";

      const started = await startTool.execute({ command, wait_ms: 3000 }, ctx);
      expect(started.ok).toBe(true);
      expect(started.output).toContain("process_id: bg_");
      const idMatch = started.output.match(/process_id:\s*(bg_[a-f0-9]+)/);
      expect(idMatch).toBeTruthy();
      const processId = idMatch![1]!;

      let log = await readTool.execute({ process_id: processId }, ctx);
      // Under heavy parallel test load on Windows, PowerShell startup can take >1s.
      for (let i = 0; i < 10 && !log.output.includes("SERVER_READY_8899"); i++) {
        await new Promise((r) => setTimeout(r, 250));
        log = await readTool.execute({ process_id: processId }, ctx);
      }
      expect(log.ok).toBe(true);
      expect(log.output).toContain("SERVER_READY_8899");

      const stopped = await stopTool.execute({ process_id: processId }, ctx);
      expect(stopped.ok).toBe(true);
      expect(stopped.output).toContain("stopped background process");
      expect(bg.countRunning()).toBe(0);
    } finally {
      bg.stopAll();
    }
  }, 20_000);

  it("enforces bash approval gate on start_background_process", async () => {
    const bg = new BackgroundProcessManager();
    const startTool = createStartBackgroundProcessTool();
    const res = await startTool.execute(
      { command: "rm -rf /tmp/should-not-run" },
      {
        rootDir: tmpDir,
        session,
        abortSignal: new AbortController().signal,
        backgroundProcesses: bg,
        bashApprovalMode: "dangerous",
        requestBashApproval: async () => ({ approved: false, reason: "denied in test" }),
      },
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("bash approval denied");
    expect(bg.countRunning()).toBe(0);
  });

  it("reads a local PNG image via read_image and encodes images in toModelMessages", async () => {
    // Minimal 1x1 PNG bytes
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const imgPath = path.join(tmpDir, "pixel.png");
    fs.writeFileSync(imgPath, Buffer.from(pngBase64, "base64"));

    const tool = createReadImageTool();
    const res = await tool.execute(
      { path: "pixel.png" },
      { rootDir: tmpDir, session, abortSignal: new AbortController().signal },
    );
    expect(res.ok).toBe(true);
    expect(res.images).toHaveLength(1);
    expect(res.images![0]!.mediaType).toBe("image/png");
    expect(res.images![0]!.base64).toBe(pngBase64);

    // Unsupported extension is rejected
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), "hi", "utf8");
    const badExt = await tool.execute(
      { path: "notes.txt" },
      { rootDir: tmpDir, session, abortSignal: new AbortController().signal },
    );
    expect(badExt.ok).toBe(false);

    // Native mode encodes tool images as AI SDK content/file-data parts
    const msgs: Msg[] = [
      { role: "user", content: "check screenshot", images: res.images },
      {
        role: "assistant",
        content: null,
        calls: [{ id: "c1", name: "read_image", arguments: '{"path":"pixel.png"}' }],
      },
      { role: "tool", id: "c1", name: "read_image", output: res.output, images: res.images },
    ];
    const native = toModelMessages(msgs, "openai");
    expect(Array.isArray(native[0]!.content)).toBe(true);
    const toolMsg = native[2]!;
    expect(toolMsg.role).toBe("tool");
    const toolPart = (toolMsg.content as Array<{ output: { type: string; value: unknown } }>)[0]!;
    expect(toolPart.output.type).toBe("content");
  });

  it("prunes bulky older tool outputs and stale images while keeping recent turns intact", () => {
    const big = "line\n".repeat(600); // 3000 chars
    const msgs: Msg[] = [
      { role: "user", content: "turn 1", images: [{ mediaType: "image/png", base64: "AAAA".repeat(200) }] },
      { role: "assistant", content: null, calls: [{ id: "t1", name: "read_file", arguments: "{}" }] },
      { role: "tool", id: "t1", name: "read_file", output: big },
      { role: "user", content: "turn 2" },
      { role: "assistant", content: "ok 2", calls: [] },
      { role: "user", content: "turn 3" },
      { role: "assistant", content: "ok 3", calls: [] },
      { role: "user", content: "turn 4" },
      { role: "assistant", content: null, calls: [{ id: "t4", name: "read_file", arguments: "{}" }] },
      { role: "tool", id: "t4", name: "read_file", output: big },
    ];

    const pruned = pruneOldToolOutputs(msgs, { keepRecentTurns: 2, minCharsToPrune: 1000 });
    expect(pruned.prunedCount).toBe(2); // old user image + old bulky tool output
    expect(pruned.savedChars).toBeGreaterThan(2000);
    // Old tool output is pruned
    const oldTool = pruned.messages[2]!;
    expect(oldTool.role === "tool" && oldTool.output.startsWith("[pruned tool output: read_file")).toBe(true);
    // Old user image is stripped
    const oldUser = pruned.messages[0]!;
    expect(oldUser.role === "user" && oldUser.images).toBeUndefined();
    // Recent tool output stays verbatim
    const recentTool = pruned.messages[9]!;
    expect(recentTool.role === "tool" && recentTool.output).toBe(big);

    // Running again is idempotent
    const second = pruneOldToolOutputs(pruned.messages, { keepRecentTurns: 2, minCharsToPrune: 1000 });
    expect(second.prunedCount).toBe(0);
  });
});
