/** @jest-environment node */
const mockDecision = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: (...args: unknown[]) =>
    mockDecision(...args),
}));

import {
  FINDING_BOUNTY_REPORT_FLAG,
  isFindingBountyReportEnabled,
} from "../bounty-policy";
import { FINDING_HUNTS_FLAG, isFindingHuntsEnabled } from "../hunt-policy";
import {
  FINDING_INDEPENDENT_CHECK_FLAG,
  isFindingIndependentCheckEnabled,
} from "../independent-check-policy";
import {
  FINDING_RETESTS_FLAG,
  isFindingRetestsEnabled,
} from "../retest-policy";

describe.each<[string, string, (userId: string) => Promise<boolean>]>([
  ["hunts", FINDING_HUNTS_FLAG, isFindingHuntsEnabled],
  ["retests", FINDING_RETESTS_FLAG, isFindingRetestsEnabled],
  [
    "independent check",
    FINDING_INDEPENDENT_CHECK_FLAG,
    isFindingIndependentCheckEnabled,
  ],
  [
    "bug bounty report",
    FINDING_BOUNTY_REPORT_FLAG,
    isFindingBountyReportEnabled,
  ],
])("the finding %s flag", (_name, flag, isEnabled) => {
  beforeEach(() => {
    jest.useRealTimers();
    mockDecision.mockReset();
  });

  it("enables on an explicit true, read without exposure events", async () => {
    mockDecision.mockResolvedValue(true);
    expect(await isEnabled("user-1")).toBe(true);
    expect(mockDecision).toHaveBeenCalledWith(flag, "user-1", undefined, {
      sendFeatureFlagEvents: false,
    });
  });

  test.each([false, null, "variant"])(
    "stays off when PostHog returns %j",
    async (decision) => {
      mockDecision.mockResolvedValue(decision);
      expect(await isEnabled("user-1")).toBe(false);
    },
  );

  it("fails closed when PostHog throws", async () => {
    mockDecision.mockRejectedValue(new Error("down"));
    expect(await isEnabled("user-1")).toBe(false);
  });

  it("fails closed when evaluation takes a second", async () => {
    jest.useFakeTimers();
    mockDecision.mockReturnValue(new Promise(() => {}));
    const decision = isEnabled("user-1");
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await decision).toBe(false);
  });

  test.each(["", "   "])(
    "returns false for the user id %j without asking PostHog",
    async (userId) => {
      mockDecision.mockResolvedValue(true);
      expect(await isEnabled(userId)).toBe(false);
      expect(mockDecision).not.toHaveBeenCalled();
    },
  );
});

it("keeps the flag names", () => {
  expect([
    FINDING_HUNTS_FLAG,
    FINDING_RETESTS_FLAG,
    FINDING_BOUNTY_REPORT_FLAG,
  ]).toEqual([
    "finding_variant_hunts_v1",
    "http_finding_retests_v1",
    "finding_bounty_report_v1",
  ]);
});
