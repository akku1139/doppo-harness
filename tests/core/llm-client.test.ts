import { describe, it, expect, vi } from "vitest";
import type { ModelMessage } from "ai";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import {
  anthropicThinkingBudgetForEffort,
  applyAnthropicMessageCacheBreakpoint,
  buildPromptCacheProviderOptions,
  buildReasoningProviderOptions,
  createAiSdkLlmClient,
  normalizeAnthropicBaseUrl,
  normalizeGoogleBaseUrl,
  resolveNativeTransport,
  supportsAnthropicPromptCaching,
  toModelMessages,
} from "../../src/core/llm-client.js";
import type { Msg } from "../../src/core/types.js";

function settingsWith(
  overrides: Pick<Settings, "provider" | "model" | "endpoint_url">,
): Settings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

const { streamTextMock } = vi.hoisted(() => ({ streamTextMock: vi.fn() }));

vi.mock("ai", () => ({ streamText: streamTextMock }));
vi.mock("@ai-sdk/openai-compatible", () => ({
  createOpenAICompatible: () => ({ chatModel: () => ({}) }),
}));
vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: () => () => ({}),
}));
vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: () => ({
    chat: () => ({}),
    responses: () => ({}),
  }),
}));
vi.mock("@ai-sdk/google", () => ({
  createGoogleGenerativeAI: () => () => ({}),
}));

describe("resolveNativeTransport", () => {
  it("selects native anthropic for direct Anthropic endpoints or empty endpoint", () => {
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "anthropic-compatible",
          model: "claude-sonnet-4-5",
          endpoint_url: "https://api.anthropic.com/v1",
        }),
      ),
    ).toBe("anthropic");
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "anthropic-compatible",
          model: "claude-sonnet-4-5",
          endpoint_url: "",
        }),
      ),
    ).toBe("anthropic");
  });

  it("keeps a custom Anthropic proxy on the openai-compatible transport", () => {
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "anthropic-compatible",
          model: "claude-sonnet-4-5",
          endpoint_url: "https://proxy.example.com/v1",
        }),
      ),
    ).toBe("openai-compatible");
  });

  it("selects native openai only for api.openai.com", () => {
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "openai-compatible",
          model: "gpt-5",
          endpoint_url: "https://api.openai.com/v1",
        }),
      ),
    ).toBe("openai");
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "openai-compatible",
          model: "gpt-4.1-mini",
          endpoint_url: "https://proxy.example.com/v1",
        }),
      ),
    ).toBe("openai-compatible");
  });

  it("selects native google only for generativelanguage.googleapis.com", () => {
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "gemini",
          model: "gemini-2.5-pro",
          endpoint_url: "https://generativelanguage.googleapis.com/v1beta/openai",
        }),
      ),
    ).toBe("google");
    expect(
      resolveNativeTransport(
        settingsWith({
          provider: "gemini",
          model: "gemini-2.5-pro",
          endpoint_url: "https://custom.gemini.example/v1beta/openai",
        }),
      ),
    ).toBe("openai-compatible");
  });

  it("keeps gateways, local endpoints, and custom providers openai-compatible", () => {
    const cases: Settings[] = [
      settingsWith({
        provider: "openrouter",
        model: "anthropic/claude-3.7-sonnet",
        endpoint_url: "https://openrouter.ai/api/v1",
      }),
      settingsWith({
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        endpoint_url: "https://api.commandcode.ai/provider/v1",
      }),
      settingsWith({
        provider: "deepseek",
        model: "deepseek-chat",
        endpoint_url: "https://api.deepseek.com/v1",
      }),
      settingsWith({
        provider: "custom",
        model: "qwen3-coder",
        endpoint_url: "http://localhost:11434/v1",
      }),
      settingsWith({
        provider: "custom",
        model: "claude-sonnet-4-5",
        endpoint_url: "https://api.anthropic.com/v1",
      }),
      settingsWith({
        provider: "custom",
        model: "gpt-5",
        endpoint_url: "https://api.openai.com/v1",
      }),
    ];
    for (const settings of cases) {
      expect(resolveNativeTransport(settings)).toBe("openai-compatible");
    }
  });
});

