import {
  getPostHogFeatureFlagForUser,
  getPostHogFeatureFlagVariantForUser,
} from "@/lib/posthog/server";
import { isFindingRetestsEnabled } from "@/lib/findings/retest-policy";
import type { SubscriptionTier } from "@/types";

import { SCHEDULES_FLAG } from "./recurrence";
import {
  RETEST_REMINDERS_FLAG,
  RETEST_REMINDERS_TEST_VARIANT,
} from "./retest-reminder";
export async function canUseSchedules(
  userId: string,
  subscription: SubscriptionTier,
) {
  if (subscription === "free") return false;
  return getPostHogFeatureFlagForUser(SCHEDULES_FLAG, userId);
}

const RETEST_REMINDERS_TIMEOUT_MS = 1_000;

/**
 * The "Retest this finding later" experiment: paid users who can use
 * schedules and Agent retests, in the test arm. PostHog assigns the arm by
 * user, so it is stable. Fail closed: a slow or failed check hides the
 * actions and skips due reminders, which is also the rollback path. The arm
 * is read without an exposure event; the browser records exposure when the
 * actions are shown.
 */
export async function canUseRetestReminders(
  userId: string,
  subscription: SubscriptionTier,
): Promise<boolean> {
  if (subscription === "free") return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([
        canUseSchedules(userId, subscription),
        isFindingRetestsEnabled(userId),
        getPostHogFeatureFlagVariantForUser(RETEST_REMINDERS_FLAG, userId, {
          sendFeatureFlagEvents: false,
        }),
      ]).then(
        ([schedules, retests, variant]) =>
          schedules && retests && variant === RETEST_REMINDERS_TEST_VARIANT,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), RETEST_REMINDERS_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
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
