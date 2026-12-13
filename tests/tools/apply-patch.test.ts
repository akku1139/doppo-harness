import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createApplyPatchTool } from "../../src/tools/apply-patch.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { normalizeFsPath } from "../../src/tools/safety/path-utils.js";

describe("apply_patch", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-patch-"));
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

  it("applies multiple hunks across multiple files in a single call", async () => {
    const a = path.join(tmpDir, "a.ts");
    const b = path.join(tmpDir, "b.ts");
    fs.writeFileSync(a, "export const x = 1;\nexport const y = 2;\n", "utf8");
    fs.writeFileSync(b, "export function f() { return 1; }\n", "utf8");
    seedRead(a);
    seedRead(b);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          { path: "a.ts", search: "x = 1", replace: "x = 10" },
          { path: "a.ts", search: "y = 2", replace: "y = 20" },
          { path: "b.ts", search: "return 1", replace: "return 42" },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(fs.readFileSync(a, "utf8")).toBe(
      "export const x = 10;\nexport const y = 20;\n",
    );
    expect(fs.readFileSync(b, "utf8")).toBe(
      "export function f() { return 42; }\n",
    );
    expect(res.output).toContain("patched");
    expect(fs.existsSync(path.join(tmpDir, ".harness-backups"))).toBe(true);
  });

  it("rejects files that have not been read (read-before-edit guard)", async () => {
    const a = path.join(tmpDir, "a.ts");
    const original = "export const x = 1;\n";
    fs.writeFileSync(a, original, "utf8");

    const res = await createApplyPatchTool().execute(
      { edits: [{ path: "a.ts", search: "x = 1", replace: "x = 2" }] },
      ctx(),
    );

    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/read_file/i);
    expect(fs.readFileSync(a, "utf8")).toBe(original);
  });

  it("preserves CRLF line endings", async () => {
    const a = path.join(tmpDir, "crlf.ts");
    fs.writeFileSync(a, "const a = 1;\r\nconst b = 2;\r\n", "utf8");
    seedRead(a);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          {
            path: "crlf.ts",
            search: "const a = 1;\nconst b = 2;",
            replace: "const a = 10;\nconst b = 20;",
          },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(fs.readFileSync(a, "utf8")).toBe(
      "const a = 10;\r\nconst b = 20;\r\n",
    );
  });

  it("rolls back every file when any resulting file has a syntax error", async () => {
    const good = path.join(tmpDir, "good.ts");
    const bad = path.join(tmpDir, "bad.ts");
    const originalGood = "export const ok = 1;\n";
    const originalBad = "export const n: number = 1;\n";
    fs.writeFileSync(good, originalGood, "utf8");
    fs.writeFileSync(bad, originalBad, "utf8");
    seedRead(good);
    seedRead(bad);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          { path: "good.ts", search: "ok = 1", replace: "ok = 2" },
          { path: "bad.ts", search: "= 1;", replace: "= ((;" },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/syntax check failed/i);
    // Neither file changed: the batch is all-or-nothing.
    expect(fs.readFileSync(good, "utf8")).toBe(originalGood);
    expect(fs.readFileSync(bad, "utf8")).toBe(originalBad);
  });

  it("fails the whole batch without writing when any hunk does not match", async () => {
    const a = path.join(tmpDir, "a.ts");
    const original = "export const x = 1;\n";
    fs.writeFileSync(a, original, "utf8");
    seedRead(a);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          { path: "a.ts", search: "x = 1", replace: "x = 2" },
          { path: "a.ts", search: "does not exist", replace: "zzz" },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(false);
    expect(fs.readFileSync(a, "utf8")).toBe(original);
  });

  it("attaches a nearest real-file snippet when a hunk does not match", async () => {
    const a = path.join(tmpDir, "nearest.ts");
    const original = "export const total = computeSum();\n";
    fs.writeFileSync(a, original, "utf8");
    seedRead(a);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          {
            path: "nearest.ts",
            search: "export const total = computeSumm();",
            replace: "export const total = 0;",
          },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(false);
    expect(res.output).toContain("L1: export const total = computeSum();");
    expect(res.output).toContain("no files were modified");
    expect(fs.readFileSync(a, "utf8")).toBe(original);
  });

  it("does not back up or rewrite a file when the hunks produce no change", async () => {
    const a = path.join(tmpDir, "a.ts");
    const original = "export const x = 1;\n";
    fs.writeFileSync(a, original, "utf8");
    seedRead(a);

    // search === replace: the hunk matches but the resulting content is identical.
    const res = await createApplyPatchTool().execute(
      { edits: [{ path: "a.ts", search: "x = 1", replace: "x = 1" }] },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(res.output).toContain("unchanged");
    // No pointless backup directory should be created for a no-op edit.
    expect(fs.existsSync(path.join(tmpDir, ".harness-backups"))).toBe(false);
    expect(fs.readFileSync(a, "utf8")).toBe(original);
  });

  it("only backs up files that actually change in a mixed batch", async () => {
    const changed = path.join(tmpDir, "changed.ts");
    const noop = path.join(tmpDir, "noop.ts");
    fs.writeFileSync(changed, "export const a = 1;\n", "utf8");
    fs.writeFileSync(noop, "export const b = 2;\n", "utf8");
    seedRead(changed);
    seedRead(noop);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          { path: "changed.ts", search: "a = 1", replace: "a = 9" },
          { path: "noop.ts", search: "b = 2", replace: "b = 2" },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(res.output).toContain("patched");
    expect(res.output).toContain("unchanged");
    const backupDir = path.join(tmpDir, ".harness-backups");
    const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
    // Exactly one backup (the changed file), none for the no-op file.
    expect(backups).toHaveLength(1);
    expect(backups[0]).toContain("changed");
  });

  it("applies several hunks to the same file sequentially", async () => {
    const a = path.join(tmpDir, "multi.ts");
    fs.writeFileSync(a, "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf8");
    seedRead(a);

    const res = await createApplyPatchTool().execute(
      {
        edits: [
          { path: "multi.ts", search: "a = 1", replace: "a = 10" },
          { path: "multi.ts", search: "b = 2", replace: "b = 20" },
          { path: "multi.ts", search: "c = 3", replace: "c = 30" },
        ],
      },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(fs.readFileSync(a, "utf8")).toBe(
      "const a = 10;\nconst b = 20;\nconst c = 30;\n",
    );
  });

  it("preserves the absence of a trailing newline", async () => {
    const a = path.join(tmpDir, "noeol.ts");
    fs.writeFileSync(a, "export const x = 1;", "utf8");
    seedRead(a);

    const res = await createApplyPatchTool().execute(
      { edits: [{ path: "noeol.ts", search: "x = 1", replace: "x = 2" }] },
      ctx(),
    );

    expect(res.ok).toBe(true);
    expect(fs.readFileSync(a, "utf8")).toBe("export const x = 2;");
  });

  it("is registered in the default registry", () => {
    const names = createDefaultRegistry()
      .list()
      .map((t) => t.name);
    expect(names).toContain("apply_patch");
  });
});