describe("base URL normalization", () => {
  it("strips /messages and /chat/completions for Anthropic", () => {
    expect(
      normalizeAnthropicBaseUrl("https://api.anthropic.com/v1/messages"),
    ).toBe("https://api.anthropic.com/v1");
    expect(
      normalizeAnthropicBaseUrl("https://api.anthropic.com/v1/chat/completions"),
    ).toBe("https://api.anthropic.com/v1");
    expect(normalizeAnthropicBaseUrl("https://api.anthropic.com/v1/")).toBe(
      "https://api.anthropic.com/v1",
    );
  });

  it("strips the /openai suffix and trailing slash for Google", () => {
    expect(
      normalizeGoogleBaseUrl(
        "https://generativelanguage.googleapis.com/v1beta/openai",
      ),
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(
      normalizeGoogleBaseUrl(
        "https://generativelanguage.googleapis.com/v1beta/openai/",
      ),
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(
      normalizeGoogleBaseUrl("https://generativelanguage.googleapis.com/v1beta"),
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
  });
});

describe("anthropicThinkingBudgetForEffort", () => {
  it("maps effort levels to Anthropic thinking budgets", () => {
    expect(anthropicThinkingBudgetForEffort("low")).toBe(4096);
    expect(anthropicThinkingBudgetForEffort("medium")).toBe(10240);
    expect(anthropicThinkingBudgetForEffort("high")).toBe(16384);
    expect(anthropicThinkingBudgetForEffort("xhigh")).toBe(32000);
    expect(anthropicThinkingBudgetForEffort("max")).toBe(32000);
    expect(anthropicThinkingBudgetForEffort("none")).toBeNull();
    expect(anthropicThinkingBudgetForEffort("minimal")).toBeNull();
  });
});

describe("applyAnthropicMessageCacheBreakpoint", () => {
  it("adds a cache breakpoint to the last user message without mutating input", () => {
    const messages: ModelMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "again" },
    ];

    const result = applyAnthropicMessageCacheBreakpoint(messages);

    expect(result).not.toBe(messages);
    expect(result[3]).not.toBe(messages[3]);
    expect(result[3]?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    expect(messages[3]?.providerOptions).toBeUndefined();
    expect(result[1]?.providerOptions).toBeUndefined();
  });

  it("targets the last tool message when it is later than the last user message", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "run tool" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "read_file",
            input: { path: "a" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "read_file",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ];

    const result = applyAnthropicMessageCacheBreakpoint(messages);

    expect(result[2]?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    expect(messages[2]?.providerOptions).toBeUndefined();
  });
});

describe("toModelMessages", () => {
  it("does not emit native tool-call parts in text protocol mode", () => {
    const messages: Msg[] = [
      { role: "user", content: "作業ファイルなにがある？" },
      {
        role: "assistant",
        content: '<tool_use>{"name":"list_dir","arguments":{"path":"."}}</tool_use>',
        calls: [{ id: "tcall_1", name: "list_dir", arguments: '{"path":"."}' }],
      },
      { role: "user", content: "TOOL RESULT (list_dir)\n(empty)" },
    ];

    const converted = toModelMessages(messages, "text");
    expect(converted[1]).toEqual({
      role: "assistant",
      content: '<tool_use>{"name":"list_dir","arguments":{"path":"."}}</tool_use>',
    });
  });

  it("emits native tool-call and tool-result parts in openai protocol mode", () => {
    const messages: Msg[] = [
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: null,
        calls: [{ id: "call_1", name: "list_dir", arguments: '{"path":"."}' }],
      },
      { role: "tool", id: "call_1", name: "list_dir", output: "(empty)" },
    ];

    const converted = toModelMessages(messages, "openai");
    expect(converted[1]?.role).toBe("assistant");
    expect(Array.isArray(converted[1]?.content)).toBe(true);
    expect(converted[2]?.role).toBe("tool");
  });

  it("drops an assistant message that has neither content nor tool calls", () => {
    const messages: Msg[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, calls: [] },
      { role: "assistant", content: "", calls: [] },
      { role: "user", content: "again" },
    ];

    const converted = toModelMessages(messages, "openai");
    // An empty assistant message is rejected by OpenAI-compatible providers, and
    // the empty-turn nudge path would otherwise persist one.
    expect(converted).toEqual([
      { role: "user", content: "hi" },
      { role: "user", content: "again" },
    ]);
  });

  it("does not emit an empty assistant message in text mode when a null-content tool call is dropped", () => {
    const messages: Msg[] = [
      {
        role: "assistant",
        content: null,
        calls: [{ id: "c1", name: "x", arguments: "{}" }],
      },
      { role: "tool", id: "c1", name: "x", output: "ok" },
    ];

    const converted = toModelMessages(messages, "text");
    expect(converted.some((m) => m.role === "assistant")).toBe(false);
    expect(converted).toEqual([{ role: "user", content: "TOOL RESULT (x)\nok" }]);
  });

  it("replays reasoning only inside the latest user turn when preserveToolReasoning is set", () => {
    const messages: Msg[] = [
      { role: "user", content: "first" },
      {
        role: "assistant",
        content: null,
        calls: [{ id: "past", name: "read_file", arguments: '{"path":"a"}' }],
        reasoning: "past reasoning",
      },
      { role: "tool", id: "past", name: "read_file", output: "a" },
      { role: "assistant", content: "done", calls: [] },
      { role: "user", content: "second" },
      {
        role: "assistant",
        content: null,
        calls: [{ id: "fresh", name: "read_file", arguments: '{"path":"b"}' }],
        reasoning: "fresh reasoning",
      },
      { role: "tool", id: "fresh", name: "read_file", output: "b" },
    ];

    const converted = toModelMessages(messages, "openai", {
      preserveToolReasoning: true,
    });
    const pastParts = converted[1]?.content as Array<{
      type: string;
      text?: string;
    }>;
    const freshParts = converted[5]?.content as Array<{
      type: string;
      text?: string;
    }>;

    expect(pastParts.some((p) => p.type === "reasoning")).toBe(false);
    expect(freshParts[0]).toEqual({ type: "reasoning", text: "fresh reasoning" });

    // Without the opt-in flag reasoning is never emitted (default behavior).
    const withoutFlag = toModelMessages(messages, "openai");
    const anyReasoning = withoutFlag.some(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((p) => (p as { type?: string }).type === "reasoning"),
    );
    expect(anyReasoning).toBe(false);
  });
});

