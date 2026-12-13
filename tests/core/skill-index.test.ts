import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverSkills,
  parseFrontmatter,
  renderSkillIndex,
  summarizeTrigger,
  truncateSkillBody,
} from "../../src/core/skill-index.js";

function writeSkill(root: string, rel: string, name: string, description: string, body: string) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`,
    "utf8",
  );
  return file;
}

describe("skill-index", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-skills-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses name and description from frontmatter", () => {
    const fm = parseFrontmatter(
      "---\nname: test-driven-development\ndescription: Drives development with tests. Use when fixing a bug.\n---\n\n# body",
    );
    expect(fm.name).toBe("test-driven-development");
    expect(fm.description).toContain("Use when fixing a bug");
  });

  it("returns an empty object without frontmatter", () => {
    expect(parseFrontmatter("# no frontmatter")).toEqual({});
  });

  it("parses CRLF frontmatter and strips surrounding quotes", () => {
    const fm = parseFrontmatter(
      '---\r\nname: "quoted-name"\r\ndescription: \'Use when quoted.\'\r\n---\r\nbody',
    );
    expect(fm.name).toBe("quoted-name");
    expect(fm.description).toBe("Use when quoted.");
  });

  it("ignores malformed frontmatter lines instead of failing the whole parse", () => {
    const fm = parseFrontmatter(
      "---\nname: good\nthis line has no colon\ndescription: kept\n---\nbody",
    );
    expect(fm.name).toBe("good");
    expect(fm.description).toBe("kept");
  });

  it("does not treat a mid-body delimiter as the frontmatter terminator", () => {
    const fm = parseFrontmatter(
      "---\nname: alpha\n---\n\n# Alpha\n\n---\nnot frontmatter\nname: ignored\n---\n",
    );
    expect(fm.name).toBe("alpha");
  });

  it("resolves duplicate skill names deterministically by sorted path", () => {
    // Create in reverse lexicographic order so a first-created-wins directory
    // traversal would pick `zeta`; the sorted search must pick `alpha`.
    writeSkill(tmpDir, "zeta/second/SKILL.md", "dup", "Use when z. Z.", "Z");
    writeSkill(tmpDir, "alpha/first/SKILL.md", "dup", "Use when a. A.", "A");

    const entries = discoverSkills(tmpDir);
    const dup = entries.find((e) => e.name === "dup");
    expect(dup?.path.endsWith(path.join("alpha", "first", "SKILL.md"))).toBe(true);
    expect(dup?.trigger).toBe("Use when a");
  });

  it("summarizes the trigger from the 'Use when…' clause", () => {
    const trigger = summarizeTrigger(
      "Breaks work into ordered tasks. Use when a task feels too large to start.",
    );
    expect(trigger).toBe("Use when a task feels too large to start");
  });

  it("discovers skills in a nested bundle layout", () => {
    writeSkill(tmpDir, "bundle/skills/alpha/SKILL.md", "alpha", "Use when doing A. Body A.", "ALPHA_BODY");
    writeSkill(tmpDir, "bundle/skills/beta/SKILL.md", "beta", "Use when doing B. Body B.", "BETA_BODY");

    const entries = discoverSkills(tmpDir);
    expect(entries.map((e) => e.name)).toEqual(["alpha", "beta"]);
    expect(entries[0]?.path.endsWith(path.join("alpha", "SKILL.md"))).toBe(true);
    expect(entries[0]?.trigger).toBe("Use when doing A");
  });

  it("renders a compact one-line index that never includes skill bodies", () => {
    writeSkill(tmpDir, "skills/alpha/SKILL.md", "alpha", "Use when doing A.", "UNIQUE_BODY_MARKER");
    const entries = discoverSkills(tmpDir);

    const index = renderSkillIndex(entries);
    expect(index).toContain("- alpha —");
    expect(index).toContain("発火: Use when doing A");
    expect(index).toContain(entries[0]!.path);
    // The full SKILL.md body must never leak into the static index.
    expect(index).not.toContain("UNIQUE_BODY_MARKER");
  });

  it("returns an empty index when there are no skills", () => {
    expect(renderSkillIndex([])).toBe("");
  });

  it("truncates a long skill body on codepoint boundaries", () => {
    const body = "あ".repeat(50);
    const res = truncateSkillBody(body, 20);
    expect(res.truncated).toBe(true);
    expect(res.text.startsWith("あ".repeat(20))).toBe(true);
    expect(res.text).toContain("30 文字省略");
  });

  it("handles a zero/negative trigger or body limit without growing the output", () => {
    expect(summarizeTrigger("Use when x. More.", 0)).toBe("");
    expect(summarizeTrigger("Use when x. More.", -3)).toBe("");
    expect(Array.from(summarizeTrigger("Use when x. More.", 1)).length).toBeLessThanOrEqual(1);
    expect(truncateSkillBody("abcdef", 0)).toEqual({ text: "", truncated: true });
    expect(truncateSkillBody("", 0)).toEqual({ text: "", truncated: false });
  });
});
