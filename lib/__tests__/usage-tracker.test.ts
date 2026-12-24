import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { UsageTracker, createUsageModelSelection } from "../usage-tracker";
import {
  observeServedModelFallback,
  recordRequestedModelFallback,
} from "@/convex/lib/usageModelSelection";
import { BudgetMonitor } from "@/lib/chat/budget-monitor";
import { getPaidRecoveryBillingRateCap } from "@/lib/chat/paid-deepseek-recovery";
import {
  billableCostDollarsToPoints,
  POINTS_PER_DOLLAR,
} from "@/lib/rate-limit/token-bucket";
import {
  createUsageSettlementState,
  getUnsettledUsagePoints,
} from "@/lib/rate-limit/usage-settlement";

describe("UsageTracker", () => {
  let tracker: UsageTracker;

  beforeEach(() => {
    tracker = new UsageTracker();
    jest.clearAllMocks();
  });

  it.each([
    { label: "loop recovery", retry: { isLoopRecovery: true } },
    {
      label: "a non-durable output-limit fallback",
      retry: { preserveIncurredUsage: true },
    },
  ])(
    "keeps recorded primary work billable and budgeted after $label",
    ({ retry }) => {
      tracker.accumulateStep(
        { inputTokens: 100, outputTokens: 20, raw: { cost: 0.6 } },
        "primary",
      );
      tracker.nonModelCost = 0.1;
      tracker.prepareModelRetry(retry);
      tracker.accumulateStep(
        { inputTokens: 50, outputTokens: 10, raw: { cost: 0.4 } },
        "fallback",
      );

      const cost = tracker.computeCostDollars("fallback");
      expect(cost).toBeCloseTo(1.1);
      expect(tracker.inputTokens).toBe(150);
      expect(tracker.outputTokens).toBe(30);
      expect(tracker.measurementProperties("fallback")).toMatchObject({
        usage_discarded_retry_cost_dollars: 0,
        usage_retry_resets: 0,
      });

      const rateLimitInfo = {
        remaining: 0.4 * POINTS_PER_DOLLAR,
        resetTime: new Date(),
        limit: POINTS_PER_DOLLAR,
        pointsDeducted: billableCostDollarsToPoints(0.6),
      };
      const usage = tracker.createUsageCostRecord({
        selectedModel: "primary",
        accountingModel: "fallback",
        rateLimitInfo,
      });
      expect(usage.modelCostDollars).toBeCloseTo(1);
      expect(usage.costDollars).toBeCloseTo(cost);
      expect(
        getUnsettledUsagePoints(
          createUsageSettlementState(rateLimitInfo),
          usage.costDollars,
        ),
      ).toBeCloseTo(billableCostDollarsToPoints(0.5));

      const monitor = new BudgetMonitor(
        {
          monthlyLimitPoints: POINTS_PER_DOLLAR,
          monthlyRemainingAtStart: POINTS_PER_DOLLAR,
          monthlyResetTime: new Date(),
          extraUsageEnabledAtStart: false,
          extraUsageHasBalanceAtStart: false,
          extraUsageBalanceAtStart: 0,
          extraUsageAutoReload: false,
        },
        { write: jest.fn() } as any,
        "pro",
      );
      expect(monitor.checkAfterStep(cost).type).toBe("abort");
    },
  );

  it("retains primary token estimates when loop recovery changes models", () => {
    tracker.accumulateStep(
      { inputTokens: 1000, outputTokens: 200 },
      "model-default",
    );
    const primaryCost = tracker.computeModelCostDollars("model-default");
    expect(primaryCost).toBeGreaterThan(0);

    tracker.prepareModelRetry({ isLoopRecovery: true });
    tracker.accumulateStep(
      { inputTokens: 50, outputTokens: 10, raw: { cost: 0.4 } },
      "model-grok-4.6",
    );

    expect(tracker.computeModelCostDollars("model-grok-4.6")).toBeCloseTo(
      primaryCost + 0.4,
      8,
    );
    expect(tracker.hasAuthoritativeModelCost).toBe(false);
  });

  describe("usage settlement correlation", () => {
    it("uses one stable identifier for the tracker lifetime", () => {
      expect(tracker.usageSettlementId).toEqual(expect.any(String));
      expect(tracker.usageSettlementId).toBe(tracker.usageSettlementId);
      expect(new UsageTracker().usageSettlementId).not.toBe(
        tracker.usageSettlementId,
      );
    });
  });

  describe("accumulateStep", () => {
    it("should sum tokens across multiple steps", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      });
      tracker.accumulateStep({
        inputTokens: 200,
        outputTokens: 75,
        totalTokens: 275,
      });

      expect(tracker.inputTokens).toBe(300);
      expect(tracker.outputTokens).toBe(125);
      expect(tracker.totalTokens).toBe(425);
    });

    it("should accumulate cache tokens", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: 50,
        inputTokenDetails: { cacheReadTokens: 30, cacheWriteTokens: 10 },
      });
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: 50,
        inputTokenDetails: { cacheReadTokens: 20 },
      });

      expect(tracker.cacheReadTokens).toBe(50);
      expect(tracker.cacheWriteTokens).toBe(10);
    });

    it("should accumulate provider cost", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: 50,
        raw: { cost: 0.001 },
      });
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: 50,
        raw: { cost: 0.002 },
      });

      expect(tracker.providerCost).toBeCloseTo(0.003);
    });

    it("should track lastStepInputTokens from most recent step", () => {
      tracker.accumulateStep({ inputTokens: 100, outputTokens: 0 });
      tracker.accumulateStep({ inputTokens: 200, outputTokens: 0 });

      expect(tracker.lastStepInputTokens).toBe(200);
    });

    it("should handle missing fields gracefully", () => {
      tracker.accumulateStep({});

      expect(tracker.inputTokens).toBe(0);
      expect(tracker.outputTokens).toBe(0);
      expect(tracker.providerCost).toBe(0);
    });

    it.each([
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "100",
      null,
    ])(
      "ignores malformed %p token counts without reducing earlier usage",
      (malformed) => {
        const value = malformed as unknown as number;
        tracker.accumulateStep({
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
        });
        tracker.accumulateStep({
          inputTokens: value,
          outputTokens: value,
          totalTokens: value,
          inputTokenDetails: {
            cacheReadTokens: value,
            cacheWriteTokens: value,
          },
        });

        expect(tracker.inputTokens).toBe(100);
        expect(tracker.outputTokens).toBe(50);
        expect(tracker.totalTokens).toBe(150);
        expect(tracker.cacheReadTokens).toBe(0);
        expect(tracker.cacheWriteTokens).toBe(0);
        expect(tracker.lastStepInputTokens).toBe(0);
        expect(tracker.hasCacheData).toBe(false);
      },
    );

    it("keeps valid fields when another field in the receipt is malformed", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: -1,
        totalTokens: 1.5,
      });
      tracker.accumulateStep({
        inputTokens: "7" as unknown as number,
        outputTokens: 3,
      });

      expect(tracker.inputTokens).toBe(100);
      expect(tracker.outputTokens).toBe(3);
      // Each invalid or missing total falls back to its valid components.
      expect(tracker.totalTokens).toBe(103);
    });

    it("keeps a valid provider total that differs from its components", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 175,
      });

      expect(tracker.totalTokens).toBe(175);
    });

    it("does not discount cache counts without a valid input to bound them", () => {
      tracker.accumulateStep(
        { inputTokenDetails: { cacheReadTokens: 10, cacheWriteTokens: 10 } },
        "anthropic/claude-4.6-opus-20260205",
      );
      tracker.accumulateStep(
        {
          inputTokens: 1.5,
          outputTokens: 0,
          inputTokenDetails: { cacheReadTokens: 0 },
        },
        "anthropic/claude-4.6-opus-20260205",
      );

      expect(tracker.cacheReadTokens).toBe(0);
      expect(tracker.cacheWriteTokens).toBe(0);
      expect(tracker.hasCacheData).toBe(false);
    });

    it("leaves bounded read and write overlap to the existing pricing caps", () => {
      tracker.accumulateStep(
        {
          inputTokens: 100_000,
          outputTokens: 0,
          inputTokenDetails: {
            cacheReadTokens: 80_000,
            cacheWriteTokens: 50_000,
          },
        },
        "anthropic/claude-4.6-opus-20260205",
      );

      expect(tracker.cacheReadTokens).toBe(80_000);
      expect(tracker.cacheWriteTokens).toBe(50_000);
      // 80k reads ($0.04) plus the remaining 20k input as writes ($0.125).
      expect(tracker.computeModelCostDollars("model-default")).toBeCloseTo(
        0.165,
        10,
      );
    });
  });

  describe("streamOutputTokens", () => {
    it("should exclude summarization tokens from output", () => {
      tracker.accumulateStep({ inputTokens: 0, outputTokens: 500 });
      tracker.summarizationOutputTokens = 100;

      expect(tracker.streamOutputTokens).toBe(400);
    });

    it("should return all output tokens when no summarization", () => {
      tracker.accumulateStep({ inputTokens: 0, outputTokens: 500 });

      expect(tracker.streamOutputTokens).toBe(500);
    });
  });

  describe("hasUsage", () => {
    it("should return false when all zeros", () => {
      expect(tracker.hasUsage).toBe(false);
    });

    it("should return true when inputTokens > 0", () => {
      tracker.accumulateStep({ inputTokens: 1 });
      expect(tracker.hasUsage).toBe(true);
    });

    it("should return true when outputTokens > 0", () => {
      tracker.accumulateStep({ outputTokens: 1 });
      expect(tracker.hasUsage).toBe(true);
    });

    it("should return true when providerCost > 0", () => {
      tracker.accumulateStep({ raw: { cost: 0.001 } });
      expect(tracker.hasUsage).toBe(true);
    });

    it("ignores parallel title-generation cost until real model or tool work occurs", () => {
      tracker.addTitleGenerationCost(0.0001);
      expect(tracker.hasUsage).toBe(false);
      expect(tracker.hasIncurredMeasurement).toBe(true);
      expect(tracker.titleGenerationCostDollars).toBe(0.0001);
      expect(tracker.nonModelCost).toBe(0.0001);

      // Even after a failed model leg is discarded, title-only cost keeps hasUsage false.
      tracker.accumulateStep(
        { inputTokens: 100, outputTokens: 10, raw: { cost: 0.3 } },
        "primary",
      );
      expect(tracker.hasUsage).toBe(true);
      tracker.prepareModelRetry();
      expect(tracker.hasUsage).toBe(false);

      // Once a real model step survives, title cost remains included in total billable cost.
      tracker.accumulateStep(
        { inputTokens: 50, outputTokens: 5, raw: { cost: 0.05 } },
        "fallback",
      );
      expect(tracker.hasUsage).toBe(true);
      expect(tracker.computeCostDollars("fallback")).toBeCloseTo(0.0501, 6);
    });
  });

  describe("cacheHitRate", () => {
    it("should return null when no cache data", () => {
      expect(tracker.cacheHitRate).toBeNull();
    });

    it("should return null when both cache tokens are zero", () => {
      tracker.accumulateStep({ inputTokens: 100, outputTokens: 50 });
      expect(tracker.cacheHitRate).toBeNull();
    });

    it("should compute hit rate as cache reads / all input tokens", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 80, cacheWriteTokens: 20 },
      });
      expect(tracker.cacheHitRate).toBe(0.8);
    });

    it("should return 0 when all writes and no reads", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 50 },
      });
      expect(tracker.cacheHitRate).toBe(0);
    });

    it("should not treat missing cache-write tokens as a 100% hit", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 80, cacheWriteTokens: 0 },
      });
      expect(tracker.cacheHitRate).toBe(0.8);
    });

    it("should accumulate across steps", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 60, cacheWriteTokens: 40 },
      });
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 40, cacheWriteTokens: 10 },
      });
      // total: reads=100, input=200 → rate = 100/200 = 0.5
      expect(tracker.cacheHitRate).toBe(0.5);
    });

    it("should return 0 when the provider reports cache telemetry with no hit", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      expect(tracker.cacheHitRate).toBe(0);
    });

    it("should ignore malformed cache telemetry", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: {
          cacheReadTokens: null as unknown as number,
          cacheWriteTokens: Number.NaN,
        },
      });
      expect(tracker.cacheReadTokens).toBe(0);
      expect(tracker.cacheWriteTokens).toBe(0);
      expect(tracker.cacheHitRate).toBeNull();
    });
  });

  describe("hasCacheData", () => {
    it("should return false when no cache tokens", () => {
      expect(tracker.hasCacheData).toBe(false);
    });

    it("should return true when cache read tokens exist", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 10 },
      });
      expect(tracker.hasCacheData).toBe(true);
    });

    it("should return true when cache write tokens exist", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheWriteTokens: 10 },
      });
      expect(tracker.hasCacheData).toBe(true);
    });

    it("should return true when the provider explicitly reports zero cache tokens", () => {
      tracker.accumulateStep({
        inputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      expect(tracker.hasCacheData).toBe(true);
    });
  });

  describe("computeCostDollars", () => {
    it("should use providerCost when available", () => {
      tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0.05 },
      });

      expect(tracker.computeCostDollars("model-default")).toBe(0.05);
    });

    it("should use OpenRouter upstream inference cost from raw cost details when raw cost is zero", () => {
      tracker.accumulateStep({
        inputTokens: 5264,
        outputTokens: 18,
        raw: {
          cost: 0,
          cost_details: {
            upstream_inference_cost: 0.0030955,
          },
        },
      });

      expect(tracker.hasAuthoritativeModelCost).toBe(true);
      expect(tracker.modelProviderCost).toBeCloseTo(0.0030955);
      expect(tracker.computeModelCostDollars("model-opus-4.6")).toBeCloseTo(
        0.0030955,
      );
      expect(tracker.computeCostDollars("model-opus-4.6")).toBeCloseTo(
        0.0030955,
      );
    });

    it("charges both BYOK provider inference and an OpenRouter platform fee", () => {
      tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: {
          cost: 0.001,
          is_byok: true,
          cost_details: {
            upstream_inference_cost: 0.003,
          },
        },
      });

      expect(tracker.modelProviderCost).toBeCloseTo(0.004);
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.004);
    });

    it("adds a BYOK platform fee when route metadata arrives after usage", () => {
      const index = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0.00015 },
      });
      tracker.setAuthoritativeModelCostForStep(index, 0.003, {
        isByok: true,
      });

      expect(tracker.modelProviderCost).toBeCloseTo(0.00315);
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.00315);
    });

    it("uses generation metadata for a BYOK fee missing from streamed usage", () => {
      const index = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0 },
      });
      tracker.setAuthoritativeModelCostForStep(index, 0.003, {
        isByok: true,
        chargedCost: 0.00015,
      });

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.00315);
    });

    it("keeps the charged non-BYOK cost after upstream metadata arrives", () => {
      const index = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: {
          cost: 0.0015,
          is_byok: false,
          cost_details: { upstream_inference_cost: 0.0012 },
        },
      });
      tracker.setAuthoritativeModelCostForStep(index, 0.0012, {
        isByok: false,
      });

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.0015);
      expect(tracker.modelProviderCost).toBeCloseTo(0.0015);
    });

    it("uses charged cost when BYOK metadata is missing and cost is positive", () => {
      const index = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: {
          cost: 0.0015,
          cost_details: { upstream_inference_cost: 0.0012 },
        },
      });
      tracker.setAuthoritativeModelCostForStep(index, 0.0012, {});

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.0015);
    });

    it("keeps BYOK and non-BYOK costs separate across model steps", () => {
      const byok = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0, is_byok: true },
      });
      const nonByok = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0.0015, is_byok: false },
      });
      tracker.setAuthoritativeModelCostForStep(byok, 0.003, { isByok: true });
      tracker.setAuthoritativeModelCostForStep(nonByok, 0.0012, {
        isByok: false,
      });

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.0045);
      expect(tracker.modelProviderCost).toBeCloseTo(0.0045);
    });

    it("should fall back to raw provider cost when OpenRouter upstream inference cost is not positive", () => {
      tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: {
          cost: 0.001,
          cost_details: {
            upstream_inference_cost: 0,
            upstreamInferenceCost: Number.NaN,
          },
        },
      });

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.001);
    });

    it("should accept camelCase OpenRouter upstream inference cost from raw cost details", () => {
      tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: {
          cost: 0,
          cost_details: {},
          costDetails: {
            upstreamInferenceCost: 0.002,
          },
        },
      });

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.002);
    });

    it("should use authoritative model cost from provider metadata when raw cost is missing", () => {
      const stepCostIndex = tracker.accumulateStep({
        inputTokens: 12,
        outputTokens: 4,
        raw: { cost: 0 },
      });
      tracker.setAuthoritativeModelCostForStep(stepCostIndex, 0.00016);

      expect(tracker.computeModelCostDollars("model-default")).toBe(0.00016);
      expect(tracker.computeCostDollars("model-default")).toBe(0.00016);
    });

    it("should sum authoritative metadata costs across model steps", () => {
      const firstStepCostIndex = tracker.accumulateStep({
        inputTokens: 12,
        outputTokens: 4,
        raw: { cost: 0 },
      });
      const secondStepCostIndex = tracker.accumulateStep({
        inputTokens: 20,
        outputTokens: 5,
        raw: { cost: 0 },
      });

      tracker.setAuthoritativeModelCostForStep(firstStepCostIndex, 0.00016);
      tracker.setAuthoritativeModelCostForStep(secondStepCostIndex, 0.0002);

      expect(tracker.computeModelCostDollars("model-default")).toBeCloseTo(
        0.00036,
      );
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.00036);
    });

    it("should estimate only the model step lacking authoritative cost", () => {
      const firstStepCostIndex = tracker.accumulateStep({
        inputTokens: 500_000,
        outputTokens: 0,
        raw: { cost: 0 },
      });
      tracker.accumulateStep({
        inputTokens: 500_000,
        outputTokens: 0,
        raw: { cost: 0 },
      });

      tracker.setAuthoritativeModelCostForStep(firstStepCostIndex, 0.00016);

      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.25016);
      expect(tracker.hasAnyAuthoritativeModelCost).toBe(true);
      expect(tracker.hasAuthoritativeModelCost).toBe(false);
    });

    it("uses each step's served model and cache rates for hybrid cost", () => {
      const firstStepCostIndex = tracker.accumulateStep(
        {
          inputTokens: 1_000_000,
          outputTokens: 0,
        },
        "model-deepseek-v4-pro",
      );
      tracker.setAuthoritativeModelCostForStep(firstStepCostIndex, 0.1);
      tracker.accumulateStep(
        {
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          inputTokenDetails: { cacheReadTokens: 800_000 },
        },
        "model-grok-4.6",
      );

      // Known DeepSeek step: $0.10.
      // Missing Grok 4.6 long-context step: 200k uncached input ($0.80),
      // 800k cache reads ($0.80), and 100k output ($1.20).
      expect(
        tracker.computeCostDollars("agent-model", "model-grok-4.6"),
      ).toBeCloseTo(2.9);

      const usage = tracker.createUsageCostRecord({
        selectedModel: "agent-model",
        configuredModelId: "x-ai/grok-4.6",
        accountingModel: "model-grok-4.6",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
      });
      expect(usage.costSource).toBe("hybrid");
    });

    it("applies DeepSeek cache-read pricing to raw step estimates", () => {
      tracker.accumulateStep(
        {
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          inputTokenDetails: { cacheReadTokens: 900_000 },
        },
        "model-deepseek-v4-pro-0813",
      );

      // 100k uncached input + 900k cache reads + 100k output.
      expect(
        tracker.computeCostDollars(
          "model-deepseek-v4-pro-0813",
          "model-grok-4.6",
        ),
      ).toBeCloseTo(0.1337625);
    });

    it("should prefer authoritative metadata cost over raw provider cost while preserving non-model spend", () => {
      const stepCostIndex = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0.05 },
      });
      tracker.providerCost += 0.01;
      tracker.nonModelCost = 0.01;
      tracker.setAuthoritativeModelCostForStep(stepCostIndex, 0.00016);

      expect(tracker.modelProviderCost).toBeCloseTo(0.00016);
      expect(tracker.computeModelCostDollars("model-default")).toBeCloseTo(
        0.00016,
      );
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.01016);
    });

    it("should ignore non-positive metadata cost", () => {
      const stepCostIndex = tracker.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0.05 },
      });

      tracker.setAuthoritativeModelCostForStep(stepCostIndex, 0);
      tracker.setAuthoritativeModelCostForStep(stepCostIndex, Number.NaN);

      expect(tracker.computeCostDollars("model-default")).toBe(0.05);
    });

    it("should fall back to token calculation when no provider cost", () => {
      tracker.accumulateStep({ inputTokens: 1_000_000, outputTokens: 0 });

      const cost = tracker.computeCostDollars("model-default");
      // 1M input tokens at $0.50/1M, excluding the billing multiplier.
      expect(cost).toBe(0.5);
    });

    it("should include non-model costs when provider cost is unavailable", () => {
      tracker.accumulateStep({ inputTokens: 1_000_000, outputTokens: 0 });
      tracker.nonModelCost = 0.25;

      expect(tracker.computeCostDollars("model-default")).toBe(0.75);
    });

    it("should use token-based model cost + nonModelCost when modelProviderCost is 0 but providerCost is positive from sandbox/tool spend (post-prepareModelRetry scenario)", () => {
      // Simulate the state after prepareModelRetry() has stripped the primary
      // leg's model cost and the fallback leg ran without reporting raw.cost.
      tracker.accumulateStep({ inputTokens: 1_000_000, outputTokens: 0 });
      tracker.providerCost = 0.25; // nonModelCost baked in
      tracker.nonModelCost = 0.25;
      // modelProviderCost stays 0 because the fallback provider didn't emit cost.

      // Must include BOTH the raw token-based model cost (0.50) AND the sandbox
      // spend (0.25). The old implementation returned just providerCost = 0.25.
      expect(tracker.computeCostDollars("model-default")).toBe(0.75);
    });
  });

  describe("resolveUsageType", () => {
    it("should return 'extra' when extraUsagePointsDeducted > 0", () => {
      const result = tracker.resolveUsageType({
        remaining: 0,
        resetTime: new Date(),
        limit: 250000,
        pointsDeducted: 0,
        extraUsagePointsDeducted: 50,
      });
      expect(result).toBe("extra");
    });

    it("should return 'mixed' when included and extra usage were both used", () => {
      const result = tracker.resolveUsageType({
        remaining: 0,
        resetTime: new Date(),
        limit: 250000,
        pointsDeducted: 100,
        extraUsagePointsDeducted: 50,
      });
      expect(result).toBe("mixed");
    });

    it("should return 'included' when no extra usage", () => {
      const result = tracker.resolveUsageType({
        remaining: 1000,
        resetTime: new Date(),
        limit: 250000,
        pointsDeducted: 100,
      });
      expect(result).toBe("included");
    });

    it("should return 'included' when extraUsagePointsDeducted is 0", () => {
      const result = tracker.resolveUsageType({
        remaining: 1000,
        resetTime: new Date(),
        limit: 250000,
        pointsDeducted: 100,
        extraUsagePointsDeducted: 0,
      });
      expect(result).toBe("included");
    });

    it("should return 'extra' when only uncovered usage remains", () => {
      const result = tracker.resolveUsageType(
        {
          remaining: 0,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 0,
        },
        {
          includedPointsDeducted: 0,
          extraUsagePointsDeducted: 0,
          uncoveredPoints: 50,
        },
      );
      expect(result).toBe("extra");
    });

    it("should return 'mixed' when included and uncovered usage were both used", () => {
      const result = tracker.resolveUsageType(
        {
          remaining: 0,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 50,
        },
        {
          includedPointsDeducted: 50,
          extraUsagePointsDeducted: 0,
          uncoveredPoints: 50,
        },
      );
      expect(result).toBe("mixed");
    });
  });

  describe("resolveCostBreakdown", () => {
    it("splits cost proportionally across included and extra points", () => {
      const result = tracker.resolveCostBreakdown(
        3,
        {
          remaining: 0,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
        {
          includedPointsDeducted: 100,
          extraUsagePointsDeducted: 50,
        },
      );

      expect(result).toMatchObject({
        includedPointsDeducted: 100,
        extraUsagePointsDeducted: 50,
      });
      expect(result.includedCostDollars).toBeCloseTo(2);
      expect(result.extraUsageCostDollars).toBeCloseTo(1);
      expect(result.uncoveredCostDollars).toBeCloseTo(0);
      expect(result.uncoveredPoints).toBe(0);
      expect(result.usageDeductionFailed).toBe(false);
    });

    it("splits uncovered cost away from paid extra usage", () => {
      const result = tracker.resolveCostBreakdown(
        10,
        {
          remaining: 0,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 0,
        },
        {
          includedPointsDeducted: 0,
          extraUsagePointsDeducted: 50_000,
          uncoveredPoints: 50_000,
          usageDeductionFailed: true,
          usageDeductionFailureReason: "insufficient_funds",
        },
      );

      expect(result.includedCostDollars).toBeCloseTo(0);
      expect(result.extraUsageCostDollars).toBeCloseTo(5);
      expect(result.uncoveredCostDollars).toBeCloseTo(5);
      expect(result.uncoveredPoints).toBe(50_000);
      expect(result.usageDeductionFailed).toBe(true);
      expect(result.usageDeductionFailureReason).toBe("insufficient_funds");
    });
  });

  describe("resolveModelName", () => {
    it("should return 'auto' when no override or override is 'auto'", () => {
      expect(
        tracker.resolveModelName({
          configuredModelId: "model-x",
          selectedModel: "model-y",
        }),
      ).toBe("auto");

      expect(
        tracker.resolveModelName({
          selectedModelOverride: "auto",
          configuredModelId: "model-x",
          selectedModel: "model-y",
        }),
      ).toBe("auto");
    });

    it("should prefer responseModel when override is set", () => {
      expect(
        tracker.resolveModelName({
          selectedModelOverride: "model-custom",
          responseModel: "model-response",
          configuredModelId: "model-config",
          selectedModel: "model-selected",
        }),
      ).toBe("model-response");
    });

    it("should fall back to configuredModelId", () => {
      expect(
        tracker.resolveModelName({
          selectedModelOverride: "model-custom",
          configuredModelId: "model-config",
          selectedModel: "model-selected",
        }),
      ).toBe("model-config");
    });

    it("should fall back to selectedModel as last resort", () => {
      expect(
        tracker.resolveModelName({
          selectedModelOverride: "model-custom",
          configuredModelId: "",
          selectedModel: "model-selected",
        }),
      ).toBe("model-selected");
    });
  });

  describe("log", () => {
    it("should call logUsageRecord with resolved values", () => {
      const localMockLog = jest.fn();

      let IsolatedTracker: typeof UsageTracker;
      jest.isolateModules(() => {
        jest.doMock("@/lib/db/actions", () => ({
          logUsageRecord: localMockLog,
        }));
        jest.doMock("@/lib/rate-limit", () => ({
          calculateRawModelUsageCostDollars: jest.fn(),
        }));
        IsolatedTracker = require("../usage-tracker").UsageTracker;
      });

      const t = new IsolatedTracker!();
      t.accumulateStep({
        inputTokens: 1000,
        outputTokens: 500,
        raw: { cost: 0.01 },
      });

      t.log({
        userId: "user-123",
        assistantMessageId: "assistant-message-123",
        selectedModel: "model-default",
        configuredModelId: "model-config",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
          extraUsageAdmissionOperationId: "admission-123",
        },
      });

      expect(localMockLog).toHaveBeenCalledWith({
        usageSettlementId: expect.any(String),
        admissionOperationId: "admission-123",
        userId: "user-123",
        organizationId: undefined,
        chatId: undefined,
        assistantMessageId: "assistant-message-123",
        endpoint: undefined,
        mode: undefined,
        subscription: undefined,
        model: "auto",
        type: "included",
        includedCostDollars: 0.01,
        extraUsageCostDollars: 0,
        uncoveredCostDollars: 0,
        includedPointsDeducted: 100,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 0,
        usageDeductionFailureReason: undefined,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        costDollars: 0.01,
        modelCostDollars: 0.01,
        nonModelCostDollars: 0,
        costSource: "provider",
        // An absent override is a normal Auto write without a fallback.
        modelSelection: { selected: "auto", initial_model: "model-config" },
      });
    });

    it("stores the accepted mode and the runner's fallback without changing the billed model", () => {
      const localMockLog = jest.fn();
      let IsolatedTracker: typeof UsageTracker;
      jest.isolateModules(() => {
        jest.doMock("@/lib/db/actions", () => ({
          logUsageRecord: localMockLog,
        }));
        IsolatedTracker = require("../usage-tracker").UsageTracker;
      });
      const t = new IsolatedTracker!();
      t.accumulateStep({ inputTokens: 10, outputTokens: 5, raw: { cost: 1 } });

      t.log({
        userId: "user-123",
        selectedModel: "agent-model-max",
        selectedModelOverride: "hackerai-max",
        responseModel: "x-ai/grok-4.1-fast",
        configuredModelId: "x-ai/grok-4.6",
        rateLimitInfo: { remaining: 0, resetTime: new Date(), limit: 0 },
        modelFallback: {
          model: "x-ai/grok-4.1-fast",
          awaitingServedModel: false,
        },
      });

      expect(localMockLog).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "x-ai/grok-4.1-fast",
          modelSelection: {
            selected: "hackerai-max",
            initial_model: "x-ai/grok-4.6",
            fallback_model: "x-ai/grok-4.1-fast",
          },
        }),
      );
    });

    it("omits a selection it cannot validate instead of guessing one", () => {
      expect(
        createUsageModelSelection({
          selectedModelOverride: "model-custom",
          initialModel: "model-config",
        }),
      ).toBeUndefined();
      expect(
        createUsageModelSelection({
          selectedModelOverride: null,
          initialModel: "model-config",
        }),
      ).toEqual({ selected: "auto", initial_model: "model-config" });
    });

    it("does not report normal Auto routing to another model as a fallback", () => {
      let observed = observeServedModelFallback(undefined, {
        servedModel: "deepseek/deepseek-v4-flash",
        confirmedProviderFallback: false,
      });
      observed = observeServedModelFallback(observed, {
        servedModel: "z-ai/glm-5.3",
        confirmedProviderFallback: false,
      });

      expect(observed).toBeUndefined();
      expect(
        createUsageModelSelection({
          selectedModelOverride: undefined,
          initialModel: "deepseek/deepseek-v4-flash",
          fallbackModel: observed?.model,
        }),
      ).not.toHaveProperty("fallback_model");
    });

    it("records an explicit alternate request and refines it with the served model", () => {
      const requested = "x-ai/grok-4.1-fast";
      let observed = recordRequestedModelFallback(undefined, requested);
      expect(observed).toEqual({ model: requested, awaitingServedModel: true });

      // A step with no served ID keeps the requested route.
      observed = observeServedModelFallback(observed, {
        confirmedProviderFallback: false,
      });
      expect(observed?.model).toBe(requested);

      observed = observeServedModelFallback(observed, {
        servedModel: "x-ai/grok-4.1-fast-20261101",
        confirmedProviderFallback: false,
      });
      // Later normal steps on the fallback route keep the record.
      observed = observeServedModelFallback(observed, {
        servedModel: "x-ai/grok-4.1-fast-20261102",
        confirmedProviderFallback: false,
      });
      expect(observed).toEqual({
        model: "x-ai/grok-4.1-fast-20261101",
        awaitingServedModel: false,
      });
    });

    it("keeps a confirmed provider fallback after later primary steps", () => {
      let observed = observeServedModelFallback(undefined, {
        servedModel: "x-ai/grok-4.1-fast",
        confirmedProviderFallback: true,
      });
      observed = observeServedModelFallback(observed, {
        servedModel: "x-ai/grok-4.6",
        confirmedProviderFallback: false,
      });

      expect(observed?.model).toBe("x-ai/grok-4.1-fast");
    });

    it("resolves only after the ledger write and returns its failure status", async () => {
      let finishWrite!: (value: unknown) => void;
      const pendingWrite = new Promise((resolve) => {
        finishWrite = resolve;
      });
      const localMockLog = jest.fn(() => pendingWrite);
      let IsolatedTracker: typeof UsageTracker;
      jest.isolateModules(() => {
        jest.doMock("@/lib/db/actions", () => ({
          logUsageRecord: localMockLog,
        }));
        IsolatedTracker = require("../usage-tracker").UsageTracker;
      });
      const t = new IsolatedTracker!();
      t.accumulateStep({ inputTokens: 10, outputTokens: 5, raw: { cost: 1 } });

      let settled = false;
      const logged = t
        .log({
          userId: "user-123",
          selectedModel: "model-default",
          configuredModelId: "model-config",
          rateLimitInfo: { remaining: 0, resetTime: new Date(), limit: 0 },
        })
        .then((result) => {
          settled = true;
          return result;
        });
      await Promise.resolve();
      expect(settled).toBe(false);

      finishWrite({ status: "failed", failureCategory: "write_failed" });
      await expect(logged).resolves.toEqual({
        status: "failed",
        failureCategory: "write_failed",
      });
    });

    it("labels token-estimated cost as a raw estimate", () => {
      tracker.accumulateStep({ inputTokens: 1_000_000, outputTokens: 0 });

      const usage = tracker.createUsageCostRecord({
        selectedModel: "model-default",
        configuredModelId: "model-config",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
      });

      expect(usage.costDollars).toBe(0.5);
      expect(usage.costSource).toBe("raw_token_estimate");
    });

    it("uses served fallback model pricing when raw provider cost is absent", () => {
      tracker.accumulateStep({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      });

      const usage = tracker.createUsageCostRecord({
        selectedModel: "agent-model-free",
        accountingModel: "model-grok-4.5",
        configuredModelId: "x-ai/grok-4.6",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
      });

      expect(usage.model).toBe("auto");
      expect(usage.modelCostDollars).toBe(8);
      expect(usage.costDollars).toBe(8);
      expect(usage.costSource).toBe("raw_token_estimate");
    });

    it("keeps raw provider cost ahead of served fallback token estimates", () => {
      tracker.accumulateStep({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        raw: { cost: 0.42 },
      });

      const usage = tracker.createUsageCostRecord({
        selectedModel: "agent-model-free",
        accountingModel: "model-grok-4.5",
        configuredModelId: "x-ai/grok-4.6",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
      });

      expect(usage.model).toBe("auto");
      expect(usage.modelCostDollars).toBe(0.42);
      expect(usage.costDollars).toBe(0.42);
      expect(usage.costSource).toBe("provider");
    });

    it("keeps upstream metadata cost ahead of token estimates when raw cost is zero", () => {
      const stepCostIndex = tracker.accumulateStep({
        inputTokens: 12,
        outputTokens: 4,
        raw: { cost: 0 },
      });
      tracker.setAuthoritativeModelCostForStep(stepCostIndex, 0.00016);

      const usage = tracker.createUsageCostRecord({
        selectedModel: "model-opus-4.6",
        accountingModel: "model-opus-4.6",
        configuredModelId: "anthropic/claude-4.6-opus-20260205",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
      });

      expect(usage.modelCostDollars).toBe(0.00016);
      expect(usage.costDollars).toBe(0.00016);
      expect(usage.costSource).toBe("provider");
    });

    it("discards only a refused recovery leg, keeping the disconnected leg before it billed", () => {
      // xAI streamed work, then disconnected; its usage continues on Bedrock.
      // Its reported total differs from input + output and must survive.
      tracker.accumulateStep({
        inputTokens: 1_000,
        outputTokens: 200,
        totalTokens: 1_250,
        raw: { cost: 0.02 },
      });
      tracker.providerCost += 0.05;
      tracker.nonModelCost = 0.05;
      tracker.beginModelLeg();
      // Bedrock compacted, ran one step (corrected later), then was refused.
      tracker.accumulateSummarization({
        inputTokens: 300,
        outputTokens: 30,
        cost: 0.003,
      });
      const bedrockStep = tracker.accumulateStep({
        inputTokens: 2_000,
        outputTokens: 0,
        inputTokenDetails: { cacheReadTokens: 500 },
        raw: { cost: 0.01 },
      });
      tracker.setAuthoritativeModelCostForStep(bedrockStep, 0.04);
      tracker.discardModelLeg();
      // DeepSeek completes the response.
      tracker.accumulateStep({
        inputTokens: 1_500,
        outputTokens: 100,
        raw: { cost: 0.001 },
      });

      expect(tracker.inputTokens).toBe(1_000 + 300 + 1_500);
      expect(tracker.outputTokens).toBe(200 + 30 + 100);
      expect(tracker.totalTokens).toBe(1_250 + 330 + 1_600);
      expect(tracker.cacheReadTokens).toBe(0);
      expect(tracker.modelProviderCost).toBeCloseTo(0.021);
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(
        0.02 + 0.003 + 0.001 + 0.05,
      );
    });

    it("keeps non-model spend after fallback reset and bills fallback authoritative metadata cost", () => {
      tracker.accumulateStep({
        inputTokens: 500_000,
        outputTokens: 0,
        raw: { cost: 0.25 },
      });
      tracker.providerCost += 0.05;
      tracker.nonModelCost = 0.05;
      tracker.prepareModelRetry();

      const fallbackStepCostIndex = tracker.accumulateStep({
        inputTokens: 12,
        outputTokens: 4,
        raw: { cost: 0 },
      });
      tracker.setAuthoritativeModelCostForStep(fallbackStepCostIndex, 0.00016);

      expect(tracker.inputTokens).toBe(12);
      expect(tracker.outputTokens).toBe(4);
      expect(tracker.modelProviderCost).toBeCloseTo(0.00016);
      expect(tracker.computeModelCostDollars("model-default")).toBeCloseTo(
        0.00016,
      );
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(0.05016);

      const usage = tracker.createUsageCostRecord({
        selectedModel: "agent-model-free",
        accountingModel: "model-grok-4.6",
        configuredModelId: "x-ai/grok-4.6",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
      });

      expect(usage.modelCostDollars).toBeCloseTo(0.00016);
      expect(usage.nonModelCostDollars).toBeCloseTo(0.05);
      expect(usage.costDollars).toBeCloseTo(0.05016);
      expect(usage.costSource).toBe("provider");
    });

    it("preserves summarization usage across fallback reset", () => {
      tracker.accumulateSummarization({
        inputTokens: 200,
        outputTokens: 40,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        model: "anthropic/claude-4.6-opus-20260205",
      });
      tracker.accumulateStep({
        inputTokens: 1_000,
        outputTokens: 100,
        inputTokenDetails: { cacheReadTokens: 70, cacheWriteTokens: 40 },
        raw: { cost: 0.25 },
      });

      tracker.prepareModelRetry();

      expect(tracker.inputTokens).toBe(200);
      expect(tracker.outputTokens).toBe(40);
      expect(tracker.totalTokens).toBe(240);
      expect(tracker.cacheReadTokens).toBe(20);
      expect(tracker.cacheWriteTokens).toBe(10);
      expect(tracker.streamOutputTokens).toBe(0);
      expect(tracker.providerCost).toBe(0);
      expect(tracker.computeCostDollars("model-default")).toBeCloseTo(
        0.0019225,
      );
    });

    it("labels post-run overflow as mixed when final deduction uses extra usage", () => {
      tracker.accumulateStep({
        inputTokens: 1_000_000,
        outputTokens: 0,
      });

      const usage = tracker.createUsageCostRecord({
        selectedModel: "model-default",
        configuredModelId: "model-config",
        rateLimitInfo: {
          remaining: 1000,
          resetTime: new Date(),
          limit: 250000,
          pointsDeducted: 100,
        },
        billingBreakdown: {
          includedPointsDeducted: 100,
          extraUsagePointsDeducted: 100,
        },
      });

      expect(usage.type).toBe("mixed");
      expect(usage.includedCostDollars).toBeCloseTo(0.25);
      expect(usage.extraUsageCostDollars).toBeCloseTo(0.25);
    });
  });
});

