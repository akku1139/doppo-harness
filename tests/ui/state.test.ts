import { describe, it, expect } from "vitest";
import { catalogSnapshot } from "../../src/config/model-catalog.js";
import {
  applyEnabled,
  capabilityBadges,
  effortLabel,
  effortsFor,
  filterModels,
  formatContextWindow,
  getModelView,
  getProviderView,
  isPresetModel,
  isProviderConnected,
  isRunningState,
  isNearBottom,
  mergeModelsForProvider,
  nextRunState,
  runStateLabel,
  selectionSummary,
  shouldSweepSpinners,
} from "../../src/ui/state.js";

describe("UI run-state machine", () => {
  it("moves through thinking -> streaming -> tool_running -> idle", () => {
    let state = nextRunState("idle", { type: "run-start" });
    expect(state).toBe("thinking");
    state = nextRunState(state, { type: "status", status: "thinking" });
    expect(state).toBe("thinking");
    state = nextRunState(state, { type: "delta", text: "x" });
    expect(state).toBe("streaming");
    state = nextRunState(state, { type: "tool-start" });
    expect(state).toBe("tool_running");
    state = nextRunState(state, { type: "thinking-end" });
    expect(state).toBe("streaming");
    state = nextRunState(state, { type: "done" });
    expect(state).toBe("idle");
  });

  it("settles to idle on done/error/abort and stream end", () => {
    expect(nextRunState("thinking", { type: "error" })).toBe("idle");
    expect(nextRunState("thinking", { type: "abort" })).toBe("idle");
    expect(nextRunState("streaming", { type: "done" })).toBe("idle");
    expect(nextRunState("tool_running", null, { streamEnd: true })).toBe("idle");
    expect(nextRunState("thinking", { type: "status", status: "idle" })).toBe(
      "streaming",
    );
    expect(isRunningState("thinking")).toBe(true);
    expect(isRunningState("idle")).toBe(false);
    expect(runStateLabel("tool_running")).toBe("ツール実行中");
  });

  it("sweeps spinners on every phase-ending event", () => {
    for (const ev of [
      { type: "thinking-end" },
      { type: "delta" },
      { type: "tool-start" },
      { type: "done" },
      { type: "error" },
      { type: "abort" },
      { type: "status", status: "idle" },
    ]) {
      expect(shouldSweepSpinners(ev)).toBe(true);
    }
    expect(shouldSweepSpinners(null, { streamEnd: true })).toBe(true);
    expect(shouldSweepSpinners({ type: "status", status: "thinking" })).toBe(false);
    expect(shouldSweepSpinners({ type: "run-start" })).toBe(false);
  });

  it("settles to idle when a stop notice arrives (sidebar/pill consistency)", () => {
    const stopNotice = { type: "notice", text: "停止しました" };
    const otherNotice = { type: "notice", text: "何かの通知" };
    expect(nextRunState("streaming", stopNotice)).toBe("idle");
    expect(nextRunState("tool_running", stopNotice)).toBe("idle");
    expect(nextRunState("streaming", otherNotice)).toBe("streaming");
    expect(shouldSweepSpinners(stopNotice)).toBe(true);
    expect(shouldSweepSpinners(otherNotice)).toBe(false);
  });
});

describe("auto-scroll follow window", () => {
  it("follows only while parked near the bottom", () => {
    // 1000px content, 400px viewport.
    expect(isNearBottom(1000, 600, 400)).toBe(true); // exactly at bottom
    expect(isNearBottom(1000, 550, 400)).toBe(true); // 50px from bottom
    expect(isNearBottom(1000, 500, 400)).toBe(false); // 100px from bottom
  });

  it("treats non-scrollable or invalid geometry as followable", () => {
    expect(isNearBottom(300, 0, 400)).toBe(true);
    expect(isNearBottom(NaN, 0, 400)).toBe(true);
    expect(isNearBottom(1000, 600, 400, -1)).toBe(true); // falls back to 80
  });
});

