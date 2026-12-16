import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeFsPath } from "../tools/safety/path-utils.js";

/**
 * Per-project persistent memory ("MEMORY" system), stored OUTSIDE any workspace
 * as `<memoryDir>/<project-key>.md` so the user's Source tree is never polluted
 * and memory survives thread boundaries for the same project.
 *
 * The full body is deliberately kept out of the static system prefix: the
 * session only mirrors a short summary (or the whole text when short) into the
 * tail-injected dynamic context, and the agent pulls details via `read_memory`.
 */
export const MEMORY_MAX_CHARS = 12000;
export const MEMORY_INLINE_LIMIT = 1600;
const MAX_HEADING_LINES = 15;

export type MemoryWriteResult =
  | { ok: true; content: string }
  | { ok: false; error: string };

export interface MemoryApplyArgs {
  mode?: "append" | "replace";
  section?: string;
  content: string;
}

const WINDOWS_RESERVED_KEY = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isHeading(line: string): boolean {
  return /^#{1,6}\s+\S/.test(line.trim());
}

/**
 * Tracks CommonMark fenced code blocks (backtick or tilde runs of >= 3 chars)
 * so `#` comments inside code examples are never mistaken for markdown headings.
 */
function updateFenceState(
  line: string,
  activeFence: { char: string; length: number } | null,
): { char: string; length: number } | null {
  const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return activeFence;
  const run = match[1]!;
  const ch = run[0]!;
  const rest = match[2] ?? "";
  if (!activeFence) {
    // Info strings for backtick fences cannot contain backticks.
    if (ch === "`" && rest.includes("`")) return null;
    return { char: ch, length: run.length };
  }
  if (ch === activeFence.char && run.length >= activeFence.length && rest.trim() === "") {
    return null;
  }
  return activeFence;
}

/**
 * Canonical heading name for matching: strips the leading and optional closing
 * `#` runs (`## Build ##`), collapses internal whitespace, and lowercases. The
 * same normalization is applied to the caller's section name so headings that
 * differ only in closing hashes or spacing still resolve to one section instead
 * of creating a duplicate.
 */
function headingName(line: string): string {
  return line
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/\s+#+\s*$/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Collapses a caller-supplied section name to a single markdown heading name:
 * strips a leading `#` run and any embedded newlines so a section name can never
 * inject extra lines/headings into the memory file.
 */
function normalizeSectionName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/\s+#+\s*$/, "")
    .replace(/\s+/g, " ");
}

/**
 * Matches a section body: from the section heading up to (excluding) the next
 * heading outside fenced code blocks. Used for append-into-section and section replacement.
 */
function findSectionRange(lines: string[], section: string): { start: number; end: number } | null {
  const target = headingName(section);
  if (!target) return null;
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const nextFence = updateFenceState(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    const line = rawLine.trim();
    if (!isHeading(line)) continue;
    if (headingName(line) === target) {
      let end = lines.length;
      let innerFence: { char: string; length: number } | null = null;
      for (let j = i + 1; j < lines.length; j++) {
        const innerLine = lines[j]!;
        const nextInner = updateFenceState(innerLine, innerFence);
        if (nextInner !== innerFence) {
          innerFence = nextInner;
          continue;
        }
        if (innerFence) continue;
        if (isHeading(innerLine)) {
          end = j;
          break;
        }
      }
      return { start: i, end };
    }
  }
  return null;
}

export class ProjectMemoryStore {
  constructor(private readonly memoryDir: string) {}

  /** Stable file stem for a workspace path: readable base + path hash suffix. */
  projectKeyForPath(absPath: string): string {
    const normalized = normalizeFsPath(path.resolve(absPath));
    const base = path.basename(normalized).toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    const hash = crypto.createHash("sha1").update(normalized).digest("hex").slice(0, 8);
    // Cap the readable base (not the whole stem) so the hash suffix is never
    // truncated: 51 + 1 + 8 === 60.
    const stemBase = (base || "project").slice(0, 51);
    return `${stemBase}-${hash}`;
  }

  pathFor(key: string): string {
    const cleaned = key.replace(/[^a-z0-9_-]/gi, "") || "project";
    const safe = WINDOWS_RESERVED_KEY.test(cleaned) ? `project-${cleaned}` : cleaned;
    return path.join(this.memoryDir, `${safe}.md`);
  }

  read(pathOrKey: string): string {
    const res = this.readStrict(pathOrKey);
    return res.ok ? res.content : "";
  }

