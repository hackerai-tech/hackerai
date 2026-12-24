/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { ChatSDKError } from "@/lib/errors";
const mockStore = {
  pttl: jest.fn<any>(),
  eval: jest.fn<any>(),
  del: jest.fn<any>(),
};
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => mockStore,
}));

const {
  buildAgentContinuationGuardKey,
  clearAgentContinuationStrikes,
  isPreModelMonthlyExhaustion,
  readAgentContinuationPause,
  recordAgentContinuationEarlyFailure,
} =
  require("../agent-continuation-guard") as typeof import("../agent-continuation-guard");

describe("the guard scope", () => {
  const scope = {
    userId: "user-1",
    chatId: "chat-1",
    chatUpdateTime: 1_000,
    subscription: "pro" as const,
    selectedModel: undefined,
    extraUsageConfig: {
      enabled: true,
      hasBalance: true,
      balanceDollars: 12.5,
      autoReloadEnabled: false,
    },
  };

  it("keeps retries isolated by owner, chat, plan, model and available credits", () => {
    const key = buildAgentContinuationGuardKey(scope);
    for (const change of [
      { userId: "user-2" },
      { chatId: "chat-2" },
      { subscription: "ultra" as const },
      { selectedModel: "hackerai-max" as const },
      { extraUsageConfig: { ...scope.extraUsageConfig, balanceDollars: 20 } },
      {
        extraUsageConfig: {
          ...scope.extraUsageConfig,
          autoReloadEnabled: true,
        },
      },
      { extraUsageConfig: undefined },
    ])
      expect(buildAgentContinuationGuardKey({ ...scope, ...change })).not.toBe(
        key,
      );
  });
});

describe("guard storage", () => {
  const key = "0123456789abcdef0123456789abcdef";
  afterEach(() => {
    jest.useRealTimers();
  });
  it("reads the same pause a worker can open, with stable, anonymous run identities", async () => {
    for (const run of ["run_a", "run_a", "run_b"])
      await recordAgentContinuationEarlyFailure(key, run);
    const [, [strike, pause], [digest]] = mockStore.eval.mock.calls[0] as [
      string,
      string[],
      string[],
    ];
    expect(digest).not.toContain("run_a");
    expect(mockStore.eval.mock.calls[1][2][0]).toBe(digest);
    expect(mockStore.eval.mock.calls[2][2][0]).not.toBe(digest);
    mockStore.pttl.mockResolvedValue(1000);
    expect(await readAgentContinuationPause(key)).toBe(1000);
    expect(mockStore.pttl).toHaveBeenCalledWith(pause);
    await clearAgentContinuationStrikes(key);
    expect(mockStore.del).toHaveBeenCalledWith(strike);
    expect(strike).not.toBe(pause);
  });
  it("bounded reads and writes preserve admission and worker cleanup during a store outage", async () => {
    jest.useFakeTimers();
    mockStore.pttl.mockReturnValue(new Promise(() => {}));
    mockStore.eval.mockRejectedValue(new Error("down"));
    mockStore.del.mockRejectedValue(new Error("down"));
    const result = readAgentContinuationPause(key);
    await jest.advanceTimersByTimeAsync(300);
    expect(await result).toBe(0);
    await expect(
      recordAgentContinuationEarlyFailure(key, "run"),
    ).resolves.toBeUndefined();
    await expect(clearAgentContinuationStrikes(key)).resolves.toBeUndefined();
  });
});

describe("which early failures count", () => {
  const monthlyLimit = () =>
    new ChatSDKError("rate_limit:chat", "Monthly usage limit reached.", {
      capReason: "monthly_exhausted",
    });

  it("counts the pre-model monthly limit only when the rescue declined it unchanged", () => {
    const declined = monthlyLimit();
    expect(isPreModelMonthlyExhaustion(declined, declined)).toBe(true);

    // A rescue lookup failure or a later limit is a different error.
    expect(isPreModelMonthlyExhaustion(monthlyLimit(), declined)).toBe(false);
    expect(isPreModelMonthlyExhaustion(declined, undefined)).toBe(false);
    expect(isPreModelMonthlyExhaustion(undefined, undefined)).toBe(false);

    const otherCap = new ChatSDKError("rate_limit:chat", "Extra usage cap.", {
      capReason: "extra_usage_cap",
    });
    expect(isPreModelMonthlyExhaustion(otherCap, otherCap)).toBe(false);

    // An unavailable rate-limit service is infrastructure, not a limit.
    const outage = new ChatSDKError(
      "rate_limit:chat",
      "Rate limiting service unavailable.",
      { capReason: "monthly_exhausted" },
    );
    expect(isPreModelMonthlyExhaustion(outage, outage)).toBe(false);
  });
});
