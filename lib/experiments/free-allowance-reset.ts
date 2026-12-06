import type { PostHog } from "posthog-node";
import { v5 as uuidv5 } from "uuid";
import { ChatSDKError } from "@/lib/errors";
import type { AnalyticsAccountCohort } from "@/lib/analytics/account-cohort";
import type { FreeLimitPolicy } from "@/lib/rate-limit/free-config";
import {
  getFreeWeeklyAllowanceWindow,
  type FreeAllowancePolicy,
} from "@/lib/rate-limit/free-allowance-period";
import {
  claimFreeAllowanceSubjectOwner,
  type FreeAllowanceSubjectOwner,
} from "@/lib/rate-limit/free-monthly-cost";
import type { ChatMode, SubscriptionTier } from "@/types";

export const FREE_ALLOWANCE_RESET_KEY = "free_weekly_allowance_reset_v1";
export const FREE_ALLOWANCE_RESET_EXPOSURE_EVENT =
  "free_allowance_reset_experiment_exposed";

export type FreeAllowanceResetVariant = "control" | "test";

/**
 * Resolved once per request from authenticated web inputs and carried
 * unchanged in the Agent payload, so retries and every gate in a run use the
 * same arm. Absent (including old payloads) means the monthly allowance and no
 * exposure.
 */
export type FreeAllowanceResetAssignment = {
  version: 1;
  variant: FreeAllowanceResetVariant;
  /** The quota subject owner's WorkOS creation instant; anchors weekly windows. */
  anchorMs: number;
  /**
   * Set when another account owns the shared quota subject: this account
   * follows the owner's arm and window and is not a randomized unit, so it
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
    version !== 1 ||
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

/** The test arm's weekly window at `nowMs`; control keeps the monthly policy. */
export function freeAllowancePolicyForAssignment(
  assignment: FreeAllowanceResetAssignment | undefined,
  nowMs = Date.now(),
): FreeAllowancePolicy | undefined {
  return assignment?.variant === "test"
    ? getFreeWeeklyAllowanceWindow(assignment.anchorMs, nowMs)
    : undefined;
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

type ResolveDependencies = {
  claimSubject: (
    subject: string,
    candidate: FreeAllowanceSubjectOwner | null,
  ) => Promise<FreeAllowanceSubjectOwner | null>;
  isProduction: () => boolean;
};

/**
 * Assign an eligible Free account without recording exposure. The arm belongs
 * to the quota subject: the first account created on or after the cutoff that
 * uses it claims it with its own variant and signup time, and every account
 * sharing the subject follows that record while the flag is on. Ineligible
 * accounts, flag or payload failures, unknown variants, unenrolled subjects and
 * unconfirmed ownership all return undefined: the unchanged monthly allowance.
 */
export async function resolveFreeAllowanceResetAssignment(
  input: FreeAllowanceResetInput,
  dependencies: ResolveDependencies = {
    claimSubject: claimFreeAllowanceSubjectOwner,
    isProduction: isProductionRuntime,
  },
): Promise<FreeAllowanceResetAssignment | undefined> {
  try {
    const createdMs =
      typeof input.accountCreatedAt === "string"
        ? Date.parse(input.accountCreatedAt)
        : NaN;
    if (
      !input.posthog ||
      !input.userId ||
      input.subscription !== "free" ||
      input.freeLimits ||
      !Number.isSafeInteger(createdMs) ||
      createdMs <= 0 ||
      (dependencies.isProduction() &&
        input.analyticsAccountCohort !== "non_internal")
    ) {
      return undefined;
    }

    const result = await input.posthog.getFeatureFlagResult(
      FREE_ALLOWANCE_RESET_KEY,
      input.userId,
      {
        sendFeatureFlagEvents: false,
        personProperties: { subscription: "free", subscription_tier: "free" },
      },
    );
    if (!result || result.enabled === false || !isVariant(result.variant)) {
      return undefined;
    }
    // A missing or invalid cutoff turns the experiment off for everyone.
    const cutoffMs = parseSignupCutoffMs(result.payload);
    if (cutoffMs === undefined) return undefined;

    const candidate =
      createdMs >= cutoffMs
        ? { userId: input.userId, variant: result.variant, anchorMs: createdMs }
        : null;
    if (
      !candidate &&
      !input.freeUsageSubject.startsWith(SHAREABLE_GMAIL_SUBJECT_PREFIX)
    ) {
      return undefined;
    }
    const owner = await dependencies.claimSubject(
      input.freeUsageSubject,
      candidate,
    );
    if (!owner) return undefined;
    return {
      version: 1,
      variant: owner.variant,
      anchorMs: owner.anchorMs,
      ...(owner.userId === input.userId
        ? {}
        : { followsSubjectOwner: true as const }),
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
) {
  if (!exposure.posthog) return;
  try {
    exposure.posthog.capture({
      distinctId: exposure.userId,
      event: FREE_ALLOWANCE_RESET_EXPOSURE_EVENT,
      uuid: uuidv5(
        `${FREE_ALLOWANCE_RESET_KEY}:${exposure.dedupeId}`,
        uuidv5.URL,
      ),
      properties: {
        experiment_key: FREE_ALLOWANCE_RESET_KEY,
        variant: assignment.variant,
        experiment_variant: assignment.variant,
        [`$feature/${FREE_ALLOWANCE_RESET_KEY}`]: assignment.variant,
        allowance_period: assignment.variant === "test" ? "weekly" : "monthly",
        exposure_surface: exposure.surface,
        mode: exposure.mode,
        subscription_tier: "free",
        blocked,
        account_age_days: Math.max(
          0,
          Math.floor((Date.now() - assignment.anchorMs) / DAY_MS),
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
 * either arm, including a blocked check. Skipped checks (no limiter outside
 * production) and infrastructure failures are not exposures.
 */
export async function checkFreeCostCapWithExposure<
  T extends { rateLimitSkipped?: boolean },
>(check: () => Promise<T>, exposure: FreeAllowanceResetExposure): Promise<T> {
  const { assignment } = exposure;
  if (!assignment || assignment.followsSubjectOwner) return check();
  let snapshot: T;
  try {
    snapshot = await check();
  } catch (error) {
    if (isFreeCostCapBlock(error)) captureExposure(exposure, assignment, true);
    throw error;
  }
  if (!snapshot.rateLimitSkipped) captureExposure(exposure, assignment, false);
  return snapshot;
}
