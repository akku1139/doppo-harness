/**
 * Shared search/replace matching used by both `edit_file` and `apply_patch`.
 * Exact match is tried first, then a trailing-whitespace-insensitive fallback.
 * Ambiguous matches are rejected unless `replaceAll` is set.
 */

export type SearchReplaceResult =
  | {
      ok: true;
      updated: string;
      replaced: number;
      /** True when the match only succeeded by ignoring trailing whitespace. */
      trimmedFallback?: boolean;
    }
  | { ok: false; error: string; hints: string[] };

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  for (;;) {
    const found = haystack.indexOf(needle, pos);
    if (found === -1) break;
    count += 1;
    pos = found + needle.length;
  }
  return count;
}

function trimEndLines(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/[ \t]+$/, ""));
}

/**
 * Fallback match ignoring trailing whitespace on each line. Returns the number of
 * matching line-ranges and, when unambiguous, the rewritten content.
 */
function replaceByTrimmedLines(
  content: string,
  search: string,
  replace: string,
  replaceAll: boolean,
): { count: number; updated: string | null } {
  const contentLines = content.split("\n");
  const searchLines = trimEndLines(search);
  const matches: number[] = [];

  for (let i = 0; i + searchLines.length <= contentLines.length; i++) {
    let ok = true;
    for (let j = 0; j < searchLines.length; j++) {
      const line = contentLines[i + j]!.replace(/[ \t]+$/, "");
      if (line !== searchLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(i);
      if (replaceAll) {
        // Skip past the full matched range so replaceAll never splices overlapping lines.
        i += searchLines.length - 1;
      }
    }
  }

  if (matches.length === 0) return { count: 0, updated: null };
  if (!replaceAll && matches.length > 1) {
    return { count: matches.length, updated: null };
  }

  const replaceLines = replace.split("\n");
  const out = [...contentLines];
  const toApply = replaceAll ? matches : [matches[0]!];
  for (let k = toApply.length - 1; k >= 0; k--) {
    out.splice(toApply[k]!, searchLines.length, ...replaceLines);
  }
  return { count: matches.length, updated: out.join("\n") };
}

function bigrams(text: string): Map<string, number> {
  const normalized = text.trim().toLowerCase();
  const map = new Map<string, number>();
  for (let i = 0; i < normalized.length - 1; i++) {
    const gram = normalized.slice(i, i + 2);
    map.set(gram, (map.get(gram) ?? 0) + 1);
  }
  return map;
}

/**
 * Returns the 1-indexed line numbers where `needle` starts, capped at `maxLines`.
 * Used to tell the model exactly where an ambiguous match landed.
 */
export function findMatchLineNumbers(
  content: string,
  needle: string,
  maxLines = 8,
): number[] {
  const result: number[] = [];
  if (!needle) return result;

  let pos = 0;
  let scanned = 0;
  let line = 1;
  for (;;) {
    const found = content.indexOf(needle, pos);
    if (found === -1) break;
    for (let i = scanned; i < found; i++) {
      if (content.charCodeAt(i) === 10) line += 1;
    }
    result.push(line);
    if (result.length >= maxLines) break;
    pos = found + needle.length;
    scanned = found;
  }
  return result;
}

/** Collapses all runs of whitespace and trims, for indent-insensitive comparison. */
function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

/** Dice similarity of the bigrams of two lines (0..1). */
function lineSimilarity(a: string, b: string): number {
  const na = normalizeLine(a).toLowerCase();
  const nb = normalizeLine(b).toLowerCase();
  if (na === nb) return 1;
  if (!na || !nb) return 0;
  const ma = bigrams(na);
  const mb = bigrams(nb);
  if (ma.size === 0 || mb.size === 0) {
    return na.includes(nb) || nb.includes(na) ? 0.5 : 0;
  }
  let shared = 0;
  for (const [gram, count] of ma) {
    shared += Math.min(count, mb.get(gram) ?? 0);
  }
  const total = ma.size + mb.size;
  return total > 0 ? (2 * shared) / total : 0;
}

/** Renders `contentLines[startIdx..endIdx]` as `L<n>: text`, capped at maxChars. */
function formatLineNumberedSnippet(
  contentLines: string[],
  startIdx: number,
  endIdx: number,
  maxChars: number,
): string {
  const start = Math.max(0, startIdx);
  const end = Math.min(contentLines.length - 1, endIdx);
  const lines: string[] = [];
  for (let i = start; i <= end; i++) {
    lines.push(`L${i + 1}: ${contentLines[i]}`);
  }
  let text = lines.join("\n");
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

/**
 * Work bounds for `findNearestMatchSnippet` so a failed edit against a huge
 * file never stalls the event loop inside this best-effort hint builder.
 */
const SNIPPET_MAX_CONTENT_LINES = 4_000;
const SNIPPET_MAX_NEEDLE_LINES = 40;
const SNIPPET_MAX_LINE_CHARS = 400;

/** Truncates a line for comparison so per-line work stays O(400). */
function snippetLine(line: string): string {
  return line.length > SNIPPET_MAX_LINE_CHARS
    ? line.slice(0, SNIPPET_MAX_LINE_CHARS)
    : line;
}

/**
 * When an exact search fails, finds the most similar region of the real file and
 * returns a line-numbered snippet the model can copy verbatim.
 *
 * Strategy: (1) whitespace/indent-only matches are reported immediately with a
 * hint, (2) otherwise a sliding window is scored by line bigram similarity
 * (>= 0.4) or by inclusion of the most characteristic line.
 *
 * Bounded: at most the first `SNIPPET_MAX_CONTENT_LINES` content lines are
 * inspected, at most `SNIPPET_MAX_NEEDLE_LINES` needle lines participate, and
 * every compared line is capped at `SNIPPET_MAX_LINE_CHARS` characters. Line
 * numbers in the returned snippet always refer to the real file.
 */
export function findNearestMatchSnippet(
  content: string,
  needle: string,
  opts: { contextLines?: number; maxChars?: number } = {},
): string | null {
  const contextLines = opts.contextLines ?? 2;
  const maxChars = opts.maxChars ?? 1200;

  if (!needle.trim()) return null;
  const normalizedContent = content.replace(/\r\n/g, "\n");
  if (normalizedContent.trim().length === 0) return null;
  const contentLines = normalizedContent.split("\n");
  // Only the first SNIPPET_MAX_CONTENT_LINES lines are ever inspected; the
  // snippet still prints true (1-based) line numbers from the full array.
  const scanLimit = Math.min(contentLines.length, SNIPPET_MAX_CONTENT_LINES);

  const needleLines = needle
    .replace(/\r\n/g, "\n")
    .split("\n")
    .slice(0, SNIPPET_MAX_NEEDLE_LINES);
  const needleNorm = needleLines.map((l) => normalizeLine(snippetLine(l)));
  while (needleNorm.length > 0 && needleNorm[0] === "") needleNorm.shift();
  while (needleNorm.length > 0 && needleNorm[needleNorm.length - 1] === "") {
    needleNorm.pop();
  }

  // (1) Whitespace / indentation-only mismatch.
  if (needleNorm.length > 0) {
    for (let i = 0; i + needleNorm.length <= scanLimit; i++) {
      let ok = true;
      for (let j = 0; j < needleNorm.length; j++) {
        if (
          normalizeLine(snippetLine(contentLines[i + j] ?? "")) !== needleNorm[j]
        ) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const start = Math.max(0, i - contextLines);
        const end = Math.min(
          contentLines.length - 1,
          i + needleNorm.length - 1 + contextLines,
        );
        const snippet = formatLineNumberedSnippet(
          contentLines,
          start,
          end,
          maxChars,
        );
        return `ヒント: 空白・インデントの差異のみ見つかりました\n${snippet}`;
      }
    }
  }

  // (2) Partial match / token similarity over a sliding window.
  const significant: Array<{ idx: number; text: string }> = [];
  needleLines.forEach((text, idx) => {
    if (text.trim().length > 0) significant.push({ idx, text: snippetLine(text) });
  });
  if (significant.length === 0) return null;

  const windowLen = needleLines.length;
  let bestScore = 0;
  let bestStart = -1;
  for (let i = 0; i < scanLimit; i++) {
    let sum = 0;
    let counted = 0;
    for (const sig of significant) {
      const ci = i + sig.idx;
      if (ci >= scanLimit) continue;
      sum += lineSimilarity(snippetLine(contentLines[ci]!), sig.text);
      counted += 1;
    }
    if (counted === 0) continue;
    const score = sum / significant.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }

  // Characteristic line inclusion (a strong signal even if a whole-window
  // score is diluted by surrounding changes).
  const characteristic = significant.reduce((a, b) =>
    b.text.trim().length > a.text.trim().length ? b : a,
  );
  const charNorm = normalizeLine(characteristic.text).toLowerCase();
  let inclusionStart = -1;
  if (charNorm.length >= 4) {
    for (let i = 0; i < scanLimit; i++) {
      const cn = normalizeLine(snippetLine(contentLines[i]!)).toLowerCase();
      if (cn.length < 4) continue;
      if (cn.includes(charNorm) || charNorm.includes(cn)) {
        inclusionStart = i - characteristic.idx;
        break;
      }
    }
  }

  let anchor: number;
  if (bestScore >= 0.4 && bestStart >= 0) {
    anchor = bestStart;
  } else if (inclusionStart >= 0) {
    anchor = inclusionStart;
  } else {
    return null;
  }

  const start = Math.max(0, anchor - contextLines);
  const end = Math.min(
    contentLines.length - 1,
    Math.max(anchor, 0) + windowLen - 1 + contextLines,
  );
  return formatLineNumberedSnippet(contentLines, start, end, maxChars);
}

/** Returns a few nearby lines similar to the (missing) search text. */
export function similarLineHints(
  content: string,
  search: string,
  maxHints = 3,
): string[] {
  const firstLine = search.split("\n").find((l) => l.trim().length > 0) ?? "";
  const a = bigrams(firstLine);
  if (a.size === 0) return [];

  const scored: Array<{ line: number; text: string; score: number }> = [];
  const contentLines = content.split("\n");
  contentLines.forEach((text, idx) => {
    const b = bigrams(text);
    if (b.size === 0) return;
    let shared = 0;
    for (const [gram, count] of a) {
      shared += Math.min(count, b.get(gram) ?? 0);
    }
    const total = a.size + b.size;
    const score = total > 0 ? (2 * shared) / total : 0;
    if (score >= 0.3) scored.push({ line: idx + 1, text, score });
  });

  scored.sort((x, y) => y.score - x.score);
  return scored
    .slice(0, maxHints)
    .map((h) => `${h.line} | ${h.text.trim()}`);
}

/**
 * Applies a single search/replace to `content` (already normalized to LF).
 * Returns the rewritten content or a structured, user-facing error.
 */
export function applySearchReplace(
  content: string,
  search: string,
  replace: string,
  replaceAll: boolean,
): SearchReplaceResult {
  const exactCount = countOccurrences(content, search);
  if (exactCount > 0) {
    if (exactCount > 1 && !replaceAll) {
      return {
        ok: false,
        error: `search text matched ${exactCount} locations. 複数箇所に一致したため、前後の文脈行を含めて一意に指定してください（または replace_all: true）。`,
        hints: [],
      };
    }
    const updated = replaceAll
      ? content.split(search).join(replace)
      : content.replace(search, () => replace);
    return { ok: true, updated, replaced: replaceAll ? exactCount : 1 };
  }

  const trimmed = replaceByTrimmedLines(content, search, replace, replaceAll);
  if (trimmed.count === 0) {
    return {
      ok: false,
      error: "search text not found. read_file で現在の内容を確認してください。",
      hints: similarLineHints(content, search),
    };
  }
  if (trimmed.count > 1 && !replaceAll) {
    return {
      ok: false,
      error: `search text matched ${trimmed.count} locations. 複数箇所に一致したため、前後の文脈行を含めて一意に指定してください（または replace_all: true）。`,
      hints: [],
    };
  }
  return {
    ok: true,
    updated: trimmed.updated!,
    replaced: replaceAll ? trimmed.count : 1,
    trimmedFallback: true,
  };
}
