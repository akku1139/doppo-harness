import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Recursively copies the browser UI assets into the build output so a
 * `dist/`-only deployment can still serve `GET /`, `/app.js`, `/sanitize.js`,
 * and any nested assets. Uses `fs.cpSync({ recursive: true })`, which is
 * portable across Windows, macOS, and Linux.
 */
export function copyUiAssets(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const root = process.cwd();
  copyUiAssets(path.join(root, "src", "ui"), path.join(root, "dist", "ui"));
  console.log("Copied UI assets to dist/ui");
}
