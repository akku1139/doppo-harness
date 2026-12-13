import { describe, it, expect } from "vitest";
import type { ModelPreset } from "../../src/config/model-catalog.js";
import {
  fetchProviderModels,
  type FetchProviderModelsParams,
} from "../../src/server/provider-models.js";

const CATALOG: ModelPreset[] = [
  {
    id: "gpt-4.1",
    label: "GPT-4.1",
    contextWindow: 1_000_000,
    supportsReasoning: false,
    supportedEfforts: [],
    capabilities: ["chat", "tools", "vision"],
  },
  {
    id: "o3",
    label: "o3",
    contextWindow: 200_000,
    supportsReasoning: true,
    supportedEfforts: ["none", "low", "medium", "high"],
    capabilities: ["chat", "tools", "reasoning"],
  },
];

const FALLBACK: ModelPreset = {
  id: "custom",
  label: "Custom model id",
  supportsReasoning: false,
  supportedEfforts: [],
  capabilities: ["chat", "tools"],
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function makeFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(payload: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(payload), {
    status: init?.status ?? 200,
    statusText: init?.statusText,
    headers: { "content-type": "application/json" },
  });
}

function baseParams(
  overrides: Partial<FetchProviderModelsParams> = {},
): FetchProviderModelsParams {
  return {
    providerId: "openai-compatible",
    endpointUrl: "https://api.example.com/v1/",
    apiKey: "secret-key",
    catalogModels: CATALOG,
    fallbackModel: FALLBACK,
    allowPrivateNetwork: false,
    ...overrides,
  };
}

describe("fetchProviderModels", () => {
  it("fetches OpenAI-compatible models, merges catalog metadata, and dedupes", async () => {
    const { fetchImpl, calls } = makeFetch(async () =>
      jsonResponse({
        object: "list",
        data: [
          { id: "new-b" },
          { id: "gpt-4.1" },
          { id: "o3" },
          { id: "new-a" },
          { id: "gpt-4.1" },
        ],
      }),
    );

    const result = await fetchProviderModels(baseParams({ fetchImpl }));

    expect(result.fetched).toBe(true);
    expect(result.fetchError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.example.com/v1/models");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Accept).toBe("application/json");
    expect(headers.Authorization).toBe("Bearer secret-key");

    expect(result.models.map((m) => m.id)).toEqual([
      "gpt-4.1",
      "o3",
      "new-a",
      "new-b",
    ]);
    expect(result.models.every((m) => m.source === "live")).toBe(true);

    const gpt = result.models.find((m) => m.id === "gpt-4.1")!;
    expect(gpt.label).toBe("GPT-4.1");
    expect(gpt.contextWindow).toBe(1_000_000);
    expect(gpt.capabilities).toEqual(["chat", "tools", "vision"]);

    const o3 = result.models.find((m) => m.id === "o3")!;
    expect(o3.supportsReasoning).toBe(true);
    expect(o3.supportedEfforts).toEqual(["none", "low", "medium", "high"]);

    const unknown = result.models.find((m) => m.id === "new-a")!;
    expect(unknown.label).toBe("new-a");
    expect(unknown.supportsReasoning).toBe(false);
    expect(unknown.supportedEfforts).toEqual([]);
    expect(unknown.capabilities).toEqual(["chat", "tools"]);
  });

  it("accepts Ollama/LM Studio style { models: [{ name }] } and array payloads", async () => {
    const ollama = makeFetch(async () =>
      jsonResponse({
        models: [{ name: "llama3.2" }, { id: "qwen2.5:7b" }],
      }),
    );
    const result = await fetchProviderModels(
      baseParams({ fetchImpl: ollama.fetchImpl, endpointUrl: "http://127.0.0.1:11434/v1", allowPrivateNetwork: true }),
    );

    expect(result.fetched).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(["llama3.2", "qwen2.5:7b"]);
    expect(result.models.every((m) => m.source === "live")).toBe(true);

    const bare = makeFetch(async () => jsonResponse([{ id: "alpha" }]));
    const bareResult = await fetchProviderModels(
      baseParams({ fetchImpl: bare.fetchImpl }),
    );
    expect(bareResult.fetched).toBe(true);
    expect(bareResult.models.map((m) => m.id)).toEqual(["alpha"]);
  });

  it("falls back to the catalog without throwing on 401, network errors, and empty lists", async () => {
    const unauthorized = makeFetch(async () =>
      jsonResponse({ error: "bad key" }, { status: 401, statusText: "Unauthorized" }),
    );
    const denied = await fetchProviderModels(
      baseParams({ fetchImpl: unauthorized.fetchImpl }),
    );
    expect(denied.fetched).toBe(false);
    expect(denied.fetchError).toContain("401");
    expect(denied.models).toHaveLength(CATALOG.length);
    expect(denied.models.every((m) => m.source === "catalog")).toBe(true);
    expect(denied.models.map((m) => m.id)).toEqual(CATALOG.map((m) => m.id));

    const failing = makeFetch(async () => {
      throw new TypeError("network down");
    });
    const offline = await fetchProviderModels(
      baseParams({ fetchImpl: failing.fetchImpl }),
    );
    expect(offline.fetched).toBe(false);
    expect(offline.fetchError).toContain("network down");
    expect(offline.models.every((m) => m.source === "catalog")).toBe(true);

    const empty = makeFetch(async () => jsonResponse({ data: [] }));
    const noModels = await fetchProviderModels(
      baseParams({ fetchImpl: empty.fetchImpl }),
    );
    expect(noModels.fetched).toBe(false);
    expect(noModels.fetchError).toBeTruthy();
    expect(noModels.models).toHaveLength(CATALOG.length);

    const emptyOffline = await fetchProviderModels(
      baseParams({ fetchImpl: failing.fetchImpl, catalogModels: [] }),
    );
    expect(emptyOffline.fetched).toBe(false);
    expect(emptyOffline.models).toEqual([]);
  });

  it("blocks private endpoints unless allowPrivateNetwork is true", async () => {
    const { fetchImpl, calls } = makeFetch(async () =>
      jsonResponse({ data: [{ id: "llama3.2" }] }),
    );

    const blocked = await fetchProviderModels(
      baseParams({
        fetchImpl,
        endpointUrl: "http://127.0.0.1:11434/v1",
        allowPrivateNetwork: false,
      }),
    );
    expect(blocked.fetched).toBe(false);
    expect(blocked.fetchError).toMatch(/private|local|SSRF/i);
    expect(blocked.models.every((m) => m.source === "catalog")).toBe(true);
    expect(calls).toHaveLength(0);

    const allowed = await fetchProviderModels(
      baseParams({
        fetchImpl,
        endpointUrl: "http://127.0.0.1:11434/v1",
        allowPrivateNetwork: true,
      }),
    );
    expect(allowed.fetched).toBe(true);
    expect(allowed.models.map((m) => m.id)).toEqual(["llama3.2"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:11434/v1/models");
  });

  it("rejects non-http endpoints and falls back to the catalog", async () => {
    const { fetchImpl, calls } = makeFetch(async () =>
      jsonResponse({ data: [{ id: "x" }] }),
    );
    const result = await fetchProviderModels(
      baseParams({ fetchImpl, endpointUrl: "ftp://example.com/v1" }),
    );
    expect(result.fetched).toBe(false);
    expect(result.fetchError).toMatch(/protocol/i);
    expect(result.models.every((m) => m.source === "catalog")).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
