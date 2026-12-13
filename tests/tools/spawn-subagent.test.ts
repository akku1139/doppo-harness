import { describe, it, expect } from "vitest";
import { Session } from "../../src/core/session.js";
import type { ToolContext } from "../../src/tools/registry.js";
import { createSpawnSubagentTool } from "../../src/tools/spawn-subagent.js";

describe("spawn_subagent tool", () => {
  function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
      rootDir: "/tmp/workspace",
      session: new Session(),
      abortSignal: new AbortController().signal,
      ...overrides,
    };
  }

  it("returns an error when no subagent runtime is injected", async () => {
    const res = await createSpawnSubagentTool().execute({ task: "investigate" }, ctx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("runtime is not available");
  });

  it("delegates to the injected runner with task and target paths", async () => {
    let seen: { task: string; targetPaths?: string[] } | null = null;
    const tool = createSpawnSubagentTool();
    const res = await tool.execute(
      { task: "review auth", target_paths: ["src/auth", "src/session"] },
      ctx({
        spawnSubagent: async (req) => {
          seen = req;
          return { ok: true, output: "[subagent status=completed] report" };
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("status=completed");
    expect(seen).toEqual({ task: "review auth", targetPaths: ["src/auth", "src/session"] });
  });
});
