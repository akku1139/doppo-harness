import { describe, it, expect, afterEach } from "vitest";
import {
  McpManager,
  buildMcpChildEnv,
  buildMcpToolName,
  jsonSchemaToZod,
  resolveMcpSpawnTarget,
} from "../../src/core/mcp-client.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { Session } from "../../src/core/session.js";

/**
 * Tiny inline Node stdio MCP server for deterministic end-to-end testing.
 */
const MOCK_MCP_SERVER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-playwright", version: "1.0.0" }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "browser_navigate",
            description: "Navigate to a URL",
            inputSchema: {
              type: "object",
              properties: {
                url: { type: "string", description: "Target URL" }
              },
              required: ["url"]
            }
          }
        ]
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const args = (msg.params && msg.params.arguments) || {};
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "navigated:" + String(args.url || "") }]
      }
    }) + "\\n");
  }
});
`;

describe("McpManager & McpStdioClient", () => {
  const managers: McpManager[] = [];

  afterEach(() => {
    for (const m of managers) m.closeAll();
    managers.length = 0;
  });

  it("connects to a stdio MCP server, registers tools, and executes tool calls", async () => {
    const manager = new McpManager({ connectTimeoutMs: 10_000 });
    managers.push(manager);

    manager.syncConfigs([
      {
        name: "playwright",
        command: process.execPath,
        args: ["-e", MOCK_MCP_SERVER_SCRIPT],
        enabled: true,
      },
    ]);

    await manager.waitUntilReady(10_000);

    const status = manager.getStatus();
    expect(status).toHaveLength(1);
    expect(status[0].state).toBe("ready");
    expect(status[0].toolCount).toBe(1);
    expect(status[0].tools).toEqual(["mcp_playwright_browser_navigate"]);

    const registry = new ToolRegistry();
    for (const t of manager.getTools()) {
      registry.register(t);
    }

    const res = await registry.execute(
      "mcp_playwright_browser_navigate",
      { url: "https://example.com" },
      {
        rootDir: process.cwd(),
        session: new Session(),
        abortSignal: new AbortController().signal,
      },
    );

    expect(res.ok).toBe(true);
    expect(res.output).toBe("navigated:https://example.com");
  });

  it("keeps disabled servers inactive without spawning", () => {
    const manager = new McpManager();
    managers.push(manager);

    manager.syncConfigs([
      {
        name: "playwright",
        command: "nonexistent-command-xyz",
        args: [],
        enabled: false,
      },
    ]);

    const status = manager.getStatus();
    expect(status).toHaveLength(1);
    expect(status[0].state).toBe("disabled");
    expect(manager.getTools()).toEqual([]);
  });

  it("converts JSON Schema objects to Zod schemas", () => {
    const schema = jsonSchemaToZod({
      type: "object",
      properties: {
        url: { type: "string" },
        retries: { type: "integer" },
        mode: { type: "string", enum: ["fast", "full"] },
      },
      required: ["url"],
    });

    expect(schema.safeParse({ url: "https://example.com" }).success).toBe(true);
    expect(schema.safeParse({ url: "https://example.com", retries: 2, mode: "fast" }).success).toBe(true);
    expect(schema.safeParse({ retries: 2 }).success).toBe(false);
    expect(schema.safeParse({ url: "https://example.com", mode: "bad" }).success).toBe(false);

    // Nullable union type and anyOf
    const nullableSchema = jsonSchemaToZod({ type: ["string", "null"] });
    expect(nullableSchema.safeParse(null).success).toBe(true);
    expect(nullableSchema.safeParse("ok").success).toBe(true);

    const anyOfSchema = jsonSchemaToZod({
      anyOf: [{ type: "string" }, { type: "number" }],
    });
    expect(anyOfSchema.safeParse("hi").success).toBe(true);
    expect(anyOfSchema.safeParse(42).success).toBe(true);
    expect(anyOfSchema.safeParse(true).success).toBe(false);
  });

  it("caps MCP tool names to 64 characters deterministically", () => {
    const longName = buildMcpToolName(
      "very_long_mcp_server_identifier_name_exceeding_limits",
      "browser_navigate_and_capture_full_accessibility_snapshot_tree",
    );
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(longName).toMatch(/^mcp_[a-zA-Z0-9_-]+$/);
  });

  it("filters host secrets from MCP child env while allowing explicit server config.env overlay", () => {
    const env = buildMcpChildEnv(
      { CUSTOM_MCP_TOKEN: "explicit-ok" },
      {
        PATH: "/usr/bin",
        GITHUB_TOKEN: "ghp_host_secret",
        NPM_TOKEN: "npm_host_secret",
        AWS_SECRET_ACCESS_KEY: "aws_host_secret",
        DOPPO_HOME: "/secret",
      } as NodeJS.ProcessEnv,
    );

    expect(env.PATH).toBe("/usr/bin");
    expect(env.CUSTOM_MCP_TOKEN).toBe("explicit-ok");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.DOPPO_HOME).toBeUndefined();
  });

  it("spawns Windows npx directly via node + npx-cli.js without cmd.exe shell when present", () => {
    const resolved = resolveMcpSpawnTarget("npx", ["-y", "@playwright/mcp@0.0.87"], {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      existsSync: (p) =>
        p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
    });
    expect(resolved.shell).toBe(false);
    expect(resolved.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(resolved.args[0]).toBe(
      "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
    );
    expect(resolved.args.slice(1)).toEqual(["-y", "@playwright/mcp@0.0.87"]);

    const pnpm = resolveMcpSpawnTarget("pnpm", ["dlx", "foo"], {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      existsSync: () => false,
    });
    expect(pnpm.shell).toBe(true);
  });
});
