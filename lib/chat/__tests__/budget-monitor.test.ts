import { describe, expect, it, jest } from "@jest/globals";
import {
  BudgetMonitor,
  captureBudgetSnapshot,
  type BudgetSnapshot,
} from "../budget-monitor";
import type { ExtraUsageConfig, RateLimitInfo } from "@/types";
import { parseRateLimitWarning } from "@/lib/utils/parse-rate-limit-warning";

const makeWriter = () =>
  ({
    write: jest.fn(),
  }) as any;

const baseSnapshot: BudgetSnapshot = {
  monthlyLimitPoints: 100,
  monthlyRemainingAtStart: 10,
  monthlyResetTime: new Date("2026-06-30T00:00:00.000Z"),
  extraUsageEnabledAtStart: true,
  extraUsageHasBalanceAtStart: true,
  extraUsageBalanceAtStart: 100,
  extraUsageAutoReload: true,
};

describe("BudgetMonitor", () => {
  it("emits the first budget warning at 75% usage", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        monthlyRemainingAtStart: 30,
      },
      writer,
      "pro",
    );

    const decision = monitor.checkAfterStep(0.0005); // 6 billed pts (1.2x) → 76%

    expect(decision.type).toBe("continue");
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "token-bucket",
          remainingPercent: 24,
          severity: "info",
        }),
      }),
    );
  });

  it("emits the stronger budget warning at 90% usage", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        monthlyRemainingAtStart: 15,
      },
      writer,
      "pro",
    );

    const decision = monitor.checkAfterStep(0.0005); // 6 billed pts (1.2x) → 91%

    expect(decision.type).toBe("continue");
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "token-bucket",
          remainingPercent: 9,
          severity: "warning",
        }),
      }),
    );
  });

  it("aborts with extra_usage_cap when overflow would exceed the monthly extra-usage cap", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        extraUsageMonthlyRemainingAtStart: 0,
      },
      writer,
      "pro",
    );

    const decision = monitor.checkAfterStep(0.002);

    expect(decision).toMatchObject({
      type: "abort",
      details: {
        capReason: "extra_usage_cap",
        billingStopReason: "monthly_extra_usage_spending_cap_hit",
        extraUsageAvailable: false,
        extraUsageMonthlyRemainingDollars: 0,
      },
    });
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "token-bucket",
          cutOff: true,
          capReason: "extra_usage_cap",
        }),
      }),
    );
  });

  it("continues into extra usage when balance and monthly cap remaining cover overflow", () => {
    const writer = makeWriter();
    const snapshot = {
      ...baseSnapshot,
      extraUsageAutoReload: false,
      extraUsageBalanceAtStart: 1,
      extraUsageMonthlyRemainingAtStart: 1,
    };
    const monitor = new BudgetMonitor(snapshot, writer, "pro");

    const decision = monitor.checkAfterStep(0.002);

    expect(decision.type).toBe("continue");
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "extra-usage-active",
          capReason: "extra_usage_active",
        }),
      }),
    );
  });

  it("classifies empty extra-usage balance separately from spending-cap hits", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        extraUsageAutoReload: false,
        extraUsageHasBalanceAtStart: false,
        extraUsageBalanceAtStart: 0,
        extraUsageMonthlyRemainingAtStart: 20,
      },
      writer,
      "ultra",
    );

    const decision = monitor.checkAfterStep(0.002);

    expect(decision).toMatchObject({
      type: "abort",
      details: {
        capReason: "monthly_exhausted",
        billingStopReason: "extra_usage_balance_empty",
        extraUsageAvailable: false,
        extraUsageMonthlyRemainingDollars: 20,
      },
    });
  });

  it("aborts when extra usage is disabled even if balance remains", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        extraUsageEnabledAtStart: false,
        extraUsageAutoReload: false,
        extraUsageBalanceAtStart: 10,
        extraUsageMonthlyRemainingAtStart: 20,
      },
      writer,
      "ultra",
    );

    const decision = monitor.checkAfterStep(0.002);

    expect(decision).toMatchObject({
      type: "abort",
      details: {
        capReason: "monthly_exhausted",
        billingStopReason: "extra_usage_disabled",
        extraUsageAvailable: false,
        extraUsageBalanceDollars: 10,
        extraUsageMonthlyRemainingDollars: 20,
      },
    });
    expect(writer.write).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warningType: "extra-usage-active",
        }),
      }),
    );
  });

  it("aborts with the paid daily free allowance cap reason when overflow is disabled", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        monthlyLimitPoints: 1000,
        monthlyRemainingAtStart: 100,
        monthlyResetTime: new Date("2026-06-12T00:00:00.000Z"),
        extraUsageEnabledAtStart: false,
        extraUsageHasBalanceAtStart: false,
        extraUsageBalanceAtStart: 0,
        extraUsageAutoReload: false,
        extraUsageOverflowAllowed: false,
        capReasonOnExhaustion: "paid_daily_free_allowance_cut_off",
        paidDailyFreeAllowance: { mode: "agent" },
      },
      writer,
      "pro",
    );

    const decision = monitor.checkAfterStep(0.02);

    expect(decision).toMatchObject({
      type: "abort",
      details: {
        capReason: "paid_daily_free_allowance_cut_off",
        billingStopReason: "extra_usage_overflow_disabled",
      },
    });
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "token-bucket",
          cutOff: true,
          capReason: "paid_daily_free_allowance_cut_off",
          limitDollars: 0.1,
        }),
      }),
    );
  });

  it("updates the paid daily allowance banner when a threshold is crossed", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        monthlyLimitPoints: 2500,
        monthlyRemainingAtStart: 2500,
        monthlyResetTime: new Date("2026-06-12T00:00:00.000Z"),
        extraUsageEnabledAtStart: false,
        extraUsageHasBalanceAtStart: false,
        extraUsageBalanceAtStart: 0,
        extraUsageAutoReload: false,
        extraUsageOverflowAllowed: false,
        capReasonOnExhaustion: "paid_daily_free_allowance_cut_off",
        paidDailyFreeAllowance: { mode: "agent" },
      },
      writer,
      "pro",
    );

    expect(monitor.checkAfterStep(0.2)).toEqual({ type: "continue" });
    expect(writer.write).toHaveBeenCalledTimes(1);
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: {
          warningType: "paid-daily-free-allowance",
          resetTime: "2026-06-12T00:00:00.000Z",
          subscription: "pro",
          mode: "agent",
          costLimitDollars: 0.25,
          usedDollars: 0.2,
          midStream: true,
        },
      }),
    );
  });

  it("aborts when an explicit agent run spend cap option is crossed", () => {
    const writer = makeWriter();
    const onAgentRunSpendCapHit = jest.fn();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        monthlyLimitPoints: 200_000,
        monthlyRemainingAtStart: 100_000,
      },
      writer,
      "pro",
      {
        agentRunSpendCap: { capDollars: 1, basis: "fixed_5_dollars" },
        onAgentRunSpendCapHit,
      },
    );

    const decision = monitor.checkAfterStep(1.25);

    expect(decision.type).toBe("abort-agent-run-spend-cap");
    expect(onAgentRunSpendCapHit).toHaveBeenCalledWith({
      runCostDollars: 1.25,
      runCapDollars: 1,
      monthlyRemainingDollars: 10,
      capBasis: "fixed_5_dollars",
      premiumContinuationAllowed: false,
    });
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "agent-run-spend-cap",
          subscription: "pro",
          mode: "agent",
          runCostDollars: 1.25,
          runCapDollars: 1,
          capBasis: "fixed_5_dollars",
          premiumContinuationAllowed: false,
        }),
      }),
    );
  });

  it("marks Pro Agent run cap premium continuation as allowed when extra usage is available", () => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(
      {
        ...baseSnapshot,
        monthlyLimitPoints: 200_000,
        monthlyRemainingAtStart: 100_000,
      },
      writer,
      "pro",
      {
        agentRunSpendCap: { capDollars: 1, basis: "fixed_5_dollars" },
        extraUsageConfig: {
          enabled: true,
          hasBalance: false,
          balanceDollars: 0,
          autoReloadEnabled: true,
        },
      },
    );

    const decision = monitor.checkAfterStep(1.25);

    expect(decision.type).toBe("abort-agent-run-spend-cap");
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({
          warningType: "agent-run-spend-cap",
          premiumContinuationAllowed: true,
        }),
      }),
    );
  });
  it("applies 1.2x included billing and 1.5x Extra Usage dollar conversion (1.8x total) on paid overflow", () => {
    const writer = makeWriter();
    // $1.00 included remaining (10_000 pts) + $0.90 Extra Usage balance (6_000 pts at 1.5x).
    // Raw cost of $1.3333 -> 16_000 billed pts (10_000 included + 6_000 extra = $0.90) fits;
    // $1.34 -> 16_080 billed pts (6_080 extra = $0.912) exceeds the $0.90 balance.
    const monitor = new BudgetMonitor(
      {
        monthlyLimitPoints: 250_000,
        monthlyRemainingAtStart: 10_000,
        monthlyResetTime: new Date("2026-06-30T00:00:00.000Z"),
        extraUsageEnabledAtStart: true,
        extraUsageHasBalanceAtStart: true,
        extraUsageBalanceAtStart: 0.9,
        extraUsageAutoReload: false,
      },
      writer,
      "pro",
    );

    expect(monitor.checkAfterStep(1.3333)).toEqual({ type: "continue" });
    expect(monitor.getStopHeadroom()?.remainingPoints).toBe(0);

    const abort = monitor.checkAfterStep(1.34);
    expect(abort).toMatchObject({
      type: "abort",
      details: {
        capReason: "monthly_exhausted",
        billingStopReason: "extra_usage_balance_insufficient",
        overflowDollars: 0.91,
      },
    });
  });

  it("tracks chargeAllUsage runs strictly against Extra Usage without included warnings", () => {
    const writer = makeWriter();
    // Pro user with full $25 included balance running an extra-only model with $0.90 balance (6_000 pts).
    const monitor = new BudgetMonitor(
      {
        monthlyLimitPoints: 250_000,
        monthlyRemainingAtStart: 250_000,
        monthlyResetTime: new Date("2026-06-30T00:00:00.000Z"),
        extraUsageEnabledAtStart: true,
        extraUsageHasBalanceAtStart: true,
        extraUsageBalanceAtStart: 0.9,
        extraUsageAutoReload: false,
        chargeAllUsage: true,
      },
      writer,
      "pro",
    );

    // $0.50 raw -> 6_000 billed pts -> $0.90 Extra Usage -> exactly fits, no included warning.
    expect(monitor.checkAfterStep(0.5)).toEqual({ type: "continue" });
    expect(writer.write).not.toHaveBeenCalled();
    expect(monitor.getStopHeadroom()?.remainingPoints).toBe(0);

    // $0.51 raw -> 6_120 billed pts -> $0.918 Extra Usage -> aborts even though included is full.
    expect(monitor.checkAfterStep(0.51)).toMatchObject({
      type: "abort",
      details: {
        capReason: "monthly_exhausted",
        billingStopReason: "extra_usage_balance_insufficient",
      },
    });
  });
});

