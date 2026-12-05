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
  isRetestReminderArm,
  type RetestReminderArm,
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
 * The user's arm in the "Retest this finding later" experiment, or null when
 * they are not in it. Eligible users are paid users who can use schedules and
 * Agent retests; PostHog assigns the arm by user, so it is stable. Fail
 * closed: a slow or failed check counts as not in the experiment. The arm is
 * read without an exposure event; the browser records exposure when an
 * eligible user opens a finding's Retests tab.
 */
export async function getRetestReminderArm(
  userId: string,
  subscription: SubscriptionTier,
): Promise<RetestReminderArm | null> {
  if (subscription === "free") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([
        canUseSchedules(userId, subscription),
        isFindingRetestsEnabled(userId),
        getPostHogFeatureFlagVariantForUser(RETEST_REMINDERS_FLAG, userId, {
          sendFeatureFlagEvents: false,
        }),
      ]).then(([schedules, retests, variant]) =>
        schedules && retests && isRetestReminderArm(variant) ? variant : null,
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RETEST_REMINDERS_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether reminders are on for this user: the test arm only. With the flag
 * off nobody can save, run or send a reminder, which is the rollback path.
 */
export async function canUseRetestReminders(
  userId: string,
  subscription: SubscriptionTier,
): Promise<boolean> {
  return (
    (await getRetestReminderArm(userId, subscription)) ===
    RETEST_REMINDERS_TEST_VARIANT
  );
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
