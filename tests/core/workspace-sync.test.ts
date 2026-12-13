import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_DIFF_FILE_BYTES,
  WorkspaceSync,
  computeProjectId,
  createUnifiedDiff,
  safeRemoveTree,
  sha256File,
} from "../../src/core/workspace-sync.js";

function write(root: string, rel: string, content: string) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

/** Creates a directory link (junction on Windows) or returns false if blocked. */
function tryDirLink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    return true;
  } catch {
    try {
      fs.symlinkSync(target, link, "dir");
      return true;
    } catch {
      return false;
    }
  }
}

describe("workspace-sync", () => {
  let tmpDir: string;
  let sourceDir: string;
  let stagingRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-sync-"));
    sourceDir = path.join(tmpDir, "source");
    stagingRoot = path.join(tmpDir, "doppo-workspace");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(stagingRoot, { recursive: true });

    write(sourceDir, "src/app.ts", "export const a = 1;\n");
    write(sourceDir, "README.md", "# hi\n");
    write(sourceDir, ".git/config", "[core]\n");
    write(sourceDir, "dist/bundle.js", "// built\n");
    write(sourceDir, "logs/run.log", "noise\n");
    write(sourceDir, ".harness-backups/x.bak", "bak\n");
    write(sourceDir, "node_modules/pkg/index.js", "module.exports = 1;\n");
  });

  afterEach(() => {
    safeRemoveTree(stagingRoot);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("copies source into staging while excluding build/cache dirs", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    expect(path.basename(sync.stagingDir)).toBe(computeProjectId(sourceDir));

    expect(fs.readFileSync(path.join(sync.stagingDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 1;\n",
    );
    expect(fs.existsSync(path.join(sync.stagingDir, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(sync.stagingDir, ".git"))).toBe(false);
    expect(fs.existsSync(path.join(sync.stagingDir, "dist"))).toBe(false);
    expect(fs.existsSync(path.join(sync.stagingDir, "logs"))).toBe(false);
    expect(fs.existsSync(path.join(sync.stagingDir, ".harness-backups"))).toBe(false);
    // Source is untouched.
    expect(fs.existsSync(path.join(sourceDir, "src/app.ts"))).toBe(true);
  });

  it("links node_modules with a symlink/junction instead of copying it", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    const nm = path.join(sync.stagingDir, "node_modules");
    expect(fs.lstatSync(nm).isSymbolicLink()).toBe(true);
    // Reading through the link works, so npm test / tsc run in staging.
    expect(fs.readFileSync(path.join(nm, "pkg/index.js"), "utf8")).toBe(
      "module.exports = 1;\n",
    );
    // It is excluded from the baseline / diff.
    expect(sync.getBaseline()["node_modules/pkg/index.js"]).toBeUndefined();
  });

  it("computes added / modified / deleted pending changes with a unified diff", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "export const a = 2;\n");
    write(sync.stagingDir, "src/new.ts", "export const n = 1;\n");
    fs.rmSync(path.join(sync.stagingDir, "README.md"));

    const changes = sync.getChanges();
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c]));
    expect(byPath["src/app.ts"]?.status).toBe("modified");
    expect(byPath["src/app.ts"]?.diff).toContain("-export const a = 1;");
    expect(byPath["src/app.ts"]?.diff).toContain("+export const a = 2;");
    expect(byPath["src/new.ts"]?.status).toBe("added");
    expect(byPath["README.md"]?.status).toBe("deleted");
    expect(changes.every((c) => !c.path.startsWith("node_modules"))).toBe(true);
  });

  it("accept applies staging changes to source and clears pending changes", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "export const a = 2;\n");
    write(sync.stagingDir, "src/new.ts", "export const n = 1;\n");
    fs.rmSync(path.join(sync.stagingDir, "README.md"));

    const res = sync.accept();
    expect(res.conflicts).toHaveLength(0);
    expect(res.changed.sort()).toEqual(["README.md", "src/app.ts", "src/new.ts"]);

    expect(fs.readFileSync(path.join(sourceDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );
    expect(fs.readFileSync(path.join(sourceDir, "src/new.ts"), "utf8")).toBe(
      "export const n = 1;\n",
    );
    expect(fs.existsSync(path.join(sourceDir, "README.md"))).toBe(false);
    expect(sync.getChanges()).toHaveLength(0);
  });

  it("reject reverts staging edits back to the source content", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "export const a = 99;\n");

    const res = sync.reject();
    expect(res.changed).toContain("src/app.ts");
    expect(fs.readFileSync(path.join(sync.stagingDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 1;\n",
    );
    expect(sync.getChanges()).toHaveLength(0);
  });

  it("flags a conflict when source changed externally after sync", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    // User edits production directly...
    write(sourceDir, "src/app.ts", "export const a = 100; // user edit\n");
    // ...while the agent edits its staging copy.
    write(sync.stagingDir, "src/app.ts", "export const a = 200; // agent edit\n");

    const changes = sync.getChanges();
    const target = changes.find((c) => c.path === "src/app.ts");
    expect(target?.conflict).toBe(true);

    const res = sync.accept();
    expect(res.changed).not.toContain("src/app.ts");
    expect(res.conflicts.map((c) => c.path)).toContain("src/app.ts");
    // Source keeps the user's edit — no silent overwrite.
    expect(fs.readFileSync(path.join(sourceDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 100; // user edit\n",
    );
  });

  it("resync rebuilds staging from source and preserves the node_modules link", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "dirty staging\n");
    write(sourceDir, "src/app.ts", "source v2\n");

    sync.resync();

    expect(fs.readFileSync(path.join(sync.stagingDir, "src/app.ts"), "utf8")).toBe(
      "source v2\n",
    );
    expect(sync.getChanges()).toHaveLength(0);
    expect(fs.readFileSync(path.join(sync.stagingDir, "node_modules/pkg/index.js"), "utf8")).toBe(
      "module.exports = 1;\n",
    );
    // The real node_modules was never removed by the staging wipe.
    expect(fs.existsSync(path.join(sourceDir, "node_modules/pkg/index.js"))).toBe(true);
  });

  it("records a baseline that matches the staging copy", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    const base = sync.getBaseline();
    expect(base["src/app.ts"]).toBe(
      sha256File(path.join(sync.stagingDir, "src/app.ts")),
    );
    // The staging marker and linked node_modules are not part of the baseline.
    expect(base[".doppo-staging"]).toBeUndefined();
    expect(base["node_modules/pkg/index.js"]).toBeUndefined();
  });

  it("refuses to accept a change that would write through a source symlink/junction", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-sync-out-"));
    const junction = path.join(sourceDir, "newdir");
    try {
      if (!tryDirLink(outsideDir, junction)) return;
      write(sync.stagingDir, "newdir/file.ts", "export const evil = 1;\n");

      const res = sync.accept(["newdir/file.ts"]);
      expect(res.changed).not.toContain("newdir/file.ts");
      expect(res.conflicts.map((c) => c.path)).toContain("newdir/file.ts");
      // Nothing leaked to the junction target.
      expect(fs.existsSync(path.join(outsideDir, "file.ts"))).toBe(false);
    } finally {
      try {
        fs.unlinkSync(junction);
      } catch {
        // ignore
      }
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("refuses to reject a change that would write through a staging symlink/junction", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-sync-out-"));
    const junction = path.join(sync.stagingDir, "restored");
    try {
      write(sourceDir, "restored/file.ts", "export const ok = 1;\n");
      if (!tryDirLink(outsideDir, junction)) return;

      const res = sync.reject(["restored/file.ts"]);
      expect(res.changed).not.toContain("restored/file.ts");
      expect(res.conflicts.map((c) => c.path)).toContain("restored/file.ts");
      expect(fs.existsSync(path.join(outsideDir, "file.ts"))).toBe(false);
    } finally {
      try {
        fs.unlinkSync(junction);
      } catch {
        // ignore
      }
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("updates the baseline on reject so resolved conflicts are not re-flagged", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    // User edits production directly...
    write(sourceDir, "src/app.ts", "export const a = 100; // user edit\n");
    // ...while the agent edits its staging copy.
    write(sync.stagingDir, "src/app.ts", "export const a = 200; // agent edit\n");
    expect(sync.getChanges().find((c) => c.path === "src/app.ts")?.conflict).toBe(
      true,
    );

    const rej = sync.reject(["src/app.ts"]);
    expect(rej.changed).toContain("src/app.ts");
    expect(fs.readFileSync(path.join(sync.stagingDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 100; // user edit\n",
    );

    // A fresh agent edit on top of the (now reconciled) source is not a conflict.
    write(sync.stagingDir, "src/app.ts", "export const a = 300; // agent v2\n");
    const target = sync.getChanges().find((c) => c.path === "src/app.ts");
    expect(target?.conflict).toBe(false);

    const acc = sync.accept(["src/app.ts"]);
    expect(acc.changed).toContain("src/app.ts");
    expect(fs.readFileSync(path.join(sourceDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 300; // agent v2\n",
    );
  });

  it("refuses to accept when the staging copy is missing (would wipe source)", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    safeRemoveTree(sync.stagingDir);

    const res = sync.accept();
    expect(res.changed).toEqual([]);
    expect(res.conflicts.length).toBeGreaterThan(0);
    // Source content survives intact.
    expect(fs.readFileSync(path.join(sourceDir, "src/app.ts"), "utf8")).toBe(
      "export const a = 1;\n",
    );
  });

  it("does not wipe staging on resync when the source directory is gone", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "agent work\n");
    fs.rmSync(sourceDir, { recursive: true, force: true });

    sync.resync();

    expect(fs.readFileSync(path.join(sync.stagingDir, "src/app.ts"), "utf8")).toBe(
      "agent work\n",
    );
  });

  it("refuses to reject when the source directory is gone (would wipe staging)", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "agent work\n");
    fs.rmSync(sourceDir, { recursive: true, force: true });

    const res = sync.reject();
    expect(res.changed).toEqual([]);
    expect(res.conflicts.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(sync.stagingDir, "src/app.ts"), "utf8")).toBe(
      "agent work\n",
    );
  });

  it("does not touch source during build / edit / getChanges", () => {
    const before = fs.readFileSync(path.join(sourceDir, "src/app.ts"), "utf8");
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "agent change\n");
    sync.getChanges();
    expect(fs.readFileSync(path.join(sourceDir, "src/app.ts"), "utf8")).toBe(before);
  });

  it("returns the change list without computing diffs when asked", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "src/app.ts", "export const a = 2;\n");
    write(sync.stagingDir, "src/new.ts", "export const n = 1;\n");

    const changes = sync.getChanges({ includeDiff: false });
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c]));
    expect(byPath["src/app.ts"]?.status).toBe("modified");
    expect(byPath["src/new.ts"]?.status).toBe("added");
    // No bodies are read, so no diff or binary flag is produced.
    expect(changes.every((c) => c.diff === null)).toBe(true);
    expect(changes.every((c) => c.binary === false)).toBe(true);
  });

  it("treats a file larger than the diff cap as binary instead of reading it", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    write(sync.stagingDir, "big.txt", "a".repeat(MAX_DIFF_FILE_BYTES + 1));

    const target = sync.getChanges().find((c) => c.path === "big.txt");
    expect(target?.status).toBe("added");
    expect(target?.binary).toBe(true);
    expect(target?.diff).toBeNull();
  });

  it("removes read-only files when wiping a tree", () => {
    const dir = path.join(tmpDir, "readonly-tree");
    fs.mkdirSync(dir, { recursive: true });
    const locked = path.join(dir, "locked.txt");
    fs.writeFileSync(locked, "x", "utf8");
    fs.chmodSync(locked, 0o444);

    safeRemoveTree(dir);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("excludes build/cache directories regardless of name casing", () => {
    write(sourceDir, "BUILD/app.js", "built\n");
    write(sourceDir, "Node_Modules/pkg/index.js", "module.exports = 2;\n");

    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    expect(fs.existsSync(path.join(sync.stagingDir, "BUILD"))).toBe(false);
    // Upper-case node_modules is linked, not recursively copied.
    const nm = path.join(sync.stagingDir, "Node_Modules");
    expect(fs.lstatSync(nm).isSymbolicLink()).toBe(true);
  });

  it("prunes empty parent directories after accepting a nested deletion", () => {
    write(sourceDir, "deep/nested/file.txt", "gone\n");
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    fs.rmSync(path.join(sync.stagingDir, "deep/nested/file.txt"));

    const res = sync.accept(["deep/nested/file.txt"]);
    expect(res.conflicts).toHaveLength(0);
    expect(fs.existsSync(path.join(sourceDir, "deep/nested/file.txt"))).toBe(false);
    // The now-empty directories must not linger in Source.
    expect(fs.existsSync(path.join(sourceDir, "deep"))).toBe(false);
  });

  it("accepts a file that replaces a source directory (dir -> file)", () => {
    write(sourceDir, "folder/note.txt", "inner\n");
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    fs.rmSync(path.join(sync.stagingDir, "folder"), { recursive: true, force: true });
    write(sync.stagingDir, "folder", "now a file\n");

    const res = sync.accept(["folder", "folder/note.txt"]);
    expect(res.conflicts).toHaveLength(0);
    expect(fs.statSync(path.join(sourceDir, "folder")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(sourceDir, "folder"), "utf8")).toBe("now a file\n");
    expect(sync.getChanges()).toHaveLength(0);
  });

  it("accepts a directory that replaces a source file (file -> dir)", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    fs.rmSync(path.join(sync.stagingDir, "README.md"));
    write(sync.stagingDir, "README.md/index.md", "# readme dir\n");

    const res = sync.accept(["README.md", "README.md/index.md"]);
    expect(res.conflicts).toHaveLength(0);
    expect(fs.statSync(path.join(sourceDir, "README.md")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(sourceDir, "README.md/index.md"), "utf8")).toBe(
      "# readme dir\n",
    );
    expect(sync.getChanges()).toHaveLength(0);
  });

  it("reject restores a source directory that staging replaced with a file", () => {
    write(sourceDir, "folder/note.txt", "inner\n");
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    fs.rmSync(path.join(sync.stagingDir, "folder"), { recursive: true, force: true });
    write(sync.stagingDir, "folder", "wrong\n");

    const res = sync.reject(["folder", "folder/note.txt"]);
    expect(res.conflicts).toHaveLength(0);
    expect(fs.statSync(path.join(sync.stagingDir, "folder")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(sync.stagingDir, "folder/note.txt"), "utf8")).toBe(
      "inner\n",
    );
  });

  it("reject restores a source file that staging replaced with a directory", () => {
    const sync = WorkspaceSync.build(sourceDir, stagingRoot);
    fs.rmSync(path.join(sync.stagingDir, "README.md"));
    write(sync.stagingDir, "README.md/index.md", "# staged dir\n");

    const res = sync.reject(["README.md", "README.md/index.md"]);
    expect(res.conflicts).toHaveLength(0);
    expect(fs.statSync(path.join(sync.stagingDir, "README.md")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(sync.stagingDir, "README.md"), "utf8")).toBe("# hi\n");
  });
});

describe("createUnifiedDiff", () => {
  it("returns an empty string for identical content", () => {
    expect(createUnifiedDiff("a\nb\n", "a\nb\n", "x")).toBe("");
  });

  it("marks removed and added lines with - and +", () => {
    const diff = createUnifiedDiff("a\nb\nc\n", "a\nX\nc\n", "src/a.ts");
    expect(diff).toContain("--- a/src/a.ts");
    expect(diff).toContain("+++ b/src/a.ts");
    expect(diff).toContain("@@");
    expect(diff).toContain("-b");
    expect(diff).toContain("+X");
    expect(diff).toContain(" a");
    expect(diff).toContain(" c");
  });

  it("computes the same projectId on Windows regardless of path casing", async () => {
    const { computeProjectId } = await import("../../src/core/workspace-sync.js");
    if (process.platform === "win32") {
      expect(computeProjectId("C:\\Users\\Demo\\Repo")).toBe(
        computeProjectId("c:\\users\\demo\\repo"),
      );
    } else {
      expect(computeProjectId("/tmp/Repo")).toBe(computeProjectId("/tmp/Repo"));
    }
  });
});
