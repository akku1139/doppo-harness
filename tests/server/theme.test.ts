import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureThemeScaffold,
  readCustomThemeCss,
  resolveThemeAsset,
  themePaths,
} from "../../src/server/theme.js";

/** Creates a file symlink; returns false when the OS refuses (e.g. no privilege). */
function tryFileLink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, "file");
    return true;
  } catch {
    return false;
  }
}

describe("user theme files", () => {
  let dataDir: string;
  let outsideDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-theme-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-theme-out-"));
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("scaffolds the assets dir and custom.example.css once", () => {
    ensureThemeScaffold(dataDir);
    const paths = themePaths(dataDir);
    expect(fs.existsSync(paths.assetsDir)).toBe(true);
    const example = fs.readFileSync(paths.exampleCss, "utf8");
    expect(example).toContain("--canvas");
    expect(example).toContain("wallpaper.jpg");
    expect(example).toContain("backdrop-filter");

    // Must not overwrite a user-edited template on the next startup.
    fs.writeFileSync(paths.exampleCss, "/* edited */", "utf8");
    ensureThemeScaffold(dataDir);
    expect(fs.readFileSync(paths.exampleCss, "utf8")).toBe("/* edited */");
  });

  it("reads the user's custom.css or an empty string", () => {
    ensureThemeScaffold(dataDir);
    expect(readCustomThemeCss(dataDir)).toBe("");
    fs.writeFileSync(themePaths(dataDir).customCss, ":root{--accent:red}", "utf8");
    expect(readCustomThemeCss(dataDir)).toBe(":root{--accent:red}");
  });

  it("resolves whitelisted image/font assets inside assets/", () => {
    ensureThemeScaffold(dataDir);
    const assets = themePaths(dataDir).assetsDir;
    fs.writeFileSync(path.join(assets, "bg.png"), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(assets, "font.woff2"), Buffer.from([4]));

    expect(resolveThemeAsset(dataDir, "bg.png")).toEqual({
      absPath: path.join(assets, "bg.png"),
      contentType: "image/png",
    });
    expect(resolveThemeAsset(dataDir, "font.woff2")?.contentType).toBe(
      "font/woff2",
    );
  });

  it("rejects traversal, nested paths, and non-whitelisted extensions", () => {
    ensureThemeScaffold(dataDir);
    const assets = themePaths(dataDir).assetsDir;
    fs.writeFileSync(path.join(assets, "ok.png"), Buffer.from([1]));
    // A file outside assets/ that must never be reachable.
    fs.writeFileSync(path.join(dataDir, "secret.png"), Buffer.from([9]));

    expect(resolveThemeAsset(dataDir, "../secret.png")).toBeNull();
    expect(resolveThemeAsset(dataDir, "..\\secret.png")).toBeNull();
    expect(resolveThemeAsset(dataDir, "sub/ok.png")).toBeNull();
    expect(resolveThemeAsset(dataDir, "ok.png/../secret.png")).toBeNull();

    fs.writeFileSync(path.join(assets, "notes.txt"), "secret", "utf8");
    expect(resolveThemeAsset(dataDir, "notes.txt")).toBeNull();
    expect(resolveThemeAsset(dataDir, "missing.png")).toBeNull();
    // Windows alternate data streams / trailing dot-space names are not plain files.
    expect(resolveThemeAsset(dataDir, "bg.png:secret")).toBeNull();
    expect(resolveThemeAsset(dataDir, "bg.png.")).toBeNull();
  });

  it("rejects a whitelisted asset that is a symlink outside assets/", () => {
    ensureThemeScaffold(dataDir);
    const assets = themePaths(dataDir).assetsDir;
    const secret = path.join(outsideDir, "secret.png");
    fs.writeFileSync(secret, Buffer.from([9, 9, 9]));
    const link = path.join(assets, "evil.png");
    if (!tryFileLink(secret, link)) return;

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(resolveThemeAsset(dataDir, "evil.png")).toBeNull();
  });

  it("ignores a custom.css that is a symlink outside the theme directory", () => {
    ensureThemeScaffold(dataDir);
    const outsideCss = path.join(outsideDir, "evil.css");
    fs.writeFileSync(outsideCss, ":root{--accent:evil}", "utf8");
    const link = themePaths(dataDir).customCss;
    if (!tryFileLink(outsideCss, link)) return;

    expect(readCustomThemeCss(dataDir)).toBe("");
  });
});
