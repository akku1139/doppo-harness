import fs from "node:fs";
import path from "node:path";

/**
 * Canonicalizes a filesystem path for use as a session-cache key. Resolves to an
 * absolute path and, on case-insensitive platforms (Windows), lowercases it so
 * `C:\Foo\a.ts` and `c:\foo\A.TS` map to the same entry.
 */
export function normalizeFsPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Whether `target` is the workspace root itself or nested inside it. Uses
 * `path.relative` so `root/../sibling` and absolute escapes are both rejected,
 * while a sibling whose name merely starts with `..` (e.g. `root/..foo`) is not.
 */
export function isWithinRoot(rootDir: string, target: string): boolean {
  const root = path.resolve(rootDir);
  const rel = path.relative(root, path.resolve(target));
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/**
 * Returns the real path of `targetPath`, or of its nearest existing ancestor
 * when it does not exist yet. This lets us detect a symlink/junction anywhere
 * along the path without requiring the leaf to be present.
 */
function nearestRealPath(targetPath: string): string {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      return fs.realpathSync(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Resolves `targetPath` against `rootDir` and refuses any path that escapes the
 * active workspace root, including escapes reached through a symlink or
 * junction. Relative paths resolve under the root; absolute paths are allowed
 * only when they stay inside it. Throws on traversal so the tool registry
 * surfaces a clear `ERROR:` to the model.
 */
export function resolveSafePath(rootDir: string, targetPath: string): string {
  const trimmed = targetPath.trim();
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(rootDir, trimmed);
  if (!isWithinRoot(rootDir, resolved)) {
    throw new Error(
      `path traversal blocked: ${resolved} is outside the workspace root ${path.resolve(rootDir)}`,
    );
  }

  // Re-validate against the real filesystem path. `rootDir` may itself be a
  // symlink (e.g. /tmp on macOS), so resolve its real path first, then confirm
  // the resolved target's real location stays inside it.
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    realRoot = path.resolve(rootDir);
  }
  const realTarget = nearestRealPath(resolved);
  if (!isWithinRoot(realRoot, realTarget)) {
    throw new Error(
      `path traversal blocked: ${resolved} resolves outside the workspace root ${path.resolve(rootDir)}`,
    );
  }
  return resolved;
}
