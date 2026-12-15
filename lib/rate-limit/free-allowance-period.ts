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

/** Absent everywhere means the unchanged UTC calendar-month allowance. */
export type FreeAllowancePolicy =
  FreeWeeklyAllowancePolicy | FreeIntroAllowancePolicy;

export type FreeAllowancePeriod = FreeAllowancePolicy["period"];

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

/** "free monthly" (no policy), "free weekly", or "free" for the capped refill. */
export const describeFreeAllowanceUsage = (
  period: FreeAllowancePeriod | undefined,
): string =>
  period === undefined
    ? "free monthly"
    : period === "weekly"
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
