const DAY_MS = 24 * 60 * 60 * 1000;

export const FREE_ALLOWANCE_WEEK_MS = 7 * DAY_MS;
/** The single capped refill arrives 168 hours after verified signup. */
export const FREE_CAPPED_REFILL_AFTER_MS = 7 * DAY_MS;
/** After this, the account is on the unchanged monthly allowance. */
export const FREE_INTRO_ALLOWANCE_MS = 30 * DAY_MS;

/**
 * Legacy weekly experiment arm (HAC-281 v1). Nothing enrolls in it any more;
 * it is kept so Agent runs and children queued with a weekly window finish
 * under the policy they started with.
 */
export type FreeWeeklyAllowancePolicy = {
  period: "weekly";
  windowStartMs: number;
  resetMs: number;
};

/**
 * Capped-refill arm: one cumulative allowance from signup that counts every
 * calendar-month bucket since the signup month. "refill" is the monthly
 * allowance before day seven; "intro" is twice that, cumulatively, through
 * day 30. The stage is frozen per request or Agent run, so rechecks,
 * settlement and delegated children never move to a larger limit mid-run.
 */
export type FreeIntroAllowancePolicy = {
  period: "refill" | "intro";
  /** The quota subject owner's verified signup instant. */
  anchorMs: number;
};

/**
 * Recurring weekly allowance (HAC-281 rollout, flag free_recurring_weekly_v1):
 * the monthly allowance amount, fresh every 168 hours from the quota subject
 * owner's verified signup, with no carry. `windowStartMs` is frozen per
 * request or Agent run (including its retries and delegated children). Its
 * ledger is separate from the legacy weekly experiment's, which is never
 * reused. A distinct period keeps older workers from reading it as that
 * legacy arm: they reject it and run the monthly allowance instead.
 */
export type FreeRecurringWeeklyAllowancePolicy = {
  period: "recurring_weekly";
  /** The quota subject owner's verified signup instant. */
  anchorMs: number;
  /** A signup-aligned 168-hour boundary at or after `anchorMs`. */
  windowStartMs: number;
};

/** Absent everywhere means the unchanged UTC calendar-month allowance. */
export type FreeAllowancePolicy =
  | FreeWeeklyAllowancePolicy
  | FreeIntroAllowancePolicy
  | FreeRecurringWeeklyAllowancePolicy;

/** The period clients display: both weekly policies read as "weekly". */
export type FreeAllowancePeriod = "weekly" | "refill" | "intro";

export const freeAllowanceDisplayPeriod = (
  policy: Pick<FreeAllowancePolicy, "period"> | undefined,
): FreeAllowancePeriod | undefined =>
  policy === undefined
    ? undefined
    : policy.period === "recurring_weekly"
      ? "weekly"
      : policy.period;

/** Seven-day windows anchored to the account's creation instant. */
export function getFreeWeeklyAllowanceWindow(
  anchorMs: number,
  nowMs: number,
): FreeWeeklyAllowancePolicy {
  const elapsed = Math.max(0, nowMs - anchorMs);
  const windowStartMs =
    anchorMs +
    Math.floor(elapsed / FREE_ALLOWANCE_WEEK_MS) * FREE_ALLOWANCE_WEEK_MS;
  return {
    period: "weekly",
    windowStartMs,
    resetMs: windowStartMs + FREE_ALLOWANCE_WEEK_MS,
  };
}

export const isWithinFreeIntroAllowance = (
  anchorMs: number,
  nowMs: number,
): boolean => nowMs - anchorMs < FREE_INTRO_ALLOWANCE_MS;

/** The capped-refill stage at `nowMs`; undefined (monthly) after day 30. */
export function getFreeIntroAllowancePolicy(
  anchorMs: number,
  nowMs: number,
): FreeIntroAllowancePolicy | undefined {
  if (!isWithinFreeIntroAllowance(anchorMs, nowMs)) return undefined;
  // A worker clock slightly behind the signup time stays before the refill.
  return {
    period: nowMs - anchorMs < FREE_CAPPED_REFILL_AFTER_MS ? "refill" : "intro",
    anchorMs,
  };
}

/** Limit multiple of the monthly allowance, cumulative since signup. */
export const freeIntroAllowanceMultiplier = (
  period: FreeIntroAllowancePolicy["period"],
): number => (period === "refill" ? 1 : 2);

/** The recurring weekly window containing `nowMs`. */
export const getFreeRecurringWeeklyAllowancePolicy = (
  anchorMs: number,
  nowMs: number,
): FreeRecurringWeeklyAllowancePolicy => ({
  period: "recurring_weekly",
  anchorMs,
  windowStartMs: getFreeWeeklyAllowanceWindow(anchorMs, nowMs).windowStartMs,
});

/** "free monthly" (no policy), "free weekly", or "free" for the capped refill. */
export const describeFreeAllowanceUsage = (
  period: FreeAllowancePolicy["period"] | undefined,
): string =>
  period === undefined
    ? "free monthly"
    : period === "weekly" || period === "recurring_weekly"
      ? "free weekly"
      : "free";

const isPositiveSafeInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

/** Task payloads cross deploys. Anything unexpected keeps the monthly policy. */
export function parseFreeAllowancePolicy(
  value: unknown,
): FreeAllowancePolicy | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { period, windowStartMs, resetMs, anchorMs } = value as Record<
    string,
    unknown
  >;
  if (period === "refill" || period === "intro") {
    return isPositiveSafeInteger(anchorMs) ? { period, anchorMs } : undefined;
  }
  if (period === "recurring_weekly") {
    return isPositiveSafeInteger(anchorMs) &&
      isPositiveSafeInteger(windowStartMs) &&
      windowStartMs >= anchorMs &&
      (windowStartMs - anchorMs) % FREE_ALLOWANCE_WEEK_MS === 0
      ? { period, anchorMs, windowStartMs }
      : undefined;
  }
  if (
    period !== "weekly" ||
    !isPositiveSafeInteger(windowStartMs) ||
    !Number.isSafeInteger(resetMs) ||
    (resetMs as number) - windowStartMs !== FREE_ALLOWANCE_WEEK_MS
  ) {
    return undefined;
  }
  return { period, windowStartMs, resetMs: resetMs as number };
}
