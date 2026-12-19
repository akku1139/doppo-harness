import type { TurnUsage } from "../core/types.js";

/**
 * Sink for human-readable, real-time status lines printed to the terminal that
 * launched the harness. All methods are optional so callers (and tests) can
 * supply only the hooks they care about. Bodies must stay 1-2 lines.
 */
export interface ConsoleReporter {
  serverStart?(info: {
    url: string;
    rootDir: string;
    workspace: string;
    logDir: string;
  }): void;
  /** Active shadow workspace: apply mode + staging/source paths. */
  workspace?(info: {
    applyMode: string;
    stagingPath: string;
    sourcePath?: string | null;
  }): void;
  /** A delegated read-only investigation subagent started. */
  subagentStart?(info: { id: string; task: string }): void;
  /** A subagent finished (completed / max_steps / aborted / error). */
  subagentEnd?(info: {
    id: string;
    status: string;
    turns: number;
    usage: TurnUsage;
    durationMs: number;
  }): void;
  request?(method: string, path: string, status: number, durationMs: number): void;
  turnStart?(turn: number, maxSteps: number): void;
  turnEnd?(info: {
    turn: number;
    usage: TurnUsage;
    totalUsage: TurnUsage;
    durationMs: number;
  }): void;
  toolStart?(name: string, argsSummary: string): void;
  toolEnd?(info: {
    name: string;
    ok: boolean;
    durationMs: number;
    outputSummary: string;
  }): void;
  compaction?(info: {
    turn: number;
    beforeTokens: number;
    afterTokens: number;
  }): void;
  notice?(text: string): void;
  error?(text: string): void;
}

export interface ConsoleReporterOptions {
  /** Text prefix for each line, e.g. `doppo`. */
  prefix?: string;
  /** Injectable clock (ms) for deterministic tests. */
  now?: () => number;
  /** Injectable writer (defaults to `console.log`). */
  write?: (line: string) => void;
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatTokens(n: number | undefined): string {
  // Guard against NaN / Infinity / negative counts from malformed usage data.
  const value = typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;
  return value.toLocaleString("en-US");
}

// Linear-time stripper for ANSI CSI/OSC escapes and C0/C1 control characters
// (except \t, \n, \r, which whitespace normalization handles). Avoids regex
// backtracking on adversarial inputs containing many unclosed `\u001b]` prefixes.
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

// Unicode bidi control characters (LRE/RLE/PDF, LRI/RLI/FSI/PDI, LRM/RLM)
// invisibly reorder terminal text, so they are stripped everywhere output is
// rendered one line at a time.
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;

export function stripTerminalEscapes(text: string): string {
  const stripControls = (s: string): string =>
    s.replace(CONTROL_CHARS_RE, "").replace(BIDI_CONTROL_RE, "");
  if (!text.includes("\u001b")) {
    return stripControls(text);
  }
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) !== 0x1b) {
      const nextEsc = text.indexOf("\u001b", i);
      if (nextEsc === -1) {
        out += text.slice(i);
        break;
      }
      out += text.slice(i, nextEsc);
      i = nextEsc;
      continue;
    }

    const next = text.charCodeAt(i + 1);
    if (next === 0x5b /* '[' CSI */) {
      let j = i + 2;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if (c >= 0x30 && c <= 0x3f) {
          j += 1;
        } else {
          break;
        }
      }
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if (c >= 0x20 && c <= 0x2f) {
          j += 1;
        } else {
          break;
        }
      }
      if (j < text.length) {
        const final = text.charCodeAt(j);
        if (final >= 0x40 && final <= 0x7e) {
          i = j + 1;
          continue;
        }
      }
      // Unterminated CSI: drop ESC and continue linearly.
      i += 1;
      continue;
    }

    if (next === 0x5d /* ']' OSC */) {
      let j = i + 2;
      let terminated = false;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if (c === 0x07 /* BEL */) {
          i = j + 1;
          terminated = true;
          break;
        }
        if (c === 0x1b && j + 1 < text.length && text.charCodeAt(j + 1) === 0x5c /* ST '\' */) {
          i = j + 2;
          terminated = true;
          break;
        }
        // Stop scanning if another ESC starts a new sequence instead of rescanning quadratically.
        if (c === 0x1b) {
          break;
        }
        j += 1;
      }
      if (!terminated) {
        // Drop the unclosed ESC] header and advance to where the scan stopped.
        i = j;
      }
      continue;
    }

    // Drop stray ESC.
    i += 1;
  }
  return stripControls(out);
}

