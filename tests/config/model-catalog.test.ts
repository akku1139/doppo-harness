import { describe, it, expect } from "vitest";
import {
  EFFORTS,
  PROVIDERS,
  catalogSnapshot,
  coerceEffort,
  getProvider,
  isProviderId,
  minimalReasoningEffort,
  resolveReasoningEffort,
  supportedEffortsFor,
} from "../../src/config/model-catalog.js";

describe("model catalog", () => {
  it("exposes the expected providers and effort levels", () => {
    const snap = catalogSnapshot({
      provider: "openai-compatible",
      model: "o3",
      reasoning_effort: "high",
    });
    expect(snap.efforts).toEqual([...EFFORTS]);
    const ids = snap.providers.map((p) => p.id);
    for (const id of [
      "openai-compatible",
      "deepseek",
      "openrouter",
      "gemini",
      "anthropic-compatible",
      "custom",
      "commandcode",
      "xai",
      "groq",
      "mistral",
      "together",
    ]) {
      expect(ids).toContain(id);
      expect(isProviderId(id)).toBe(true);
    }
    expect(snap.current).toEqual({
      provider: "openai-compatible",
      model: "o3",
      reasoning_effort: "high",
      supportedEfforts: ["none", "low", "medium", "high"],
      compat_provider: "openai-compatible",
      endpoint_url: "",
      has_key: false,
    });
  });

  it("lists supported efforts per model (empty for non-reasoning models)", () => {
    expect(supportedEffortsFor("openai-compatible", "gpt-4.1-mini")).toEqual([]);
    expect(supportedEffortsFor("openai-compatible", "o3")).toEqual([
      "none",
      "low",
      "medium",
      "high",
    ]);
    expect(supportedEffortsFor("openrouter", "google/gemini-2.5-pro")).toContain(
      "xhigh",
    );
    // deepseek reasoner has reasoning always on, no effort knob.
    expect(supportedEffortsFor("deepseek", "deepseek-reasoner")).toEqual([]);
    // Unknown custom ids fall back to the provider capability.
    expect(supportedEffortsFor("custom", "my-model")).toContain("xhigh");
    expect(supportedEffortsFor("openai-compatible", "my-model")).toEqual([]);
  });

  it("models Command Code efforts without a medium level", () => {
    for (const model of [
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-fast",
      "deepseek/deepseek-v4-pro",
    ]) {
      const efforts = supportedEffortsFor("commandcode", model);
      expect(efforts).toContain("low");
      expect(efforts).toContain("high");
      expect(efforts).toContain("max");
      expect(efforts).not.toContain("medium");
      expect(coerceEffort("commandcode", model, "medium")).toBe("none");
    }

    // Opus 4.7 also skips medium but exposes xhigh/max.
    const opus = supportedEffortsFor("commandcode", "anthropic/claude-opus-4-7");
    expect(opus).not.toContain("medium");
    expect(opus).toEqual(["none", "low", "high", "xhigh", "max"]);

    // GPT-5 through Command Code keeps medium.
    expect(
      supportedEffortsFor("commandcode", "openai/gpt-5"),
    ).toContain("medium");

    // Free-form Command Code ids must not advertise medium either.
    expect(supportedEffortsFor("commandcode", "some-other-model")).not.toContain(
      "medium",
    );
  });

  it("resolves custom-provider efforts through compat_provider", () => {
    // Without a compat provider the custom endpoint keeps the full range.
    expect(supportedEffortsFor("custom", "deepseek/deepseek-v4.1-flash")).toContain(
      "medium",
    );
    expect(
      resolveReasoningEffort("custom", "deepseek/deepseek-v4.1-flash", "medium"),
    ).toEqual({ wireEffort: "medium" });

    // With commandcode compatibility, medium is unsupported.
    expect(
      supportedEffortsFor(
        "custom",
        "deepseek/deepseek-v4.1-flash",
        "commandcode",
      ),
    ).not.toContain("medium");
    expect(
      resolveReasoningEffort(
        "custom",
        "deepseek/deepseek-v4.1-flash",
        "medium",
        "commandcode",
      ),
    ).toBeNull();
    expect(
      resolveReasoningEffort(
        "custom",
        "deepseek/deepseek-v4.1-flash",
        "low",
        "commandcode",
      ),
    ).toEqual({ wireEffort: "low" });
    expect(
      coerceEffort("custom", "deepseek/deepseek-v4.1-flash", "medium", "commandcode"),
    ).toBe("none");

    // A compat provider with reasoningStyle "none" never sends an effort.
    expect(
      resolveReasoningEffort("custom", "deepseek-chat", "high", "deepseek"),
    ).toBeNull();
  });

  it("exposes cloud vs local providers and local runtime presets", () => {
    expect(getProvider("commandcode")?.kind).toBe("cloud");
    expect(getProvider("openai-compatible")?.label).toBe("OpenAI");
    expect(getProvider("anthropic-compatible")?.label).toBe("Anthropic");
    expect(getProvider("gemini")?.label).toBe("Google Gemini");
    expect(getProvider("xai")?.label).toBe("xAI (Grok)");

    const custom = getProvider("custom")!;
    expect(custom.kind).toBe("local");
    expect(custom.localPresets?.map((p) => p.id)).toEqual([
      "ollama",
      "lmstudio",
      "vllm",
    ]);
    expect(custom.localPresets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ endpoint: "http://127.0.0.1:11434/v1" }),
        expect.objectContaining({ endpoint: "http://127.0.0.1:1234/v1" }),
        expect.objectContaining({ endpoint: "http://127.0.0.1:8000/v1" }),
      ]),
    );

    for (const provider of PROVIDERS) {
      expect(["cloud", "local"]).toContain(provider.kind);
    }
  });

  it("reports connected providers and current connection fields", () => {
    const snap = catalogSnapshot({
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      api_key: "cc-key",
      provider_keys: {
        deepseek: "ds-key",
        "openai-compatible": "   ",
      },
      compat_provider: "commandcode",
      endpoint_url: "https://api.commandcode.ai/provider/v1",
    });
    expect(snap.connectedProviders).toEqual(["deepseek", "commandcode"]);
    expect(snap.current.compat_provider).toBe("commandcode");
    expect(snap.current.endpoint_url).toBe(
      "https://api.commandcode.ai/provider/v1",
    );
    expect(snap.current.has_key).toBe(true);

    const empty = catalogSnapshot({
      provider: "openai-compatible",
      model: "gpt-4.1-mini",
      api_key: "",
      provider_keys: {},
    });
    expect(empty.connectedProviders).toEqual([]);
    expect(empty.current.has_key).toBe(false);
  });

  it("coerces unsupported efforts to none", () => {
    expect(coerceEffort("openai-compatible", "o3", "high")).toBe("high");
    expect(coerceEffort("openai-compatible", "o3", "xhigh")).toBe("none");
    expect(coerceEffort("openai-compatible", "gpt-4.1-mini", "high")).toBe("none");
    expect(coerceEffort("openai-compatible", "o3", "bogus")).toBe("none");
    expect(coerceEffort("custom", "anything", "xhigh")).toBe("xhigh");
  });

  it("maps only supported efforts to the OpenAI reasoning_effort field", () => {
    expect(resolveReasoningEffort("openai-compatible", "o3", "high")).toEqual({
      wireEffort: "high",
    });
    expect(resolveReasoningEffort("openai-compatible", "o3", "none")).toBeNull();
    expect(resolveReasoningEffort("openai-compatible", "o3", "xhigh")).toBeNull();
    expect(
      resolveReasoningEffort("openai-compatible", "gpt-4.1-mini", "high"),
    ).toBeNull();
    // Anthropic-compatible now maps efforts onto reasoning_effort.
    expect(
      resolveReasoningEffort("anthropic-compatible", "claude-sonnet-4", "high"),
    ).toEqual({ wireEffort: "high" });
    // Providers that opted out of effort params send nothing.
    expect(
      resolveReasoningEffort("mistral", "mistral-large-latest", "high"),
    ).toBeNull();
    // Custom endpoints opt in to the full range.
    expect(resolveReasoningEffort("custom", "my-model", "xhigh")).toEqual({
      wireEffort: "xhigh",
    });
  });

  it("picks a low explicit effort for side calls", () => {
    expect(minimalReasoningEffort("openai-compatible", "o3")).toBe("low");
    expect(minimalReasoningEffort("openai-compatible", "gpt-4.1-mini")).toBe(
      "none",
    );
    expect(
      minimalReasoningEffort("custom", "deepseek/deepseek-v4.1-flash", "commandcode"),
    ).toBe("low");
  });

  it("returns a stable snapshot for an unknown provider", () => {
    const snap = catalogSnapshot({ provider: "nope", model: "x" });
    expect(getProvider("nope")).toBeUndefined();
    expect(snap.current.supportedEfforts).toEqual([]);
    expect(snap.current.reasoning_effort).toBe("none");
  });

  it("never advertises duplicate efforts and gives reasoning presets a knob", () => {
    for (const provider of PROVIDERS) {
      for (const model of provider.models) {
        const efforts = model.supportedEfforts;
        expect(new Set(efforts).size).toBe(efforts.length);
        if (model.supportsReasoning && efforts.length > 0) {
          expect(efforts).toContain("none");
        }
      }
    }
  });

  it("does not share mutable capability/effort arrays between presets", () => {
    const a = getProvider("openai-compatible")!.fallbackModel!;
    const b = getProvider("deepseek")!.fallbackModel!;
    expect(a.capabilities).not.toBe(b.capabilities);
    expect(a.supportedEfforts).not.toBe(b.supportedEfforts);
  });
});
