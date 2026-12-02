/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const flag = jest.fn<any>();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogFeatureFlagForUser: (...args: unknown[]) => flag(...args),
}));

const { canAgentUseSchedules } = require("../access");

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
