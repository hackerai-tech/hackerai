import type Stripe from "stripe";

import {
  CANCELLATION_REASON_OPTIONS,
  type CancellationReasonCategory,
  type CancellationReasonSubcategory,
} from "@/lib/billing/cancellation-reasons";
import type { SubscriptionTier } from "@/types";

/**
 * Retention "pause" offer shown inside the in-app cancellation flow.
 *
 * The plan ends at the paid-through date and is re-created automatically
 * (same price, saved card) after the chosen number of months. Eligibility is
 * deliberately conservative and reason-aware so the offer is shown to people
 * whose stated reason a pause can actually address.
 */
export const PAUSE_OFFER_FLAG_KEY = "hac-96-pause-subscription-offer";

export type RetentionOfferType = "pause" | "downgrade";

export const PAUSE_DURATION_MONTH_OPTIONS = [1, 2, 3] as const;
export type PauseDurationMonths = (typeof PAUSE_DURATION_MONTH_OPTIONS)[number];

/** Minimum gap between two pauses for the same user. */
export const PAUSE_COOLDOWN_DAYS = 180;

/** Shared with Convex, which enforces the same budget on operator releases. */
export { PAUSE_RESUME_MAX_ATTEMPTS } from "@/convex/lib/subscriptionPauseResume";
/** Delay between automatic resume retries after a retryable payment failure. */
export const PAUSE_RESUME_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

const PAUSE_ELIGIBLE_TIERS: ReadonlySet<SubscriptionTier> = new Set([
  "pro",
  "pro-plus",
  "ultra",
]);

const PAUSE_REASONS: ReadonlySet<CancellationReasonCategory> = new Set([
  "too_expensive",
  "not_using_enough",
  "temporary_pause",
  "hit_usage_limits",
  "other",
]);

/**
 * Downgrade offer: one tier down, same billing interval. Pro has no cheaper
 * paid tier, so it is never offered a downgrade.
 */
export const DOWNGRADE_TARGETS: Partial<
  Record<SubscriptionTier, { tier: SubscriptionTier; lookupKey: string }>
> = {
  "pro-plus": { tier: "pro", lookupKey: "pro-monthly-plan" },
  ultra: { tier: "pro-plus", lookupKey: "pro-plus-monthly-plan" },
};

/**
 * The standard offer uses `all_reasons`. Keep the historical `price_reasons`
 * policy available for explicit eligibility evaluation and analytics labels.
 * Usage-limit cancellers never see it: a cheaper tier makes that worse.
 */
export const DOWNGRADE_REASON_POLICIES = [
  "price_reasons",
  "all_reasons",
] as const;
export type DowngradeReasonPolicy = (typeof DOWNGRADE_REASON_POLICIES)[number];
export const DEFAULT_DOWNGRADE_REASON_POLICY: DowngradeReasonPolicy =
  "price_reasons";

const DOWNGRADE_REASONS_BY_POLICY: Record<
  DowngradeReasonPolicy,
  ReadonlySet<CancellationReasonCategory>
> = {
  price_reasons: new Set(["too_expensive", "not_using_enough", "other"]),
  all_reasons: new Set(
    CANCELLATION_REASON_OPTIONS.map((option) => option.value).filter(
      (value) => value !== "hit_usage_limits",
    ),
  ),
};

export function downgradeReasonsForPolicy(
  policy: DowngradeReasonPolicy,
): ReadonlySet<CancellationReasonCategory> {
  return DOWNGRADE_REASONS_BY_POLICY[policy];
}

export const RETENTION_DOWNGRADE_METADATA = {
  fromPlan: "hackeraiRetentionDowngradeFromPlan",
  scheduledAt: "hackeraiRetentionDowngradeScheduledAt",
} as const;

export const RETENTION_DOWNGRADE_CHECKOUT_SOURCE = "retention_downgrade";

export function downgradeTargetForTier(
  tier: SubscriptionTier | undefined,
): { tier: SubscriptionTier; lookupKey: string } | undefined {
  return tier ? DOWNGRADE_TARGETS[tier] : undefined;
}

