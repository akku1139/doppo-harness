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
  return Number(n ?? 0).toLocaleString("en-US");
}

// ANSI CSI/OSC escapes and C0/C1 control characters (except \t, \n, \r, which
// the whitespace collapsing below normalizes) can corrupt or inject into a
// terminal, so they are stripped before anything reaches the console.
const ANSI_ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

function stripTerminalEscapes(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHARS_RE, "");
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
  const prefix = options.prefix ?? "doppo";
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
      const cached = u.cachedInputTokens ?? 0;
      const rate = u.inputTokens > 0 ? Math.round((cached / u.inputTokens) * 100) : 0;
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
