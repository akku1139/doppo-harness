import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isWithinRoot,
  normalizeFsPath,
  resolveSafePath,
} from "../../../src/tools/safety/path-utils.js";

/**
 * Creates a directory link at `link` pointing to `target`. Uses a junction on
 * Windows (no admin required); falls back to a directory symlink elsewhere.
 * Returns false when the environment refuses to create links.
 */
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

describe("resolveSafePath boundary validation", () => {
  let rootDir: string;
  let outsideDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-path-root-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-path-out-"));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("resolves relative paths under the root", () => {
    expect(resolveSafePath(rootDir, "src/a.ts")).toBe(
      path.resolve(rootDir, "src/a.ts"),
    );
    expect(resolveSafePath(rootDir, ".")).toBe(path.resolve(rootDir));
  });

  it("allows an absolute path that stays inside the root", () => {
    const inside = path.join(rootDir, "nested", "b.ts");
    expect(resolveSafePath(rootDir, inside)).toBe(path.resolve(inside));
  });

  it("rejects `..` traversal that escapes the root", () => {
    expect(() => resolveSafePath(rootDir, "../escape.ts")).toThrow(/traversal blocked/i);
    expect(() => resolveSafePath(rootDir, "a/../../escape.ts")).toThrow(/traversal blocked/i);
  });

  it("rejects an absolute path outside the root", () => {
    expect(() =>
      resolveSafePath(rootDir, path.join(outsideDir, "secret.txt")),
    ).toThrow(/traversal blocked/i);
  });

  it("does not confuse a sibling sharing the root prefix for a child", () => {
    const sibling = `${rootDir}-evil`;
    expect(isWithinRoot(rootDir, path.join(sibling, "x"))).toBe(false);
    expect(isWithinRoot(rootDir, path.join(rootDir, "..foo"))).toBe(true);
  });

  it("normalizeFsPath returns an absolute path", () => {
    expect(path.isAbsolute(normalizeFsPath("relative/file.ts"))).toBe(true);
  });

  it("rejects an existing path that escapes through a symlink/junction", () => {
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret", "utf8");
    const link = path.join(rootDir, "escape-link");
    if (!tryDirLink(outsideDir, link)) return;

    expect(() => resolveSafePath(rootDir, "escape-link/secret.txt")).toThrow(
      /traversal blocked/i,
    );
  });

  it("rejects a not-yet-existing path under an escaping symlink/junction", () => {
    const link = path.join(rootDir, "escape-link");
    if (!tryDirLink(outsideDir, link)) return;

    expect(() => resolveSafePath(rootDir, "escape-link/new-file.ts")).toThrow(
      /traversal blocked/i,
    );
  });

  it("allows a symlink/junction that stays inside the root", () => {
    const inside = path.join(rootDir, "real-inside");
    fs.mkdirSync(inside, { recursive: true });
    fs.writeFileSync(path.join(inside, "ok.ts"), "ok", "utf8");
    const link = path.join(rootDir, "inside-link");
    if (!tryDirLink(inside, link)) return;

    expect(resolveSafePath(rootDir, "inside-link/ok.ts")).toBe(
      path.resolve(rootDir, "inside-link/ok.ts"),
    );
  });
});
