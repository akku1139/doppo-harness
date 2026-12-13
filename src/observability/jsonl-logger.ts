import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { ToolCall, TurnUsage } from "../core/types.js";

export type LogEntry = { subagentId?: string } & (
  | {
      type: "session_start";
      timestamp: string;
      model: string;
      endpointUrl: string;
      toolProtocol: string;
      maxSteps: number;
    }
  | {
      type: "turn";
      timestamp: string;
      turn: number;
      assistantText: string | null;
      toolCalls: ToolCall[];
      usage: TurnUsage;
      durationMs: number;
    }
  | {
      type: "tool";
      timestamp: string;
      turn: number;
      name: string;
      args: string;
      ok: boolean;
      durationMs: number;
      outputChars: number;
      truncated: boolean;
      error?: string;
    }
  | {
      type: "circuit_breaker";
      timestamp: string;
      turn: number;
      toolName: string;
      argsKey: string;
      consecutiveErrors: number;
    }
  | {
      type: "compaction";
      timestamp: string;
      turn: number;
      beforeTokens: number;
      afterEstimatedTokens: number;
      summaryPreview: string;
    }
  | {
      type: "turn_recovery";
      timestamp: string;
      turn: number;
      attempt: number;
      maxAttempts: number;
      assistantText: string | null;
    }
  | {
      type: "protocol_fallback";
      timestamp: string;
      turn: number;
      reason: string;
    }
  | {
      type: "auto_continue";
      timestamp: string;
      turn: number;
      used: number;
      max: number;
      stopped_by_cap?: boolean;
    }
  | {
      type: "title_summary";
      timestamp: string;
      threadId: string;
      usage: TurnUsage;
      status: "ok" | "empty" | "aborted" | "error";
    }
  | {
      type: "session_end";
      timestamp: string;
      reason:
        | "completed"
        | "max_steps"
        | "stopped"
        | "audit_failed"
        | "circuit_breaker"
        | "error";
      totalTurns: number;
      totalUsage: TurnUsage;
      error?: string;
    }
);

export interface LogWriter {
  readonly filePath: string;
  write(entry: LogEntry): Promise<void>;
  forSubagent?(subagentId: string): LogWriter;
}

/**
 * Removes secrets from an endpoint URL before it is persisted: userinfo
 * (`user:pass@`) and the entire query string (e.g. `?api_key=...`) plus the
 * fragment are dropped. Non-URL strings fall back to a conservative strip.
 */
export function sanitizeEndpointUrl(raw: string): string {
  if (!raw) return raw;
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return raw.replace(/\/\/[^/]*@/, "//").replace(/[?#].*$/, "");
  }
}

/**
 * A caller-supplied session id becomes part of a file name, so reduce it to a
 * safe token: strip path separators / traversal / control characters and cap its
 * length. An id that sanitizes to nothing falls back to the random suffix.
 */
function safeSessionId(sessionId?: string): string | undefined {
  if (!sessionId) return undefined;
  const cleaned = sessionId
    .replace(/[^A-Za-z0-9._-]/g, "")
    .replace(/^\.+/, "")
    .slice(0, 48);
  return cleaned || undefined;
}

function buildSessionFileName(sessionId?: string): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+$/, "")
    .replace("T", "-");
  const suffix = safeSessionId(sessionId) ?? crypto.randomBytes(4).toString("hex");
  return `session-${stamp}-${suffix}.jsonl`;
}

/**
 * Appends structured per-turn, tool, and token-usage events as JSONL lines.
 */
export class JsonlLogger implements LogWriter {
  readonly filePath: string;
  private dirReady = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly logsDir: string,
    sessionId?: string,
  ) {
    this.filePath = path.join(logsDir, buildSessionFileName(sessionId));
  }

  forSubagent(subagentId: string): LogWriter {
    return {
      filePath: this.filePath,
      write: (entry: LogEntry) => this.write({ ...entry, subagentId }),
    };
  }

  write(entry: LogEntry): Promise<void> {
    // Never persist endpoint credentials or query-string secrets (API keys).
    const safeEntry: LogEntry =
      entry.type === "session_start"
        ? { ...entry, endpointUrl: sanitizeEndpointUrl(entry.endpointUrl) }
        : entry;
    const line = `${JSON.stringify(safeEntry)}\n`;
    const next = this.writeChain.then(async () => {
      if (!this.dirReady) {
        await fs.mkdir(this.logsDir, { recursive: true });
        this.dirReady = true;
      }
      await fs.appendFile(this.filePath, line, "utf8");
    });
    // Keep the chain alive after a failure: a single rejected write must not
    // poison every subsequent write. The caller still sees the real rejection.
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}
