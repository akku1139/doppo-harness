import { describe, expect, it } from "vitest";
import {
  computeCacheStats,
  formatCompactTokens,
  formatUsd,
  resolveRunStatus,
  resolveTodoBarState,
} from "../src/ui/format.js";
import {
  effortsFor,
  isNearBottom,
  isPresetModel,
  isProviderConnected,
  mergeModelsForProvider,
  nextRunState,
  shouldSweepSpinners,
} from "../src/ui/state.js";
import { renderMarkdownSafely } from "../src/ui/sanitize.js";
import { formatSseFrame } from "../src/server/sse.js";

describe("run status at the browser boundary", () => {
  it("clears waiting UI on completion, error, cancel, and an unexpected EOF", () => {
    let state = nextRunState("idle", { type: "run-start" });
    expect(state).toBe("thinking");
    state = nextRunState(state, { type: "tool-start" });
    expect(state).toBe("tool_running");
    for (const type of ["done", "abort", "error"]) {
      expect(nextRunState(state, { type })).toBe("idle");
      expect(shouldSweepSpinners({ type })).toBe(true);
    }
    expect(nextRunState(state, null, { streamEnd: true })).toBe("idle");
    expect(shouldSweepSpinners(null, { streamEnd: true })).toBe(true);
  });

  it("encodes multiline tool output as a single parseable SSE data line", () => {
    const event = { type: "tool-end" as const, name: "read_file", output: "one\n二\u2028三", ok: true };
    const [data, ...rest] = formatSseFrame(event).split("\n");
    expect(rest).toEqual(["", ""]);
    expect(JSON.parse(data!.slice(6))).toEqual(event);
  });

  it("does not misclassify notices merely mentioning '停止' as stopped", () => {
    expect(
      resolveRunStatus({
        type: "notice",
        text: "[Auditor] FAIL: プロセス停止処理の検証が未達のため継続します",
      }),
    ).toBeNull();
    expect(resolveRunStatus({ type: "notice", text: "停止しました" })).toEqual({
      state: "idle",
      label: "停止",
    });
    expect(
      resolveRunStatus({
        type: "notice",
        text: "最大ターン数 (60) に達したため停止しました",
      }),
    ).toEqual({
      state: "idle",
      label: "停止",
    });
    expect(resolveRunStatus({ type: "error", text: "Audit failed" })).toEqual({
      state: "error",
      label: "エラー",
    });
    expect(resolveRunStatus({ type: "done" }, { hasError: true })).toEqual({
      state: "error",
      label: "エラー",
    });
  });

  it("refuses to display all-done green TODO bar when goal.status is working or blocked", () => {
    const tasks = [
      { status: "done", title: "Step 1" },
      { status: "done", title: "Step 2" },
    ];
    const working = resolveTodoBarState(tasks, "working");
    expect(working.showCompleted).toBe(false);
    expect(working.dotState).toBe("doing");
    expect(working.fillState).toBe("active");
    expect(working.label).not.toContain("すべてのタスクが完了しました");

    const blocked = resolveTodoBarState(tasks, "blocked");
    expect(blocked.showCompleted).toBe(false);
    expect(blocked.fillState).toBe("active");

    const done = resolveTodoBarState(tasks, "done");
    expect(done.showCompleted).toBe(true);
    expect(done.dotState).toBe("done");
    expect(done.fillState).toBe("done");
    expect(done.label).toBe("すべてのタスクが完了しました");
  });
});

