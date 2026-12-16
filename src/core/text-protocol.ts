import type { ToolCall } from "./types.js";

const OPEN_TAG = "<tool_use>";
const CLOSE_TAG = "</tool_use>";

const DSML_INVOKE_RE =
  /<[｜|]DSML[｜|]\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*invoke>/g;
const DSML_PARAM_RE =
  /<[｜|]DSML[｜|]\s*parameter\s+name="([^"]+)"([^>]*)>([\s\S]*?)<\/[｜|]DSML[｜|]\s*parameter>/g;

/**
 * Appended to the system prompt in `text` mode so endpoints without native
 * tool_calls can still emit structured tool calls.
 */
export function buildTextProtocolDirective(toolSchemas: unknown[]): string {
  const defs = JSON.stringify(toolSchemas);
  return [
    "[TEXT TOOL PROTOCOL]",
    "You have no builtin tools in this session. Available tools (OpenAI function schema):",
    defs,
    "To call a tool, reply with ONLY blocks shaped like:",
    `${OPEN_TAG}{"name": "<tool name>", "arguments": {...}}${CLOSE_TAG}`,
    "Do not wrap them in markdown fences and do not use DSML tags. Each result comes back as a message starting with TOOL RESULT.",
    "When the task is complete, write the final report with no tool_use block.",
  ].join("\n");
}

export interface ParsedTextCalls {
  calls: ToolCall[];
  errors: string[];
}

function parseCallBlock(
  body: string,
  index: number,
): { call: ToolCall } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.trim());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      error: `Invalid JSON in <tool_use> block #${index + 1}: ${msg}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: `<tool_use> block #${index + 1} must be a JSON object` };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string" || !record.name) {
    return { error: `<tool_use> block #${index + 1} is missing string "name"` };
  }
  const rawArgs = record.arguments;
  let argsString = "{}";
  if (typeof rawArgs === "string") {
    argsString = rawArgs.trim() ? rawArgs : "{}";
  } else if (rawArgs !== undefined && rawArgs !== null) {
    argsString = JSON.stringify(rawArgs);
  }
  return {
    call: {
      id: `tcall_${index + 1}`,
      name: record.name,
      arguments: argsString,
    },
  };
}

/**
 * Parses DeepSeek DSML tool-call markup, e.g.:
 * `<｜DSML｜ invoke name="list_dir"><｜DSML｜ parameter name="path" string="true">skills</｜DSML｜ parameter></｜DSML｜ invoke>`
 */
function parseDsmlToolCalls(text: string, startIndex: number): ToolCall[] {
  const calls: ToolCall[] = [];
  DSML_INVOKE_RE.lastIndex = 0;

  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = DSML_INVOKE_RE.exec(text)) !== null) {
    const name = invokeMatch[1]?.trim();
    const inner = invokeMatch[2] ?? "";
    if (!name) continue;

    const argsObj: Record<string, unknown> = {};
    DSML_PARAM_RE.lastIndex = 0;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = DSML_PARAM_RE.exec(inner)) !== null) {
      const paramName = paramMatch[1];
      const attrText = paramMatch[2] ?? "";
      const rawValue = paramMatch[3] ?? "";
      if (!paramName) continue;

      const isNonString = /string\s*=\s*"false"/i.test(attrText);
      if (isNonString) {
        try {
          argsObj[paramName] = JSON.parse(rawValue.trim());
        } catch {
          argsObj[paramName] = rawValue;
        }
      } else {
        argsObj[paramName] = rawValue;
      }
    }

    calls.push({
      id: `tcall_${startIndex + calls.length + 1}`,
      name,
      arguments: JSON.stringify(argsObj),
    });
  }

  return calls;
}

/**
 * Finds the matching `</tool_use>` for a JSON object starting at `afterOpen`,
 * ignoring literal `</tool_use>` substrings embedded inside JSON string values.
 * Returns `-1` if the block does not start with a balanced JSON object followed
 * by `</tool_use>`.
 */
function findJsonAwareCloseTag(text: string, afterOpen: number): number {
  let i = afterOpen;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  if (i >= text.length || text[i] !== "{") return -1;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j]!)) j += 1;
        if (text.startsWith(CLOSE_TAG, j)) {
          return j;
        }
        return -1;
      }
    }
  }
  return -1;
}

/**
 * Extracts `<tool_use>...</tool_use>` blocks (and falls back to DeepSeek DSML
 * invoke blocks) while reporting malformed JSON blocks instead of silently dropping them.
 */
export function parseTextToolCallsDetailed(text: string): ParsedTextCalls {
  const calls: ToolCall[] = [];
  const errors: string[] = [];
  let cursor = 0;
  // Index of the block being parsed, incremented once per attempt so error
  // messages and generated ids stay aligned even when an earlier block fails.
  let blockIndex = 0;

  while (cursor < text.length) {
    const start = text.indexOf(OPEN_TAG, cursor);
    if (start === -1) break;
    const afterOpen = start + OPEN_TAG.length;
    const jsonEnd = findJsonAwareCloseTag(text, afterOpen);
    const end = jsonEnd !== -1 ? jsonEnd : text.indexOf(CLOSE_TAG, afterOpen);
    if (end === -1) break;

    const result = parseCallBlock(text.slice(afterOpen, end), blockIndex);
    if ("error" in result) {
      // A nested opening tag before this closing tag means the outer tag was
      // dangling (e.g. `<tool_use>garbage <tool_use>{...}</tool_use>`). Retry
      // from the inner tag instead of swallowing the valid call inside it. We
      // only do this when the outer body failed to parse, so a literal
      // `<tool_use>` inside a JSON string is still accepted.
      const nextOpen = text.indexOf(OPEN_TAG, afterOpen);
      if (nextOpen !== -1 && nextOpen < end) {
        cursor = nextOpen;
        continue;
      }
    }
    blockIndex += 1;
    if ("call" in result) {
      calls.push(result.call);
    } else {
      errors.push(result.error);
    }
    cursor = end + CLOSE_TAG.length;
  }

  if (calls.length === 0 && /[｜|]DSML[｜|]/.test(text)) {
    const dsmlCalls = parseDsmlToolCalls(text, 0);
    if (dsmlCalls.length > 0) {
      return { calls: dsmlCalls, errors };
    }
  }

  return { calls, errors };
}

export function parseTextToolCalls(text: string): ToolCall[] {
  return parseTextToolCallsDetailed(text).calls;
}

/**
 * Detects whether a reply embeds tool syntax rather than using native
 * function calls. Used to auto-downgrade to the text protocol when a provider
 * advertised as OpenAI-compatible ignores the native tools.
 */
export function containsTextToolCalls(text: string): boolean {
  return text.includes(OPEN_TAG) || /[｜|]DSML[｜|]/.test(text);
}
