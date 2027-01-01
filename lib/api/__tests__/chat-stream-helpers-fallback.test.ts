/**
 * Tests for buildProviderOptions fallback-chain resolution.
 *
 * Verifies that MODEL_FALLBACK_CHAIN entries (declared as registry keys) are
 * resolved to OpenRouter slugs via myProvider.languageModel(...).modelId, and
 * that the function fails closed (no fallback, no throw) for unknown keys.
 */

import {
  buildProviderOptions,
  getFallbackSlugs,
  getContentFilterRetryModel,
  getRetryFallbackModel,
  isAutoModelSelectionForRetry,
  isExplicitDeepSeekProSelectionForRetry,
  isProviderApiError,
  resolveServedModelForCostAccounting,
  shouldRetryAbliterationError,
} from "@/lib/api/chat-stream-helpers";
import {
  DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
  ERGO_1_PROVIDER_ROUTING,
  getOpenRouterProviderRoutingForModel,
} from "@/lib/ai/providers";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";

import { getAgentContextBudget } from "@/lib/ai/agent-context-budget";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { getSummarizationThresholdTokens } from "@/lib/chat/summarization/constants";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_1214_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import { inference, INFERENCE_CYBER_MODEL_ID } from "@/lib/ai/inference";

const DEEPSEEK_1017_SLUG = DEEPSEEK_1214_SLUG;

it("bounds expanded Pro input for its real transparent fallback chain", () => {
  const fallbackModelIds = getFallbackSlugs(
    DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    "agent",
    {
      selectedModelOverride: "hackerai-pro",
    },
  );
  const budget = getAgentContextBudget({
    enabled: true,
    mode: "agent",
    subscription: "pro",
    modelId: DEEPSEEK_1017_SLUG,
    fallbackModelIds,
  });
  expect(budget).toBe(496_000);
  expect(getSummarizationThresholdTokens(budget)).toBe(476_000);
  expect(
    getRetryFallbackModel(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      "agent",
      "hackerai-pro",
    ),
  ).toBe("model-ergo-1.0-bedrock");
});

jest.mock("@/lib/db/actions", () => ({
  getNotes: jest.fn(),
}));

