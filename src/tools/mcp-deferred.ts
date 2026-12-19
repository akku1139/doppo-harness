import { z } from "zod";
import { asSchema } from "ai";
import type { HarnessTool, ToolContext, ToolExecutionResult } from "./registry.js";

export const MCP_DEFERRED_THRESHOLD = 6;

const MAX_INDEX_DESCRIPTION_CHARS = 100;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_CLOSEST_NAMES = 5;

function oneLineDescription(description: string, maxChars: number): string {
  const collapsed = description.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

/**
 * Builds a compact, deterministic system-prompt index for deferred MCP tools.
 * Only names and 1-line descriptions are included; full parameter schemas stay
 * behind `search_mcp_tools` so the tool definitions never mutate mid-run and the
 * provider prefix cache stays intact.
 */
export function buildDeferredMcpSystemIndex(
  mcpTools: readonly HarnessTool[],
): string {
  if (mcpTools.length === 0) return "";

  const sorted = [...mcpTools].sort((a, b) => a.name.localeCompare(b.name));
  const lines = [
    "<mcp_tools_index>",
    "MCP tools are available but deferred to save prompt tokens.",
    "Use search_mcp_tools to inspect parameter schemas before calling a tool,",
    "and call_mcp_tool with { name, arguments } to invoke it.",
  ];

  for (const t of sorted) {
    const description = oneLineDescription(
      t.description || t.name,
      MAX_INDEX_DESCRIPTION_CHARS,
    );
    lines.push(`- ${t.name}: ${description}`);
  }

  lines.push("</mcp_tools_index>");
  return lines.join("\n");
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter((token) => token.length > 0);
}

function scoreTool(tool: HarnessTool, query: string, tokens: string[]): number {
  const lowerQuery = query.toLowerCase().trim();
  const haystack = `${tool.name} ${tool.description}`.toLowerCase();
  let score = 0;
  if (lowerQuery) {
    if (tool.name.toLowerCase().includes(lowerQuery)) score += 10;
    if (haystack.includes(lowerQuery)) score += 5;
  }
  for (const token of tokens) {
    if (tool.name.toLowerCase().includes(token)) score += 3;
    else if (haystack.includes(token)) score += 1;
  }
  return score;
}

function formatSearchResults(tools: readonly HarnessTool[], schemas: unknown[]): string {
  if (tools.length === 0) {
    return "No matching MCP tools.";
  }
  const lines: string[] = [`Found ${tools.length} MCP tool${tools.length === 1 ? "" : "s"}:`];
  tools.forEach((t, index) => {
    lines.push(`- ${t.name}: ${t.description}`);
    lines.push(`  parameters: ${JSON.stringify(schemas[index])}`);
  });
  return lines.join("\n");
}

const searchMcpToolsInputSchema = z.object({
  query: z.string().trim().max(500).optional(),
  names: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

type SearchMcpToolsInput = z.infer<typeof searchMcpToolsInputSchema>;

export function createSearchMcpToolsTool(
  mcpTools: readonly HarnessTool[],
): HarnessTool<SearchMcpToolsInput> {
  const sorted = [...mcpTools].sort((a, b) => a.name.localeCompare(b.name));

  return {
    name: "search_mcp_tools",
    description:
      "Search deferred MCP tools by keyword or exact names and return their descriptions and JSON parameter schemas. Call this before call_mcp_tool to learn the expected arguments.",
    inputSchema: searchMcpToolsInputSchema,
    async execute(
      args: SearchMcpToolsInput,
      _ctx: ToolContext,
    ): Promise<ToolExecutionResult> {
      const limit = args.limit ?? DEFAULT_SEARCH_LIMIT;
      let matches: HarnessTool[];

      if (args.names && args.names.length > 0) {
        const requested = new Set(args.names);
        matches = sorted.filter((t) => requested.has(t.name));
        if (matches.length === 0) {
          return {
            ok: true,
            output: `No matching MCP tools. Available: ${sorted.map((t) => t.name).join(", ") || "(none)"}`,
          };
        }
      } else if (args.query && args.query.trim().length > 0) {
        const query = args.query.trim();
        const tokens = tokenizeQuery(query);
        const scored = sorted
          .map((t) => ({ tool: t, score: scoreTool(t, query, tokens) }))
          .filter((entry) => entry.score > 0)
          .sort(
            (a, b) =>
              b.score - a.score || a.tool.name.localeCompare(b.tool.name),
          );
        matches = scored.map((entry) => entry.tool);
        if (matches.length === 0) {
          return {
            ok: true,
            output: `No matching MCP tools for query "${query}". Available: ${sorted.map((t) => t.name).join(", ") || "(none)"}`,
          };
        }
      } else {
        matches = sorted;
      }

      const limited = matches.slice(0, limit);
      const schemas = await Promise.all(
        limited.map(async (t) => asSchema(t.inputSchema).jsonSchema),
      );
      return { ok: true, output: formatSearchResults(limited, schemas) };
    },
  };
}

const callMcpToolInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  arguments: z.record(z.unknown()).default({}),
});

type CallMcpToolInput = z.infer<typeof callMcpToolInputSchema>;

const MAX_LEVENSHTEIN_LEN = 128;

function levenshtein(rawA: string, rawB: string): number {
  const a = rawA.length > MAX_LEVENSHTEIN_LEN ? rawA.slice(0, MAX_LEVENSHTEIN_LEN) : rawA;
  const b = rawB.length > MAX_LEVENSHTEIN_LEN ? rawB.slice(0, MAX_LEVENSHTEIN_LEN) : rawB;
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  // Keep the DP row sized to the shorter string: O(min(m, n)) memory.
  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  let prev = new Array<number>(shortStr.length + 1);
  let curr = new Array<number>(shortStr.length + 1);
  for (let j = 0; j <= shortStr.length; j++) prev[j] = j;

  for (let i = 1; i <= longStr.length; i++) {
    curr[0] = i;
    const chLong = longStr[i - 1];
    for (let j = 1; j <= shortStr.length; j++) {
      const cost = chLong === shortStr[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[shortStr.length]!;
}

function closestToolNames(name: string, tools: readonly HarnessTool[]): string[] {
  const needle = name.toLowerCase();
  return [...tools]
    .map((t) => ({
      name: t.name,
      distance: levenshtein(needle, t.name.toLowerCase()),
    }))
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    .slice(0, MAX_CLOSEST_NAMES)
    .map((entry) => entry.name);
}

export function createCallMcpTool(
  mcpTools: readonly HarnessTool[],
): HarnessTool<CallMcpToolInput> {
  const byName = new Map<string, HarnessTool>();
  for (const t of mcpTools) byName.set(t.name, t);
  const sorted = [...mcpTools].sort((a, b) => a.name.localeCompare(b.name));

  return {
    name: "call_mcp_tool",
    description:
      "Invoke a deferred MCP tool by exact name with a JSON arguments object. Use search_mcp_tools first to inspect the tool's parameter schema.",
    inputSchema: callMcpToolInputSchema as unknown as z.ZodType<CallMcpToolInput>,
    async execute(
      args: CallMcpToolInput,
      ctx: ToolContext,
    ): Promise<ToolExecutionResult> {
      const target = byName.get(args.name);
      if (!target) {
        const closest = closestToolNames(args.name, sorted);
        const hint =
          closest.length > 0
            ? ` Closest available MCP tools: ${closest.join(", ")}.`
            : " No MCP tools are available.";
        return {
          ok: false,
          output: `ERROR: unknown MCP tool: ${args.name}.${hint} Use search_mcp_tools to list available tools.`,
        };
      }

      const parsed = target.inputSchema.safeParse(args.arguments ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ");
        return {
          ok: false,
          output: `ERROR: invalid arguments for ${target.name}: ${issues}`,
        };
      }

      try {
        return await target.execute(parsed.data, ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `ERROR: ${msg}` };
      }
    },
  };
}