describe("captureBudgetSnapshot", () => {
  it("restores upfront pointsDeducted so preflight reservations are not double-counted mid-stream", () => {
    // Pre-run remaining was 100_000; checkTokenBucketLimit reserved 30_000, leaving 70_000.
    const rateLimitInfo: RateLimitInfo = {
      remaining: 70_000,
      resetTime: new Date("2026-06-30T00:00:00.000Z"),
      limit: 250_000,
      pointsDeducted: 30_000,
      monthly: {
        remaining: 70_000,
        limit: 250_000,
        resetTime: new Date("2026-06-30T00:00:00.000Z"),
      },
    };
    const snapshot = captureBudgetSnapshot({
      rateLimitInfo,
      extraUsageConfig: undefined,
      subscription: "pro",
    });

    expect(snapshot).toMatchObject({
      monthlyLimitPoints: 250_000,
      monthlyRemainingAtStart: 100_000,
      chargeAllUsage: false,
      applyUsageMultiplier: true,
    });

    // A $7.00 raw step costs 84_000 billed points (< 100_000 pre-run remaining)
    // and must continue rather than aborting prematurely at 70_000.
    const monitor = new BudgetMonitor(snapshot!, makeWriter(), "pro");
    expect(monitor.checkAfterStep(7.0)).toEqual({ type: "continue" });
  });

  it("clamps restored monthlyRemainingAtStart to monthlyLimitPoints and captures chargeAllUsage", () => {
    const rateLimitInfo: RateLimitInfo = {
      remaining: 245_000,
      resetTime: new Date("2026-06-30T00:00:00.000Z"),
      limit: 250_000,
      pointsDeducted: 10_000,
      monthly: {
        remaining: 245_000,
        limit: 250_000,
        resetTime: new Date("2026-06-30T00:00:00.000Z"),
      },
    };

    const snapshot = captureBudgetSnapshot({
      rateLimitInfo,
      extraUsageConfig: {
        enabled: true,
        hasBalance: true,
        balanceDollars: 20,
        autoReloadEnabled: false,
        chargeAllUsage: true,
      },
      subscription: "pro",
    });

    expect(snapshot).toMatchObject({
      monthlyRemainingAtStart: 250_000,
      chargeAllUsage: true,
    });
  });

  it("includes monthly extra-usage remaining for mid-stream guardrails", () => {
    const rateLimitInfo: RateLimitInfo = {
      remaining: 10,
      resetTime: new Date("2026-06-30T00:00:00.000Z"),
      limit: 100,
      monthly: {
        remaining: 10,
        limit: 100,
        resetTime: new Date("2026-06-30T00:00:00.000Z"),
      },
    };
    const extraUsageConfig: ExtraUsageConfig = {
      enabled: true,
      hasBalance: true,
      balanceDollars: 25,
      autoReloadEnabled: true,
      monthlyRemainingDollars: 3,
    };

    expect(
      captureBudgetSnapshot({
        rateLimitInfo,
        extraUsageConfig,
        subscription: "pro",
      }),
    ).toMatchObject({
      extraUsageEnabledAtStart: true,
      extraUsageHasBalanceAtStart: true,
      extraUsageBalanceAtStart: 25,
      extraUsageAutoReload: true,
      extraUsageMonthlyRemainingAtStart: 3,
    });
  });
});