jest.mock("@/lib/logger", () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

describe("transport recovery provider exclusions", () => {
  it("merges the recovery exclusion with privacy and latency routing", () => {
    const result = buildProviderOptions(
      true,
      "user",
      "model-glm-5.3-flash",
      "agent",
      {
        requestedModelSlug: "z-ai/glm-5.3-flash",
        ignoredProviderSlugs: ["together"],
      },
    );
    expect(result.openrouter.provider).toEqual({
      sort: "latency",
      data_collection: "deny",
      ignore: ["together"],
    });
    expect(result.openrouter.models?.length).toBeGreaterThan(0);
  });

  it("deduplicates ignored upstreams and removes matching entries from provider order", () => {
    const result = buildProviderOptions(
      true,
      "user",
      "model-deepseek-v4-flash-vision",
      "agent",
      { ignoredProviderSlugs: ["together", "novita", "together"] },
    );
    expect(result.openrouter.provider).toEqual({
      order: DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING.order.filter(
        (slug) => slug !== "together" && !slug.startsWith("together/"),
      ),
      allow_fallbacks: true,
      ignore: ["together", "novita"],
    });
  });

  it("removes tagged order entries when their base provider slug is ignored on Ergo", () => {
    const result = buildProviderOptions(
      true,
      "user",
      "model-ergo-1.0-bedrock",
      "agent",
      { ignoredProviderSlugs: ["inference-net", "amazon-bedrock"] },
    );
    expect(result.openrouter.provider).toEqual({
      order: ["morph/fp4", "reka"],
      allow_fallbacks: true,
      ignore: ["inference-net", "amazon-bedrock"],
    });
  });

  it("applies default provider ordering to DeepSeek V4.1 Flash and Ergo 1.0 slugs", () => {
    expect(
      getOpenRouterProviderRoutingForModel("deepseek/deepseek-v4.1-flash-1017"),
    ).toEqual(DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING);
    expect(
      getOpenRouterProviderRoutingForModel(
        "deepseek/deepseek-v4.1-flash-20261017",
      ),
    ).toEqual(DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING);
    expect(getOpenRouterProviderRoutingForModel("amazon/ergo-1.0")).toEqual(
      ERGO_1_PROVIDER_ROUTING,
    );
    expect(
      getOpenRouterProviderRoutingForModel("amazon/ergo-1.0-20261201"),
    ).toEqual(ERGO_1_PROVIDER_ROUTING);
  });

  it("does not change normal routing", () => {
    expect(
      buildProviderOptions(true, "user", "model-glm-5.3-flash", "agent")
        .openrouter.provider,
    ).toEqual({ sort: "latency", data_collection: "deny" });
  });
});

// Slugs the test asserts against. These match the registry in lib/ai/providers.ts.
// If the registry slug for a model changes, update both places intentionally.
const GROK_4_5_SLUG = "x-ai/grok-4.5";
const GROK_SLUG = "x-ai/grok-4.6";
const GLM_SLUG = "z-ai/glm-5.3";
const GLM_FLASH_SLUG = "z-ai/glm-5.3-flash";
const DEEPSEEK_VISION_SLUG = "deepseek/deepseek-v4.1-flash-1214";
const DEEPSEEK_FLASH_SLUG = "deepseek/deepseek-v4-flash-0731";
const DEEPSEEK_FLASH_CANONICAL_SLUG = "deepseek/deepseek-v4-flash-20260731";
const DEEPSEEK_FLASH_PREVIOUS_SLUG = "deepseek/deepseek-v4-flash";
const DEEPSEEK_FLASH_PREVIOUS_CANONICAL_SLUG =
  "deepseek/deepseek-v4-flash-20260423";
const DEEPSEEK_V4_PRO_0813_SLUG = "deepseek/deepseek-v4-pro-0813";
const HIGH_REASONING_ROUTES = [
  "model-grok-4.5-pro",
  "model-grok-4.6",
  "model-deepseek-v4-pro-0813",
  "model-glm-5.3",
  "fallback-agent-model",
  "fallback-ask-model",
] as const;

describe("Inference reasoning by selected tier", () => {
  it.each([
    ["hackerai-max", "max"],
    ["hackerai-pro", "max"],
    ["hackerai-fast", "low"],
    [undefined, "high"],
  ] as const)(
    "serializes %s selection as reasoning_effort=%s through the installed SDK",
    async (selection, effort) => {
      const {
        Response,
      } = require("next/dist/compiled/@edge-runtime/primitives/fetch");
      const fetchMock = jest.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "synthetic-response",
            model: INFERENCE_CYBER_MODEL_ID,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "5" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 1,
              total_tokens: 11,
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      );
      const originalFetch = globalThis.fetch;
      globalThis.fetch = fetchMock;
      try {
        await inference(INFERENCE_CYBER_MODEL_ID).doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "2+3" }] }],
          providerOptions: buildProviderOptions(
            true,
            "private-user",
            "model-inference-cyber",
            "agent",
            {
              requestedModelSlug: INFERENCE_CYBER_MODEL_ID,
              selectedModelOverride: selection,
            },
          ),
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
        expect(body).toEqual({
          model: INFERENCE_CYBER_MODEL_ID,
          messages: [{ role: "user", content: "2+3" }],
          reasoning_effort: effort,
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
});

describe("buildProviderOptions fallback chain", () => {
  it("serializes max reasoning through the installed OpenRouter streaming adapter", async () => {
    const {
      Response,
    } = require("next/dist/compiled/@edge-runtime/primitives/fetch");
    const fetchMock = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const provider = createOpenRouter({
      apiKey: "test-only",
      fetch: fetchMock,
    });
    const options = buildProviderOptions(
      true,
      "user-1",
      "model-deepseek-v4-flash-vision-pro",
      "agent",
      { isPaidAutoAgentRequest: true },
    );
    const originalTextDecoderStream = globalThis.TextDecoderStream;
    globalThis.TextDecoderStream = require("node:stream/web").TextDecoderStream;
    try {
      await provider.chat(DEEPSEEK_VISION_SLUG).doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Say hello" }] },
        ],
        providerOptions: options,
      });
    } finally {
      globalThis.TextDecoderStream = originalTextDecoderStream;
    }
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.reasoning).toEqual({ enabled: true, effort: "max" });
    expect(body.provider).toEqual({
      ...DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
      require_parameters: true,
    });
  });

  it.each([
    DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    "model-deepseek-v4-flash-vision-pro",
    "model-deepseek-v4-flash-vision",
    "model-deepseek-v4-pro-0813",
  ])("uses max reasoning for paid Auto Agent on %s", (modelName) => {
    const opts = buildProviderOptions(false, "user-1", modelName, "agent", {
      isPaidAutoAgentRequest: true,
      reasoningOverride: { enabled: true, effort: "high" },
      ignoredProviderSlugs: ["together"],
    });
    expect(opts.openrouter.reasoning).toEqual({ enabled: true, effort: "max" });
    const expectedBase =
      modelName === "model-deepseek-v4-pro-0813"
        ? {}
        : {
            order: DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING.order.filter(
              (slug) => slug !== "together" && !slug.startsWith("together/"),
            ),
            allow_fallbacks: true,
          };
    expect(opts.openrouter.provider).toEqual({
      ...expectedBase,
      require_parameters: true,
      ignore: ["together"],
    });
    expect(opts.openrouter.models).toEqual(
      buildProviderOptions(false, "user-1", modelName, "agent").openrouter
        .models,
    );
  });

  it.each([
    ["ask", "model-deepseek-v4-flash-vision-pro", "high"],
    ["ask", "ask-model-free-deepseek-v41", "low"],
    ["agent", "model-grok-4.6", "high"],
    ["agent", "model-glm-5.3", "high"],
  ] as const)("keeps %s/%s reasoning at %s", (mode, modelName, effort) => {
    const opts = buildProviderOptions(true, "user-1", modelName, mode, {
      isPaidAutoAgentRequest: true,
    });
    expect(opts.openrouter.reasoning).toEqual({ enabled: true, effort });
    expect(opts.openrouter.provider ?? {}).not.toHaveProperty(
      "require_parameters",
    );
  });

  it.each([
    "ask-model-free",
    "ask-model-free-glm",
    "ask-model-free-deepseek-v41",
  ] as const)(
    "preserves free Ask low reasoning on retries from %s",
    (primaryModel) => {
      for (const retryModel of [
        getRetryFallbackModel(primaryModel, "ask"),
        getContentFilterRetryModel(primaryModel, "ask", GLM_FLASH_SLUG),
      ]) {
        const opts = buildProviderOptions(true, "user-1", retryModel, "ask", {
          isFreeAskRequest: true,
          reasoningOverride: { enabled: true, effort: "high" },
        });
        expect(opts.openrouter.reasoning).toEqual({
          enabled: true,
          effort: "low",
        });
      }
    },
  );
  it("preserves free Ask reasoning and cost accounting for the V4.1 treatment", () => {
    const selectedModel = "ask-model-free-deepseek-v41";
    const options = buildProviderOptions(true, "user-1", selectedModel, "ask", {
      reasoningOverride: { enabled: true, effort: "high" },
    });
    expect(options.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "low",
    });
    expect(options.openrouter.models).toContain(GLM_FLASH_SLUG);
    expect(getRetryFallbackModel(selectedModel, "ask")).toBe(
      "model-glm-5.3-flash",
    );
    expect(
      isAutoModelSelectionForRetry({
        selectedModel,
        selectedModelOverride: "hackerai-fast",
      }),
    ).toBe(true);
    expect(
      resolveServedModelForCostAccounting({
        modelName: selectedModel,
        responseModel: GLM_FLASH_SLUG,
      }),
    ).toBe("model-glm-5.3-flash");
  });
  it("keeps the free Ask default at low reasoning with billed, retryable fallbacks", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "ask-model-free-glm",
      "ask",
      {
        reasoningOverride: { enabled: true, effort: "high" },
      },
    );
    expect(opts.openrouter.reasoning).toEqual({ enabled: true, effort: "low" });
    expect(opts.openrouter.models).toEqual([
      DEEPSEEK_VISION_SLUG,
      DEEPSEEK_V4_PRO_0813_SLUG,
      GLM_SLUG,
    ]);
    expect(opts.openrouter.provider).toEqual({
      sort: "latency",
      data_collection: "deny",
    });
    expect(getRetryFallbackModel("ask-model-free-glm", "ask")).toBe(
      "model-deepseek-v4-flash-vision",
    );
    expect(
      isAutoModelSelectionForRetry({
        selectedModel: "ask-model-free-glm",
        selectedModelOverride: "hackerai-fast",
      }),
    ).toBe(true);
    expect(
      resolveServedModelForCostAccounting({
        modelName: "ask-model-free-glm",
        responseModel: DEEPSEEK_VISION_SLUG,
      }),
    ).toBe("model-deepseek-v4-flash-vision");
  });

  it.each(["ask-model-free-glm", "model-glm-5.3-flash-agent"] as const)(
    "advances %s past V4.1 after a content-filter response and accounts for its canonical ID",
    (modelName) => {
      expect(
        getContentFilterRetryModel(modelName, "agent", DEEPSEEK_VISION_SLUG),
      ).toBe("model-deepseek-v4-pro-0813");
      expect(
        resolveServedModelForCostAccounting({
          modelName,
          responseModel: "deepseek/deepseek-v4.1-flash-20260910",
        }),
      ).toBe("model-deepseek-v4-flash-vision");
    },
  );

  it.each(["ask", "agent"] as const)(
    "keeps %s titles on low reasoning",
    (mode) => {
      const opts = buildProviderOptions(
        false,
        "user-1",
        "title-generator-model",
        mode,
      );

      expect(opts.openrouter).toEqual({
        reasoning: { enabled: true, effort: "low" },
        provider: { sort: "latency", data_collection: "deny" },
        user: "user-1",
      });
    },
  );

  it.each(HIGH_REASONING_ROUTES)(
    "uses high reasoning for paid or Grok-reachable route %s",
    (modelName) => {
      for (const mode of ["ask", "agent"] as const) {
        const opts = buildProviderOptions(
          mode === "agent",
          "user-1",
          modelName,
          mode,
        );
        expect(opts.openrouter.reasoning).toEqual({
          enabled: true,
          effort: "high",
        });
      }
    },
  );

  it("resolves GLM 5.3 to DeepSeek V4.1 Flash 1017", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-glm-5.3",
      "agent",
    );
    expect(opts.openrouter).toMatchObject({
      models: [DEEPSEEK_1017_SLUG],
      user: "user-1",
    });
  });

  it("routes free Ask DeepSeek vision with high reasoning and GLM Flash first fallback", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-deepseek-v4-flash-vision",
      "ask",
      { subscription: "free" },
    );
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "high" },
      models: [GLM_FLASH_SLUG, DEEPSEEK_V4_PRO_0813_SLUG, GLM_SLUG],
      user: "user-1",
    });
  });

  // Dropping GLM must not change the primary model's reasoning: the shared
  // DeepSeek vision key would otherwise fall back to xhigh in Ask.
  it.each([
    ["model-deepseek-v4-flash-vision", { subscription: "pro" }],
    ["model-deepseek-v4-flash-vision-pro", {}],
  ] as const)(
    "routes paid Ask %s with high reasoning and no GLM fallback",
    (modelName, options) => {
      const opts = buildProviderOptions(
        false,
        "user-1",
        modelName,
        "ask",
        options,
      );
      expect(opts.openrouter).toMatchObject({
        reasoning: { enabled: true, effort: "high" },
        models: [DEEPSEEK_V4_PRO_0813_SLUG],
        user: "user-1",
      });
    },
  );

  it("keeps paid transparent fallbacks off GLM for every paid route", () => {
    expect(
      getFallbackSlugs(DEEPSEEK_FLASH_LATEST_MODEL_KEY, "agent", {
        subscription: "pro",
      }),
    ).toEqual([DEEPSEEK_V4_PRO_0813_SLUG]);
    expect(
      getFallbackSlugs("model-glm-5.3-flash", "ask", { subscription: "pro" }),
    ).toEqual([DEEPSEEK_V4_PRO_0813_SLUG, DEEPSEEK_1017_SLUG]);
    expect(
      getFallbackSlugs("model-glm-5.3-flash", "ask", { subscription: "free" }),
    ).toEqual([DEEPSEEK_V4_PRO_0813_SLUG, GLM_SLUG, DEEPSEEK_1017_SLUG]);
  });

  it("excludes the model that actually returned content-filter from retry fallbacks", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "model-grok-4.6",
      "agent",
      { excludedModelSlugs: ["z-ai/glm-5.3-20260816"] },
    );

    expect(opts.openrouter).toMatchObject({
      models: [DEEPSEEK_1017_SLUG],
      user: "user-1",
    });
  });

  it.each([
    "deepseek/deepseek-v4.1-flash-20261017",
    "deepseek/deepseek-v4.1-flash-1214",
    "deepseek/deepseek-v4.1-flash-20261214",
  ])("excludes the Flash route after %s returned content-filter", (served) => {
    expect(
      getFallbackSlugs("ask-model-free-glm", "ask", {
        excludedModelSlugs: [served],
      }),
    ).toEqual([DEEPSEEK_V4_PRO_0813_SLUG, GLM_SLUG]);
  });

  it("falls back from the Grok 4.6 agent route through DeepSeek 1017 then GLM 5.3", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-grok-4.6",
      "agent",
    );
    expect(opts.openrouter).toMatchObject({
      models: [DEEPSEEK_1017_SLUG, GLM_SLUG],
      user: "user-1",
    });
  });

  it("routes Pro vision through Grok 4.5 high with DeepSeek 1017 fallback", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "model-grok-4.5-pro",
      "agent",
    );
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "high" },
      models: [DEEPSEEK_1017_SLUG],
      user: "user-1",
    });
  });

  it("routes Standard vision through Grok 4.5 medium with DeepSeek 1017 fallback", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "model-grok-4.5",
      "agent",
    );
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "medium" },
      models: [DEEPSEEK_1017_SLUG],
      user: "user-1",
    });
  });

  it("runs free Ask with low reasoning across its fallback chain", () => {
    const opts = buildProviderOptions(false, "user-1", "ask-model-free", "ask");
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "low" },
      models: [GLM_FLASH_SLUG, DEEPSEEK_V4_PRO_0813_SLUG, GLM_SLUG],
      user: "user-1",
      provider: DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
    });
    expect(opts.openrouter.models).toHaveLength(3);
  });

  it("runs free Agent on DeepSeek 1017 at max reasoning with only GLM Flash as fallback", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "agent-model-free",
      "agent",
      { subscription: "free" },
    );
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "max" },
      provider: { require_parameters: true },
      models: [GLM_FLASH_SLUG],
      user: "user-1",
    });
  });

  it("uses provider-default reasoning for the paid GLM Agent route", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "model-glm-5.3-flash-agent",
      "agent",
    );
    expect(opts.openrouter).toMatchObject({
      provider: { sort: "latency", data_collection: "deny" },
      models: [DEEPSEEK_VISION_SLUG, DEEPSEEK_V4_PRO_0813_SLUG, GLM_SLUG],
      user: "user-1",
    });
    expect(opts.openrouter).not.toHaveProperty("reasoning");
  });

  it.each([
    "model-glm-5.3-flash-agent",
    "model-glm-5.3-flash",
    "model-glm-5.3-flash-pro",
  ] as const)(
    "keeps Agent %s on provider-default reasoning even when an override is supplied",
    (modelName) => {
      const opts = buildProviderOptions(true, "user-1", modelName, "agent", {
        reasoningOverride: { enabled: true, effort: "high" },
      });

      expect(opts.openrouter).not.toHaveProperty("reasoning");
    },
  );

  it.each([
    "model-deepseek-v4-flash-vision",
    "model-deepseek-v4-pro-0813",
  ] as const)(
    "enables OpenRouter Mistral OCR for PDFs sent to %s",
    (modelName) => {
      const opts = buildProviderOptions(false, "user-1", modelName, "agent", {
        hasPdfAttachments: true,
      });

      expect(opts.openrouter.plugins).toEqual([
        { id: "file-parser", pdf: { engine: "mistral-ocr" } },
      ]);
    },
  );

  it("does not enable the PDF parser when a DeepSeek request has no PDF", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-deepseek-v4-flash-vision",
      "agent",
    );

    expect(opts.openrouter).not.toHaveProperty("plugins");
  });

  it("adds a sticky cache session to DeepSeek and other OpenRouter requests", () => {
    const deepSeek = buildProviderOptions(
      false,
      "user-1",
      "model-deepseek-v4-flash-vision",
      "agent",
      { cacheSessionId: "hackerai-cache-v1-test" },
    );
    expect(deepSeek.openrouter.session_id).toBe("hackerai-cache-v1-test");

    const grok = buildProviderOptions(
      false,
      "user-1",
      "model-grok-4.6",
      "agent",
      { cacheSessionId: "hackerai-cache-v1-test" },
    );
    expect(grok.openrouter.session_id).toBe("hackerai-cache-v1-test");
  });

  it("can keep later PDF steps on the Cloudflare parser", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-deepseek-v4-flash-vision",
      "agent",
      {
        hasPdfAttachments: true,
        pdfParserEngine: "cloudflare-ai",
      },
    );

    expect(opts.openrouter.plugins).toEqual([
      { id: "file-parser", pdf: { engine: "cloudflare-ai" } },
    ]);
  });

  it("falls back from DeepSeek V4 Pro 0813 through DeepSeek 1017 then GLM 5.3", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-deepseek-v4-pro-0813",
      "ask",
    );
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "high" },
      models: [DEEPSEEK_1017_SLUG, GLM_SLUG],
      user: "user-1",
    });
  });

  it("does not force OCR on the Grok route", () => {
    const opts = buildProviderOptions(false, "user-1", "model-grok-4.6", "ask");
    expect(opts.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "high" },
      models: [DEEPSEEK_1017_SLUG, GLM_SLUG],
      user: "user-1",
    });
    expect(opts.openrouter).not.toHaveProperty("plugins");
  });

  it("does not throw for an unknown registry key — no chain, no slug", () => {
    expect(() =>
      buildProviderOptions(false, "user-1", "model-does-not-exist"),
    ).not.toThrow();
    const opts = buildProviderOptions(false, "user-1", "model-does-not-exist");
    expect(opts.openrouter).not.toHaveProperty("models");
  });

  it("emits no `models` field when modelName is omitted", () => {
    const opts = buildProviderOptions(false, "user-1");
    expect(opts.openrouter).not.toHaveProperty("models");
  });

  it("uses low reasoning for free Ask across its fallback chain", () => {
    const opts = buildProviderOptions(false, "user-1", "ask-model-free", "ask");
    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "low",
    });
    expect(opts.openrouter.models).toEqual([
      GLM_FLASH_SLUG,
      DEEPSEEK_V4_PRO_0813_SLUG,
      GLM_SLUG,
    ]);
  });

  it("keeps free Ask reasoning low over a scoped override", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "ask-model-free",
      "ask",
      {
        reasoningOverride: { enabled: true, effort: "medium" },
      },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "low",
    });
    expect(opts.openrouter.models).toEqual([
      GLM_FLASH_SLUG,
      DEEPSEEK_V4_PRO_0813_SLUG,
      GLM_SLUG,
    ]);
  });

  it("keeps free Ask reasoning low over an explicit high override", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "ask-model-free",
      "ask",
      {
        reasoningOverride: { enabled: true, effort: "high" },
      },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "low",
    });
  });

  it("keeps high reasoning over a lower scoped override on DeepSeek Pro", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-deepseek-v4-pro-0813",
      "ask",
      {
        reasoningOverride: { enabled: true, effort: "medium" },
      },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "high",
    });
    expect(opts.openrouter.models).toEqual([DEEPSEEK_1017_SLUG, GLM_SLUG]);
  });

  it("allows a scoped reasoning override when Grok is not in the route", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-does-not-exist",
      "ask",
      {
        reasoningOverride: { enabled: true, effort: "medium" },
      },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "medium",
    });
    expect(opts.openrouter).not.toHaveProperty("models");
  });

  it("allows a high-or-greater scoped override to raise a non-Max Grok route to max", () => {
    const opts = buildProviderOptions(
      true,
      "user-1",
      "model-grok-4.6",
      "agent",
      {
        reasoningOverride: { enabled: true, effort: "max" },
      },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "max",
    });
    expect(opts.openrouter.models).toEqual([DEEPSEEK_1017_SLUG, GLM_SLUG]);
  });

  it.each([
    { enabled: true, effort: "low" },
    { enabled: true },
    { enabled: false, effort: "max" },
    { enabled: true, effort: "max", exclude: true },
  ])(
    "does not let $p weaken or exclude Grok reasoning",
    (reasoningOverride) => {
      const opts = buildProviderOptions(
        true,
        "user-1",
        "model-grok-4.6",
        "agent",
        { reasoningOverride },
      );

      expect(opts.openrouter.reasoning).toEqual({
        enabled: true,
        effort: "high",
      });
    },
  );

  it.each([
    undefined,
    { enabled: true, effort: "low" },
    { enabled: true, effort: "max" },
    { enabled: false },
    { enabled: true, effort: "high", exclude: true },
  ])(
    "pins Max Grok text and vision to high reasoning with override %p",
    (reasoningOverride) => {
      const opts = buildProviderOptions(
        true,
        "user-1",
        "model-grok-4.6",
        "agent",
        {
          selectedModelOverride: "hackerai-max",
          reasoningOverride,
          hasMultimodalToolResults: true,
        },
      );
      expect(opts.openrouter.reasoning).toEqual({
        enabled: true,
        effort: "high",
      });
      expect(opts.openrouter).not.toHaveProperty("models");
      expect(
        getRetryFallbackModel("model-grok-4.6", "agent", "hackerai-max", {
          hasImageInputs: true,
        }),
      ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
    },
  );

  it("keeps Grok 4.5 Standard vision at medium despite a high override", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-grok-4.5",
      "ask",
      { reasoningOverride: { enabled: true, effort: "high" } },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "medium",
    });
  });

  it("does not let a lower override weaken Grok 4.5 Pro vision reasoning", () => {
    const opts = buildProviderOptions(
      false,
      "user-1",
      "model-grok-4.5-pro",
      "ask",
      { reasoningOverride: { enabled: true, effort: "medium" } },
    );

    expect(opts.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "high",
    });
  });

  it.each(["model-grok-4.5-pro", "model-glm-5.3"])(
    "enables high reasoning for ask mode model %s",
    (modelName) => {
      const opts = buildProviderOptions(false, "user-1", modelName, "ask");
      expect(opts.openrouter.reasoning).toEqual({
        enabled: true,
        effort: "high",
      });
    },
  );

  it.each(["model-grok-4.5-pro", "model-glm-5.3"])(
    "enables high reasoning for agent mode model %s",
    (modelName) => {
      const opts = buildProviderOptions(true, "user-1", modelName, "agent");
      expect(opts.openrouter.reasoning).toEqual({
        enabled: true,
        effort: "high",
      });
    },
  );

  it("includes reasoning settings independent of fallback chain", () => {
    const grokReasoning = buildProviderOptions(
      false,
      "user-1",
      "model-grok-4.6",
      "agent",
    );
    expect(grokReasoning.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "high" },
      models: [DEEPSEEK_1017_SLUG, GLM_SLUG],
    });

    const multimodal = buildProviderOptions(
      true,
      "user-1",
      "model-grok-4.6",
      "agent",
      { hasMultimodalToolResults: true },
    );
    expect(multimodal.openrouter).toMatchObject({
      reasoning: { enabled: true, effort: "high" },
      models: [DEEPSEEK_1017_SLUG, GLM_SLUG],
    });
  });
});

