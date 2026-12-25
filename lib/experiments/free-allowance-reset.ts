import type { PostHog } from "posthog-node";
import { v5 as uuidv5 } from "uuid";
import { ChatSDKError } from "@/lib/errors";
import type { AnalyticsAccountCohort } from "@/lib/analytics/account-cohort";
import {
  FREE_MONTHLY_COST_LIMIT_USD_DEFAULT,
  getFreeMonthlyCostLimitDollars,
  type FreeLimitPolicy,
} from "@/lib/rate-limit/free-config";
import {
  FREE_ALLOWANCE_WEEK_MS,
  getFreeIntroAllowancePolicy,
  getFreeRecurringWeeklyAllowancePolicy,
  getFreeWeeklyAllowanceWindow,
  isWithinFreeIntroAllowance,
  type FreeAllowancePolicy,
} from "@/lib/rate-limit/free-allowance-period";
import {
  claimFreeAllowanceSubjectOwner,
  claimFreeRecurringWeeklyOwner,
  extendFreeIntroLedger,
  type FreeAllowanceSubjectOwner,
  type FreeRecurringWeeklyClaim,
  type FreeRecurringWeeklyOwner,
} from "@/lib/rate-limit/free-monthly-cost";
import type { ChatMode, SubscriptionTier } from "@/types";

export const FREE_CAPPED_REFILL_KEY = "free_capped_refill_v1";
export const FREE_CAPPED_REFILL_EXPOSURE_EVENT = "free_capped_refill_exposed";
/**
 * Boolean rollout of the recurring weekly allowance for every default-policy
 * Free quota owner, existing and new. It takes precedence over the capped
 * refill; off, unavailable or not boolean keeps the capped refill or monthly.
 * The replaced weekly experiment (free_weekly_allowance_reset_v1) is never
 * read again.
 */
export const FREE_RECURRING_WEEKLY_KEY = "free_recurring_weekly_v1";
export const FREE_RECURRING_WEEKLY_EXPOSURE_EVENT =
  "free_recurring_weekly_exposed";

export type FreeAllowanceResetVariant = "control" | "test";

/**
 * Resolved once per request from authenticated web inputs and carried
 * unchanged in the Agent payload, so retries and every gate in a run use the
 * same arm. Absent (including old payloads) means the monthly allowance and no
 * exposure.
 *
 * Version 2 is the capped-refill experiment. Version 1 is the replaced weekly
 * experiment: nothing produces it any more, but an Agent run queued with it
 * keeps its weekly window and records no exposure. Workers deployed before
 * version 2 reject it and run the monthly allowance, which reads the same
 * month buckets the capped refill charges.
 */
export type FreeCappedRefillAssignment = {
  version: 1 | 2;
  variant: FreeAllowanceResetVariant;
  /** The quota subject owner's WorkOS creation instant. */
  anchorMs: number;
  /**
   * Set when another account owns the shared quota subject: this account
   * follows the owner's arm and signup and is not a randomized unit, so it
   * records no exposure.
   */
  followsSubjectOwner?: true;
};

/**
 * Version 3 is the recurring weekly rollout. It carries only the subject
 * owner's signup: each request, and each Agent run at its creation time
 * (stable across retries), derives its own frozen window, so a payload
 * reused by a goal successor or queued follow-up never inherits a stale
 * week. Workers deployed before version 3 reject it and run the monthly
 * allowance, which still counts every weekly cost.
 */
export type FreeRecurringWeeklyAssignment = {
  version: 3;
  anchorMs: number;
  /** Another account owns the subject: no exposure for this account. */
  followsSubjectOwner?: true;
};

export type FreeAllowanceResetAssignment =
  FreeCappedRefillAssignment | FreeRecurringWeeklyAssignment;

const isVariant = (value: unknown): value is FreeAllowanceResetVariant =>
  value === "control" || value === "test";