it("cuts off total serving cost at the remaining daily Free Agent budget", () => {
  const writer = makeWriter();
  const monitor = new BudgetMonitor(
    {
      monthlyLimitPoints: 1000,
      monthlyRemainingAtStart: 250,
      monthlyResetTime: new Date("2026-10-02T00:00:00Z"),
      budgetPeriod: "daily",
      capReasonOnExhaustion: "free_daily_cost_exhausted",
      extraUsageEnabledAtStart: false,
      extraUsageHasBalanceAtStart: false,
      extraUsageBalanceAtStart: 0,
      extraUsageAutoReload: false,
    },
    writer,
    "free",
  );
  expect(monitor.checkAfterStep(0.02).type).toBe("continue");
  expect(monitor.checkAfterStep(0.025)).toMatchObject({
    type: "abort",
    details: {
      capReason: "free_daily_cost_exhausted",
      monthlyLimitDollars: 0.1,
    },
  });
  expect(writer.write).toHaveBeenLastCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        bucketType: "daily",
        remainingPercent: 0,
        cutOff: true,
        resetTime: "2026-10-02T00:00:00.000Z",
      }),
    }),
  );
});

it("cuts off a weekly Free response with the week's reset in old and new clients", () => {
  const writer = makeWriter();
  const weeklyReset = new Date("2026-12-10T15:30:00.000Z");
  const monitor = new BudgetMonitor(
    {
      monthlyLimitPoints: 2500,
      monthlyRemainingAtStart: 500,
      monthlyResetTime: weeklyReset,
      allowancePeriod: "weekly",
      extraUsageEnabledAtStart: false,
      extraUsageHasBalanceAtStart: false,
      extraUsageBalanceAtStart: 0,
      extraUsageAutoReload: false,
    },
    writer,
    "free",
  );

  expect(monitor.checkAfterStep(0.06)).toMatchObject({
    type: "abort",
    details: { capReason: "free_monthly_exhausted" },
  });
  const data = writer.write.mock.lastCall[0].data;
  // Clients without weekly support still accept a "monthly" bucket.
  expect(data).toMatchObject({
    bucketType: "monthly",
    allowancePeriod: "weekly",
    cutOff: true,
    resetTime: weeklyReset.toISOString(),
  });
  expect(
    parseRateLimitWarning(data, { hasUserDismissed: false }),
  ).toMatchObject({ allowancePeriod: "weekly", resetTime: weeklyReset });
});

