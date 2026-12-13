import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createReadFileTool } from "../../src/tools/read-file.js";
import { normalizeFsPath } from "../../src/tools/safety/path-utils.js";

describe("read_file", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-read-"));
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

  it("returns line-numbered output", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "alpha\nbeta\ngamma\n", "utf8");
    const res = await createReadFileTool().execute({ path: "a.txt" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toBe("1 | alpha\n2 | beta\n3 | gamma");
  });

  it("supports offset and limit with absolute line numbers", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "alpha\nbeta\ngamma\n", "utf8");
    const res = await createReadFileTool().execute(
      { path: "a.txt", offset: 2, limit: 1 },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("2 | beta");
    expect(res.output).not.toContain("alpha");
    expect(res.output).not.toContain("gamma");
  });

  it("notes truncation when the file exceeds the default window", async () => {
    const lines = Array.from({ length: 2005 }, (_, i) => `line${i + 1}`);
    fs.writeFileSync(path.join(tmpDir, "big.txt"), lines.join("\n"), "utf8");
    const res = await createReadFileTool().execute({ path: "big.txt" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("truncated: showing lines 1-2000 of 2005");
  });

  it("marks the file as read for read-before-edit", async () => {
    const target = path.join(tmpDir, "a.txt");
    fs.writeFileSync(target, "alpha\n", "utf8");
    expect(session.hasRead(normalizeFsPath(target))).toBe(false);

    await createReadFileTool().execute({ path: "a.txt" }, ctx());

    expect(session.hasRead(normalizeFsPath(target))).toBe(true);
  });

  it("returns (empty file) for a zero-byte file instead of an offset error", async () => {
    fs.writeFileSync(path.join(tmpDir, "empty.txt"), "", "utf8");
    const res = await createReadFileTool().execute({ path: "empty.txt" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toBe("(empty file)");
  });

  it("reports the provided offset when it is past the end", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\nb\n", "utf8");
    const res = await createReadFileTool().execute(
      { path: "a.txt", offset: 5 },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("offset 5 is past the end");
    expect(res.output).not.toContain("undefined");
  });

  it("strips a leading UTF-8 BOM from the first line", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "bom.txt"),
      "\uFEFFhello\nworld\n",
      "utf8",
    );
    const res = await createReadFileTool().execute({ path: "bom.txt" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output.startsWith("1 | hello")).toBe(true);
    expect(res.output).not.toContain("\uFEFF");
  });

  it("rejects binary files containing NUL bytes", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "bin.dat"),
      Buffer.from([0x61, 0x00, 0x62]),
    );
    const res = await createReadFileTool().execute({ path: "bin.dat" }, ctx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("binary");
  });

  it("rejects files above the size limit without reading them", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "huge.txt"),
      Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
    );
    const res = await createReadFileTool().execute({ path: "huge.txt" }, ctx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("too large");
  });
});