describe("markdown sanitize fail-closed rendering", () => {
  const raw = "# Title\n\n<script>alert(1)</script>";

  it("forwards the strict DOMPurify config: style attr, svg/math tags, URI regexp", () => {
    let captured: Record<string, unknown> | undefined;
    const deps = {
      marked: { parse: (md: string) => `<h1>${md}</h1>` },
      DOMPurify: {
        sanitize: (html: string, config?: Record<string, unknown>) => {
          captured = config;
          return html;
        },
      },
    };
    const el = { innerHTML: "", textContent: "" };
    const result = renderMarkdownSafely(el, "hi", deps);
    expect(result.usedFallback).toBe(false);
    expect(result.html ?? "").toContain("hi");
    expect(el.innerHTML).toContain("hi");
    const cfg = captured as {
      FORBID_ATTR?: string[];
      FORBID_TAGS?: string[];
      ALLOWED_URI_REGEXP?: RegExp;
    };
    expect(cfg.FORBID_ATTR).toContain("style");
    expect(cfg.FORBID_TAGS).toContain("svg");
    expect(cfg.FORBID_TAGS).toContain("math");
    expect(cfg.ALLOWED_URI_REGEXP).toBeInstanceOf(RegExp);
  });

  it("fails closed to textContent when the sanitizer pipeline is unusable", () => {
    const marked = { parse: (md: string) => `<p>${md}</p>` };

    // DOMPurify missing entirely.
    const el1 = { innerHTML: "", textContent: "" };
    expect(renderMarkdownSafely(el1, raw, { marked })).toEqual({ usedFallback: true });
    expect(el1.textContent).toBe(raw);
    expect(el1.innerHTML).toBe("");

    // marked itself throws.
    const el2 = { innerHTML: "", textContent: "" };
    expect(renderMarkdownSafely(el2, raw, {
      marked: { parse: () => { throw new Error("marked boom"); } },
      DOMPurify: { sanitize: (html: string) => html },
    })).toEqual({ usedFallback: true });
    expect(el2.textContent).toBe(raw);

    // DOMPurify throws.
    const el3 = { innerHTML: "", textContent: "" };
    expect(renderMarkdownSafely(el3, raw, {
      marked,
      DOMPurify: { sanitize: () => { throw new Error("purify boom"); } },
    })).toEqual({ usedFallback: true });
    expect(el3.textContent).toBe(raw);

    // marked returns a non-string: still fail closed, never innerHTML.
    const el4 = { innerHTML: "", textContent: "" };
    expect(renderMarkdownSafely(el4, raw, {
      marked: { parse: () => undefined as unknown as string },
    })).toEqual({ usedFallback: true });
    expect(el4.textContent).toBe(raw);
    expect(el4.innerHTML).toBe("");
  });

  it("strips javascript: and data: hrefs defensively even when DOMPurify is a stub", () => {
    const makeLink = (href: string) => {
      const removed: string[] = [];
      const set: Array<[string, string]> = [];
      return {
        link: {
          getAttribute: (name: string) => (name === "href" ? href : null),
          removeAttribute: (name: string) => { removed.push(name); },
          setAttribute: (name: string, value: string) => { set.push([name, value]); },
        },
        removed,
        set,
      };
    };
    const evil = makeLink("javascript:alert(1)");
    const dataUrl = makeLink("data:text/html,<script>alert(1)</script>");
    const safe = makeLink("https://example.com/docs");
    const el = {
      innerHTML: "",
      textContent: "",
      querySelectorAll: () => [evil.link, dataUrl.link, safe.link],
    };

    const result = renderMarkdownSafely(el, "[links]", {
      marked: { parse: () => "<p>links</p>" },
      // A stub that ignores the sanitize config must not get anyone hurt:
      // the post-sanitize hardening pass still neutralizes dangerous hrefs.
      DOMPurify: { sanitize: (html: string) => html },
    });
    expect(result.usedFallback).toBe(false);
    expect(evil.removed).toContain("href");
    expect(dataUrl.removed).toContain("href");
    expect(safe.removed).not.toContain("href");
    for (const hardened of [evil.set, dataUrl.set, safe.set]) {
      expect(hardened).toContainEqual(["target", "_blank"]);
      expect(hardened).toContainEqual(["rel", "noopener noreferrer"]);
    }
  });

  it("strips control-character obfuscated hrefs even when DOMPurify is a stub", () => {
    const makeLink = (href: string) => {
      const removed: string[] = [];
      const set: Array<[string, string]> = [];
      return {
        link: {
          getAttribute: (name: string) => (name === "href" ? href : null),
          removeAttribute: (name: string) => { removed.push(name); },
          setAttribute: (name: string, value: string) => { set.push([name, value]); },
        },
        removed,
        set,
      };
    };
    // Browsers ignore control characters and whitespace inside URLs, so both
    // of these execute as `javascript:` links once rendered.
    const tabEvil = makeLink("java\tscript:alert(1)");
    const ctrlEvil = makeLink("\x01javascript:alert(1)");
    const el = {
      innerHTML: "",
      textContent: "",
      querySelectorAll: () => [tabEvil.link, ctrlEvil.link],
    };

    const result = renderMarkdownSafely(el, "[links]", {
      marked: { parse: () => "<p>links</p>" },
      // A stub that ignores the sanitize config: the post-sanitize hardening
      // pass must still recognize the obfuscated schemes after stripping.
      DOMPurify: { sanitize: (html: string) => html },
    });
    expect(result.usedFallback).toBe(false);
    expect(tabEvil.removed).toContain("href");
    expect(ctrlEvil.removed).toContain("href");
  });
});

