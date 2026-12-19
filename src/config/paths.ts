import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Per-user runtime locations. Keys and settings live under the user's own home
 * directory (never in the package install dir and never shared between users).
 */
export interface RuntimePaths {
  /** `~/.doppo` (or `$DOPPO_HOME`) — per-user data root. */
  home: string;
  configPath: string;
  logsDir: string;
  dataDir: string;
  /** `~/.doppo/skills` (or `$DOPPO_HOME/skills`) — per-user skills root. */
  skillsDir: string;
  threadsStorePath: string;
}

export interface ResolveRuntimePathsOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Package install dir; used only as a dev fallback for an existing config. */
  packageRoot?: string;
  /** Explicit `--config` override. */
  configPath?: string;
}

/**
 * Resolves a user-supplied path, expanding a leading `~` (or `~/`, `~\`) to the
 * user's home directory. Without this, `DOPPO_HOME=~/.doppo-alt` would silently
 * become `<cwd>/~/.doppo-alt` instead of a directory under the user's home.
 */
function resolveUserPath(raw: string, homeDir: string): string {
  const value = raw.trim();
  const realHome = path.resolve(homeDir);
  if (value === "~") return realHome;
  if (/^~[\\/]/.test(value)) return path.resolve(realHome, value.slice(2));
  return path.resolve(value);
}

export function getDoppoHome(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const override = (env.DOPPO_HOME ?? "").trim();
  if (override) return resolveUserPath(override, homeDir);
  return path.join(homeDir, ".doppo");
}

/**
 * Resolves the config/logs/data paths for the current user.
 *
 * Config priority: explicit `--config` / `$DOPPO_CONFIG` → existing
 * `~/.doppo/harness-config.json` → an existing package-local config (dev
 * convenience only; released packages ship without one) → `~/.doppo` default.
 */
export function resolveRuntimePaths(
  options: ResolveRuntimePathsOptions = {},
): RuntimePaths {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const home = getDoppoHome(env, homeDir);
  const homeConfig = path.join(home, "harness-config.json");

  // An explicitly supplied `--config` must be a real path: whitespace-only
  // would otherwise silently fall through to $DOPPO_CONFIG / the default and
  // leave the user convinced their config was honored.
  if (options.configPath !== undefined && options.configPath.trim() === "") {
    throw new Error(
      `configPath must not be empty or whitespace-only (got ${JSON.stringify(options.configPath)}); pass a real file path or omit --config`,
    );
  }

  const explicit = (options.configPath ?? env.DOPPO_CONFIG ?? "").trim();
  let configPath: string;
  if (explicit) {
    configPath = resolveUserPath(explicit, homeDir);
  } else if (fs.existsSync(homeConfig)) {
    configPath = homeConfig;
  } else {
    const packageConfig = options.packageRoot
      ? path.join(path.resolve(options.packageRoot), "harness-config.json")
      : "";
    configPath =
      packageConfig && fs.existsSync(packageConfig) ? packageConfig : homeConfig;
  }

  const logsOverride = (env.DOPPO_LOGS_DIR ?? "").trim();
  const logsDir = logsOverride
    ? resolveUserPath(logsOverride, homeDir)
    : path.join(home, "logs");
  const dataDir = path.join(home, "data");
  const skillsDir = path.join(home, "skills");

  return {
    home,
    configPath,
    logsDir,
    dataDir,
    skillsDir,
    threadsStorePath: path.join(dataDir, "threads.json"),
  };
}

/** Creates the per-user directories the server writes to. */
export function ensureRuntimeDirs(paths: RuntimePaths): void {
  // `mode: 0o700` keeps per-user data private on POSIX; Windows ignores the
  // mode bit, so this is a safe no-op there.
  fs.mkdirSync(path.dirname(paths.configPath), { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.skillsDir, { recursive: true, mode: 0o700 });
}
