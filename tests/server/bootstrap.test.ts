import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatServerUrl,
  resolvePackageRoot,
  resolveUiDir,
  startServer,
} from "../../src/server/bootstrap.js";
import { formatSseFrame } from "../../src/server/sse.js";

describe("resolveUiDir", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-ui-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function mkdirp(p: string) {
    fs.mkdirSync(p, { recursive: true });
  }
  function writeIndex(dir: string) {
    mkdirp(dir);
    fs.writeFileSync(path.join(dir, "index.html"), "<html></html>", "utf8");
  }

  it("finds dist/ui beside the compiled server bundle regardless of cwd", () => {
    // Simulates `doppo` launched from an unrelated directory (e.g. C:\Users\me).
    const moduleDir = path.join(tmpDir, "pkg", "dist", "server");
    mkdirp(moduleDir);
    const distUi = path.join(tmpDir, "pkg", "dist", "ui");
    writeIndex(distUi);
    const unrelatedRoot = path.join(tmpDir, "home");

    expect(resolveUiDir(unrelatedRoot, moduleDir)).toBe(path.resolve(distUi));
  });

  it("finds src/ui in the tsx/dev layout", () => {
    const moduleDir = path.join(tmpDir, "src", "server");
    mkdirp(moduleDir);
    const srcUi = path.join(tmpDir, "src", "ui");
    writeIndex(srcUi);

    expect(resolveUiDir(tmpDir, moduleDir)).toBe(path.resolve(srcUi));
  });

  it("falls back to <rootDir>/src/ui when the bundle has no ui assets", () => {
    const moduleDir = path.join(tmpDir, "pkg", "dist", "server");
    mkdirp(moduleDir);
    const rootDir = path.join(tmpDir, "project");
    const rootUi = path.join(rootDir, "src", "ui");
    writeIndex(rootUi);

    expect(resolveUiDir(rootDir, moduleDir)).toBe(path.resolve(rootUi));
  });
});

describe("resolvePackageRoot", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-pkg-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("walks up from the compiled module dir to the package root", () => {
    const pkg = path.join(tmpDir, "pkg");
    fs.mkdirSync(path.join(pkg, "dist", "server"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), "{}", "utf8");
    expect(resolvePackageRoot(path.join(pkg, "dist", "server"))).toBe(
      path.resolve(pkg),
    );
  });

  it("walks up from the tsx dev layout (src/server) to the package root", () => {
    const pkg = path.join(tmpDir, "pkg");
    fs.mkdirSync(path.join(pkg, "src", "server"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), "{}", "utf8");
    expect(resolvePackageRoot(path.join(pkg, "src", "server"))).toBe(
      path.resolve(pkg),
    );
  });
});

describe("formatServerUrl", () => {
  it("brackets IPv6 literals so the URL is valid", () => {
    expect(formatServerUrl("127.0.0.1", 8787)).toBe("http://127.0.0.1:8787");
    expect(formatServerUrl("::1", 8787)).toBe("http://[::1]:8787");
    expect(formatServerUrl("[::1]", 8787)).toBe("http://[::1]:8787");
  });
});

describe("formatSseFrame", () => {
  it("keeps a single data line for newlines in the payload", () => {
    const frame = formatSseFrame({ type: "notice", text: "a\nb\r\nc" });
    expect(frame.startsWith("data: ")).toBe(true);
    expect(frame.endsWith("\n\n")).toBe(true);
    expect(frame.slice("data: ".length, -2)).not.toContain("\n");
    const parsed = JSON.parse(frame.slice("data: ".length, -2)) as { text: string };
    expect(parsed.text).toBe("a\nb\r\nc");
  });

  it("escapes U+2028/U+2029 so JS line separators stay inside the JSON string", () => {
    const frame = formatSseFrame({ type: "notice", text: "a\u2028b\u2029c" });
    expect(frame).toContain("\\u2028");
    expect(frame).toContain("\\u2029");
    const parsed = JSON.parse(frame.slice("data: ".length, -2)) as { text: string };
    expect(parsed.text).toBe("a\u2028b\u2029c");
  });
});

describe("startServer", () => {
  let tmpDir: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "doppo-start-"));
    previousHome = process.env.DOPPO_HOME;
    process.env.DOPPO_HOME = path.join(tmpDir, "home");
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.DOPPO_HOME;
    else process.env.DOPPO_HOME = previousHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("falls back to loopback for a blank hostname and serves a valid URL", async () => {
    const started = await startServer({
      rootDir: path.join(tmpDir, "pkg"),
      port: 0,
      hostname: "   ",
      configPath: path.join(tmpDir, "home", "harness-config.json"),
      logsDir: path.join(tmpDir, "home", "logs"),
      threadsStorePath: path.join(tmpDir, "home", "data", "threads.json"),
      defaultWorkspaceRoot: path.join(tmpDir, "workspace"),
    });
    try {
      expect(started.hostname).toBe("127.0.0.1");
      expect(new URL(started.url).hostname).toBe("127.0.0.1");
      const res = await fetch(`${started.url}/api/settings`);
      expect(res.status).toBe(200);
    } finally {
      await started.close();
    }
  }, 20_000);

  it("creates a per-user skills dir under DOPPO_HOME by default", async () => {
    const home = path.join(tmpDir, "home");
    const started = await startServer({
      rootDir: path.join(tmpDir, "pkg"),
      port: 0,
      configPath: path.join(home, "harness-config.json"),
      logsDir: path.join(home, "logs"),
      threadsStorePath: path.join(home, "data", "threads.json"),
      defaultWorkspaceRoot: path.join(tmpDir, "workspace"),
    });
    try {
      expect(fs.existsSync(path.join(home, "skills"))).toBe(true);
    } finally {
      await started.close();
    }
  }, 20_000);

  it("honors an explicit skillsDir and creates it", async () => {
    const home = path.join(tmpDir, "home");
    const skills = path.join(tmpDir, "custom-skills");
    const started = await startServer({
      rootDir: path.join(tmpDir, "pkg"),
      port: 0,
      configPath: path.join(home, "harness-config.json"),
      logsDir: path.join(home, "logs"),
      threadsStorePath: path.join(home, "data", "threads.json"),
      skillsDir: skills,
      defaultWorkspaceRoot: path.join(tmpDir, "workspace"),
    });
    try {
      expect(fs.existsSync(skills)).toBe(true);
    } finally {
      await started.close();
    }
  }, 20_000);
});
