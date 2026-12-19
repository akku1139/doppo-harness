import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Recursively copies the browser UI assets into the build output so a
 * `dist/`-only deployment can still serve `GET /`, `/app.js`, `/sanitize.js`,
 * and any nested assets. Uses `fs.cpSync({ recursive: true })`, which is
 * portable across Windows, macOS, and Linux.
 *
 * Throws (non-zero exit when run as main) if the UI source directory is
 * missing instead of silently skipping the copy, and clears stale files from
 * the destination first so `dist/ui` always mirrors `src/ui` exactly.
 */
export function copyUiAssets(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(
      `UI source directory not found: ${srcDir} — expected src/ui to exist (run from the package root)`,
    );
  }
  // Remove stale files from a previous build so dist/ui mirrors src/ui.
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  // Resolve both sides through realpath so Windows junctions (npm link)
  // compare equal: argv[1] is the junction path, import.meta.url the target.
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(self);
  } catch {
    return path.resolve(entry) === self;
  }
})();

if (isMain) {
  try {
    const root = process.cwd();
    copyUiAssets(path.join(root, "src", "ui"), path.join(root, "dist", "ui"));
    console.log("Copied UI assets to dist/ui");
  } catch (err) {
    console.error(`[copy-ui] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