describe("isAutoModelSelectionForRetry", () => {
  it("keeps paid ask Auto retryable after it resolves to explicit DeepSeek Pro", () => {
    expect(
      isAutoModelSelectionForRetry({
        selectedModel: "model-deepseek-v4-pro-0813",
        selectedModelOverride: "auto",
      }),
    ).toBe(true);
  });

  it("treats missing paid model override as Auto even with an explicit provider key", () => {
    expect(
      isAutoModelSelectionForRetry({
        selectedModel: "model-deepseek-v4-pro-0813",
      }),
    ).toBe(true);
  });

  it("does not treat an explicit paid Fast selection as Auto", () => {
    expect(
      isAutoModelSelectionForRetry({
        selectedModel: "model-deepseek-v4-pro-0813",
        selectedModelOverride: "hackerai-fast",
      }),
    ).toBe(false);
  });

  it("keeps explicitly selected HackerAI Max GLM 5.3 retryable", () => {
    expect(
      isAutoModelSelectionForRetry({
        selectedModel: "model-glm-5.3",
        selectedModelOverride: "hackerai-max",
      }),
    ).toBe(true);
  });

  it("preserves retry behavior for legacy auto-router model keys", () => {
    expect(
      isAutoModelSelectionForRetry({
        selectedModel: "ask-model-free",
        selectedModelOverride: "hackerai-fast",
      }),
    ).toBe(true);
  });
});

