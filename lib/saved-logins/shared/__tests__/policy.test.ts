/** @jest-environment node */
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: (...args: unknown[]) =>
    mockDecision(...args),
}));
import { SAVED_TEST_LOGINS_FLAG, isSavedTestLoginsEnabled } from "../policy";

const mockDecision = jest.fn();

describe("saved test logins flag", () => {
  afterEach(() => {
    jest.useRealTimers();
    mockDecision.mockReset();
  });

  it("is on only for an explicit true, read without an exposure event", async () => {
    mockDecision.mockResolvedValue(true);
    await expect(isSavedTestLoginsEnabled("user-1")).resolves.toBe(true);
    expect(mockDecision).toHaveBeenCalledWith(
      SAVED_TEST_LOGINS_FLAG,
      "user-1",
      undefined,
      { sendFeatureFlagEvents: false },
    );
    expect(SAVED_TEST_LOGINS_FLAG).toBe("saved_test_logins_v1");
  });

  it.each([
    ["false", false],
    ["no decision (PostHog not configured)", null],
  ])("is off for %s", async (_label, value) => {
    mockDecision.mockResolvedValue(value);
    await expect(isSavedTestLoginsEnabled("user-1")).resolves.toBe(false);
  });

  it.each(["", "   ", "\t\n"])(
    "is off for an empty user id without asking PostHog (%j)",
    async (userId) => {
      mockDecision.mockResolvedValue(true);
      await expect(isSavedTestLoginsEnabled(userId)).resolves.toBe(false);
      expect(mockDecision).not.toHaveBeenCalled();
    },
  );

  it("fails closed when evaluation throws", async () => {
    mockDecision.mockRejectedValue(new Error("network"));
    await expect(isSavedTestLoginsEnabled("user-1")).resolves.toBe(false);
  });

  it("fails closed after one second when evaluation hangs", async () => {
    jest.useFakeTimers();
    mockDecision.mockReturnValue(new Promise(() => {}));
    const decision = isSavedTestLoginsEnabled("user-1");
    jest.advanceTimersByTime(1_000);
    await expect(decision).resolves.toBe(false);
  });
});
