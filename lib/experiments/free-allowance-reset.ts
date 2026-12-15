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
  getFreeIntroAllowancePolicy,
  getFreeWeeklyAllowanceWindow,
  isWithinFreeIntroAllowance,
  type FreeAllowancePolicy,
} from "@/lib/rate-limit/free-allowance-period";
import {
  claimFreeAllowanceSubjectOwner,
  extendFreeIntroLedger,
  type FreeAllowanceSubjectOwner,
} from "@/lib/rate-limit/free-monthly-cost";
import type { ChatMode, SubscriptionTier } from "@/types";

export const FREE_CAPPED_REFILL_KEY = "free_capped_refill_v1";
export const FREE_CAPPED_REFILL_EXPOSURE_EVENT = "free_capped_refill_exposed";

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
export type FreeAllowanceResetAssignment = {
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
 * The test arm's policy at `nowMs`: the capped-refill stage through day 30,
 * then the monthly allowance. Control and absent assignments stay monthly.
 */
export function freeAllowancePolicyForAssignment(
  assignment: FreeAllowanceResetAssignment | undefined,
  nowMs = Date.now(),
): FreeAllowancePolicy | undefined {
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
  isProduction: () => boolean;
};

/**
 * Assign an eligible Free account without recording exposure. The arm belongs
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

    const evaluate = async (distinctId: string): Promise<FlagEvaluation> => {
      const result = await posthog.getFeatureFlagResult(
        FREE_CAPPED_REFILL_KEY,
        distinctId,
        {
          sendFeatureFlagEvents: false,
          personProperties: { subscription: "free", subscription_tier: "free" },
        },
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
  try {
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
        exposure_surface: exposure.surface,
        mode: exposure.mode,
        subscription_tier: "free",
        blocked,
        account_age_days: Math.max(
          0,
          Math.floor((nowMs - assignment.anchorMs) / DAY_MS),
        ),
        $process_person_profile: false,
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

/**
 * Run the first cost-cap check of a request or run and record exposure for
 * either arm, including a blocked check, while the arms differ: the first 30
 * days after the owner's signup. Skipped checks (no limiter outside
 * production), infrastructure failures, following accounts and legacy weekly
 * assignments are not exposures.
 */
export async function checkFreeCostCapWithExposure<
  T extends { rateLimitSkipped?: boolean },
>(check: () => Promise<T>, exposure: FreeAllowanceResetExposure): Promise<T> {
  const { assignment } = exposure;
  const nowMs = Date.now();
  if (
    assignment?.version !== 2 ||
    assignment.followsSubjectOwner ||
    !isWithinFreeIntroAllowance(assignment.anchorMs, nowMs)
  ) {
    return check();
  }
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
