import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../../src/core/session.js";
import { createEditFileTool } from "../../../src/tools/edit-file.js";
import { normalizeFsPath } from "../../../src/tools/safety/path-utils.js";
import {
  formatDiagnosticsBlock,
  getTypeScriptDiagnostics,
} from "../../../src/tools/safety/diagnostics.js";

describe("getTypeScriptDiagnostics", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-diag-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeTsConfig() {
    fs.writeFileSync(
      path.join(tmpDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
          },
          include: ["**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  it("returns diagnostics for a file with a type error", () => {
    writeTsConfig();
    const target = path.join(tmpDir, "bad.ts");
    fs.writeFileSync(target, 'const x: number = "bad";\n', "utf8");

    const diagnostics = getTypeScriptDiagnostics(target, tmpDir);

    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]).toMatchObject({
      line: 1,
      code: 2322,
      severity: "error",
    });
    expect(diagnostics[0]!.col).toBeGreaterThan(0);
    expect(diagnostics[0]!.message).toContain("string");
  });

  it("returns an empty list for a clean file", () => {
    writeTsConfig();
    const target = path.join(tmpDir, "clean.ts");
    fs.writeFileSync(target, "export const x: number = 1;\n", "utf8");

    expect(getTypeScriptDiagnostics(target, tmpDir)).toEqual([]);
  });

  it("returns an empty list when there is no tsconfig.json in rootDir", () => {
    const target = path.join(tmpDir, "bad.ts");
    fs.writeFileSync(target, 'const x: number = "bad";\n', "utf8");

    expect(getTypeScriptDiagnostics(target, tmpDir)).toEqual([]);
  });

  it("returns an empty list for non-TS files", () => {
    writeTsConfig();
    const jsFile = path.join(tmpDir, "app.js");
    const txtFile = path.join(tmpDir, "notes.txt");
    fs.writeFileSync(jsFile, 'const x: number = "bad";\n', "utf8");
    fs.writeFileSync(txtFile, "hello\n", "utf8");

    expect(getTypeScriptDiagnostics(jsFile, tmpDir)).toEqual([]);
    expect(getTypeScriptDiagnostics(txtFile, tmpDir)).toEqual([]);
  });

  it("formats diagnostics into a block and returns empty string for none", () => {
    const target = path.join(tmpDir, "bad.ts");
    expect(formatDiagnosticsBlock(target, tmpDir, [])).toBe("");

    const block = formatDiagnosticsBlock(target, tmpDir, [
      { line: 3, col: 7, code: 2322, message: "oops", severity: "error" },
    ]);
    expect(block).toBe(
      "\n--- type diagnostics (bad.ts) ---\nL3:7 TS2322: oops",
    );
  });

  describe("edit_file integration", () => {
    let session: Session;

    beforeEach(() => {
      session = new Session();
    });

    function ctx() {
      return {
        rootDir: tmpDir,
        session,
        abortSignal: new AbortController().signal,
      };
    }

    it("appends type diagnostics when an edit introduces a type error", async () => {
      writeTsConfig();
      const target = path.join(tmpDir, "sample.ts");
      fs.writeFileSync(target, "export const x: number = 1;\n", "utf8");
      session.markRead(normalizeFsPath(target));

      const res = await createEditFileTool().execute(
        { path: "sample.ts", search: "= 1;", replace: '= "bad";' },
        ctx(),
      );

      expect(res.ok).toBe(true);
      expect(res.output).toContain("--- type diagnostics (sample.ts) ---");
      expect(res.output).toContain("TS2322");
    });

    it("omits type diagnostics when the edit stays clean", async () => {
      writeTsConfig();
      const target = path.join(tmpDir, "clean.ts");
      fs.writeFileSync(target, "export const x: number = 1;\n", "utf8");
      session.markRead(normalizeFsPath(target));

      const res = await createEditFileTool().execute(
        { path: "clean.ts", search: "= 1;", replace: "= 2;" },
        ctx(),
      );

      expect(res.ok).toBe(true);
      expect(res.output).not.toContain("type diagnostics");
    });
  });
});
