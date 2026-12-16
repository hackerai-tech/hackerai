import type { RateLimitWarningData } from "@/app/components/RateLimitWarning";
import {
  isChatMode,
  isPaidIndividualSubscription,
  isSubscriptionTier,
} from "@/types/chat";
import type { LimitCapReason } from "@/lib/limit-pressure";
import { isAgentRunSpendCapBasis } from "@/lib/chat/agent-run-spend-cap";
import type { FreeAllowancePeriod } from "@/lib/rate-limit/free-allowance-period";

const WARNING_TYPES = [
  "sliding-window",
  "token-bucket",
  "extra-usage-active",
  "paid-daily-free-allowance",
  "agent-run-spend-cap",
] as const;
type RawWarningType = (typeof WARNING_TYPES)[number];

const BUCKET_TYPES = ["monthly", "daily"] as const;
const FREE_ALLOWANCE_PERIODS = [
  "weekly",
  "refill",
  "intro",
] as const satisfies readonly FreeAllowancePeriod[];
type RawBucketType = (typeof BUCKET_TYPES)[number];

function isString(v: unknown): v is string {
  return typeof v === "string";
}
function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export interface ParseRateLimitWarningOptions {
  /** When true, the function returns null (caller should not show the warning). */
  hasUserDismissed: boolean;
}

const EXTRA_USAGE_STORAGE_KEY_PREFIX = "extraUsageWarningShownUntil_";
const TOKEN_BUCKET_WARNING_KEY_PREFIX = "tokenBucketWarningShownAt_";

/** Dedup interval per severity: show each tier at most once per this many hours */
const SEVERITY_DEDUP_HOURS: Record<string, number> = {
  info: 168, // 75% warning: once per week (effectively once per billing cycle)
  warning: 0, // 90% warning: always show
};

/**
 * Parses raw stream/event data for a rate-limit warning into a typed
 * RateLimitWarningData object. Performs extra-usage-active localStorage
 * deduplication so that warning is shown at most once per reset period.
 * Returns null if the user has dismissed the warning, data is invalid,
 * or (for extra-usage-active) the warning was already shown for this period.
 */