describe("isProviderApiError", () => {
  it("retries the xAI Grok capacity response", () => {
    expect(
      isProviderApiError({
        code: 502,
        message:
          "The model is currently at capacity due to high demand. Please try again in a few minutes.",
        metadata: { error_type: "provider_unavailable" },
      }),
    ).toBe(true);
  });

  it("retries a nested OpenRouter provider_unavailable response", () => {
    expect(
      isProviderApiError({
        statusCode: 502,
        data: {
          error: {
            code: 502,
            message: "Provider unavailable",
            metadata: { error_type: "provider_unavailable" },
          },
        },
      }),
    ).toBe(true);
  });

  it("does not retry unrelated provider 5xx responses through this path", () => {
    expect(
      isProviderApiError({
        statusCode: 502,
        message: "Bad gateway",
      }),
    ).toBe(false);
  });

  it("preserves invalid-argument fallback handling", () => {
    expect(
      isProviderApiError({
        statusCode: 400,
        responseBody: '{"error":"INVALID_ARGUMENT"}',
      }),
    ).toBe(true);
  });
});

describe("isExplicitDeepSeekProSelectionForRetry", () => {
  it.each([
    ["ask", false],
    ["agent", true],
    [undefined, false],
  ] as const)(
    "limits native Pro retry to Agent (mode=%s)",
    (mode, expected) => {
      expect(
        isExplicitDeepSeekProSelectionForRetry({
          selectedModel: "model-deepseek-v4-flash-vision-pro",
          selectedModelOverride: "hackerai-pro",
          mode,
        }),
      ).toBe(expected);
    },
  );

  it("recognizes explicit HackerAI Pro on DeepSeek V4 Pro 0813", () => {
    expect(
      isExplicitDeepSeekProSelectionForRetry({
        selectedModel: "model-deepseek-v4-pro-0813",
        selectedModelOverride: "hackerai-pro",
      }),
    ).toBe(true);
  });

  it.each([
    {
      selectedModel: "model-deepseek-v4-pro-0813",
      selectedModelOverride: "auto" as const,
    },
    {
      selectedModel: "model-deepseek-v4-pro-0813",
      selectedModelOverride: "hackerai-fast" as const,
    },
    {
      selectedModel: "model-grok-4.5-pro",
      selectedModelOverride: "hackerai-pro" as const,
    },
  ])(
    "rejects non-explicit-DeepSeek selection $selectedModelOverride / $selectedModel",
    ({ selectedModel, selectedModelOverride }) => {
      expect(
        isExplicitDeepSeekProSelectionForRetry({
          selectedModel,
          selectedModelOverride,
        }),
      ).toBe(false);
    },
  );
});

