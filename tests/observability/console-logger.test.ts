import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConsoleReporter,
  summarize,
} from "../../src/observability/console-logger.js";
import { parseCliArgs, parsePort } from "../../src/cli.js";

function newReporter() {
  const lines: string[] = [];
  const reporter = createConsoleReporter({
    now: () => Date.UTC(2026, 11, 7, 3, 4, 5),
    write: (line) => lines.push(line),
  });
  return { reporter, lines };
}

describe("console reporter", () => {
  it("prefixes lines with [doppo] and a timestamp", () => {
    const { reporter, lines } = newReporter();
    reporter.turnStart?.(3, 60);
    // Local clock formatting depends on the machine TZ; just assert the shape.
    expect(lines[0]).toMatch(/^\[doppo\] \d{2}:\d{2}:\d{2} turn 3\/60 start$/);
  });

  it("reports turn usage including cache tokens when present", () => {
    const { reporter, lines } = newReporter();
    reporter.turnEnd?.({
      turn: 2,
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        cachedInputTokens: 800,
      },
      totalUsage: { inputTokens: 1500, outputTokens: 300, totalTokens: 1800 },
      durationMs: 1500,
    });
    expect(lines[0]).toContain("turn 2 end");
    expect(lines[0]).toContain("in=1,000");
    expect(lines[0]).toContain("out=200");
    expect(lines[0]).toContain("cache=800");
    expect(lines[0]).toContain("total=1,800");
    expect(lines[0]).toContain("1500ms");
  });

  it("collapses long tool output to a single short line", () => {
    const { reporter, lines } = newReporter();
    reporter.toolEnd?.({
      name: "read_file",
      ok: true,
      durationMs: 12,
      outputSummary: "line one\nline two\n".repeat(50),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("read_file ok");
    expect(lines[0]!.length).toBeLessThan(200);
  });

  it("summarize collapses whitespace and truncates with an ellipsis", () => {
    expect(summarize("a\n\n  b\tc")).toBe("a b c");
    const out = summarize("x".repeat(200), 10);
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBe(10);
  });

  it("strips ANSI escapes and control characters from previews", () => {
    expect(summarize("\u001b[31mred\u001b[0m text")).toBe("red text");
    expect(summarize("a\u0000b\u0007c")).toBe("abc");
  });

  it("never splits surrogate pairs when truncating", () => {
    expect(summarize("😀😀😀", 2)).toBe("😀…");
  });

  it("returns an empty preview for a non-positive limit", () => {
    expect(summarize("abcdef", 0)).toBe("");
  });

  it("reports subagent start/end with a [subagent:<id>] prefix", () => {
    const { reporter, lines } = newReporter();
    reporter.subagentStart?.({ id: "ab12cd", task: "auth の影響範囲を調査" });
    reporter.subagentEnd?.({
      id: "ab12cd",
      status: "completed",
      turns: 4,
      usage: { inputTokens: 1200, outputTokens: 200, totalTokens: 1400, cachedInputTokens: 900 },
      durationMs: 2345,
    });
    expect(lines[0]).toContain("[subagent:ab12cd] start:");
    expect(lines[0]).toContain("auth の影響範囲を調査");
    expect(lines[1]).toContain("[subagent:ab12cd] completed");
    expect(lines[1]).toContain("turns=4");
    expect(lines[1]).toContain("cache=900 (75%)");
    expect(lines[1]).toContain("2345ms");
  });

  it("reports the shadow workspace staging/source paths and applyMode", () => {
    const { reporter, lines } = newReporter();
    reporter.workspace?.({
      applyMode: "approval",
      stagingPath: "/home/u/workspace/doppo-workspace/app-abc123",
      sourcePath: "/home/u/projects/app",
    });
    expect(lines[0]).toContain("applyMode: approval");
    expect(lines[1]).toContain("staging: /home/u/workspace/doppo-workspace/app-abc123");
    expect(lines[2]).toContain("source: /home/u/projects/app");

    reporter.workspace?.({ applyMode: "auto", stagingPath: "/w", sourcePath: null });
    expect(lines[3]).toContain("applyMode: auto");
    expect(lines[4]).toContain("staging: /w");
    expect(lines[5]).toContain("(none");
  });

  it("reports compaction and errors on one line each", () => {
    const { reporter, lines } = newReporter();
    reporter.compaction?.({ turn: 5, beforeTokens: 180500, afterTokens: 4200 });
    reporter.error?.("boom\nstack");
    expect(lines[0]).toContain("auto-compaction: 180,500 -> 4,200 tok");
    expect(lines[1]).toContain("ERROR: boom stack");
  });

  it("never emits terminal escape sequences, even from raw paths or ids", () => {
    const { reporter, lines } = newReporter();
    reporter.request?.("GET", "/api/\u001b[2Jx", 200, 1);
    reporter.error?.("\u001b[31mboom\u001b[0m\nstack");
    for (const line of lines) {
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\n");
    }
    expect(lines[1]).toContain("ERROR: boom stack");
  });
});

describe("cli arg parsing", () => {
  it("parses port, host, config, no-open and help", () => {
    expect(parseCliArgs([])).toEqual({});
    expect(parseCliArgs(["--port", "9000"])).toEqual({ port: 9000 });
    expect(parseCliArgs(["-p", "8080", "--host", "0.0.0.0"])).toEqual({
      port: 8080,
      hostname: "0.0.0.0",
    });
    expect(parseCliArgs(["--config", "/tmp/c.json"])).toEqual({
      config: "/tmp/c.json",
    });
    expect(parseCliArgs(["-c", "/tmp/c2.json"])).toEqual({ config: "/tmp/c2.json" });
    expect(parseCliArgs(["--no-open"]).open).toBe(false);
    expect(parseCliArgs(["--help"]).help).toBe(true);
  });

  it("accepts the --flag=value form for value flags", () => {
    expect(parseCliArgs(["--port=8080"])).toEqual({ port: 8080 });
    expect(parseCliArgs(["--host=0.0.0.0", "--config=/tmp/c.json"])).toEqual({
      hostname: "0.0.0.0",
      config: "/tmp/c.json",
    });
  });

  it("rejects bad ports and unknown flags", () => {
    expect(() => parseCliArgs(["--port", "abc"])).toThrow(/invalid port/);
    expect(() => parseCliArgs(["--port", "70000"])).toThrow(/invalid port/);
    expect(() => parseCliArgs(["--port"])).toThrow(/missing value/);
    expect(() => parseCliArgs(["--port="])).toThrow(/invalid port/);
    expect(() => parseCliArgs(["--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["--no-open=yes"])).toThrow(/does not take a value/);
    // Bare `-h` prints help while `-h <host>` keeps host compatibility.
    expect(parseCliArgs(["-h"])).toEqual({ help: true });
    expect(parseCliArgs(["-h", "0.0.0.0"])).toEqual({ hostname: "0.0.0.0" });
  });

  it("parsePort falls back for empty values and validates the range", () => {
    expect(parsePort(undefined, 8787)).toBe(8787);
    expect(parsePort("", 8787)).toBe(8787);
    expect(parsePort("   ", 8787)).toBe(8787);
    expect(parsePort("9000", 8787)).toBe(9000);
    expect(parsePort(3000, 8787)).toBe(3000);
    expect(() => parsePort("0", 8787)).toThrow(/invalid PORT/);
    expect(() => parsePort("70000", 8787)).toThrow(/invalid PORT/);
    expect(() => parsePort("abc", 8787)).toThrow(/invalid PORT/);
  });
});

describe("doppo CLI entry", () => {
  it("prints help and exits without starting a server", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(here, "../../src/cli.ts");
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", cliPath, "--help"],
      { encoding: "utf8", cwd: path.dirname(cliPath) },
    );
    expect(out).toContain("doppo — AI Harness local server");
    expect(out).toContain("--port");
    expect(out).toContain("--no-open");
  }, 30_000);
});
