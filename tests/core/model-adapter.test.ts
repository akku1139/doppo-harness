import { describe, it, expect } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import {
  adaptRegistryForModel,
  detectModelFamily,
  getModelProfile,
  isReasoningCapableModel,
  resolveEffectiveMaxTokens,
  sanitizeJsonSchemaForGemini,
} from "../../src/core/model-adapter.js";
import { createDefaultRegistry } from "../../src/tools/index.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { z } from "zod";

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

describe("detectModelFamily", () => {
  it("detects all six families from plain model ids", () => {
    expect(
      detectModelFamily(makeSettings({ model: "claude-sonnet-4-5" })),
    ).toBe("claude");
    expect(
      detectModelFamily(makeSettings({ model: "deepseek-reasoner" })),
    ).toBe("deepseek");
    expect(
      detectModelFamily(makeSettings({ model: "gemini-2.5-pro" })),
    ).toBe("gemini");
    expect(
      detectModelFamily(makeSettings({ model: "gpt-4.1-mini" })),
    ).toBe("openai");
    expect(
      detectModelFamily(makeSettings({ model: "qwen3-coder" })),
    ).toBe("local");
    expect(
      detectModelFamily(makeSettings({ provider: "xai", model: "grok-3" })),
    ).toBe("generic");
  });

  it("detects vendor-prefixed ids from OpenRouter / Command Code", () => {
    expect(
      detectModelFamily(
        makeSettings({
          provider: "commandcode",
          model: "anthropic/claude-opus-4-7",
        }),
      ),
    ).toBe("claude");
    expect(
      detectModelFamily(
        makeSettings({
          provider: "commandcode",
          model: "deepseek/deepseek-v4.1-flash",
        }),
      ),
    ).toBe("deepseek");
    expect(
      detectModelFamily(
        makeSettings({ provider: "openrouter", model: "google/gemini-2.5-pro" }),
      ),
    ).toBe("gemini");
    expect(
      detectModelFamily(
        makeSettings({ provider: "openrouter", model: "openai/gpt-4.1-mini" }),
      ),
    ).toBe("openai");
    expect(
      detectModelFamily(
        makeSettings({ provider: "groq", model: "qwen/qwen3-32b" }),
      ),
    ).toBe("local");
  });

  it("detects OpenAI reasoning ids from the model name", () => {
    expect(detectModelFamily(makeSettings({ model: "o1" }))).toBe("openai");
    expect(detectModelFamily(makeSettings({ model: "o3" }))).toBe("openai");
    expect(detectModelFamily(makeSettings({ model: "o4-mini" }))).toBe("openai");
    expect(
      detectModelFamily(makeSettings({ model: "gpt-5-codex" })),
    ).toBe("openai");
  });

  it("falls back to the provider when the model id is unrecognized", () => {
    expect(
      detectModelFamily(
        makeSettings({ provider: "anthropic-compatible", model: "mystery" }),
      ),
    ).toBe("claude");
    expect(
      detectModelFamily(makeSettings({ provider: "deepseek", model: "mystery" })),
    ).toBe("deepseek");
    expect(
      detectModelFamily(makeSettings({ provider: "gemini", model: "mystery" })),
    ).toBe("gemini");
    expect(
      detectModelFamily(
        makeSettings({ provider: "openai-compatible", model: "mystery" }),
      ),
    ).toBe("openai");
    expect(detectModelFamily(makeSettings({ provider: "xai", model: "mystery" }))).toBe(
      "generic",
    );
  });

  it("uses compat_provider for custom endpoints", () => {
    expect(
      detectModelFamily(
        makeSettings({
          provider: "custom",
          compat_provider: "anthropic-compatible",
          model: "mystery",
        }),
      ),
    ).toBe("claude");
    expect(
      detectModelFamily(
        makeSettings({
          provider: "custom",
          compat_provider: "deepseek",
          model: "mystery",
        }),
      ),
    ).toBe("deepseek");
    expect(
      detectModelFamily(
        makeSettings({
          provider: "custom",
          compat_provider: "openai-compatible",
          model: "mystery",
        }),
      ),
    ).toBe("openai");
    expect(
      detectModelFamily(
        makeSettings({
          provider: "custom",
          compat_provider: "gemini",
          model: "mystery",
        }),
      ),
    ).toBe("gemini");
    expect(
      detectModelFamily(
        makeSettings({ provider: "custom", compat_provider: "custom", model: "mystery" }),
      ),
    ).toBe("local");
  });
});

