import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createFindFilesTool } from "../../src/tools/find-files.js";
import { createGrepSearchTool } from "../../src/tools/grep-search.js";

describe("find_files", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-find-"));
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(tmpDir, "src", "b.test.ts"), "it('x', () => {});\n");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# hi\n");
    fs.writeFileSync(
      path.join(tmpDir, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
    );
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

  it("matches a glob and reports paths relative to the root", async () => {
    const res = await createFindFilesTool().execute({ pattern: "**/*.ts" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/a.ts");
    expect(res.output).toContain("src/b.test.ts");
    expect(res.output).not.toContain("README.md");
  });

  it("skips node_modules and .git by default", async () => {
    const res = await createFindFilesTool().execute({ pattern: "**/*.js" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).not.toContain("node_modules");
  });

  it("supports plain substring matching when no glob is present", async () => {
    const res = await createFindFilesTool().execute({ pattern: "a.ts" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/a.ts");
    expect(res.output).not.toContain("b.test.ts");
  });

  it("caps the number of returned results", async () => {
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(tmpDir, "src", `f${i}.ts`), "x\n");
    }
    const res = await createFindFilesTool().execute(
      { pattern: "**/*.ts", limit: 5 },
      ctx(),
    );
    expect(res.ok).toBe(true);
    const lines = res.output.split("\n").filter((l) => l.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(6); // 5 matches + possible truncation note
  });

  it("searches a single file path instead of failing with ENOTDIR", async () => {
    const res = await createFindFilesTool().execute(
      { pattern: "**/*.ts", path: "src/a.ts" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/a.ts");
    expect(res.output).not.toContain("(no matches)");
  });

  it("stops immediately when the abort signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await createFindFilesTool().execute(
      { pattern: "**/*.ts" },
      { rootDir: tmpDir, session: new Session(), abortSignal: ac.signal },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toBe("(no matches)");
  });

  it("reports no matches cleanly", async () => {
    const res = await createFindFilesTool().execute(
      { pattern: "**/*.nope" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("(no matches)");
  });

  it("supports glob character classes and negation", async () => {
    fs.writeFileSync(path.join(tmpDir, "src", "c.ts"), "x\n");
    fs.writeFileSync(path.join(tmpDir, "src", "d.ts"), "x\n");

    const cls = await createFindFilesTool().execute(
      { pattern: "**/[ab].ts" },
      ctx(),
    );
    expect(cls.ok).toBe(true);
    expect(cls.output).toContain("src/a.ts");
    expect(cls.output).not.toContain("src/c.ts");

    const neg = await createFindFilesTool().execute(
      { pattern: "**/[!a].ts" },
      ctx(),
    );
    expect(neg.ok).toBe(true);
    expect(neg.output).not.toContain("src/a.ts");
    expect(neg.output).toContain("src/c.ts");
  });
});

describe("grep_search", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-grep-"));
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "src", "a.ts"),
      "const alpha = 1;\nconst beta = 2;\nconst alpha2 = 3;\n",
    );
    fs.writeFileSync(path.join(tmpDir, "src", "b.ts"), "no match here\n");
    fs.mkdirSync(path.join(tmpDir, "node_modules"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "node_modules", "skip.ts"),
      "const alpha = 9;\n",
    );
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

  it("returns file:line: content with line numbers", async () => {
    const res = await createGrepSearchTool().execute(
      { pattern: "alpha", path: "src" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/a.ts:1: const alpha = 1;");
    expect(res.output).toContain("src/a.ts:3: const alpha2 = 3;");
  });

  it("truncates very long matching lines to protect context", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "src", "long.txt"),
      `${"A".repeat(500)}needle\n`,
    );
    const res = await createGrepSearchTool().execute(
      { pattern: "needle", path: "src" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    const line = res.output
      .split("\n")
      .find((l) => l.includes("long.txt")) as string;
    expect(line).toContain("…");
    expect(line.length).toBeLessThan(400);
  });

  it("supports regular expressions", async () => {
    const res = await createGrepSearchTool().execute(
      { pattern: "beta\\s*=\\s*2", path: "src" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/a.ts:2:");
  });

  it("respects the match limit and notes truncation", async () => {
    const res = await createGrepSearchTool().execute(
      { pattern: "const", path: ".", limit: 2 },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("truncated");
  });

  it("skips node_modules and treats invalid regex as an error", async () => {
    const ok = await createGrepSearchTool().execute(
      { pattern: "alpha", path: "." },
      ctx(),
    );
    expect(ok.ok).toBe(true);
    expect(ok.output).not.toContain("node_modules");

    const bad = await createGrepSearchTool().execute(
      { pattern: "([unclosed", path: "src" },
      ctx(),
    );
    expect(bad.ok).toBe(false);
  });

  it("searches a single file path instead of returning (no matches)", async () => {
    const res = await createGrepSearchTool().execute(
      { pattern: "alpha", path: "src/a.ts" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/a.ts:1: const alpha = 1;");
    expect(res.output).toContain("src/a.ts:3: const alpha2 = 3;");
  });

  it("stops immediately when the abort signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await createGrepSearchTool().execute(
      { pattern: "alpha", path: "." },
      { rootDir: tmpDir, session: new Session(), abortSignal: ac.signal },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toBe("(no matches)");
  });

  it("reports no matches cleanly", async () => {
    const res = await createGrepSearchTool().execute(
      { pattern: "zzzz-not-present", path: "src" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("(no matches)");
  });

  it("matches ^ anchors on line 1 of a UTF-8 BOM file", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "src", "bom.ts"),
      "\uFEFFexport const first = 1;\nexport const second = 2;\n",
    );
    const res = await createGrepSearchTool().execute(
      { pattern: "^export", path: "src/bom.ts" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("src/bom.ts:1: export const first = 1;");
    expect(res.output).toContain("src/bom.ts:2: export const second = 2;");
  });
});
