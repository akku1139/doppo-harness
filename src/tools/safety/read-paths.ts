import fs from "node:fs";
import path from "node:path";
import { resolveSafePath } from "./path-utils.js";

/**
 * Read-only multi-root path resolution for the /add-dir feature.
 *
 * A path is accepted when it stays inside the workspace root OR inside one of
 * the session's extra read-only directories. Resolution is existence-aware:
 * a relative path is first resolved (and bounded) against the workspace root,
 * and only when no such file exists there does it fall back to the registered
 * extra directories. Mutating tools must never use this helper — they keep
 * `resolveSafePath(rootDir, ...)` so extra directories can never be written
 * through them, and traversal out of any root stays blocked in every case.
 *
 * Throws the workspace-root error when no root accepts the path, so the tool
 * registry surfaces a clear `ERROR:` to the model.
 */

/** Minimal context shape needed for read-path resolution (satisfied by `ToolContext`). */
export interface ReadablePathContext {
  rootDir: string;
  session: { extraDirs?: readonly string[] };
}

export interface ReadPathResolution {
  /** Bounded absolute path of the resolved target. */
  absPath: string;
  /**
   * The root (workspace root or registered extra read-only dir) the path
   * resolved inside. Pass this — not the workspace root — into
   * `readBlockedReason` so sensitive files inside `/add-dir` directories
   * (`.env*`, `.git`, ...) are blocked exactly like inside the workspace.
   */
  matchedRoot: string;
}

function resolveReadPathWithRoot(
  rootDir: string,
  extraDirs: readonly string[],
  targetPath: string,
): ReadPathResolution {
  const trimmed = targetPath.trim();
  let rootError: unknown;
  let rootResolved: string | null = null;

  try {
    rootResolved = resolveSafePath(rootDir, trimmed);
    if (fs.existsSync(rootResolved)) {
      return { absPath: rootResolved, matchedRoot: rootDir };
    }
  } catch (err) {
    rootError = err;
  }

  for (const dir of extraDirs) {
    try {
      const candidate = resolveSafePath(dir, trimmed);
      if (fs.existsSync(candidate)) {
        return { absPath: candidate, matchedRoot: dir };
      }
    } catch {
      // try the next registered directory
    }
  }

  // Nothing matched anywhere: keep the bounded workspace-root resolution so
  // the natural ENOENT (or the traversal error) reaches the caller. Only the
  // COUNT of registered dirs is reported — never their paths, which could
  // leak private directory names into the model context.
  if (rootResolved) return { absPath: rootResolved, matchedRoot: rootDir };
  if (rootError instanceof Error) {
    const dirNote =
      extraDirs.length > 0
        ? ` (${extraDirs.length} registered read-only dir${extraDirs.length === 1 ? "" : "s"})`
        : "";
    throw new Error(`${rootError.message}${dirNote}`);
  }
  throw rootError;
}

/**
 * Resolves a read target against the workspace root and the session's
 * registered `/add-dir` roots, returning both the bounded absolute path and
 * the root that matched (for sensitive-path checks).
 */
export function resolveReadablePathWithRoot(
  ctx: ReadablePathContext,
  rawPath: string,
): ReadPathResolution {
  return resolveReadPathWithRoot(
    ctx.rootDir,
    ctx.session.extraDirs ?? [],
    rawPath,
  );
}

export function resolveReadPath(
  rootDir: string,
  extraDirs: readonly string[],
  targetPath: string,
): string {
  return resolveReadPathWithRoot(rootDir, extraDirs, targetPath).absPath;
}

/** Normalized absolute form used for deduplication and display. */
export function normalizeExtraDir(dir: string): string {
  return path.resolve(dir.trim());
}
