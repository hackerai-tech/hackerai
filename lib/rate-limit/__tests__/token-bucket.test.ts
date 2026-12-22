import { describe, it, expect } from "@jest/globals";
import {
  extraUsageDollarsToPoints,
  extraUsagePointsToDollars,
} from "@/convex/lib/extraUsagePricing";

import {
  billableCostDollarsToPoints,
  calculatePreflightInputCost,
  calculateRawModelUsageCostDollars,
  calculateTokenCost,
  calculateRawTokenCost,
  calculateTierChangeCredits,
  getBudgetLimits,
  getCycleExpireSeconds,
  getSubscriptionPrice,
  includedPointsToExtraUsagePoints,
  extraUsagePointsToIncludedPoints,
  isUserRateLimitKey,
  POINTS_PER_DOLLAR,
  usesCanonicalTokenBilling,
} from "../token-bucket";

/**
 * Unit tests for token-bucket rate limiting pure functions.
 *
 * Note: The async functions (checkTokenBucketLimit, deductUsage, refundUsage)
 * are difficult to unit test in isolation due to the singleton Redis client pattern
 * and Jest module caching. These functions are better suited for integration tests
 * that can properly initialize and control the Redis/Ratelimit dependencies.
 */
describe("token-bucket", () => {
  // ==========================================================================
  // calculateTokenCost - Core pricing logic
  // ==========================================================================
  describe("calculateTokenCost", () => {
    it("should return 0 for zero or negative tokens", () => {
      expect(calculateTokenCost(0, "input")).toBe(0);
      expect(calculateTokenCost(0, "output")).toBe(0);
      expect(calculateTokenCost(-100, "input")).toBe(0);
      expect(calculateTokenCost(-100, "output")).toBe(0);
    });

    it("should calculate input token cost correctly ($0.50/1M tokens * 1.2x)", () => {
      // 1M input tokens = $0.50 * 1.2 = 6000 points
      expect(calculateTokenCost(1_000_000, "input")).toBe(6000);
      // 1K input tokens = ceil(0.001 * 0.5 * 10000 * 1.2) = 6 points
      expect(calculateTokenCost(1000, "input")).toBe(6);
      // 10M input tokens = $5.00 * 1.2 = 60000 points
      expect(calculateTokenCost(10_000_000, "input")).toBe(60000);
    });

    it("should calculate output token cost correctly ($3.00/1M tokens * 1.2x)", () => {
      // 1M output tokens = $3.00 * 1.2 = 36000 points
      expect(calculateTokenCost(1_000_000, "output")).toBe(36000);
      // 1K output tokens = ceil(0.001 * 3.0 * 10000 * 1.2) = 36 points
      expect(calculateTokenCost(1000, "output")).toBe(36);
      // 10M output tokens = $30.00 * 1.2 = 360000 points
      expect(calculateTokenCost(10_000_000, "output")).toBe(360000);
    });

    it("should round up small amounts to at least 1 point", () => {
      expect(calculateTokenCost(1, "input")).toBe(1);
      expect(calculateTokenCost(1, "output")).toBe(1);
      expect(calculateTokenCost(100, "input")).toBe(1);
    });

    it("output should cost 6x input (ratio of $3.00/$0.50)", () => {
      const inputCost = calculateTokenCost(1_000_000, "input");
      const outputCost = calculateTokenCost(1_000_000, "output");
      expect(outputCost / inputCost).toBe(6);
    });

    it("should use Math.ceil to always round up", () => {
      // 10 tokens at $0.50/1M * 1.2 = fractional point → rounds up to 1
      expect(calculateTokenCost(10, "input")).toBe(1);
      // 10000 tokens at $0.50/1M * 1.2 = 60 points
      expect(calculateTokenCost(10000, "input")).toBe(60);
    });
  });

  // ==========================================================================
  // calculateRawTokenCost - Analytics/reporting cost without usage multiplier
  // ==========================================================================
  describe("calculateRawTokenCost", () => {
    it("should return 0 for zero or negative tokens", () => {
      expect(calculateRawTokenCost(0, "input")).toBe(0);
      expect(calculateRawTokenCost(0, "output")).toBe(0);
      expect(calculateRawTokenCost(-100, "input")).toBe(0);
      expect(calculateRawTokenCost(-100, "output")).toBe(0);
    });

    it("should calculate raw input token cost without the 1.2x multiplier", () => {
      expect(calculateRawTokenCost(1_000_000, "input")).toBe(5000);
      expect(calculateRawTokenCost(1000, "input")).toBe(5);
    });

    it("should calculate raw output token cost without the 1.2x multiplier", () => {
      expect(calculateRawTokenCost(1_000_000, "output")).toBe(30000);
      expect(calculateRawTokenCost(1000, "output")).toBe(30);
    });
  });

  describe("calculateRawModelUsageCostDollars", () => {
    it("prices cached and uncached input at the served model's rates", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 800_000,
          modelName: "x-ai/grok-4.5",
        }),
      ).toBeCloseTo(1.4);
    });

    it("prices DeepSeek V4 Flash 0731 cached input at OpenRouter's $0.0028/M rate", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 800_000,
          cacheWriteTokens: 100_000,
          modelName: "deepseek/deepseek-v4-flash-20260731",
        }),
      ).toBeCloseTo(0.05824, 5);
    });

    it("prices the previous canonical DeepSeek V4 Flash response ID", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 800_000,
          cacheWriteTokens: 100_000,
          modelName: "deepseek/deepseek-v4-flash-20260423",
        }),
      ).toBeCloseTo(0.0504, 5);
    });

    it("recognizes dated Anthropic response model IDs", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 200,
          outputTokens: 40,
          cacheReadTokens: 20,
          cacheWriteTokens: 10,
          modelName: "anthropic/claude-4.6-opus-20260205",
        }),
      ).toBeCloseTo(0.0019225);
    });

    it("clamps invalid and overlapping cache token counts", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 100,
          outputTokens: Number.NaN,
          cacheReadTokens: 80,
          cacheWriteTokens: 80,
          modelName: "model-deepseek-v4-pro-0813",
        }),
      ).toBeCloseTo(0.00000899);
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: Number.POSITIVE_INFINITY,
          outputTokens: Number.NEGATIVE_INFINITY,
          cacheReadTokens: Number.NaN,
        }),
      ).toBe(0);
    });
  });

  // ==========================================================================
  // getBudgetLimits - Subscription tier limits (monthly credit pool)
  // ==========================================================================
  describe("getBudgetLimits", () => {
    it("should return 0 limit for free tier", () => {
      const limits = getBudgetLimits("free");
      expect(limits.monthly).toBe(0);
    });

    it("should return fixed monthly credits for pro tier ($25)", () => {
      const limits = getBudgetLimits("pro");
      expect(limits.monthly).toBe(250_000);
    });

    it("should return fixed monthly credits for pro-plus tier ($60)", () => {
      const limits = getBudgetLimits("pro-plus");
      expect(limits.monthly).toBe(600_000);
    });

    it("should return fixed monthly credits for ultra tier ($200)", () => {
      const limits = getBudgetLimits("ultra");
      expect(limits.monthly).toBe(2_000_000);
    });

    it("should return fixed monthly credits for team tier ($40)", () => {
      const limits = getBudgetLimits("team");
      expect(limits.monthly).toBe(400_000);
    });

    it("ultra should have 8x more monthly credits than pro", () => {
      const proLimits = getBudgetLimits("pro");
      const ultraLimits = getBudgetLimits("ultra");

      expect(ultraLimits.monthly / proLimits.monthly).toBe(8);
    });

    it("pro-plus should have 2.4x more monthly credits than pro", () => {
      const proLimits = getBudgetLimits("pro");
      const proPlusLimits = getBudgetLimits("pro-plus");

      expect(proPlusLimits.monthly / proLimits.monthly).toBe(2.4);
    });

    it("team should have 1.6x more monthly credits than pro", () => {
      const proLimits = getBudgetLimits("pro");
      const teamLimits = getBudgetLimits("team");

      expect(teamLimits.monthly / proLimits.monthly).toBe(1.6);
    });

    it("should return 0 for unknown subscription tier", () => {
      const limits = getBudgetLimits("nonexistent" as any);
      expect(limits.monthly).toBe(0);
    });
  });

  // ==========================================================================
  // getSubscriptionPrice - Dollar amount from credits
  // ==========================================================================
  describe("getSubscriptionPrice", () => {
    it("should return 0 for free tier", () => {
      expect(getSubscriptionPrice("free")).toBe(0);
    });

    it("should return subscription price in dollars for each tier", () => {
      expect(getSubscriptionPrice("pro")).toBe(25);
      expect(getSubscriptionPrice("pro-plus")).toBe(60);
      expect(getSubscriptionPrice("ultra")).toBe(200);
      expect(getSubscriptionPrice("team")).toBe(40);
    });

    it("should return 0 for unknown tier", () => {
      expect(getSubscriptionPrice("nonexistent" as any)).toBe(0);
    });

    it("should be consistent with getBudgetLimits", () => {
      for (const tier of [
        "free",
        "pro",
        "pro-plus",
        "ultra",
        "team",
      ] as const) {
        const dollars = getSubscriptionPrice(tier);
        const points = getBudgetLimits(tier).monthly;
        expect(dollars).toBe(points / POINTS_PER_DOLLAR);
      }
    });
  });

  // ==========================================================================
  // POINTS_PER_DOLLAR constant
  // ==========================================================================
  describe("POINTS_PER_DOLLAR", () => {
    it("should be 10000 (1 point = $0.0001)", () => {
      expect(POINTS_PER_DOLLAR).toBe(10_000);
    });
  });

  describe("billableCostDollarsToPoints", () => {
    it("applies the normal usage multiplier to raw provider and tool cost", () => {
      expect(billableCostDollarsToPoints(1)).toBe(12_000);
      expect(billableCostDollarsToPoints(0.005)).toBe(60);
      expect(billableCostDollarsToPoints(0.000000000001)).toBe(1);
    });

    it("returns 0 for non-positive or invalid cost", () => {
      expect(billableCostDollarsToPoints(0)).toBe(0);
      expect(billableCostDollarsToPoints(-1)).toBe(0);
      expect(billableCostDollarsToPoints(Number.NaN)).toBe(0);
    });
  });

  describe("Extra Usage request pricing", () => {
    it("charges $1.80 for $1 of raw cost without revaluing purchased credit", () => {
      const purchasedPoints = extraUsageDollarsToPoints(15);
      const requestPoints = includedPointsToExtraUsagePoints(
        billableCostDollarsToPoints(1),
      );

      expect(purchasedPoints).toBe(100_000);
      expect(requestPoints).toBe(12_000);
      expect(extraUsagePointsToDollars(requestPoints)).toBeCloseTo(1.8);
      expect(
        extraUsagePointsToDollars(purchasedPoints - requestPoints),
      ).toBeCloseTo(13.2);
    });

    it("uses the same marked-up points for either balance", () => {
      expect(includedPointsToExtraUsagePoints(12_000)).toBe(12_000);
      expect(extraUsagePointsToIncludedPoints(12_000)).toBe(12_000);
    });

    it("rounds deductions up so small requests are never free", () => {
      expect(includedPointsToExtraUsagePoints(1)).toBe(1);
      expect(includedPointsToExtraUsagePoints(0.01)).toBe(1);
      expect(includedPointsToExtraUsagePoints(12.25)).toBe(13);
      expect(includedPointsToExtraUsagePoints(12.0000000001)).toBe(12);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      "ignores invalid or non-positive points: %s",
      (points) => {
        expect(includedPointsToExtraUsagePoints(points)).toBe(0);
        expect(extraUsagePointsToIncludedPoints(points)).toBe(0);
      },
    );
  });

  describe("getCycleExpireSeconds", () => {
    it("uses the default 30-day TTL without a future billing period end", () => {
      expect(getCycleExpireSeconds(undefined, 1_000)).toBe(30 * 24 * 60 * 60);
      expect(getCycleExpireSeconds(999, 1_000)).toBe(30 * 24 * 60 * 60);
    });

    it("keeps buckets alive through longer billing periods", () => {
      const now = 1_000;
      const periodEnd = now + 31 * 24 * 60 * 60;

      expect(getCycleExpireSeconds(periodEnd, now)).toBe(32 * 24 * 60 * 60);
    });
  });

  describe("isUserRateLimitKey", () => {
    const userId = "user_123";

    it("matches all rate-limit namespaces owned by the user", () => {
      expect(isUserRateLimitKey(`usage:monthly:${userId}:pro`, userId)).toBe(
        true,
      );
      expect(isUserRateLimitKey(`upgrade:carryover:${userId}`, userId)).toBe(
        true,
      );
      expect(
        isUserRateLimitKey(
          `upgrade:carryover:${userId}:in_upgrade:claim`,
          userId,
        ),
      ).toBe(true);
      expect(isUserRateLimitKey(`free_limit:${userId}:free:ask`, userId)).toBe(
        true,
      );
      expect(isUserRateLimitKey(`free_referral_bonus:${userId}`, userId)).toBe(
        true,
      );
      expect(
        isUserRateLimitKey(`free_referral_bonus_grant:ref:${userId}`, userId),
      ).toBe(true);
      expect(
        isUserRateLimitKey(`free_agent_limit:${userId}:agent`, userId),
      ).toBe(true);
      expect(
        isUserRateLimitKey(`free_monthly_cost:${userId}:2026-06`, userId),
      ).toBe(true);
      expect(
        isUserRateLimitKey(
          `free_monthly_subagent_cost:${userId}:run-1`,
          userId,
        ),
      ).toBe(true);
      expect(
        isUserRateLimitKey(`free_usage_budget_started:v1:${userId}`, userId),
      ).toBe(true);
      expect(isUserRateLimitKey(`free_run_lock:${userId}`, userId)).toBe(true);
      expect(
        isUserRateLimitKey(`free_agent_activation:v1:${userId}`, userId),
      ).toBe(true);
      expect(
        isUserRateLimitKey(
          `free_agent_activation_assignment:v1:${userId}`,
          userId,
        ),
      ).toBe(true);
      expect(
        isUserRateLimitKey(
          `free_agent_activation_assignment:v2:${userId}`,
          userId,
        ),
      ).toBe(true);
      expect(
        isUserRateLimitKey(`team:debt_applied:org_123:${userId}`, userId),
      ).toBe(true);
    });

    it("rejects unrelated keys that contain the same user id", () => {
      expect(isUserRateLimitKey(`chat:${userId}:messages`, userId)).toBe(false);
      expect(
        isUserRateLimitKey(`team:removed_usage:org_${userId}`, userId),
      ).toBe(false);
      expect(isUserRateLimitKey(`usage:monthly:user_456:pro`, userId)).toBe(
        false,
      );
      expect(
        isUserRateLimitKey(`free_agent_activation:v1:${userId}_other`, userId),
      ).toBe(false);
      for (const key of [
        `free_agent_activation_assignment:v1:${userId}_other`,
        `free_agent_activation_assignment:v1:other_${userId}`,
        `free_agent_activation_assignment:vx:${userId}`,
        `free_agent_activation_assignment:${userId}`,
      ]) {
        expect(isUserRateLimitKey(key, userId)).toBe(false);
      }
    });
  });

  // ==========================================================================
  // Cost calculation integration scenarios
  // ==========================================================================
  describe("cost calculation scenarios", () => {
    it("typical conversation should cost reasonable points", () => {
      // Typical: 2000 input tokens, 500 output tokens (with 1.2x multiplier)
      const inputCost = calculateTokenCost(2000, "input"); // 12 points
      const outputCost = calculateTokenCost(500, "output"); // 18 points
      const totalCost = inputCost + outputCost; // 30 points

      expect(inputCost).toBe(12);
      expect(outputCost).toBe(18);
      expect(totalCost).toBe(30);
    });

    it("pro user should afford many typical conversations per month", () => {
      const monthlyBudget = getBudgetLimits("pro").monthly;
      const typicalCost = 30; // points per conversation (with 1.2x multiplier)

      const conversationsPerMonth = Math.floor(monthlyBudget / typicalCost);
      expect(conversationsPerMonth).toBe(8333);
    });

    it("long context request should cost proportionally more", () => {
      const longContextCost = calculateTokenCost(100_000, "input"); // 600 points
      const shortContextCost = calculateTokenCost(1_000, "input"); // 6 points

      expect(longContextCost).toBe(600);
      expect(shortContextCost).toBe(6);
      expect(longContextCost).toBeGreaterThan(shortContextCost * 90);
    });

    it("heavy output request should be significantly more expensive", () => {
      // Agent generating lots of code
      const inputCost = calculateTokenCost(5000, "input"); // 30 points
      const outputCost = calculateTokenCost(10000, "output"); // 360 points

      expect(outputCost).toBeGreaterThan(inputCost * 10);
    });
  });

  // ==========================================================================
  // Proration calculation logic
  // ==========================================================================
  describe("calculateTierChangeCredits", () => {
    it("adds the prorated plan difference for an exhausted Pro→Pro+ upgrade", () => {
      const result = calculateTierChangeCredits(
        600_000,
        250_000,
        0,
        0.41581478,
      );

      expect(result).toEqual({
        consumedCredits: 250_000,
        incrementalCredits: 145_535,
        cycleAllocation: 395_535,
        remainingCredits: 145_535,
      });
    });

    it("preserves unused old credits and adds only the prorated difference", () => {
      const result = calculateTierChangeCredits(
        600_000,
        250_000,
        80_000,
        1 / 3,
      );

      expect(result).toEqual({
        consumedCredits: 170_000,
        incrementalCredits: 116_666,
        cycleAllocation: 366_666,
        remainingCredits: 196_666,
      });
    });

    it("uses the stored cycle allocation for grandfathered plans", () => {
      const result = calculateTierChangeCredits(600_000, 200_000, 50_000, 0.5);

      expect(result).toEqual({
        consumedCredits: 150_000,
        incrementalCredits: 200_000,
        cycleAllocation: 400_000,
        remainingCredits: 250_000,
      });
    });

    it("uses the old plan ceiling on a second prorated upgrade", () => {
      const result = calculateTierChangeCredits(
        2_000_000,
        425_000,
        175_000,
        0.25,
        600_000,
      );

      expect(result).toEqual({
        consumedCredits: 250_000,
        incrementalCredits: 350_000,
        cycleAllocation: 775_000,
        remainingCredits: 525_000,
      });
    });

    it("retains spent credits through a downgrade and later upgrade", () => {
      const downgraded = calculateTierChangeCredits(
        600_000,
        2_000_000,
        500_000,
        0.5,
        2_000_000,
      );
      const upgraded = calculateTierChangeCredits(
        2_000_000,
        downgraded.cycleAllocation,
        downgraded.remainingCredits,
        0.25,
        600_000,
        downgraded.consumedCredits,
      );

      expect(downgraded).toMatchObject({
        consumedCredits: 1_500_000,
        cycleAllocation: 600_000,
        remainingCredits: 0,
      });
      expect(upgraded).toMatchObject({
        consumedCredits: 1_500_000,
        incrementalCredits: 350_000,
        cycleAllocation: 950_000,
        remainingCredits: 0,
      });
    });

    it("caps a downgrade without restoring consumed usage", () => {
      const result = calculateTierChangeCredits(250_000, 600_000, 400_000, 0.5);

      expect(result).toEqual({
        consumedCredits: 200_000,
        incrementalCredits: 0,
        cycleAllocation: 250_000,
        remainingCredits: 50_000,
      });
    });

    it("does not increase a partially prorated allocation on downgrade", () => {
      const result = calculateTierChangeCredits(
        600_000,
        425_000,
        175_000,
        0.1,
        2_000_000,
      );

      expect(result).toEqual({
        consumedCredits: 250_000,
        incrementalCredits: 0,
        cycleAllocation: 425_000,
        remainingCredits: 175_000,
      });
    });

    it("clamps invalid remaining credits and proration ratios", () => {
      expect(calculateTierChangeCredits(600_000, 250_000, 999_999, 2)).toEqual({
        consumedCredits: 0,
        incrementalCredits: 350_000,
        cycleAllocation: 600_000,
        remainingCredits: 600_000,
      });
    });
  });

  // ==========================================================================
  // Per-model pricing - calculateTokenCost with modelName parameter
  // ==========================================================================
  describe("per-model pricing", () => {
    it("should use default pricing when no modelName is provided", () => {
      // Default: $0.50 input, $3.00 output (with 1.2x multiplier)
      expect(calculateTokenCost(1_000_000, "input")).toBe(6000);
      expect(calculateTokenCost(1_000_000, "output")).toBe(36000);
    });

    it("should use default pricing for unknown model names", () => {
      expect(calculateTokenCost(1_000_000, "input", "unknown-model")).toBe(
        6000,
      );
      expect(calculateTokenCost(1_000_000, "output", "unknown-model")).toBe(
        36000,
      );
    });

    it("should use DeepSeek V4 Pro pricing ($0.435/$0.87)", () => {
      expect(
        calculateTokenCost(1_000_000, "input", "model-deepseek-v4-pro-0813"),
      ).toBe(5220);
      expect(
        calculateTokenCost(
          1_000_000,
          "output",
          "deepseek/deepseek-v4-pro-0813",
        ),
      ).toBe(10440);
    });

    it.each(["model-glm-5.3", "z-ai/glm-5.3", "z-ai/glm-5.3-20260816"])(
      "should use GLM 5.3 pricing for %s ($1.40/$4.40)",
      (modelName) => {
        expect(calculateTokenCost(1_000_000, "input", modelName)).toBe(16800);
        expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(52800);
      },
    );

    it.each([
      "model-glm-5.3-flash",
      "model-glm-5.3-flash-pro",
      "model-glm-5.3-flash-agent",
      "ask-model-free-glm",
      "z-ai/glm-5.3-flash",
    ])(
      "should use the conservative GLM 5.3 Flash ceiling for %s ($0.15/$0.50)",
      (modelName) => {
        expect(calculateTokenCost(1_000_000, "input", modelName)).toBe(1800);
        expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(6000);
      },
    );

    it.each([
      "model-deepseek-v4-flash-vision",
      "ask-model-free",
      "ask-model-free-deepseek-v41",
      "model-deepseek-v4-flash-vision-pro",
      "agent-model-free",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-20260910",
    ])(
      "should use the DeepSeek V4.1 Flash peak ceiling for %s ($0.30/$1.20)",
      (modelName) => {
        expect(calculateTokenCost(1_000_000, "input", modelName)).toBe(3600);
        expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(14400);
        expect(
          calculateRawModelUsageCostDollars({
            inputTokens: 1_000_000,
            outputTokens: 1_000_000,
            cacheReadTokens: 500_000,
            modelName,
          }),
        ).toBeCloseTo(1.353);
      },
    );

    it("enables canonical token billing only for multi-provider DeepSeek V4.1 Flash and Ergo 1.0 models", () => {
      for (const canonicalModel of [
        "model-deepseek-v4.1-flash-1017-pro",
        "deepseek/deepseek-v4.1-flash-1017",
        "deepseek/deepseek-v4.1-flash-20261017",
        "model-deepseek-v4-flash-vision",
        "model-deepseek-v4-flash-vision-pro",
        "agent-model-free",
        "ask-model-free",
        "ask-model-free-deepseek-v41",
        "deepseek/deepseek-v4.1-flash",
        "deepseek/deepseek-v4.1-flash-20260910",
        "model-ergo-1.0-bedrock",
        "amazon/ergo-1.0",
        "amazon/ergo-1.0-20261201",
      ]) {
        expect(usesCanonicalTokenBilling(canonicalModel)).toBe(true);
      }

      for (const providerBilledModel of [
        undefined,
        "model-grok-4.6-bedrock",
        "x-ai/grok-4.6",
        "model-inference-cyber",
        "deepseek-v4.1-flash-1017-cyber",
        "model-glm-5.3-flash",
        "z-ai/glm-5.3-flash",
        "anthropic/claude-opus-4.6",
      ]) {
        expect(usesCanonicalTokenBilling(providerBilledModel)).toBe(false);
      }
    });

    it.each([
      "deepseek-v4.1-flash-1214-cyber",
      "deepseek-v4.1-flash-1017-cyber",
    ])("prices uncached, cached and output tokens on %s", (modelName) => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 2_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
          modelName,
        }),
      ).toBeCloseTo(1.307, 6);
    });

    it("preserves historical experimental vision pricing", () => {
      const modelName = "deepseek/deepseek-v4-flash-vision-exp";
      expect(calculateTokenCost(1_000_000, "input", modelName)).toBe(5280);
      expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(15840);
    });

    it.each([
      "deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-flash-20260423",
    ])(
      "should use previous DeepSeek V4 Flash pricing for %s ($0.09/$0.18)",
      (modelName) => {
        expect(calculateTokenCost(1_000_000, "input", modelName)).toBe(1080);
        expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(2160);
      },
    );

    it.each([
      "deepseek/deepseek-v4-flash-0731",
      "deepseek/deepseek-v4-flash-20260731",
    ])(
      "should use DeepSeek V4 Flash 0731 pricing for %s ($0.14/$0.28)",
      (modelName) => {
        expect(calculateTokenCost(1_000_000, "input", modelName)).toBe(1680);
        expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(3360);
      },
    );

    it.each([
      "x-ai/grok-4.5",
      "x-ai/grok-4.6",
      "x-ai/grok-4.5-20260708",
      "model-grok-4.6",
      "model-grok-4.5",
      "model-grok-4.5-pro",
      "fallback-agent-model",
      "fallback-ask-model",
    ])("should use Grok base pricing for %s ($2.00/$6.00)", (modelName) => {
      expect(calculateTokenCost(100_000, "input", modelName)).toBe(2400);
      expect(calculateTokenCost(1_000_000, "output", modelName)).toBe(72000);
    });

    it("uses Grok 4.6 base pricing below 200k prompt tokens", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 199_999,
          outputTokens: 10_000,
          modelName: "model-grok-4.6",
        }),
      ).toBeCloseTo(0.459998);
    });

    it("uses Grok 4.6 doubled pricing from 200k prompt tokens", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 200_000,
          outputTokens: 10_000,
          modelName: "x-ai/grok-4.6",
        }),
      ).toBeCloseTo(0.92);
      expect(
        calculateTokenCost(10_000, "output", "model-grok-4.6", 200_000),
      ).toBe(1440);
    });

    it("keeps Grok 4.5 Pro on flat pricing above 200k prompt tokens", () => {
      expect(
        calculateRawModelUsageCostDollars({
          inputTokens: 200_000,
          outputTokens: 10_000,
          modelName: "model-grok-4.5-pro",
        }),
      ).toBeCloseTo(0.46);
    });

    it("higher-priced models should deplete budget faster", () => {
      const monthlyBudget = getBudgetLimits("pro").monthly;
      // Typical conversation: 2000 input + 500 output tokens
      const defaultCost =
        calculateTokenCost(2000, "input") + calculateTokenCost(500, "output");
      const grokCost =
        calculateTokenCost(2000, "input", "model-grok-4.6") +
        calculateTokenCost(500, "output", "model-grok-4.6");

      const defaultConversations = Math.floor(monthlyBudget / defaultCost);
      const grokConversations = Math.floor(monthlyBudget / grokCost);

      expect(defaultConversations).toBeGreaterThan(grokConversations);
    });
  });

  // ==========================================================================
  // Team seat rotation protection - budget constants
  // ==========================================================================
  describe("team seat rotation protection", () => {
    it("team tier should have 400k monthly credits ($40)", () => {
      const teamLimits = getBudgetLimits("team");
      expect(teamLimits.monthly).toBe(400_000);
    });

    it("team member consuming all credits should equal tier max", () => {
      const teamMax = getBudgetLimits("team").monthly;
      // consumed = teamMax - remaining; when remaining=0, consumed=teamMax
      const consumed = teamMax - 0;
      expect(consumed).toBe(400_000);
    });

    it("partial consumption should be correctly calculated", () => {
      const teamMax = getBudgetLimits("team").monthly;
      const remaining = 150_000;
      const consumed = teamMax - remaining;
      expect(consumed).toBe(250_000);
    });

    it("seat debt should be capped at one seat's worth (400k)", () => {
      const teamMax = getBudgetLimits("team").monthly;
      // Even if org debt is 800k (2 members removed), each new member absorbs at most 400k
      const orgDebt = 800_000;
      const debit = Math.min(orgDebt, teamMax);
      expect(debit).toBe(400_000);
    });

    it("seat debt should handle zero remaining debt", () => {
      const orgDebt = 0;
      const teamMax = getBudgetLimits("team").monthly;
      const debit = Math.min(orgDebt, teamMax);
      expect(debit).toBe(0);
    });
  });

  // ==========================================================================
  // calculatePreflightInputCost - Cache-aware upfront reservation
  // ==========================================================================
  describe("calculatePreflightInputCost", () => {
    it("keeps 100% uncached reservation for small prompts <= 4K tokens", () => {
      expect(
        calculatePreflightInputCost(0, "deepseek/deepseek-v4.1-flash-1214"),
      ).toBe(0);
      expect(
        calculatePreflightInputCost(4_000, "deepseek/deepseek-v4.1-flash-1214"),
      ).toBe(
        calculateTokenCost(4_000, "input", "deepseek/deepseek-v4.1-flash-1214"),
      );
    });

    it("applies conservative 15% uncached + 85% cacheRead pricing on large warm prompts", () => {
      // 100K DeepSeek 1214 ($0.30 in / $0.006 cacheRead, 1.2x):
      // 15K * $0.30/M + 85K * $0.006/M = $0.00501 -> * 10000 * 1.2 = 60.12 -> 61 pts
      // vs 360 pts at 100% uncached.
      const preflight = calculatePreflightInputCost(
        100_000,
        "deepseek/deepseek-v4.1-flash-1214",
      );
      const uncached = calculateTokenCost(
        100_000,
        "input",
        "deepseek/deepseek-v4.1-flash-1214",
      );
      expect(preflight).toBe(61);
      expect(uncached).toBe(360);
      expect(preflight).toBeLessThan(uncached);

      // 150K Grok 4.6 ($2.00 in / $0.50 cacheRead, 1.2x):
      // 22.5K * $2/M + 127.5K * $0.50/M = $0.10875 -> * 10000 * 1.2 = 1,305 pts
      // vs 3,600 pts at 100% uncached.
      expect(calculatePreflightInputCost(150_000, "x-ai/grok-4.6")).toBe(1_305);
      expect(calculateTokenCost(150_000, "input", "x-ai/grok-4.6")).toBe(3_600);
    });

    it("enforces the 4K uncached floor on medium prompts (10K tokens)", () => {
      // 10K DeepSeek 1214: 4K uncached + 6K cacheRead = $0.001236 * 10000 * 1.2 = 14.832 -> 15 pts
      expect(
        calculatePreflightInputCost(
          10_000,
          "deepseek/deepseek-v4.1-flash-1214",
        ),
      ).toBe(15);
    });
  });
});