  /**
   * Reads memory while distinguishing missing files (`ENOENT` -> empty string)
   * from real I/O errors so read-modify-write callers fail closed instead of
   * silently wiping existing memory.
   */
  readStrict(pathOrKey: string): MemoryWriteResult {
    try {
      const key = this.toKey(pathOrKey);
      return { ok: true, content: fs.readFileSync(this.pathFor(key), "utf8") };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return { ok: true, content: "" };
      }
      return {
        ok: false,
        error: `ERROR: failed to read existing memory: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  write(pathOrKey: string, content: string): MemoryWriteResult {
    const chars = [...content].length;
    if (chars > MEMORY_MAX_CHARS) {
      return {
        ok: false,
        error: `ERROR: memory exceeds the ${MEMORY_MAX_CHARS} char cap (${chars}). Trim it (drop stale sections) and retry.`,
      };
    }
    const targetPath = this.pathFor(this.toKey(pathOrKey));
    const tmpPath = path.join(
      this.memoryDir,
      `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      fs.mkdirSync(this.memoryDir, { recursive: true });
      fs.writeFileSync(tmpPath, content, "utf8");
      fs.renameSync(tmpPath, targetPath);
      return { ok: true, content };
    } catch (e) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      return { ok: false, error: `ERROR: failed to write memory: ${String(e)}` };
    }
  }

  /** Accepts either a workspace path or an already-derived project key. */
  private toKey(pathOrKey: string): string {
    // Anything containing a separator, or starting with a dot segment, is a
    // filesystem path (e.g. `./proj`, `../proj`, `proj/sub`); bare ids are keys.
    if (/[\\/]/.test(pathOrKey) || pathOrKey.startsWith(".")) {
      return this.projectKeyForPath(pathOrKey);
    }
    const cleaned = pathOrKey.replace(/[^a-z0-9_-]/gi, "") || "project";
    return WINDOWS_RESERVED_KEY.test(cleaned) ? `project-${cleaned}` : cleaned;
  }

  /** Section-aware edit against the current content. Caller persists the result. */
  applyWrite(current: string, args: MemoryApplyArgs): MemoryWriteResult {
    const mode = args.mode === "replace" ? "replace" : "append";
    const section = normalizeSectionName(args.section);
    const body = args.content.replace(/\r\n?/g, "\n");

    if (mode === "replace" && !section) {
      return this.checkAndReturn(body);
    }

    const lines = current === "" ? [] : current.replace(/\r\n?/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    const stripTrailingBlank = (arr: string[]): string[] => {
      const copy = [...arr];
      while (copy.length > 0 && copy[copy.length - 1] === "") copy.pop();
      return copy;
    };
    const bodyLines = stripTrailingBlank(body.split("\n"));
    const range = section ? findSectionRange(lines, section) : null;

    if (mode === "replace" && section) {
      if (!range) {
        return { ok: false, error: `ERROR: section「${section}」が見つかりません` };
      }
      // Keep one blank separator line before the following heading, if any.
      const separator = range.end < lines.length ? [""] : [];
      const next = [
        ...lines.slice(0, range.start + 1),
        ...bodyLines,
        ...separator,
        ...lines.slice(range.end),
      ];
      return this.checkAndReturn(fromLines(next));
    }

    // append
    let next: string[];
    if (section && !range) {
      next = [...lines, "", `## ${section}`, ...bodyLines];
    } else if (section && range) {
      // Insert above the section's trailing blank lines so the blank separator
      // between sections stays exactly one line.
      let at = range.end;
      while (at > range.start + 1 && lines[at - 1] === "") at -= 1;
      next = [...lines.slice(0, at), ...bodyLines, ...lines.slice(at)];
    } else {
      next = [...lines, ...bodyLines];
    }
    return this.checkAndReturn(fromLines(next));
  }

  /**
   * Compact index for tail injection: full text when short enough, otherwise
   * headings + size so the agent can decide whether `read_memory` is worth a
   * tool slot.
   */
  summarize(content: string): string {
    return summarizeMemory(content);
  }

  private checkAndReturn(content: string): MemoryWriteResult {
    const chars = [...content].length;
    if (chars > MEMORY_MAX_CHARS) {
      return {
        ok: false,
        error: `ERROR: memory exceeds the ${MEMORY_MAX_CHARS} char cap (${chars}). Trim it (drop stale sections) and retry.`,
      };
    }
    return { ok: true, content };
  }
}

function fromLines(lines: string[]): string {
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/** Compact index for tail injection (free function so providers can use it). */
export function summarizeMemory(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return "";
  // Count code points everywhere so the inline threshold matches the write cap.
  const charCount = [...trimmed].length;
  if (charCount <= MEMORY_INLINE_LIMIT) return trimmed;
  const lines = trimmed.split("\n");
  const headings: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    if (isHeading(line)) {
      headings.push(line.trim());
      if (headings.length >= MAX_HEADING_LINES) break;
    }
  }
  const totalLines = lines.length;
  return [
    `(${totalLines} 行 / ${charCount} 文字 — 全文は read_memory で取得)`,
    headings.length > 0 ? headings.join("\n") : "(見出しなし)",
  ].join("\n");
}