describe("paid recovery billing rate cap", () => {
  const DEEPSEEK_1017 = "model-deepseek-v4.1-flash-1017-pro";
  const paidCap = getPaidRecoveryBillingRateCap({
    routeModel: DEEPSEEK_1017,
    subscription: "pro",
  });
  // 1M input and 100K output tokens: $0.42 at DeepSeek 1017's rates.
  const tokens = { inputTokens: 1_000_000, outputTokens: 100_000 };
  const grokCost = 4.5;

  it("bills an unpicked Ergo or Bedrock Grok leg at most at DeepSeek 1017 rates", () => {
    const tracker = new UsageTracker();
    tracker.setModelBillingRateCap(paidCap);
    tracker.accumulateStep({ ...tokens, raw: { cost: 0.5 } }, DEEPSEEK_1017);
    tracker.accumulateStep(
      { ...tokens, raw: { cost: grokCost } },
      "model-grok-4.6-bedrock",
    );
    tracker.accumulateStep(
      { ...tokens, raw: { cost: 1.5 } },
      "amazon/ergo-1.0",
    );
    tracker.accumulateSummarization({
      inputTokens: 1000,
      outputTokens: 100,
      cost: 0.2,
      model: "model-grok-4.6-bedrock",
    });

    // DeepSeek and capped recovery legs bill at DeepSeek 1017 canonical rates
    // ($0.42 each); Grok summarization stays as charged; observed COGS keeps
    // every actual provider invoice.
    expect(tracker.computeModelCostDollars(DEEPSEEK_1017)).toBeCloseTo(
      0.42 + 0.42 + 0.42 + 0.2,
      6,
    );
    expect(
      tracker.measurementProperties(DEEPSEEK_1017)
        .usage_observed_model_cost_dollars,
    ).toBeCloseTo(0.5 + grokCost + 1.5 + 0.2, 6);
  });

  it("keeps a cheaper actual cost and leaves uncapped runs unchanged", () => {
    const capped = new UsageTracker();
    capped.setModelBillingRateCap(paidCap);
    capped.accumulateStep(
      { ...tokens, raw: { cost: 0.1 } },
      "model-grok-4.6-bedrock",
    );
    expect(capped.computeModelCostDollars(DEEPSEEK_1017)).toBeCloseTo(0.1, 6);

    const uncapped = new UsageTracker();
    uncapped.accumulateStep(
      { ...tokens, raw: { cost: grokCost } },
      "model-grok-4.6-bedrock",
    );
    expect(uncapped.computeModelCostDollars(DEEPSEEK_1017)).toBeCloseTo(
      grokCost,
      6,
    );
  });

  it.each([
    ["free", undefined, DEEPSEEK_1017],
    ["ultra", "hackerai-max", DEEPSEEK_1017],
    ["pro", undefined, "model-grok-4.6-bedrock"],
    [undefined, undefined, DEEPSEEK_1017],
  ] as const)(
    "applies no cap for %s / %s / %s",
    (subscription, selectedModelOverride, routeModel) => {
      expect(
        getPaidRecoveryBillingRateCap({
          routeModel,
          subscription,
          selectedModelOverride,
        }),
      ).toBeUndefined();
    },
  );
});