describe("sanitizeJsonSchemaForGemini", () => {
  it("removes $schema and boolean additionalProperties without mutating the input", () => {
    const input = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string" },
      },
    };

    const out = sanitizeJsonSchemaForGemini(input) as Record<string, unknown>;
    expect(out).toEqual({
      type: "object",
      properties: { name: { type: "string" } },
    });
    expect(input).toHaveProperty("$schema");
  });

  it("normalizes nullable array types and expands single anyOf/oneOf", () => {
    const input = {
      type: "object",
      properties: {
        name: { type: ["string", "null"], description: "n" },
        nested: {
          $schema: "x",
          type: "object",
          additionalProperties: false,
          properties: { id: { type: ["number", "null"] } },
        },
        single: { anyOf: [{ type: "number" }] },
        one: { oneOf: [{ type: "boolean", description: "b" }], description: "d" },
      },
    };

    expect(sanitizeJsonSchemaForGemini(input)).toEqual({
      type: "object",
      properties: {
        name: { type: "string", nullable: true, description: "n" },
        nested: {
          type: "object",
          properties: { id: { type: "number", nullable: true } },
        },
        single: { type: "number" },
        one: { type: "boolean", description: "d" },
      },
    });
  });
});

describe("getModelProfile", () => {
  it("returns the expected edit tool, reasoning floor, and output cap per family", () => {
    expect(
      getModelProfile(makeSettings({ model: "claude-sonnet-4-5" })),
    ).toMatchObject({
      family: "claude",
      preferredEditTool: "edit_file",
      minReasoningMaxTokens: 16_384,
      maxToolOutputChars: 16_000,
    });
    expect(
      getModelProfile(makeSettings({ model: "gpt-5" })),
    ).toMatchObject({
      family: "openai",
      preferredEditTool: "apply_patch",
      minReasoningMaxTokens: 16_384,
      maxToolOutputChars: 16_000,
    });
    expect(
      getModelProfile(makeSettings({ model: "gemini-2.5-pro" })),
    ).toMatchObject({
      family: "gemini",
      preferredEditTool: "edit_file",
      minReasoningMaxTokens: 16_384,
      maxToolOutputChars: 16_000,
    });
    expect(
      getModelProfile(makeSettings({ model: "deepseek-reasoner" })),
    ).toMatchObject({
      family: "deepseek",
      preferredEditTool: "edit_file",
      minReasoningMaxTokens: 16_384,
      maxToolOutputChars: 16_000,
    });
    expect(
      getModelProfile(makeSettings({ model: "llama-3.3-70b-versatile" })),
    ).toMatchObject({
      family: "local",
      preferredEditTool: "edit_file",
      minReasoningMaxTokens: 8_192,
      maxToolOutputChars: 8_000,
    });
    expect(
      getModelProfile(makeSettings({ provider: "xai", model: "grok-3" })),
    ).toMatchObject({
      family: "generic",
      preferredEditTool: "edit_file",
      minReasoningMaxTokens: 12_288,
      maxToolOutputChars: 16_000,
    });
  });

  it("wraps the Claude directive in a model_adaptation XML block", () => {
    const profile = getModelProfile(makeSettings({ model: "claude-sonnet-4-5" }));
    expect(profile.promptDirective).toContain("<model_adaptation>");
    expect(profile.promptDirective).toContain("edit_file");
    expect(profile.parseErrorHint.length).toBeGreaterThan(0);
  });

  it("sets excludedTools per model family", () => {
    const expectations: Array<[string, string[]]> = [
      ["claude-sonnet-4-5", ["apply_patch"]],
      ["gpt-4.1-mini", []],
      ["gemini-2.5-pro", ["apply_patch"]],
      ["deepseek-reasoner", ["apply_patch"]],
      ["llama-3.3-70b-versatile", ["apply_patch", "spawn_subagent"]],
      ["grok-3", []],
    ];
    for (const [model, excludedTools] of expectations) {
      expect(getModelProfile(makeSettings({ model })).excludedTools).toEqual(
        excludedTools,
      );
    }
  });

  it("gives every family a non-empty directive and parse-error hint", () => {
    for (const model of [
      "claude-sonnet-4-5",
      "gpt-4.1-mini",
      "gemini-2.5-pro",
      "deepseek-reasoner",
      "llama-3.3-70b-versatile",
      "grok-3",
    ]) {
      const profile = getModelProfile(makeSettings({ model }));
      expect(profile.promptDirective.trim().length).toBeGreaterThan(0);
      expect(profile.parseErrorHint.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("adaptRegistryForModel", () => {
  function registryWith(...names: string[]): ToolRegistry {
    const registry = new ToolRegistry();
    for (const name of names) {
      registry.register({
        name,
        description: name,
        inputSchema: z.object({}),
        async execute() {
          return { ok: true, output: name };
        },
      });
    }
    return registry;
  }

  it("omits apply_patch for claude while keeping edit_file", () => {
    const profile = getModelProfile(makeSettings({ model: "claude-sonnet-4-5" }));
    const adapted = adaptRegistryForModel(
      createDefaultRegistry(),
      profile,
    );
    const names = adapted.list().map((t) => t.name);
    expect(names).not.toContain("apply_patch");
    expect(names).toContain("edit_file");
  });

  it("omits apply_patch and spawn_subagent for local models", () => {
    const profile = getModelProfile(
      makeSettings({ model: "llama-3.3-70b-versatile" }),
    );
    const names = adaptRegistryForModel(createDefaultRegistry(), profile)
      .list()
      .map((t) => t.name);
    expect(names).not.toContain("apply_patch");
    expect(names).not.toContain("spawn_subagent");
    expect(names).toContain("edit_file");
  });

  it("keeps both apply_patch and edit_file for openai", () => {
    const profile = getModelProfile(makeSettings({ model: "gpt-4.1-mini" }));
    const names = adaptRegistryForModel(createDefaultRegistry(), profile)
      .list()
      .map((t) => t.name);
    expect(names).toContain("apply_patch");
    expect(names).toContain("edit_file");
    expect(names).toContain("spawn_subagent");
  });

  it("does not mutate the source registry", () => {
    const source = registryWith("apply_patch", "edit_file");
    const profile = getModelProfile(makeSettings({ model: "claude-sonnet-4-5" }));
    const adapted = adaptRegistryForModel(source, profile);
    expect(source.list().map((t) => t.name)).toEqual(["apply_patch", "edit_file"]);
    expect(adapted.list().map((t) => t.name)).toEqual(["edit_file"]);
  });
});

describe("isReasoningCapableModel", () => {
  it("is true for a non-none effort even when the catalog disagrees", () => {
    expect(
      isReasoningCapableModel(
        makeSettings({
          provider: "openai-compatible",
          model: "gpt-4.1-mini",
          reasoning_effort: "high",
        }),
      ),
    ).toBe(true);
  });

  it("is true for catalog reasoning models and false for plain chat models", () => {
    expect(
      isReasoningCapableModel(
        makeSettings({ provider: "anthropic-compatible", model: "claude-sonnet-4-5" }),
      ),
    ).toBe(true);
    expect(
      isReasoningCapableModel(
        makeSettings({ provider: "openai-compatible", model: "gpt-4.1-mini" }),
      ),
    ).toBe(false);
  });

  it("is true for known reasoning markers in the model id", () => {
    for (const model of [
      "o3",
      "gpt-5",
      "deepseek-reasoner",
      "deepseek-v4.1-flash",
      "claude-opus-4",
      "claude-sonnet-4",
      "gemini-2.5-flash",
      "gemini-3-pro",
      "qwen3-32b",
      "qwq-r1",
    ]) {
      expect(
        isReasoningCapableModel(makeSettings({ provider: "custom", model })),
      ).toBe(true);
    }
  });
});

describe("resolveEffectiveMaxTokens", () => {
  it("raises a low max_tokens to the reasoning floor", () => {
    expect(
      resolveEffectiveMaxTokens(
        makeSettings({
          provider: "anthropic-compatible",
          model: "claude-sonnet-4-5",
          max_tokens: 4096,
        }),
      ),
    ).toBe(16_384);
  });

  it("keeps a non-reasoning model's max_tokens untouched", () => {
    expect(
      resolveEffectiveMaxTokens(
        makeSettings({
          provider: "openai-compatible",
          model: "gpt-4.1-mini",
          max_tokens: 4096,
        }),
      ),
    ).toBe(4096);
  });

  it("never lowers a user-specified larger budget", () => {
    expect(
      resolveEffectiveMaxTokens(
        makeSettings({
          provider: "commandcode",
          model: "deepseek/deepseek-v4.1-flash",
          max_tokens: 32_000,
        }),
      ),
    ).toBe(32_000);
  });

  it("uses the smaller local floor for local reasoning models", () => {
    expect(
      resolveEffectiveMaxTokens(
        makeSettings({
          provider: "groq",
          model: "qwen/qwen3-32b",
          max_tokens: 4096,
        }),
      ),
    ).toBe(8_192);
  });

  it("caps the effective budget at 200k", () => {
    expect(
      resolveEffectiveMaxTokens(
        makeSettings({
          provider: "anthropic-compatible",
          model: "claude-sonnet-4-5",
          max_tokens: 200_000,
        }),
      ),
    ).toBe(200_000);
  });
});