describe("MODEL tab logic", () => {
  const catalog = catalogSnapshot({
    provider: "openai-compatible",
    model: "o3",
    reasoning_effort: "high",
  });

  it("resolves providers/models and custom fallbacks", () => {
    expect(getProviderView(catalog, "openai-compatible")?.id).toBe(
      "openai-compatible",
    );
    expect(getModelView(catalog, "openai-compatible", "o3")?.id).toBe("o3");
    expect(getModelView(catalog, "openai-compatible", "nope")?.id).toBe("custom");
    expect(getModelView(catalog, "unknown", "o3")).toBeNull();
  });

  it("distinguishes preset models from free-form custom IDs", () => {
    // The MODEL tab keys the custom input's visibility off this: a custom ID
    // must stay visible after blur, a preset must not.
    expect(isPresetModel(catalog, "openai-compatible", "o3")).toBe(true);
    expect(isPresetModel(catalog, "openai-compatible", "my-custom-id")).toBe(false);
    expect(isPresetModel(catalog, "openai-compatible", "")).toBe(false);
    expect(isPresetModel(catalog, "unknown", "o3")).toBe(false);
  });

  it("exposes only supported efforts per model", () => {
    expect(effortsFor(catalog, "openai-compatible", "o3")).toEqual([
      "none",
      "low",
      "medium",
      "high",
    ]);
    expect(effortsFor(catalog, "openai-compatible", "gpt-4.1-mini")).toEqual([]);
    expect(effortsFor(catalog, "custom", "my-model")).toContain("xhigh");
    expect(effortLabel("none")).toBe("off");
    expect(effortLabel("high")).toBe("high");
  });

  it("filters models by id/label", () => {
    expect(filterModels(catalog, "openai-compatible", "").length).toBeGreaterThan(2);
    expect(
      filterModels(catalog, "openai-compatible", "gpt").map((m) => m.id),
    ).toEqual(["gpt-4.1-mini", "gpt-4.1", "gpt-5"]);
    expect(filterModels(catalog, "openai-compatible", "O4").map((m) => m.id)).toEqual([
      "o4-mini",
    ]);
  });

  it("formats the context window and capability badges", () => {
    expect(formatContextWindow(128_000)).toBe("128k");
    expect(formatContextWindow(200_000)).toBe("200k");
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(999_999)).toBe("1M");
    expect(formatContextWindow(undefined)).toBe("—");
    expect(formatContextWindow(Infinity)).toBe("—");
    expect(formatContextWindow(-1)).toBe("—");

    expect(capabilityBadges(catalog, "openai-compatible", "o3")).toEqual([
      { label: "Tools", active: true },
      { label: "Reasoning", active: true },
      { label: "Cache", active: true },
    ]);
    expect(capabilityBadges(catalog, "openai-compatible", "gpt-4.1-mini")[1]).toEqual({
      label: "Reasoning",
      active: false,
    });
  });

  it("gates Apply on an actual draft change", () => {
    const applied = {
      provider: "openai-compatible",
      model: "o3",
      reasoning_effort: "high",
    };
    expect(
      applyEnabled(catalog, { provider: "openai-compatible", model: "o3", effort: "high" }, applied),
    ).toBe(false);
    expect(
      applyEnabled(catalog, { provider: "openai-compatible", model: "o3", effort: "low" }, applied),
    ).toBe(true);
    expect(applyEnabled(catalog, { provider: "openai-compatible", model: "" }, applied)).toBe(
      false,
    );
  });

  it("summarizes the selection for the MODEL panel", () => {
    const summary = selectionSummary(catalog, {
      provider: "openai-compatible",
      model: "o3",
      effort: "high",
    });
    expect(summary.providerLabel).toBe("OpenAI");
    expect(summary.contextLabel).toBe("200k");
    expect(summary.effortLabel).toBe("high");
    expect(summary.supportsReasoning).toBe(true);
    expect(summary.badges.map((b) => b.label)).toEqual(["Tools", "Reasoning", "Cache"]);
  });

  it("shows a free-form custom model id instead of the fallback label", () => {
    const summary = selectionSummary(catalog, {
      provider: "openai-compatible",
      model: "my-private-model",
      effort: "none",
    });
    expect(summary.modelLabel).toBe("my-private-model");
    expect(summary.modelId).toBe("my-private-model");
  });
});

