import {
  getPostHogBooleanFlagDecisionForUser,
  getPostHogFeatureFlagVariantForUser,
} from "@/lib/posthog/server";
import { isFindingRetestsEnabled } from "@/lib/findings/retest-policy";
import type { SubscriptionTier } from "@/types";

import { SCHEDULED_AGENT_RUNS_FLAG } from "./agent-run";
import {
  RETEST_REMINDERS_FLAG,
  RETEST_REMINDERS_TEST_VARIANT,
  isRetestReminderArm,
  type RetestReminderArm,
} from "./retest-reminder";
/** Schedules are available on every paid plan. */
export function canUseSchedules(subscription: SubscriptionTier): boolean {
  return subscription !== "free";
}

const RETEST_REMINDERS_TIMEOUT_MS = 1_000;
const AGENT_RUNS_TIMEOUT_MS = 1_000;

/**
 * Whether schedules may start Agent runs for this user. Checked when one is
 * saved and again before every run, so turning the flag off stops them. A
 * slow or failed check counts as off.
 */
export async function canUseScheduledAgentRuns(
  userId: string,
  subscription: SubscriptionTier,
): Promise<boolean> {
  if (!canUseSchedules(subscription)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getPostHogBooleanFlagDecisionForUser(
        SCHEDULED_AGENT_RUNS_FLAG,
        userId,
      ).then((enabled) => enabled === true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), AGENT_RUNS_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The user's arm in the "Retest this finding later" experiment, or null when
 * they are not in it. Eligible users are paid users with Agent retests;
 * PostHog assigns the arm by user, so it is stable. Fail
 * closed: a slow or failed check counts as not in the experiment. The arm is
 * read without an exposure event; the browser records exposure when an
 * eligible user opens a finding's Retests tab.
 */
export async function getRetestReminderArm(
  userId: string,
  subscription: SubscriptionTier,
): Promise<RetestReminderArm | null> {
  if (!canUseSchedules(subscription)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all([
        isFindingRetestsEnabled(userId),
        getPostHogFeatureFlagVariantForUser(RETEST_REMINDERS_FLAG, userId, {
          sendFeatureFlagEvents: false,
        }),
      ]).then(([retests, variant]) =>
        retests && isRetestReminderArm(variant) ? variant : null,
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

const PLAN_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * For Agent tool calls, which check the user's current plan rather than the
 * tier the run started with. Null denies access but lets the caller suggest
 * retrying a failed or slow lookup without claiming the plan is ineligible.
 */
export async function canAgentUseSchedules(
  currentPlan: Promise<SubscriptionTier | undefined>,
): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tier = await Promise.race([
      currentPlan,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PLAN_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return tier === undefined ? null : canUseSchedules(tier);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
