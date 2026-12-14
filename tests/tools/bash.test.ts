import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Session } from "../../src/core/session.js";
import {
  BASH_MAX_OUTPUT_CHARS,
  bashDescriptionForPlatform,
  buildChildEnv,
  capOutput,
  countCodePoints,
  createBashTool,
} from "../../src/tools/bash.js";

describe("bash output capping", () => {
  let tmpDir: string;
  let session: Session;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-bash-"));
    session = new Session();
  });

  afterEach(() => {
    // A killed PowerShell process can briefly hold the temp dir as its cwd on
    // Windows. Retry, then ignore a lingering EBUSY: the test assertions already
    // passed and the OS reclaims the throwaway temp dir.
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // temp dir still locked by a terminating child; safe to leave behind
    }
  });

  function ctx() {
    return {
      rootDir: tmpDir,
      session,
      abortSignal: new AbortController().signal,
    };
  }

  it("leaves short output untouched", () => {
    const res = capOutput("hello");
    expect(res).toEqual({ text: "hello", truncated: false });
  });

  it("caps oversize output keeping head and tail with a truncation marker", () => {
    const text = `${"H".repeat(12_000)}${"M".repeat(10_000)}${"T".repeat(12_000)}`;
    const res = capOutput(text, BASH_MAX_OUTPUT_CHARS);
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(BASH_MAX_OUTPUT_CHARS + 60);
    expect(res.text.startsWith("H")).toBe(true);
    expect(res.text.endsWith("T")).toBe(true);
    expect(res.text).toContain("文字省略");
    expect(res.text).not.toContain("M".repeat(200));
  });

  it("reports an omitted count that matches the characters actually dropped (surrogate pairs)", () => {
    // Each emoji is one code point but two UTF-16 units; a naive length-based
    // count would report 7000 omitted and could split a surrogate pair.
    const text = "😀".repeat(4000);
    const res = capOutput(text, 1000);
    expect(res.truncated).toBe(true);
    expect(res.text).toContain("(3000 文字省略)");
    expect(res.text).not.toContain("(7000 文字省略)");
    // head (600) + tail (400) code points are kept, never split.
    expect(res.text.startsWith("😀")).toBe(true);
    expect(res.text.endsWith("😀")).toBe(true);
  });

  it("counts dropped stream data when the true total exceeds the buffered text", () => {
    const buffered = "x".repeat(20_000);
    // The buffer held 20k chars, but the real stream produced 50k.
    const res = capOutput(buffered, 10_000, 50_000);
    expect(res.truncated).toBe(true);
    expect(res.text).toContain("(40000 文字省略)");
  });

  it("countCodePoints treats surrogate pairs as a single character", () => {
    expect(countCodePoints("abc")).toBe(3);
    expect(countCodePoints("😀")).toBe(1);
    expect(countCodePoints("あ😀い")).toBe(3);
  });

  it("caps a real command whose output exceeds the limit", async () => {
    const tool = createBashTool();
    const res = await tool.execute(
      { command: "Write-Output ('x' * 40000)" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output.length).toBeLessThan(BASH_MAX_OUTPUT_CHARS + 200);
    expect(res.output).toContain("文字省略");
  }, 20_000);

  it("keeps both the head and the true tail of a huge stream", async () => {
    const command =
      process.platform === "win32"
        ? "Write-Output ('A' * 20000); Write-Output ('B' * 20000); Write-Output 'TRUE-END-MARKER-XYZ'"
        : "head -c 20000 /dev/zero | tr '\\0' 'A'; head -c 20000 /dev/zero | tr '\\0' 'B'; echo; echo TRUE-END-MARKER-XYZ";
    const res = await createBashTool().execute({ command }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output.startsWith("A")).toBe(true);
    // The true end of the stream (not just the end of the first buffer) survives.
    expect(res.output.trimEnd().endsWith("TRUE-END-MARKER-XYZ")).toBe(true);
    expect(res.output).toContain("文字省略");
    expect(res.output.length).toBeLessThan(BASH_MAX_OUTPUT_CHARS + 200);
  }, 20_000);

  it("decodes non-ASCII command output as UTF-8", async () => {
    const command =
      process.platform === "win32"
        ? "Write-Output 'テスト日本語'"
        : "printf 'テスト日本語\\n'";
    const res = await createBashTool().execute({ command }, ctx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("テスト日本語");
  }, 20_000);

  it("honours a custom timeout and reports it", async () => {
    const tool = createBashTool();
    const started = Date.now();
    const res = await tool.execute(
      { command: "Start-Sleep -Seconds 10", timeout_ms: 1000 },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("タイムアウト");
    expect(Date.now() - started).toBeLessThan(9000);
  }, 20_000);

  it("does not launch a process when the abort signal is already aborted", async () => {
    const tool = createBashTool();
    const marker = path.join(tmpDir, "should-not-exist.txt");
    const command =
      process.platform === "win32"
        ? `New-Item -ItemType File -Path '${marker}' -Force | Out-Null`
        : `: > '${marker}'`;
    const ac = new AbortController();
    ac.abort();

    const res = await tool.execute(
      { command },
      { rootDir: tmpDir, session, abortSignal: ac.signal },
    );

    expect(res.ok).toBe(false);
    expect(res.output).toContain("aborted");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("uses an allowlist for child env and strips secrets such as GITHUB_TOKEN / NPM_TOKEN / AWS_SECRET_ACCESS_KEY", () => {
    const env = buildChildEnv({
      PATH: "/bin",
      LANG: "ja_JP.UTF-8",
      NORMAL_VAR: "not-allowlisted",
      DOPPO_HOME: "/secret",
      DOPPO_CONFIG: "/secret/config.json",
      OPENAI_API_KEY: "sk-openai",
      ANTHROPIC_API_KEY: "sk-anthropic",
      DEEPSEEK_API_KEY: "sk-deepseek",
      GITHUB_TOKEN: "ghp_secret",
      NPM_TOKEN: "npm_secret",
      AWS_SECRET_ACCESS_KEY: "aws_secret",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    } as NodeJS.ProcessEnv);

    expect(env.PATH).toBe("/bin");
    expect(env.LANG).toBe("ja_JP.UTF-8");
    expect(env.NORMAL_VAR).toBeUndefined();
    expect(env.DOPPO_HOME).toBeUndefined();
    expect(env.DOPPO_CONFIG).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();

    // Explicit extraAllowlist passes non-DOPPO variables through.
    const extended = buildChildEnv(
      {
        PATH: "/bin",
        NORMAL_VAR: "allowed-now",
        DOPPO_HOME: "/still-blocked",
      } as NodeJS.ProcessEnv,
      ["NORMAL_VAR", "DOPPO_HOME"],
    );
    expect(extended.NORMAL_VAR).toBe("allowed-now");
    expect(extended.DOPPO_HOME).toBeUndefined();
  });

  it("does not expose DOPPO_* or host tokens to a real child command", async () => {
    const tool = createBashTool();
    const doppoSecret = "super-secret-value";
    const ghToken = "ghp_real_child_secret";
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.DOPPO_SECRET = doppoSecret;
    process.env.GITHUB_TOKEN = ghToken;
    try {
      const command =
        process.platform === "win32"
          ? 'Write-Output "DOPPO_SECRET=$env:DOPPO_SECRET GITHUB_TOKEN=$env:GITHUB_TOKEN"'
          : 'echo "DOPPO_SECRET=$DOPPO_SECRET GITHUB_TOKEN=$GITHUB_TOKEN"';
      const res = await tool.execute({ command }, ctx());
      expect(res.ok).toBe(true);
      expect(res.output).toContain("DOPPO_SECRET=");
      expect(res.output).not.toContain(doppoSecret);
      expect(res.output).not.toContain(ghToken);
    } finally {
      delete process.env.DOPPO_SECRET;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }
  }, 20_000);

  it("aborts a running command promptly when the signal fires", async () => {
    const tool = createBashTool();
    const ac = new AbortController();
    const command =
      process.platform === "win32" ? "Start-Sleep -Seconds 10" : "sleep 10";
    const started = Date.now();
    const promise = tool.execute(
      { command },
      { rootDir: tmpDir, session, abortSignal: ac.signal },
    );
    setTimeout(() => ac.abort(), 100);

    const res = await promise;
    expect(res.ok).toBe(false);
    expect(res.output).toContain("aborted");
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);

  describe("bash approval gate", () => {
    it("allows safe commands without prompting in dangerous mode", async () => {
      const tool = createBashTool();
      let asked = 0;
      const command =
        process.platform === "win32" ? "Write-Output 'safe-ok'" : "echo safe-ok";
      const res = await tool.execute(
        { command },
        {
          ...ctx(),
          bashApprovalMode: "dangerous",
          requestBashApproval: async () => {
            asked += 1;
            return { approved: true };
          },
        },
      );
      expect(asked).toBe(0);
      expect(res.ok).toBe(true);
      expect(res.output).toContain("safe-ok");
    }, 20_000);

    it("denies dangerous commands when requestBashApproval rejects without spawning", async () => {
      const tool = createBashTool();
      const marker = path.join(tmpDir, "denied-marker.txt");
      let capturedReasons: string[] = [];
      const res = await tool.execute(
        { command: `rm -rf "${marker}"` },
        {
          ...ctx(),
          bashApprovalMode: "dangerous",
          requestBashApproval: async (req) => {
            capturedReasons = req.reasons;
            return { approved: false, reason: "テストで拒否" };
          },
        },
      );
      expect(capturedReasons.length).toBeGreaterThan(0);
      expect(res.ok).toBe(false);
      expect(res.output).toContain("bash approval denied");
      expect(res.output).toContain("テストで拒否");
    });

    it("fails closed when approval is required but no callback is provided", async () => {
      const tool = createBashTool();
      const res = await tool.execute(
        { command: "git push origin main" },
        { ...ctx(), bashApprovalMode: "dangerous" },
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("bash approval denied");
    });

    it("prompts for every command when mode is always and executes when approved", async () => {
      const tool = createBashTool();
      let asked = 0;
      const command =
        process.platform === "win32" ? "Write-Output 'always-ok'" : "echo always-ok";
      const res = await tool.execute(
        { command },
        {
          ...ctx(),
          bashApprovalMode: "always",
          requestBashApproval: async () => {
            asked += 1;
            return { approved: true };
          },
        },
      );
      expect(asked).toBe(1);
      expect(res.ok).toBe(true);
      expect(res.output).toContain("always-ok");
    }, 20_000);

    it("returns timeout denial when approval times out", async () => {
      const tool = createBashTool();
      const res = await tool.execute(
        { command: "npm publish" },
        {
          ...ctx(),
          bashApprovalMode: "dangerous",
          requestBashApproval: async () => ({
            approved: false,
            timedOut: true,
          }),
        },
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("タイムアウト");
    });
  });

  it("adapts the static bash tool description to the host OS", () => {
    expect(bashDescriptionForPlatform("win32")).toContain("PowerShell");
    expect(bashDescriptionForPlatform("linux")).toContain("sh");
    expect(bashDescriptionForPlatform("linux")).not.toContain("PowerShell");
    expect(bashDescriptionForPlatform("darwin")).toContain("sh");
  });
});