export function parseFreeAllowanceResetAssignment(
  value: unknown,
): FreeAllowanceResetAssignment | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { version, variant, anchorMs, followsSubjectOwner } = value as Record<
    string,
    unknown
  >;
  if (version === 3) {
    if (
      !Number.isSafeInteger(anchorMs) ||
      (anchorMs as number) <= 0 ||
      (followsSubjectOwner !== undefined && followsSubjectOwner !== true)
    ) {
      return undefined;
    }
    return {
      version,
      anchorMs: anchorMs as number,
      ...(followsSubjectOwner ? { followsSubjectOwner } : {}),
    };
  }
  if (
    (version !== 1 && version !== 2) ||
    !isVariant(variant) ||
    !Number.isSafeInteger(anchorMs) ||
    (anchorMs as number) <= 0 ||
    (followsSubjectOwner !== undefined && followsSubjectOwner !== true)
  ) {
    return undefined;
  }
  return {
    version,
    variant,
    anchorMs: anchorMs as number,
    ...(followsSubjectOwner ? { followsSubjectOwner } : {}),
  };
}

/**
 * The policy at `nowMs`: the recurring weekly window containing `windowAtMs`
 * (an Agent run's creation, so retries keep their week), or the capped-refill
 * test arm's stage through day 30, then the monthly allowance. Control and
 * absent assignments stay monthly.
 */
export function freeAllowancePolicyForAssignment(
  assignment: FreeAllowanceResetAssignment | undefined,
  nowMs = Date.now(),
  windowAtMs = nowMs,
): FreeAllowancePolicy | undefined {
  if (assignment?.version === 3) {
    return getFreeRecurringWeeklyAllowancePolicy(
      assignment.anchorMs,
      windowAtMs,
    );
  }
  if (assignment?.variant !== "test") return undefined;
  return assignment.version === 1
    ? getFreeWeeklyAllowanceWindow(assignment.anchorMs, nowMs)
    : getFreeIntroAllowancePolicy(assignment.anchorMs, nowMs);
}

const STRICT_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/;

/** The variant payload must name a signup cutoff; otherwise nobody enrolls. */
function parseSignupCutoffMs(payload: unknown): number | undefined {
  let config: unknown = payload;
  if (typeof payload === "string") {
    try {
      config = JSON.parse(payload);
    } catch {
      return undefined;
    }
  }
  if (!config || typeof config !== "object") return undefined;
  const { version, signupCutoff } = config as Record<string, unknown>;
  if (
    version !== 1 ||
    typeof signupCutoff !== "string" ||
    !STRICT_UTC_INSTANT.test(signupCutoff)
  ) {
    return undefined;
  }
  const cutoffMs = Date.parse(signupCutoff);
  return Number.isFinite(cutoffMs) &&
    new Date(cutoffMs).toISOString() === signupCutoff
    ? cutoffMs
    : undefined;
}

// Canonical Gmail v2 subjects can be shared by alias accounts, including
// accounts created before the experiment cutoff, so even those must follow an
// enrolled owner. Any other subject is shared only with an account that
// reuses the same email after deletion, which is created after the cutoff.
const SHAREABLE_GMAIL_SUBJECT_PREFIX = "free_quota:v2:";

/** Production excludes internal/QA accounts; Preview targets them explicitly. */
const isProductionRuntime = (): boolean =>
  process.env.VERCEL_ENV
    ? process.env.VERCEL_ENV === "production"
    : process.env.NODE_ENV === "production";

export type FreeAllowanceResetInput = {
  posthog: Pick<PostHog, "getFeatureFlagResult"> | null;
  userId: string;
  /**
   * Paid and Team members are excluded by tier. A WorkOS organization alone is
   * not a Team signal: /api/subscribe creates one when a Free user starts
   * checkout, and enrolled users must keep their arm if they do not pay.
   */
  subscription: SubscriptionTier;
  /** The subject every Free cost cap for this account is charged to. */
  freeUsageSubject: string;
  /** From the verified AuthKit session user, never the request body. */
  accountCreatedAt: unknown;
  analyticsAccountCohort?: AnalyticsAccountCohort;
  /** Any restricted Free policy keeps the existing monthly allowance. */
  freeLimits?: FreeLimitPolicy;
};

