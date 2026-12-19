import { describe, expect, it, jest } from "@jest/globals";
import {
  BUDGET_FINISH_MAX_OUTPUT_TOKENS,
  budgetFinishActiveTools,
  budgetFinishNotice,
  decideBudgetFinish,
  getBudgetFinishUsage,
  type BudgetFinishUsage,
} from "../agent-budget-finish";
import { BudgetMonitor, type BudgetSnapshot } from "../budget-monitor";

jest.mock("server-only", () => ({}));

const snapshot = (limitPoints: number): BudgetSnapshot => ({
  monthlyLimitPoints: limitPoints,
  monthlyRemainingAtStart: limitPoints,
  monthlyResetTime: new Date("2026-12-31T00:00:00.000Z"),
  extraUsageEnabledAtStart: false,
  extraUsageHasBalanceAtStart: false,
  extraUsageBalanceAtStart: 0,
  extraUsageAutoReload: false,
});

const MODEL = "model-glm-5.3"; // $1.40 in, $0.26 cached in, $4.40 out per 1M

/** Raw dollars of an ordinary step that reuses the cached prompt. */
const cachedStepDollars = (inputTokens: number, outputTokens: number) =>
  (inputTokens * 0.26 + outputTokens * 4.4) / 1_000_000;

describe("decideBudgetFinish with a real budget monitor", () => {
  it.each([
    ["steady growth", 20_000, 2_000],
    ["fast growth", 60_000, 4_000],
  ])(
    "keeps working, then delivers and finishes while the final still fits: %s",
    (_label, contextGrowth, outputPerStep) => {
      // $3 of included usage, no extra usage: the usage stop is a hard cut.
      const monitor = new BudgetMonitor(
        snapshot(30_000),
        { write: jest.fn() } as any,
        "pro",
      );
      let runCost = 0;
      let inputTokens = 20_000;
      const phases: string[] = [];
      let latchedReason: "step" | "usage" | undefined;
      for (let step = 0; step < 400; step++) {
        const usage = getBudgetFinishUsage(monitor, {
          modelName: MODEL,
          inputTokens,
        });
        const decision = decideBudgetFinish({
          latchedReason,
          deliveryAvailable: true,
          completedSteps: step,
          maxSteps: 500,
          usage,
        });
        if (decision?.phase === "final") {
          // Worst case: uncached input and the whole output bound.
          const remaining = monitor.getStopHeadroom()!.remainingPoints;
          const worstFinal =
            usage!.restrictedInputPoints +
            decision.maxOutputTokens * usage!.outputPointsPerToken;
          expect(decision.reason).toBe("usage");
          expect(worstFinal).toBeLessThanOrEqual(remaining);
          phases.push("final");
          break;
        }
        if (decision?.phase === "delivery") {
          latchedReason = decision.reason;
          phases.push("delivery");
          // A tool-list change misses the cache; bill it uncached at the bound.
          runCost +=
            (inputTokens * 1.4 + decision.maxOutputTokens * 4.4) / 1_000_000;
        } else {
          phases.push("work");
          runCost += cachedStepDollars(inputTokens, outputPerStep);
        }
        inputTokens += contextGrowth;
        expect(monitor.checkAfterStep(runCost).type).toBe("continue");
      }
      expect(phases.at(-1)).toBe("final");
      expect(phases.at(-2)).toBe("delivery");
      expect(phases.filter((phase) => phase === "work").length).toBeGreaterThan(
        3,
      );
    },
  );

  it("has no usage decision before a step is checked or without a usage stop", () => {
    const monitor = new BudgetMonitor(
      snapshot(30_000),
      { write: jest.fn() } as any,
      "pro",
    );
    expect(
      getBudgetFinishUsage(monitor, { modelName: MODEL, inputTokens: 1 }),
    ).toBeUndefined();
    expect(
      getBudgetFinishUsage(null, { modelName: MODEL, inputTokens: 1 }),
    ).toBeUndefined();
  });
});

