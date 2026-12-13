import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkspaceManager } from "../../src/core/workspace-manager.js";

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

describe("WorkspaceManager", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-ws-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("auto-creates default workspace root on init", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    expect(fs.existsSync(defaultRoot)).toBe(false);

    const wm = new WorkspaceManager(defaultRoot);
    expect(fs.existsSync(defaultRoot)).toBe(true);
    expect(wm.getCurrentPath()).toBe(defaultRoot);
  });

  it("creates new project under doppo-workspace and blocks path traversal", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const wm = new WorkspaceManager(defaultRoot);

    const bad = wm.createProject("../escape");
    expect(bad.ok).toBe(false);

    const ok = wm.createProject("my-app");
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.snapshot.currentName).toBe("my-app");
      expect(fs.existsSync(path.join(defaultRoot, "my-app"))).toBe(true);
      expect(ok.snapshot.projects.some((p) => p.name === "my-app")).toBe(true);
    }
  });

  it("rejects hidden and Windows-reserved project names", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const wm = new WorkspaceManager(defaultRoot);

    for (const name of [
      ".hidden",
      "CON",
      "con.txt",
      "Com1",
      "LPT9.log",
      "nul",
      "name.",
    ]) {
      const res = wm.createProject(name);
      expect(res.ok, `expected ${name} to be rejected`).toBe(false);
    }
    // Nothing was created for the rejected names.
    expect(fs.existsSync(path.join(defaultRoot, ".hidden"))).toBe(false);
  });

  it("refuses to create a project through a symlink that escapes the root", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const wm = new WorkspaceManager(defaultRoot);
    const outside = path.join(tmpDir, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const link = path.join(defaultRoot, "linked");
    if (!tryDirLink(outside, link)) return;

    const res = wm.createProject("linked");
    expect(res.ok).toBe(false);
    // The working root must not have followed the link outside the root.
    expect(wm.getCurrentPath()).toBe(defaultRoot);
  });

  it("returns an error instead of throwing when the directory cannot be created", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const wm = new WorkspaceManager(defaultRoot);
    // A file in the way makes mkdirSync fail with EEXIST/ENOTDIR.
    fs.writeFileSync(path.join(defaultRoot, "blocked"), "x", "utf8");

    const res = wm.createProject("blocked");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("作成");
  });

  it("selects an existing local directory as a shadow staging workspace", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const customDir = path.join(tmpDir, "external-repo");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "index.ts"), "export const x = 1;\n");

    const wm = new WorkspaceManager(defaultRoot);
    expect(wm.selectDirectory(path.join(tmpDir, "nope")).ok).toBe(false);

    const ok = wm.selectDirectory(customDir);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      // The agent root becomes the staging copy, not the production folder.
      expect(ok.snapshot.currentPath).not.toBe(customDir);
      expect(ok.snapshot.currentPath.startsWith(defaultRoot)).toBe(true);
      expect(ok.snapshot.shadow.enabled).toBe(true);
      expect(ok.snapshot.shadow.sourcePath).toBe(customDir);
      expect(ok.snapshot.shadow.stagingPath).toBe(ok.snapshot.currentPath);
      // Source name is shown, Source itself is untouched.
      expect(ok.snapshot.currentName).toBe("external-repo");
      expect(wm.getSourcePath()).toBe(customDir);
      expect(fs.existsSync(path.join(wm.getStagingPath(), "index.ts"))).toBe(true);
      expect(fs.readFileSync(path.join(customDir, "index.ts"), "utf8")).toBe(
        "export const x = 1;\n",
      );
    }
  });

  it("expands a leading ~ to the home directory when selecting a folder", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const fakeHome = path.join(tmpDir, "home");
    const project = path.join(fakeHome, "projects", "app");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "a.ts"), "export const a = 1;\n");
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    try {
      const wm = new WorkspaceManager(defaultRoot);
      const res = wm.selectDirectory("~/projects/app");
      expect(res.ok).toBe(true);
      expect(wm.getSourcePath()).toBe(project);
    } finally {
      homeSpy.mockRestore();
    }
  });

  it("uses folders inside the staging root directly (scratch, no shadow)", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    fs.mkdirSync(defaultRoot, { recursive: true });
    const scratch = path.join(defaultRoot, "scratch-app");
    fs.mkdirSync(scratch, { recursive: true });

    const wm = new WorkspaceManager(defaultRoot);
    const ok = wm.selectDirectory(scratch);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.snapshot.currentPath).toBe(scratch);
      expect(ok.snapshot.shadow.enabled).toBe(false);
      expect(wm.isShadow()).toBe(false);
    }
  });

  it("does not let a symlink/junction under the root bypass shadow mode", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    fs.mkdirSync(defaultRoot, { recursive: true });
    const external = path.join(tmpDir, "outside-repo");
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, "a.ts"), "export const a = 1;\n");

    const link = path.join(defaultRoot, "linked-project");
    if (!tryDirLink(external, link)) return;

    const wm = new WorkspaceManager(defaultRoot);
    const ok = wm.selectDirectory(link);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      // The link points outside the root, so it must be shadowed, not used in place.
      expect(ok.snapshot.shadow.enabled).toBe(true);
      expect(ok.snapshot.currentPath.startsWith(defaultRoot)).toBe(true);
      expect(fs.realpathSync(ok.snapshot.shadow.sourcePath!)).toBe(
        fs.realpathSync(external),
      );
      expect(fs.readFileSync(path.join(ok.snapshot.currentPath, "a.ts"), "utf8")).toBe(
        "export const a = 1;\n",
      );
    }
  });

  it("falls back to the default root when the selected scratch directory disappears", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const wm = new WorkspaceManager(defaultRoot);
    const created = wm.createProject("temporary");
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    fs.rmSync(path.join(defaultRoot, "temporary"), { recursive: true, force: true });

    expect(wm.getCurrentPath()).toBe(defaultRoot);
    const snap = wm.getSnapshot();
    expect(snap.currentPath).toBe(defaultRoot);
    expect(snap.shadow.enabled).toBe(false);
  });

  it("clears a shadow selection when its staging copy disappears", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const customDir = path.join(tmpDir, "external-repo");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "a.ts"), "export const a = 1;\n");

    const wm = new WorkspaceManager(defaultRoot);
    const selected = wm.selectDirectory(customDir);
    expect(selected.ok).toBe(true);
    const staging = wm.getSync()?.stagingDir;
    expect(staging).toBeTruthy();
    if (!staging) return;

    fs.rmSync(staging, { recursive: true, force: true });

    expect(wm.isShadow()).toBe(false);
    expect(wm.getCurrentPath()).toBe(defaultRoot);
    expect(wm.getChanges()).toEqual([]);
  });

  it("rebuilds staging when the same source is selected after its staging was removed", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const customDir = path.join(tmpDir, "external-repo");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "a.ts"), "export const a = 1;\n");

    const wm = new WorkspaceManager(defaultRoot);
    const first = wm.selectDirectory(customDir);
    expect(first.ok).toBe(true);
    const staging = wm.getSync()?.stagingDir;
    expect(staging).toBeTruthy();
    if (!staging) return;
    fs.rmSync(staging, { recursive: true, force: true });

    const again = wm.selectDirectory(customDir);
    expect(again.ok).toBe(true);
    expect(wm.isShadow()).toBe(true);
    expect(fs.existsSync(staging)).toBe(true);
  });

  it("reuses existing shadow staging when selected with different path casing on Windows", () => {
    const defaultRoot = path.join(tmpDir, "workspace", "doppo-workspace");
    const customDir = path.join(tmpDir, "CaseRepo");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "a.ts"), "export const a = 1;\n");

    const wm = new WorkspaceManager(defaultRoot);
    const first = wm.selectDirectory(customDir);
    expect(first.ok).toBe(true);
    const firstSync = wm.getSync();

    if (process.platform === "win32") {
      const toggled = customDir.replace(/CaseRepo$/, "caserepo");
      const second = wm.selectDirectory(toggled);
      expect(second.ok).toBe(true);
      expect(wm.getSync()).toBe(firstSync);
    }
  });
});
