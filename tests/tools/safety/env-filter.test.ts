import { describe, expect, it } from "vitest";
import { buildSafeChildEnv } from "../../../src/tools/safety/env-filter.js";

describe("buildSafeChildEnv", () => {
  it("drops secrets and keeps OS, locale, and dev-tool variables", () => {
    const out = buildSafeChildEnv(
      {
        PATH: "/usr/local/bin:/usr/bin",
        SystemRoot: "C:\\Windows",
        LANG: "ja_JP.UTF-8",
        NVM_DIR: "/home/me/.nvm",
        GOPATH: "/home/me/go",
        http_proxy: "http://proxy:8080",
        PAGER: "less",
        GITHUB_TOKEN: "ghp_x",
        NPM_TOKEN: "npm_x",
        AWS_SECRET_ACCESS_KEY: "aws_x",
        NODE_AUTH_TOKEN: "node_x",
        DOPPO_API_KEY: "doppo_x",
        npm_config__authToken: "npm_x",
        RANDOM_VAR: "nope",
      },
      { platform: "linux" },
    );

    expect(out.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(out.SystemRoot).toBe("C:\\Windows");
    expect(out.LANG).toBe("ja_JP.UTF-8");
    expect(out.NVM_DIR).toBe("/home/me/.nvm");
    expect(out.GOPATH).toBe("/home/me/go");
    expect(out.http_proxy).toBe("http://proxy:8080");
    expect(out.PAGER).toBe("less");

    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.NPM_TOKEN).toBeUndefined();
    expect(out.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(out.NODE_AUTH_TOKEN).toBeUndefined();
    expect(out.DOPPO_API_KEY).toBeUndefined();
    expect(out.npm_config__authToken).toBeUndefined();
    expect(out.RANDOM_VAR).toBeUndefined();
  });

  it("adds non-interactive defaults when absent", () => {
    const out = buildSafeChildEnv({ PATH: "/usr/bin" }, { platform: "linux" });
    expect(out.GIT_TERMINAL_PROMPT).toBe("0");
    expect(out.GIT_PAGER).toBe("cat");
    expect(out.PAGER).toBe("cat");
  });

  it("collapses case-insensitive duplicates on win32 and preserves spelling", () => {
    const out = buildSafeChildEnv(
      {
        PATH: "first",
        Path: "second",
        SystemRoot: "C:\\Windows",
      },
      { platform: "win32" },
    );

    const pathKeys = Object.keys(out).filter((key) => key.toUpperCase() === "PATH");
    expect(pathKeys).toHaveLength(1);
    expect(pathKeys[0]).toBe("PATH");
    expect(out.PATH).toBe("first");
    expect(out.SystemRoot).toBe("C:\\Windows");
    expect(out.SYSTEMROOT).toBeUndefined();
  });

  it("does not add a default duplicate for a differently-cased existing key", () => {
    const out = buildSafeChildEnv({ pager: "more" }, { platform: "win32" });
    const pagerKeys = Object.keys(out).filter((key) => key.toUpperCase() === "PAGER");
    expect(pagerKeys).toHaveLength(1);
    expect(out.pager).toBe("more");
  });

  it("allows extra allowlist entries by exact match only, except DOPPO_*", () => {
    const out = buildSafeChildEnv(
      {
        ALLOWED_ONE: "1",
        ALLOWED_TOO: "2",
        MY_TOKEN: "4",
        DOPPO_HIDDEN: "3",
      },
      {
        platform: "linux",
        extraAllowlist: ["ALLOWED_ONE", "MY_TOKEN", "DOPPO_HIDDEN"],
      },
    );

    expect(out.ALLOWED_ONE).toBe("1");
    expect(out.ALLOWED_TOO).toBeUndefined();
    expect(out.MY_TOKEN).toBe("4");
    expect(out.DOPPO_HIDDEN).toBeUndefined();
  });

  it("applies the overlay last, bypassing the deny patterns", () => {
    const out = buildSafeChildEnv(
      { PATH: "/usr/bin" },
      {
        platform: "linux",
        overlay: {
          PATH: "/custom/bin",
          EXTRA_HEADER: "x",
          DOPPO_API_KEY: "overlay",
        },
      },
    );

    expect(out.PATH).toBe("/custom/bin");
    expect(out.EXTRA_HEADER).toBe("x");
    expect(out.DOPPO_API_KEY).toBe("overlay");
    expect(out.GIT_TERMINAL_PROMPT).toBe("0");
  });
});