describe("decideBudgetFinish", () => {
  const plenty: BudgetFinishUsage = {
    remainingPoints: 1_000_000,
    workStepPoints: 10,
    restrictedInputPoints: 50,
    outputPointsPerToken: 0.01,
  };

  it.each([
    [497, true, undefined],
    [498, true, "delivery"],
    [498, false, undefined],
    [499, true, "final"],
    // A parent gate can run past the limit; finish once it clears.
    [503, true, "final"],
  ] as const)(
    "at %s of 500 steps (delivery available %s) chooses %s",
    (completedSteps, deliveryAvailable, expected) => {
      const decision = decideBudgetFinish({
        deliveryAvailable,
        completedSteps,
        maxSteps: 500,
        usage: plenty,
      });
      expect(decision?.phase).toBe(expected);
      if (expected) expect(decision?.reason).toBe("step");
    },
  );

  it("keeps a latched final for every later step, even with room to work", () => {
    expect(
      decideBudgetFinish({
        latchedReason: "usage",
        deliveryAvailable: false,
        completedSteps: 3,
        maxSteps: 500,
        usage: plenty,
      }),
    ).toEqual({
      phase: "final",
      reason: "usage",
      maxOutputTokens: BUDGET_FINISH_MAX_OUTPUT_TOKENS,
    });
  });

  it("goes straight to the final report when delivery no longer fits", () => {
    // One finish step costs 50 + 8000 * 0.01 = 130; two would need 325.
    const decision = decideBudgetFinish({
      deliveryAvailable: true,
      completedSteps: 10,
      maxSteps: 500,
      usage: { ...plenty, remainingPoints: 300 },
    });
    expect(decision).toEqual({
      phase: "final",
      reason: "usage",
      maxOutputTokens: BUDGET_FINISH_MAX_OUTPUT_TOKENS,
    });
  });

  it.each([
    ["tight budget", 0.01, 70, 600],
    ["cannot afford input", 0.01, 40, 0],
    ["insufficient for a short report", 0.01, 64, 0],
    ["partly affordable", 0.01, 112.5, 4_000],
    ["unknown output price", 0, 70, BUDGET_FINISH_MAX_OUTPUT_TOKENS],
  ])(
    "bounds the final output by what remains: %s",
    (_label, outputPointsPerToken, remainingPoints, expected) => {
      const decision = decideBudgetFinish({
        deliveryAvailable: false,
        completedSteps: 10,
        maxSteps: 500,
        usage: {
          remainingPoints,
          workStepPoints: 10,
          restrictedInputPoints: 50,
          outputPointsPerToken,
        },
      });
      expect(decision?.phase).toBe("final");
      expect(decision?.maxOutputTokens).toBe(expected);
    },
  );

  it("names the step limit when both limits choose the same phase", () => {
    const decision = decideBudgetFinish({
      deliveryAvailable: false,
      completedSteps: 499,
      maxSteps: 500,
      usage: { ...plenty, remainingPoints: 1 },
    });
    expect(decision?.reason).toBe("step");
  });
});

describe("budget finish tools and notice", () => {
  const all = ["run_terminal_cmd", "get_terminal_files", "wait_for_agents"];

  it("never grants a tool the step did not already permit", () => {
    expect(budgetFinishActiveTools("final", undefined, all)).toEqual([]);
    expect(budgetFinishActiveTools("delivery", undefined, all)).toEqual([
      "get_terminal_files",
    ]);
    expect(
      budgetFinishActiveTools("delivery", ["run_terminal_cmd"], all),
    ).toEqual([]);
  });

  it("states no step or cost estimate that could go stale", () => {
    for (const phase of ["delivery", "final"] as const) {
      for (const reason of ["step", "usage"] as const) {
        const notice = budgetFinishNotice({ phase, reason });
        expect(notice).toContain(`<agent_budget_finish phase="${phase}">`);
        expect(notice).toContain(`${reason} limit`);
        expect(notice).not.toMatch(/\d/);
      }
    }
  });
});
