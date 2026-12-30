import { describe, expect, it } from "@jest/globals";
import {
  TEAM_EXTRA_USAGE_STATUS_SWR_KEY,
  isTeamExtraUsageAvailable,
  isTeamExtraUsageStatusKey,
  type TeamExtraUsageStatusResponse,
} from "../team-extra-usage-status";

const baseStatus: TeamExtraUsageStatusResponse = {
  enabled: true,
  balanceDollars: 25,
  autoReloadEnabled: false,
  monthlyCapDollars: 200,
  monthlySpentDollars: 40,
  memberDisabled: false,
  memberMonthlyLimitDollars: 50,
  memberMonthlySpentDollars: 10,
  monthlyRemainingDollars: 40,
  isAdmin: true,
};

describe("isTeamExtraUsageAvailable", () => {
  it("returns true when enabled with positive balance and remaining cap", () => {
    expect(isTeamExtraUsageAvailable(baseStatus)).toBe(true);
  });

  it("returns true when balance is zero but auto-reload is enabled", () => {
    expect(
      isTeamExtraUsageAvailable({
        ...baseStatus,
        balanceDollars: 0,
        autoReloadEnabled: true,
      }),
    ).toBe(true);
  });

  it("returns false when status is missing, disabled, or member is paused", () => {
    expect(isTeamExtraUsageAvailable(undefined)).toBe(false);
    expect(isTeamExtraUsageAvailable(null)).toBe(false);
    expect(isTeamExtraUsageAvailable({ ...baseStatus, enabled: false })).toBe(
      false,
    );
    expect(
      isTeamExtraUsageAvailable({ ...baseStatus, memberDisabled: true }),
    ).toBe(false);
  });

  it("returns false when balance is zero and auto-reload is disabled", () => {
    expect(
      isTeamExtraUsageAvailable({
        ...baseStatus,
        balanceDollars: 0,
        autoReloadEnabled: false,
      }),
    ).toBe(false);
  });

  it("returns false when server-reported monthlyRemainingDollars is zero", () => {
    expect(
      isTeamExtraUsageAvailable({
        ...baseStatus,
        monthlyRemainingDollars: 0,
      }),
    ).toBe(false);
  });

  it("returns true when monthly caps are unset (monthlyRemainingDollars null)", () => {
    expect(
      isTeamExtraUsageAvailable({
        ...baseStatus,
        monthlyCapDollars: null,
        memberMonthlyLimitDollars: null,
        monthlyRemainingDollars: null,
      }),
    ).toBe(true);
  });

  it("falls back to team and member cap math when monthlyRemainingDollars is omitted", () => {
    const { monthlyRemainingDollars: _omitted, ...withoutRemaining } =
      baseStatus;
    expect(isTeamExtraUsageAvailable(withoutRemaining)).toBe(true);
    expect(
      isTeamExtraUsageAvailable({
        ...withoutRemaining,
        monthlySpentDollars: 200,
      }),
    ).toBe(false);
    expect(
      isTeamExtraUsageAvailable({
        ...withoutRemaining,
        memberMonthlySpentDollars: 50,
      }),
    ).toBe(false);
  });
});

describe("isTeamExtraUsageStatusKey", () => {
  it("matches only array keys with the team status prefix", () => {
    expect(
      isTeamExtraUsageStatusKey([
        TEAM_EXTRA_USAGE_STATUS_SWR_KEY,
        "user_1",
        "org_1",
        "team",
      ]),
    ).toBe(true);
    expect(isTeamExtraUsageStatusKey(["other-key", "user_1"])).toBe(false);
    expect(isTeamExtraUsageStatusKey(TEAM_EXTRA_USAGE_STATUS_SWR_KEY)).toBe(
      false,
    );
  });
});
