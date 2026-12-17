import type { UIMessage } from "ai";
import { extraUsagePointsToDollars } from "@/convex/lib/extraUsagePricing";
import { getAgentContextPolicy } from "@/lib/ai/agent-context-budget";
import { resolvePaidProAutoModel } from "@/lib/ai/paid-model-routing";
import { estimatePreflightInputTokens } from "@/lib/api/chat-stream-helpers";
import {
  getExtraUsageBalance,
  getTeamExtraUsageState,
} from "@/lib/extra-usage";
import { selectModel } from "@/lib/chat/chat-processor";
import { getMessagesByChatId, getUserCustomization } from "@/lib/db/actions";
import {
  billableCostDollarsToPoints,
  calculateTokenCost,
  checkRateLimitCapacity,
  isHandledUserRateLimitError,
} from "@/lib/rate-limit";
import { includedPointsToExtraUsagePoints } from "@/lib/rate-limit/usage-pricing";
import type { SelectedModel, SubscriptionTier } from "@/types";
import { SCHEDULED_RUN_CAP_DOLLARS } from "./agent-run";

// Read enabled status and credit together. A missing balance response is a
// service failure, not evidence that the user has run out of credit.
async function availableExtraDollars(
  userId: string,
  subscription: SubscriptionTier,
  organizationId?: string,
) {
  if (subscription === "team" && !organizationId) return 0;
  const state =
    subscription === "team" && organizationId
      ? await getTeamExtraUsageState(organizationId, userId)
      : await getExtraUsageBalance(userId);
  if (!state) throw new Error("Unable to verify scheduled Agent usage");
  if (!state.enabled || ("memberDisabled" in state && state.memberDisabled))
    return 0;
  return Math.min(
    state.monthlyRemainingDollars ?? Infinity,
    state.autoReloadEnabled ? Infinity : state.balanceDollars,
  );
}

/**
 * No reservation, debit or auto-reload here. The worker still authorizes the
 * actual model and input atomically, including any intervening usage.
 */
export async function canFundScheduledInput({
  userId,
  subscription,
  organizationId,
  chatId,
  userMessage,
  selectedModelOverride,
}: {
  userId: string;
  subscription: SubscriptionTier;
  organizationId?: string;
  chatId: string;
  userMessage: UIMessage;
  selectedModelOverride?: SelectedModel;
}): Promise<boolean> {
  if (subscription === "free") return false;
  let included = 0;
  try {
    const capacity = await checkRateLimitCapacity(
      userId,
      "agent",
      subscription,
      undefined,
      undefined,
      organizationId,
    );
    included = capacity.remaining;
  } catch (error) {
    if (
      !isHandledUserRateLimitError(error) ||
      error.metadata?.capReason !== "monthly_exhausted"
    )
      throw error;
  }

  // Avoid fetching history twice for well-funded runs. The cap is a fast
  // path only: a smaller balance can still pay for the actual input.
  if (included >= billableCostDollarsToPoints(SCHEDULED_RUN_CAP_DOLLARS))
    return true;

  const readExtra = () =>
    availableExtraDollars(userId, subscription, organizationId);
  const fallback = included === 0 ? await readExtra() : undefined;
  if (fallback === 0) return false;
  if (fallback === Infinity) return true;

  // A positive balance can still be too small for a long-running chat.
  // Project the pending message with the worker's history and pricing rules.
  const mode = "agent";
  const [userCustomization, { truncatedMessages }] = await Promise.all([
    getUserCustomization({ userId }),
    getMessagesByChatId({
      userId,
      chatId,
      subscription,
      mode,
      newMessages: [userMessage],
      agentContextPolicy: getAgentContextPolicy({
        subscription,
        mode,
        selectedModelOverride,
      }),
    }),
  ]);
  const selectedModel = resolvePaidProAutoModel({
    userId,
    subscription,
    selectedModelOverride,
    selectedModel: selectModel(mode, subscription, selectedModelOverride),
  });
  const tokens = await estimatePreflightInputTokens({
    mode,
    userId,
    subscription,
    selectedModel,
    selectedModelOverride,
    userCustomization,
    truncatedMessages,
  });
  const shortfall =
    calculateTokenCost(tokens, "input", selectedModel) - included;
  if (shortfall <= 0) return true;
  const needed = extraUsagePointsToDollars(
    includedPointsToExtraUsagePoints(shortfall),
  );
  return needed <= (fallback ?? (await readExtra()));
}