export type DowngradeOfferIneligibilityReason =
  | "offers_disabled"
  | "no_downgrade_target"
  | "unsupported_billing_interval"
  | "subscription_not_active"
  | "cancellation_already_scheduled"
  | "reason_not_applicable"
  | "insufficient_included_usage"
  | "multi_seat"
  | "downgrade_already_scheduled"
  | "missing_period_end"
  /**
   * The failed renewal cannot be retired by a requested cancellation (for
   * example a payment awaiting authentication), so a new checkout would be
   * blocked until it is reconciled.
   */
  | "unpaid_renewal_unresolved";

export type DowngradeOfferEligibilityInput = {
  offersEnabled: boolean;
  tier: SubscriptionTier | undefined;
  billingInterval: string | undefined;
  billingIntervalCount?: number | null;
  subscriptionStatus: Stripe.Subscription.Status | string;
  cancelAtPeriodEnd: boolean;
  quantity?: number | null;
  reasonCategory: CancellationReasonCategory;
  /**
   * Optional follow-up answer. Someone who says the plan does not include
   * enough usage is never offered a plan with a smaller allowance, whatever
   * the main reason.
   */
  reasonSubcategory?: CancellationReasonSubcategory;
  /** A Stripe schedule is already attached (a pending plan change). */
  downgradeAlreadyScheduled: boolean;
  /** Defaults to the price-related reasons. */
  reasonPolicy?: DowngradeReasonPolicy;
  /** The paid-through date a scheduled switch takes effect on. */
  currentPeriodEndMs?: number;
};

/**
 * `period_end`: a healthy subscription keeps its plan and renews at the
 * cheaper price. `now`: the renewal payment failed, so the unpaid plan is
 * canceled (retries stop, the renewal invoice is voided) and the cheaper plan
 * starts through a new checkout, where the customer can use a working card.
 */
export type DowngradeOfferTiming = "period_end" | "now";

/** Renewal payment failed: Stripe is retrying or has stopped retrying. */
export function isUnpaidRenewalStatus(
  status: Stripe.Subscription.Status | string,
): boolean {
  return status === "past_due" || status === "unpaid";
}

export type DowngradeOfferEligibility =
  | {
      eligible: true;
      target: { tier: SubscriptionTier; lookupKey: string };
      timing: DowngradeOfferTiming;
    }
  | { eligible: false; reason: DowngradeOfferIneligibilityReason };

export function evaluateDowngradeOfferEligibility(
  input: DowngradeOfferEligibilityInput,
): DowngradeOfferEligibility {
  if (!input.offersEnabled) {
    return { eligible: false, reason: "offers_disabled" };
  }
  const target = downgradeTargetForTier(input.tier);
  if (!target) {
    return { eligible: false, reason: "no_downgrade_target" };
  }
  const timing: DowngradeOfferTiming | undefined =
    input.subscriptionStatus === "active" ||
    input.subscriptionStatus === "trialing"
      ? "period_end"
      : isUnpaidRenewalStatus(input.subscriptionStatus)
        ? "now"
        : undefined;
  if (!timing) {
    return { eligible: false, reason: "subscription_not_active" };
  }
  if (input.cancelAtPeriodEnd) {
    return { eligible: false, reason: "cancellation_already_scheduled" };
  }
  if (
    input.billingInterval !== "month" ||
    (input.billingIntervalCount ?? 1) !== 1
  ) {
    return { eligible: false, reason: "unsupported_billing_interval" };
  }
  if ((input.quantity ?? 1) !== 1) {
    return { eligible: false, reason: "multi_seat" };
  }
  const reasons = downgradeReasonsForPolicy(
    input.reasonPolicy ?? DEFAULT_DOWNGRADE_REASON_POLICY,
  );
  if (!reasons.has(input.reasonCategory)) {
    return { eligible: false, reason: "reason_not_applicable" };
  }
  if (input.reasonSubcategory === "insufficient_included_usage") {
    return { eligible: false, reason: "insufficient_included_usage" };
  }
  if (input.downgradeAlreadyScheduled) {
    return { eligible: false, reason: "downgrade_already_scheduled" };
  }
  // Only the scheduled switch needs a paid-through date to switch at.
  if (timing === "period_end" && !input.currentPeriodEndMs) {
    return { eligible: false, reason: "missing_period_end" };
  }
  return { eligible: true, target, timing };
}

