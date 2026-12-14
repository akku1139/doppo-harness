import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureRuntimeDirs,
  getDoppoHome,
  resolveRuntimePaths,
} from "../../src/config/paths.js";

describe("per-user runtime paths", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-paths-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults the home to <homeDir>/.doppo and honors DOPPO_HOME", () => {
    const homeDir = path.join(tmpDir, "home");
    expect(getDoppoHome({}, homeDir)).toBe(path.join(homeDir, ".doppo"));

    const override = path.join(tmpDir, "custom-home");
    expect(getDoppoHome({ DOPPO_HOME: override }, homeDir)).toBe(
      path.resolve(override),
    );
  });

  it("expands a leading ~ in DOPPO_HOME and other overrides", () => {
    const homeDir = path.join(tmpDir, "home");
    expect(getDoppoHome({ DOPPO_HOME: "~/doppo-alt" }, homeDir)).toBe(
      path.resolve(homeDir, "doppo-alt"),
    );

    const env = {
      DOPPO_CONFIG: "~/cfg/harness.json",
      DOPPO_LOGS_DIR: "~/log-alt",
    };
    const paths = resolveRuntimePaths({ env, homeDir });
    expect(paths.configPath).toBe(path.resolve(homeDir, "cfg/harness.json"));
    expect(paths.logsDir).toBe(path.resolve(homeDir, "log-alt"));
  });

  it("puts config/logs/data under the per-user home by default", () => {
    const homeDir = path.join(tmpDir, "home");
    const paths = resolveRuntimePaths({ env: {}, homeDir });
    const home = path.join(homeDir, ".doppo");
    expect(paths.home).toBe(home);
    expect(paths.configPath).toBe(path.join(home, "harness-config.json"));
    expect(paths.logsDir).toBe(path.join(home, "logs"));
    expect(paths.dataDir).toBe(path.join(home, "data"));
    expect(paths.skillsDir).toBe(path.join(home, "skills"));
    expect(paths.threadsStorePath).toBe(path.join(home, "data", "threads.json"));
  });

  it("puts skills under the per-user home and honors DOPPO_HOME", () => {
    const homeDir = path.join(tmpDir, "home");
    expect(resolveRuntimePaths({ env: {}, homeDir }).skillsDir).toBe(
      path.join(homeDir, ".doppo", "skills"),
    );

    const override = path.join(tmpDir, "custom-home");
    expect(
      resolveRuntimePaths({ env: { DOPPO_HOME: override }, homeDir }).skillsDir,
    ).toBe(path.join(path.resolve(override), "skills"));
  });

  it("prefers an explicit --config path, then DOPPO_CONFIG", () => {
    const homeDir = path.join(tmpDir, "home");
    const explicit = path.join(tmpDir, "explicit.json");
    expect(
      resolveRuntimePaths({ env: {}, homeDir, configPath: explicit }).configPath,
    ).toBe(path.resolve(explicit));

    const envPath = path.join(tmpDir, "env.json");
    expect(
      resolveRuntimePaths({ env: { DOPPO_CONFIG: envPath }, homeDir }).configPath,
    ).toBe(path.resolve(envPath));
  });

  it("uses an existing ~/.doppo config, else a package-local one", () => {
    const homeDir = path.join(tmpDir, "home");
    const home = path.join(homeDir, ".doppo");
    fs.mkdirSync(home, { recursive: true });
    const homeConfig = path.join(home, "harness-config.json");
    fs.writeFileSync(homeConfig, "{}", "utf8");
    expect(resolveRuntimePaths({ env: {}, homeDir }).configPath).toBe(homeConfig);

    // No home config: fall back to a package-local config (dev convenience).
    const home2 = path.join(tmpDir, "home2");
    const pkg = path.join(tmpDir, "pkg");
    fs.mkdirSync(pkg, { recursive: true });
    const pkgConfig = path.join(pkg, "harness-config.json");
    fs.writeFileSync(pkgConfig, "{}", "utf8");
    expect(
      resolveRuntimePaths({ env: {}, homeDir: home2, packageRoot: pkg }).configPath,
    ).toBe(pkgConfig);
  });

  it("treats whitespace-only overrides as unset", () => {
    const homeDir = path.join(tmpDir, "home");
    const paths = resolveRuntimePaths({
      env: { DOPPO_HOME: "   ", DOPPO_CONFIG: "  ", DOPPO_LOGS_DIR: " " },
      homeDir,
    });
    const home = path.join(homeDir, ".doppo");
    expect(paths.home).toBe(home);
    expect(paths.configPath).toBe(path.join(home, "harness-config.json"));
    expect(paths.logsDir).toBe(path.join(home, "logs"));
  });

  it("honors DOPPO_LOGS_DIR and creates the runtime directories", () => {    const homeDir = path.join(tmpDir, "home");
    const logs = path.join(tmpDir, "custom-logs");
    const paths = resolveRuntimePaths({
      env: { DOPPO_LOGS_DIR: logs },
      homeDir,
    });
    expect(paths.logsDir).toBe(path.resolve(logs));

    ensureRuntimeDirs(paths);
    expect(fs.existsSync(path.dirname(paths.configPath))).toBe(true);
    expect(fs.existsSync(paths.logsDir)).toBe(true);
    expect(fs.existsSync(paths.dataDir)).toBe(true);
    expect(fs.existsSync(paths.skillsDir)).toBe(true);
  });
});