describe("canonical model token billing", () => {
  it.each([
    [
      "DeepSeek V4.1 Flash key (cheap Morph vs expensive Together)",
      "model-deepseek-v4.1-flash-1017-pro",
      {
        inputTokens: 1_000_000,
        outputTokens: 10_000,
        inputTokenDetails: { cacheReadTokens: 900_000 },
      },
      0.015,
      0.06,
      // 100k uncached @ $0.30/M + 900k cacheRead @ $0.006/M + 10k out @ $1.20/M
      0.0474,
    ],
    [
      "DeepSeek V4.1 Flash canonical slug",
      "deepseek/deepseek-v4.1-flash-20261017",
      {
        inputTokens: 500_000,
        outputTokens: 20_000,
        inputTokenDetails: { cacheReadTokens: 450_000 },
      },
      0.012,
      0.05,
      // 50k @ $0.30/M + 450k @ $0.006/M + 20k @ $1.20/M = 0.015 + 0.0027 + 0.024
      0.0417,
    ],
    [
      "Amazon Ergo 1.0 key (InferenceNet vs Bedrock)",
      "model-ergo-1.0-bedrock",
      {
        inputTokens: 1_000_000,
        outputTokens: 10_000,
        inputTokenDetails: { cacheReadTokens: 850_000 },
      },
      0.14,
      0.35,
      // 150k @ $1.10/M + 850k @ $0.033/M + 10k @ $3.30/M = 0.165 + 0.02805 + 0.033
      0.22605,
    ],
    [
      "Amazon Ergo 1.0 canonical slug",
      "amazon/ergo-1.0-20261201",
      {
        inputTokens: 200_000,
        outputTokens: 5_000,
        inputTokenDetails: {
          cacheReadTokens: 100_000,
          cacheWriteTokens: 50_000,
        },
      },
      0.08,
      0.22,
      // 50k uncached @ $1.10/M + 100k read @ $0.033/M + 50k write @ $1.10/M + 5k out @ $3.30/M
      0.1298,
    ],
  ] as const)(
    "bills %s at deterministic canonical token rates while keeping observed wholesale COGS",
    (
      _label,
      stepModel,
      usage,
      cheapInvoice,
      expensiveInvoice,
      expectedCanonical,
    ) => {
      const cheapTracker = new UsageTracker();
      const cheapIdx = cheapTracker.accumulateStep(
        { ...usage, raw: { cost: cheapInvoice } },
        stepModel,
      );
      cheapTracker.setAuthoritativeModelCostForStep(cheapIdx, cheapInvoice);

      const expensiveTracker = new UsageTracker();
      const expensiveIdx = expensiveTracker.accumulateStep(
        { ...usage, raw: { cost: expensiveInvoice } },
        stepModel,
      );
      expensiveTracker.setAuthoritativeModelCostForStep(
        expensiveIdx,
        expensiveInvoice,
      );

      expect(cheapTracker.computeModelCostDollars(stepModel)).toBeCloseTo(
        expectedCanonical,
        8,
      );
      expect(expensiveTracker.computeModelCostDollars(stepModel)).toBeCloseTo(
        expectedCanonical,
        8,
      );

      expect(cheapTracker.measurementProperties(stepModel)).toMatchObject({
        usage_observed_model_cost_dollars: cheapInvoice,
        usage_openrouter_model_cost_dollars: cheapInvoice,
        usage_known_incurred_cost_dollars: cheapInvoice,
      });
      expect(expensiveTracker.measurementProperties(stepModel)).toMatchObject({
        usage_observed_model_cost_dollars: expensiveInvoice,
        usage_openrouter_model_cost_dollars: expensiveInvoice,
        usage_known_incurred_cost_dollars: expensiveInvoice,
      });
    },
  );

  it("charges paid runs the lower DeepSeek rate, including capped recovery, without changing observed cost", () => {
    const model = "model-deepseek-v4.1-flash-1017-pro";
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000 };
    const billed = (rateCard?: "paid") => {
      const tracker = new UsageTracker();
      if (rateCard) tracker.setRateCard(rateCard);
      tracker.setModelBillingRateCap(
        getPaidRecoveryBillingRateCap({
          routeModel: model,
          subscription: "pro",
        }),
      );
      tracker.accumulateStep({ ...usage, raw: { cost: 0.1 } }, model);
      tracker.accumulateStep(
        { ...usage, raw: { cost: 4.5 } },
        "model-grok-4.6-bedrock",
      );
      expect(
        tracker.measurementProperties(model).usage_observed_model_cost_dollars,
      ).toBeCloseTo(4.6, 8);
      return tracker.computeModelCostDollars(model);
    };

    expect(billed()).toBeCloseTo(0.42 * 2, 8);
    expect(billed("paid")).toBeCloseTo(0.21 * 2, 8);
  });

  it("falls back to authoritative provider cost when canonical-billed model omits or zeroes billable tokens", () => {
    const omittedInput = new UsageTracker();
    omittedInput.accumulateStep(
      { outputTokens: 10_000, raw: { cost: 0.05 } },
      "model-deepseek-v4.1-flash-1017-pro",
    );
    expect(
      omittedInput.computeModelCostDollars(
        "model-deepseek-v4.1-flash-1017-pro",
      ),
    ).toBeCloseTo(0.05, 8);

    const zeroTokens = new UsageTracker();
    zeroTokens.accumulateStep(
      { inputTokens: 0, outputTokens: 0, raw: { cost: 0.03 } },
      "amazon/ergo-1.0",
    );
    expect(zeroTokens.computeModelCostDollars("amazon/ergo-1.0")).toBeCloseTo(
      0.03,
      8,
    );
  });

  it.each([
    "model-grok-4.6-bedrock",
    "x-ai/grok-4.6",
    "model-inference-cyber",
    "deepseek-v4.1-flash-1017-cyber",
    "model-glm-5.3-flash",
    "z-ai/glm-5.3-flash",
    "anthropic/claude-opus-4.6",
  ])("keeps non-canonical model %s on authoritative provider cost", (model) => {
    const tracker = new UsageTracker();
    const idx = tracker.accumulateStep(
      { inputTokens: 1_000_000, outputTokens: 10_000, raw: { cost: 0.123 } },
      model,
    );
    tracker.setAuthoritativeModelCostForStep(idx, 0.123);

    expect(tracker.computeModelCostDollars(model)).toBeCloseTo(0.123, 8);
  });

  it("aligns BudgetMonitor, settlement deltas, usage records, and discarded retry accounting on canonical cost", () => {
    const tracker = new UsageTracker();
    // Discarded DeepSeek leg: must stay out of canonical billing, stay in observed retry COGS.
    tracker.accumulateStep(
      { inputTokens: 1_000_000, outputTokens: 100_000, raw: { cost: 0.11 } },
      "model-deepseek-v4.1-flash-1017-pro",
    );
    tracker.prepareModelRetry();

    // Served DeepSeek leg: 1M uncached input + 500k output = $0.30 + $0.60 = $0.90 canonical,
    // while Morph wholesale invoice is $0.25.
    tracker.accumulateStep(
      { inputTokens: 1_000_000, outputTokens: 500_000, raw: { cost: 0.25 } },
      "model-deepseek-v4.1-flash-1017-pro",
    );
    tracker.nonModelCost = 0.1;

    const cost = tracker.computeCostDollars(
      "model-deepseek-v4.1-flash-1017-pro",
    );
    expect(cost).toBeCloseTo(1.0, 8);

    const usage = tracker.createUsageCostRecord({
      selectedModel: "model-deepseek-v4.1-flash-1017-pro",
      configuredModelId: "deepseek/deepseek-v4.1-flash-1017",
      rateLimitInfo: {
        remaining: POINTS_PER_DOLLAR,
        resetTime: new Date(),
        limit: POINTS_PER_DOLLAR,
        pointsDeducted: 0,
      },
      billingBreakdown: {
        includedPointsDeducted: 12_000,
        extraUsagePointsDeducted: 0,
      },
    });
    // Usage ledger / cost telemetry tracks actual incurred serving COGS
    // ($0.25 Morph invoice + $0.10 non-model = $0.35), while canonical billing
    // ($0.90 + $0.10 = $1.00) stays on billedCostDollars and point deductions.
    expect(usage.modelCostDollars).toBeCloseTo(0.25, 8);
    expect(usage.costDollars).toBeCloseTo(0.35, 8);
    expect(usage.includedCostDollars).toBeCloseTo(0.35, 8);
    expect(usage.billedModelCostDollars).toBeCloseTo(0.9, 8);
    expect(usage.billedCostDollars).toBeCloseTo(1.0, 8);
    expect(usage.includedPointsDeducted).toBe(12_000);
    expect(usage.costSource).toBe("provider");

    expect(
      getUnsettledUsagePoints(
        createUsageSettlementState({
          remaining: POINTS_PER_DOLLAR,
          resetTime: new Date(),
          limit: POINTS_PER_DOLLAR,
          pointsDeducted: 0,
        }),
        cost,
      ),
    ).toBe(billableCostDollarsToPoints(1.0));

    const monitor = new BudgetMonitor(
      {
        monthlyLimitPoints: POINTS_PER_DOLLAR,
        monthlyRemainingAtStart: POINTS_PER_DOLLAR,
        monthlyResetTime: new Date(),
        extraUsageEnabledAtStart: false,
        extraUsageHasBalanceAtStart: false,
        extraUsageBalanceAtStart: 0,
        extraUsageAutoReload: false,
      },
      { write: jest.fn() } as any,
      "pro",
    );
    // $1.00 * 1.2x = 12,000 points > 10,000 monthly limit -> aborts at canonical cost
    // (would have continued at Morph wholesale $0.35 * 1.2x = 4,200 points).
    expect(monitor.checkAfterStep(cost).type).toBe("abort");

    const measurement = tracker.measurementProperties(
      "model-deepseek-v4.1-flash-1017-pro",
    );
    expect(measurement.usage_discarded_retry_cost_dollars).toBeCloseTo(0.11, 8);
    expect(measurement.usage_observed_model_cost_dollars).toBeCloseTo(0.36, 8);
    expect(measurement.usage_openrouter_model_cost_dollars).toBeCloseTo(
      0.36,
      8,
    );
    expect(measurement.usage_known_incurred_cost_dollars).toBeCloseTo(0.46, 8);
  });
});
