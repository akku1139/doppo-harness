import { describe, expect, it, vi } from "vitest";
import { fetchProviderModels } from "../src/server/provider-models.js";

describe("fetchProviderModels models.dev fallback", () => {
  it("fills reasoning and context metadata from models.dev for live unknown models", async () => {
    const providerFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [{ id: "m1", name: "M1 from provider" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const modelsDevFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          example: {
            id: "example",
            api: "https://models.example.com/v1",
            models: {
              m1: {
                id: "m1",
                name: "M1 Dev",
                reasoning: true,
                reasoning_options: [{ type: "effort", values: ["low", "high"] }],
                limit: { context: 12345 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const result = await fetchProviderModels({
      providerId: "custom",
      endpointUrl: "https://models.example.com/v1",
      apiKey: "k",
      catalogModels: [],
      fallbackModel: {
        id: "custom",
        label: "Custom",
        supportsReasoning: false,
        supportedEfforts: [],
        capabilities: ["chat", "tools"],
      },
      allowPrivateNetwork: true,
      fetchImpl: providerFetch,
      modelsDevFetchImpl: modelsDevFetch,
    });

    expect(result.fetched).toBe(true);
    expect(result.models).toHaveLength(1);
    expect(result.models[0]).toMatchObject({
      id: "m1",
      label: "M1 from provider",
      contextWindow: 12345,
      supportsReasoning: true,
      supportedEfforts: ["low", "high"],
      source: "live",
    });
    expect(result.models[0]?.capabilities).toContain("reasoning");
    expect(modelsDevFetch).toHaveBeenCalledOnce();
  });
});
