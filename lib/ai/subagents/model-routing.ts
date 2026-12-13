import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { supportsMultimodalToolResults } from "@/lib/ai/providers";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";
import type { SelectedModel, SubscriptionTier } from "@/types";

export const SUBAGENT_FREE_TEXT_MODEL = "agent-model-free";
export const SUBAGENT_PAID_TEXT_MODEL = "model-deepseek-v4-flash-vision-pro";
export const SUBAGENT_VISION_MODEL = "model-deepseek-v4-flash-vision";

export type SubagentTaskComplexity = "low" | "medium" | "high";

export const resolveSubagentTextModel = (
  subscription: SubscriptionTier,
): string =>
  subscription === "free" ? SUBAGENT_FREE_TEXT_MODEL : SUBAGENT_PAID_TEXT_MODEL;

const isMaxSubagentModel = (modelName?: string): boolean => {
  if (!modelName) return false;
  const normalized = modelName.toLowerCase();
  return (
    normalized === GROK_4_6_BEDROCK_MODEL_KEY ||
    normalized === MAX_ERGO_MODEL_KEY ||
    normalized === "fallback-agent-model" ||
    normalized.startsWith("model-grok-") ||
    normalized.startsWith("model-ergo-")
  );
};

const isLowComplexityMaxSubagent = (input: {
  parentModel?: string;
  parentSelectedModel?: SelectedModel;
  subscription: SubscriptionTier;
  complexity?: SubagentTaskComplexity;
}): boolean =>
  input.subscription !== "free" &&
  input.complexity === "low" &&
  (input.parentSelectedModel === "hackerai-max" ||
    isMaxSubagentModel(input.parentModel));

// Children inherit the parent's resolved model, except low-complexity children
// spawned from a paid Max run which route to the standard paid DeepSeek model.
// Rows reserved without a parent model fall back to the subscription route.
export const resolveInitialSubagentModel = (input: {
  parentModel?: string;
  parentSelectedModel?: SelectedModel;
  subscription: SubscriptionTier;
  complexity?: SubagentTaskComplexity;
}): string => {
  if (input.subscription === "free") {
    return input.parentModel ?? SUBAGENT_FREE_TEXT_MODEL;
  }
  if (isLowComplexityMaxSubagent(input)) {
    return SUBAGENT_PAID_TEXT_MODEL;
  }
  return input.parentModel ?? SUBAGENT_PAID_TEXT_MODEL;
};

// Forward the parent's tier selector (e.g. Fast/Pro/Auto/Max) so child provider
// options preserve the intended reasoning policy, except when a low-complexity
// Max child is downgraded to the standard paid DeepSeek route.
export const resolveInitialSubagentModelOverride = (input: {
  parentModel?: string;
  parentSelectedModel?: SelectedModel;
  subscription: SubscriptionTier;
  complexity?: SubagentTaskComplexity;
}): SelectedModel | undefined => {
  if (input.subscription === "free") return undefined;
  if (isLowComplexityMaxSubagent(input)) return undefined;
  return input.parentSelectedModel;
};

export const resolveSubagentTriggerPriority = (input: {
  capabilities: readonly string[];
  complexity: "low" | "medium" | "high";
  expectedDurationMinutes: number;
  outputKind: string;
}): number => {
  if (
    input.capabilities.includes("browser_qa") ||
    input.outputKind === "qa_report"
  ) {
    return 10;
  }
  if (input.complexity === "high" || input.expectedDurationMinutes >= 10) {
    return 5;
  }
  return 0;
};

// Promote one-way to the vision route only when the current model cannot read
// image tool results.
export const resolveSubagentModelForImageToolResults = (
  currentModel: string,
  hasImageToolResults: boolean,
): string =>
  hasImageToolResults && !supportsMultimodalToolResults(currentModel)
    ? SUBAGENT_VISION_MODEL
    : currentModel;
