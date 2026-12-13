import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createReadFileTool } from "../../src/tools/read-file.js";
import { createFindFilesTool } from "../../src/tools/find-files.js";
import { createGrepSearchTool } from "../../src/tools/grep-search.js";
import { createWriteFileTool } from "../../src/tools/write-file.js";
import { createEditFileTool } from "../../src/tools/edit-file.js";
import { resolveReadPath } from "../../src/tools/safety/read-paths.js";
import { ToolRegistry, type ToolContext } from "../../src/tools/registry.js";

describe("resolveReadPath (/add-dir read-only boundary)", () => {
  let tmpDir: string;
  let workspace: string;
  let refDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-readdir-"));
    workspace = path.join(tmpDir, "ws");
    refDir = path.join(tmpDir, "ref");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(workspace, "local.txt"), "local", "utf8");
    fs.writeFileSync(path.join(refDir, "external.txt"), "external secret", "utf8");
    fs.mkdirSync(path.join(refDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(refDir, "nested", "deep.txt"), "deep", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves inside the workspace root first", () => {
    const p = resolveReadPath(workspace, [refDir], "local.txt");
    expect(p).toBe(path.resolve(path.join(workspace, "local.txt")));
  });

  it("falls back to a registered extra directory", () => {
    const p = resolveReadPath(workspace, [refDir], "external.txt");
    expect(fs.existsSync(p)).toBe(true);
    // absolute form inside the extra dir works too
    const abs = resolveReadPath(workspace, [refDir], path.join(refDir, "nested", "deep.txt"));
    expect(abs).toBe(path.resolve(path.join(refDir, "nested", "deep.txt")));
  });

  it("blocks traversal out of an extra directory", () => {
    // Stays inside the workspace root after `..` → allowed, not an escape.
    const bounded = resolveReadPath(workspace, [refDir], path.join("..", "ws", "local.txt"));
    expect(fs.existsSync(bounded)).toBe(true);
    // Real escapes from every registered root must throw.
    expect(() =>
      resolveReadPath(workspace, [refDir], path.join(refDir, "..", "..", "elsewhere.txt")),
    ).toThrow();
    expect(() =>
      resolveReadPath(workspace, [refDir], path.join(workspace, "..", "elsewhere.txt")),
    ).toThrow();
  });

  it("errors with a helpful message when traversal is attempted everywhere", () => {
    expect(() =>
      resolveReadPath(workspace, [refDir], path.join("..", "outside.txt")),
    ).toThrow(/registered read-only dirs/);
  });
});

describe("read tools honour extra dirs; mutating tools never do", () => {
  let tmpDir: string;
  let workspace: string;
  let refDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-readdir2-"));
    workspace = path.join(tmpDir, "ws");
    refDir = path.join(tmpDir, "ref");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.join(refDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "local.txt"), "local", "utf8");
    fs.writeFileSync(path.join(refDir, "external.txt"), "external secret\nline2", "utf8");
    fs.writeFileSync(path.join(refDir, "nested", "deep.txt"), "deep", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ctxWithExtra(): ToolContext {
    const session = new Session();
    session.setExtraDirs([refDir]);
    return {
      rootDir: workspace,
      session,
      abortSignal: new AbortController().signal,
    };
  }

  it("read_file reads through a registered extra dir", async () => {
    const res = await createReadFileTool().execute({ path: "external.txt" }, ctxWithExtra());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("external secret");
  });

  it("find_files and grep_search search inside extra dirs", async () => {
    const find = await createFindFilesTool().execute(
      { pattern: "**/*.txt", path: refDir },
      ctxWithExtra(),
    );
    expect(find.output).toContain("external.txt");

    const grep = await createGrepSearchTool().execute(
      { pattern: "secret", path: refDir },
      ctxWithExtra(),
    );
    expect(grep.ok).toBe(true);
    expect(grep.output).toContain("external.txt:1");
  });

  it("read_file still errors for unregistered outside paths", async () => {
    const registry = new ToolRegistry();
    registry.register(createReadFileTool());
    // Absolute path outside every registered root → traversal is blocked.
    const abs = await registry.execute(
      "read_file",
      { path: path.join(refDir, "external.txt") },
      { rootDir: workspace, session: new Session(), abortSignal: new AbortController().signal },
    );
    expect(abs.ok).toBe(false);
    expect(abs.output).toContain("path traversal blocked");
    // Relative path that exists in a dir that is NOT registered → ENOENT.
    const missing = await registry.execute(
      "read_file",
      { path: "external.txt" },
      { rootDir: workspace, session: new Session(), abortSignal: new AbortController().signal },
    );
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain("ERROR:");
  });

  it("write_file cannot write into an extra dir even when it is registered", async () => {
    const registry = new ToolRegistry();
    registry.register(createWriteFileTool());
    const res = await registry.execute(
      "write_file",
      { path: path.join(refDir, "hacked.txt"), content: "boom" },
      ctxWithExtra(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("traversal blocked");
    expect(fs.existsSync(path.join(refDir, "hacked.txt"))).toBe(false);
  });

  it("edit_file cannot edit files inside an extra dir", async () => {
    const registry = new ToolRegistry();
    registry.register(createEditFileTool());
    const res = await registry.execute(
      "edit_file",
      { path: path.join(refDir, "external.txt"), old_string: "external", new_string: "tampered" },
      ctxWithExtra(),
    );
    expect(res.ok).toBe(false);
    expect(fs.readFileSync(path.join(refDir, "external.txt"), "utf8")).toContain("external secret");
  });
});