/** "off" is PostHog's conclusive result for an account outside the rollout. */
type FlagEvaluation =
  | { state: "on"; variant: FreeAllowanceResetVariant; cutoffMs: number }
  | { state: "off" }
  | { state: "unavailable" };

type ResolveDependencies = {
  claimSubject: (
    subject: string,
    candidate: FreeAllowanceSubjectOwner | null,
  ) => Promise<FreeAllowanceSubjectOwner | null>;
  extendLedger: (subject: string, anchorMs: number) => Promise<void>;
  claimRecurringWeekly: (
    subject: string,
    expected: FreeRecurringWeeklyOwner | null,
  ) => Promise<FreeRecurringWeeklyClaim>;
  isProduction: () => boolean;
};

type ResolveContext = {
  input: FreeAllowanceResetInput;
  posthog: Pick<PostHog, "getFeatureFlagResult">;
  createdMs: number;
  dependencies: ResolveDependencies;
};

const flagOptions = {
  sendFeatureFlagEvents: false,
  personProperties: { subscription: "free", subscription_tier: "free" },
};

/**
 * The recurring weekly window for this subject if its owner's flag is on.
 * The owner is the subject's recorded weekly owner, else its capped-refill or
 * legacy weekly owner, else this account; the owner's own evaluation decides
 * for every account sharing the subject, so a staggered rollout never splits
 * one ledger. The claim reads prior spending and any existing capped
 * entitlement atomically, without enrolling anyone in the old experiment.
 */
async function resolveRecurringWeekly({
  input,
  posthog,
  createdMs,
  dependencies,
}: ResolveContext): Promise<FreeRecurringWeeklyAssignment | undefined> {
  const isOn = async (distinctId: string): Promise<boolean> => {
    const result = await posthog.getFeatureFlagResult(
      FREE_RECURRING_WEEKLY_KEY,
      distinctId,
      flagOptions,
    );
    // Boolean only: a multivariate result is a misconfiguration, not "on".
    return result?.enabled === true && result.variant === undefined;
  };
  const subject = input.freeUsageSubject;
  const read = await dependencies.claimRecurringWeekly(subject, null);
  let owner: FreeRecurringWeeklyOwner;
  if (read.status === "owner") {
    if (!(await isOn(read.owner.userId))) return undefined;
    owner = read.owner;
  } else {
    const expected =
      read.status === "seed"
        ? read.owner
        : { userId: input.userId, anchorMs: createdMs };
    if (!(await isOn(expected.userId))) return undefined;
    const claim = await dependencies.claimRecurringWeekly(subject, expected);
    if (claim.status === "claimed") {
      owner = claim.owner;
    } else if (
      claim.status === "owner" &&
      (claim.owner.userId === expected.userId ||
        (await isOn(claim.owner.userId)))
    ) {
      // Another account claimed first; its record is authoritative.
      owner = claim.owner;
    } else {
      // A seed owner appeared concurrently; the next request re-decides.
      return undefined;
    }
  }
  return {
    version: 3,
    anchorMs: owner.anchorMs,
    ...(owner.userId !== input.userId
      ? { followsSubjectOwner: true as const }
      : {}),
  };
}

/**
 * Assign an eligible Free account without recording exposure. The recurring
 * weekly rollout comes first (see resolveRecurringWeekly); otherwise the
 * capped-refill experiment below applies. Its arm belongs
 * to the quota subject: the first account created on or after the cutoff that
 * uses it claims it with its own variant and signup time, and every account
 * sharing the subject follows that record. The owner's own flag evaluation
 * decides whether the subject is in the experiment, so aliases outside the
 * rollout follow it and turning the flag off returns everyone to monthly.
 * Ineligible accounts, flag or payload failures, unknown variants, unenrolled
 * subjects (including weekly-experiment subjects) and unconfirmed ownership
 * all return undefined: the unchanged monthly allowance.
 */