describe("getRetryFallbackModel", () => {
  it.each(["model-glm-5.3-flash", "model-glm-5.3-flash-pro"] as const)(
    "continues from GLM Flash to the established Pro recovery for %s",
    (modelName) => {
      expect(getRetryFallbackModel(modelName, "agent")).toBe(
        "model-deepseek-v4-pro-0813",
      );
    },
  );
  it("uses GLM Flash for app-side retry after free Ask DeepSeek fails", () => {
    expect(getRetryFallbackModel("ask-model-free", "ask")).toBe(
      "model-glm-5.3-flash",
    );
  });

  it("retries free Agent DeepSeek Flash with the GLM Flash Agent route", () => {
    expect(
      getRetryFallbackModel("agent-model-free", "agent", undefined, {
        subscription: "free",
      }),
    ).toBe("model-glm-5.3-flash-agent");
  });

  it("retries the GLM Agent route with DeepSeek V4.1 Flash", () => {
    expect(getRetryFallbackModel("model-glm-5.3-flash-agent", "agent")).toBe(
      "model-deepseek-v4-flash-vision",
    );
  });

  it("retries the Grok 4.5 Standard vision route with DeepSeek 1017", () => {
    expect(getRetryFallbackModel("model-grok-4.5", "ask")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
  });

  it("retries the Grok 4.5 Pro vision route with DeepSeek 1017", () => {
    expect(getRetryFallbackModel("model-grok-4.5-pro", "agent")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
  });

  it("retries free DeepSeek vision with GLM Flash", () => {
    expect(
      getRetryFallbackModel(
        "model-deepseek-v4-flash-vision",
        "agent",
        undefined,
        {
          subscription: "free",
        },
      ),
    ).toBe("model-glm-5.3-flash");
  });

  // Paid DeepSeek switches to Ergo for text, Grok 4.6 on Bedrock with media.
  it.each([
    [DEEPSEEK_FLASH_LATEST_MODEL_KEY, undefined],
    ["model-deepseek-v4-flash-vision-pro", undefined],
    ["model-deepseek-v4-flash-vision", "pro"],
    ["model-deepseek-v4-pro-0813", "ultra"],
  ] as const)("switches paid %s to Bedrock", (modelName, subscription) => {
    expect(
      getRetryFallbackModel(modelName, "ask", "hackerai-pro", { subscription }),
    ).toBe("model-ergo-1.0-bedrock");
    expect(
      getRetryFallbackModel(modelName, "agent", undefined, {
        subscription,
        hasImageInputs: true,
      }),
    ).toBe("model-grok-4.6-bedrock");
  });

  it("never returns GLM for a paid route", () => {
    expect(
      getRetryFallbackModel("model-grok-4.6", "ask", undefined, {
        subscription: "pro",
      }),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
    expect(
      getRetryFallbackModel("model-glm-5.3-flash", "ask", undefined, {
        subscription: "pro",
      }),
    ).toBe("model-deepseek-v4-pro-0813");
  });

  it("keeps the Max Agent DeepSeek recovery", () => {
    expect(
      getRetryFallbackModel(
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        "agent",
        "hackerai-max",
        {
          subscription: "ultra",
        },
      ),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
  });

  it("retries DeepSeek V4 Pro 0813 with GLM 5.3", () => {
    expect(getRetryFallbackModel("model-deepseek-v4-pro-0813", "ask")).toBe(
      "model-glm-5.3",
    );
  });

  it("retries the Grok-backed Ask route with DeepSeek 1017", () => {
    expect(getRetryFallbackModel("model-grok-4.6", "ask")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
  });
});

describe("shouldRetryAbliterationError", () => {
  it.each(["model-inference-cyber", "deepseek-v4.1-flash-1017-cyber"])(
    "allows every failure of active treatment %s",
    (model) => {
      expect(
        shouldRetryAbliterationError(
          { variant: "test" },
          model,
          new AbortController().signal,
        ),
      ).toBe(true);
    },
  );

  it("does not recover a later OpenRouter step under the treatment assignment", () => {
    expect(
      shouldRetryAbliterationError(
        { variant: "test" },
        "model-grok-4.6",
        new AbortController().signal,
      ),
    ).toBe(false);
  });

  it("respects cancellation", () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      shouldRetryAbliterationError(
        { variant: "test" },
        "model-inference-cyber",
        controller.signal,
      ),
    ).toBe(false);
  });

  it.each([undefined, { variant: "control" as const }])(
    "preserves non-treatment behavior",
    (assignment) => {
      expect(
        shouldRetryAbliterationError(
          assignment,
          "model-inference-cyber",
          new AbortController().signal,
        ),
      ).toBe(false);
    },
  );
});

describe("getContentFilterRetryModel", () => {
  it("restarts the configured chain when free Ask unexpectedly served Grok", () => {
    expect(getContentFilterRetryModel("ask-model-free", "ask", GROK_SLUG)).toBe(
      "model-glm-5.3-flash",
    );
  });

  it("uses the GLM Flash Agent route when the free Agent primary was served", () => {
    expect(
      getContentFilterRetryModel(
        "agent-model-free",
        "agent",
        DEEPSEEK_VISION_SLUG,
        undefined,
        { subscription: "free" },
      ),
    ).toBe("model-glm-5.3-flash-agent");
  });

  it("moves past GLM Flash when OpenRouter already served the free Agent fallback", () => {
    expect(
      getContentFilterRetryModel(
        "agent-model-free",
        "agent",
        GLM_FLASH_SLUG,
        undefined,
        { subscription: "free" },
      ),
    ).toBe("model-glm-5.3");
  });

  it("skips GLM for a paid route", () => {
    expect(
      getContentFilterRetryModel(
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        "agent",
        DEEPSEEK_VISION_SLUG,
        undefined,
        { subscription: "pro" },
      ),
    ).toBe("model-deepseek-v4-pro-0813");
    expect(
      getContentFilterRetryModel(
        "model-grok-4.6",
        "agent",
        "deepseek/deepseek-v4.1-flash-20261017",
        undefined,
        { subscription: "pro" },
      ),
    ).toBe("model-grok-4.6");
  });

  it.each([
    ["with images", true, GROK_4_6_BEDROCK_MODEL_KEY],
    ["without images", false, "model-deepseek-v4-pro-0813"],
  ])(
    "keeps a paid request %s on a model that can read it",
    (_, hasImageInputs, expected) => {
      const options = { subscription: "pro", hasImageInputs } as const;
      expect(
        getContentFilterRetryModel(
          DEEPSEEK_FLASH_LATEST_MODEL_KEY,
          "agent",
          DEEPSEEK_VISION_SLUG,
          undefined,
          options,
        ),
      ).toBe(expected);
    },
  );

  it("skips every text-only model for a free request with images", () => {
    expect(
      getContentFilterRetryModel(
        "ask-model-free",
        "ask",
        GLM_FLASH_SLUG,
        "model-deepseek-v4-pro-0813",
        { subscription: "free", hasImageInputs: true },
      ),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
  });

  it("recognizes canonical served-model aliases", () => {
    expect(
      getContentFilterRetryModel(
        "model-grok-4.6",
        "agent",
        "deepseek/deepseek-v4.1-flash-20261017",
      ),
    ).toBe("model-glm-5.3");
  });
});

describe("resolveServedModelForCostAccounting", () => {
  it.each([
    "deepseek/deepseek-v4.1-flash",
    "deepseek/deepseek-v4.1-flash-20260910",
  ])(
    "maps DeepSeek V4.1 vision response %s to its cost key",
    (responseModel) => {
      expect(
        resolveServedModelForCostAccounting({
          modelName: "model-glm-5.3-flash",
          responseModel,
          mode: "agent",
        }),
      ).toBe("model-deepseek-v4-flash-vision");
    },
  );

  it("preserves the previous DeepSeek Flash slug for legacy route pricing", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "agent-model-free",
        responseModel: DEEPSEEK_FLASH_PREVIOUS_SLUG,
        mode: "agent",
      }),
    ).toBe(DEEPSEEK_FLASH_PREVIOUS_SLUG);
  });

  it("maps the previous canonical DeepSeek Flash ID to legacy route pricing", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "agent-model-free",
        responseModel: DEEPSEEK_FLASH_PREVIOUS_CANONICAL_SLUG,
        mode: "agent",
      }),
    ).toBe(DEEPSEEK_FLASH_PREVIOUS_SLUG);
  });

  it("maps the free Agent DeepSeek V4.1 primary slug to its route key", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "agent-model-free",
        responseModel: DEEPSEEK_VISION_SLUG,
        mode: "agent",
      }),
    ).toBe("agent-model-free");
  });

  it("maps OpenRouter's canonical DeepSeek Flash 0731 slug to its cost key", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "agent-model-free",
        responseModel: DEEPSEEK_FLASH_CANONICAL_SLUG,
        mode: "agent",
      }),
    ).toBe(DEEPSEEK_FLASH_SLUG);
  });

  it("maps a Grok slug served from free Agent fallback back to the local cost key", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "agent-model-free",
        responseModel: GROK_SLUG,
        mode: "agent",
      }),
    ).toBe("model-grok-4.6");
  });

  it("maps a direct Grok provider slug back to the Grok 4.6 cost key", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-does-not-exist",
        responseModel: GROK_SLUG,
        mode: "ask",
      }),
    ).toBe("model-grok-4.6");
  });

  it("maps HackerAI Pro primary and fallback usage to their exact cost keys", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.5-pro",
        responseModel: GROK_4_5_SLUG,
        mode: "agent",
      }),
    ).toBe("model-grok-4.5-pro");
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.5-pro",
        responseModel: "x-ai/grok-4.5-20260708",
        mode: "agent",
      }),
    ).toBe("model-grok-4.5");
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.5-pro",
        responseModel: DEEPSEEK_1017_SLUG,
        mode: "agent",
      }),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
  });

  it("maps Standard Agent Grok 4.5 primary and fallback usage to exact cost keys", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.5",
        responseModel: GROK_4_5_SLUG,
        mode: "agent",
      }),
    ).toBe("model-grok-4.5");
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.5",
        responseModel: "x-ai/grok-4.5-20260708",
        mode: "agent",
      }),
    ).toBe("model-grok-4.5");
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.5",
        responseModel: DEEPSEEK_1017_SLUG,
        mode: "agent",
      }),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
  });

  it("maps GLM 5.3 provider response slugs back to the active cost key", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-glm-5.3",
        responseModel: GLM_SLUG,
        mode: "agent",
      }),
    ).toBe("model-glm-5.3");
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-grok-4.6",
        responseModel: "z-ai/glm-5.3-20260816",
        mode: "ask",
      }),
    ).toBe("model-glm-5.3");
  });

  it("falls back to the active model key when provider metadata is absent", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "agent-model-free",
        mode: "agent",
      }),
    ).toBe("agent-model-free");
  });
});

