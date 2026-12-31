import { describe, expect, it, jest } from "@jest/globals";
import type { RateLimitWarningData } from "@/app/components/RateLimitWarning";
import { createMonthlyUsageProgressStore } from "../monthly-usage-progress";

const resetTime = new Date("2026-12-31T00:00:00.000Z");
const monthlyWarning: RateLimitWarningData = {
  warningType: "token-bucket",
  bucketType: "monthly",
  remainingPercent: 16,
  resetTime,
  subscription: "pro",
  severity: "info",
  usedDollars: 50.38,
  limitDollars: 60,
  capReason: "monthly_near_limit",
};
const progress = (overrides: Record<string, unknown> = {}) => ({
  resetTime: resetTime.toISOString(),
  limitDollars: 60,
  usedDollars: 50.39,
  remainingPercent: 16,
  ...overrides,
});

const trackedStore = (warning: RateLimitWarningData) => {
  const store = createMonthlyUsageProgressStore();
  const listener = jest.fn();
  store.subscribe(listener);
  store.track(warning);
  return { store, listener };
};

describe("monthly usage progress store", () => {
  it("updates the tracked warning's amount and notifies only when the cents change", () => {
    const { store, listener } = trackedStore(monthlyWarning);

    store.apply(progress());
    expect(store.resolve(monthlyWarning)).toEqual({
      ...monthlyWarning,
      usedDollars: 50.39,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    const shown = store.resolve(monthlyWarning);
    store.apply(progress({ usedDollars: 50.391 }));
    expect(listener).toHaveBeenCalledTimes(1);
    // A stable snapshot, as useSyncExternalStore requires.
    expect(store.resolve(monthlyWarning)).toBe(shown);
  });

  it("applies progress that arrives before the warning it follows has rendered", () => {
    const store = createMonthlyUsageProgressStore();
    const earlier = { ...monthlyWarning, usedDollars: 45 };
    store.track(earlier);
    store.track(monthlyWarning);
    store.apply(progress());
    expect(store.resolve(monthlyWarning)).toMatchObject({ usedDollars: 50.39 });
    // The replaced warning never shows the newer warning's amount.
    expect(store.resolve(earlier)).toBe(earlier);
  });

  it("never creates a warning, including after a dismissal or chat change", () => {
    const store = createMonthlyUsageProgressStore();
    const listener = jest.fn();
    store.subscribe(listener);
    store.apply(progress());

    store.track(monthlyWarning);
    store.track(null);
    store.apply(progress());

    expect(listener).not.toHaveBeenCalled();
    expect(store.resolve(monthlyWarning)).toBe(monthlyWarning);
  });

  it.each<[string, RateLimitWarningData]>([
    [
      "extra usage",
      {
        warningType: "extra-usage-active",
        bucketType: "monthly",
        resetTime,
        subscription: "pro",
        capReason: "extra_usage_active",
      },
    ],
    [
      "a spend cap",
      {
        warningType: "agent-run-spend-cap",
        resetTime,
        subscription: "pro",
        mode: "agent",
        runCostDollars: 1,
        runCapDollars: 1,
        monthlyRemainingDollars: 9,
        capBasis: "scheduled_run",
        premiumContinuationAllowed: false,
      },
    ],
    [
      "the paid daily free allowance",
      {
        warningType: "paid-daily-free-allowance",
        resetTime,
        subscription: "pro",
        mode: "agent",
        costLimitDollars: 60,
        usedDollars: 50.38,
      },
    ],
    ["a cut-off", { ...monthlyWarning, remainingPercent: 0, cutOff: true }],
    [
      "the extra usage spending limit",
      { ...monthlyWarning, capReason: "extra_usage_cap" },
    ],
    ["Free", { ...monthlyWarning, subscription: "free" }],
    ["a daily bucket", { ...monthlyWarning, bucketType: "daily" }],
    [
      "the Free intro allowance",
      { ...monthlyWarning, allowancePeriod: "intro" },
    ],
  ])("leaves %s warnings unchanged", (_, warning) => {
    const { store, listener } = trackedStore(warning);
    store.apply(progress());
    expect(listener).not.toHaveBeenCalled();
    expect(store.resolve(warning)).toBe(warning);
  });

  it.each([
    ["another billing period", { resetTime: "2027-01-31T00:00:00.000Z" }],
    ["another plan limit", { limitDollars: 100 }],
    ["an exhausted bucket", { remainingPercent: 0 }],
    ["an amount above the limit", { usedDollars: 61 }],
    ["a malformed amount", { usedDollars: "50.39" }],
  ])("ignores progress for %s", (_, overrides) => {
    const { store, listener } = trackedStore(monthlyWarning);
    store.apply(progress(overrides));
    expect(listener).not.toHaveBeenCalled();
    expect(store.resolve(monthlyWarning)).toBe(monthlyWarning);
  });
});
