import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyUiAssets } from "../../scripts/copy-ui.mjs";

describe("copyUiAssets", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-build-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("copies index.html, app.js and sanitize.js into dist/ui", () => {
    const srcUi = path.join(tmpDir, "src", "ui");
    const distUi = path.join(tmpDir, "dist", "ui");
    fs.mkdirSync(path.join(srcUi, "assets"), { recursive: true });
    fs.writeFileSync(path.join(srcUi, "index.html"), "<html></html>", "utf8");
    fs.writeFileSync(path.join(srcUi, "app.js"), "// app", "utf8");
    fs.writeFileSync(path.join(srcUi, "sanitize.js"), "// san", "utf8");
    fs.writeFileSync(path.join(srcUi, "assets", "nested.txt"), "nested", "utf8");

    copyUiAssets(srcUi, distUi);

    expect(fs.existsSync(path.join(distUi, "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(distUi, "app.js"))).toBe(true);
    expect(fs.existsSync(path.join(distUi, "sanitize.js"))).toBe(true);
    // Recursive copy must preserve nested assets.
    expect(fs.existsSync(path.join(distUi, "assets", "nested.txt"))).toBe(true);
  });

  it("creates the destination directory when missing", () => {
    const srcUi = path.join(tmpDir, "src", "ui");
    const distUi = path.join(tmpDir, "dist", "ui");
    fs.mkdirSync(srcUi, { recursive: true });
    fs.writeFileSync(path.join(srcUi, "index.html"), "<html></html>", "utf8");

    copyUiAssets(srcUi, distUi);

    expect(fs.existsSync(path.join(distUi, "index.html"))).toBe(true);
  });
});