const OFFER_IMPRESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Opaque client-generated UUID for one downgrade offer impression. It joins
 * the impression to the server-side schedule event and is used for analytics
 * only; anything else is dropped rather than blocking the plan change.
 */
export function parseRetentionOfferImpressionId(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return OFFER_IMPRESSION_ID_PATTERN.test(normalized) ? normalized : undefined;
}

export function retentionDowngradeFromMetadata(
  metadata: Stripe.Metadata | null | undefined,
): { fromPlan: string; scheduledAtMs?: number } | null {
  const fromPlan = metadata?.[RETENTION_DOWNGRADE_METADATA.fromPlan];
  if (!fromPlan) return null;
  const scheduledAt = Number(
    metadata?.[RETENTION_DOWNGRADE_METADATA.scheduledAt],
  );
  return {
    fromPlan,
    ...(Number.isFinite(scheduledAt) &&
      scheduledAt > 0 && { scheduledAtMs: scheduledAt }),
  };
}

/** Applied to the subscription by the schedule when the cheaper phase starts. */
export function retentionDowngradeMetadata(args: {
  fromPlan: string;
  scheduledAtMs: number;
}): Stripe.MetadataParam {
  return {
    [RETENTION_DOWNGRADE_METADATA.fromPlan]: args.fromPlan,
    [RETENTION_DOWNGRADE_METADATA.scheduledAt]: String(args.scheduledAtMs),
  };
}

export const SUBSCRIPTION_PAUSE_METADATA = {
  pauseId: "hackeraiPauseId",
  months: "hackeraiPauseMonths",
  resumeAt: "hackeraiPauseResumeAt",
  requestedAt: "hackeraiPauseRequestedAt",
} as const;

export const PAUSE_RESUME_CHECKOUT_TYPE = "pause_resume";

export type PauseOfferIneligibilityReason =
  | "offers_disabled"
  | "unsupported_tier"
  | "unsupported_billing_interval"
  | "subscription_not_active"
  | "cancellation_already_scheduled"
  | "reason_not_applicable"
  | "multi_seat"
  | "pause_cooldown"
  | "missing_period_end";

export type PauseOfferEligibilityInput = {
  offersEnabled: boolean;
  tier: SubscriptionTier | undefined;
  billingInterval: string | undefined;
  billingIntervalCount?: number | null;
  subscriptionStatus: Stripe.Subscription.Status | string;
  cancelAtPeriodEnd: boolean;
  quantity?: number | null;
  reasonCategory: CancellationReasonCategory;
  currentPeriodEndMs: number | undefined;
  lastPauseRequestedAtMs: number | undefined;
  nowMs?: number;
};

export type PauseOfferEligibility =
  | { eligible: true }
  | { eligible: false; reason: PauseOfferIneligibilityReason };

export function evaluatePauseOfferEligibility(
  input: PauseOfferEligibilityInput,
): PauseOfferEligibility {
  if (!input.offersEnabled) {
    return { eligible: false, reason: "offers_disabled" };
  }
  if (
    input.subscriptionStatus !== "active" &&
    input.subscriptionStatus !== "trialing"
  ) {
    return { eligible: false, reason: "subscription_not_active" };
  }
  if (input.cancelAtPeriodEnd) {
    return { eligible: false, reason: "cancellation_already_scheduled" };
  }
  if (
    input.billingInterval !== "month" ||
    (input.billingIntervalCount ?? 1) !== 1
  ) {
    return { eligible: false, reason: "unsupported_billing_interval" };
  }
  if ((input.quantity ?? 1) !== 1) {
    return { eligible: false, reason: "multi_seat" };
  }
  if (!input.tier || !PAUSE_ELIGIBLE_TIERS.has(input.tier)) {
    return { eligible: false, reason: "unsupported_tier" };
  }
  if (!PAUSE_REASONS.has(input.reasonCategory)) {
    return { eligible: false, reason: "reason_not_applicable" };
  }
  if (!input.currentPeriodEndMs) {
    return { eligible: false, reason: "missing_period_end" };
  }

  const nowMs = input.nowMs ?? Date.now();
  if (
    input.lastPauseRequestedAtMs !== undefined &&
    nowMs - input.lastPauseRequestedAtMs <
      PAUSE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000
  ) {
    return { eligible: false, reason: "pause_cooldown" };
  }

  return { eligible: true };
}