describe("usage formatting edge cases", () => {
  it("formatUsd renders invalid and tiny amounts without NaN leaks", () => {
    expect(formatUsd(Number.NaN)).toBe("—");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatUsd(-1)).toBe("—");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.004)).toBe("<$0.01");
    expect(formatUsd(12.3)).toBe("$12.30");
    expect(formatUsd(2500)).toBe("$2.5k");
  });

  it("formatCompactTokens clamps negative/NaN/Infinity counts to a plain 0", () => {
    expect(formatCompactTokens(Number.NaN)).toBe("0");
    expect(formatCompactTokens(-100)).toBe("0");
    expect(formatCompactTokens(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatCompactTokens(480)).toBe("480");
    expect(formatCompactTokens(1500)).toBe("1.5k");
    expect(formatCompactTokens(972_500)).toBe("973k");
    // 999_999 must render as 1M, never "1000k".
    expect(formatCompactTokens(999_999)).toBe("1M");
    expect(formatCompactTokens(1_500_000)).toBe("1.5M");
  });

  it("computeCacheStats clamps cached > input and sanitizes bad counters", () => {
    expect(computeCacheStats(undefined)).toEqual({ input: 0, cached: 0, newInput: 0, rate: 0 });
    expect(computeCacheStats({ inputTokens: Number.NaN, cachedInputTokens: Number.NaN }))
      .toEqual({ input: 0, cached: 0, newInput: 0, rate: 0 });
    expect(computeCacheStats({ inputTokens: -10, cachedInputTokens: -5 }))
      .toEqual({ input: 0, cached: 0, newInput: 0, rate: 0 });
    // A stale provider counter must never produce >100% or negative new input.
    expect(computeCacheStats({ inputTokens: 100, cachedInputTokens: 250 }))
      .toEqual({ input: 100, cached: 100, newInput: 0, rate: 100 });
    expect(computeCacheStats({ inputTokens: 200, cachedInputTokens: 150 }))
      .toEqual({ input: 200, cached: 150, newInput: 50, rate: 75 });
  });
});

describe("state.js d.ts surface compatibility", () => {
  const catalog = {
    providers: [
      {
        id: "prov-a",
        label: "Provider A",
        models: [
          { id: "m1", label: "Model One", supportedEfforts: ["low", "medium"] },
          { id: "m2", label: "Model Two", supportedEfforts: ["high"] },
        ],
        fallbackModel: { id: "m2", label: "Model Two", supportedEfforts: ["high"] },
      },
    ],
    connectedProviders: ["prov-a"],
  };

  it("exercises isNearBottom with finite, threshold, and non-finite metrics", () => {
    expect(isNearBottom(1000, 900, 100)).toBe(true); // gap 0
    expect(isNearBottom(1000, 100, 100)).toBe(false); // gap 800
    expect(isNearBottom(1000, 880, 100, 20)).toBe(true); // gap 20 == threshold
    expect(isNearBottom(1000, 850, 100, 20)).toBe(false); // gap 50
    // Bad metrics fail open (stick to the bottom) rather than freezing scroll.
    expect(isNearBottom(Number.NaN, 0, 0)).toBe(true);
  });

  it("exercises catalog lookups against the .d.ts signatures", () => {
    expect(isPresetModel(catalog, "prov-a", "m1")).toBe(true);
    expect(isPresetModel(catalog, "prov-a", "custom-id")).toBe(false);
    expect(isPresetModel(catalog, "unknown-provider", "m1")).toBe(false);
    expect(isPresetModel(catalog, "prov-a", "")).toBe(false);

    expect(isProviderConnected(catalog, "prov-a")).toBe(true);
    expect(isProviderConnected(catalog, "prov-b")).toBe(false);
    expect(isProviderConnected({ connectedProviders: [] }, "prov-a")).toBe(false);

    // Live models win over catalog presets; map and array forms both work.
    const live = [
      { id: "lm1", label: "Live One" },
      { id: "lm2", label: "Live Two" },
    ];
    expect(mergeModelsForProvider(catalog, "prov-a", live, "two"))
      .toEqual([expect.objectContaining({ id: "lm2" })]);
    expect(mergeModelsForProvider(catalog, "prov-a", { "prov-a": live }, "one"))
      .toEqual([expect.objectContaining({ id: "lm1" })]);
    expect(mergeModelsForProvider(catalog, "prov-a", null, "two"))
      .toEqual([expect.objectContaining({ id: "m2" })]);

    // effortsFor with all 5 args: live model wins, then the compat provider,
    // then the catalog preset / fallback model.
    expect(effortsFor(catalog, "custom", "m1", "prov-a", [
      { id: "m1", label: "Live Model One", supportedEfforts: ["live"] },
    ])).toEqual(["live"]);
    expect(effortsFor(catalog, "custom", "m1", "prov-a")).toEqual(["low", "medium"]);
    expect(effortsFor(catalog, "prov-a", "m1")).toEqual(["low", "medium"]);
    expect(effortsFor(catalog, "prov-a", "unknown-id")).toEqual(["high"]);
  });
});
