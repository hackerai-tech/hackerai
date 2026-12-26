import { FINDING_INDEPENDENT_CHECK_FLAG } from "@/lib/ai/subagents/finding-validation-gate";
import type { SubscriptionTier } from "@/types/chat";
import { isFindingFeatureEnabled } from "./feature-flag";

export { FINDING_INDEPENDENT_CHECK_FLAG };

/** Fail closed: an unavailable or slow evaluation starts no check. */
export async function isFindingIndependentCheckEnabled(
  userId: string,
): Promise<boolean> {
  return isFindingFeatureEnabled(FINDING_INDEPENDENT_CHECK_FLAG, userId);
}

/** Everything a user sees about checks: paid accounts with the rollout on. */
export const canUseFindingChecks = async (
  userId: string,
  subscription: SubscriptionTier,
): Promise<boolean> =>
  subscription !== "free" && (await isFindingIndependentCheckEnabled(userId));
