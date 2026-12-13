import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MEMORY_INLINE_LIMIT,
  MEMORY_MAX_CHARS,
  ProjectMemoryStore,
} from "../../src/core/memory-store.js";

describe("ProjectMemoryStore", () => {
  let tmpDir: string;
  let memoryDir: string;
  let store: ProjectMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-memory-"));
    memoryDir = path.join(tmpDir, "memory");
    store = new ProjectMemoryStore(memoryDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns empty content when the project has no memory yet", () => {
    expect(store.read("proj-a")).toBe("");
  });

  it("writes, persists, and re-reads memory across store instances", () => {
    const r1 = store.write("proj-a", "# Notes\n- ビルド: npm run build\n");
    expect(r1.ok).toBe(true);
    const store2 = new ProjectMemoryStore(memoryDir);
    expect(store2.read("proj-a")).toBe("# Notes\n- ビルド: npm run build\n");
    // File lives at <memoryDir>/<key>.md, never inside any workspace root.
    expect(fs.existsSync(path.join(memoryDir, "proj-a.md"))).toBe(true);
  });

  it("rejects writes above the character cap without touching the file", () => {
    const tooLong = "a".repeat(MEMORY_MAX_CHARS + 1);
    const r = store.write("proj-a", tooLong);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(String(MEMORY_MAX_CHARS));
    expect(store.read("proj-a")).toBe("");
  });

  it("accepts a write exactly at the cap", () => {
    const atCap = "b".repeat(MEMORY_MAX_CHARS);
    expect(store.write("proj-a", atCap).ok).toBe(true);
    expect(store.read("proj-a").length).toBe(MEMORY_MAX_CHARS);
  });

  it("appends under an existing section heading", () => {
    store.write("k", "## Build\n- npm run build\n\n## Rules\n- TDD\n");
    const r = store.applyWrite(store.read("k"), {
      mode: "append",
      section: "Build",
      content: "- npm run typecheck",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.content).toBe(
        "## Build\n- npm run build\n- npm run typecheck\n\n## Rules\n- TDD\n",
      );
    }
  });

  it("matches a heading that uses closing hashes or extra spacing", () => {
    store.write("k", "##  Build  ##\n- npm run build\n\n## Rules\n- TDD\n");
    const r = store.applyWrite(store.read("k"), {
      mode: "append",
      section: "Build",
      content: "- npm run typecheck",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.content).toBe(
        "##  Build  ##\n- npm run build\n- npm run typecheck\n\n## Rules\n- TDD\n",
      );
      // No duplicate "Build" section was appended.
      expect(r.content.match(/Build/g)).toHaveLength(1);
    }
  });

  it("creates a new section heading at the end when missing", () => {
    store.write("k", "## Build\n- npm run build\n");
    const r = store.applyWrite(store.read("k"), {
      mode: "append",
      section: "Pitfalls",
      content: "- apply_patch は read 必須",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.content).toBe(
        "## Build\n- npm run build\n\n## Pitfalls\n- apply_patch は read 必須\n",
      );
    }
  });

  it("replaces a section body with mode=replace", () => {
    store.write("k", "## Build\n- old command\n- stale\n\n## Rules\n- keep me\n");
    const r = store.applyWrite(store.read("k"), {
      mode: "replace",
      section: "Build",
      content: "- new command",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.content).toBe("## Build\n- new command\n\n## Rules\n- keep me\n");
    }
  });

  it("replaces the whole file with mode=replace and no section", () => {
    store.write("k", "## Build\n- old\n");
    const r = store.applyWrite(store.read("k"), {
      mode: "replace",
      content: "# Memory\n- fresh start",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.content).toBe("# Memory\n- fresh start");
  });

  it("rejects an append that would exceed the cap", () => {
    store.write("k", "## A\n");
    const filler = "x".repeat(MEMORY_MAX_CHARS);
    const r = store.applyWrite(store.read("k"), {
      mode: "append",
      section: "A",
      content: filler,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(String(MEMORY_MAX_CHARS));
  });

  it("derives a deterministic, path-distinct project key", () => {
    const a = store.projectKeyForPath("C:\\w\\proj-a");
    const a2 = store.projectKeyForPath("C:/w/proj-a");
    const b = store.projectKeyForPath("C:\\w\\proj-b");
    expect(a).toBe(a2); // separators normalized
    expect(a).not.toBe(b);
    expect(a).toMatch(/proj-a/);
    expect(a.length).toBeLessThan(64);
  });

  it("keeps the path hash suffix even for long directory names", () => {
    const prefix = "a".repeat(70);
    const k1 = store.projectKeyForPath(path.join(tmpDir, `${prefix}x`));
    const k2 = store.projectKeyForPath(path.join(tmpDir, `${prefix}y`));
    // A naive slice(0, 60) of base+hash would collapse both to the same key.
    expect(k1).not.toBe(k2);
    expect(k1.length).toBeLessThanOrEqual(60);
    expect(k1).toMatch(/-[0-9a-f]{8}$/);
  });

  it("treats ./- and ../-prefixed inputs as relative paths", () => {
    expect(store.write("./proj-rel", "dot").ok).toBe(true);
    expect(store.write("../proj-rel-parent", "dotdot").ok).toBe(true);
    const dotKey = store.projectKeyForPath(path.resolve("./proj-rel"));
    const dotdotKey = store.projectKeyForPath(path.resolve("../proj-rel-parent"));
    expect(store.read(dotKey)).toBe("dot");
    expect(store.read(dotdotKey)).toBe("dotdot");
    expect(fs.existsSync(path.join(memoryDir, `${dotKey}.md`))).toBe(true);
  });

  it("summarizes headings plus size instead of the full body for long content", () => {
    const filler = "- " + "x".repeat(1600);
    const content = [
      "# Memory",
      "## Build",
      filler,
      "## Pitfalls",
      "- 落とし穴 A",
      "## Rules",
      "- ルール B",
    ].join("\n");
    expect(content.length).toBeGreaterThan(1600);
    const s = store.summarize(content);
    expect(s).toContain("## Build");
    expect(s).toContain("## Pitfalls");
    expect(s).toContain("## Rules");
    expect(s).not.toContain("x".repeat(240));
    expect(s).not.toContain("落とし穴 A");
    expect(s).toMatch(/\d+\s*行/);
  });

  it("returns the full text from summarize while it is short enough to inline", () => {
    const content = "# Memory\n- 短いメモ\n";
    expect(store.summarize(content)).toBe(content.trim());
  });

  it("counts code points (not UTF-16 units) for the inline threshold", () => {
    // 1000 emoji = 2000 UTF-16 units but only 1000 code points, so it still
    // fits the 1600-code-point inline budget.
    const content = "😀".repeat(1000);
    expect(content.length).toBeGreaterThan(MEMORY_INLINE_LIMIT);
    expect([...content].length).toBeLessThanOrEqual(MEMORY_INLINE_LIMIT);
    expect(store.summarize(content)).toBe(content);
  });

  it("collapses a multiline section name into a single heading", () => {
    const r = store.applyWrite("", {
      mode: "append",
      section: "Bad\n## Injected",
      content: "- x",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.content).toBe("## Bad ## Injected\n- x\n");
      expect(r.content.split("\n").filter((l) => l.startsWith("## "))).toHaveLength(1);
    }
  });

  it("does not start a newly appended section with a blank line", () => {
    const r = store.applyWrite("", {
      mode: "append",
      section: "Fresh",
      content: "- first",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.content).toBe("## Fresh\n- first\n");
  });

  it("round-trips a project id back to a stable md file path", () => {
    const key = store.projectKeyForPath("C:\\w\\proj-a");
    expect(store.pathFor(key).endsWith(".md")).toBe(true);
    expect(path.dirname(store.pathFor(key))).toBe(memoryDir);
  });
});
