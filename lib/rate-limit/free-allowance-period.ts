export const FREE_ALLOWANCE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A Free account's weekly cost window, frozen once per request or Agent run.
 * Rechecks, settlement and delegated children all use the same window, so a
 * run that crosses the reset keeps charging the week in which it started.
 * Absent everywhere means the unchanged UTC calendar-month allowance.
 */
export type FreeAllowancePolicy = {
  period: "weekly";
  windowStartMs: number;
  resetMs: number;
};

/** Seven-day windows anchored to the account's creation instant. */
export function getFreeWeeklyAllowanceWindow(
  anchorMs: number,
  nowMs: number,
): FreeAllowancePolicy {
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

/** Task payloads cross deploys. Anything unexpected keeps the monthly policy. */
export function parseFreeAllowancePolicy(
  value: unknown,
): FreeAllowancePolicy | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { period, windowStartMs, resetMs } = value as Record<string, unknown>;
  if (
    period !== "weekly" ||
    !Number.isSafeInteger(windowStartMs) ||
    !Number.isSafeInteger(resetMs) ||
    (windowStartMs as number) <= 0 ||
    (resetMs as number) - (windowStartMs as number) !== FREE_ALLOWANCE_WEEK_MS
  ) {
    return undefined;
  }
  return {
    period,
    windowStartMs: windowStartMs as number,
    resetMs: resetMs as number,
  };
}
