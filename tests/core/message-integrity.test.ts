import { describe, it, expect } from "vitest";
import {
  sanitizeToolPairing,
  ABORT_TOOL_RESULT,
  INTERRUPTED_TOOL_RESULT,
} from "../../src/core/message-integrity.js";
import type { Msg } from "../../src/core/types.js";

describe("sanitizeToolPairing", () => {
  it("leaves well-formed assistant→tool blocks untouched", () => {
    const messages: Msg[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", id: "c1", name: "read_file", output: "data" },
    ];
    const { messages: out, repaired } = sanitizeToolPairing(messages);
    expect(repaired).toBe(0);
    expect(out).toEqual(messages);
  });

  it("relocates a separated tool result so [assistant, user, tool] is never produced", () => {
    const messages: Msg[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "user", content: "<scratchpad>" },
      { role: "tool", id: "c1", name: "read_file", output: "data" },
    ];
    const { messages: out, repaired } = sanitizeToolPairing(messages);

    const ai = out.findIndex((m) => m.role === "assistant");
    expect(ai).toBeGreaterThan(-1);
    expect(out[ai + 1]?.role).toBe("tool");
    expect(out[ai + 1]?.role === "tool" && out[ai + 1].id).toBe("c1");
    // The intervening user message is preserved, just after the tool block.
    expect(out.some((m) => m.role === "user" && m.content === "<scratchpad>")).toBe(true);
    expect(repaired).toBe(0);
  });

  it("synthesizes a missing tool result when a call has no response", () => {
    const messages: Msg[] = [
      { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
    ];
    const { messages: out, repaired } = sanitizeToolPairing(messages, ABORT_TOOL_RESULT);

    expect(repaired).toBe(1);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({
      role: "tool",
      id: "c1",
      name: "read_file",
      output: ABORT_TOOL_RESULT,
    });
  });

  it("fills only the missing calls in a partially-completed block", () => {
    const messages: Msg[] = [
      {
        role: "assistant",
        content: null,
        calls: [
          { id: "c1", name: "read_file", arguments: "{}" },
          { id: "c2", name: "list_dir", arguments: "{}" },
        ],
      },
      { role: "tool", id: "c1", name: "read_file", output: "data" },
    ];
    const { messages: out, repaired } = sanitizeToolPairing(messages, INTERRUPTED_TOOL_RESULT);

    const ids = out.filter((m) => m.role === "tool").map((m) => (m as { id: string }).id);
    expect(ids).toEqual(["c1", "c2"]);
    expect(repaired).toBe(1);
    expect(
      out.find((m) => m.role === "tool" && m.id === "c2")?.role === "tool" &&
        (out.find((m) => m.role === "tool" && m.id === "c2") as { output: string }).output,
    ).toBe(INTERRUPTED_TOOL_RESULT);
  });

  it("drops orphan tool results with no matching assistant call", () => {
    const messages: Msg[] = [
      { role: "tool", id: "orphan-lead", name: "read_file", output: "stale" },
      { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", id: "c1", name: "read_file", output: "data" },
      { role: "tool", id: "no-such-call", name: "list_dir", output: "stale" },
    ];
    const { messages: out, repaired } = sanitizeToolPairing(messages);

    const toolIds = out.filter((m) => m.role === "tool").map((m) => (m as { id: string }).id);
    expect(toolIds).toEqual(["c1"]);
    expect(repaired).toBe(2);
  });

  it("drops duplicate tool results for the same tool_call_id", () => {
    const messages: Msg[] = [
      { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", id: "c1", name: "read_file", output: "first" },
      { role: "tool", id: "c1", name: "read_file", output: "duplicate" },
    ];
    const { messages: out, repaired } = sanitizeToolPairing(messages);

    const tools = out.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(1);
    expect((tools[0] as { output: string }).output).toBe("first");
    expect(repaired).toBe(1);
  });

  it("does not mutate the input array", () => {
    const messages: Msg[] = [
      { role: "assistant", content: null, calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
    ];
    const before = JSON.stringify(messages);
    sanitizeToolPairing(messages);
    expect(JSON.stringify(messages)).toBe(before);
  });
});