describe("Agent Max explicit provider recovery", () => {
  const snapshot = DEEPSEEK_FLASH_LATEST_MODEL_KEY;
  it.each([
    ["Grok text", "model-grok-4.6", false],
    ["Grok with images", "model-grok-4.6", true],
    ["legacy GLM", "model-glm-5.3", false],
    ["DeepSeek control", snapshot, false],
    ["Inference", "model-inference-cyber", false],
  ] as const)(
    "recovers %s on DeepSeek 1017, never GLM first",
    (_name, model, hasImageInputs) => {
      expect(
        getRetryFallbackModel(model, "agent", "hackerai-max", {
          hasImageInputs,
        }),
      ).toBe(snapshot);
    },
  );
  it("keeps Ask Max and non-Max Agent recovery aligned with DeepSeek 1017", () => {
    expect(getRetryFallbackModel("model-grok-4.6", "ask", "hackerai-max")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
    expect(getRetryFallbackModel("model-glm-5.3", "ask", "hackerai-max")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
    expect(getRetryFallbackModel("model-grok-4.6", "agent")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
    expect(getRetryFallbackModel("model-glm-5.3", "agent")).toBe(
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    );
    expect(getRetryFallbackModel(snapshot, "agent", "hackerai-pro")).not.toBe(
      snapshot,
    );
  });
  it("sends literal max reasoning on the Max DeepSeek recovery request through the installed adapter", async () => {
    const {
      Response,
    } = require("next/dist/compiled/@edge-runtime/primitives/fetch");
    const fetchMock = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const retryModel = getRetryFallbackModel(
      "model-grok-4.6",
      "agent",
      "hackerai-max",
    );
    // A lower override from the original route or an
    // excluded refusing model cannot weaken reasoning or add a fallback.
    const options = buildProviderOptions(true, "user-1", retryModel, "agent", {
      selectedModelOverride: "hackerai-max",
      reasoningOverride: { enabled: true, effort: "high" },
      excludedModelSlugs: ["x-ai/grok-4.6"],
    });
    const originalTextDecoderStream = globalThis.TextDecoderStream;
    globalThis.TextDecoderStream = require("node:stream/web").TextDecoderStream;
    try {
      await createOpenRouter({ apiKey: "test-only", fetch: fetchMock })
        .chat(DEEPSEEK_1017_SLUG)
        .doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "Say hello" }] },
          ],
          providerOptions: options,
        });
    } finally {
      globalThis.TextDecoderStream = originalTextDecoderStream;
    }
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.reasoning).toEqual({ enabled: true, effort: "max" });
    expect(body).not.toHaveProperty("models");
  });
  it("sends maximum reasoning only on the explicit Max DeepSeek attempt", () => {
    const options = buildProviderOptions(true, "user", snapshot, "agent", {
      selectedModelOverride: "hackerai-max",
    });
    expect(options.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "max",
    });
    expect(options.openrouter.models).toBeUndefined();
    expect(
      buildProviderOptions(true, "user", snapshot, "ask", {
        selectedModelOverride: "hackerai-max",
      }).openrouter.reasoning,
    ).toEqual({ enabled: true, effort: "high" });
  });
  it("keeps a large GLM Max request from inheriting Grok's smaller budget", () => {
    const options = buildProviderOptions(
      true,
      "user",
      "model-glm-5.3",
      "agent",
      { selectedModelOverride: "hackerai-max" },
    );
    expect(options.openrouter.models).toBeUndefined();
    expect(options.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "high",
    });
  });
});