describe("provider connect / live model logic", () => {
  const commandCode = catalogSnapshot({
    provider: "commandcode",
    model: "deepseek/deepseek-v4.1-flash",
    reasoning_effort: "low",
  });

  it("never exposes medium for Command Code DeepSeek models", () => {
    const efforts = effortsFor(
      commandCode,
      "commandcode",
      "deepseek/deepseek-v4.1-flash",
    );
    expect(efforts).toEqual(["none", "low", "high", "max"]);
    expect(efforts).not.toContain("medium");
  });

  it("resolves a custom endpoint's efforts through compat_provider", () => {
    const efforts = effortsFor(
      commandCode,
      "custom",
      "deepseek/deepseek-v4.1-flash",
      "commandcode",
    );
    expect(efforts).toEqual(["none", "low", "high", "max"]);
    expect(efforts).not.toContain("medium");

    // Without a compat provider the custom fallback is used.
    expect(effortsFor(commandCode, "custom", "whatever")).toContain("xhigh");
  });

  it("prefers live-discovered supportedEfforts", () => {
    const live = [
      {
        id: "my-live-model",
        label: "My Live Model",
        supportsReasoning: true,
        supportedEfforts: ["none", "low"],
        capabilities: ["chat"],
      },
    ];
    expect(
      effortsFor(commandCode, "custom", "my-live-model", "commandcode", live),
    ).toEqual(["none", "low"]);
  });

  it("merges live models first and falls back to filtered presets", () => {
    const liveByProvider = {
      "openai-compatible": [
        { id: "gpt-live", label: "GPT Live", contextWindow: 32_000 },
        { id: "other-model", label: "Other Model" },
      ],
    };
    expect(
      mergeModelsForProvider(commandCode, "openai-compatible", liveByProvider, "")
        .map((m) => m.id),
    ).toEqual(["gpt-live", "other-model"]);
    expect(
      mergeModelsForProvider(commandCode, "openai-compatible", liveByProvider, "live")
        .map((m) => m.id),
    ).toEqual(["gpt-live"]);
    expect(
      mergeModelsForProvider(commandCode, "openai-compatible", {}, "gpt")
        .map((m) => m.id),
    ).toEqual(["gpt-4.1-mini", "gpt-4.1", "gpt-5"]);
  });

  it("detects connected providers", () => {
    const connected = catalogSnapshot({
      provider: "commandcode",
      provider_keys: { commandcode: "sk-test" },
    });
    expect(isProviderConnected(connected, "commandcode")).toBe(true);
    expect(isProviderConnected(connected, "openai-compatible")).toBe(false);
    expect(isProviderConnected(null, "commandcode")).toBe(false);
  });

  it("marks Apply dirty when compat_provider or custom endpoint changes", () => {
    const applied = catalogSnapshot({
      provider: "custom",
      model: "my-model",
      reasoning_effort: "none",
      compat_provider: "openai-compatible",
      endpoint_url: "http://127.0.0.1:11434/v1",
    });
    expect(
      applyEnabled(
        applied,
        {
          provider: "custom",
          model: "my-model",
          effort: "none",
          compatProvider: "openai-compatible",
          endpointUrl: "http://127.0.0.1:11434/v1/",
        },
        applied.current,
      ),
    ).toBe(false);
    expect(
      applyEnabled(
        applied,
        {
          provider: "custom",
          model: "my-model",
          effort: "none",
          compatProvider: "commandcode",
          endpointUrl: "http://127.0.0.1:11434/v1",
        },
        applied.current,
      ),
    ).toBe(true);
    expect(
      applyEnabled(
        applied,
        {
          provider: "custom",
          model: "my-model",
          effort: "none",
          compatProvider: "openai-compatible",
          endpointUrl: "http://127.0.0.1:1234/v1",
        },
        applied.current,
      ),
    ).toBe(true);
  });

  it("shortens minimal to min and leaves other labels intact", () => {
    expect(effortLabel("minimal")).toBe("min");
    expect(effortLabel("none")).toBe("off");
    expect(effortLabel("xhigh")).toBe("xhigh");
  });
});
