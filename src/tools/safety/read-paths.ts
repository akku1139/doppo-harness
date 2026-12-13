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
export function resolveReadPath(
  rootDir: string,
  extraDirs: readonly string[],
  targetPath: string,
): string {
  const trimmed = targetPath.trim();
  let rootError: unknown;
  let rootResolved: string | null = null;

  try {
    rootResolved = resolveSafePath(rootDir, trimmed);
    if (fs.existsSync(rootResolved)) return rootResolved;
  } catch (err) {
    rootError = err;
  }

  for (const dir of extraDirs) {
    try {
      const candidate = resolveSafePath(dir, trimmed);
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // try the next registered directory
    }
  }

  // Nothing matched anywhere: keep the bounded workspace-root resolution so
  // the natural ENOENT (or the traversal error) reaches the caller.
  if (rootResolved) return rootResolved;
  if (rootError instanceof Error) {
    throw new Error(
      `${rootError.message} (registered read-only dirs: ${extraDirs.length > 0 ? extraDirs.join(", ") : "none"})`,
    );
  }
  throw rootError;
}

/** Normalized absolute form used for deduplication and display. */
export function normalizeExtraDir(dir: string): string {
  return path.resolve(dir.trim());
}
