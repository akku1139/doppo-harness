import fs from "node:fs";
import path from "node:path";

/**
 * A discovered skill: its identifier, absolute SKILL.md path, and a one-line
 * trigger phrase extracted from the frontmatter description.
 */
export interface SkillEntry {
  name: string;
  path: string;
  trigger: string;
}

export interface SkillFrontmatter {
  name?: string;
  description?: string;
}

/**
 * Strips a single matching pair of YAML quotes around a scalar value. Handles
 * the escaped forms a description commonly carries (`\"` in double quotes,
 * `''` in single quotes) and leaves unbalanced/unquoted values untouched so a
 * malformed line can never corrupt an otherwise valid one.
 */
function unquoteYamlValue(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if (first !== last || (first !== '"' && first !== "'")) return value;
  const inner = value.slice(1, -1);
  if (first === '"') {
    return inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return inner.replace(/''/g, "'");
}

/**
 * Parses the leading `---` YAML frontmatter block for `name` and `description`.
 * Only the flat `key: value` subset these SKILL.md files use is supported; any
 * other lines are ignored. Returns `{}` when there is no frontmatter.
 *
 * The delimiters accept CRLF and LF, optional trailing whitespace, and a closing
 * `---` at EOF. Quoted scalar values are unquoted. A line that is not a valid
 * `key: value` pair (malformed YAML) is skipped rather than aborting the parse.
 */
export function parseFrontmatter(markdown: string): SkillFrontmatter {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
    markdown,
  );
  if (!match) return {};
  const out: SkillFrontmatter = {};
  for (const rawLine of match[1]!.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = unquoteYamlValue(line.slice(colon + 1).trim());
    if (key === "name") out.name = value;
    else if (key === "description") out.description = value;
  }
  return out;
}

/**
 * Collapses a multi-sentence description into a single short trigger line.
 * Prefers the "Use when …"-style clause so the index signals *when* to load the
 * skill rather than a full summary.
 */
export function summarizeTrigger(description: string, max = 90): string {
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (limit === 0) return "";
  const flat = description.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const sentences = flat.split(/(?<=[.!?])\s+/);
  const useClause = sentences.find((s) => /\b(use (when|before|after|for)|when you|when starting)\b/i.test(s));
  const base = (useClause ?? sentences[0] ?? flat).replace(/[.!?]+$/, "").trim();
  const chars = Array.from(base);
  if (chars.length <= limit) return base;
  if (limit === 1) return "…";
  return `${chars.slice(0, limit - 1).join("")}…`;
}

const MAX_SKILL_DEPTH = 4;

/** Hard cap on a single SKILL.md read, matching the project-rules invariant. */
const MAX_SKILL_MD_BYTES = 256 * 1024;

function collectSkillFiles(
  dir: string,
  depth: number,
  out: string[],
): void {
  if (depth > MAX_SKILL_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      console.warn(
        `[doppo] failed to scan skills directory ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSkillFiles(full, depth + 1, out);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      out.push(full);
    }
  }
}

/**
 * Discovers every `SKILL.md` anywhere under `skillsRoot` (bounded depth), so both
 * a flat `<root>/<name>/SKILL.md` layout and nested bundles like
 * `skills/agent-skills/skills/<name>/SKILL.md` are picked up. Skills missing
 * usable frontmatter fall back to their parent folder name. Duplicate names and
 * read errors are skipped so a single bad file cannot break startup.
 */
export function discoverSkills(skillsRoot: string): SkillEntry[] {
  const files: string[] = [];
  collectSkillFiles(skillsRoot, 0, files);
  // `readdir` order is filesystem-dependent; when two SKILL.md files declare the
  // same `name` the first one wins. Sort by a normalized (forward-slash) path
  // with a plain codepoint comparison so the winner is deterministic on any OS
  // and locale instead of depending on directory iteration order.
  files.sort((a, b) => {
    const na = a.split(path.sep).join("/");
    const nb = b.split(path.sep).join("/");
    return na < nb ? -1 : na > nb ? 1 : 0;
  });

  const entries: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const filePath of files) {
    let markdown: string;
    try {
      // Bound the read so a runaway SKILL.md cannot exhaust memory.
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > MAX_SKILL_MD_BYTES) continue;
      markdown = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        console.warn(
          `[doppo] failed to read skill file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }
    const fm = parseFrontmatter(markdown);
    const fallbackName = path.basename(path.dirname(filePath));
    const name = (fm.name ?? fallbackName).trim() || fallbackName;
    if (seen.has(name)) continue;
    seen.add(name);
    const trigger = summarizeTrigger(fm.description ?? "");
    entries.push({ name, path: filePath, trigger });
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

/**
 * Renders the compact, static skill index that ships in the system prompt. Only
 * the name, path, and trigger are included — never the full SKILL.md body — so
 * the prefix stays small and cacheable. Returns `""` when there are no skills,
 * keeping an empty project's system prompt byte-identical to before.
 */
export function renderSkillIndex(entries: readonly SkillEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map(
    (e) => `- ${e.name} — ${e.path} — 発火: ${e.trigger || "(説明なし)"}`,
  );
  return [
    "## 利用可能なスキル（オンデマンドで read_skill により全文を読む）",
    "以下は索引のみ。必要なスキルだけ read_skill(name) で読み込み、全文を常時コンテキストに載せない。",
    ...lines,
  ].join("\n");
}

/** Truncates a skill body, preserving the head where usage guidance lives. */
export function truncateSkillBody(
  body: string,
  maxChars = 12_000,
): { text: string; truncated: boolean } {
  const chars = Array.from(body);
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (chars.length <= limit) return { text: body, truncated: false };
  if (limit === 0) return { text: "", truncated: true };
  return {
    text: `${chars.slice(0, limit).join("")}\n…(${chars.length - limit} 文字省略; SKILL.md が長いため先頭のみ表示)`,
    truncated: true,
  };
}