describe("explicit paid Flash tier reasoning", () => {
  const routes = [DEEPSEEK_FLASH_LATEST_MODEL_KEY];

  it.each(routes)(
    "uses the explicit tier rather than shared alias %s",
    (model) => {
      for (const [selection, effort] of [
        ["hackerai-fast", "low"],
        ["hackerai-pro", "max"],
      ] as const) {
        const options = buildProviderOptions(true, "user", model, "agent", {
          selectedModelOverride: selection,
          // A stale override must not silently replace the selected tier.
          reasoningOverride: { enabled: true, effort: "medium" },
          ignoredProviderSlugs: ["together"],
          hasPdfAttachments: true,
        }).openrouter;
        expect(options.reasoning).toEqual({ enabled: true, effort });
        expect(options.provider).toEqual({
          order: DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING.order.filter(
            (slug) => slug !== "together" && !slug.startsWith("together/"),
          ),
          allow_fallbacks: true,
          require_parameters: true,
          ignore: ["together"],
        });
        expect(options.plugins).toEqual([
          { id: "file-parser", pdf: { engine: "mistral-ocr" } },
        ]);
        expect(options.models).toEqual(
          getFallbackSlugs(model, "agent", {
            selectedModelOverride: selection,
          }),
        );
      }
    },
  );

  it("keeps Fast low when the snapshot runs outside the explicit Agent policy", () => {
    // Ask and non-snapshot slugs skip the explicit-tier branch; they must not
    // fall back to the route's default high reasoning.
    for (const [mode, requestedModelSlug] of [
      ["ask", undefined],
      ["agent", "deepseek/deepseek-v4.1-flash-1017:nitro"],
    ] as const) {
      expect(
        buildProviderOptions(
          true,
          "user",
          DEEPSEEK_FLASH_LATEST_MODEL_KEY,
          mode,
          {
            selectedModelOverride: "hackerai-fast",
            requestedModelSlug,
          },
        ).openrouter.reasoning,
      ).toEqual({ enabled: true, effort: "low" });
    }
  });

  it.each([undefined, "auto"] as const)(
    "preserves Auto %s on the shared Pro alias",
    (selection) => {
      const options = buildProviderOptions(
        true,
        "user",
        "model-deepseek-v4-flash-vision-pro",
        "agent",
        {
          selectedModelOverride: selection,
        },
      ).openrouter;
      expect(options.reasoning).toEqual({ enabled: true, effort: "high" });
      expect(options.provider).toEqual(DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING);
    },
  );

  it("preserves high reasoning for allowance rescue on the legacy Pro alias", () => {
    const options = buildProviderOptions(
      true,
      "user",
      "model-deepseek-v4-flash-vision-pro",
      "agent",
      {
        selectedModelOverride: "hackerai-pro",
      },
    ).openrouter;
    expect(options.reasoning).toEqual({ enabled: true, effort: "high" });
    expect(options.provider).toEqual(DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING);
  });

  it("keeps Free Ask low and preserves recovery models' own policies", () => {
    expect(
      buildProviderOptions(
        true,
        "user",
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        "ask",
        {
          selectedModelOverride: "hackerai-pro",
          isFreeAskRequest: true,
        },
      ).openrouter.reasoning,
    ).toEqual({ enabled: true, effort: "low" });
    expect(
      buildProviderOptions(true, "user", "model-glm-5.3-flash", "agent", {
        selectedModelOverride: "hackerai-pro",
      }).openrouter.reasoning,
    ).toBeUndefined();
    expect(
      buildProviderOptions(true, "user", "model-glm-5.3", "agent", {
        selectedModelOverride: "hackerai-pro",
      }).openrouter.reasoning,
    ).toEqual({ enabled: true, effort: "high" });
  });
});