/** Collapses whitespace and caps a one-line preview for console output. */
export function summarize(text: string, max = 80): string {
  if (max <= 0) return "";
  const flat = stripTerminalEscapes(text).replace(/\s+/g, " ").trim();
  // Slice by code point so multi-byte characters (e.g. emoji) are never split
  // into a lone surrogate and rendered as a replacement character.
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Builds a console reporter that prints timestamped `[doppo]`-prefixed lines for
 * server lifecycle, requests, turns, tools, compaction, and errors. Output is
 * intentionally terse so a long run stays scannable in one terminal.
 */
export function createConsoleReporter(
  options: ConsoleReporterOptions = {},
): ConsoleReporter {
  // The prefix becomes part of every output line: sanitize it through the
  // same control/bidi stripper as message bodies.
  const prefix = stripTerminalEscapes(options.prefix ?? "doppo").trim() || "doppo";
  const now = options.now ?? (() => Date.now());
  const write = options.write ?? ((line: string) => console.log(line));

  // Console output is always one physical line: strip escape sequences and turn
  // any stray line breaks (e.g. from a workspace path or URL) into spaces.
  const line = (msg: string) => {
    // Also fold Unicode line/paragraph separators: terminals and log viewers can
    // treat U+2028/U+2029 as newlines, which would break the one-line invariant.
    const safe = stripTerminalEscapes(msg).replace(/[\n\r\t\u2028\u2029]+/g, " ");
    write(`[${prefix}] ${formatClock(now())} ${safe}`);
  };

  return {
    serverStart(info) {
      line(`server listening on ${info.url}`);
      line(`workspace: ${info.workspace}`);
      line(`logs: ${info.logDir}`);
    },
    workspace(info) {
      line(`applyMode: ${info.applyMode}`);
      line(`staging: ${info.stagingPath}`);
      line(`source: ${info.sourcePath ?? "(none — scratch workspace)"}`);
    },
    subagentStart(info) {
      line(`[subagent:${info.id}] start: ${summarize(info.task, 100)}`);
    },
    subagentEnd(info) {
      const u = info.usage;
      const cached = Math.max(0, u.cachedInputTokens ?? 0);
      const input = Math.max(0, u.inputTokens);
      const rate =
        input > 0
          ? Math.min(100, Math.max(0, Math.round((cached / input) * 100)))
          : 0;
      line(
        `[subagent:${info.id}] ${info.status} turns=${info.turns} in=${formatTokens(
          u.inputTokens,
        )} out=${formatTokens(u.outputTokens)} cache=${formatTokens(cached)} (${rate}%) total=${formatTokens(
          u.totalTokens,
        )} ${info.durationMs}ms`,
      );
    },
    request(method, path, status, durationMs) {
      line(`${method} ${path} -> ${status} (${durationMs}ms)`);
    },
    turnStart(turn, maxSteps) {
      line(`turn ${turn}/${maxSteps} start`);
    },
    turnEnd(info) {
      const u = info.usage;
      const cache =
        u.cachedInputTokens && u.cachedInputTokens > 0
          ? ` cache=${formatTokens(u.cachedInputTokens)}`
          : "";
      line(
        `turn ${info.turn} end (in=${formatTokens(u.inputTokens)} out=${formatTokens(
          u.outputTokens,
        )}${cache} total=${formatTokens(info.totalUsage.totalTokens)} ${info.durationMs}ms)`,
      );
    },
    toolStart(name, argsSummary) {
      line(`tool ${name} ${summarize(argsSummary, 60)}`);
    },
    toolEnd(info) {
      const verdict = info.ok ? "ok" : "FAILED";
      line(
        `  -> ${info.name} ${verdict} (${info.durationMs}ms) ${summarize(
          info.outputSummary,
          70,
        )}`,
      );
    },
    compaction(info) {
      line(
        `auto-compaction: ${formatTokens(info.beforeTokens)} -> ${formatTokens(
          info.afterTokens,
        )} tok (turn ${info.turn})`,
      );
    },
    notice(text) {
      line(`notice: ${summarize(text, 120)}`);
    },
    error(text) {
      line(`ERROR: ${summarize(text, 160)}`);
    },
  };
}
