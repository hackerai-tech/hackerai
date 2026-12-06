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

describe("bug bounty report rollout", () => {
  beforeEach(() => {
    jest.useRealTimers();
    mockDecision.mockReset();
  });

  it("enables only on an explicit true assignment without exposure events", async () => {
    mockDecision.mockResolvedValue(true);
    expect(await isFindingBountyReportEnabled("user-1")).toBe(true);
    expect(mockDecision).toHaveBeenCalledWith(
      FINDING_BOUNTY_REPORT_FLAG,
      "user-1",
      undefined,
      { sendFeatureFlagEvents: false },
    );
    mockDecision.mockResolvedValue("variant");
    expect(await isFindingBountyReportEnabled("user-1")).toBe(false);
  });

  test.each(["", "   "])(
    "returns false for the user id %j without asking PostHog",
    async (userId) => {
      mockDecision.mockResolvedValue(true);
      expect(await isFindingBountyReportEnabled(userId)).toBe(false);
      expect(mockDecision).not.toHaveBeenCalled();
    },
  );

  it("fails closed on errors", async () => {
    mockDecision.mockRejectedValue(new Error("down"));
    expect(await isFindingBountyReportEnabled("user-1")).toBe(false);
  });

  it("fails closed when evaluation is slow", async () => {
    jest.useFakeTimers();
    mockDecision.mockReturnValue(new Promise(() => {}));
    const decision = isFindingBountyReportEnabled("user-1");
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await decision).toBe(false);
  });
});
