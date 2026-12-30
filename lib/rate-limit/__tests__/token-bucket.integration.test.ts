/**
 * Tests for token-bucket async functions.
 *
 * These tests use jest.isolateModules() to get fresh module instances
 * with fully mocked dependencies (Redis, Ratelimit, extra-usage).
 * No real external services are called.
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import { withExtraUsageBillingForModel } from "@/types/chat";

describe("token-bucket async functions", () => {
  // Mock functions we can control
  const mockCreateRedisClient = jest.fn();
  const mockLimitFn = jest.fn();
  const mockHgetFn = jest.fn();
  const mockHgetallFn = jest.fn();
  const mockHsetFn = jest.fn();
  const mockExistsFn = jest.fn();
  const mockEvalFn = jest.fn();
  const mockDelFn = jest.fn();
  const mockSetFn = jest.fn();
  const mockExpireFn = jest.fn();
  const mockScanFn = jest.fn();
  const mockDeductFromBalance = jest.fn();
  const mockRefundToBalance = jest.fn();
  const mockDeductFromTeamBalance = jest.fn();
  const mockRefundToTeamBalance = jest.fn();
  const held = (remainingPoints: number) => ({
    cycleId: "cycle",
    remainingPoints,
  });
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();

    // Default mock responses
    mockLimitFn.mockResolvedValue({
      success: true,
      remaining: 10000,
      reset: Date.now() + 3600000,
      limit: 10000,
    });
    mockHgetFn.mockResolvedValue(null);
    mockHgetallFn.mockResolvedValue(null);
    mockHsetFn.mockResolvedValue(1);
    mockExistsFn.mockResolvedValue(1);
    mockEvalFn.mockResolvedValue([-1, -1, 0]);
    mockDelFn.mockResolvedValue(1);
    mockSetFn.mockResolvedValue("OK");
    mockExpireFn.mockResolvedValue(1);
    mockScanFn.mockResolvedValue(["0", []]);
    mockDeductFromBalance.mockResolvedValue({
      success: true,
      newBalanceDollars: 10,
      insufficientFunds: false,
      monthlyCapExceeded: false,
    });
    mockRefundToBalance.mockResolvedValue({
      success: true,
      newBalanceDollars: 10,
    });
    mockDeductFromTeamBalance.mockResolvedValue({
      success: true,
      newBalanceDollars: 10,
      insufficientFunds: false,
      monthlyCapExceeded: false,
    });
    mockRefundToTeamBalance.mockResolvedValue({
      success: true,
      newBalanceDollars: 10,
    });
    mockCreateRedisClient.mockReturnValue({
      hget: mockHgetFn,
      hgetall: mockHgetallFn,
      hset: mockHsetFn,
      exists: mockExistsFn,
      eval: mockEvalFn,
      del: mockDelFn,
      set: mockSetFn,
      expire: mockExpireFn,
      scan: mockScanFn,
    });
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  const getIsolatedModule = () => {
    let isolatedModule: typeof import("../token-bucket");

    jest.isolateModules(() => {
      // Mock dependencies INSIDE isolateModules
      const MockRatelimit = jest.fn().mockImplementation(() => ({
        limit: mockLimitFn,
      }));
      // Add static method used by the code
      (MockRatelimit as any).tokenBucket = jest.fn().mockReturnValue({});

      jest.doMock("../paid-bucket", () => ({
        limitPaidBucket: (
          _redis: unknown,
          key: string,
          _tierMax: number,
          rate: number,
          _nowMs: number,
          allowPartial: boolean,
        ) =>
          mockLimitFn(key.replace("usage:monthly:", ""), {
            rate,
            ...(allowPartial && { allowPartial }),
          }),
      }));

      jest.doMock("@upstash/ratelimit", () => ({
        Ratelimit: MockRatelimit,
      }));

      jest.doMock("@upstash/redis", () => ({
        Redis: jest.fn().mockImplementation(() => ({
          hget: mockHgetFn,
          hgetall: mockHgetallFn,
          hset: mockHsetFn,
          exists: mockExistsFn,
          eval: mockEvalFn,
          del: mockDelFn,
          set: mockSetFn,
          expire: mockExpireFn,
          scan: mockScanFn,
        })),
      }));

      jest.doMock("../redis", () => ({
        createRedisClient: mockCreateRedisClient,
        formatTimeRemaining: jest.fn(() => "5 hours"),
      }));

      jest.doMock("../../extra-usage", () => ({
        deductFromBalance: mockDeductFromBalance,
        refundToBalance: mockRefundToBalance,
        deductFromTeamBalance: mockDeductFromTeamBalance,
        refundToTeamBalance: mockRefundToTeamBalance,
      }));

      // Now require the module with fresh mocks
      isolatedModule = require("../token-bucket");
    });

    return isolatedModule!;
  };

  describe("deleteUserRateLimitKeys", () => {
    it("preserves email-scoped usage when deleting an account", async () => {
      const { deleteUserRateLimitKeys } = getIsolatedModule();
      const identitySubject = "free_quota:v1:shared";
      mockScanFn.mockResolvedValueOnce(["0", ["usage:monthly:user-123:pro"]]);
      await expect(
        deleteUserRateLimitKeys("user-123", identitySubject),
      ).resolves.toBe(1);
      expect(mockScanFn).toHaveBeenCalledTimes(1);
      expect(mockDelFn).toHaveBeenCalledWith("usage:monthly:user-123:pro");
    });
  });

  describe("tier-change bucket migration", () => {
    const identity = {
      subscriptionId: "sub_upgrade",
      targetTier: "pro-plus" as const,
      transitionId: "in_upgrade",
    };

    const tierChangeState = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        version: 4,
        oldTier: "pro",
        oldPlanMax: 250_000,
        targetTier: "pro-plus",
        subscriptionId: "sub_upgrade",
        transitionId: "in_upgrade",
        remaining: 0,
        cycleAllocation: 250_000,
        consumedCredits:
          Number(overrides.cycleAllocation ?? 250_000) -
          Number(overrides.remaining ?? 0),
        resetAtMs: Date.now() + 12 * 24 * 60 * 60 * 1000,
        ...overrides,
      });

    it("atomically stashes the real cycle state and deletes the old bucket", async () => {
      const resetAtMs = Date.now() + 12 * 24 * 60 * 60 * 1000;
      const state = tierChangeState({ resetAtMs });
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 0,
        reset: resetAtMs,
        limit: 250_000,
      });
      mockEvalFn.mockResolvedValueOnce(state);
      const { stashTierChangeBucketState } = getIsolatedModule();

      await expect(
        stashTierChangeBucketState("user-123", "pro", { identity }),
      ).resolves.toEqual(JSON.parse(state));

      expect(mockLimitFn).toHaveBeenCalledWith("user-123:pro", { rate: 0 });
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining('redis.call("SET", stashKey'),
        [
          "usage:monthly:user-123:pro",
          "upgrade:carryover:user-123:in_upgrade",
          "upgrade:carryover:user-123:in_upgrade:completed",
        ],
        [
          250_000,
          resetAtMs,
          "pro",
          86_400,
          "sub_upgrade",
          "pro-plus",
          "in_upgrade",
          250_000,
          290_000,
        ],
      );
    });

    it("uses a price-specific old-cycle allocation when metadata is absent", async () => {
      const resetAtMs = Date.now() + 12 * 24 * 60 * 60 * 1000;
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 50_000,
        reset: resetAtMs,
        limit: 250_000,
      });
      mockEvalFn.mockResolvedValueOnce(
        tierChangeState({
          remaining: 50_000,
          cycleAllocation: 200_000,
          oldPlanMax: 200_000,
          resetAtMs,
        }),
      );
      const { stashTierChangeBucketState } = getIsolatedModule();

      await stashTierChangeBucketState("user-123", "pro", {
        identity,
        oldCycleAllocationPoints: 200_000,
      });

      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        [
          200_000,
          resetAtMs,
          "pro",
          86_400,
          "sub_upgrade",
          "pro-plus",
          "in_upgrade",
          250_000,
          290_000,
        ],
      );
    });

    it("forwards $29 oldCycleMax alongside the $25 fail-closed default when stashing a $29 Pro upgrade", async () => {
      const resetAtMs = Date.now() + 12 * 24 * 60 * 60 * 1000;
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 280_000,
        reset: resetAtMs,
        limit: 290_000,
      });
      mockEvalFn.mockResolvedValueOnce(
        tierChangeState({
          remaining: 280_000,
          cycleAllocation: 290_000,
          oldPlanMax: 290_000,
          consumedCredits: 10_000,
          resetAtMs,
        }),
      );
      const { stashTierChangeBucketState } = getIsolatedModule();

      const stashed = await stashTierChangeBucketState("user-123", "pro", {
        identity,
        oldCycleAllocationPoints: 290_000,
      });

      expect(stashed?.consumedCredits).toBe(10_000);
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        [
          290_000,
          resetAtMs,
          "pro",
          86_400,
          "sub_upgrade",
          "pro-plus",
          "in_upgrade",
          250_000,
          290_000,
        ],
      );
    });

    it("applies only the prorated Pro→Pro+ difference and preserves reset", async () => {
      const resetAtMs = Date.now() + 12 * 24 * 60 * 60 * 1000;
      const periodEndSeconds = Math.ceil(resetAtMs / 1000);
      mockEvalFn
        .mockResolvedValueOnce(tierChangeState({ resetAtMs }))
        .mockResolvedValueOnce([1, 145_535]);
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      const result = await applyProratedTierChangeBucket(
        "user-123",
        "pro-plus",
        {
          identity,
          proratedRatio: 0.41581478,
          periodEndSeconds,
        },
      );

      expect(result).toMatchObject({
        consumedCredits: 250_000,
        incrementalCredits: 145_535,
        cycleAllocation: 395_535,
        remainingCredits: 145_535,
        proratedRatio: 0.41581478,
      });
      expect(mockEvalFn).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('redis.call("DEL", stashKey, claimKey)'),
        [
          "usage:monthly:user-123:pro-plus",
          "upgrade:carryover:user-123:in_upgrade",
          "upgrade:carryover:user-123:in_upgrade:claim",
          "upgrade:carryover:user-123:in_upgrade:completed",
        ],
        expect.arrayContaining([
          tierChangeState({ resetAtMs }),
          145_535,
          395_535,
          600_000,
        ]),
      );
      expect(mockLimitFn).not.toHaveBeenCalled();
      expect(mockHsetFn).not.toHaveBeenCalled();
    });

    it("uses the old plan ceiling for a chained upgrade with prior spend", async () => {
      const chainedIdentity = {
        subscriptionId: "sub_upgrade",
        targetTier: "ultra" as const,
        transitionId: "in_second_upgrade",
      };
      mockEvalFn
        .mockResolvedValueOnce(
          tierChangeState({
            oldTier: "pro-plus",
            oldPlanMax: 600_000,
            targetTier: "ultra",
            transitionId: "in_second_upgrade",
            cycleAllocation: 425_000,
            remaining: 175_000,
          }),
        )
        .mockResolvedValueOnce([1, 525_000]);
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      const result = await applyProratedTierChangeBucket("user-123", "ultra", {
        identity: chainedIdentity,
        proratedRatio: 0.25,
      });

      expect(result).toMatchObject({
        consumedCredits: 250_000,
        incrementalCredits: 350_000,
        cycleAllocation: 775_000,
        remainingCredits: 525_000,
      });
      expect(mockEvalFn.mock.calls[1][2]).toEqual(
        expect.arrayContaining([525_000, 775_000]),
      );
    });

    it.each([{ monthlyPeriodEnd: true }, { monthlyPeriodEnd: false }])(
      "preserves the stashed deadline only for monthly tier changes ($monthlyPeriodEnd)",
      async ({ monthlyPeriodEnd }) => {
        const resetAtMs = Date.now() + 12 * 24 * 60 * 60 * 1000;
        mockEvalFn
          .mockResolvedValueOnce(tierChangeState({ resetAtMs }))
          .mockResolvedValueOnce([1, 100_000]);
        const { applyProratedTierChangeBucket } = getIsolatedModule();

        await applyProratedTierChangeBucket("user-123", "pro-plus", {
          identity,
          ...(monthlyPeriodEnd && {
            periodEndSeconds: Math.floor(Date.now() / 1000) - 60,
          }),
        });

        expect(mockEvalFn.mock.calls[1][2][8]).toBe(
          monthlyPeriodEnd ? Math.ceil(resetAtMs / 1000) * 1000 : 0,
        );
      },
    );

    it("does not create credits when no tier-change state exists", async () => {
      mockEvalFn.mockResolvedValueOnce(null);
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      await expect(
        applyProratedTierChangeBucket("user-123", "pro-plus", {
          identity,
          proratedRatio: 0.5,
        }),
      ).resolves.toBeNull();

      expect(mockDelFn).not.toHaveBeenCalled();
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("rejects an expired webhook deadline when the stash has no deadline", async () => {
      mockEvalFn.mockResolvedValueOnce(tierChangeState({ resetAtMs: 0 }));
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      await expect(
        applyProratedTierChangeBucket("user-123", "pro-plus", {
          identity,
          periodEndSeconds: Math.floor(Date.now() / 1000) - 60,
        }),
      ).resolves.toBeNull();
      expect(mockEvalFn).toHaveBeenCalledTimes(1);
    });

    it("does not let a delayed proration overwrite a newer cycle", async () => {
      mockEvalFn.mockResolvedValueOnce(
        tierChangeState({
          resetAtMs: Date.now() - 1_000,
        }),
      );
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      await expect(
        applyProratedTierChangeBucket("user-123", "pro-plus", {
          identity,
          periodEndSeconds: Math.floor(Date.now() / 1000) + 12 * 24 * 60 * 60,
        }),
      ).resolves.toBeNull();

      expect(mockDelFn).not.toHaveBeenCalled();
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("retains the stash and claim when the atomic replacement fails", async () => {
      const state = tierChangeState({
        remaining: 80_000,
      });
      mockEvalFn
        .mockResolvedValueOnce(state)
        .mockRejectedValueOnce(new Error("redis write failed"));
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      await expect(
        applyProratedTierChangeBucket("user-123", "pro-plus", {
          identity,
          proratedRatio: 1 / 3,
        }),
      ).rejects.toThrow("redis write failed");

      expect(mockSetFn).not.toHaveBeenCalled();
      expect(mockDelFn).not.toHaveBeenCalled();
    });

    it("does not let a different Stripe transition consume the stash", async () => {
      mockEvalFn.mockResolvedValueOnce(tierChangeState());
      const { applyProratedTierChangeBucket } = getIsolatedModule();

      await expect(
        applyProratedTierChangeBucket("user-123", "pro-plus", {
          identity: { ...identity, subscriptionId: "sub_other" },
          proratedRatio: 0.5,
        }),
      ).resolves.toBeNull();

      expect(mockEvalFn).toHaveBeenCalledTimes(1);
      expect(mockLimitFn).not.toHaveBeenCalled();
    });
  });

  describe("checkTokenBucketLimit", () => {
    it("should throw error for free tier users (safety check)", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      try {
        await checkTokenBucketLimit("user-123", "free", 1000);
        expect.fail("Should have thrown");
      } catch (error: any) {
        expect(error.cause).toContain("not available on the free tier");
      }
    });

    it("should return rate limit info for paid users", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      const result = await checkTokenBucketLimit("user-123", "pro", 1000);

      expect(result).toHaveProperty("remaining");
      expect(result).toHaveProperty("resetTime");
      expect(result).toHaveProperty("limit");
      expect(result.pointsDeducted).toBeDefined();
      expect(mockLimitFn).toHaveBeenCalled();
    });

    it("should skip paid rate limiting outside production when Redis is unavailable", async () => {
      mockCreateRedisClient.mockReturnValue(null);
      const { checkTokenBucketLimit } = getIsolatedModule();

      const result = await checkTokenBucketLimit("user-123", "pro", 1000);

      expect(result.rateLimitSkipped).toBe(true);
      expect(result.remaining).toBe(result.limit);
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should fail closed for paid users in production when Redis is unavailable", async () => {
      process.env.NODE_ENV = "production";
      mockCreateRedisClient.mockReturnValue(null);
      const { checkTokenBucketLimit } = getIsolatedModule();

      await expect(
        checkTokenBucketLimit("user-123", "pro", 1000),
      ).rejects.toMatchObject({
        type: "rate_limit",
        surface: "chat",
        cause: "Rate limiting service is not configured",
      });
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should throw rate limit error when limits exceeded", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      try {
        await checkTokenBucketLimit("user-123", "pro", 1000);
        expect.fail("Should have thrown");
      } catch (error: any) {
        expect(error.cause).toContain("usage limit");
        expect(error.metadata).toMatchObject({
          capReason: "monthly_exhausted",
          paidMonthlyExhaustion: true,
          addCreditAvailable: true,
          primaryCta: "add_credits",
          eligibleCtas: ["add_credits", "upgrade_plan"],
        });
      }
    });

    it.each([
      undefined,
      { enabled: true, hasBalance: false, autoReloadEnabled: false },
    ])(
      "finds an empty plan's exact refusal without a debit (extra usage %j)",
      async (extraUsageConfig) => {
        const { checkTokenBucketLimit, findExhaustedPlanError } =
          getIsolatedModule();
        const reset = Date.now() + 3600000;
        mockLimitFn.mockImplementation(async (_key: any, { rate }: any) => ({
          success: rate === 0,
          remaining: 0,
          reset,
          limit: 250000,
        }));

        const found = await findExhaustedPlanError(
          "user-123",
          "pro",
          extraUsageConfig,
        );
        expect(
          mockLimitFn.mock.calls.map(([, options]: any) => options),
        ).toEqual([{ rate: 0 }]);
        const refused: any = await checkTokenBucketLimit(
          "user-123",
          "pro",
          1000,
          extraUsageConfig,
        ).catch((error: unknown) => error);
        expect(found?.cause).toBe(refused.cause);
        expect(found?.metadata).toEqual(refused.metadata);
      },
    );

    it("uses extra usage when the exhausted allowance peek is unsuccessful", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      const result = await checkTokenBucketLimit("user-123", "pro", 1000, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
      });

      expect(mockDeductFromBalance).toHaveBeenCalled();
      expect(mockRefundToBalance).not.toHaveBeenCalled();
      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(result.pointsDeducted).toBe(0);
      expect(result.extraUsagePointsDeducted).toBeGreaterThan(0);
      expect(result.remaining).toBe(0);
    });

    it("charges the full request to extra usage without consuming included credits", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      mockLimitFn.mockResolvedValue({
        success: true,
        remaining: 10000,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      const result = await checkTokenBucketLimit("user-123", "pro", 1000, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
        chargeAllUsage: true,
      });

      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        expect.any(Number),
        undefined,
        result.extraUsageAdmissionOperationId,
      );
      expect(result.extraUsageAdmissionOperationId).toEqual(expect.any(String));
      expect(result.pointsDeducted).toBe(0);
      expect(result.extraUsagePointsDeducted).toBeGreaterThan(0);
      expect(result.remaining).toBe(10000);
      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(mockLimitFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ rate: 0 }),
      );
    });

    it("should return monthly nested field matching top-level fields", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      const result = await checkTokenBucketLimit("user-123", "pro", 1000);

      expect(result.monthly).toBeDefined();
      expect(result.monthly!.remaining).toBe(result.remaining);
      expect(result.monthly!.limit).toBe(result.limit);
      expect(result.monthly!.resetTime).toEqual(result.resetTime);
    });

    it("enforces a stored price-specific cycle allocation", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 199_993,
        reset: Date.now() + 3600000,
        limit: 200_000,
      });

      const result = await checkTokenBucketLimit("user-123", "pro", 1000);

      expect(mockEvalFn).not.toHaveBeenCalled();
      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(result.limit).toBe(200_000);
      expect(result.monthly?.limit).toBe(200_000);
    });

    it("should throw when the atomic monthly deduction is rejected", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      try {
        await checkTokenBucketLimit("user-123", "pro", 1000);
        expect.fail("Should have thrown");
      } catch (error: any) {
        expect(error.cause).toContain("monthly usage limit");
      }
      expect(mockLimitFn).toHaveBeenCalledTimes(1);
    });

    it.each(["denied", "throws"])(
      "retains the admission receipt ID when the included debit %s",
      async (failure) => {
        const { checkTokenBucketLimit } = getIsolatedModule();
        mockLimitFn.mockResolvedValueOnce({
          success: false,
          remaining: 3,
          reset: Date.now() + 3600000,
          limit: 250000,
        });
        if (failure === "denied") {
          mockLimitFn.mockResolvedValueOnce({
            success: false,
            remaining: 0,
            reset: Date.now() + 3600000,
            limit: 250000,
          });
        } else {
          mockLimitFn.mockRejectedValueOnce(
            new Error("Redis acknowledgement lost"),
          );
        }
        const error = await checkTokenBucketLimit("user-123", "pro", 1000, {
          enabled: true,
          hasBalance: true,
          autoReloadEnabled: false,
        }).catch((error) => error);
        const debit = mockDeductFromBalance.mock.calls[0];
        expect(debit).toBeDefined();
        expect(error.metadata.extraUsageAdmissionOperationId).toBe(debit[3]);
        expect(debit[3]).toEqual(expect.any(String));
        if (failure === "denied") {
          expect(mockRefundToBalance).toHaveBeenCalledWith(
            "user-123",
            debit[1],
            [
              {
                operationId: debit[3],
                amountPoints: debit[1],
                remainingPoints: 0,
              },
            ],
          );
        } else {
          expect(mockRefundToBalance).not.toHaveBeenCalled();
        }
      },
    );

    it("should throw monthly cap exceeded error when extra usage cap hit", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      mockDeductFromBalance.mockResolvedValue({
        success: false,
        newBalanceDollars: 0,
        insufficientFunds: true,
        monthlyCapExceeded: true,
      });

      try {
        await checkTokenBucketLimit("user-123", "pro", 1000, {
          enabled: true,
          hasBalance: true,
          autoReloadEnabled: false,
        });
        expect.fail("Should have thrown");
      } catch (error: any) {
        expect(error.cause).toContain("monthly extra usage spending limit");
        expect(error.metadata).toMatchObject({
          capReason: "extra_usage_cap",
          costGuardrail: true,
          addCreditAvailable: false,
          primaryCta: "increase_spending_limit",
          eligibleCtas: ["increase_spending_limit"],
        });
      }
    });

    it("should throw insufficient funds error when extra usage fails", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();

      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      mockDeductFromBalance.mockResolvedValue({
        success: false,
        newBalanceDollars: 0,
        insufficientFunds: true,
        monthlyCapExceeded: false,
      });

      try {
        await checkTokenBucketLimit("user-123", "pro", 1000, {
          enabled: true,
          hasBalance: true,
          autoReloadEnabled: false,
        });
        expect.fail("Should have thrown");
      } catch (error: any) {
        expect(error.cause).toContain("extra usage balance is empty");
      }
    });

    it("fails closed instead of converting an invalid reservation to a free request", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();
      await expect(
        checkTokenBucketLimit("user-123", "pro", Infinity),
      ).rejects.toMatchObject({ type: "rate_limit" });
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("rejects a large prompt when only an assumed cache hit would fit", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();
      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 200,
        reset: Date.now() + 3600000,
      });

      await expect(
        checkTokenBucketLimit(
          "user-123",
          "pro",
          100_000,
          undefined,
          "deepseek/deepseek-v4.1-flash-1214",
        ),
      ).rejects.toMatchObject({
        type: "rate_limit",
        metadata: { capReason: "monthly_exhausted" },
      });
      expect(mockLimitFn).toHaveBeenCalledTimes(1);
    });

    it("returns the unused reservation only after provider pricing confirms a cheaper prompt", async () => {
      const { checkTokenBucketLimit, deductUsage } = getIsolatedModule();
      const model = "deepseek/deepseek-v4.1-flash-1214";
      const reset = Date.now() + 3600000;
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 0,
        reset,
        includedUsageDebit: held(360),
      });
      const reservation = await checkTokenBucketLimit(
        "user-123",
        "pro",
        100_000,
        undefined,
        model,
      );
      expect(reservation.pointsDeducted).toBe(360);

      // A measured 85K cache read and 15K uncached input cost 61 points.
      const settled = await deductUsage(
        "user-123",
        "pro",
        100_000,
        100_000,
        0,
        undefined,
        0.00501,
        model,
        0,
        undefined,
        reservation,
        undefined,
        "warm",
      );
      expect(settled).toMatchObject({
        includedPointsDeducted: 61,
        includedUsageDebit: held(61),
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        ["usage-refund:warm:settlement-refund", 299, 250000, "cycle"],
      );
    });
  });

  describe("deductUsage", () => {
    it("fully refunds an estimate when authoritative provider cost is zero", async () => {
      const { deductUsage } = getIsolatedModule();
      const result = await deductUsage(
        "user-123",
        "pro",
        10000,
        10000,
        500,
        undefined,
        0,
        undefined,
        0,
        undefined,
        { pointsDeducted: 60, includedUsageDebit: held(60) },
        undefined,
        "zero-cost",
      );
      expect(result).toEqual({
        includedPointsDeducted: 0,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        ["usage-refund:zero-cost:settlement-refund", 60, 250000, "cycle"],
      );
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it.each([
      [0, 0, 20, 0],
      [0.004, 48, 12, 8],
    ])(
      "releases only the new-cycle share for final cost %s",
      async (cost, settled, refunded, heldAfter) => {
        const { deductUsage } = getIsolatedModule();
        const result = await deductUsage(
          "user-123",
          "pro",
          0,
          0,
          0,
          undefined,
          cost,
          undefined,
          0,
          undefined,
          { pointsDeducted: 60, includedUsageDebit: held(20) },
          undefined,
          "cross",
        );
        expect(mockEvalFn).toHaveBeenCalledWith(
          expect.any(String),
          ["usage:monthly:user-123:pro"],
          ["usage-refund:cross:settlement-refund", refunded, 250000, "cycle"],
        );
        expect(result.includedPointsDeducted).toBe(settled);
        expect(result.includedUsageDebit).toEqual(
          heldAfter ? held(heldAfter) : undefined,
        );
      },
    );

    it("retains the actual charge and reports failure when an estimate refund is not stored", async () => {
      const { deductUsage } = getIsolatedModule();
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      mockEvalFn.mockRejectedValueOnce(new Error("Redis unavailable"));
      try {
        const result = await deductUsage(
          "user-123",
          "pro",
          10000,
          5000,
          500,
          undefined,
          0.002,
          undefined,
          0,
          undefined,
          { pointsDeducted: 60, includedUsageDebit: held(60) },
        );
        expect(result).toMatchObject({
          includedPointsDeducted: 60,
          usageDeductionFailed: true,
          usageDeductionFailureReason: "deduction_failed",
        });
      } finally {
        errorSpy.mockRestore();
      }
    });
    it("should deduct additional cost after processing", async () => {
      const { deductUsage } = getIsolatedModule();

      await deductUsage("user-123", "pro", 1000, 1200, 500);

      expect(mockLimitFn).toHaveBeenCalled();
    });

    it("should skip usage deduction outside production when Redis is unavailable", async () => {
      mockCreateRedisClient.mockReturnValue(null);
      const { deductUsage } = getIsolatedModule();

      await expect(
        deductUsage("user-123", "pro", 1000, 1200, 500),
      ).resolves.toEqual({
        includedPointsDeducted: 0,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should fail closed for paid usage deduction in production when Redis is unavailable", async () => {
      process.env.NODE_ENV = "production";
      mockCreateRedisClient.mockReturnValue(null);
      const { deductUsage } = getIsolatedModule();

      await expect(
        deductUsage("user-123", "pro", 1000, 1200, 500),
      ).rejects.toMatchObject({
        type: "rate_limit",
        surface: "chat",
        cause: "Rate limiting service is not configured",
      });
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should use extra usage when bucket depleted", async () => {
      const { deductUsage } = getIsolatedModule();

      // Atomic allowPartial deduction consumes 0 when bucket is depleted.
      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        deducted: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      await deductUsage("user-123", "pro", 1000, 1000, 1000, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
      });

      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        36,
        undefined,
        expect.any(String),
      );
    });

    it("forwards a settlement ID to the extra usage deduction", async () => {
      const { deductUsage } = getIsolatedModule();

      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        deducted: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      await deductUsage(
        "user-123",
        "pro",
        1000,
        1000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        undefined,
        undefined,
        0,
        undefined,
        undefined,
        undefined,
        "settlement-123",
      );

      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        36,
        "settlement-123",
        "wallet-v1:settlement-123:final",
      );
    });

    it("should skip deduction for free tier", async () => {
      const { deductUsage } = getIsolatedModule();

      await deductUsage("user-123", "free", 1000, 1000, 500);

      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should refund when provider cost is less than estimated (over-estimation)", async () => {
      const { deductUsage, calculateTokenCost, billableCostDollarsToPoints } =
        getIsolatedModule();

      // Estimate: 10000 input tokens = 60 billable points
      const estimatedInputTokens = 10000;
      const estimatedCost = calculateTokenCost(estimatedInputTokens, "input");

      // Actual provider cost: $0.002 = 24 billable points
      const providerCostDollars = 0.002;

      await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        5000, // actual input (ignored when provider cost provided)
        500, // actual output (ignored when provider cost provided)
        undefined,
        providerCostDollars,
        undefined,
        0,
        undefined,
        {
          pointsDeducted: estimatedCost,
          includedUsageDebit: held(estimatedCost),
        },
      );

      // Should refund the difference (60 - 24 = 36 points)
      const expectedRefund =
        estimatedCost - billableCostDollarsToPoints(providerCostDollars);
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining('redis.call("HSET", bucketKey'),
        ["usage:monthly:user-123:pro"],
        [
          expect.stringMatching(/^usage-refund:/),
          expectedRefund,
          250_000,
          "cycle",
        ],
      );
      // Should NOT call limiter to deduct more
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should refund mixed over-estimation from extra usage before included usage", async () => {
      const { deductUsage, calculateTokenCost } = getIsolatedModule();
      const estimatedInputTokens = 7600;
      const estimatedCost = calculateTokenCost(estimatedInputTokens, "input");
      const providerCostDollars = 0.003;

      expect(estimatedCost).toBe(46);

      const result = await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        5000,
        500,
        undefined,
        providerCostDollars,
        undefined,
        0,
        undefined,
        {
          pointsDeducted: 17,
          includedUsageDebit: held(17),
          extraUsagePointsDeducted: 38,
          extraUsageDebits: [
            { operationId: "admission", remainingPoints: 24 },
            { operationId: "step", remainingPoints: 14 },
          ],
        },
      );

      expect(mockRefundToBalance).toHaveBeenCalledWith("user-123", 19, [
        { operationId: "step", amountPoints: 14, remainingPoints: 0 },
        { operationId: "admission", amountPoints: 5, remainingPoints: 19 },
      ]);
      expect(mockEvalFn).not.toHaveBeenCalled();
      expect(result).toEqual({
        includedPointsDeducted: 17,
        includedUsageDebit: held(17),
        extraUsagePointsDeducted: 19,
        extraUsageDebits: [{ operationId: "admission", remainingPoints: 19 }],
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("should preserve the initial deduction split when final deduction fails", async () => {
      const { deductUsage } = getIsolatedModule();
      const consoleSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      mockLimitFn.mockRejectedValueOnce(new Error("upstash unavailable"));

      const result = await deductUsage(
        "user-123",
        "pro",
        7600,
        5000,
        500,
        undefined,
        0.006,
        undefined,
        0,
        undefined,
        {
          pointsDeducted: 17,
          extraUsagePointsDeducted: 38,
        },
      );

      expect(result).toEqual({
        includedPointsDeducted: 17,
        extraUsagePointsDeducted: 38,
        uncoveredPoints: 17,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "deduction_failed",
      });
      consoleSpy.mockRestore();
    });

    it("should refund when token-based actual cost is less than estimated", async () => {
      const { deductUsage, calculateTokenCost } = getIsolatedModule();

      // Estimate: 10000 input tokens = 60 billable points (pre-deducted)
      const estimatedInputTokens = 10000;
      const estimatedCost = calculateTokenCost(estimatedInputTokens, "input");

      // Actual: 2000 input + 500 output = 12 + 18 = 30 billable points
      const actualInputTokens = 2000;
      const actualOutputTokens = 500;
      const actualCost =
        calculateTokenCost(actualInputTokens, "input") +
        calculateTokenCost(actualOutputTokens, "output");

      await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        actualInputTokens,
        actualOutputTokens,
        undefined,
        undefined, // no provider cost, use token calculation
        undefined,
        0,
        undefined,
        {
          pointsDeducted: estimatedCost,
          includedUsageDebit: held(estimatedCost),
        },
      );

      // Should refund the difference (60 - 30 = 30 points)
      const expectedRefund = estimatedCost - actualCost;
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining('redis.call("HSET", bucketKey'),
        ["usage:monthly:user-123:pro"],
        [
          expect.stringMatching(/^usage-refund:/),
          expectedRefund,
          250_000,
          "cycle",
        ],
      );
    });

    it("should not refund or charge when actual cost equals estimated", async () => {
      const { deductUsage } = getIsolatedModule();

      // Estimate: 10000 input tokens = 60 billable points
      const estimatedInputTokens = 10000;

      // Actual provider cost exactly matches after applying the billable multiplier.
      const providerCostDollars = 0.005;

      await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        1000,
        0,
        undefined,
        providerCostDollars,
        undefined,
        0,
        undefined,
        { pointsDeducted: 60, includedUsageDebit: held(60) },
      );

      // Should neither refund nor charge additional
      expect(mockEvalFn).not.toHaveBeenCalled();
      expect(mockLimitFn).not.toHaveBeenCalled();
    });

    it("should charge additional when actual cost exceeds estimated", async () => {
      const { deductUsage } = getIsolatedModule();

      // Estimate: 1000 input tokens = 6 billable points (pre-deducted)
      const estimatedInputTokens = 1000;

      // Actual provider cost: $0.005 = 60 billable points (much more than 6)
      const providerCostDollars = 0.005;

      await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        5000,
        1000,
        undefined,
        providerCostDollars,
        undefined,
        0,
        undefined,
        { pointsDeducted: 6, includedUsageDebit: held(6) },
      );

      // Should NOT refund
      expect(mockEvalFn).not.toHaveBeenCalled();
      // Should charge additional via limiter
      expect(mockLimitFn).toHaveBeenCalled();
    });

    it("should use served fallback model pricing for actual token cost when provider cost is absent", async () => {
      const { deductUsage, calculateTokenCost } = getIsolatedModule();

      const estimatedInputTokens = 1_000_000;
      const actualInputTokens = 300_000;
      const actualOutputTokens = 300_000;
      const selectedModel = "agent-model-free";
      const servedModel = "model-grok-4.5";
      const initialDeduction = calculateTokenCost(
        estimatedInputTokens,
        "input",
        selectedModel,
      );
      const expectedActualCost =
        calculateTokenCost(actualInputTokens, "input", servedModel) +
        calculateTokenCost(actualOutputTokens, "output", servedModel);
      const expectedAdditional = expectedActualCost - initialDeduction;

      mockLimitFn
        .mockResolvedValueOnce({
          success: true,
          remaining: 100_000,
          reset: Date.now() + 3600000,
          limit: 250000,
        })
        .mockResolvedValueOnce({
          success: true,
          remaining: 100_000 - expectedAdditional,
          reset: Date.now() + 3600000,
          limit: 250000,
        });

      const result = await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        actualInputTokens,
        actualOutputTokens,
        undefined,
        undefined,
        selectedModel,
        0,
        undefined,
        { pointsDeducted: initialDeduction },
        servedModel,
      );

      expect(expectedAdditional).toBe(25_200);
      expect(mockLimitFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ rate: expectedAdditional }),
      );
      expect(result).toEqual({
        includedPointsDeducted: expectedActualCost,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("should prefer raw provider cost over served fallback token pricing", async () => {
      const { deductUsage, calculateTokenCost, billableCostDollarsToPoints } =
        getIsolatedModule();

      const estimatedInputTokens = 1_000_000;
      const selectedModel = "agent-model-free";
      const servedModel = "model-grok-4.5";
      const providerCostDollars = 0.42;
      const initialDeduction = calculateTokenCost(
        estimatedInputTokens,
        "input",
        selectedModel,
      );
      const expectedProviderCost =
        billableCostDollarsToPoints(providerCostDollars);
      const expectedAdditional = expectedProviderCost - initialDeduction;

      mockLimitFn
        .mockResolvedValueOnce({
          success: true,
          remaining: 100_000,
          reset: Date.now() + 3600000,
          limit: 250000,
        })
        .mockResolvedValueOnce({
          success: true,
          remaining: 100_000 - expectedAdditional,
          reset: Date.now() + 3600000,
          limit: 250000,
        });

      const result = await deductUsage(
        "user-123",
        "pro",
        estimatedInputTokens,
        1_000_000,
        1_000_000,
        undefined,
        providerCostDollars,
        selectedModel,
        0,
        undefined,
        { pointsDeducted: initialDeduction },
        servedModel,
      );

      expect(expectedAdditional).toBe(1_440);
      expect(mockLimitFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ rate: expectedAdditional }),
      );
      expect(result).toEqual({
        includedPointsDeducted: expectedProviderCost,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });
  });

  describe("refundUsage", () => {
    it("atomically refunds bucket tokens with a stable idempotency marker", async () => {
      const { refundUsage } = getIsolatedModule();
      mockEvalFn.mockResolvedValueOnce([1, 51_000, 1_000]);

      const result = await refundUsage(
        "user-123",
        "pro",
        1000,
        0,
        undefined,
        "refund-123",
        undefined,
        held(1000),
      );

      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining('redis.call("HSET", bucketKey'),
        ["usage:monthly:user-123:pro"],
        ["usage-refund:refund-123", 1000, 250_000, "cycle"],
      );
      expect(result).toEqual({
        includedPointsRefunded: 1000,
        extraUsagePointsRefunded: 0,
        includedRefundFailed: false,
        extraUsageRefundFailed: false,
      });
    });

    it("should refund extra usage balance when provided", async () => {
      const { refundUsage } = getIsolatedModule();

      await refundUsage(
        "user-123",
        "pro",
        1000,
        500,
        undefined,
        undefined,
        undefined,
        held(1000),
      );

      expect(mockRefundToBalance).toHaveBeenCalledWith("user-123", 500);
    });

    it("should not refund if no points deducted", async () => {
      const { refundUsage } = getIsolatedModule();

      const result = await refundUsage(
        "user-123",
        "pro",
        0,
        0,
        undefined,
        undefined,
        undefined,
        held(100),
      );

      expect(mockEvalFn).not.toHaveBeenCalled();
      expect(mockRefundToBalance).not.toHaveBeenCalled();
      expect(result).toEqual({
        includedPointsRefunded: 0,
        extraUsagePointsRefunded: 0,
        includedRefundFailed: false,
        extraUsageRefundFailed: false,
      });
    });

    it("reports a failed extra-usage refund without hiding the included refund", async () => {
      const { refundUsage } = getIsolatedModule();
      mockEvalFn.mockResolvedValueOnce([1, 51_000, 1_000]);
      mockRefundToBalance.mockResolvedValueOnce({
        success: false,
        newBalanceDollars: 0,
      });

      const result = await refundUsage(
        "user-123",
        "pro",
        1000,
        500,
        undefined,
        undefined,
        undefined,
        held(1000),
      );

      expect(result).toEqual({
        includedPointsRefunded: 1000,
        extraUsagePointsRefunded: 0,
        includedRefundFailed: false,
        extraUsageRefundFailed: true,
      });
    });

    it("does not credit a replacement bucket or report expired points as refunded", async () => {
      const { refundUsage } = getIsolatedModule();
      mockEvalFn.mockResolvedValueOnce([2, 249999]);
      const result = await refundUsage(
        "user-123",
        "pro",
        1000,
        0,
        undefined,
        "old",
        undefined,
        held(1000),
      );
      expect(result).toMatchObject({
        includedPointsRefunded: 0,
        includedRefundFailed: false,
      });
    });

    it("reports only the points restored when the allocation caps a refund", async () => {
      const { refundUsage } = getIsolatedModule();
      mockEvalFn.mockResolvedValueOnce([1, 250_000, 400]);
      const result = await refundUsage(
        "user-123",
        "pro",
        1000,
        0,
        undefined,
        "capped",
        undefined,
        held(1000),
      );
      expect(result).toMatchObject({
        includedPointsRefunded: 400,
        includedRefundFailed: false,
      });
    });

    it("cannot restore included points without a debit identity", async () => {
      const { refundUsage } = getIsolatedModule();
      const result = await refundUsage("user-123", "pro", 1000, 0);
      expect(result.includedPointsRefunded).toBe(0);
      expect(mockEvalFn).not.toHaveBeenCalled();
    });

    it("retries an ambiguous response without applying the bucket refund twice", async () => {
      const { refundUsage } = getIsolatedModule();
      const consoleError = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      mockEvalFn
        .mockRejectedValueOnce(new Error("response lost after execution"))
        .mockResolvedValueOnce([0, 51_000, 1_000]);

      await expect(
        refundUsage(
          "user-123",
          "pro",
          1_000,
          0,
          undefined,
          "refund-ambiguous",
          undefined,
          held(1000),
        ),
      ).resolves.toMatchObject({
        includedPointsRefunded: 0,
        includedRefundFailed: true,
      });
      await expect(
        refundUsage(
          "user-123",
          "pro",
          1_000,
          0,
          undefined,
          "refund-ambiguous",
          undefined,
          held(1000),
        ),
      ).resolves.toMatchObject({
        includedPointsRefunded: 1_000,
        includedRefundFailed: false,
      });

      expect(mockEvalFn).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        ["usage-refund:refund-ambiguous", 1_000, 250_000, "cycle"],
      );
      consoleError.mockRestore();
    });
  });

  describe("resetRateLimitBuckets", () => {
    it("atomically replaces the monthly bucket with an explicit TTL", async () => {
      const { resetRateLimitBuckets } = getIsolatedModule();

      await resetRateLimitBuckets("user-123", "pro");

      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining('redis.call("EXPIRE", bucketKey'),
        ["usage:monthly:user-123:pro"],
        [
          250_000,
          250_000,
          290_000,
          expect.any(Number),
          expect.any(Number),
          30 * 24 * 60 * 60,
          0,
        ],
      );
    });

    it("aligns monthly reset metadata to the Stripe period end", async () => {
      const nowSeconds = 1_700_000_000;
      const periodEndSeconds = nowSeconds + 31 * 24 * 60 * 60;
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);

      try {
        const { resetRateLimitBuckets } = getIsolatedModule();

        await resetRateLimitBuckets("user-123", "pro", periodEndSeconds);

        expect(mockEvalFn).toHaveBeenCalledWith(
          expect.any(String),
          ["usage:monthly:user-123:pro"],
          [
            250_000,
            250_000,
            290_000,
            nowSeconds * 1000,
            (periodEndSeconds - 30 * 24 * 60 * 60) * 1000,
            32 * 24 * 60 * 60,
            periodEndSeconds * 1000,
          ],
        );
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("initializes a price-specific cycle allocation", async () => {
      const { resetRateLimitBuckets } = getIsolatedModule();

      await resetRateLimitBuckets("user-123", "pro", undefined, 200_000);

      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        [
          200_000,
          200_000,
          290_000,
          expect.any(Number),
          expect.any(Number),
          30 * 24 * 60 * 60,
          0,
        ],
      );
    });

    it("initializes a $29 Pro cycle allocation up to the Pro ceiling while keeping the default at $25", async () => {
      const { resetRateLimitBuckets } = getIsolatedModule();

      await resetRateLimitBuckets("user-123", "pro", undefined, 290_000);

      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        [
          290_000,
          290_000,
          290_000,
          expect.any(Number),
          expect.any(Number),
          30 * 24 * 60 * 60,
          0,
        ],
      );
    });

    it("retains an expired monthly deadline instead of minting a new cycle", async () => {
      const nowSeconds = 1_700_000_000;
      const stalePeriodEndSeconds = nowSeconds - 60;
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);

      try {
        const { resetRateLimitBuckets } = getIsolatedModule();

        await resetRateLimitBuckets("user-123", "pro", stalePeriodEndSeconds);

        expect(mockEvalFn).toHaveBeenCalledWith(
          expect.any(String),
          ["usage:monthly:user-123:pro"],
          [
            250_000,
            250_000,
            290_000,
            nowSeconds * 1000,
            nowSeconds * 1000,
            30 * 24 * 60 * 60,
            stalePeriodEndSeconds * 1000,
          ],
        );
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("should not throw when the atomic Redis write fails", async () => {
      const { resetRateLimitBuckets } = getIsolatedModule();

      mockEvalFn.mockRejectedValue(new Error("Redis down"));
      const consoleSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      await expect(
        resetRateLimitBuckets("user-123", "pro"),
      ).resolves.toBeUndefined();

      consoleSpy.mockRestore();
    });
  });

  describe("delinquency credit holds", () => {
    const transition = {
      subscriptionId: "sub_past_due",
      invoiceId: "in_past_due",
      occurredAtMs: 1_782_000_100_000,
    };

    it("atomically freezes the current remaining credits beyond the recovery window", async () => {
      const nowMs = 1_782_000_200_000;
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(nowMs);
      mockEvalFn.mockResolvedValueOnce([1, 120_000, 250_000]);

      try {
        const { freezeRateLimitBucketForDelinquency } = getIsolatedModule();

        await expect(
          freezeRateLimitBucketForDelinquency(
            "user-past-due",
            "pro",
            transition,
          ),
        ).resolves.toEqual({
          outcome: "applied",
          remainingPoints: 120_000,
          previousAllocationPoints: 250_000,
        });

        expect(mockLimitFn).not.toHaveBeenCalled();
        expect(mockEvalFn).toHaveBeenCalledWith(
          expect.stringContaining('"billingTransitionType", "payment_failed"'),
          ["usage:monthly:user-past-due:pro"],
          [
            290_000,
            transition.occurredAtMs,
            nowMs,
            35 * 24 * 60 * 60,
            transition.subscriptionId,
            transition.invoiceId,
            250_000,
          ],
        );
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each([
      {
        outcomeCode: 2,
        expectedOutcome: "already_applied",
      },
      {
        outcomeCode: 0,
        expectedOutcome: "stale",
      },
    ] as const)(
      "maps Redis outcome $outcomeCode to $expectedOutcome without changing credits",
      async ({ outcomeCode, expectedOutcome }) => {
        mockEvalFn.mockResolvedValueOnce([outcomeCode, 90_000, 120_000]);
        const { freezeRateLimitBucketForDelinquency } = getIsolatedModule();

        await expect(
          freezeRateLimitBucketForDelinquency(
            "user-past-due",
            "pro",
            transition,
          ),
        ).resolves.toEqual({
          outcome: expectedOutcome,
          remainingPoints: 90_000,
          previousAllocationPoints: 120_000,
        });
      },
    );

    it("throws when Redis cannot persist the hold so Stripe can retry", async () => {
      mockEvalFn.mockRejectedValueOnce(new Error("Redis down"));
      const { freezeRateLimitBucketForDelinquency } = getIsolatedModule();

      await expect(
        freezeRateLimitBucketForDelinquency("user-past-due", "pro", transition),
      ).rejects.toThrow("Redis down");
    });
  });

  describe("paid credit resets", () => {
    const transition = {
      subscriptionId: "sub_recovered",
      invoiceId: "in_recovered",
      occurredAtMs: 1_782_100_100_000,
    };

    it("atomically replaces a delinquent bucket with the paid cycle", async () => {
      const nowSeconds = 1_782_100_200;
      const periodEndSeconds = nowSeconds + 30 * 24 * 60 * 60;
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);
      mockEvalFn.mockResolvedValueOnce([
        1,
        1,
        transition.occurredAtMs - 60_000,
      ]);

      try {
        const { resetRateLimitBucketAfterPayment } = getIsolatedModule();

        await expect(
          resetRateLimitBucketAfterPayment(
            "user-recovered",
            "pro",
            transition,
            periodEndSeconds,
            200_000,
          ),
        ).resolves.toEqual({
          outcome: "applied",
          recoveredFromPaymentFailure: true,
          paymentFailureAtMs: transition.occurredAtMs - 60_000,
        });

        expect(mockEvalFn).toHaveBeenCalledWith(
          expect.stringContaining('"billingTransitionType", "paid"'),
          ["usage:monthly:user-recovered:pro"],
          [
            200_000,
            200_000,
            290_000,
            nowSeconds * 1000,
            (periodEndSeconds - 30 * 24 * 60 * 60) * 1000,
            31 * 24 * 60 * 60,
            transition.occurredAtMs,
            transition.subscriptionId,
            transition.invoiceId,
            periodEndSeconds * 1000,
          ],
        );
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each([
      {
        outcomeCode: 2,
        expectedOutcome: "already_applied",
      },
      {
        outcomeCode: 0,
        expectedOutcome: "stale",
      },
    ] as const)(
      "maps Redis outcome $outcomeCode to $expectedOutcome without refilling",
      async ({ outcomeCode, expectedOutcome }) => {
        mockEvalFn.mockResolvedValueOnce([outcomeCode, 0, 0]);
        const { resetRateLimitBucketAfterPayment } = getIsolatedModule();

        await expect(
          resetRateLimitBucketAfterPayment("user-recovered", "pro", transition),
        ).resolves.toEqual({
          outcome: expectedOutcome,
          recoveredFromPaymentFailure: false,
        });
      },
    );

    it("throws when Redis cannot persist the paid reset so Stripe can retry", async () => {
      mockEvalFn.mockRejectedValueOnce(new Error("Redis down"));
      const { resetRateLimitBucketAfterPayment } = getIsolatedModule();

      await expect(
        resetRateLimitBucketAfterPayment("user-recovered", "pro", transition),
      ).rejects.toThrow("Redis down");
    });
  });

  describe("annual allowance schedule restoration", () => {
    const transition = {
      subscriptionId: "sub_annual",
      invoiceId: "in_annual_switch",
      occurredAtMs: 1_790_000_000_000,
      replacedPeriodEndMs: 1_791_036_800_000,
    };

    it("checks the exact credited deadline on the same tier's bucket in one script", async () => {
      mockEvalFn.mockResolvedValueOnce("applied");
      const { restoreAnnualAllowanceSchedule } = getIsolatedModule();

      await expect(
        restoreAnnualAllowanceSchedule("user-annual", "pro", transition),
      ).resolves.toBe("applied");

      expect(mockEvalFn).toHaveBeenCalledTimes(1);
      expect(mockEvalFn).toHaveBeenCalledWith(
        // Removing the deadline must also record the annual invoice as the
        // latest paid transition so an older invoice cannot restore it.
        expect.stringMatching(
          /"HDEL", bucketKey, "billingPeriodEndMs"[\s\S]*recordPaidTransition\(\)\s*return "applied"/,
        ),
        // Without signed credited-invoice evidence, no migration receipt is read.
        ["usage:monthly:user-annual:pro"],
        [
          "sub_annual",
          "in_annual_switch",
          transition.occurredAtMs,
          transition.replacedPeriodEndMs,
          30 * 24 * 60 * 60 * 1000,
          250_000,
          290_000,
          250_000,
        ],
      );
      // A balance read would let an expired monthly deadline zero the bucket
      // before the transition.
      expect(mockLimitFn).not.toHaveBeenCalled();
      expect(mockHsetFn).not.toHaveBeenCalled();
      expect(mockDelFn).not.toHaveBeenCalled();
    });

    it("checks the completed tier-change receipt for the credited invoice", async () => {
      mockEvalFn.mockResolvedValueOnce("applied");
      const { restoreAnnualAllowanceSchedule } = getIsolatedModule();

      await restoreAnnualAllowanceSchedule("user-annual", "pro-plus", {
        ...transition,
        creditedInvoiceId: "in_tier_change",
        cycleAllocationPoints: 900_000,
      });

      expect(mockEvalFn.mock.calls[0][1]).toEqual([
        "usage:monthly:user-annual:pro-plus",
        // Same key the tier-change migration completes under its invoice.
        "upgrade:carryover:user-annual:in_tier_change:completed",
      ]);
      // The scheduled annual allocation never exceeds the tier allowance.
      expect((mockEvalFn.mock.calls[0][2] as unknown[]).slice(5)).toEqual([
        600_000, 600_000, 600_000,
      ]);
    });

    it("schedules a price-specific annual allowance below the tier cap", async () => {
      mockEvalFn.mockResolvedValueOnce("recorded");
      const { restoreAnnualAllowanceSchedule } = getIsolatedModule();

      await expect(
        restoreAnnualAllowanceSchedule("user-annual", "pro", {
          ...transition,
          cycleAllocationPoints: 200_000,
        }),
      ).resolves.toBe("recorded");
      expect((mockEvalFn.mock.calls[0][2] as unknown[]).slice(5)).toEqual([
        200_000, 290_000, 250_000,
      ]);
    });

    it.each([
      { tier: "free" as const, replacedPeriodEndMs: 1_791_036_800_000 },
      { tier: "pro" as const, replacedPeriodEndMs: 0 },
      { tier: "pro" as const, replacedPeriodEndMs: 1_791_036_800_000.5 },
    ])(
      "rejects $tier with deadline $replacedPeriodEndMs before Redis",
      async ({ tier, replacedPeriodEndMs }) => {
        const { restoreAnnualAllowanceSchedule } = getIsolatedModule();

        await expect(
          restoreAnnualAllowanceSchedule("user-annual", tier, {
            ...transition,
            replacedPeriodEndMs,
          }),
        ).rejects.toThrow();
        expect(mockEvalFn).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        result: () => Promise.reject(new Error("Redis down")),
        error: "Redis down",
      },
      {
        result: () => Promise.resolve(null),
        error: "Unexpected annual allowance transition result",
      },
    ])(
      "throws on $error so Stripe retries the transition",
      async ({ result, error }) => {
        mockEvalFn.mockImplementationOnce(result);
        const { restoreAnnualAllowanceSchedule } = getIsolatedModule();

        await expect(
          restoreAnnualAllowanceSchedule("user-annual", "pro", transition),
        ).rejects.toThrow(error);
      },
    );
  });

  describe("capCurrentCycleAllocation", () => {
    it("initializes a missing bucket at the requested allocation", async () => {
      const { capCurrentCycleAllocation } = getIsolatedModule();
      mockExistsFn.mockResolvedValue(0);
      mockHgetFn.mockResolvedValue(200_000);

      const result = await capCurrentCycleAllocation(
        "user-123",
        "pro",
        200_000,
      );

      expect(result).toEqual({
        created: true,
        previousAllocation: 250_000,
        previousRemaining: 250_000,
        targetAllocation: 200_000,
        targetRemaining: 200_000,
        pointsRemoved: 0,
      });
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining('"HSET"'),
        ["usage:monthly:user-123:pro"],
        expect.arrayContaining([200_000, 200_000, 290_000]),
      );
    });

    it("lowers the current cycle without restoring consumed usage", async () => {
      const { capCurrentCycleAllocation } = getIsolatedModule();
      mockEvalFn.mockResolvedValue([
        250_000, 150_000, 200_000, 100_000, 50_000,
      ]);

      const result = await capCurrentCycleAllocation(
        "user-123",
        "pro",
        200_000,
      );

      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        created: false,
        previousAllocation: 250_000,
        previousRemaining: 150_000,
        targetAllocation: 200_000,
        targetRemaining: 100_000,
        pointsRemoved: 50_000,
      });
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        [200_000, 290_000, -1, 250_000],
      );
    });

    it("does not increase an already-lower prorated allocation", async () => {
      const { capCurrentCycleAllocation } = getIsolatedModule();
      mockEvalFn.mockResolvedValue([150_000, 100_000, 150_000, 100_000, 0]);

      const result = await capCurrentCycleAllocation(
        "user-123",
        "pro",
        200_000,
      );

      expect(result.targetAllocation).toBe(150_000);
      expect(result.targetRemaining).toBe(100_000);
      expect(result.pointsRemoved).toBe(0);
    });
  });

  describe("deductUsage - split deduction (peek-then-deduct)", () => {
    it("charges only the Pro+ Max overflow to a funded Extra Usage wallet", async () => {
      const { checkTokenBucketLimit, deductUsage } = getIsolatedModule();
      const billing = withExtraUsageBillingForModel(
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        "hackerai-max",
        "pro-plus",
      );
      const admission = await checkTokenBucketLimit(
        "user-123",
        "pro-plus",
        1000,
        billing,
      );
      const admitted = admission.pointsDeducted ?? 0;
      expect(admitted).toBeGreaterThan(0);
      expect(mockDeductFromBalance).not.toHaveBeenCalled();

      // Ten points remain by the time the provider cost is known.
      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
      });
      const settled = await deductUsage(
        "user-123",
        "pro-plus",
        1000,
        5000,
        1000,
        billing,
        0.005,
        undefined,
        0,
        undefined,
        admission,
      );
      expect(settled).toMatchObject({
        includedPointsDeducted: admitted + 10,
        extraUsagePointsDeducted: 60 - admitted - 10,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
      expect(mockDeductFromBalance).toHaveBeenCalledTimes(1);
      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        settled.extraUsagePointsDeducted,
        undefined,
        expect.any(String),
      );
    });

    it("keeps final reconciliation entirely on extra usage when required", async () => {
      const { deductUsage } = getIsolatedModule();

      const result = await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        {
          enabled: true,
          hasBalance: true,
          autoReloadEnabled: false,
          chargeAllUsage: true,
        },
        0.005,
        undefined,
        0,
        undefined,
        {
          pointsDeducted: 0,
          extraUsagePointsDeducted: 8,
          extraUsageDebits: [{ operationId: "admission", remainingPoints: 8 }],
        },
      );

      expect(mockLimitFn).not.toHaveBeenCalled();
      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        52,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 0,
        extraUsagePointsDeducted: 60,
        extraUsageDebits: [
          { operationId: "admission", remainingPoints: 8 },
          {
            operationId: mockDeductFromBalance.mock.calls[0][3],
            remainingPoints: 52,
          },
        ],
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("uses the remaining included points when another settlement wins the race", async () => {
      const { deductUsage } = getIsolatedModule();
      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 40,
        reset: Date.now() + 3600000,
      });

      const result = await deductUsage(
        "user-123",
        "pro",
        0,
        0,
        0,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        100 / 12000,
        undefined,
        0,
        undefined,
        { pointsDeducted: 0, extraUsagePointsDeducted: 0 },
      );

      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(mockLimitFn).toHaveBeenLastCalledWith("user-123:pro", {
        rate: 100,
        allowPartial: true,
      });
      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        60,
        undefined,
        expect.any(String),
      );
      expect(result).toMatchObject({
        includedPointsDeducted: 40,
        extraUsagePointsDeducted: 60,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("should deduct overflow from extra usage when bucket has insufficient balance", async () => {
      const { deductUsage } = getIsolatedModule();

      // Atomic partial debit consumes the 10 remaining points in one round-trip.
      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      // Estimated 1000 input = 6 included points, actual provider cost = $0.005 = 60 included points.
      // Difference = 54 additional included points. The bucket covers 10, and
      // the remaining 44 points are deducted from Extra Usage at the same rate.
      const result = await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        0.005,
      );

      // Should perform a single atomic allowPartial debit for the full additional cost.
      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(mockLimitFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ rate: 54, allowPartial: true }),
      );
      // Should deduct the converted overflow from Extra Usage.
      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        44,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 16,
        extraUsagePointsDeducted: 44,
        extraUsageDebits: [
          {
            operationId: mockDeductFromBalance.mock.calls[0][3],
            remainingPoints: 44,
          },
        ],
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("reports uncovered points when overflow extra usage deduction fails", async () => {
      const { deductUsage } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });
      mockDeductFromBalance.mockResolvedValueOnce({
        success: false,
        newBalanceDollars: 0,
        insufficientFunds: true,
        monthlyCapExceeded: false,
      });

      const result = await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        0.005,
      );

      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        44,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 16,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 44,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "insufficient_funds",
      });
    });

    it("reports monthly cap failures when overflow extra usage deduction fails", async () => {
      const { deductUsage } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });
      mockDeductFromBalance.mockResolvedValueOnce({
        success: false,
        newBalanceDollars: 20,
        insufficientFunds: true,
        monthlyCapExceeded: true,
      });

      const result = await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        0.005,
      );

      expect(result).toEqual({
        includedPointsDeducted: 16,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 44,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "monthly_cap_exceeded",
      });
    });

    it("reports auto-reload failures when overflow extra usage deduction fails", async () => {
      const { deductUsage } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });
      mockDeductFromBalance.mockResolvedValueOnce({
        success: false,
        newBalanceDollars: 0,
        insufficientFunds: true,
        monthlyCapExceeded: false,
        autoReloadTriggered: true,
        autoReloadResult: { success: false, reason: "payment_failed" },
      });

      const result = await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: false, autoReloadEnabled: true },
        0.005,
      );

      expect(result).toEqual({
        includedPointsDeducted: 16,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 44,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "auto_reload_failed",
      });
    });

    it("reports team member cap failures when team overflow deduction fails", async () => {
      const { deductUsage } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });
      mockDeductFromTeamBalance.mockResolvedValueOnce({
        success: false,
        newBalanceDollars: 20,
        insufficientFunds: true,
        monthlyCapExceeded: false,
        memberCapExceeded: true,
        memberDisabled: false,
        poolDisabled: false,
      });

      const result = await deductUsage(
        "user-123",
        "team",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        0.005,
        undefined,
        0,
        "org-123",
      );

      expect(mockDeductFromTeamBalance).toHaveBeenCalledWith(
        "org-123",
        "user-123",
        44,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 16,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 44,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "member_cap_exceeded",
      });
    });

    it("should not call extra usage when bucket covers the full amount", async () => {
      const { deductUsage } = getIsolatedModule();

      // Single atomic allowPartial call deducts the full additional cost (54) from bucket.
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 46,
        deducted: 54,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        0.005,
      );

      expect(mockDeductFromBalance).not.toHaveBeenCalled();
    });
  });

  describe("deductUsageDelta", () => {
    it("deducts a mid-run delta from included bucket first and extra usage second", async () => {
      const { deductUsageDelta } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      const result = await deductUsageDelta("user-123", "pro", 43, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
      });

      expect(mockLimitFn).toHaveBeenCalledTimes(1);
      expect(mockLimitFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ rate: 43, allowPartial: true }),
      );
      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        33,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 10,
        extraUsagePointsDeducted: 33,
        extraUsageDebits: [
          {
            operationId: mockDeductFromBalance.mock.calls[0][3],
            remainingPoints: 33,
          },
        ],
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("charges a full mid-run delta to extra usage when required", async () => {
      const { deductUsageDelta } = getIsolatedModule();

      const result = await deductUsageDelta("user-123", "pro", 43, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
        chargeAllUsage: true,
      });

      expect(mockLimitFn).not.toHaveBeenCalled();
      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        43,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 0,
        extraUsagePointsDeducted: 43,
        extraUsageDebits: [
          {
            operationId: mockDeductFromBalance.mock.calls[0][3],
            remainingPoints: 43,
          },
        ],
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("forwards a settlement ID to the mid-run extra usage deduction", async () => {
      const { deductUsageDelta } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      await deductUsageDelta(
        "user-123",
        "pro",
        43,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        undefined,
        "settlement-123",
        7,
      );

      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        33,
        "settlement-123",
        "wallet-v1:settlement-123:step:7",
      );
    });

    it("reports uncovered mid-run delta when extra usage cannot cover overflow", async () => {
      const { deductUsageDelta } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 10,
        reset: Date.now() + 3600000,
        limit: 250000,
      });
      mockDeductFromBalance.mockResolvedValueOnce({
        success: false,
        newBalanceDollars: 0,
        insufficientFunds: true,
        monthlyCapExceeded: false,
      });

      const result = await deductUsageDelta("user-123", "pro", 43, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
      });

      expect(result).toEqual({
        includedPointsDeducted: 10,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 33,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "insufficient_funds",
      });
    });

    it("falls back to extra usage when included bucket has zero balance", async () => {
      const { deductUsageDelta } = getIsolatedModule();

      mockLimitFn.mockResolvedValueOnce({
        success: false,
        remaining: 0,
        deducted: 0,
        reset: Date.now() + 3600000,
        limit: 250000,
      });

      const result = await deductUsageDelta("user-123", "pro", 43, {
        enabled: true,
        hasBalance: true,
        autoReloadEnabled: false,
      });

      expect(mockDeductFromBalance).toHaveBeenCalledWith(
        "user-123",
        43,
        undefined,
        expect.any(String),
      );
      expect(result).toEqual({
        includedPointsDeducted: 0,
        extraUsagePointsDeducted: 43,
        extraUsageDebits: [
          {
            operationId: mockDeductFromBalance.mock.calls[0][3],
            remainingPoints: 43,
          },
        ],
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });

    it("preserves included mid-run deduction when extra usage charge throws", async () => {
      const consoleErrorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      try {
        const { deductUsageDelta } = getIsolatedModule();

        mockLimitFn.mockResolvedValueOnce({
          success: false,
          remaining: 0,
          deducted: 10,
          reset: Date.now() + 3600000,
          limit: 250000,
        });
        mockDeductFromBalance.mockRejectedValueOnce(new Error("stripe down"));

        const result = await deductUsageDelta("user-123", "pro", 43, {
          enabled: true,
          hasBalance: true,
          autoReloadEnabled: false,
        });

        expect(result).toEqual({
          includedPointsDeducted: 10,
          extraUsagePointsDeducted: 0,
          uncoveredPoints: 33,
          usageDeductionFailed: true,
          usageDeductionFailureReason: "deduction_failed",
          usageDeductionOutcomeUnknown: true,
        });
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it("does not re-charge mid-run deductions during final reconciliation", async () => {
      const { deductUsage } = getIsolatedModule();

      const result = await deductUsage(
        "user-123",
        "pro",
        1000,
        5000,
        1000,
        { enabled: true, hasBalance: true, autoReloadEnabled: false },
        0.005,
        undefined,
        0,
        undefined,
        { pointsDeducted: 39, extraUsagePointsDeducted: 26 },
      );

      expect(mockLimitFn).not.toHaveBeenCalled();
      expect(mockDeductFromBalance).not.toHaveBeenCalled();
      expect(result).toEqual({
        includedPointsDeducted: 39,
        extraUsagePointsDeducted: 21,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
      });
    });
  });

  describe("concurrent deduction safety", () => {
    it("applies seat debt before exposing the first team allowance", async () => {
      mockExistsFn.mockResolvedValueOnce(0);
      mockEvalFn.mockImplementation(async (script: string) => {
        if (script.includes("local debtKey = KEYS[2]")) {
          expect(mockLimitFn).not.toHaveBeenCalled();
          return 400_000;
        }
        return [-1, -1, 0];
      });
      mockLimitFn.mockResolvedValue({
        success: false,
        remaining: 0,
        reset: Date.now() + 3600000,
      });
      const { checkTokenBucketLimit } = getIsolatedModule();
      await expect(
        checkTokenBucketLimit(
          "user-123",
          "team",
          1000,
          undefined,
          undefined,
          "org-123",
        ),
      ).rejects.toMatchObject({ type: "rate_limit" });
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining("local debtKey = KEYS[2]"),
        [
          "usage:monthly:user-123:team",
          "team:removed_usage:org-123",
          "team:debt_applied:org-123:user-123",
          "team:removed_seats:org-123",
        ],
        [
          400_000,
          expect.any(Number),
          30 * 24 * 60 * 60,
          "user-123",
          30 * 24 * 60 * 60 * 1000,
        ],
      );
    });

    it("does not admit a new team request when the debt transaction fails", async () => {
      mockExistsFn.mockResolvedValueOnce(0);
      mockEvalFn.mockRejectedValueOnce(new Error("Redis unavailable"));
      const { checkTokenBucketLimit } = getIsolatedModule();
      await expect(
        checkTokenBucketLimit(
          "user-123",
          "team",
          1000,
          undefined,
          undefined,
          "org-123",
        ),
      ).rejects.toBeDefined();
      expect(mockLimitFn).not.toHaveBeenCalled();
      expect(mockDeductFromTeamBalance).not.toHaveBeenCalled();
    });

    it("admits only one concurrent cold prompt when both see the same 360 points", async () => {
      const { checkTokenBucketLimit } = getIsolatedModule();
      let remaining = 360;
      // Both peeks see the same snapshot. Only the atomic debit can spend it.
      mockLimitFn.mockImplementation(
        async (_key: string, { rate }: { rate: number }) => {
          const reset = Date.now() + 3600000;
          if (rate === 0) return { success: true, remaining: 360, reset };
          const success = rate <= remaining;
          if (success) remaining -= rate;
          return { success, remaining, reset };
        },
      );

      const admit = () =>
        checkTokenBucketLimit(
          "user-123",
          "pro",
          100_000,
          undefined,
          "deepseek/deepseek-v4.1-flash-1214",
        );
      const results = await Promise.allSettled([admit(), admit()]);
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: "fulfilled",
            value: expect.objectContaining({ pointsDeducted: 360 }),
          }),
          expect.objectContaining({
            status: "rejected",
            reason: expect.objectContaining({ type: "rate_limit" }),
          }),
        ]),
      );
      expect(remaining).toBe(0);
    });
  });

  describe("provider cost vs token cost paths", () => {
    it("should produce different deductions when provider cost differs from token calculation", async () => {
      const { deductUsage, calculateTokenCost, billableCostDollarsToPoints } =
        getIsolatedModule();

      const estimatedInput = 10000;

      // Path 1: token-based (actual = 10000 input + 1000 output)
      const tokenActualCost =
        calculateTokenCost(10000, "input") + calculateTokenCost(1000, "output");

      // Path 2: provider cost ($0.01 = 120 billable points)
      const providerCost = 0.01;
      const providerCostPoints = billableCostDollarsToPoints(providerCost);

      // These should differ
      expect(tokenActualCost).not.toBe(providerCostPoints);

      // Both paths should execute without error
      await deductUsage("user-123", "pro", estimatedInput, 10000, 1000);
      mockLimitFn.mockClear();

      await deductUsage(
        "user-123",
        "pro",
        estimatedInput,
        10000,
        1000,
        undefined,
        providerCost,
      );
    });
  });

  describe("getTeamMemberUsage", () => {
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

    it("returns 0 when no bucket exists or tokens are unset", async () => {
      const { getTeamMemberUsage } = getIsolatedModule();

      mockHgetallFn.mockResolvedValueOnce(null);
      await expect(getTeamMemberUsage("user-missing")).resolves.toEqual({
        consumedPoints: 0,
      });

      mockHgetallFn.mockResolvedValueOnce({
        billingTransitionType: "paid",
        billingTransitionAtMs: 1_000,
      });
      await expect(getTeamMemberUsage("user-marker")).resolves.toEqual({
        consumedPoints: 0,
      });
    });

    it("returns consumed points within an active annual or monthly cycle", async () => {
      const { getTeamMemberUsage } = getIsolatedModule();
      const refilledAt = 1_700_000_000_000;

      mockHgetallFn.mockResolvedValueOnce({
        tokens: 250_000,
        cycleAllocation: 400_000,
        refilledAt,
      });
      await expect(
        getTeamMemberUsage("user-annual-active", refilledAt + 1_000),
      ).resolves.toEqual({
        consumedPoints: 150_000,
        refreshesAtMs: refilledAt + THIRTY_DAYS_MS,
      });

      mockHgetallFn.mockResolvedValueOnce({
        tokens: 100_000,
        cycleAllocation: 400_000,
        refilledAt,
        billingPeriodEndMs: refilledAt + THIRTY_DAYS_MS + 10_000,
      });
      await expect(
        getTeamMemberUsage(
          "user-monthly-active",
          refilledAt + THIRTY_DAYS_MS + 5_000,
        ),
      ).resolves.toEqual({
        consumedPoints: 300_000,
        periodEndMs: refilledAt + THIRTY_DAYS_MS + 10_000,
      });

      mockHgetallFn.mockResolvedValueOnce({
        tokens: 50_000,
        cycleAllocation: 100_000,
        refilledAt,
      });
      await expect(
        getTeamMemberUsage("user-reduced-allocation", refilledAt + 1_000),
      ).resolves.toMatchObject({ consumedPoints: 50_000 });
    });

    it("returns 0 across an expired annual refill boundary without transferring prior-cycle usage", async () => {
      const { getTeamMemberUsage } = getIsolatedModule();
      const refilledAt = 1_700_000_000_000;

      mockHgetallFn.mockResolvedValueOnce({
        tokens: 0,
        cycleAllocation: 400_000,
        refilledAt,
      });
      await expect(
        getTeamMemberUsage("user-annual-expired", refilledAt + THIRTY_DAYS_MS),
      ).resolves.toEqual({ consumedPoints: 0 });
    });

    it("preserves consumed points during a payment_failed hold using preHoldAllocation", async () => {
      const { getTeamMemberUsage } = getIsolatedModule();
      const refilledAt = 1_700_000_000_000;

      mockHgetallFn.mockResolvedValueOnce({
        tokens: 250_000,
        cycleAllocation: 250_000,
        preHoldAllocation: 400_000,
        refilledAt,
        billingTransitionType: "payment_failed",
      });
      await expect(
        getTeamMemberUsage("user-held", refilledAt + THIRTY_DAYS_MS + 60_000),
      ).resolves.toMatchObject({ consumedPoints: 150_000 });
    });
  });

  describe("addOrgRemovedUsage", () => {
    it("dates usage by the paid period it belongs to when that already ended", async () => {
      const { addOrgRemovedUsage } = getIsolatedModule();
      const ended = Date.now() - 60_000;

      await addOrgRemovedUsage("org_1", "user_1", {
        consumedPoints: 400_000,
        periodEndMs: ended,
      });

      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining("usedUntilMs"),
        ["team:removed_usage:org_1", "team:removed_seats:org_1"],
        ["user_1", 400_000, 0, ended, 30 * 24 * 60 * 60, "user_1"],
      );
    });
  });

  describe("getOrgRemovedSeats", () => {
    it("lists only vacant seats with usage nobody has accounted for", async () => {
      const { getOrgRemovedSeats } = getIsolatedModule();
      const record = {
        points: 250_000,
        cleared: 0,
        refreshesAtMs: 0,
        usedUntilMs: 1_790_000_000_000,
      };
      mockHgetallFn.mockResolvedValueOnce({
        monthly: { ...record, cleared: 100_000 },
        yearly: { ...record, refreshesAtMs: 1_800_000_000_000 },
        taken_over: { ...record, cleared: 250_000 },
        new_member: { ...record, points: 0, cleared: 250_000 },
      });

      await expect(getOrgRemovedSeats("org_1")).resolves.toEqual([
        {
          userId: "monthly",
          usedPoints: 150_000,
          usedUntilMs: 1_790_000_000_000,
        },
        {
          userId: "yearly",
          usedPoints: 250_000,
          usedUntilMs: 1_790_000_000_000,
          refreshesAtMs: 1_800_000_000_000,
        },
      ]);
    });

    it("rejects instead of reporting no usage when Redis is unavailable", async () => {
      const { getOrgRemovedSeats } = getIsolatedModule();
      mockHgetallFn.mockRejectedValueOnce(new Error("Redis unavailable"));

      await expect(getOrgRemovedSeats("org_1")).rejects.toThrow(
        "Redis unavailable",
      );
    });
  });

  describe("clearOrgRemovedUsage", () => {
    it("atomically evaluates CLEAR_ORG_REMOVED_USAGE_SCRIPT and maps applied, already_applied, and stale outcomes", async () => {
      const { clearOrgRemovedUsage } = getIsolatedModule();
      const transition = {
        subscriptionId: "sub_team",
        invoiceId: "in_jan",
        occurredAtMs: 1_790_000_000_000,
      };

      mockEvalFn.mockResolvedValueOnce(1);
      await expect(clearOrgRemovedUsage("org_1", transition)).resolves.toBe(
        "applied",
      );
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.stringContaining("billingTransitionAtMs"),
        [
          "team:removed_usage:org_1",
          "team:removed_usage_reset:org_1",
          "team:removed_seats:org_1",
        ],
        [1_790_000_000_000, "sub_team", "in_jan"],
      );

      mockEvalFn.mockResolvedValueOnce(2);
      await expect(clearOrgRemovedUsage("org_1", transition)).resolves.toBe(
        "already_applied",
      );

      mockEvalFn.mockResolvedValueOnce(0);
      await expect(
        clearOrgRemovedUsage("org_1", {
          subscriptionId: "sub_team",
          invoiceId: "in_dec",
          occurredAtMs: 1_780_000_000_000,
        }),
      ).resolves.toBe("stale");
    });
  });

  describe("end-to-end scenarios", () => {
    it("typical conversation flow: check -> deduct -> complete", async () => {
      const { checkTokenBucketLimit, deductUsage } = getIsolatedModule();

      const rateLimitInfo = await checkTokenBucketLimit(
        "user-123",
        "pro",
        2000,
      );
      expect(rateLimitInfo.pointsDeducted).toBeDefined();

      await deductUsage("user-123", "pro", 2000, 2500, 800);

      expect(mockLimitFn.mock.calls.length).toBe(2);
    });

    it("uses the debit cycle returned by the atomic admission debit", async () => {
      const { checkTokenBucketLimit, refundUsage } = getIsolatedModule();
      mockLimitFn.mockResolvedValueOnce({
        success: true,
        remaining: 249988,
        reset: 2000,
        includedUsageDebit: held(12),
      });
      const info = await checkTokenBucketLimit("user-123", "pro", 2000);
      expect(info.pointsDeducted).toBe(12);
      await refundUsage(
        "user-123",
        "pro",
        12,
        0,
        undefined,
        "failed",
        undefined,
        info.includedUsageDebit,
      );
      expect(mockEvalFn).toHaveBeenCalledWith(
        expect.any(String),
        ["usage:monthly:user-123:pro"],
        ["usage-refund:failed", 12, 250000, "cycle"],
      );
    });
  });
});