export async function resolveFreeAllowanceResetAssignment(
  input: FreeAllowanceResetInput,
  dependencies: ResolveDependencies = {
    claimSubject: claimFreeAllowanceSubjectOwner,
    extendLedger: extendFreeIntroLedger,
    claimRecurringWeekly: claimFreeRecurringWeeklyOwner,
    isProduction: isProductionRuntime,
  },
): Promise<FreeAllowanceResetAssignment | undefined> {
  try {
    const { posthog } = input;
    const createdMs =
      typeof input.accountCreatedAt === "string"
        ? Date.parse(input.accountCreatedAt)
        : NaN;
    if (
      !posthog ||
      !input.userId ||
      input.subscription !== "free" ||
      input.freeLimits ||
      getFreeMonthlyCostLimitDollars() !==
        FREE_MONTHLY_COST_LIMIT_USD_DEFAULT ||
      !Number.isSafeInteger(createdMs) ||
      createdMs <= 0 ||
      (dependencies.isProduction() &&
        input.analyticsAccountCohort !== "non_internal")
    ) {
      return undefined;
    }

    const context = { input, posthog, createdMs, dependencies };
    try {
      const weekly = await resolveRecurringWeekly(context);
      if (weekly) return weekly;
    } catch {
      // A weekly ledger or flag failure keeps the capped refill or monthly.
    }
    return await resolveCappedRefill(context);
  } catch {
    // Assignment availability must never change the baseline allowance.
    return undefined;
  }
}

/** The capped-refill experiment, unchanged while the weekly flag is off. */
async function resolveCappedRefill({
  input,
  posthog,
  createdMs,
  dependencies,
}: ResolveContext): Promise<FreeAllowanceResetAssignment | undefined> {
  try {
    const evaluate = async (distinctId: string): Promise<FlagEvaluation> => {
      const result = await posthog.getFeatureFlagResult(
        FREE_CAPPED_REFILL_KEY,
        distinctId,
        flagOptions,
      );
      if (!result) return { state: "unavailable" };
      if (result.enabled === false) return { state: "off" };
      if (!isVariant(result.variant)) return { state: "unavailable" };
      // A missing or invalid cutoff turns the experiment off for everyone.
      const cutoffMs = parseSignupCutoffMs(result.payload);
      return cutoffMs === undefined
        ? { state: "unavailable" }
        : { state: "on", variant: result.variant, cutoffMs };
    };

    const own = await evaluate(input.userId);
    let owner: FreeAllowanceSubjectOwner | null;
    if (own.state === "on") {
      const candidate =
        createdMs >= own.cutoffMs
          ? { userId: input.userId, variant: own.variant, anchorMs: createdMs }
          : null;
      if (
        !candidate &&
        !input.freeUsageSubject.startsWith(SHAREABLE_GMAIL_SUBJECT_PREFIX)
      ) {
        return undefined;
      }
      owner = await dependencies.claimSubject(
        input.freeUsageSubject,
        candidate,
      );
    } else if (own.state === "off") {
      // Outside the rollout: never claims, but follows an enrolled owner so
      // one ledger keeps one policy.
      owner = await dependencies.claimSubject(input.freeUsageSubject, null);
      if (owner?.userId === input.userId) return undefined;
    } else {
      return undefined;
    }
    if (!owner) return undefined;

    const followsSubjectOwner = owner.userId !== input.userId;
    if (followsSubjectOwner && (await evaluate(owner.userId)).state !== "on") {
      return undefined;
    }
    if (owner.variant === "test") {
      await dependencies.extendLedger(input.freeUsageSubject, owner.anchorMs);
    }
    return {
      version: 2,
      variant: owner.variant,
      anchorMs: owner.anchorMs,
      ...(followsSubjectOwner ? { followsSubjectOwner: true as const } : {}),
    };
  } catch {
    // Assignment availability must never change the baseline allowance.
    return undefined;
  }
}

