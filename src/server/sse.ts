import type { HarnessEvent } from "../core/types.js";

/**
 * Formats a HarnessEvent as a standard SSE frame matching the existing browser client.
 *
 * `JSON.stringify` already escapes CR/LF, so the payload stays on one `data:`
 * line. U+2028/U+2029 are valid inside JSON strings but are treated as line
 * terminators by some JS consumers, so they are escaped too; the browser parses
 * the `\u2028` / `\u2029` sequences back to the original characters.
 */
export function formatSseFrame(event: HarnessEvent): string {
  const payload = JSON.stringify(event)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `data: ${payload}\n\n`;
}
