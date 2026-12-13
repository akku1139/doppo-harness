import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { createRepoOverviewTool } from "../../src/tools/repo-overview.js";
import { createReadFilesTool } from "../../src/tools/read-files.js";

describe("repo_overview", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-overview-"));
    fs.mkdirSync(path.join(tmpDir, "src", "core"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "src", "core", "app.ts"),
      [
        "export interface Config { a: number }",
        "export type Kind = 'a' | 'b';",
        "export const routes = [];",
        "export function run() {}",
        "export class Server {}",
        "app.get('/health', handler);",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# title\n");
    fs.writeFileSync(
      path.join(tmpDir, "node_modules", "pkg", "index.js"),
      "export const hidden = 1;\n",
    );
    fs.writeFileSync(path.join(tmpDir, "dist", "bundle.js"), "export const d=1;\n");
    fs.writeFileSync(path.join(tmpDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ctx() {
    return {
      rootDir: tmpDir,
      session: new Session(),
      abortSignal: new AbortController().signal,
    };
  }

  it("returns a tree with line counts and key exports in one call", async () => {
    const res = await createRepoOverviewTool().execute({}, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/");
    expect(res.output).toContain("app.ts (6行)");
    expect(res.output).toContain("export interface Config");
    expect(res.output).toContain("export type Kind");
    expect(res.output).toContain("export function run");
    expect(res.output).toContain("export class Server");
    expect(res.output).toContain("route /health");
  });

  it("excludes node_modules, .git, and dist", async () => {
    const res = await createRepoOverviewTool().execute({}, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).not.toContain("node_modules");
    expect(res.output).not.toContain(".git");
    expect(res.output).not.toContain("dist/");
    expect(res.output).not.toContain("hidden");
  });

  it("limits traversal depth when max_depth is provided", async () => {
    // app.ts lives in src/core (two levels deep).
    const shallow = await createRepoOverviewTool().execute({ max_depth: 1 }, ctx());
    expect(shallow.ok).toBe(true);
    expect(shallow.output).toContain("README.md");
    expect(shallow.output).not.toContain("app.ts");

    const deeper = await createRepoOverviewTool().execute({ max_depth: 2 }, ctx());
    expect(deeper.output).toContain("src/");
    expect(deeper.output).toContain("app.ts");
  });

  it("counts lines without an off-by-one for a trailing newline", async () => {
    const res = await createRepoOverviewTool().execute({}, ctx());
    expect(res.ok).toBe(true);
    // README.md is written as "# title\n" -> exactly one line.
    expect(res.output).toContain("README.md (1行)");
  });

  it("is registered in the default registry", () => {
    const names = createDefaultRegistry()
      .list()
      .map((t) => t.name);
    expect(names).toContain("repo_overview");
    expect(names).toContain("read_files");
  });
});

describe("read_files", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-readfiles-"));
    session = new Session();
    fs.writeFileSync(path.join(tmpDir, "a.ts"), "const a = 1;\nconst b = 2;\n");
    fs.writeFileSync(path.join(tmpDir, "b.ts"), "export const c = 3;\n");
    fs.writeFileSync(
      path.join(tmpDir, "big.ts"),
      Array.from({ length: 50 }, (_, i) => `line${i + 1}`).join("\n"),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ctx() {
    return {
      rootDir: tmpDir,
      session,
      abortSignal: new AbortController().signal,
    };
  }

  it("reads multiple files with line numbers in a single response", async () => {
    const res = await createReadFilesTool().execute(
      { paths: ["a.ts", "b.ts"] },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("===== a.ts =====");
    expect(res.output).toContain("1 | const a = 1;");
    expect(res.output).toContain("2 | const b = 2;");
    expect(res.output).toContain("===== b.ts =====");
    expect(res.output).toContain("1 | export const c = 3;");
  });

  it("caps lines per file and points to offset/limit for more", async () => {
    const res = await createReadFilesTool().execute(
      { paths: ["big.ts"], max_lines_per_file: 5 },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("5 | line5");
    expect(res.output).not.toContain("6 | line6");
    expect(res.output).toContain("offset/limit");
  });

  it("reports per-file read errors without aborting the batch", async () => {
    const res = await createReadFilesTool().execute(
      { paths: ["a.ts", "missing.ts"] },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("1 | const a = 1;");
    expect(res.output).toContain("===== missing.ts =====");
    expect(res.output).toContain("ERROR");
  });

  it("marks each successfully read file for read-before-edit", async () => {
    const target = path.join(tmpDir, "a.ts");
    await createReadFilesTool().execute({ paths: ["a.ts"] }, ctx());
    expect(session.hasRead(normalize(target))).toBe(true);
  });

  it("does not mark files omitted due to MAX_TOTAL_CHARS overflow as read", async () => {
    const included = path.join(tmpDir, "huge1.ts");
    const omitted = path.join(tmpDir, "huge2.ts");
    fs.writeFileSync(included, "a".repeat(20_000), "utf8");
    fs.writeFileSync(omitted, "b".repeat(10_000), "utf8");

    const res = await createReadFilesTool().execute(
      { paths: ["huge1.ts", "huge2.ts"] },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("huge1.ts");
    expect(res.output).toContain("省略");
    expect(session.hasRead(normalize(included))).toBe(true);
    expect(session.hasRead(normalize(omitted))).toBe(false);
  });

  it("strips a leading UTF-8 BOM in bulk reads", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "bom.ts"),
      "\uFEFFexport const q = 1;\n",
      "utf8",
    );
    const res = await createReadFilesTool().execute(
      { paths: ["bom.ts"] },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("1 | export const q = 1;");
    expect(res.output).not.toContain("\uFEFF");
  });

  it("reports binary files without reading them into context", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "bin.dat"),
      Buffer.from([0x61, 0x00, 0x62]),
    );
    const res = await createReadFilesTool().execute(
      { paths: ["bin.dat"] },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("binary");
  });

  it("rejects files above the size limit", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "huge.ts"),
      Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
    );
    const res = await createReadFilesTool().execute(
      { paths: ["huge.ts"] },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("too large");
  });

  it("rejects more than 10 paths", async () => {
    const paths = Array.from({ length: 11 }, (_, i) => `f${i}.ts`);
    const reg = createDefaultRegistry();
    const res = await reg.execute("read_files", { paths }, ctx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("invalid arguments");
  });
});

function normalize(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
