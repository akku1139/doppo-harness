import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import {
  createFileOutlineTool,
  extractFileOutline,
} from "../../src/tools/file-outline.js";

describe("extractFileOutline", () => {
  it("extracts TS symbols with line ranges and class members", () => {
    const source = [
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "",
      "export interface User {",
      "  id: number;",
      "}",
      "",
      "export type UserId = string;",
      "",
      "export enum Role {",
      "  Admin,",
      "  User,",
      "}",
      "",
      "const internal = 1;",
      "const helper = (x: number) => x * 2;",
      'export const VERSION = "1.0";',
      "",
      "export class Service {",
      "  constructor(private user: User) {}",
      "  run(input: string): void {",
      "    console.log(input);",
      "  }",
      "  get name(): string {",
      '    return "svc";',
      "  }",
      "  set name(value: string) {}",
      "}",
    ].join("\n");

    const out = extractFileOutline("sample.ts", source);

    expect(out).toContain("sample.ts (29 lines, 7/7 symbols)");
    expect(out).toMatch(/L1-L3\s+export function add\(a, b\)/);
    expect(out).toContain("export interface User");
    expect(out).toContain("export type UserId");
    expect(out).toContain("export enum Role");
    expect(out).toMatch(/const helper = \(x\) =>/);
    expect(out).toContain("export const VERSION");
    expect(out).not.toContain("internal");
    expect(out).toContain("export class Service");
    expect(out).toMatch(/ {2}L21-L21\s+constructor\(user\)/);
    expect(out).toMatch(/ {2}L22-L24\s+method run\(input\)/);
    expect(out).toMatch(/ {2}L25-L27\s+get name\(\)/);
    expect(out).toMatch(/ {2}L28-L28\s+set name\(value\)/);
  });

  it("extracts Python defs/classes and Markdown headings via fallbacks", () => {
    const python = [
      "def greet(name):",
      '    return f"hi {name}"',
      "",
      "class Greeter:",
      "    def __init__(self, prefix):",
      "        self.prefix = prefix",
      "",
      "    def say(self, name):",
      "        return self.prefix + name",
    ].join("\n");

    const pyOut = extractFileOutline("app.py", python);
    expect(pyOut).toContain("app.py (9 lines, 2/2 symbols)");
    expect(pyOut).toMatch(/L1-L2\s+def greet\(name\)/);
    expect(pyOut).toMatch(/L4-L9\s+class Greeter/);
    expect(pyOut).toContain("def __init__(self, prefix)");
    expect(pyOut).toContain("def say(self, name)");

    const markdown = [
      "# Title",
      "Intro",
      "",
      "## Usage",
      "text",
      "",
      "### Details",
      "more",
    ].join("\n");

    const mdOut = extractFileOutline("doc.md", markdown);
    expect(mdOut).toContain("doc.md (8 lines, 3/3 symbols)");
    expect(mdOut).toContain("# Title");
    expect(mdOut).toContain("## Usage");
    expect(mdOut).toContain("### Details");
  });

  it("truncates symbols to max_symbols", () => {
    const many = Array.from(
      { length: 5 },
      (_, i) => `export function f${i + 1}() {\n  return ${i + 1};\n}`,
    ).join("\n\n");

    const out = extractFileOutline("many.ts", many, 2);
    expect(out).toContain("many.ts (19 lines, 2/5 symbols)");
    expect(out).toContain("export function f1()");
    expect(out).toContain("export function f2()");
    expect(out).not.toContain("export function f3()");
  });

  it("reports when no symbols are found", () => {
    const out = extractFileOutline("notes.txt", "hello\nworld");
    expect(out).toBe(
      "notes.txt (2 lines, 0 symbols)\n(no symbols found)",
    );
  });
});

describe("file_outline tool", () => {
  let tmpDir: string;
  let workspace: string;
  let refDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-outline-"));
    workspace = path.join(tmpDir, "ws");
    refDir = path.join(tmpDir, "ref");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(refDir, { recursive: true });
    session = new Session();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ctx() {
    return {
      rootDir: workspace,
      session,
      abortSignal: new AbortController().signal,
    };
  }

  it("rejects binary files containing NUL bytes", async () => {
    fs.writeFileSync(
      path.join(workspace, "bin.ts"),
      Buffer.from([0x61, 0x00, 0x62]),
    );
    const res = await createFileOutlineTool().execute({ path: "bin.ts" }, ctx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("binary");
  });

  it("rejects files above the size limit", async () => {
    fs.writeFileSync(
      path.join(workspace, "huge.ts"),
      Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
    );
    const res = await createFileOutlineTool().execute(
      { path: "huge.ts" },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("too large");
  });

  it("reads files from registered /add-dir directories", async () => {
    const external = path.join(refDir, "external.ts");
    fs.writeFileSync(
      external,
      "export function external() {\n  return 1;\n}\n",
      "utf8",
    );
    session.setExtraDirs([refDir]);

    const res = await createFileOutlineTool().execute(
      { path: "external.ts" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain(path.resolve(external));
    expect(res.output).toContain("export function external()");
  });
});
