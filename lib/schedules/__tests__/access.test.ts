/** @jest-environment node */
import { describe, expect, it, jest } from "@jest/globals";
import { canAgentUseSchedules, canUseSchedules } from "../access";

describe("schedule access", () => {
  it("is available on paid plans only", () => {
    expect(canUseSchedules("pro")).toBe(true);
    expect(canUseSchedules("free")).toBe(false);
  });

  it("uses the resolved current plan for Agent calls", async () => {
    await expect(canAgentUseSchedules(Promise.resolve("pro"))).resolves.toBe(
      true,
    );
    await expect(canAgentUseSchedules(Promise.resolve("free"))).resolves.toBe(
      false,
    );
  });

  it("fails closed when the plan lookup fails or hangs", async () => {
    await expect(
      canAgentUseSchedules(Promise.reject(new Error("down"))),
    ).resolves.toBe(false);
    jest.useFakeTimers();
    try {
      const pending = canAgentUseSchedules(new Promise(() => {}));
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
