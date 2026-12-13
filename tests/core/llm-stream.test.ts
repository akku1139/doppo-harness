import { describe, it, expect } from "vitest";
import {
  consumeStreamParts,
  type LlmStreamPart,
} from "../../src/core/llm-client.js";

async function* parts(
  items: LlmStreamPart[],
): AsyncIterable<LlmStreamPart> {
  for (const item of items) yield item;
}

describe("consumeStreamParts", () => {
  it("forwards text and reasoning deltas and returns the concatenated text", async () => {
    const textDeltas: string[] = [];
    const reasoningDeltas: string[] = [];

    const text = await consumeStreamParts(
      parts([
        { type: "reasoning-delta", text: "考え中" },
        { type: "text-delta", text: "こん" },
        { type: "text-delta", text: "にちは" },
        { type: "finish" },
      ]),
      {
        onDelta: (t) => textDeltas.push(t),
        onReasoning: (t) => reasoningDeltas.push(t),
      },
    );

    expect(textDeltas).toEqual(["こん", "にちは"]);
    expect(reasoningDeltas).toEqual(["考え中"]);
    expect(text).toBe("こんにちは");
  });

  it("ignores unrelated stream parts", async () => {
    const deltas: string[] = [];
    const text = await consumeStreamParts(
      parts([
        { type: "start" },
        { type: "text-start" },
        { type: "text-delta", text: "x" },
        { type: "text-end" },
      ]),
      { onDelta: (t) => deltas.push(t) },
    );
    expect(deltas).toEqual(["x"]);
    expect(text).toBe("x");
  });

  it("throws when the stream reports an error part", async () => {
    const deltas: string[] = [];
    await expect(
      consumeStreamParts(
        parts([
          { type: "text-delta", text: "a" },
          { type: "error", error: new Error("boom") },
        ]),
        { onDelta: (t) => deltas.push(t) },
      ),
    ).rejects.toThrow("boom");
    expect(deltas).toEqual(["a"]);
  });

  it("surfaces the message of an error part that is a plain object, not an Error", async () => {
    await expect(
      consumeStreamParts(
        parts([{ type: "error", error: { message: "provider exploded" } }]),
        { onDelta: () => {} },
      ),
    ).rejects.toThrow("provider exploded");
  });

  it("stops consuming once the abort signal is aborted", async () => {
    const controller = new AbortController();
    const deltas: string[] = [];

    const text = await consumeStreamParts(
      parts([
        { type: "text-delta", text: "a" },
        { type: "text-delta", text: "b" },
        { type: "text-delta", text: "c" },
      ]),
      {
        onDelta: (t) => {
          deltas.push(t);
          if (t === "a") controller.abort();
        },
        abortSignal: controller.signal,
      },
    );

    expect(deltas).toEqual(["a"]);
    expect(text).toBe("a");
  });
});
