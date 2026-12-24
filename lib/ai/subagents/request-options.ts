import { createOpenRouterCacheSessionId } from "@/lib/ai/openrouter-cache-session";
import { buildProviderOptions } from "@/lib/api/chat-stream-helpers";
import type { SelectedModel, SubscriptionTier } from "@/types";
import {
  SUBAGENT_RESULT_DEADLINE_SECONDS,
  SUBAGENT_STEP_REMINDER_REMAINING,
  type SubagentProfile,
} from "./contracts";

export function buildSubagentProviderOptions({
  userId,
  subagentId,
  modelName,
  requestedModelSlug,
  subscription,
  selectedModelOverride,
}: {
  userId: string;
  subagentId: string;
  modelName: string;
  requestedModelSlug: string;
  subscription: SubscriptionTier;
  selectedModelOverride?: SelectedModel;
}) {
  return buildProviderOptions(true, userId, modelName, "agent", {
    requestedModelSlug,
    subscription,
    selectedModelOverride,
    isPaidAutoAgentRequest:
      subscription !== "free" && selectedModelOverride === "auto",
    cacheSessionId: createOpenRouterCacheSessionId({
      chatId: subagentId,
      mode: "subagent",
      requestedModelSlug,
    }),
  });
}

/** Runs usually exhaust their steps long before the time deadline above. */
export function getSubagentStepReminder({
  profile,
  remainingSteps,
  stepReminderSent,
}: {
  profile: SubagentProfile;
  remainingSteps: number;
  stepReminderSent: boolean;
}): string | undefined {
  if (stepReminderSent || remainingSteps > SUBAGENT_STEP_REMINDER_REMAINING) {
    return undefined;
  }
  return `Exploration steps remaining, including this one: ${remainingSteps}. Finish the check in progress, then submit the best supported structured result. Use ${
    profile === "security_validation"
      ? "an inconclusive verdict"
      : "a partial or blocked status"
  } when the work is incomplete.`;
}

export function getSubagentDeadlineReminder({
  profile,
  activeElapsedMs,
  deadlineReminderSent,
  deadlineSeconds = SUBAGENT_RESULT_DEADLINE_SECONDS,
}: {
  profile: SubagentProfile;
  activeElapsedMs: number;
  deadlineReminderSent: boolean;
  deadlineSeconds?: number;
}): string | undefined {
  if (deadlineReminderSent || activeElapsedMs < deadlineSeconds * 1_000) {
    return undefined;
  }
  return profile === "security_task"
    ? "Runtime deadline approaching. Stop further exploration and submit the best supported structured result now. Use a partial or blocked status when the investigation is incomplete."
    : "Runtime deadline approaching. Stop further exploration and submit the best supported structured result now. Use an inconclusive verdict when the validation is incomplete.";
}
