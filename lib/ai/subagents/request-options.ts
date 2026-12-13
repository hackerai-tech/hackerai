import { createOpenRouterCacheSessionId } from "@/lib/ai/openrouter-cache-session";
import { buildProviderOptions } from "@/lib/api/chat-stream-helpers";
import type { SelectedModel, SubscriptionTier } from "@/types";
import {
  SUBAGENT_RESULT_DEADLINE_SECONDS,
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