describe("buildReasoningProviderOptions", () => {
  it("maps a supported effort to the OpenAI reasoning_effort provider option", () => {
    expect(
      buildReasoningProviderOptions({
        provider: "openai-compatible",
        model: "o3",
        reasoning_effort: "high",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    expect(
      buildReasoningProviderOptions({
        provider: "gemini",
        model: "gemini-2.5-pro",
        reasoning_effort: "xhigh",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "xhigh" } });

    expect(
      buildReasoningProviderOptions({
        provider: "anthropic-compatible",
        model: "claude-sonnet-4",
        reasoning_effort: "high",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });
  });

  it("resolves a custom model through compat_provider", () => {
    expect(
      buildReasoningProviderOptions({
        provider: "custom",
        model: "deepseek/deepseek-v4.1-flash",
        reasoning_effort: "low",
        compat_provider: "commandcode",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "low" } });

    // Command Code does not support medium, so nothing is sent.
    expect(
      buildReasoningProviderOptions({
        provider: "custom",
        model: "deepseek/deepseek-v4.1-flash",
        reasoning_effort: "medium",
        compat_provider: "commandcode",
      }),
    ).toBeUndefined();
  });

  it("sends no parameter for none, unsupported models, or opted-out providers", () => {
    expect(
      buildReasoningProviderOptions({
        provider: "openai-compatible",
        model: "o3",
        reasoning_effort: "none",
      }),
    ).toBeUndefined();
    expect(
      buildReasoningProviderOptions({
        provider: "openai-compatible",
        model: "gpt-4.1-mini",
        reasoning_effort: "high",
      }),
    ).toBeUndefined();
    expect(
      buildReasoningProviderOptions({
        provider: "deepseek",
        model: "deepseek-reasoner",
        reasoning_effort: "high",
      }),
    ).toBeUndefined();
    expect(
      buildReasoningProviderOptions({
        provider: "openai-compatible",
        model: "o3",
        reasoning_effort: "xhigh",
      }),
    ).toBeUndefined();
  });
});

describe("buildPromptCacheProviderOptions", () => {
  it("enables OpenRouter automatic prompt caching for a Claude model", () => {
    const settings = settingsWith({
      provider: "openrouter",
      model: "anthropic/claude-3.7-sonnet",
      endpoint_url: "https://openrouter.ai/api/v1",
    });

    expect(supportsAnthropicPromptCaching(settings)).toBe(true);
    expect(buildPromptCacheProviderOptions(settings)).toEqual({
      harnessOpenaiCompatible: { cache_control: { type: "ephemeral" } },
    });
  });

  it("recognizes OpenRouter by endpoint even when the provider id differs", () => {
    const settings = settingsWith({
      provider: "custom",
      model: "anthropic/claude-3.7-sonnet",
      endpoint_url: "https://openrouter.ai/api/v1",
    });

    expect(supportsAnthropicPromptCaching(settings)).toBe(true);
    expect(buildPromptCacheProviderOptions(settings)).toEqual({
      harnessOpenaiCompatible: { cache_control: { type: "ephemeral" } },
    });
  });

  it("never sends the cache field to Anthropic, OpenAI, Gemini, or DeepSeek", () => {
    const cases: Settings[] = [
      settingsWith({
        provider: "anthropic-compatible",
        model: "claude-sonnet-4-5",
        endpoint_url: "https://api.anthropic.com/v1",
      }),
      settingsWith({
        provider: "openai-compatible",
        model: "gpt-4.1-mini",
        endpoint_url: "https://api.openai.com/v1",
      }),
      settingsWith({
        provider: "gemini",
        model: "gemini-2.5-pro",
        endpoint_url: "https://generativelanguage.googleapis.com/v1beta/openai",
      }),
      settingsWith({
        provider: "deepseek",
        model: "deepseek-chat",
        endpoint_url: "https://api.deepseek.com/v1",
      }),
    ];

    for (const settings of cases) {
      expect(supportsAnthropicPromptCaching(settings)).toBe(false);
      expect(buildPromptCacheProviderOptions(settings)).toBeUndefined();
    }
  });
});

describe("createAiSdkLlmClient.streamTurn", () => {
  it("returns immediately with an empty result when the request is aborted", async () => {
    const controller = new AbortController();

    const awaited: string[] = [];
    const notAwaitable = (label: string) => ({
      then(_resolve: unknown, reject?: (err: unknown) => void) {
        awaited.push(label);
        reject?.(new Error(`${label} must not be awaited after abort`));
      },
    });

    streamTextMock.mockReturnValueOnce({
      fullStream: (async function* () {
        yield { type: "text-delta", text: "a" };
        yield { type: "text-delta", text: "b" };
      })(),
      toolCalls: notAwaitable("toolCalls"),
      totalUsage: notAwaitable("totalUsage"),
    });

    const client = createAiSdkLlmClient(DEFAULT_SETTINGS);
    const result = await client.streamTurn(
      {
        system: "",
        messages: [{ role: "user", content: "hi" }],
        tools: {},
        maxTokens: 16,
        abortSignal: controller.signal,
      },
      (delta) => {
        if (delta === "a") controller.abort();
      },
    );

    expect(awaited).toEqual([]);
    expect(result).toEqual({
      text: "a",
      toolCalls: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
  });
});
