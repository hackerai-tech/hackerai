import { resolvePaidProAutoModel } from "@/lib/ai/paid-model-routing";
import { evaluateFlashRouting } from "../flash-routing";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  DEEPSEEK_1214_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
} from "../paid-deepseek-1017";
import { myProvider, supportsMultimodalToolResults } from "@/lib/ai/providers";
import {
  buildProviderOptions,
  getRetryFallbackModel,
  getFallbackSlugs,
  resolveServedModelForCostAccounting,
  isAutoModelSelectionForRetry,
} from "@/lib/api/chat-stream-helpers";
import {
  resolveAgentModelForImageToolResults,
  resolveAgentModelAfterSummarization,
} from "@/lib/api/agent-stream-runner";
import { calculateRawTokenCost } from "@/lib/rate-limit/token-bucket";
import { usesCanonicalTokenBilling } from "@/lib/rate-limit/usage-pricing";
import { selectModel } from "@/lib/chat/chat-processor";

const base = {
  userId: "paid-user",
  subscription: "pro" as const,
  mode: "agent" as const,
  selectedModel: "model-deepseek-v4-flash-vision-pro",
  hasImages: false,
};
const client = (variant: unknown) => ({
  getFeatureFlagResult: jest.fn().mockResolvedValue({ enabled: true, variant }),
  evaluateFlags: jest.fn(),
  capture: jest.fn(),
});

