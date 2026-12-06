import { describe, expect, it } from "@jest/globals";
import {
  FREE_ALLOWANCE_WEEK_MS,
  getFreeWeeklyAllowanceWindow,
  parseFreeAllowancePolicy,
} from "../free-allowance-period";

describe("free weekly allowance window", () => {
  // Mid-afternoon signup: resets follow the account, not UTC midnight or Monday.
  const anchor = Date.parse("2026-12-03T15:30:12.345Z");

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
    // A worker clock slightly behind the WorkOS signup time stays in week one.
    ["before signup", anchor - 5_000, anchor],
  ])("anchors the window %s", (_label, now, expectedStart) => {
    expect(getFreeWeeklyAllowanceWindow(anchor, now)).toEqual({
      period: "weekly",
      windowStartMs: expectedStart,
      resetMs: expectedStart + FREE_ALLOWANCE_WEEK_MS,
    });
  });

  it("round-trips a window through a task payload", () => {
    const window = getFreeWeeklyAllowanceWindow(anchor, Date.now());
    expect(
      parseFreeAllowancePolicy(JSON.parse(JSON.stringify(window))),
    ).toEqual(window);
  });

  it.each([
    ["an old payload without the field", undefined],
    ["an unknown period", { period: "daily", windowStartMs: 1, resetMs: 2 }],
    [
      "a window that is not one week",
      { period: "weekly", windowStartMs: anchor, resetMs: anchor + 1 },
    ],
    [
      "a non-integer start",
      {
        period: "weekly",
        windowStartMs: "1",
        resetMs: 1 + FREE_ALLOWANCE_WEEK_MS,
      },
    ],
  ])("keeps the monthly policy for %s", (_label, value) => {
    expect(parseFreeAllowancePolicy(value)).toBeUndefined();
  });
});