it.each([
  ["hackerai-max", "max"],
  ["hackerai-pro", "max"],
  ["hackerai-fast", "low"],
  ["auto", "high"],
  [undefined, "high"],
] as const)(
  "uses Inference effort %s=%s in Ask and Agent without leaking OpenRouter options",
  (selection, effort) => {
    for (const mode of ["ask", "agent"] as const) {
      const options = buildProviderOptions(
        true,
        "synthetic-user",
        "model-inference-cyber",
        mode,
        {
          requestedModelSlug: "deepseek-v4.1-flash-1017-cyber",
          selectedModelOverride: selection,
          reasoningOverride: { enabled: true, effort: "low" },
          hasPdfAttachments: true,
          cacheSessionId: "private-session",
          ignoredProviderSlugs: ["together"],
        },
      );
      expect(options).toEqual({ inference: { reasoningEffort: effort } });
    }
  },
);

it.each(["deepseek-v4.1-flash-1214-cyber", "deepseek-v4.1-flash-1017-cyber"])(
  "prices the Inference Cyber served identity %s",
  (responseModel) => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: "model-inference-cyber",
        responseModel,
      }),
    ).toBe("model-inference-cyber");
  },
);

describe("Max Agent Grok recovery on Amazon Bedrock", () => {
  it("sends the registered Bedrock route to OpenRouter's US endpoint with a Bedrock-only pin", async () => {
    const {
      Response,
    } = require("next/dist/compiled/@edge-runtime/primitives/fetch");
    const fetchMock = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const originalFetch = globalThis.fetch;
    const originalResponse = globalThis.Response;
    const originalApiKey = process.env.OPENROUTER_API_KEY;
    // The registry's response wrapper needs a Response global in this env.
    globalThis.Response = Response;
    const originalTextDecoderStream = globalThis.TextDecoderStream;
    globalThis.TextDecoderStream = require("node:stream/web").TextDecoderStream;
    process.env.OPENROUTER_API_KEY = "test-only";
    // The provider registry captures fetch when it loads.
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      let providers!: typeof import("@/lib/ai/providers");
      let helpers!: typeof import("@/lib/api/chat-stream-helpers");
      jest.isolateModules(() => {
        providers = require("@/lib/ai/providers");
        helpers = require("@/lib/api/chat-stream-helpers");
      });
      const { getMaxAgentFirstRecoveryModel } =
        require("@/lib/chat/agent-long-provider-retry") as typeof import("@/lib/chat/agent-long-provider-retry");
      const retryModel = getMaxAgentFirstRecoveryModel({
        mode: "agent",
        selectedModelOverride: "hackerai-max",
        baselineModel: "model-grok-4.6",
      })!;
      const languageModel = providers.myProvider.languageModel(retryModel);
      await languageModel.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "Say hello" }] },
        ],
        providerOptions: helpers.buildProviderOptions(
          true,
          "user-1",
          retryModel,
          "agent",
          {
            selectedModelOverride: "hackerai-max",
            requestedModelSlug: languageModel.modelId,
            ignoredProviderSlugs: ["xai"],
          },
        ),
      });
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.Response = originalResponse;
      globalThis.TextDecoderStream = originalTextDecoderStream;
      process.env.OPENROUTER_API_KEY = originalApiKey;
    }
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      "https://us.openrouter.ai/api/v1/chat/completions",
    );
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("x-ai/grok-4.6");
    expect(body.provider).toEqual({
      only: ["amazon-bedrock"],
      allow_fallbacks: false,
      ignore: ["xai"],
      zdr: true,
    });
    expect(body.reasoning).toEqual({ enabled: true, effort: "high" });
    expect(body).not.toHaveProperty("models");
  });
});