export type FreeAllowanceResetExposure = {
  posthog: Pick<PostHog, "capture"> | null;
  userId: string;
  assignment: FreeAllowanceResetAssignment | undefined;
  /** The policy the check enforces; gives a recurring exposure its week. */
  allowance?: FreeAllowancePolicy;
  surface: "ask" | "agent";
  mode: ChatMode;
  /** Request or Trigger run ID; a retried run reuses its event UUID. */
  dedupeId: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function captureExposure(
  exposure: FreeAllowanceResetExposure,
  assignment: FreeAllowanceResetAssignment,
  blocked: boolean,
  nowMs: number,
) {
  if (!exposure.posthog) return;
  const accountAgeDays = Math.max(
    0,
    Math.floor((nowMs - assignment.anchorMs) / DAY_MS),
  );
  const shared = {
    exposure_surface: exposure.surface,
    mode: exposure.mode,
    subscription_tier: "free",
    blocked,
    account_age_days: accountAgeDays,
    $process_person_profile: false,
  };
  try {
    if (assignment.version === 3) {
      const windowStartMs =
        exposure.allowance?.period === "recurring_weekly"
          ? exposure.allowance.windowStartMs
          : getFreeWeeklyAllowanceWindow(assignment.anchorMs, nowMs)
              .windowStartMs;
      exposure.posthog.capture({
        distinctId: exposure.userId,
        event: FREE_RECURRING_WEEKLY_EXPOSURE_EVENT,
        uuid: uuidv5(
          `${FREE_RECURRING_WEEKLY_KEY}:${exposure.dedupeId}`,
          uuidv5.URL,
        ),
        properties: {
          flag_key: FREE_RECURRING_WEEKLY_KEY,
          [`$feature/${FREE_RECURRING_WEEKLY_KEY}`]: true,
          allowance_period: "weekly",
          // 0 is the signup week; the enrollment week is the first exposed.
          allowance_week_index: Math.max(
            0,
            Math.floor(
              (windowStartMs - assignment.anchorMs) / FREE_ALLOWANCE_WEEK_MS,
            ),
          ),
          ...shared,
        },
      });
      return;
    }
    exposure.posthog.capture({
      distinctId: exposure.userId,
      event: FREE_CAPPED_REFILL_EXPOSURE_EVENT,
      uuid: uuidv5(
        `${FREE_CAPPED_REFILL_KEY}:${exposure.dedupeId}`,
        uuidv5.URL,
      ),
      properties: {
        experiment_key: FREE_CAPPED_REFILL_KEY,
        variant: assignment.variant,
        [`$feature/${FREE_CAPPED_REFILL_KEY}`]: assignment.variant,
        ...shared,
      },
    });
  } catch {
    // Capture availability must not change assignment or billing behavior.
  }
}

const isFreeCostCapBlock = (error: unknown): boolean =>
  error instanceof ChatSDKError &&
  error.type === "rate_limit" &&
  error.metadata?.capReason === "free_monthly_exhausted";

/** Exposures are recorded only for the owner, never a following account. */
const isExposedAssignment = (
  assignment: FreeAllowanceResetAssignment | undefined,
  nowMs: number,
): assignment is FreeAllowanceResetAssignment => {
  if (!assignment || assignment.followsSubjectOwner) return false;
  // Every recurring weekly check is an exposure while the rollout runs.
  if (assignment.version === 3) return true;
  // The capped-refill arms differ only for 30 days after the owner's signup.
  return (
    assignment.version === 2 &&
    isWithinFreeIntroAllowance(assignment.anchorMs, nowMs)
  );
};

/**
 * Run the first cost-cap check of a request or run and record exposure,
 * including a blocked check, once per request or run (a retry reuses the
 * event id): every recurring weekly check, and either capped-refill arm
 * while the arms differ. Skipped checks (no limiter outside production),
 * infrastructure failures, following accounts and legacy weekly
 * assignments are not exposures.
 */
export async function checkFreeCostCapWithExposure<
  T extends { rateLimitSkipped?: boolean },
>(check: () => Promise<T>, exposure: FreeAllowanceResetExposure): Promise<T> {
  const { assignment } = exposure;
  const nowMs = Date.now();
  if (!isExposedAssignment(assignment, nowMs)) return check();
  let snapshot: T;
  try {
    snapshot = await check();
  } catch (error) {
    if (isFreeCostCapBlock(error))
      captureExposure(exposure, assignment, true, nowMs);
    throw error;
  }
  if (!snapshot.rateLimitSkipped)
    captureExposure(exposure, assignment, false, nowMs);
  return snapshot;
}
