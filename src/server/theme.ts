import fs from "node:fs";
import path from "node:path";
import { isWithinRoot, resolveSafePath } from "../tools/safety/path-utils.js";

export const THEME_DIR_NAME = "theme";
export const THEME_CUSTOM_CSS = "custom.css";
export const THEME_EXAMPLE_CSS = "custom.example.css";

/** Only images and fonts are served (no scripts, no arbitrary files). */
const ASSET_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

export const THEME_EXAMPLE_CSS_CONTENT = `/* ==========================================================================
   doppo — user theme (served at /api/theme/custom.css with no-store)
   Edit this alongside data/theme/assets/*. Everything here is local-only.
   ========================================================================== */

:root {
  /* Core palette — override any of these. */
  --canvas: #0c0e12;
  --surface: #12151c;
  --surface-2: #161a22;
  --surface-hover: #1a1f29;
  --border: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.14);
  --text: #e6eaf2;
  --muted: #8b95a7;
  --dim: #5f6b7d;
  --accent: #5b8cff;
  --success: #34d399;
  --error: #f87171;
  --warning: #fbbf24;
}

/* ---- Sample: background wallpaper + translucent glass --------------------
   Put wallpaper.jpg under data/theme/assets/, then uncomment:

body {
  background-image: url("/api/theme/assets/wallpaper.jpg");
  background-size: cover;
  background-attachment: fixed;
}

.app-shell {
  background: transparent;
}

.sidebar,
.inspector {
  background: rgba(18, 21, 28, 0.62);
  backdrop-filter: blur(18px);
}

.composer-box,
.topbar {
  background: rgba(22, 26, 34, 0.72);
  backdrop-filter: blur(14px);
}
------------------------------------------------------------------------- */
`;

export interface ThemePaths {
  dir: string;
  customCss: string;
  exampleCss: string;
  assetsDir: string;
}

export function themePaths(dataDir: string): ThemePaths {
  const dir = path.join(dataDir, THEME_DIR_NAME);
  return {
    dir,
    customCss: path.join(dir, THEME_CUSTOM_CSS),
    exampleCss: path.join(dir, THEME_EXAMPLE_CSS),
    assetsDir: path.join(dir, "assets"),
  };
}

/**
 * Creates `data/theme/assets/` and writes `custom.example.css` once, without
 * overwriting an existing template or custom theme.
 */
export function ensureThemeScaffold(dataDir: string): void {
  const paths = themePaths(dataDir);
  fs.mkdirSync(paths.assetsDir, { recursive: true });
  if (!fs.existsSync(paths.exampleCss)) {
    fs.writeFileSync(paths.exampleCss, THEME_EXAMPLE_CSS_CONTENT, "utf8");
  }
}

/** Returns the user's custom CSS, or "" when they have not created it yet. */
export function readCustomThemeCss(dataDir: string): string {
  const paths = themePaths(dataDir);
  // Fail closed if `custom.css` is a symlink/junction or resolves outside the
  // theme directory: the server must only ever read a file the user placed there.
  try {
    const stat = fs.lstatSync(paths.customCss);
    // Only a regular file is a theme: refuse links and any special file.
    if (stat.isSymbolicLink() || !stat.isFile()) return "";
  } catch {
    return "";
  }
  try {
    const realDir = fs.realpathSync(paths.dir);
    const realCss = fs.realpathSync(paths.customCss);
    if (!isWithinRoot(realDir, realCss)) return "";
  } catch {
    return "";
  }
  try {
    return fs.readFileSync(paths.customCss, "utf8");
  } catch {
    return "";
  }
}

export interface ThemeAsset {
  absPath: string;
  contentType: string;
}

/**
 * Resolves `filename` inside `data/theme/assets/`. Rejects traversal, nested
 * paths, and any extension outside the image/font whitelist.
 */
export function resolveThemeAsset(
  dataDir: string,
  filename: string,
): ThemeAsset | null {
  const name = (filename ?? "").trim();
  if (!name) return null;
  // Single path segment only: no separators, no parent traversal, no NUL.
  // `:` is rejected too: on Windows it opens an alternate data stream
  // (`bg.png:secret`) rather than a plain file in assets/.
  if (
    name !== path.basename(name) ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.includes(":") ||
    name.startsWith(".") ||
    /[. ]$/.test(name)
  ) {
    return null;
  }
  const ext = path.extname(name).toLowerCase();
  const contentType = ASSET_CONTENT_TYPES[ext];
  if (!contentType) return null;

  const assetsDir = themePaths(dataDir).assetsDir;
  let absPath: string;
  try {
    absPath = resolveSafePath(assetsDir, name);
    // Refuse symlinks/junctions outright: a link could point at any file.
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) return null;
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  // Fail closed: even if no symlink is present, confirm both real paths agree
  // that the asset lives inside the assets directory.
  try {
    const realAssets = fs.realpathSync(assetsDir);
    const realAbs = fs.realpathSync(absPath);
    if (!isWithinRoot(realAssets, realAbs)) return null;
  } catch {
    return null;
  }
  return { absPath, contentType };
}