describe("BudgetMonitor monthly usage progress", () => {
  const resetTime = new Date("2026-12-31T00:00:00.000Z");
  // $60.00 plan with $50.38 (84%) used when the Agent run starts.
  const agentSnapshot: BudgetSnapshot = {
    monthlyLimitPoints: 600_000,
    monthlyRemainingAtStart: 96_200,
    monthlyResetTime: resetTime,
    extraUsageEnabledAtStart: false,
    extraUsageHasBalanceAtStart: false,
    extraUsageBalanceAtStart: 0,
    extraUsageAutoReload: false,
  };
  // Raw run cost that bills `points` included points at the paid 1.2x rate.
  const costForBilledPoints = (points: number) => points / 12_000;
  const progress = (usedDollars: number, remainingPercent: number) => ({
    type: "data-monthly-usage-progress",
    data: {
      resetTime: resetTime.toISOString(),
      limitDollars: 60,
      usedDollars,
      remainingPercent,
    },
    transient: true,
  });
  const run = (
    snapshot: BudgetSnapshot,
    options: ConstructorParameters<typeof BudgetMonitor>[3] = {
      monthlyUsageProgress: true,
    },
    subscription: "pro" | "free" = "pro",
  ) => {
    const writer = makeWriter();
    const monitor = new BudgetMonitor(snapshot, writer, subscription, options);
    return (billedPoints: number) => {
      const before = writer.write.mock.calls.length;
      const decision = monitor.checkAfterStep(
        costForBilledPoints(billedPoints),
      );
      return {
        decision,
        parts: writer.write.mock.calls.slice(before).map(([part]: any) => part),
      };
    };
  };
  const progressParts = (parts: Array<{ type: string }>) =>
    parts.filter((part) => part.type === "data-monthly-usage-progress");

  it("follows each step's displayed cents, leaving 90% and the cut-off to the existing warnings", () => {
    const step = run(agentSnapshot);

    // $50.384 still shows as $50.38.
    expect(step(40).parts).toEqual([]);
    expect(step(100).parts).toEqual([progress(50.39, 16)]);
    expect(step(101).parts).toEqual([]);

    // Crossing 90% sends only the existing threshold warning.
    const atNinety = step(36_200).parts;
    expect(progressParts(atNinety)).toEqual([]);
    expect(atNinety).toEqual([
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({ severity: "warning", usedDollars: 54 }),
      }),
    ]);
    expect(step(36_205).parts).toEqual([]);
    expect(step(36_300).parts).toEqual([progress(54.01, 10)]);

    const cutOff = step(96_200);
    expect(cutOff.decision.type).toBe("abort");
    expect(cutOff.parts).toEqual([
      expect.objectContaining({
        type: "data-rate-limit-warning",
        data: expect.objectContaining({ cutOff: true, remainingPercent: 0 }),
      }),
    ]);
  });

  it("stops at the switch to extra usage", () => {
    const step = run({
      ...agentSnapshot,
      extraUsageEnabledAtStart: true,
      extraUsageHasBalanceAtStart: true,
      extraUsageAutoReload: true,
    });
    expect(step(100).parts).toEqual([progress(50.39, 16)]);
    const atLimit = step(96_200).parts;
    expect(progressParts(atLimit)).toEqual([]);
    expect(atLimit.at(-1)).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ warningType: "extra-usage-active" }),
      }),
    );
    expect(step(97_000).parts).toEqual([]);
  });

  it("does not report usage below the 75% warning", () => {
    const step = run({ ...agentSnapshot, monthlyRemainingAtStart: 180_000 });
    expect(step(100).parts).toEqual([]);
  });

  it("starts from the upfront estimate the stream-start warning showed", () => {
    // $50.40 shown at start: $50.38 used plus a $0.02 upfront estimate.
    const snapshot = captureBudgetSnapshot({
      rateLimitInfo: {
        remaining: 96_000,
        limit: 600_000,
        resetTime,
        pointsDeducted: 200,
        monthly: { remaining: 96_000, limit: 600_000, resetTime },
      },
      extraUsageConfig: undefined,
      subscription: "pro",
    })!;
    const step = run(snapshot);
    expect(run(snapshot)(200).parts).toEqual([]); // $50.40 is already shown
    // A cache hit can make the first step cheaper than the reservation.
    expect(step(100).parts).toEqual([progress(50.39, 16)]);
    expect(step(200).parts).toEqual([progress(50.4, 16)]);
    expect(step(300).parts).toEqual([progress(50.41, 16)]);
  });

  it.each([
    ["Ask", agentSnapshot, {}, "pro"],
    ["Free", agentSnapshot, { monthlyUsageProgress: true }, "free"],
    [
      "the paid daily free allowance",
      { ...agentSnapshot, paidDailyFreeAllowance: { mode: "agent" as const } },
      { monthlyUsageProgress: true },
      "pro",
    ],
    [
      "a daily budget",
      { ...agentSnapshot, budgetPeriod: "daily" as const },
      { monthlyUsageProgress: true },
      "pro",
    ],
    [
      "a model billed entirely to extra usage",
      {
        ...agentSnapshot,
        chargeAllUsage: true,
        extraUsageEnabledAtStart: true,
        extraUsageAutoReload: true,
      },
      { monthlyUsageProgress: true },
      "pro",
    ],
  ] as const)("sends no progress for %s", (_, snapshot, options, tier) => {
    const step = run(snapshot, options, tier);
    for (const points of [100, 200, 300]) {
      expect(progressParts(step(points).parts)).toEqual([]);
    }
  });

  it("sends no progress when a scheduled run's spend cap pauses it", () => {
    const step = run(agentSnapshot, {
      monthlyUsageProgress: true,
      agentRunSpendCap: { capDollars: 0.005, basis: "scheduled_run" },
    });
    const paused = step(100);
    expect(paused.decision.type).toBe("abort-agent-run-spend-cap");
    expect(paused.parts).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ warningType: "agent-run-spend-cap" }),
      }),
    ]);
  });
});

