import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createEditFileTool } from "../../src/tools/edit-file.js";
import { createWriteFileTool } from "../../src/tools/write-file.js";
import { normalizeFsPath } from "../../src/tools/safety/path-utils.js";
import { countOccurrences } from "../../src/tools/safety/search-replace.js";

describe("edit_file & write_file safety", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-edit-"));
    session = new Session();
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

  function seedRead(filePath: string) {
    session.markRead(normalizeFsPath(filePath));
  }

  it("performs search_replace and creates backup", async () => {
    const target = path.join(tmpDir, "sample.ts");
    fs.writeFileSync(target, "export const x = 1;\n", "utf8");
    seedRead(target);

    const tool = createEditFileTool();
    const res = await tool.execute(
      { path: "sample.ts", search: "x = 1", replace: "x = 42" },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("export const x = 42;\n");

    const backupDir = path.join(tmpDir, ".harness-backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.readdirSync(backupDir).length).toBeGreaterThan(0);
  });

  it("rejects editing a file that has not been read in this session", async () => {
    const target = path.join(tmpDir, "unread.ts");
    const original = "export const x = 1;\n";
    fs.writeFileSync(target, original, "utf8");

    const res = await createEditFileTool().execute(
      { path: "unread.ts", search: "x = 1", replace: "x = 2" },
      ctx(),
    );

    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/read_file/i);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("preserves CRLF line endings after an edit", async () => {
    const target = path.join(tmpDir, "crlf.ts");
    fs.writeFileSync(target, "const a = 1;\r\nconst b = 2;\r\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "crlf.ts",
        search: "const a = 1;\nconst b = 2;",
        replace: "const a = 10;\nconst b = 20;",
      },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(
      "const a = 10;\r\nconst b = 20;\r\n",
    );
  });

  it("falls back to trailing-whitespace-insensitive matching", async () => {
    const target = path.join(tmpDir, "ws.ts");
    fs.writeFileSync(target, "const a = 1;   \nconst b = 2;\t\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "ws.ts",
        search: "const a = 1;\nconst b = 2;",
        replace: "const a = 9;\nconst b = 9;",
      },
      ctx(),
    );

    expect(res.ok).toBe(true);
    const out = fs.readFileSync(target, "utf8");
    expect(out).toContain("const a = 9;");
    expect(out).toContain("const b = 9;");
  });

  it("rejects ambiguous matches unless replace_all is true", async () => {
    const target = path.join(tmpDir, "dup.ts");
    const original = "const a = 1;\nconst b = 1;\n";
    fs.writeFileSync(target, original, "utf8");
    seedRead(target);

    const tool = createEditFileTool();
    const failRes = await tool.execute(
      { path: "dup.ts", search: "= 1", replace: "= 2" },
      ctx(),
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.output).toContain("複数箇所");
    expect(fs.readFileSync(target, "utf8")).toBe(original);

    const okRes = await tool.execute(
      { path: "dup.ts", search: "= 1", replace: "= 2", replace_all: true },
      ctx(),
    );
    expect(okRes.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("const a = 2;\nconst b = 2;\n");
  });

  it("rejects a multi-line block that matches more than once", async () => {
    const target = path.join(tmpDir, "block.txt");
    fs.writeFileSync(target, "foo\nbar\nfoo\nbar\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      { path: "block.txt", search: "foo\nbar", replace: "baz" },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("複数箇所");
  });

  it("returns similar-line hints when the search text is absent", async () => {
    const target = path.join(tmpDir, "hint.txt");
    fs.writeFileSync(target, "const total = computeSum();\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "hint.txt",
        search: "const total = computeSumm();",
        replace: "x",
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("近い行");
    expect(res.output).toContain("1 | const total = computeSum();");
  });

  it("reports whitespace/indent-only differences with real line numbers", async () => {
    const target = path.join(tmpDir, "indent.ts");
    const original =
      "function f() {\n    const a = 1;\n    const b = 2;\n}\n";
    fs.writeFileSync(target, original, "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "indent.ts",
        search: "function f() {\nconst a = 1;\nconst b = 2;\n}",
        replace: "function f() {\n  const a = 10;\n  const b = 20;\n}",
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("空白・インデントの差異");
    expect(res.output).toContain("L2:     const a = 1;");
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("lists the matching line numbers when a search matches more than once", async () => {
    const target = path.join(tmpDir, "dup-lines.ts");
    const original =
      "const x = 1;\nconst y = 2;\nconst z = 3;\nconst x = 1;\n";
    fs.writeFileSync(target, original, "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      { path: "dup-lines.ts", search: "const x = 1;", replace: "const x = 9;" },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("複数箇所");
    expect(res.output).toContain("L1");
    expect(res.output).toContain("L4");
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("rolls back automatically when syntax check fails for .json or .ts", async () => {
    const jsonFile = path.join(tmpDir, "data.json");
    const originalJson = '{"ok": true}\n';
    fs.writeFileSync(jsonFile, originalJson, "utf8");
    seedRead(jsonFile);

    const editTool = createEditFileTool();
    const jsonRes = await editTool.execute(
      { path: "data.json", search: "true", replace: "{broken" },
      ctx(),
    );
    expect(jsonRes.ok).toBe(false);
    expect(jsonRes.output).toContain("rolled back");
    expect(fs.readFileSync(jsonFile, "utf8")).toBe(originalJson);

    const tsFile = path.join(tmpDir, "bad.ts");
    const originalTs = "export const n: number = 1;\n";
    fs.writeFileSync(tsFile, originalTs, "utf8");
    seedRead(tsFile);

    const tsRes = await editTool.execute(
      { path: "bad.ts", search: "= 1;", replace: "= ((;" },
      ctx(),
    );
    expect(tsRes.ok).toBe(false);
    expect(tsRes.output).toContain("rolled back");
    expect(fs.readFileSync(tsFile, "utf8")).toBe(originalTs);
  });

  it("does not leave a backup file when an edit fails the syntax check", async () => {
    const target = path.join(tmpDir, "bad-no-backup.ts");
    fs.writeFileSync(target, "export const n: number = 1;\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      { path: "bad-no-backup.ts", search: "= 1;", replace: "= ((;" },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("rolled back");
    expect(fs.existsSync(path.join(tmpDir, ".harness-backups"))).toBe(false);
  });

  it("write_file validates before creating parent directories", async () => {
    const res = await createWriteFileTool().execute(
      { path: "fresh/bad.ts", content: "export const x = ((;" },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("rolled back");
    expect(fs.existsSync(path.join(tmpDir, "fresh"))).toBe(false);
  });

  it("treats $&, $1 and $$ in the replacement as literal text", async () => {
    const target = path.join(tmpDir, "dollar.txt");
    fs.writeFileSync(target, "value is 1\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      { path: "dollar.txt", search: "1", replace: "$& $1 $$ $` $" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("value is $& $1 $$ $` $\n");
  });

  it("treats an empty search needle as zero occurrences (no infinite loop)", () => {
    expect(countOccurrences("abcabc", "")).toBe(0);
  });

  it("skips syntax check for unsupported extensions like .txt", async () => {
    const txtFile = path.join(tmpDir, "note.txt");
    fs.writeFileSync(txtFile, "hello world", "utf8");
    seedRead(txtFile);

    const editTool = createEditFileTool();
    const res = await editTool.execute(
      { path: "note.txt", search: "world", replace: "{{{unclosed" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(txtFile, "utf8")).toBe("hello {{{unclosed");
  });

  it("disambiguates identical blocks with start_line and end_line", async () => {
    const target = path.join(tmpDir, "ranged.txt");
    fs.writeFileSync(target, "foo\nbar\nfoo\nbar\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "ranged.txt",
        search: "foo\nbar",
        replace: "baz",
        start_line: 3,
        end_line: 4,
      },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("foo\nbar\nbaz\n");
  });

  it("preserves CRLF line endings with a line-range edit", async () => {
    const target = path.join(tmpDir, "ranged-crlf.txt");
    fs.writeFileSync(target, "foo\r\nbar\r\nfoo\r\nbar\r\n", "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "ranged-crlf.txt",
        search: "foo\nbar",
        replace: "baz",
        start_line: 3,
        end_line: 4,
      },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("foo\r\nbar\r\nbaz\r\n");
  });

  it("supports start_line only", async () => {
    const target = path.join(tmpDir, "start-only.txt");
    fs.writeFileSync(
      target,
      "const x = 1;\nconst x = 1;\nconst y = 2;\n",
      "utf8",
    );
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "start-only.txt",
        search: "const x = 1;",
        replace: "const x = 2;",
        start_line: 2,
      },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(
      "const x = 1;\nconst x = 2;\nconst y = 2;\n",
    );
  });

  it("supports end_line only", async () => {
    const target = path.join(tmpDir, "end-only.txt");
    fs.writeFileSync(
      target,
      "const x = 1;\nconst x = 1;\nconst y = 2;\n",
      "utf8",
    );
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "end-only.txt",
        search: "const x = 1;",
        replace: "const x = 2;",
        end_line: 1,
      },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(
      "const x = 2;\nconst x = 1;\nconst y = 2;\n",
    );
  });

  it("rejects an invalid line range where start_line > end_line", async () => {
    const target = path.join(tmpDir, "bad-range.txt");
    const original = "a\nb\nc\nd\n";
    fs.writeFileSync(target, original, "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "bad-range.txt",
        search: "b",
        replace: "B",
        start_line: 4,
        end_line: 2,
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain(
      "ERROR: invalid line range: start_line (4) > end_line (2)",
    );
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("rejects a start_line past the end of the file", async () => {
    const target = path.join(tmpDir, "past-end.txt");
    const original = "a\nb\nc";
    fs.writeFileSync(target, original, "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "past-end.txt",
        search: "a",
        replace: "A",
        start_line: 10,
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain(
      "ERROR: start_line (10) is past the end of file (3 lines)",
    );
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("returns a nearest-match snippet from the file when not found in range", async () => {
    const target = path.join(tmpDir, "ranged-missing.txt");
    fs.writeFileSync(
      target,
      "const total = computeSum();\nconst other = 1;\n",
      "utf8",
    );
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "ranged-missing.txt",
        search: "const total = computeSumm();",
        replace: "x",
        start_line: 2,
        end_line: 2,
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("L2-L2");
    expect(res.output).toContain("L1: const total = computeSum();");
  });

  it("reports offset line numbers for multiple matches inside a range", async () => {
    const target = path.join(tmpDir, "ranged-dup.txt");
    const original = "dup\ndup\ndup\n";
    fs.writeFileSync(target, original, "utf8");
    seedRead(target);

    const res = await createEditFileTool().execute(
      {
        path: "ranged-dup.txt",
        search: "dup",
        replace: "DUP",
        start_line: 2,
        end_line: 3,
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("複数箇所");
    expect(res.output).toContain("一致した行: L2, L3");
    expect(res.output).not.toContain("一致した行: L1");
    expect(res.output).toContain("start_line / end_line");
    expect(fs.readFileSync(target, "utf8")).toBe(original);
  });

  it("write_file creates parent dirs and rolls back existing file on syntax error", async () => {
    const writeTool = createWriteFileTool();
    const newRes = await writeTool.execute(
      { path: "nested/dir/cfg.json", content: '{"a": 1}\n' },
      ctx(),
    );
    expect(newRes.ok).toBe(true);

    const badRes = await writeTool.execute(
      { path: "nested/dir/cfg.json", content: "{bad json" },
      ctx(),
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.output).toContain("rolled back");
    expect(
      fs.readFileSync(path.join(tmpDir, "nested/dir/cfg.json"), "utf8"),
    ).toBe('{"a": 1}\n');
  });
});
