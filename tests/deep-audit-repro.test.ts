import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextManager,
  estimateTokens,
  truncateHeadTail,
} from "../src/core/context-manager.js";
import { toModelMessages } from "../src/core/llm-client.js";
import { Session } from "../src/core/session.js";
import { runAgentLoop } from "../src/core/agent-loop.js";
import {
  DEFAULT_SETTINGS,
  applySettingsPatch,
  resolveEffectiveApiKey,
} from "../src/config/settings.js";
import { WorkspaceSync } from "../src/core/workspace-sync.js";
import { ToolCallDeduplicator } from "../src/core/tool-dedup.js";
import { parseTextToolCallsDetailed } from "../src/core/text-protocol.js";
import { createReadUrlTool, isPrivateOrReservedIp } from "../src/tools/read-url.js";
import { classifyBashCommand } from "../src/tools/safety/bash-approval.js";
import { applySearchReplace } from "../src/tools/safety/search-replace.js";
import { ProjectMemoryStore } from "../src/core/memory-store.js";
import { ThreadStore } from "../src/core/thread-store.js";
import { sanitizeJsonSchemaForGemini } from "../src/core/model-adapter.js";
import { sanitizeToolPairing } from "../src/core/message-integrity.js";
import { createReadFileTool } from "../src/tools/read-file.js";
import {
  MAX_SCRATCHPAD_CHARS,
  createScratchpadTool,
} from "../src/tools/scratchpad.js";
import { createReadSkillTool } from "../src/tools/read-skill.js";
import { resolveSafePath } from "../src/tools/safety/path-utils.js";
import { BackgroundProcessManager } from "../src/tools/background-process.js";
import { McpManager, jsonSchemaToZod } from "../src/core/mcp-client.js";
import { createHarnessApp } from "../src/server/app.js";
import { fetchProviderModels } from "../src/server/provider-models.js";
import { createDefaultRegistry } from "../src/tools/index.js";
import { runAuditor } from "../src/core/auditor.js";
import { renderMarkdownSafely } from "../src/ui/sanitize.js";
import { stripTerminalEscapes } from "../src/observability/console-logger.js";
import type { LlmTurnResult } from "../src/core/llm-client.js";
import type { HarnessEvent } from "../src/core/types.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Deep audit regression suite", () => {
  it("C-01: DeepSeek preserveToolReasoning drops reasoning_content when ContextManager appends tail context", () => {
    const session = new Session();
    session.setRuntime({ workspaceMode: "local-directory", workspacePath: "/repo" });
    session.push({ role: "user", content: "Inspect README" });
    session.push({
      role: "assistant",
      content: null,
      reasoning: "I should read README.md first",
      calls: [{ id: "c1", name: "read_file", arguments: '{"path":"README.md"}' }],
    });
    session.push({ role: "tool", id: "c1", name: "read_file", output: "# hi" });

    const cm = new ContextManager();
    const prompt = cm.buildPrompt("sys", session);
    const converted = toModelMessages(prompt.messages, "openai", {
      preserveToolReasoning: true,
    });
    const assistantMsg = converted.find((m) => m.role === "assistant");
    const parts = Array.isArray(assistantMsg?.content) ? assistantMsg.content : [];
    expect(parts.some((p) => (p as { type?: string }).type === "reasoning")).toBe(true);
  });

  it("C-02a: isPrivateOrReservedIp blocks expanded IPv6 loopback and mapped IPv4 forms", () => {
    expect(isPrivateOrReservedIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateOrReservedIp("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("0:0:0:0:0:ffff:7f00:1")).toBe(true);
    expect(isPrivateOrReservedIp("0064:ff9b::127.0.0.1")).toBe(true);
  });

  it("C-02b: read_url blocks trailing-dot blocked hostnames like localhost.", async () => {
    const tool = createReadUrlTool({
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      fetchImpl: async () => new Response("ok"),
    });
    const res = await tool.execute(
      { url: "http://localhost./secret" },
      {
        rootDir: process.cwd(),
        session: new Session(),
        abortSignal: new AbortController().signal,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/SSRF blocked/i);
  });

  it("C-02c: read_url timeout aborts a hung DNS lookup", async () => {
    const tool = createReadUrlTool({
      lookupImpl: () => new Promise(() => {}), // hangs forever
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const start = Date.now();
    const res = await tool.execute(
      { url: "https://hang.example.com/", timeout_ms: 1000 },
      { rootDir: process.cwd(), session: new Session(), abortSignal: ac.signal },
    );
    expect(res.ok).toBe(false);
    expect(Date.now() - start).toBeLessThan(800);
  });

  it("C-03a: applySettingsPatch origin change clears provider_keys so resolveEffectiveApiKey cannot resurrect stale key", () => {
    const initial = applySettingsPatch(DEFAULT_SETTINGS, {
      provider: "custom",
      endpoint_url: "https://good.example/v1",
      model: "m1",
      api_key: "sk-secret-good",
    });
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    const changed = applySettingsPatch(initial.settings, {
      provider: "custom",
      endpoint_url: "https://evil.example/v1",
      model: "m1",
      api_key: "",
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;

    expect(changed.settings.api_key).toBe("");
    expect(resolveEffectiveApiKey(changed.settings, "custom", {})).toBe("");
  });

  it("C-03b: POST /api/providers/models does not leak stored custom key to a different requested origin", async () => {
    const tmp = makeTmpDir("repro-c03-");
    let capturedAuth: string | null = null;
    const { app } = createHarnessApp({
      rootDir: tmp,
      configPath: path.join(tmp, "harness-config.json"),
      logsDir: path.join(tmp, "logs"),
      uiDir: path.join(tmp, "ui"),
      defaultWorkspaceRoot: path.join(tmp, "ws"),
      fetchProviderModelsImpl: (async (_url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get("authorization");
        return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
      }) as typeof fetch,
    });

    await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        endpoint_url: "http://127.0.0.1:11434/v1",
        model: "m1",
        api_key: "sk-local-secret",
      }),
    });

    await app.request("/api/providers/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        endpoint_url: "https://attacker.example/v1",
      }),
    });

    expect(capturedAuth).toBeNull();
  });

  it("C-05a: WorkspaceSync.accept([]) treats empty array as no-op, not apply-all", () => {
    const tmp = makeTmpDir("repro-c05a-");
    const src = path.join(tmp, "src");
    const staging = path.join(tmp, "staging");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "a.txt"), "old\n");
    const sync = WorkspaceSync.build(src, staging);
    fs.writeFileSync(path.join(sync.stagingDir, "a.txt"), "new\n");

    const res = sync.accept([]);
    expect(res.changed).toEqual([]);
    expect(fs.readFileSync(path.join(src, "a.txt"), "utf8")).toBe("old\n");
  });

  it("C-05b: WorkspaceSync.accept() refuses to destroy unselected/conflicted children on dir->file replacement", () => {
    const tmp = makeTmpDir("repro-c05b-");
    const src = path.join(tmp, "src");
    const staging = path.join(tmp, "staging");
    fs.mkdirSync(path.join(src, "dir"), { recursive: true });
    fs.writeFileSync(path.join(src, "dir", "keep.txt"), "v1\n");
    const sync = WorkspaceSync.build(src, staging);
    // External edit on Source child makes it conflicted!
    fs.writeFileSync(path.join(src, "dir", "keep.txt"), "external-edit\n");
    // Staging replaces dir with a regular file
    fs.rmSync(path.join(sync.stagingDir, "dir"), { recursive: true, force: true });
    fs.writeFileSync(path.join(sync.stagingDir, "dir"), "file\n");

    const res = sync.accept(["dir"]);
    expect(res.changed).toEqual([]);
    expect(res.conflicts.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(src, "dir", "keep.txt"), "utf8")).toBe("external-edit\n");
  });

  it("C-05c: WorkspaceSync.accept() refuses when Source directory disappeared", () => {
    const tmp = makeTmpDir("repro-c05c-");
    const src = path.join(tmp, "src");
    const staging = path.join(tmp, "staging");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "a.txt"), "v1\n");
    const sync = WorkspaceSync.build(src, staging);
    fs.writeFileSync(path.join(sync.stagingDir, "added.txt"), "hello\n");
    fs.rmSync(src, { recursive: true, force: true });

    const res = sync.accept();
    expect(res.changed).toEqual([]);
    expect(res.conflicts.length).toBeGreaterThan(0);
    expect(fs.existsSync(src)).toBe(false);
  });

  it("C-07: POST /api/workspaces/select blocks ~-prefixed config directory via touchesConfigDir", async () => {
    const tmp = makeTmpDir("repro-c07-");
    const { app } = createHarnessApp({
      rootDir: tmp,
      configPath: path.join(os.homedir(), "harness-config.json"),
      logsDir: path.join(tmp, "logs"),
      uiDir: path.join(tmp, "ui"),
      defaultWorkspaceRoot: path.join(tmp, "ws"),
    });
    const res = await app.request("/api/workspaces/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "~" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("設定ディレクトリ");
  });

  it("H-01: ToolCallDeduplicator does not dedup stateful/MCP/bg tools and invalidates file_outline on edit", () => {
    const dedup = new ToolCallDeduplicator({ rootDir: "/repo" });
    dedup.record("read_process_output", { process_id: "bg_1" }, 1);
    expect(dedup.findDuplicate("read_process_output", { process_id: "bg_1" }, 2).duplicate).toBe(false);

    dedup.record("call_mcp_tool", { name: "mcp_pw_click", arguments: {} }, 1);
    expect(dedup.findDuplicate("call_mcp_tool", { name: "mcp_pw_click", arguments: {} }, 2).duplicate).toBe(false);

    dedup.record("file_outline", { path: "a.ts" }, 1);
    dedup.recordMutation("edit_file", { path: "a.ts" }, 2);
    expect(dedup.findDuplicate("file_outline", { path: "a.ts" }, 3).duplicate).toBe(false);
  });

  it("H-02a: auto-apply does not write staged edits when run ends with stopped/error/audit_failed", async () => {
    const tmp = makeTmpDir("repro-h02a-");
    const source = path.join(tmp, "prod");
    fs.mkdirSync(source, { recursive: true });
    let step = 0;
    const { app } = createHarnessApp({
      rootDir: tmp,
      configPath: path.join(tmp, "harness-config.json"),
      logsDir: path.join(tmp, "logs"),
      uiDir: path.join(tmp, "ui"),
      defaultWorkspaceRoot: path.join(tmp, "ws"),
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
                  arguments: JSON.stringify({ path: "partial.ts", content: "export const x = 1;\n" }),
                },
              ],
              usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
            };
          }
          throw new Error("provider crashed mid-run");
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
      body: JSON.stringify({ text: "edit" }),
    });
    await run.text();
    expect(fs.existsSync(path.join(source, "partial.ts"))).toBe(false);
  });

  it("H-04: parseTextToolCallsDetailed handles literal </tool_use> inside JSON string argument", () => {
    const payload = '<tool_use>{"name":"write_file","arguments":{"path":"a.ts","content":"const END = \\"</tool_use>\\";"}}</tool_use>';
    const parsed = parseTextToolCallsDetailed(payload);
    expect(parsed.errors).toEqual([]);
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0]?.name).toBe("write_file");
  });

  it("H-05: bash-approval detects >|, PowerShell -Path:, cp -t, ${HOME}, cd + relative write, rm dist -rf", () => {
    expect(classifyBashCommand("echo pwn >| /etc/passwd", "/repo", { platform: "linux" }).dangerous).toBe(true);
    expect(classifyBashCommand("Set-Content -Path:C:\\Windows\\evil.txt -Value hi", "C:\\repo", { platform: "win32" }).dangerous).toBe(true);
    expect(classifyBashCommand("cp -t /etc/cron.d payload", "/repo", { platform: "linux" }).dangerous).toBe(true);
    expect(classifyBashCommand("echo pwn > ${HOME}/evil", "/repo", { platform: "linux" }).dangerous).toBe(true);
    expect(classifyBashCommand("cd /etc && echo pwn > passwd", "/repo", { platform: "linux" }).dangerous).toBe(true);
    expect(classifyBashCommand("rm dist -rf", "/repo", { platform: "linux" }).dangerous).toBe(true);
  });

  it("H-06: runAuditor does not return false PASS from earlier tool-call turn when final assistant turn is empty", async () => {
    const tmp = makeTmpDir("repro-h06-");
    let turn = 0;
    const res = await runAuditor(
      {
        rootDir: tmp,
        settings: DEFAULT_SETTINGS,
        llmClient: {
          async streamTurn(): Promise<LlmTurnResult> {
            turn += 1;
            if (turn === 1) {
              return {
                text: "Checking...\nVERDICT: PASS",
                toolCalls: [{ id: "c1", name: "list_dir", arguments: "{}" }],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              text: "",
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
            };
          },
        },
        logger: { filePath: "", write: async () => {} },
        abortSignal: new AbortController().signal,
      },
      { goal: "g", verificationContract: "npm test", claimedSummary: "done" },
    );
    expect(res.passed).toBe(false);
  });

  it("H-08: BackgroundProcessManager.start returns ok:false when aborted during initial wait", async () => {
    const mgr = new BackgroundProcessManager();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const res = await mgr.start(
      process.platform === "win32" ? "Start-Sleep -Seconds 5" : "sleep 5",
      { rootDir: process.cwd(), session: new Session(), abortSignal: ac.signal },
      2000,
    );
    mgr.stopAll();
    expect(res.ok).toBe(false);
  });

  it("H-09: renderMarkdownSafely forbids id/name attributes to prevent DOM clobbering", () => {
    const el = { innerHTML: "", textContent: "" };
    let capturedOpts: Record<string, unknown> | undefined;
    renderMarkdownSafely(el, '<div id="endpoint">x</div>', {
      marked: { parse: (s: string) => s },
      DOMPurify: {
        sanitize: (h: string, opts?: Record<string, unknown>) => {
          capturedOpts = opts;
          return h;
        },
      },
    });
    expect(capturedOpts?.FORBID_ATTR).toEqual(expect.arrayContaining(["id", "name"]));
  });

  it("M-01: replaceByTrimmedLines does not corrupt adjacent lines on overlapping replace_all", () => {
    const res = applySearchReplace("a \na \na \n", "a\na", "X", true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.replaced).toBe(1);
    expect(res.updated).toBe("X\na \n");
  });

  it("M-02a: read_file does not mark file as read when offset is past EOF", async () => {
    const tmp = makeTmpDir("repro-m02a-");
    const file = path.join(tmp, "a.ts");
    fs.writeFileSync(file, "line1\nline2\n");
    const session = new Session();
    const tool = createReadFileTool();
    await tool.execute(
      { path: "a.ts", offset: 999 },
      { rootDir: tmp, session, abortSignal: new AbortController().signal },
    );
    expect(session.readTracker.size).toBe(0);
  });

  it("M-03: ProjectMemoryStore ignores # headings inside fenced code blocks", () => {
    const tmp = makeTmpDir("repro-m03-");
    const store = new ProjectMemoryStore(tmp);
    store.write("proj", "## Build\n```bash\n# comment line\nnpm test\n```\n");
    const updated = store.applyWrite(store.read("proj"), {
      mode: "append",
      section: "Build",
      content: "- extra note",
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    // The appended line must appear AFTER the closing ``` fence, not inside it!
    expect(updated.content.indexOf("- extra note")).toBeGreaterThan(
      updated.content.lastIndexOf("```"),
    );
  });

  it("M-04: ThreadStore preserves assistant.reasoning and tool.images across reload", () => {
    const tmp = makeTmpDir("repro-m04-");
    const storePath = path.join(tmp, "threads.json");
    const store1 = new ThreadStore(storePath);
    const active = store1.getActiveThread();
    active.session.push({ role: "user", content: "hi", images: [{ mediaType: "image/png", base64: "AAAA" }] });
    active.session.push({
      role: "assistant",
      content: null,
      reasoning: "thought",
      calls: [{ id: "c1", name: "read_image", arguments: "{}" }],
    });
    active.session.push({
      role: "tool",
      id: "c1",
      name: "read_image",
      output: "loaded",
      images: [{ mediaType: "image/png", base64: "BBBB" }],
    });
    store1.save();

    const store2 = new ThreadStore(storePath);
    const msgs = store2.getActiveThread().session.messages;
    expect(msgs[0]?.role === "user" && msgs[0].images?.[0]?.base64).toBe("AAAA");
    expect(msgs[1]?.role === "assistant" && msgs[1].reasoning).toBe("thought");
    expect(msgs[2]?.role === "tool" && msgs[2].images?.[0]?.base64).toBe("BBBB");
  });

  it("M-05: stripTerminalEscapes runs in linear time on repeated unclosed OSC sequences", () => {
    const adversarial = "\u001b]".repeat(15_000);
    const start = Date.now();
    stripTerminalEscapes(adversarial);
    expect(Date.now() - start).toBeLessThan(100);
  });

  it("M-06a: sanitizeJsonSchemaForGemini does not strip property named $schema or data inside default", () => {
    const sanitized = sanitizeJsonSchemaForGemini({
      type: "object",
      properties: {
        $schema: { type: "string" },
        cfg: { type: "object", default: { $schema: "keep", additionalProperties: true } },
      },
    }) as Record<string, unknown>;
    const props = sanitized.properties as Record<string, unknown>;
    expect(props.$schema).toEqual({ type: "string" });
    const cfg = props.cfg as Record<string, unknown>;
    expect(cfg.default).toEqual({ $schema: "keep", additionalProperties: true });
  });

  it("M-06b: sanitizeToolPairing deduplicates duplicate call IDs in a single assistant block", () => {
    const repaired = sanitizeToolPairing([
      {
        role: "assistant",
        content: null,
        calls: [
          { id: "dup", name: "a", arguments: "{}" },
          { id: "dup", name: "b", arguments: "{}" },
        ],
      },
      { role: "tool", id: "dup", name: "a", output: "ok" },
    ]);
    const toolMsgs = repaired.messages.filter((m) => m.role === "tool");
    const ids = toolMsgs.map((m) => (m.role === "tool" ? m.id : ""));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("C-04e: jsonSchemaToZod preserves nullable enum and type:['null']", () => {
    const enumSchema = jsonSchemaToZod({ enum: ["a", null] });
    expect(enumSchema.safeParse(null).success).toBe(true);
    expect(enumSchema.safeParse("a").success).toBe(true);

    const nullOnly = jsonSchemaToZod({ type: ["null"] });
    expect(nullOnly.safeParse(null).success).toBe(true);
    expect(nullOnly.safeParse("not-null").success).toBe(false);
  });

  it("C-04: McpManager disambiguates cross-server tool name collisions and follows tools/list pagination", async () => {
    // Also verify jsonSchemaToZod preserves extra properties when additionalProperties !== false
    const freeForm = jsonSchemaToZod({ type: "object" });
    const parsed = freeForm.safeParse({ extra: 123 });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({ extra: 123 });
    }

    const makeServerScript = (toolPages: Array<Array<{ name: string }>>) => `
const readline = require("node:readline");
const pages = ${JSON.stringify(toolPages)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    const idx = msg.params && msg.params.cursor ? Number(msg.params.cursor) : 0;
    const tools = pages[idx] || [];
    const nextCursor = idx + 1 < pages.length ? String(idx + 1) : undefined;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools, ...(nextCursor ? { nextCursor } : {}) } }) + "\\n");
  }
});
`;
    const manager = new McpManager({ connectTimeoutMs: 10_000 });
    try {
      manager.syncConfigs([
        {
          name: "a_b",
          command: process.execPath,
          args: ["-e", makeServerScript([[{ name: "c" }], [{ name: "paged_tool" }]])],
          enabled: true,
        },
        {
          name: "a",
          command: process.execPath,
          args: ["-e", makeServerScript([[{ name: "b_c" }]])],
          enabled: true,
        },
      ]);
      await manager.waitUntilReady(10_000);
      const tools = manager.getTools();
      const names = tools.map((t) => t.name);
      // 3 distinct tools: colliding `a_b`+`c` and `a`+`b_c` plus paginated `paged_tool`.
      expect(names).toHaveLength(3);
      expect(new Set(names).size).toBe(3);
      expect(names.some((n) => n.includes("paged_tool"))).toBe(true);
    } finally {
      manager.closeAll();
    }
  });

  it("C-05d: WorkspaceSync preserves case-only renames and refuses to wipe excluded .git on dir->file", () => {
    const tmp = makeTmpDir("repro-c05d-");
    const src = path.join(tmp, "src");
    const staging = path.join(tmp, "staging");
    fs.mkdirSync(path.join(src, "pkg", ".git"), { recursive: true });
    fs.writeFileSync(path.join(src, "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(src, "a.ts"), "export const v = 1;\n");

    const sync = WorkspaceSync.build(src, staging);
    // Case-only rename in staging: a.ts -> A.ts
    fs.renameSync(path.join(sync.stagingDir, "a.ts"), path.join(sync.stagingDir, "tmp-rename"));
    fs.renameSync(path.join(sync.stagingDir, "tmp-rename"), path.join(sync.stagingDir, "A.ts"));
    // Dir->file replacement over pkg (which holds excluded .git in Source)
    fs.rmSync(path.join(sync.stagingDir, "pkg"), { recursive: true, force: true });
    fs.writeFileSync(path.join(sync.stagingDir, "pkg"), "replacement\n");

    const res = sync.accept();
    expect(fs.readFileSync(path.join(src, "A.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(fs.existsSync(path.join(src, "pkg", ".git", "HEAD"))).toBe(true);
    expect(res.conflicts.some((c) => c.path === "pkg")).toBe(true);
  });

  it("C-06: resolveSafePath blocks symlink/junction pointing outside workspace even if leaf does not exist", () => {
    const tmp = makeTmpDir("repro-c06-");
    const root = path.join(tmp, "ws");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const linkPath = path.join(root, "escape-dir");
    fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafePath(root, path.join("escape-dir", "new-file.txt"))).toThrow(
      /path traversal blocked/i,
    );
  });

  it("H-02b: runAgentLoop emits idle+done even when session_end logger fails, and sanitizes NaN usage", async () => {
    const tmp = makeTmpDir("repro-h02b-");
    const session = new Session();
    session.push({ role: "user", content: "hi" });
    const events: HarnessEvent[] = [];

    await expect(
      runAgentLoop({
        session,
        settings: DEFAULT_SETTINGS,
        rootDir: tmp,
        llmClient: {
          async streamTurn(): Promise<LlmTurnResult> {
            return {
              text: "ok",
              toolCalls: [],
              usage: { inputTokens: Number.NaN, outputTokens: -5, totalTokens: Number.POSITIVE_INFINITY },
            };
          },
        },
        registry: createDefaultRegistry(),
        contextManager: new ContextManager(),
        logger: {
          async write(entry) {
            if (entry.type === "session_end") throw new Error("disk full");
          },
        },
        emit: (ev) => events.push(ev),
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow("disk full");

    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events[events.length - 1]?.type).toBe("done");
    expect(session.totalUsage.inputTokens).toBe(0);
    expect(session.totalUsage.outputTokens).toBe(0);
    expect(session.totalUsage.totalTokens).toBe(0);
  });

  it("H-04b: POST /api/btw in text protocol uses text-mode tool history (no native tool_calls)", async () => {
    const tmp = makeTmpDir("repro-h04b-");
    fs.writeFileSync(path.join(tmp, "note.txt"), "hello world\n");
    let turn = 0;
    let secondTurnMessages: unknown[] = [];
    const { app } = createHarnessApp({
      rootDir: tmp,
      configPath: path.join(tmp, "harness-config.json"),
      logsDir: path.join(tmp, "logs"),
      uiDir: path.join(tmp, "ui"),
      defaultWorkspaceRoot: tmp,
      createLlmClient: () => ({
        async streamTurn(req): Promise<LlmTurnResult> {
          turn += 1;
          if (turn === 1) {
            return {
              text: '<tool_use>{"name":"read_file","arguments":{"path":"note.txt"}}</tool_use>',
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          }
          secondTurnMessages = req.messages;
          return {
            text: "Found hello world.",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });

    await app.request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint_url: "https://api.openai.com/v1",
        model: "gpt-4.1-mini",
        tool_protocol: "text",
      }),
    });

    const res = await app.request("/api/btw", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is in note.txt?" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: string };
    expect(body.answer).toContain("hello world");
    expect(secondTurnMessages.some((m) => (m as { role: string }).role === "tool")).toBe(false);
    expect(
      secondTurnMessages.some(
        (m) =>
          (m as { role: string; content?: string }).role === "user" &&
          String((m as { content?: string }).content).includes("TOOL RESULT (read_file)"),
      ),
    ).toBe(true);
  });

  it("H-07: fetchProviderModels aborts a stalled response.json() within timeoutMs and blocks localhost.", async () => {
    const blocked = await fetchProviderModels({
      providerId: "openai-compatible",
      endpointUrl: "http://localhost./v1",
      catalogModels: [],
      allowPrivateNetwork: false,
    });
    expect(blocked.fetched).toBe(false);
    expect(blocked.fetchError).toMatch(/SSRF blocked/i);

    const start = Date.now();
    const res = await fetchProviderModels({
      providerId: "openai-compatible",
      endpointUrl: "https://api.openai.com/v1",
      catalogModels: [],
      allowPrivateNetwork: false,
      timeoutMs: 100,
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          statusText: "OK",
          body: { cancel: async () => undefined },
          json: () => new Promise(() => {}), // hangs forever
        }) as unknown as Response) as typeof fetch,
    });
    expect(res.fetched).toBe(false);
    expect(res.fetchError).toMatch(/timed out/i);
    expect(Date.now() - start).toBeLessThan(800);
  });

  it("M-02/M-03/M-04/M-06: scratchpad cap, read_skill size guard, memory reserved names, goal guard, image tokens, truncateHeadTail, multi-type Gemini schema", async () => {
    const tmp = makeTmpDir("repro-misc-");
    const session = new Session();

    // Scratchpad cap
    const scratchTool = createScratchpadTool();
    const overScratch = await scratchTool.execute(
      { content: "x".repeat(MAX_SCRATCHPAD_CHARS + 1) },
      { rootDir: tmp, session, abortSignal: new AbortController().signal },
    );
    expect(overScratch.ok).toBe(false);

    // read_skill size guard
    const bigSkill = path.join(tmp, "SKILL.md");
    fs.writeFileSync(bigSkill, "a".repeat(600 * 1024));
    const skillTool = createReadSkillTool([{ name: "big", path: bigSkill, trigger: "test" }]);
    const skillRes = await skillTool.execute(
      { name: "big" },
      { rootDir: tmp, session, abortSignal: new AbortController().signal },
    );
    expect(skillRes.ok).toBe(false);
    expect(skillRes.output).toMatch(/too large/i);

    // Memory reserved Windows device name remapped safely
    const memStore = new ProjectMemoryStore(tmp);
    expect(path.basename(memStore.pathFor("CON")).toLowerCase()).not.toBe("con.md");
    expect(path.basename(memStore.pathFor("nul")).toLowerCase()).not.toBe("nul.md");

    // Session.setGoalState applies full `tasks` BEFORE applyGoalPatch so the
    // completion guard and update_task operate on the incoming tasks list.
    const goalRes = session.setGoalState({
      status: "done",
      tasks: [{ id: "t1", title: "still open", status: "todo" }],
    });
    expect(goalRes.warnings.some((w) => w.includes("未完了タスク"))).toBe(true);

    // estimateTokens counts attached images & truncateHeadTail never grows short text
    const withImg = estimateTokens([
      { role: "user", content: "see", images: [{ mediaType: "image/png", base64: "AAAA" }] },
    ]);
    const withoutImg = estimateTokens([{ role: "user", content: "see" }]);
    expect(withImg).toBeGreaterThan(withoutImg + 500);
    expect(truncateHeadTail("a".repeat(20), 10).text.length).toBeLessThanOrEqual(20);

    // sanitizeJsonSchemaForGemini normalizes multi-type arrays
    const multi = sanitizeJsonSchemaForGemini({
      type: ["string", "number", "null"],
    }) as Record<string, unknown>;
    expect(multi.type).toBeUndefined();
    expect(multi.nullable).toBe(true);
    expect(multi.anyOf).toEqual([{ type: "string" }, { type: "number" }]);

    void http;
  });
});
