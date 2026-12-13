import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Session } from "../../src/core/session.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { ToolRegistry } from "../../src/tools/registry.js";

describe("ToolRegistry and builtin tools", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-tools-"));
    session = new Session();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // a terminating PowerShell child can briefly lock the throwaway temp dir
    }
  });

  function ctx() {
    return {
      rootDir: tmpDir,
      session,
      abortSignal: new AbortController().signal,
    };
  }

  it("rejects unknown tools and invalid arguments", async () => {
    const reg = createDefaultRegistry();
    const unknown = await reg.execute("nope", {}, ctx());
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain("unknown tool");

    const badArgs = await reg.execute("read_file", { path: 123 }, ctx());
    expect(badArgs.ok).toBe(false);
    expect(badArgs.output).toContain("invalid arguments");
  });

  it("reads files and lists directories", async () => {
    const reg = createDefaultRegistry();
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "hello", "utf8");
    fs.mkdirSync(path.join(tmpDir, "a_dir"));

    const listRes = await reg.execute("list_dir", { path: "." }, ctx());
    expect(listRes.ok).toBe(true);
    expect(listRes.output).toContain("a_dir");
    expect(listRes.output).toContain("b.txt");

    const readRes = await reg.execute("read_file", { path: "b.txt" }, ctx());
    expect(readRes.ok).toBe(true);
    expect(readRes.output).toContain("1 | hello");
  });

  it("updates session scratchpad", async () => {
    const reg = createDefaultRegistry();
    const res = await reg.execute(
      "update_scratchpad",
      { content: "作業メモテスト" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(session.scratchpad).toBe("作業メモテスト");
  });

  it("sanitizes tool JSON schemas for Gemini on request", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "demo",
      description: "demo tool",
      inputSchema: z.object({
        q: z.string().nullable(),
        nested: z.object({ id: z.number() }),
      }),
      async execute() {
        return { ok: true, output: "ok" };
      },
    });

    const raw = (await reg.toJsonSchemas()) as Array<{
      function: { parameters: Record<string, unknown> };
    }>;
    expect(raw[0]?.function.parameters.$schema).toBeDefined();
    expect(raw[0]?.function.parameters.additionalProperties).toBe(false);

    const sanitized = (await reg.toJsonSchemas({
      sanitizeForGemini: true,
    })) as Array<{
      function: {
        parameters: {
          $schema?: unknown;
          additionalProperties?: unknown;
          properties: Record<string, unknown>;
        };
      };
    }>;
    const params = sanitized[0]!.function.parameters;
    expect(params.$schema).toBeUndefined();
    expect(params.additionalProperties).toBeUndefined();
    expect(params.properties.q).toEqual({ type: "string", nullable: true });
    expect(
      (params.properties.nested as { additionalProperties?: unknown })
        .additionalProperties,
    ).toBeUndefined();

    const tools = await reg.prepareAiSdkTools(ctx(), {
      sanitizeForGemini: true,
    });
    expect(Object.keys(tools)).toEqual(["demo"]);
  });

  it("executes PowerShell commands via bash tool", async () => {
    const reg = createDefaultRegistry();
    const okRes = await reg.execute(
      "bash",
      { command: "Write-Output 'hello-ps'" },
      ctx(),
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.output).toContain("hello-ps");

    const failRes = await reg.execute(
      "bash",
      { command: "exit 2" },
      ctx(),
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.output).toContain("exit code");
  }, 20_000);
});
