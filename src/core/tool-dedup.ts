import path from "node:path";
import { normalizeFsPath } from "../tools/safety/path-utils.js";
import { canonicalizeArgs } from "./circuit-breaker.js";

/**
 * Tools whose identical re-invocation can never be safely collapsed, because the
 * result depends on state the agent may have changed since.
 */
const NON_DEDUPABLE_TOOLS = new Set([
  "bash",
  "edit_file",
  "write_file",
  "apply_patch",
  "update_scratchpad",
  "spawn_subagent",
  "write_memory",
  "update_goal_state",
  // `read_memory` reads persisted state that `write_memory` can change mid-run;
  // collapsing a repeat read to "identical to earlier" would hide fresh content.
  "read_memory",
]);

const DIRECTORY_SCOPED_TOOLS = new Set([
  "find_files",
  "grep_search",
  "list_dir",
  "repo_overview",
]);

export interface DedupLookup {
  duplicate: boolean;
  turn: number;
}

export interface ToolCallDeduplicatorOptions {
  window?: number;
  rootDir?: string;
}

interface Recorded {
  toolName: string;
  turn: number;
  paths: string[];
}

/**
 * Tracks read-only tool calls (same tool + same canonical arguments) so repeat
 * invocations within a recent window can be answered by pointing at the earlier
 * result instead of appending another large tool output to the history.
 *
 * History itself is never rewritten — only the new result is collapsed — so the
 * provider's prefix prompt cache stays warm.
 */
export class ToolCallDeduplicator {
  private readonly window: number;
  private readonly rootDir: string;
  private readonly seen = new Map<string, Recorded>();

  constructor(opts: ToolCallDeduplicatorOptions = {}) {
    this.window = opts.window ?? 8;
    this.rootDir = opts.rootDir ? path.resolve(opts.rootDir) : process.cwd();
  }

  private key(toolName: string, args: unknown): string {
    return `${toolName}::${canonicalizeArgs(args)}`;
  }

  private normalizePath(raw: string): string {
    return normalizeFsPath(path.resolve(this.rootDir, raw.trim()));
  }

  private extractReadPaths(toolName: string, args: unknown): string[] {
    if (!args || typeof args !== "object") return [];
    const record = args as Record<string, unknown>;
    if (toolName === "read_file" && typeof record.path === "string" && record.path.trim()) {
      return [this.normalizePath(record.path)];
    }
    if (toolName === "read_files" && Array.isArray(record.paths)) {
      return record.paths
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        .map((p) => this.normalizePath(p));
    }
    return [];
  }

  private extractMutatedPaths(toolName: string, args: unknown): Set<string> | null {
    if (toolName === "bash" || !args || typeof args !== "object") {
      return null;
    }
    const record = args as Record<string, unknown>;
    if (typeof record.path === "string" && record.path.trim()) {
      return new Set([this.normalizePath(record.path)]);
    }
    if (toolName === "apply_patch" && Array.isArray(record.edits) && record.edits.length > 0) {
      const paths = new Set<string>();
      for (const edit of record.edits) {
        if (
          !edit ||
          typeof edit !== "object" ||
          typeof (edit as { path?: unknown }).path !== "string" ||
          !(edit as { path: string }).path.trim()
        ) {
          return null;
        }
        paths.add(this.normalizePath((edit as { path: string }).path));
      }
      return paths.size > 0 ? paths : null;
    }
    return null;
  }

  findDuplicate(toolName: string, args: unknown, currentTurn: number): DedupLookup {
    if (NON_DEDUPABLE_TOOLS.has(toolName)) {
      return { duplicate: false, turn: -1 };
    }
    const hit = this.seen.get(this.key(toolName, args));
    if (!hit) {
      return { duplicate: false, turn: -1 };
    }
    if (currentTurn - hit.turn > this.window) {
      return { duplicate: false, turn: -1 };
    }
    return { duplicate: true, turn: hit.turn };
  }

  record(toolName: string, args: unknown, turn: number): void {
    if (NON_DEDUPABLE_TOOLS.has(toolName)) return;
    this.seen.set(this.key(toolName, args), {
      toolName,
      turn,
      paths: this.extractReadPaths(toolName, args),
    });
  }

  /**
   * Drops cached results a mutation may have invalidated. A write to known
   * path(s) clears matching `read_file` / `read_files` entries plus any
   * directory-wide searches (`find_files` / `grep_search` / `list_dir` /
   * `repo_overview`); an opaque mutation (bash, unparsable args) clears
   * everything, since its scope is unknown.
   */
  recordMutation(toolName: string, args: unknown, _turn: number): void {
    const mutatedPaths = this.extractMutatedPaths(toolName, args);
    if (!mutatedPaths) {
      this.seen.clear();
      return;
    }

    for (const [key, entry] of this.seen.entries()) {
      if (entry.toolName === "read_file" || entry.toolName === "read_files") {
        if (entry.paths.some((p) => mutatedPaths.has(p))) {
          this.seen.delete(key);
        }
      } else if (DIRECTORY_SCOPED_TOOLS.has(entry.toolName)) {
        this.seen.delete(key);
      }
    }
  }

  reset(): void {
    this.seen.clear();
  }
}

/**
 * Marker used in place of a duplicated tool output so the agent knows the result
 * is unchanged from an earlier call and should be looked up above.
 */
export function duplicateResultMarker(toolName: string, _turn: number): string {
  return `[Deduplicated: identical ${toolName} call already ran earlier in this session. Refer to the previous output above.]`;
}
