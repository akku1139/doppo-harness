import fs from "node:fs";
import path from "node:path";

/**
 * Discovers repository-local instruction / rules files (`AGENTS.md`,
 * `CLAUDE.md`, `.doppo/rules.md`, `.github/copilot-instructions.md`,
 * `.cursorrules`) inside a workspace root without following symlinks outside
 * the workspace, capped to a predictable character budget for tail-context
 * injection (keeps the static system prefix byte-stable).
 */
export const PROJECT_RULE_CANDIDATES: readonly string[] = [
  "AGENTS.md",
  "CLAUDE.md",
  ".doppo/rules.md",
  ".github/copilot-instructions.md",
  ".cursorrules",
] as const;

export const PROJECT_RULES_MAX_CHARS = 6_000;
const MAX_SINGLE_FILE_BYTES = 128 * 1024;

export interface DiscoveredRuleFile {
  /** Workspace-relative POSIX path (e.g. `AGENTS.md` or `.doppo/rules.md`). */
  relativePath: string;
  content: string;
  truncated: boolean;
}

export interface ProjectRulesSnapshot {
  files: DiscoveredRuleFile[];
  /** Combined formatted body ready for `<project-rules>` tail injection. */
  combined: string;
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Warns for real permission/I/O failures; a plain missing file stays silent. */
function warnIfNotMissing(err: unknown, what: string): void {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return;
  console.warn(
    `[doppo] failed to ${what}: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/**
 * Scans the workspace root for standard project instruction files and returns
 * their combined content within `maxChars` code points. Never throws on I/O
 * errors; unreadable or out-of-workspace symlinked files are skipped safely.
 */
export function discoverProjectRules(
  rootDir: string,
  maxChars: number = PROJECT_RULES_MAX_CHARS,
): ProjectRulesSnapshot {
  if (!rootDir || !rootDir.trim()) {
    return { files: [], combined: "" };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(rootDir));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      console.warn(
        `[doppo] failed to resolve workspace root ${rootDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { files: [], combined: "" };
  }

  const budget = Math.max(0, Math.floor(maxChars));
  const files: DiscoveredRuleFile[] = [];
  const blocks: string[] = [];
  let usedChars = 0;

  for (const rel of PROJECT_RULE_CANDIDATES) {
    const heading = `### ${rel}\n`;
    const overhead = heading.length + (blocks.length > 0 ? 2 : 0);
    const remaining = budget - usedChars - overhead;
    if (remaining <= 0) continue;
    const candidate = path.resolve(realRoot, rel);
    let realCandidate: string;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch (err) {
      warnIfNotMissing(err, `resolve rule file ${candidate}`);
      continue;
    }
    if (!isInsideRoot(realRoot, realCandidate)) continue;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realCandidate);
    } catch (err) {
      warnIfNotMissing(err, `stat rule file ${realCandidate}`);
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SINGLE_FILE_BYTES) {
      continue;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(realCandidate, "utf8");
    } catch (err) {
      warnIfNotMissing(err, `read rule file ${realCandidate}`);
      continue;
    }
    const trimmed = raw.replace(/\r\n?/g, "\n").trim();
    if (!trimmed) continue;

    const chars = Array.from(trimmed);
    let content = trimmed;
    let truncated = false;
    if (chars.length > remaining) {
      const hint = `\n…(省略 — 全文は read_file("${rel}") で確認)`;
      const marker = remaining >= hint.length + 1 ? hint : "…";
      content = chars.slice(0, remaining - marker.length).join("") + marker;
      truncated = true;
    }

    files.push({ relativePath: rel, content, truncated });
    blocks.push(heading + content);
    usedChars += overhead + Array.from(content).length;
  }

  return {
    files,
    combined: blocks.join("\n\n"),
  };
}
