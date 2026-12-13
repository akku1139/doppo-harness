import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import { createReadSkillTool } from "../../src/tools/read-skill.js";
import type { SkillEntry } from "../../src/core/skill-index.js";

describe("read_skill tool (on-demand skill loading)", () => {
  let tmpDir: string;
  let entries: SkillEntry[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-read-skill-"));
    const alpha = path.join(tmpDir, "alpha", "SKILL.md");
    fs.mkdirSync(path.dirname(alpha), { recursive: true });
    fs.writeFileSync(
      alpha,
      "---\nname: alpha\ndescription: Use when doing A.\n---\n\n# Alpha\n\nFULL_BODY_A\n",
      "utf8",
    );
    entries = [{ name: "alpha", path: alpha, trigger: "Use when doing A" }];
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ctx() {
    return {
      rootDir: tmpDir,
      session: new Session(),
      abortSignal: new AbortController().signal,
    };
  }

  it("returns the full SKILL.md body for a known name", async () => {
    const res = await createReadSkillTool(entries).execute({ name: "alpha" }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("SKILL: alpha");
    expect(res.output).toContain("FULL_BODY_A");
  });

  it("rejects an unknown skill and lists what is available", async () => {
    const res = await createReadSkillTool(entries).execute({ name: "nope" }, ctx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("unknown skill: nope");
    expect(res.output).toContain("alpha");
  });
});
