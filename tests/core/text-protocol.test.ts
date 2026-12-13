import { describe, it, expect } from "vitest";
import {
  buildTextProtocolDirective,
  parseTextToolCalls,
  parseTextToolCallsDetailed,
} from "../../src/core/text-protocol.js";

function block(name: string, args: string): string {
  return `<tool_use>{"name": "${name}", "arguments": ${args}}</tool_use>`;
}

describe("text-protocol", () => {
  it("parses a single text tool call", () => {
    const text = `確認します。\n${block("list_dir", '{"path": "."}')}`;
    const calls = parseTextToolCalls(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("list_dir");
    expect(calls[0]?.id).toBe("tcall_1");
    expect(calls[0]?.arguments).toContain('"path"');
  });

  it("parses multiple text tool calls in order", () => {
    const text = `${block("list_dir", '{"path": "."}')}${block("bash", '{"command": "echo hi"}')}`;
    const calls = parseTextToolCalls(text);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.name).toBe("bash");
    expect(calls[1]?.id).toBe("tcall_2");
  });

  it("ignores plain text and unclosed blocks", () => {
    expect(parseTextToolCalls("ただの回答です")).toEqual([]);
    expect(parseTextToolCalls('<tool_use>{"name": "bash"}')).toEqual([]);
  });

  it("keeps string arguments as-is", () => {
    const text = block("bash", '"{\\"command\\": \\"ls\\"}"');
    const calls = parseTextToolCalls(text);
    expect(calls[0]?.arguments).toBe('{"command": "ls"}');
  });

  it("recovers an inner call from a dangling outer <tool_use> tag", () => {
    const text =
      '<tool_use>garbage without json <tool_use>{"name": "list_dir", "arguments": {"path": "."}}</tool_use>';
    const calls = parseTextToolCalls(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("list_dir");
    expect(JSON.parse(calls[0]!.arguments)).toEqual({ path: "." });
  });

  it("still accepts a literal <tool_use> inside a JSON string argument", () => {
    const text =
      '<tool_use>{"name": "write_file", "arguments": {"path": "x.txt", "content": "line <tool_use> inside"}}</tool_use>';
    const calls = parseTextToolCalls(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("write_file");
    expect(JSON.parse(calls[0]!.arguments).content).toBe("line <tool_use> inside");
  });

  it("keeps ids and error numbers aligned after a malformed block", () => {
    const text =
      '<tool_use>{broken json</tool_use> <tool_use>{"name":"list_dir","arguments":{"path":"."}}</tool_use>';
    const { calls, errors } = parseTextToolCallsDetailed(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.id).toBe("tcall_2");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("#1");
  });

  it("treats null or empty arguments as an empty object", () => {
    expect(
      parseTextToolCalls('<tool_use>{"name":"bash","arguments":null}</tool_use>')[0]
        ?.arguments,
    ).toBe("{}");
    expect(
      parseTextToolCalls('<tool_use>{"name":"bash","arguments":""}</tool_use>')[0]
        ?.arguments,
    ).toBe("{}");
  });

  it("builds directive containing tool schemas and protocol markers", () => {
    const directive = buildTextProtocolDirective([{ name: "bash" }]);
    expect(directive).toContain("[TEXT TOOL PROTOCOL]");
    expect(directive).toContain("<tool_use>");
    expect(directive).toContain("TOOL RESULT");
  });

  it("parses DeepSeek DSML invoke blocks with string and non-string parameters", () => {
    const dsml = [
      "<｜DSML｜ calls>",
      '<｜DSML｜ invoke name="list_dir">',
      '<｜DSML｜ parameter name="path" string="true">skills</｜DSML｜ parameter>',
      "</｜DSML｜ invoke>",
      '<｜DSML｜ invoke name="edit_file">',
      '<｜DSML｜ parameter name="path" string="true">a.ts</｜DSML｜ parameter>',
      '<｜DSML｜ parameter name="replace_all" string="false">true</｜DSML｜ parameter>',
      "</｜DSML｜ invoke>",
      "</｜DSML｜ calls>",
    ].join("\n");

    const calls = parseTextToolCalls(dsml);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      id: "tcall_1",
      name: "list_dir",
      arguments: '{"path":"skills"}',
    });
    expect(calls[1]).toEqual({
      id: "tcall_2",
      name: "edit_file",
      arguments: '{"path":"a.ts","replace_all":true}',
    });
  });
});
