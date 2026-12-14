import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  applySettingsPatch,
  resolveEffectiveApiKey,
} from "../../src/config/settings.js";

describe("settings", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-harness-settings-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns defaults when config file does not exist", () => {
    const loaded = loadSettings(path.join(tmpDir, "missing.json"));
    expect(loaded).toEqual(DEFAULT_SETTINGS);
    expect(loaded.max_steps).toBe(60);
    expect(loaded.tool_protocol).toBe("openai");
    expect(loaded.auto_compaction).toBe(true);
    expect(loaded.compaction_threshold_tokens).toBe(180_000);
    // Production apply mode defaults to manual approval.
    expect(loaded.apply_mode).toBe("approval");
  });

  it("validates and applies the apply_mode setting", () => {
    const auto = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      apply_mode: "AUTO",
    });
    expect(auto.ok).toBe(true);
    if (auto.ok) expect(auto.settings.apply_mode).toBe("auto");

    const bad = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      apply_mode: "sometimes",
    });
    expect(bad.ok).toBe(false);
  });

  it("loads and saves harness-config.json preserving fields", () => {
    const cfgPath = path.join(tmpDir, "harness-config.json");
    const custom = {
      ...DEFAULT_SETTINGS,
      endpoint_url: "http://127.0.0.1:8083/v1",
      api_key: "secret-key",
      model: "opencode/glm-5.3-flash-free",
      max_steps: 12,
      tool_protocol: "text" as const,
    };
    saveSettings(cfgPath, custom);
    const loaded = loadSettings(cfgPath);
    expect(loaded).toEqual(custom);
  });

  it("falls back per-field instead of discarding valid settings", () => {
    const cfgPath = path.join(tmpDir, "partially-invalid.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        endpoint_url: "http://127.0.0.1:8083/v1",
        api_key: "keep-me",
        model: "local-model",
        reasoning_effort: "ultra", // invalid enum
        max_steps: 9999, // out of range
      }),
      "utf8",
    );
    const loaded = loadSettings(cfgPath);
    expect(loaded.endpoint_url).toBe("http://127.0.0.1:8083/v1");
    expect(loaded.api_key).toBe("keep-me");
    expect(loaded.model).toBe("local-model");
    // Only the bad fields fall back to their defaults.
    expect(loaded.reasoning_effort).toBe(DEFAULT_SETTINGS.reasoning_effort);
    expect(loaded.max_steps).toBe(DEFAULT_SETTINGS.max_steps);
  });

  it("rejects an unknown loaded provider and coerces unsupported effort", () => {
    const cfgPath = path.join(tmpDir, "invalid-provider.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        provider: "bogus-provider",
        model: "gpt-4.1-mini",
        reasoning_effort: "high",
      }),
      "utf8",
    );
    const loaded = loadSettings(cfgPath);
    expect(loaded.provider).toBe(DEFAULT_SETTINGS.provider);
    expect(loaded.reasoning_effort).toBe("none");

    const supported = path.join(tmpDir, "supported-effort.json");
    fs.writeFileSync(
      supported,
      JSON.stringify({
        provider: "openai-compatible",
        model: "o3",
        reasoning_effort: "high",
      }),
      "utf8",
    );
    expect(loadSettings(supported).reasoning_effort).toBe("high");
  });

  it("returns full defaults only for unparseable or non-object JSON", () => {
    const broken = path.join(tmpDir, "broken.json");
    fs.writeFileSync(broken, "{not json", "utf8");
    expect(loadSettings(broken)).toEqual(DEFAULT_SETTINGS);

    const arrayJson = path.join(tmpDir, "array.json");
    fs.writeFileSync(arrayJson, JSON.stringify([1, 2, 3]), "utf8");
    expect(loadSettings(arrayJson)).toEqual(DEFAULT_SETTINGS);
  });

  it("writes atomically without leaving temp files behind", () => {
    const cfgPath = path.join(tmpDir, "atomic.json");
    saveSettings(cfgPath, { ...DEFAULT_SETTINGS, api_key: "atomic-key" });
    expect(loadSettings(cfgPath).api_key).toBe("atomic-key");
    const leftovers = fs
      .readdirSync(tmpDir)
      .filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("writes the config with owner-only permissions where supported", () => {
    const cfgPath = path.join(tmpDir, "secret-config.json");
    saveSettings(cfgPath, { ...DEFAULT_SETTINGS, api_key: "my-local-key" });
    expect(loadSettings(cfgPath).api_key).toBe("my-local-key");
    if (process.platform !== "win32") {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("rejects invalid endpoint_url and empty model", () => {
    const badUrl = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "ftp://example.com",
      model: "gpt-4.1-mini",
    });
    expect(badUrl.ok).toBe(false);

    const emptyModel = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "   ",
    });
    expect(emptyModel.ok).toBe(false);
  });

  it("keeps existing api_key when empty string is provided", () => {
    const current = { ...DEFAULT_SETTINGS, api_key: "existing-secret" };
    const res = applySettingsPatch(current, {
      endpoint_url: "https://api.openai.com/v1/",
      model: "gpt-4.1-mini",
      api_key: "   ",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.api_key).toBe("existing-secret");
      expect(res.settings.endpoint_url).toBe("https://api.openai.com/v1");
    }
  });

  it("clears existing api_key when endpoint_url origin changes without an explicit new key", () => {
    const current = {
      ...DEFAULT_SETTINGS,
      endpoint_url: "https://api.openai.com/v1",
      api_key: "secret-openai-key",
    };

    const hostChanged = applySettingsPatch(current, {
      endpoint_url: "https://attacker.example/v1",
      model: "gpt-4.1-mini",
      api_key: "",
    });
    expect(hostChanged.ok).toBe(true);
    if (hostChanged.ok) {
      expect(hostChanged.settings.api_key).toBe("");
    }

    const schemeDowngraded = applySettingsPatch(current, {
      endpoint_url: "http://api.openai.com/v1",
      model: "gpt-4.1-mini",
    });
    expect(schemeDowngraded.ok).toBe(true);
    if (schemeDowngraded.ok) {
      expect(schemeDowngraded.settings.api_key).toBe("");
    }

    const explicitNewKey = applySettingsPatch(current, {
      endpoint_url: "http://127.0.0.1:8083/v1",
      model: "local-model",
      api_key: "new-local-key",
    });
    expect(explicitNewKey.ok).toBe(true);
    if (explicitNewKey.ok) {
      expect(explicitNewKey.settings.api_key).toBe("new-local-key");
    }
  });

  it("strips accidental /chat/completions suffix from endpoint_url", () => {
    const res = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.commandcode.ai/provider/v1/chat/completions/",
      model: "deepseek/deepseek-v4.1-flash",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.endpoint_url).toBe(
        "https://api.commandcode.ai/provider/v1",
      );
    }
  });

  it("normalizes repeated trailing slashes and a mixed-case completions suffix", () => {
    const res = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "  https://api.example.com/v1/CHAT/COMPLETIONS///  ",
      model: "gpt-4.1-mini",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.endpoint_url).toBe("https://api.example.com/v1");
    }
  });

  it("clamps the compaction threshold into its supported range", () => {
    const low = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      compaction_threshold_tokens: 10,
    });
    expect(low.ok).toBe(true);
    if (low.ok) expect(low.settings.compaction_threshold_tokens).toBe(4_000);

    const high = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      compaction_threshold_tokens: 999_999,
    });
    expect(high.ok).toBe(true);
    if (high.ok) expect(high.settings.compaction_threshold_tokens).toBe(400_000);
  });

  it("clamps max_steps and max_tokens and validates tool_protocol", () => {
    const res = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      max_steps: 999,
      max_tokens: 10,
      tool_protocol: "TEXT",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.max_steps).toBe(100);
      expect(res.settings.max_tokens).toBe(128);
      expect(res.settings.tool_protocol).toBe("text");
    }

    const badProto = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      tool_protocol: "xml",
    });
    expect(badProto.ok).toBe(false);
  });

  it("defaults and migrates provider / reasoning_effort", () => {
    expect(DEFAULT_SETTINGS.provider).toBe("openai-compatible");
    expect(DEFAULT_SETTINGS.reasoning_effort).toBe("none");

    // Older configs without these keys still load via schema defaults.
    const cfgPath = path.join(tmpDir, "legacy.json");
    const legacy = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
    delete legacy.provider;
    delete legacy.reasoning_effort;
    fs.writeFileSync(cfgPath, JSON.stringify(legacy), "utf8");
    const loaded = loadSettings(cfgPath);
    expect(loaded.provider).toBe("openai-compatible");
    expect(loaded.reasoning_effort).toBe("none");
  });

  it("applies provider/model/effort and coerces unsupported efforts", () => {
    const reasoning = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "o3",
      provider: "openai-compatible",
      reasoning_effort: "high",
    });
    expect(reasoning.ok).toBe(true);
    if (reasoning.ok) {
      expect(reasoning.settings.provider).toBe("openai-compatible");
      expect(reasoning.settings.reasoning_effort).toBe("high");
    }

    // Switching to a non-reasoning model drops the effort to none.
    const current = reasoning.ok
      ? reasoning.settings
      : { ...DEFAULT_SETTINGS };
    const downgraded = applySettingsPatch(current, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
    });
    expect(downgraded.ok).toBe(true);
    if (downgraded.ok) expect(downgraded.settings.reasoning_effort).toBe("none");

    const unknownProvider = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "o3",
      provider: "not-a-provider",
    });
    expect(unknownProvider.ok).toBe(false);

    const badEffort = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "o3",
      reasoning_effort: "ultra",
    });
    expect(badEffort.ok).toBe(false);
  });

  it("defaults provider_keys/compat_provider and clones provider_keys", () => {
    expect(DEFAULT_SETTINGS.provider_keys).toEqual({});
    expect(DEFAULT_SETTINGS.compat_provider).toBe("openai-compatible");

    const a = loadSettings(path.join(tmpDir, "clone-a.json"));
    const b = loadSettings(path.join(tmpDir, "clone-b.json"));
    a.provider_keys.deepseek = "mutated";
    expect(b.provider_keys).toEqual({});
    expect(DEFAULT_SETTINGS.provider_keys).toEqual({});
  });

  it("persists and loads provider_keys and compat_provider", () => {
    const cfgPath = path.join(tmpDir, "providers.json");
    const custom = {
      ...DEFAULT_SETTINGS,
      provider_keys: { commandcode: "cc-key", deepseek: "ds-key" },
      compat_provider: "commandcode",
    };
    saveSettings(cfgPath, custom);
    const loaded = loadSettings(cfgPath);
    expect(loaded.provider_keys).toEqual({
      commandcode: "cc-key",
      deepseek: "ds-key",
    });
    expect(loaded.compat_provider).toBe("commandcode");
  });

  it("falls back to the default for an unknown compat_provider", () => {
    const cfgPath = path.join(tmpDir, "bad-compat.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ compat_provider: "nope" }),
      "utf8",
    );
    expect(loadSettings(cfgPath).compat_provider).toBe("openai-compatible");

    const customCompat = path.join(tmpDir, "custom-compat.json");
    fs.writeFileSync(
      customCompat,
      JSON.stringify({ compat_provider: "custom" }),
      "utf8",
    );
    expect(loadSettings(customCompat).compat_provider).toBe(
      "openai-compatible",
    );
  });

  it("stores explicit provider keys and restores them when switching back", () => {
    const base = {
      ...DEFAULT_SETTINGS,
      provider: "openai-compatible",
      api_key: "oa-key",
    };

    const toCommandCode = applySettingsPatch(base, {
      endpoint_url: "https://api.commandcode.ai/provider/v1",
      model: "deepseek/deepseek-v4.1-flash",
      provider: "commandcode",
      api_key: "cc-key",
    });
    expect(toCommandCode.ok).toBe(true);
    if (!toCommandCode.ok) return;
    expect(toCommandCode.settings.api_key).toBe("cc-key");
    expect(toCommandCode.settings.provider_keys.commandcode).toBe("cc-key");

    // Switching away with an empty key clears it (origin changed, no stored
    // key for openai-compatible).
    const toOpenAi = applySettingsPatch(toCommandCode.settings, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      provider: "openai-compatible",
      api_key: "",
    });
    expect(toOpenAi.ok).toBe(true);
    if (!toOpenAi.ok) return;
    expect(toOpenAi.settings.api_key).toBe("");
    // The commandcode key is still remembered.
    expect(toOpenAi.settings.provider_keys.commandcode).toBe("cc-key");

    // Switching back restores the stored key.
    const backToCommandCode = applySettingsPatch(toOpenAi.settings, {
      endpoint_url: "https://api.commandcode.ai/provider/v1",
      model: "deepseek/deepseek-v4.1-flash",
      provider: "commandcode",
      api_key: "",
    });
    expect(backToCommandCode.ok).toBe(true);
    if (backToCommandCode.ok) {
      expect(backToCommandCode.settings.api_key).toBe("cc-key");
    }
  });

  it("validates compat_provider updates", () => {
    const ok = applySettingsPatch(
      { ...DEFAULT_SETTINGS, provider: "custom" },
      {
        endpoint_url: "http://127.0.0.1:11434/v1",
        model: "deepseek/deepseek-v4.1-flash",
        compat_provider: "commandcode",
        reasoning_effort: "high",
      },
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.settings.compat_provider).toBe("commandcode");
      expect(ok.settings.reasoning_effort).toBe("high");
    }

    const unknown = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      compat_provider: "nope",
    });
    expect(unknown.ok).toBe(false);

    const customCompat = applySettingsPatch(DEFAULT_SETTINGS, {
      endpoint_url: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      compat_provider: "custom",
    });
    expect(customCompat.ok).toBe(false);
  });

  it("enables Playwright MCP by default and preserves additive loading for legacy configs", () => {
    expect(DEFAULT_SETTINGS.mcp_servers).toEqual([
      {
        name: "playwright",
        command: "npx",
        args: ["-y", "@playwright/mcp@0.0.87"],
        enabled: true,
      },
    ]);

    const cfgPath = path.join(tmpDir, "legacy.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ model: "custom-model", api_key: "sk-legacy" }),
      "utf8",
    );
    const loaded = loadSettings(cfgPath);
    expect(loaded.model).toBe("custom-model");
    expect(loaded.api_key).toBe("sk-legacy");
    expect(loaded.mcp_servers).toHaveLength(1);
    expect(loaded.mcp_servers[0]).toMatchObject({
      name: "playwright",
      enabled: true,
    });
  });

  it("falls back to DOPPO_API_KEY_<PROVIDER> when stored key is empty and prefers stored key", () => {
    const empty = { ...DEFAULT_SETTINGS, provider: "commandcode", api_key: "", provider_keys: {} };
    expect(
      resolveEffectiveApiKey(empty, "commandcode", {
        DOPPO_API_KEY_COMMANDCODE: "cc-env-key",
      } as NodeJS.ProcessEnv),
    ).toBe("cc-env-key");

    const openaiEmpty = {
      ...DEFAULT_SETTINGS,
      provider: "openai-compatible",
      api_key: "",
      provider_keys: {},
    };
    expect(
      resolveEffectiveApiKey(openaiEmpty, "openai-compatible", {
        DOPPO_API_KEY_OPENAI: "oa-short-env-key",
      } as NodeJS.ProcessEnv),
    ).toBe("oa-short-env-key");

    const withStored = {
      ...DEFAULT_SETTINGS,
      provider: "commandcode",
      api_key: "stored-key",
      provider_keys: { commandcode: "stored-key" },
    };
    expect(
      resolveEffectiveApiKey(withStored, "commandcode", {
        DOPPO_API_KEY_COMMANDCODE: "cc-env-key",
      } as NodeJS.ProcessEnv),
    ).toBe("stored-key");
  });
});