export function parseRateLimitWarning(
  rawData: Record<string, unknown> | null | undefined,
  options: ParseRateLimitWarningOptions,
): RateLimitWarningData | null {
  const { hasUserDismissed } = options;
  if (hasUserDismissed || !rawData || typeof rawData !== "object") {
    return null;
  }

  const warningType = rawData.warningType as RawWarningType | undefined;
  if (!warningType || !WARNING_TYPES.includes(warningType)) {
    return null;
  }

  const resetTimeRaw = rawData.resetTime;
  if (!isString(resetTimeRaw)) {
    return null;
  }
  const resetTime = new Date(resetTimeRaw);
  if (isNaN(resetTime.getTime())) {
    return null;
  }

  if (!isSubscriptionTier(rawData.subscription)) {
    return null;
  }
  const subscription = rawData.subscription;

  if (warningType === "sliding-window") {
    const remaining = rawData.remaining;
    const modeRaw = typeof rawData.mode === "string" ? rawData.mode : null;
    if (!isNumber(remaining) || remaining < 0 || !isChatMode(modeRaw)) {
      return null;
    }
    return {
      warningType: "sliding-window",
      remaining,
      resetTime,
      mode: modeRaw,
      subscription,
    };
  }

  if (warningType === "paid-daily-free-allowance") {
    const modeRaw = typeof rawData.mode === "string" ? rawData.mode : null;
    const costLimitDollars = rawData.costLimitDollars;
    const usedDollars = rawData.usedDollars;
    if (
      !isPaidIndividualSubscription(subscription) ||
      !isChatMode(modeRaw) ||
      !isNumber(costLimitDollars) ||
      costLimitDollars <= 0 ||
      (usedDollars !== undefined && (!isNumber(usedDollars) || usedDollars < 0))
    ) {
      return null;
    }
    return {
      warningType: "paid-daily-free-allowance",
      resetTime,
      subscription,
      mode: modeRaw,
      costLimitDollars,
      ...(isNumber(usedDollars) && { usedDollars }),
      ...(rawData.midStream === true && { midStream: true }),
    };
  }

  const midStream = rawData.midStream === true;

  if (warningType === "agent-run-spend-cap") {
    const runCostDollars = rawData.runCostDollars;
    const runCapDollars = rawData.runCapDollars;
    const monthlyRemainingDollars = rawData.monthlyRemainingDollars;
    const capBasis = rawData.capBasis;
    const premiumContinuationAllowed = rawData.premiumContinuationAllowed;
    if (
      subscription !== "pro" ||
      rawData.mode !== "agent" ||
      !isNumber(runCostDollars) ||
      runCostDollars < 0 ||
      !isNumber(runCapDollars) ||
      runCapDollars < 0 ||
      !isNumber(monthlyRemainingDollars) ||
      monthlyRemainingDollars < 0 ||
      !isAgentRunSpendCapBasis(capBasis) ||
      typeof premiumContinuationAllowed !== "boolean"
    ) {
      return null;
    }

    return {
      warningType: "agent-run-spend-cap",
      resetTime,
      subscription,
      mode: "agent",
      runCostDollars,
      runCapDollars,
      monthlyRemainingDollars,
      capBasis,
      premiumContinuationAllowed,
      ...(midStream && { midStream: true }),
    };
  }

  const capReason =
    isString(rawData.capReason) && rawData.capReason.length > 0
      ? (rawData.capReason as LimitCapReason)
      : undefined;

  if (warningType === "extra-usage-active") {
    const bucketType = rawData.bucketType as RawBucketType | undefined;
    if (bucketType !== "monthly") {
      return null;
    }
    // Mid-stream emits bypass per-reset-period dedup so the user sees the
    // switch to extra usage as it happens, even if a prior request already
    // surfaced the warning this period.
    if (midStream) {
      return {
        warningType: "extra-usage-active",
        bucketType,
        resetTime,
        subscription,
        ...(capReason && { capReason }),
        midStream: true,
      };
    }
    if (typeof window === "undefined" || !window.localStorage) {
      return {
        warningType: "extra-usage-active",
        bucketType,
        resetTime,
        subscription,
        ...(capReason && { capReason }),
      };
    }
    const storageKey = `${EXTRA_USAGE_STORAGE_KEY_PREFIX}${bucketType}`;
    const storedResetTime = localStorage.getItem(storageKey);
    if (storedResetTime && new Date(storedResetTime) >= new Date()) {
      return null;
    }
    localStorage.setItem(storageKey, resetTimeRaw);
    return {
      warningType: "extra-usage-active",
      bucketType,
      resetTime,
      subscription,
      ...(capReason && { capReason }),
    };
  }

  // token-bucket
  const bucketType = rawData.bucketType as RawBucketType | undefined;
  const remainingPercent = rawData.remainingPercent;
  if (
    !bucketType ||
    !BUCKET_TYPES.includes(bucketType) ||
    !isNumber(remainingPercent) ||
    remainingPercent < 0 ||
    remainingPercent > 100
  ) {
    return null;
  }

  const severity =
    rawData.severity === "info" || rawData.severity === "warning"
      ? rawData.severity
      : undefined;
  const usedDollars =
    isNumber(rawData.usedDollars) && rawData.usedDollars >= 0
      ? rawData.usedDollars
      : undefined;
  const limitDollars =
    isNumber(rawData.limitDollars) && rawData.limitDollars >= 0
      ? rawData.limitDollars
      : undefined;

  const cutOff = rawData.cutOff === true;
  const allowancePeriod = FREE_ALLOWANCE_PERIODS.find(
    (period) => period === rawData.allowancePeriod,
  );

  // Monthly info warnings retain their existing weekly cooldown. Daily
  // warnings must remain visible after each reset and cannot share that key.
  // Mid-stream emits skip this gate; server-side highestThresholdEmitted
  // already prevents duplicates within a single stream.
  if (
    !midStream &&
    severity &&
    typeof window !== "undefined" &&
    window.localStorage
  ) {
    const dedupHours =
      bucketType === "daily" ? 0 : (SEVERITY_DEDUP_HOURS[severity] ?? 0);
    if (dedupHours > 0) {
      const storageKey = `${TOKEN_BUCKET_WARNING_KEY_PREFIX}${severity}`;
      const lastShown = localStorage.getItem(storageKey);
      if (lastShown) {
        const elapsed = Date.now() - Number(lastShown);
        if (elapsed < dedupHours * 60 * 60 * 1000) {
          return null;
        }
      }
      localStorage.setItem(storageKey, String(Date.now()));
    }
  }

  return {
    warningType: "token-bucket",
    bucketType,
    ...(allowancePeriod && { allowancePeriod }),
    remainingPercent,
    resetTime,
    subscription,
    ...(severity && { severity }),
    ...(usedDollars !== undefined && { usedDollars }),
    ...(limitDollars !== undefined && { limitDollars }),
    ...(capReason && { capReason }),
    ...(midStream && { midStream: true }),
    ...(cutOff && { cutOff: true }),
  };
}