export function isPauseDurationMonths(
  value: unknown,
): value is PauseDurationMonths {
  return (
    typeof value === "number" &&
    (PAUSE_DURATION_MONTH_OPTIONS as readonly number[]).includes(value)
  );
}

/**
 * Add calendar months in UTC, clamping to the last day of the target month so
 * a pause that starts on the 31st cannot skip a month.
 */
export function addUtcMonths(timestampMs: number, months: number): number {
  const date = new Date(timestampMs);
  const targetMonthIndex = date.getUTCMonth() + months;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(date.getUTCFullYear(), targetMonthIndex + 1, 0),
  ).getUTCDate();
  return Date.UTC(
    date.getUTCFullYear(),
    targetMonthIndex,
    Math.min(date.getUTCDate(), lastDayOfTargetMonth),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  );
}

export function computePauseResumeAt(
  currentPeriodEndMs: number,
  months: PauseDurationMonths,
): number {
  return addUtcMonths(currentPeriodEndMs, months);
}

export type SubscriptionPauseMetadata = {
  pauseId?: string;
  months: PauseDurationMonths;
  resumeAtMs: number;
  requestedAtMs?: number;
};

function metadataNumber(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Read a scheduled pause back from Stripe subscription metadata. */
export function subscriptionPauseFromMetadata(
  metadata: Stripe.Metadata | null | undefined,
): SubscriptionPauseMetadata | null {
  if (!metadata) return null;
  const months = metadataNumber(metadata[SUBSCRIPTION_PAUSE_METADATA.months]);
  const resumeAtMs = metadataNumber(
    metadata[SUBSCRIPTION_PAUSE_METADATA.resumeAt],
  );
  if (!isPauseDurationMonths(months) || !resumeAtMs) return null;

  const pauseId = metadata[SUBSCRIPTION_PAUSE_METADATA.pauseId];
  return {
    ...(pauseId && { pauseId }),
    months,
    resumeAtMs,
    requestedAtMs: metadataNumber(
      metadata[SUBSCRIPTION_PAUSE_METADATA.requestedAt],
    ),
  };
}

export function subscriptionPauseMetadata(args: {
  pauseId: string;
  months: PauseDurationMonths;
  resumeAtMs: number;
  requestedAtMs: number;
}): Stripe.MetadataParam {
  return {
    [SUBSCRIPTION_PAUSE_METADATA.pauseId]: args.pauseId,
    [SUBSCRIPTION_PAUSE_METADATA.months]: String(args.months),
    [SUBSCRIPTION_PAUSE_METADATA.resumeAt]: String(args.resumeAtMs),
    [SUBSCRIPTION_PAUSE_METADATA.requestedAt]: String(args.requestedAtMs),
  };
}

/** Stripe unsets metadata keys that are posted as empty strings. */
export function clearedSubscriptionPauseMetadata(): Stripe.MetadataParam {
  return {
    [SUBSCRIPTION_PAUSE_METADATA.pauseId]: "",
    [SUBSCRIPTION_PAUSE_METADATA.months]: "",
    [SUBSCRIPTION_PAUSE_METADATA.resumeAt]: "",
    [SUBSCRIPTION_PAUSE_METADATA.requestedAt]: "",
  };
}
