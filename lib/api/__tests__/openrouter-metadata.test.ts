import {
  extractOpenRouterMetadata,
  extractOpenRouterMetadataFromError,
  fetchOpenRouterGenerationMetadata,
  isCompleteOpenRouterGenerationReceipt,
  mergeOpenRouterMetadata,
} from "../openrouter-metadata";

const generationRecord = (data: Record<string, unknown>) =>
  jest.fn(async () => ({ ok: true, json: async () => ({ data }) }));
const lookup = (
  fetchMock: jest.Mock,
  options: { includeAttempts?: boolean } = {},
  generationId = "gen-receipt",
) =>
  fetchOpenRouterGenerationMetadata(generationId, {
    apiKey: "test-secret",
    fetch: fetchMock as unknown as typeof globalThis.fetch,
    ...options,
  });
const hop = (provider: string, status: number, latency = 100) => ({
  provider_name: provider,
  status,
  latency,
  model_permaslug: "deepseek/deepseek-v4-flash-0731",
});

describe("OpenRouter metadata extraction", () => {
  it("extracts generation and selected provider metadata from the finish result", () => {
    const metadata = extractOpenRouterMetadata({
      response: {
        id: "gen-from-body",
        headers: {
          "x-generation-id": "gen-from-header",
          "request-id": "req-from-header",
        },
      },
      providerMetadata: {
        openrouter: {
          openrouter_metadata: {
            strategy: "direct",
            region: "iad",
            attempt: 1,
            is_byok: false,
            endpoints: {
              available: [
                {
                  provider: "Anthropic Vertex",
                  model: "anthropic/claude-opus-4.6",
                  selected: true,
                },
              ],
            },
            attempts: [
              {
                provider: "Anthropic Vertex",
                model: "anthropic/claude-opus-4.6",
                status: 200,
              },
            ],
          },
        },
      },
    });

    expect(metadata).toEqual({
      provider_name: "Anthropic Vertex",
      openrouter_generation_id: "gen-from-header",
      openrouter_request_id: "req-from-header",
      openrouter_is_byok: false,
      openrouter_strategy: "direct",
      openrouter_region: "iad",
      openrouter_attempt: 1,
      openrouter_selected_model: "anthropic/claude-opus-4.6",
      openrouter_attempts: [
        {
          provider: "Anthropic Vertex",
          model: "anthropic/claude-opus-4.6",
          status: 200,
        },
      ],
    });
  });

  it("extracts the direct provider field exposed by the OpenRouter SDK", () => {
    const metadata = extractOpenRouterMetadata({
      response: {
        id: "gen-sdk-provider",
      },
      providerMetadata: {
        openrouter: {
          provider: "Google Vertex",
          upstreamInferenceCost: 0.00016,
          usage: {
            promptTokens: 10,
            completionTokens: 1,
            totalTokens: 11,
          },
        },
      },
    });

    expect(metadata).toEqual({
      provider_name: "Google Vertex",
      openrouter_generation_id: "gen-sdk-provider",
      openrouter_upstream_inference_cost: 0.00016,
    });
  });

  it("extracts camelCase upstream cost from direct OpenRouter SDK metadata", () => {
    const metadata = extractOpenRouterMetadata({
      response: {
        id: "gen-sdk-cost-only",
      },
      providerMetadata: {
        openrouter: {
          upstreamInferenceCost: 0.00016,
        },
      },
    });

    expect(metadata).toEqual({
      openrouter_generation_id: "gen-sdk-cost-only",
      openrouter_upstream_inference_cost: 0.00016,
    });
  });

  it("ignores non-positive upstream inference costs from provider metadata", () => {
    const metadata = extractOpenRouterMetadata({
      response: {
        id: "gen-zero-cost",
      },
      providerMetadata: {
        openrouter: {
          provider: "Anthropic",
          upstream_inference_cost: 0,
          upstreamInferenceCost: Number.NaN,
        },
      },
    });

    expect(metadata).toEqual({
      provider_name: "Anthropic",
      openrouter_generation_id: "gen-zero-cost",
    });
  });

  it("merges generation metadata without overwriting response metadata", () => {
    const merged = mergeOpenRouterMetadata(
      {
        openrouter_generation_id: "gen-123",
        provider_name: "Google Vertex",
        openrouter_strategy: "direct",
      },
      {
        openrouter_generation_id: "gen-123",
        provider_name: "Google",
        openrouter_request_id: "req-123",
        openrouter_router: "openrouter/auto",
        openrouter_upstream_inference_cost: 0.00016,
      },
    );

    expect(merged).toEqual({
      openrouter_generation_id: "gen-123",
      provider_name: "Google Vertex",
      openrouter_strategy: "direct",
      openrouter_request_id: "req-123",
      openrouter_router: "openrouter/auto",
      openrouter_upstream_inference_cost: 0.00016,
    });
  });

  it("fills provider attribution from step metadata when finish metadata only has IDs", () => {
    const finishMetadata = extractOpenRouterMetadata({
      response: {
        id: "gen-finish-only",
      },
      providerMetadata: {
        openrouter: {
          usage: {
            promptTokens: 10,
            completionTokens: 1,
            totalTokens: 11,
          },
        },
      },
    });
    const stepMetadata = extractOpenRouterMetadata({
      providerMetadata: {
        openrouter: {
          provider: "Novita",
        },
      },
    });

    expect(mergeOpenRouterMetadata(finishMetadata, stepMetadata)).toEqual({
      openrouter_generation_id: "gen-finish-only",
      provider_name: "Novita",
    });
  });

  it("extracts response IDs and upstream attribution from wrapped stream errors", () => {
    const error = Object.assign(new Error("Network connection lost."), {
      responseHeaders: {
        "x-generation-id": "gen-stream-failure",
        "x-request-id": "req-stream-failure",
      },
      data: {
        error: {
          code: 502,
          message: "Network connection lost.",
          metadata: { provider_name: "DeepInfra" },
        },
        openrouter_metadata: {
          request_id: "req-router-metadata",
          upstream_id: "upstream-deepseek-1",
          router: "openrouter/auto",
        },
      },
    });

    expect(extractOpenRouterMetadataFromError(error)).toEqual({
      provider_name: "DeepInfra",
      openrouter_generation_id: "gen-stream-failure",
      openrouter_request_id: "req-router-metadata",
      openrouter_router: "openrouter/auto",
      openrouter_upstream_id: "upstream-deepseek-1",
    });
  });

  it("does not treat generic error payload IDs or requested models as generation attribution", () => {
    const error = {
      data: {
        id: "chatcmpl-request-id",
        model: "deepseek/deepseek-v4-flash-0731",
        error: {
          message: "Network connection lost.",
          metadata: { provider_name: "DeepInfra" },
        },
      },
    };

    expect(extractOpenRouterMetadataFromError(error)).toEqual({
      provider_name: "DeepInfra",
    });
  });

  it("looks up generation request and upstream IDs without exposing credentials", async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        data: {
          id: "gen-stream-failure",
          provider_name: "DeepInfra",
          request_id: "req-generation-record",
          upstream_id: "upstream-generation-record",
          router: "openrouter/auto",
          is_byok: true,
          total_cost: 0.00015,
          model: "deepseek/deepseek-v4-flash-0731",
        },
      }),
    }));

    const metadata = await fetchOpenRouterGenerationMetadata(
      "gen-stream-failure",
      {
        apiKey: "test-secret",
        fetch: fetchMock as unknown as typeof globalThis.fetch,
      },
    );

    expect(metadata).toEqual({
      provider_name: "DeepInfra",
      openrouter_generation_id: "gen-stream-failure",
      openrouter_request_id: "req-generation-record",
      openrouter_router: "openrouter/auto",
      openrouter_is_byok: true,
      openrouter_charged_cost: 0.00015,
      openrouter_upstream_id: "upstream-generation-record",
      openrouter_selected_model: "deepseek/deepseek-v4-flash-0731",
    });
    expect(JSON.stringify(metadata)).not.toContain("test-secret");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/generation?id=gen-stream-failure",
      expect.objectContaining({
        headers: { Authorization: "Bearer test-secret" },
      }),
    );
  });

  it("returns ordered provider hops with latency only when attempts are requested", async () => {
    const fetchMock = generationRecord({
      id: "gen-receipt",
      provider_name: "DeepInfra",
      provider_responses: [
        { ...hop("Novita", 503, 4_200), private_payload: "do not log this" },
        hop("DeepInfra", 200, 850),
      ],
    });

    const metadata = await lookup(fetchMock, { includeAttempts: true });

    expect(metadata.openrouter_attempts).toEqual([
      {
        provider: "Novita",
        status: 503,
        latency_ms: 4_200,
        model: "deepseek/deepseek-v4-flash-0731",
      },
      {
        provider: "DeepInfra",
        status: 200,
        latency_ms: 850,
        model: "deepseek/deepseek-v4-flash-0731",
        selected: true,
      },
    ]);
    expect(JSON.stringify(metadata)).not.toContain("do not log this");
    expect(isCompleteOpenRouterGenerationReceipt(metadata, "gen-receipt")).toBe(
      true,
    );
    expect(isCompleteOpenRouterGenerationReceipt(metadata, "gen-other")).toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: "error" }),
    );

    // Existing callers keep their analytics shape without the opt-in.
    expect(await lookup(fetchMock)).not.toHaveProperty("openrouter_attempts");
  });

  it("does not treat stream attempts without latency as a complete receipt", () => {
    const streamMetadata = extractOpenRouterMetadata({
      response: { id: "gen-receipt" },
      providerMetadata: {
        openrouter: {
          attempts: [{ provider: "DeepInfra", status: 200, selected: true }],
        },
      },
    });

    expect(
      isCompleteOpenRouterGenerationReceipt(streamMetadata, "gen-receipt"),
    ).toBe(false);
  });

  it.each([
    ["a malformed hop", [hop("Novita", 503), "bad", hop("DeepInfra", 200)]],
    [
      "a hop without a provider",
      [{ status: 503, latency: 10 }, hop("DeepInfra", 200)],
    ],
    [
      "more hops than are retained",
      [...Array.from({ length: 8 }, () => hop("Novita", 503)), hop("A", 200)],
    ],
  ])(
    "drops the hop list for %s rather than shifting the first provider",
    async (_case, providerResponses) => {
      const metadata = await lookup(
        generationRecord({
          id: "gen-receipt",
          provider_name: "DeepInfra",
          provider_responses: providerResponses,
        }),
        { includeAttempts: true },
      );

      expect(metadata).toEqual({
        provider_name: "DeepInfra",
        openrouter_generation_id: "gen-receipt",
      });
    },
  );

  it("marks only the last successful hop as serving", async () => {
    const metadata = await lookup(
      generationRecord({
        id: "gen-receipt",
        provider_name: "DeepInfra",
        provider_responses: [hop("Novita", 200), hop("DeepInfra", 200)],
      }),
      { includeAttempts: true },
    );

    expect(
      metadata.openrouter_attempts?.map(({ selected }) => selected),
    ).toEqual([undefined, true]);
  });

  it.each([
    ["no hop succeeded", "DeepInfra", [hop("Novita", 503), hop("A", 429)]],
    [
      "the record names a different serving provider",
      "Other",
      [hop("Novita", 503), hop("DeepInfra", 200)],
    ],
  ])(
    "does not mark a serving hop when %s",
    async (_case, servingProvider, providerResponses) => {
      const metadata = await lookup(
        generationRecord({
          id: "gen-receipt",
          provider_name: servingProvider,
          provider_responses: providerResponses,
        }),
        { includeAttempts: true },
      );

      expect(metadata.openrouter_attempts).toHaveLength(2);
      expect(
        metadata.openrouter_attempts?.some((attempt) => attempt.selected),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    "rejects a generation record for another generation (attempts: %s)",
    async (includeAttempts) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          lookup(
            generationRecord({
              id: "gen-someone-else",
              provider_name: "DeepInfra",
              upstream_id: "upstream-other",
              provider_responses: [hop("DeepInfra", 200)],
            }),
            { includeAttempts },
          ),
        ).resolves.toEqual({});
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("retries once when a generation record is not immediately available", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: {
            id: "gen-delayed",
            provider_name: "Novita",
            upstream_id: "upstream-delayed",
          },
        }),
      });

    await expect(
      fetchOpenRouterGenerationMetadata("gen-delayed", {
        apiKey: "test-secret",
        fetch: fetchMock as unknown as typeof globalThis.fetch,
      }),
    ).resolves.toEqual({
      provider_name: "Novita",
      openrouter_generation_id: "gen-delayed",
      openrouter_upstream_id: "upstream-delayed",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("logs lookup failures without logging credentials", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = jest.fn().mockResolvedValue({ ok: false, status: 503 });

    try {
      await expect(
        fetchOpenRouterGenerationMetadata("gen-unavailable", {
          apiKey: "test-secret",
          fetch: fetchMock as unknown as typeof globalThis.fetch,
        }),
      ).resolves.toEqual({});
      expect(warn).toHaveBeenCalledWith(
        "[openrouter-metadata] generation lookup failed",
        expect.objectContaining({
          event: "openrouter_generation_lookup_failed",
          generationId: "gen-unavailable",
          statusCode: 503,
          attempt: 1,
        }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("test-secret");
    } finally {
      warn.mockRestore();
    }
  });
});
