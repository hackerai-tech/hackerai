import { describe, expect, it } from "@jest/globals";
import {
  FREE_ALLOWANCE_WEEK_MS,
  getFreeIntroAllowancePolicy,
  getFreeRecurringWeeklyAllowancePolicy,
  getFreeWeeklyAllowanceWindow,
  parseFreeAllowancePolicy,
} from "../free-allowance-period";

const HOUR_MS = 60 * 60 * 1000;
// Mid-afternoon signup: stages follow the account, not UTC midnight.
const anchor = Date.parse("2026-12-03T15:30:12.345Z");

describe("free capped-refill stage", () => {
  it.each([
    ["at signup", anchor, "refill"],
    // A worker clock slightly behind the WorkOS signup time.
    ["before signup", anchor - 5_000, "refill"],
    ["just before the refill", anchor + 168 * HOUR_MS - 1, "refill"],
    ["exactly at the refill", anchor + 168 * HOUR_MS, "intro"],
    [
      "across the UTC month boundary",
      Date.parse("2027-01-01T00:00:00Z"),
      "intro",
    ],
    ["just before day 30", anchor + 30 * 24 * HOUR_MS - 1, "intro"],
  ] as const)("is %s → %s", (_label, now, period) => {
    expect(getFreeIntroAllowancePolicy(anchor, now)).toEqual({
      period,
      anchorMs: anchor,
    });
  });

  it("returns to the monthly allowance from day 30", () => {
    expect(
      getFreeIntroAllowancePolicy(anchor, anchor + 30 * 24 * HOUR_MS),
    ).toBeUndefined();
  });
});

describe("legacy free weekly allowance window", () => {
  it.each([
    ["at signup", anchor, anchor],
    [
      "just before the first reset",
      anchor + FREE_ALLOWANCE_WEEK_MS - 1,
      anchor,
    ],
    [
      "exactly at the first reset",
      anchor + FREE_ALLOWANCE_WEEK_MS,
      anchor + FREE_ALLOWANCE_WEEK_MS,
    ],
    [
      "across a month boundary",
      Date.parse("2027-01-01T00:00:00Z"),
      anchor + 4 * FREE_ALLOWANCE_WEEK_MS,
    ],
    ["before signup", anchor - 5_000, anchor],
  ])("anchors the window %s", (_label, now, expectedStart) => {
    expect(getFreeWeeklyAllowanceWindow(anchor, now)).toEqual({
      period: "weekly",
      windowStartMs: expectedStart,
      resetMs: expectedStart + FREE_ALLOWANCE_WEEK_MS,
    });
  });
});

describe("free allowance policy task payloads", () => {
  it.each([
    ["a capped-refill stage", { period: "refill", anchorMs: anchor }],
    ["the intro stage", { period: "intro", anchorMs: anchor }],
    [
      "an in-flight legacy weekly window",
      getFreeWeeklyAllowanceWindow(anchor, Date.now()),
    ],
    [
      "a recurring weekly window",
      getFreeRecurringWeeklyAllowancePolicy(anchor, Date.now()),
    ],
  ])("round-trips %s", (_label, policy) => {
    expect(
      parseFreeAllowancePolicy(JSON.parse(JSON.stringify(policy))),
    ).toEqual(policy);
  });

  it.each([
    ["an old payload without the field", undefined],
    ["an unknown period", { period: "daily", windowStartMs: 1, resetMs: 2 }],
    [
      "a weekly window that is not one week",
      { period: "weekly", windowStartMs: anchor, resetMs: anchor + 1 },
    ],
    [
      "a non-integer weekly start",
      {
        period: "weekly",
        windowStartMs: "1",
        resetMs: 1 + FREE_ALLOWANCE_WEEK_MS,
      },
    ],
    ["a refill stage without its signup", { period: "refill" }],
    ["an intro stage with a string signup", { period: "intro", anchorMs: "1" }],
    [
      "a recurring window off the signup's 168-hour grid",
      {
        period: "recurring_weekly",
        anchorMs: anchor,
        windowStartMs: anchor + FREE_ALLOWANCE_WEEK_MS + 1,
      },
    ],
    [
      "a recurring window before signup",
      {
        period: "recurring_weekly",
        anchorMs: anchor,
        windowStartMs: anchor - FREE_ALLOWANCE_WEEK_MS,
      },
    ],
    [
      // Older workers must never read it as the legacy weekly arm, and this
      // worker never reads a legacy window as recurring.
      "a recurring window without its signup",
      { period: "recurring_weekly", windowStartMs: anchor },
    ],
  ])("keeps the monthly policy for %s", (_label, value) => {
    expect(parseFreeAllowancePolicy(value)).toBeUndefined();
  });
});
