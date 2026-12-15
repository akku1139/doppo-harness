import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { Session } from "../../src/core/session.js";
import type { HarnessTool, ToolContext } from "../../src/tools/registry.js";
import {
  MCP_DEFERRED_THRESHOLD,
  buildDeferredMcpSystemIndex,
  createCallMcpTool,
  createSearchMcpToolsTool,
} from "../../src/tools/mcp-deferred.js";

function makeTool(
  name: string,
  description: string,
  schema: z.ZodTypeAny = z.object({}),
  execute = vi.fn(async () => ({ ok: true, output: `${name} ok` })),
): HarnessTool<unknown> & { execute: typeof execute } {
  return {
    name,
    description,
    inputSchema: schema,
    execute,
  };
}

function makeCtx(): ToolContext {
  return {
    rootDir: process.cwd(),
    session: new Session(),
    abortSignal: new AbortController().signal,
  };
}

const browserNavigate = makeTool(
  "mcp_playwright_browser_navigate",
  "Navigate the browser to a URL and wait for the page to load.",
  z.object({ url: z.string().url() }),
);

const browserScreenshot = makeTool(
  "mcp_playwright_browser_screenshot",
  "Take a screenshot of the current page. ".repeat(6),
);

const browserClick = makeTool(
  "mcp_playwright_browser_click",
  "Click an element on the page by selector.",
  z.object({ selector: z.string().min(1) }),
);

const mcpTools = [browserNavigate, browserClick, browserScreenshot];

describe("buildDeferredMcpSystemIndex", () => {
  it("exposes the threshold constant", () => {
    expect(MCP_DEFERRED_THRESHOLD).toBe(6);
  });

  it("builds a static index listing names and truncated 1-line descriptions", () => {
    const index = buildDeferredMcpSystemIndex(mcpTools);
    expect(index).toContain("<mcp_tools_index>");
    expect(index).toContain("</mcp_tools_index>");
    expect(index).toContain("search_mcp_tools");
    expect(index).toContain("call_mcp_tool");
    expect(index).toContain("mcp_playwright_browser_navigate");
    expect(index).toContain("mcp_playwright_browser_click");

    const screenshotLine = index
      .split("\n")
      .find((line) => line.includes("mcp_playwright_browser_screenshot")) as string;
    expect(screenshotLine).toBeDefined();
    const description = screenshotLine.replace(
      "- mcp_playwright_browser_screenshot: ",
      "",
    );
    expect(description.length).toBeLessThanOrEqual(100);
    expect(description.endsWith("…")).toBe(true);
    expect(description).not.toContain("\n");
  });

  it("is deterministic regardless of input order", () => {
    const reversed = [...mcpTools].reverse();
    expect(buildDeferredMcpSystemIndex(reversed)).toBe(
      buildDeferredMcpSystemIndex(mcpTools),
    );
  });

  it("returns an empty string when there are no MCP tools", () => {
    expect(buildDeferredMcpSystemIndex([])).toBe("");
  });
});

describe("search_mcp_tools", () => {
  it("has the expected name and input schema", () => {
    const tool = createSearchMcpToolsTool(mcpTools);
    expect(tool.name).toBe("search_mcp_tools");
    expect(
      tool.inputSchema.safeParse({ query: "browser", limit: 2 }).success,
    ).toBe(true);
    expect(tool.inputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ limit: 21 }).success).toBe(false);
  });

  it("finds tools by query and returns names, descriptions, and JSON schemas", async () => {
    const tool = createSearchMcpToolsTool(mcpTools);
    const res = await tool.execute({ query: "navigate" }, makeCtx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("mcp_playwright_browser_navigate");
    expect(res.output).toContain("Navigate the browser");
    expect(res.output).toContain("parameters:");
    expect(res.output).toContain('"url"');
    expect(res.output).not.toContain("mcp_playwright_browser_click");
  });

  it("matches all query tokens across browser tools and respects limit", async () => {
    const tool = createSearchMcpToolsTool(mcpTools);
    const res = await tool.execute(
      { query: "browser page", limit: 2 },
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    const lines = res.output.split("\n").filter((l) => l.startsWith("- "));
    expect(lines.length).toBe(2);
  });

  it("finds tools by exact names", async () => {
    const tool = createSearchMcpToolsTool(mcpTools);
    const res = await tool.execute(
      {
        names: ["mcp_playwright_browser_navigate", "mcp_playwright_browser_click"],
      },
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("mcp_playwright_browser_navigate");
    expect(res.output).toContain("mcp_playwright_browser_click");
    expect(res.output).not.toContain("mcp_playwright_browser_screenshot");
  });

  it("reports no matches cleanly", async () => {
    const tool = createSearchMcpToolsTool(mcpTools);
    const res = await tool.execute({ query: "zzz-does-not-exist" }, makeCtx());
    expect(res.ok).toBe(true);
    expect(res.output).toContain("No matching MCP tools");
  });
});

describe("call_mcp_tool", () => {
  it("validates and executes the target tool with parsed arguments", async () => {
    const navigate = makeTool(
      "mcp_playwright_browser_navigate",
      "Navigate",
      z.object({ url: z.string().url() }),
    );
    const callTool = createCallMcpTool([navigate]);
    expect(callTool.name).toBe("call_mcp_tool");

    const ctx = makeCtx();
    const res = await callTool.execute(
      {
        name: "mcp_playwright_browser_navigate",
        arguments: { url: "https://example.com" },
      },
      ctx,
    );
    expect(res).toEqual({ ok: true, output: "mcp_playwright_browser_navigate ok" });
    expect(navigate.execute).toHaveBeenCalledWith(
      { url: "https://example.com" },
      ctx,
    );
  });

  it("defaults arguments to an empty object", async () => {
    const click = makeTool("mcp_playwright_browser_click", "Click", z.object({}));
    const callTool = createCallMcpTool([click]);
    const res = await callTool.execute({ name: "mcp_playwright_browser_click" } as never, makeCtx());
    expect(res.ok).toBe(true);
    expect(click.execute).toHaveBeenCalledWith({}, expect.anything());
  });

  it("returns a schema validation error without invoking the target", async () => {
    const navigate = makeTool(
      "mcp_playwright_browser_navigate",
      "Navigate",
      z.object({ url: z.string().url() }),
    );
    const callTool = createCallMcpTool([navigate]);
    const res = await callTool.execute(
      {
        name: "mcp_playwright_browser_navigate",
        arguments: { url: "not-a-url" },
      },
      makeCtx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("invalid arguments");
    expect(res.output).toContain("url");
    expect(navigate.execute).not.toHaveBeenCalled();
  });

  it("reports an unknown tool name with the closest available names", async () => {
    const callTool = createCallMcpTool(mcpTools);
    const res = await callTool.execute(
      {
        name: "mcp_playwright_browser_navigat",
        arguments: {},
      },
      makeCtx(),
    );
    expect(res.ok).toBe(false);
    expect(res.output).toContain("unknown MCP tool");
    expect(res.output).toContain("mcp_playwright_browser_navigate");
  });
});