describe("BudgetMonitor stop headroom", () => {
  const noExtraUsage = {
    ...baseSnapshot,
    monthlyRemainingAtStart: 20,
    extraUsageEnabledAtStart: false,
  };

  it("reports headroom after each step from the latest step costs", () => {
    const monitor = new BudgetMonitor(noExtraUsage, makeWriter(), "pro");
    // A run starting near its limit has no step cost to project from yet.
    expect(monitor.getStopHeadroom()).toBeUndefined();
    monitor.checkAfterStep(0.0005); // 6 billed points (1.2x) → 86%
    expect(monitor.getStopHeadroom()).toEqual({
      remainingPoints: 14,
      recentStepCostPoints: 6,
      nextStepCostPoints: 6,
      usedPercent: 86,
    });
    monitor.checkAfterStep(0.001); // 12 total billed points (a 6-point step)
    for (const cost of [0.0011, 0.0012, 0.0013]) monitor.checkAfterStep(cost);
    // Costs map to 14, 15, 16 billed points (2, 1, 1); the 6-point step left the window.
    expect(monitor.getStopHeadroom()).toEqual({
      remainingPoints: 4,
      recentStepCostPoints: 2,
      nextStepCostPoints: 2,
      usedPercent: 96,
    });
  });

  it("projects cumulative spend with the same rounding as settlement, without consuming a step", () => {
    const monitor = new BudgetMonitor(noExtraUsage, makeWriter(), "pro");
    // Both 6.6 and 6.72 points round up to 7. Only the later jump to
    // 7.32 points should cost another point.
    monitor.checkAfterStep(0.00055);
    const before = monitor.getStopHeadroom();
    const current = 0.00061;
    expect(monitor.getStopHeadroom(0.00056)).toEqual(before);
    const projected = monitor.getStopHeadroom(current);
    expect(projected?.remainingPoints).toBe(12);
    expect(monitor.getStopHeadroom()).toEqual(before);
    monitor.checkAfterStep(current);
    expect(monitor.getStopHeadroom()).toEqual(projected);
  });

  it("projects the next step from growth, not only the largest recent step", () => {
    const monitor = new BudgetMonitor(
      {
        ...noExtraUsage,
        monthlyLimitPoints: 1_000,
        monthlyRemainingAtStart: 1_000,
      },
      makeWriter(),
      "pro",
    );
    // Billed steps of 6, 12 and 18 points: context growth adds 6 per step.
    for (const cost of [0.0005, 0.0015, 0.003]) monitor.checkAfterStep(cost);
    expect(monitor.getStopHeadroom()).toEqual(
      expect.objectContaining({
        recentStepCostPoints: 18,
        nextStepCostPoints: 24,
      }),
    );
  });

  it.each([
    ["overflow is disallowed", { extraUsageOverflowAllowed: false }, 0],
    ["the monthly cap is spent", { extraUsageMonthlyRemainingAtStart: 0 }, 0],
    [
      "the balance is empty",
      { extraUsageAutoReload: false, extraUsageBalanceAtStart: 0 },
      0,
    ],
    [
      "a balance covers some overflow",
      { extraUsageAutoReload: false, extraUsageBalanceAtStart: 0.002 },
      13, // floor(0.002 / 1.5 * 10_000) Extra Usage budget points
    ],
    [
      "a monthly cap limits auto-reload",
      { extraUsageMonthlyRemainingAtStart: 0.001 },
      6, // floor(0.001 / 1.5 * 10_000) Extra Usage budget points
    ],
  ])("counts extra usage when %s", (_, overrides, overflowPoints) => {
    const monitor = new BudgetMonitor(
      { ...baseSnapshot, ...overrides, monthlyRemainingAtStart: 20 },
      makeWriter(),
      "pro",
    );
    monitor.checkAfterStep(0.0011); // ceil(0.0011 * 10_000 * 1.2) = 14 billed points -> 6 remaining
    expect(monitor.getStopHeadroom()?.remainingPoints).toBe(6 + overflowPoints);
  });

  it("reports no stop when uncapped auto-reload absorbs overflow", () => {
    const monitor = new BudgetMonitor(
      { ...baseSnapshot, monthlyRemainingAtStart: 20 },
      makeWriter(),
      "pro",
    );
    monitor.checkAfterStep(0.0011);
    expect(monitor.getStopHeadroom()).toBeUndefined();
  });

  it.each([
    ["included usage only", noExtraUsage],
    [
      "a partial extra-usage balance",
      {
        ...noExtraUsage,
        extraUsageEnabledAtStart: true,
        extraUsageAutoReload: false,
        extraUsageBalanceAtStart: 0.0013,
      },
    ],
  ])("runs out of headroom exactly when %s stops the run", (_, snapshot) => {
    const monitor = new BudgetMonitor(snapshot, makeWriter(), "pro");
    for (let step = 1; step <= 10; step++) {
      const decision = monitor.checkAfterStep(step * 0.0006);
      const { remainingPoints } = monitor.getStopHeadroom()!;
      expect(decision.type).toBe(remainingPoints < 0 ? "abort" : "continue");
      if (decision.type === "abort") return;
    }
    throw new Error("run never stopped");
  });
});
