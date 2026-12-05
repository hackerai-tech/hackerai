/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const flag = jest.fn<any>();
const variant = jest.fn<any>();
const retests = jest.fn<any>();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogFeatureFlagForUser: (...args: unknown[]) => flag(...args),
  getPostHogFeatureFlagVariantForUser: (...args: unknown[]) => variant(...args),
}));
jest.mock("@/lib/findings/retest-policy", () => ({
  isFindingRetestsEnabled: (...args: unknown[]) => retests(...args),
}));

const {
  canAgentUseSchedules,
  canUseRetestReminders,
  getRetestReminderArm,
} = require("../access");

describe("canAgentUseSchedules", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    flag.mockResolvedValue(true);
  });

  it("uses the resolved current plan", async () => {
    await expect(
      canAgentUseSchedules("user-1", Promise.resolve("pro")),
    ).resolves.toBe(true);
    await expect(
      canAgentUseSchedules("user-1", Promise.resolve("free")),
    ).resolves.toBe(false);
  });

  it("fails closed when the plan lookup fails or the check hangs", async () => {
    await expect(
      canAgentUseSchedules("user-1", Promise.reject(new Error("down"))),
    ).resolves.toBe(false);
    jest.useFakeTimers();
    try {
      flag.mockReturnValue(new Promise(() => {}));
      const pending = canAgentUseSchedules("user-1", "pro");
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("canUseRetestReminders", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    flag.mockResolvedValue(true);
    retests.mockResolvedValue(true);
    variant.mockResolvedValue("test");
  });

  it("offers reminders to paid users in the test arm without recording exposure", async () => {
    await expect(canUseRetestReminders("user-1", "pro")).resolves.toBe(true);
    // Assignment is by user and read silently; the browser records exposure.
    expect(variant).toHaveBeenCalledWith(
      "finding_retest_reminders_v1",
      "user-1",
      { sendFeatureFlagEvents: false },
    );
  });

  it("counts the control arm as in the experiment without turning reminders on", async () => {
    variant.mockResolvedValue("control");
    await expect(getRetestReminderArm("user-1", "pro")).resolves.toBe(
      "control",
    );
    await expect(canUseRetestReminders("user-1", "pro")).resolves.toBe(false);

    // A flag that is off, or any other value, is not an arm.
    variant.mockResolvedValue(undefined);
    await expect(getRetestReminderArm("user-1", "pro")).resolves.toBeNull();
    variant.mockResolvedValue("holdout-2");
    await expect(getRetestReminderArm("user-1", "pro")).resolves.toBeNull();
    // An arm without the two existing rollouts is not eligible either.
    variant.mockResolvedValue("control");
    retests.mockResolvedValue(false);
    await expect(getRetestReminderArm("user-1", "pro")).resolves.toBeNull();
  });

  it("never evaluates the experiment for free users", async () => {
    await expect(canUseRetestReminders("user-1", "free")).resolves.toBe(false);
    expect(variant).not.toHaveBeenCalled();
  });

  it.each([
    ["the control arm", () => variant.mockResolvedValue("control")],
    ["an unassigned user", () => variant.mockResolvedValue(undefined)],
    ["schedules being off", () => flag.mockResolvedValue(false)],
    ["Agent retests being off", () => retests.mockResolvedValue(false)],
    ["a failed flag read", () => variant.mockRejectedValue(new Error("down"))],
  ])("hides reminders for %s", async (_case, arrange) => {
    arrange();
    await expect(canUseRetestReminders("user-1", "pro")).resolves.toBe(false);
  });

  it("fails closed when the flag read hangs", async () => {
    jest.useFakeTimers();
    try {
      variant.mockReturnValue(new Promise(() => {}));
      const pending = canUseRetestReminders("user-1", "pro");
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
