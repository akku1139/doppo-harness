import type { Session } from "../../core/session.js";
import { normalizeFsPath } from "./path-utils.js";

export interface OccurrenceScan {
  /** 1-based [startLine, endLine] pairs of each exact occurrence. */
  ranges: Array<[number, number]>;
  /** True when more occurrences exist than were reported. */
  truncated: boolean;
}

function countLinesBefore(content: string, index: number): number {
  let lines = 0;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

/**
 * Locates every exact occurrence of `search` in `content` (already normalized
 * to LF) as 1-based line ranges, so the read-before-edit guard can verify the
 * agent actually read the lines it is about to modify rather than only a
 * different part of the file.
 */
export function searchOccurrenceRanges(
  content: string,
  search: string,
  maxMatches = 64,
): OccurrenceScan {
  const ranges: Array<[number, number]> = [];
  if (!search) return { ranges, truncated: false };
  const searchLines = search.split("\n").length;
  let pos = 0;
  for (;;) {
    const found = content.indexOf(search, pos);
    if (found === -1) break;
    if (ranges.length >= maxMatches) {
      return { ranges, truncated: true };
    }
    const startLine = countLinesBefore(content, found) + 1;
    ranges.push([startLine, startLine + searchLines - 1]);
    pos = found + search.length;
  }
  return { ranges, truncated: false };
}

/** Shifts line ranges by `offset` (used when the match was found in a slice). */
export function offsetRanges(
  ranges: readonly [number, number][],
  offset: number,
): Array<[number, number]> {
  return ranges.map(([start, end]) => [start + offset, end + offset]);
}

/**
 * True when the session has read the whole file or every given line range.
 */
export function rangesWereRead(
  session: Session,
  absPath: string,
  ranges: readonly [number, number][],
): boolean {
  const key = normalizeFsPath(absPath);
  if (session.hasRead(key)) return true;
  if (ranges.length === 0) return false;
  return ranges.every(([start, end]) => session.hasReadRange(key, start, end));
}

/**
 * Read-before-edit error text, or null when the file (or the exact affected
 * line ranges) has been read this session.
 */
export function editReadGuardError(
  session: Session,
  absPath: string,
  toolName: string,
  ranges: readonly [number, number][],
  fallbackReason: string,
): string | null {
  if (rangesWereRead(session, absPath, ranges)) return null;
  return (
    `ERROR: read-before-edit required (${fallbackReason}). ` +
    `Read ${absPath} with read_file first (cover the lines you are editing), then retry ${toolName}.`
  );
}

/**
 * Read-before-overwrite guard for whole-file writes. A file that already exists
 * must have been read first; brand new files need no prior read.
 */
export function overwriteReadGuardError(
  session: Session,
  absPath: string,
  toolName: string,
): string | null {
  const key = normalizeFsPath(absPath);
  if (session.hasRead(key)) return null;
  return (
    `ERROR: read-before-write required. ${absPath} already exists; ` +
    `read it with read_file first to confirm its contents, then retry ${toolName} ` +
    `(use edit_file for partial changes).`
  );
}
