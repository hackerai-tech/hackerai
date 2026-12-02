import { getPostHogFeatureFlagForUser } from "@/lib/posthog/server";
import type { SubscriptionTier } from "@/types";

import { SCHEDULES_FLAG } from "./recurrence";
export async function canUseSchedules(
  userId: string,
  subscription: SubscriptionTier,
) {
  if (subscription === "free") return false;
  return getPostHogFeatureFlagForUser(SCHEDULES_FLAG, userId);
}

const AGENT_CHECK_TIMEOUT_MS = 2_000;

/**
 * For Agent runs: a slow or failed check counts as unavailable, so a flag or
 * entitlement outage hides the schedule tool instead of delaying or failing
 * the run. The tier may be a pending lookup of the user's current plan.
 */
export async function canAgentUseSchedules(
  userId: string,
  subscription:
    SubscriptionTier | undefined | Promise<SubscriptionTier | undefined>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        (async () => {
          const tier = await subscription;
          return tier ? canUseSchedules(userId, tier) : false;
        })(),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), AGENT_CHECK_TIMEOUT_MS);
        }),
      ])) === true
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