describe("paid DeepSeek Flash routing", () => {
  it.each([false, true])(
    "pins Max text, uploads and image tool results to Bedrock-only Grok 4.6 high (direct vision=%s)",
    (directGlmVisionEnabled) => {
      const attachmentModel = selectModel(
        "agent",
        "ultra",
        "hackerai-max",
        true,
        false,
        { directGlmVisionEnabled },
      );
      const textModel = selectModel("agent", "ultra", "hackerai-max");
      expect(textModel).toBe("model-grok-4.6-bedrock");
      const toolImageModel = resolveAgentModelForImageToolResults(
        textModel,
        "agent",
        true,
        "hackerai-max",
        false,
        directGlmVisionEnabled,
        "ultra",
      );
      for (const modelKey of [attachmentModel, toolImageModel]) {
        expect(myProvider.languageModel(modelKey).modelId).toBe(
          "x-ai/grok-4.6",
        );
        expect(supportsMultimodalToolResults(modelKey)).toBe(true);
        const options = buildProviderOptions(
          true,
          "max-user",
          modelKey,
          "agent",
          {
            selectedModelOverride: "hackerai-max",
            hasMultimodalToolResults: true,
            reasoningOverride: { enabled: true, effort: "low" },
          },
        );
        expect(options.openrouter.reasoning).toEqual({
          enabled: true,
          effort: "high",
        });
        expect(options.openrouter.models).toBeUndefined();
        expect(options.openrouter.provider).toEqual({
          only: ["amazon-bedrock"],
          allow_fallbacks: false,
        });
        expect(
          isAutoModelSelectionForRetry({
            selectedModel: modelKey,
            selectedModelOverride: "hackerai-max",
          }),
        ).toBe(true);
      }
    },
  );

  it.each([false, true])(
    "preserves Max recovery routes after image tool results (direct vision=%s)",
    (directGlmVisionEnabled) => {
      for (const modelKey of [
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        "model-grok-4.6",
        "model-grok-4.6-bedrock",
        "model-inference-cyber",
      ]) {
        expect(
          resolveAgentModelForImageToolResults(
            modelKey,
            "agent",
            true,
            "hackerai-max",
            false,
            directGlmVisionEnabled,
            "ultra",
          ),
        ).toBe(modelKey);
      }
    },
  );

  it("preserves legacy Max GLM text and summarized-image routes", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-glm-5.3",
        "agent",
        false,
        "hackerai-max",
      ),
    ).toBe("model-glm-5.3");
    expect(
      resolveAgentModelForImageToolResults(
        "model-glm-5.3",
        "agent",
        true,
        "hackerai-max",
        true,
      ),
    ).toBe("model-glm-5.3");
  });

  it.each(["pro", "pro-plus", "ultra", "team"] as const)(
    "ships exact 1017 high for %s Auto and Pro without PostHog",
    async (subscription) => {
      for (const mode of ["ask", "agent"] as const) {
        for (const selectedModelOverride of [
          undefined,
          "auto",
          "hackerai-pro",
        ] as const) {
          for (const selectedModel of [
            "model-deepseek-v4-flash-vision-pro",
            "model-deepseek-v4-flash-vision",
            "model-glm-5.3-flash",
            "model-grok-4.5",
          ]) {
            const modelKey = resolvePaidProAutoModel({
              ...base,
              subscription,
              selectedModelOverride,
              selectedModel,
            });
            expect(modelKey).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
            const options = buildProviderOptions(
              true,
              base.userId,
              modelKey,
              mode,
              {
                reasoningOverride: { enabled: false },
              },
            );
            expect(options.openrouter.reasoning).toEqual({
              enabled: true,
              effort: "high",
            });
            const posthog = client("control");
            expect(
              await evaluateFlashRouting({
                ...base,
                subscription,
                mode,
                selectedModel: modelKey,
                posthog: posthog as never,
              }),
            ).toBeUndefined();
            expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
            expect(posthog.evaluateFlags).not.toHaveBeenCalled();
          }
        }
      }
    },
  );
  it.each([
    { subscription: "free" as const },
    { userId: "" },
    { limitRescue: true },
    { modelPolicyActive: true },
    { selectedModelOverride: "hackerai-fast" as const },
    { selectedModelOverride: "hackerai-max" as const },
    { selectedModel: "model-glm-5.3" },
    { selectedModel: "model-inference-cyber" },
    { selectedModel: "model-deepseek-v4-pro-0813" },
  ])("preserves excluded requests %j", (overrides) => {
    const request = { ...base, ...overrides };
    expect(resolvePaidProAutoModel(request)).toBe(request.selectedModel);
  });
  it.each([null, client("test"), client("control")])(
    "never creates paid experiment assignments after closure",
    async (posthog) => {
      expect(
        await evaluateFlashRouting({ ...base, posthog: posthog as never }),
      ).toBeUndefined();
      expect(resolvePaidProAutoModel(base)).toBe(
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      );
      if (posthog) expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
    },
  );
  it("keeps snapshot through image tool results and compaction, with existing recovery", () => {
    expect(
      myProvider.languageModel(DEEPSEEK_FLASH_LATEST_MODEL_KEY).modelId,
    ).toBe(DEEPSEEK_1214_SLUG);
    expect(supportsMultimodalToolResults(DEEPSEEK_FLASH_LATEST_MODEL_KEY)).toBe(
      true,
    );
    expect(
      resolveAgentModelForImageToolResults(
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        "agent",
        true,
        "auto",
        false,
        true,
        "pro",
      ),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
    expect(
      resolveAgentModelAfterSummarization(
        DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        "agent",
        false,
      ),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
    expect(
      getRetryFallbackModel(DEEPSEEK_FLASH_LATEST_MODEL_KEY, "agent"),
    ).toBe("model-ergo-1.0-bedrock");
    expect(getFallbackSlugs(DEEPSEEK_FLASH_LATEST_MODEL_KEY, "agent")).toEqual(
      getFallbackSlugs(base.selectedModel, "agent"),
    );
    expect(
      resolveServedModelForCostAccounting({
        modelName: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        responseModel: "deepseek/deepseek-v4.1-flash-20261017",
      }),
    ).toBe(DEEPSEEK_FLASH_LEGACY_MODEL_KEY);
    expect(
      calculateRawTokenCost(1000000, "input", DEEPSEEK_FLASH_LATEST_MODEL_KEY),
    ).toEqual(calculateRawTokenCost(1000000, "input", base.selectedModel));
  });
  it.each([DEEPSEEK_1214_SLUG, DEEPSEEK_1214_CANONICAL_SLUG])(
    "bills a current Flash step served by %s at the canonical Flash rates under its own served key",
    (responseModel) => {
      const accountingModel = resolveServedModelForCostAccounting({
        modelName: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        responseModel,
      });
      expect(accountingModel).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
      expect(usesCanonicalTokenBilling(accountingModel)).toBe(true);
      for (const type of ["input", "output"] as const) {
        expect(calculateRawTokenCost(1_000_000, type, accountingModel)).toBe(
          calculateRawTokenCost(
            1_000_000,
            type,
            DEEPSEEK_FLASH_LATEST_MODEL_KEY,
          ),
        );
      }
    },
  );
});
