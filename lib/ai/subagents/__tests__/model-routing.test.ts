import { describe, expect, it } from "@jest/globals";
import { myProvider, supportsMultimodalToolResults } from "@/lib/ai/providers";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { calculateRawModelUsageCostDollars } from "@/lib/rate-limit/token-bucket";

import {
  resolveSubagentModelForImageToolResults,
  resolveInitialSubagentModel,
  resolveInitialSubagentModelOverride,
  resolveSubagentTextModel,
  resolveSubagentTriggerPriority,
  SUBAGENT_FREE_TEXT_MODEL,
  SUBAGENT_PAID_TEXT_MODEL,
  SUBAGENT_VISION_MODEL,
} from "../model-routing";

describe("subagent model routing", () => {
  it("inherits the parent's selected model for medium and high complexity tasks", () => {
    for (const parentModel of [
      "model-grok-4.6",
      "model-grok-4.6-bedrock",
      "model-ergo-1.0",
      "model-ergo-1.0-bedrock",
      "agent-model-free",
    ]) {
      expect(
        resolveInitialSubagentModel({
          parentModel,
          subscription: "pro",
          complexity: "medium",
        }),
      ).toBe(parentModel);
      expect(
        resolveInitialSubagentModel({
          parentModel,
          parentSelectedModel: "hackerai-max",
          subscription: "ultra",
          complexity: "high",
        }),
      ).toBe(parentModel);
    }
  });

  it("routes low-complexity paid Max children to the standard paid DeepSeek route instead of Grok/Ergo", () => {
    for (const parentModel of [
      "model-grok-4.6",
      "model-grok-4.6-bedrock",
      "model-ergo-1.0",
      "model-ergo-1.0-bedrock",
    ]) {
      expect(
        resolveInitialSubagentModel({
          parentModel,
          parentSelectedModel: "hackerai-max",
          subscription: "ultra",
          complexity: "low",
        }),
      ).toBe(SUBAGENT_PAID_TEXT_MODEL);
      expect(
        resolveInitialSubagentModelOverride({
          parentModel,
          parentSelectedModel: "hackerai-max",
          subscription: "ultra",
          complexity: "low",
        }),
      ).toBeUndefined();
    }
    // Also downgrades when only the parent model indicates Max.
    expect(
      resolveInitialSubagentModel({
        parentModel: "model-grok-4.6-bedrock",
        subscription: "pro",
        complexity: "low",
      }),
    ).toBe(SUBAGENT_PAID_TEXT_MODEL);
  });

  it("preserves parent tier overrides for Fast, Pro, Auto, and non-low Max children", () => {
    expect(
      resolveInitialSubagentModel({
        parentModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        parentSelectedModel: "hackerai-fast",
        subscription: "pro",
        complexity: "low",
      }),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
    expect(
      resolveInitialSubagentModelOverride({
        parentModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        parentSelectedModel: "hackerai-fast",
        subscription: "pro",
        complexity: "low",
      }),
    ).toBe("hackerai-fast");
    expect(
      resolveInitialSubagentModelOverride({
        parentModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        parentSelectedModel: "hackerai-pro",
        subscription: "pro",
        complexity: "medium",
      }),
    ).toBe("hackerai-pro");
    expect(
      resolveInitialSubagentModelOverride({
        parentModel: SUBAGENT_PAID_TEXT_MODEL,
        parentSelectedModel: "auto",
        subscription: "pro",
        complexity: "low",
      }),
    ).toBe("auto");
    expect(
      resolveInitialSubagentModelOverride({
        parentModel: "model-grok-4.6-bedrock",
        parentSelectedModel: "hackerai-max",
        subscription: "ultra",
        complexity: "medium",
      }),
    ).toBe("hackerai-max");
    expect(
      resolveInitialSubagentModelOverride({
        parentModel: SUBAGENT_FREE_TEXT_MODEL,
        parentSelectedModel: "auto",
        subscription: "free",
        complexity: "low",
      }),
    ).toBeUndefined();
  });

  it("falls back to the subscription route without a parent model", () => {
    expect(resolveInitialSubagentModel({ subscription: "free" })).toBe(
      SUBAGENT_FREE_TEXT_MODEL,
    );
    expect(resolveInitialSubagentModel({ subscription: "pro" })).toBe(
      SUBAGENT_PAID_TEXT_MODEL,
    );
    expect(resolveSubagentTextModel("pro")).toBe(SUBAGENT_PAID_TEXT_MODEL);
  });

  it("executes the paid fallback on V4.1 with matching cached-token pricing", () => {
    const model = resolveSubagentTextModel("pro");
    expect(myProvider.languageModel(model).modelId).toBe(
      "deepseek/deepseek-v4.1-flash-1214",
    );
    expect(
      calculateRawModelUsageCostDollars({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 500_000,
        modelName: model,
      }),
    ).toBeCloseTo(1.353);
  });

  it("prioritizes browser QA and longer complex children", () => {
    expect(
      resolveSubagentTriggerPriority({
        capabilities: ["browser_qa"],
        complexity: "medium",
        expectedDurationMinutes: 5,
        outputKind: "qa_report",
        subscription: "free",
      }),
    ).toBe(10);
    expect(
      resolveSubagentTriggerPriority({
        capabilities: ["code_read"],
        complexity: "high",
        expectedDurationMinutes: 10,
        outputKind: "answer",
        subscription: "free",
      }),
    ).toBe(5);
    expect(
      resolveSubagentTriggerPriority({
        capabilities: ["web_research"],
        complexity: "low",
        expectedDurationMinutes: 3,
        outputKind: "research_notes",
      }),
    ).toBe(0);
  });

  it("promotes a text-only model to vision when an image tool result appears", () => {
    expect(resolveSubagentModelForImageToolResults("model-glm-5.3", true)).toBe(
      SUBAGENT_VISION_MODEL,
    );
  });

  it("keeps a selected multimodal model for image tool results", () => {
    for (const model of [
      SUBAGENT_FREE_TEXT_MODEL,
      SUBAGENT_PAID_TEXT_MODEL,
      "model-grok-4.6",
    ]) {
      expect(supportsMultimodalToolResults(model)).toBe(true);
      expect(resolveSubagentModelForImageToolResults(model, true)).toBe(model);
    }
  });

  it("keeps the vision route sticky for later text-only steps", () => {
    expect(
      resolveSubagentModelForImageToolResults(SUBAGENT_VISION_MODEL, false),
    ).toBe(SUBAGENT_VISION_MODEL);
  });
});
