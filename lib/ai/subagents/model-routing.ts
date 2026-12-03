import { supportsMultimodalToolResults } from "@/lib/ai/providers";
import type { SubscriptionTier } from "@/types";

export const SUBAGENT_FREE_TEXT_MODEL = "agent-model-free";
export const SUBAGENT_PAID_TEXT_MODEL = "model-deepseek-v4-flash-vision-pro";
export const SUBAGENT_VISION_MODEL = "model-deepseek-v4-flash-vision";

export const resolveSubagentTextModel = (
  subscription: SubscriptionTier,
): string =>
  subscription === "free" ? SUBAGENT_FREE_TEXT_MODEL : SUBAGENT_PAID_TEXT_MODEL;

// Children run on the parent's resolved model so delegation honors the user's
// model choice. Rows reserved without one fall back to the subscription route.
export const resolveInitialSubagentModel = (input: {
  parentModel?: string;
  subscription: SubscriptionTier;
}): string => input.parentModel ?? resolveSubagentTextModel(input.subscription);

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
