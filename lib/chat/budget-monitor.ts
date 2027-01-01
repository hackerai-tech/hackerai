import "server-only";

import type { UIMessageStreamWriter } from "ai";
import type {
  ChatMode,
  ExtraUsageConfig,
  RateLimitInfo,
  SubscriptionTier,
} from "@/types";
import {
  billableCostDollarsToPoints,
  calculateRawModelUsageCostDollars,
  POINTS_PER_DOLLAR,
} from "@/lib/rate-limit";
import { includedPointsToExtraUsagePoints } from "@/lib/rate-limit/usage-pricing";
import {
  extraUsageDollarsToPoints,
  extraUsagePointsToDollars,
} from "@/convex/lib/extraUsagePricing";
import {
  emitTokenBucketThresholdWarning,
  type TokenBucketEmitContext,
} from "@/lib/api/chat-stream-helpers";
import { writeRateLimitWarning } from "@/lib/utils/stream-writer-utils";
import {
  MONTHLY_USAGE_PROGRESS_PART_TYPE,
  type MonthlyUsageProgressData,
} from "@/lib/chat/monthly-usage-progress";
import type { LimitCapReason } from "@/lib/limit-pressure";
import type { FreeAllowancePeriod } from "@/lib/rate-limit/free-allowance-period";
import {
  canContinueProAgentRunWithPremium,
  type AgentRunSpendCap,
  type AgentRunSpendCapHit,
} from "@/lib/chat/agent-run-spend-cap";

// 50% is intentionally omitted: at the halfway mark there's no actionable
// signal for the user, so an in-product banner is noise. The ladder gives an
// early heads-up at 75%, a stronger warning at 90%, and uses 100% for the
// cutoff or extra-usage transition.
export const BUDGET_THRESHOLDS = [75, 90, 100] as const;

export interface BudgetSnapshot {
  budgetPeriod?: "daily" | "monthly";
  /**
   * Free experiment policy; the monthly* fields then describe it (a legacy
   * week, or the cumulative capped refill since signup).
   */
  allowancePeriod?: FreeAllowancePeriod;
  monthlyLimitPoints: number;
  monthlyRemainingAtStart: number;
  monthlyResetTime: Date;
  extraUsageEnabledAtStart: boolean;
  extraUsageHasBalanceAtStart: boolean;
  extraUsageBalanceAtStart: number;
  extraUsageAutoReload: boolean;
  extraUsageMonthlyRemainingAtStart?: number;
  capReasonOnExhaustion?: LimitCapReason;
  extraUsageOverflowAllowed?: boolean;
  /**
   * Set when this budget is a paid user's daily free allowance. Threshold
   * warnings then update the allowance banner shown at stream start instead
   * of a generic usage banner that does not say which limit it is.
   */
  paidDailyFreeAllowance?: { mode: ChatMode };
  /** True when the selected model bills 100% of run usage to Extra Usage. */
  chargeAllUsage?: boolean;
  /**
   * Included points the stream-start warning counted as used, which includes
   * the upfront estimate. Monthly usage progress starts from this amount.
   */
  monthlyUsedPointsShownAtStart?: number;
  /**
   * Whether to apply the paid request multiplier (1.2x) and Extra Usage
   * stored-point conversion (1.5x, i.e. 1.8x total on overflow). Defaults to
   * true for paid monthly buckets and false for raw-cost Free / Daily Rescue.
   */
  applyUsageMultiplier?: boolean;
}

export type BudgetBillingStopReason =
  | "monthly_included_exhausted"
  | "extra_usage_disabled"
  | "extra_usage_balance_empty"
  | "extra_usage_balance_insufficient"
  | "monthly_extra_usage_spending_cap_hit"
  | "extra_usage_overflow_disabled";

export interface BudgetAbortDetails {
  capReason: LimitCapReason;
  billingStopReason: BudgetBillingStopReason;
  midStream: true;
  projectedCostDollars: number;
  overflowDollars: number;
  monthlyLimitDollars: number;
  monthlyRemainingDollarsAtStart: number;
  extraUsageEnabled: boolean;
  extraUsageHasBalance: boolean;
  extraUsageBalanceDollars: number;
  extraUsageAutoReloadEnabled: boolean;
  extraUsageMonthlyRemainingDollars?: number;
  extraUsageAvailable: boolean;
}

/** How far this run is from the usage stop that `checkAfterStep` enforces. */
export interface BudgetStopHeadroom {
  /** Points the run can still spend before the stop. */
  remainingPoints: number;
  /** Largest of the latest checked step costs, in points. */
  recentStepCostPoints: number;
  /** Conservative next-step cost from the same window: the largest recent
   * step, or the latest step plus its growth over the one before. */
  nextStepCostPoints?: number;
  /** Projected included-usage percent after the latest checked step. */
  usedPercent: number;
}

/** Recent steps used to estimate the next one. Agent steps grow with context,
 * so a short window follows the trend while absorbing one cheap step. */
const RECENT_STEP_COST_WINDOW = 3;

export type BudgetCheckDecision =
  | { type: "continue" }
  | { type: "abort"; details: BudgetAbortDetails }
  | { type: "abort-agent-run-spend-cap"; hit: AgentRunSpendCapHit };

/**
 * Captures the per-request budget snapshot used by BudgetMonitor.
 * Returns null when budget enforcement should not run for this request
 * (free users, no monthly bucket, or rate limiting skipped in dev).
 */
export function captureBudgetSnapshot(args: {
  rateLimitInfo: RateLimitInfo;
  extraUsageConfig: ExtraUsageConfig | undefined;
  subscription: SubscriptionTier;
}): BudgetSnapshot | null {
  const { rateLimitInfo, extraUsageConfig, subscription } = args;
  const monthlyLimitPoints = rateLimitInfo.monthly?.limit ?? 0;
  const monthlyResetTime = rateLimitInfo.monthly?.resetTime;
  if (
    subscription === "free" ||
    monthlyLimitPoints <= 0 ||
    !monthlyResetTime ||
    rateLimitInfo.rateLimitSkipped
  ) {
    return null;
  }
  // checkTokenBucketLimit deducts the upfront preflight estimate from
  // rateLimitInfo.monthly.remaining before the stream starts. Restore it here
  // so checkAfterStep (which tracks cumulative run cost from zero) does not
  // double-count the preflight reservation.
  const preflightDeducted = Math.max(0, rateLimitInfo.pointsDeducted ?? 0);
  const monthlyRemainingAtStart = Math.min(
    monthlyLimitPoints,
    rateLimitInfo.monthly!.remaining + preflightDeducted,
  );
  return {
    monthlyLimitPoints,
    monthlyRemainingAtStart,
    monthlyResetTime: monthlyResetTime!,
    extraUsageEnabledAtStart: extraUsageConfig?.enabled ?? false,
    extraUsageHasBalanceAtStart: extraUsageConfig?.hasBalance ?? false,
    extraUsageBalanceAtStart: extraUsageConfig?.balanceDollars ?? 0,
    extraUsageAutoReload: extraUsageConfig?.autoReloadEnabled ?? false,
    extraUsageMonthlyRemainingAtStart:
      extraUsageConfig?.monthlyRemainingDollars,
    chargeAllUsage: extraUsageConfig?.chargeAllUsage ?? false,
    applyUsageMultiplier: true,
    monthlyUsedPointsShownAtStart: Math.max(
      0,
      monthlyLimitPoints - rateLimitInfo.monthly!.remaining,
    ),
  };
}

/**
 * Mid-stream budget enforcement. State lives on the monitor; the hook point
 * in chat-handler stays thin.
 *
 * Each call to `checkAfterStep` emits at most one warning (per crossed
 * threshold) and returns an abort decision only when the bucket is exhausted
 * with no extra-usage cushion. The caller owns the AbortController.
 */
export class BudgetMonitor {
  private highestThresholdEmitted: number;
  private hasEmittedAgentRunSpendCap = false;
  private lastProjectedUsedPoints: number | undefined;
  private lastUsedSinceStartPoints = 0;
  private recentStepCostsPoints: number[] = [];
  /** Cents the monthly warning shows; undefined when progress is off. */
  private monthlyUsageShownCents: number | undefined;

  constructor(
    private readonly snapshot: BudgetSnapshot,
    private readonly writer: UIMessageStreamWriter,
    private readonly subscription: SubscriptionTier,
    private readonly options: {
      agentRunSpendCap?: AgentRunSpendCap | null;
      extraUsageConfig?: ExtraUsageConfig;
      onAgentRunSpendCapHit?: (hit: AgentRunSpendCapHit) => void;
      /** Keep a shown paid monthly warning's amount current between thresholds. */
      monthlyUsageProgress?: boolean;
    } = {},
  ) {
    const startUsedPercent = snapshot.chargeAllUsage
      ? 100
      : ((snapshot.monthlyLimitPoints - snapshot.monthlyRemainingAtStart) /
          snapshot.monthlyLimitPoints) *
        100;
    this.highestThresholdEmitted =
      BUDGET_THRESHOLDS.filter((t) => startUsedPercent >= t).pop() ?? 0;
    // Only the paid monthly included-usage warning; never Free, the paid
    // daily free allowance, or a run billed entirely to Extra Usage.
    if (
      options.monthlyUsageProgress &&
      subscription !== "free" &&
      !snapshot.paidDailyFreeAllowance &&
      !snapshot.chargeAllUsage &&
      !snapshot.allowancePeriod &&
      (snapshot.budgetPeriod ?? "monthly") === "monthly"
    ) {
      this.monthlyUsageShownCents = this.pointsToCents(
        snapshot.monthlyUsedPointsShownAtStart ??
          snapshot.monthlyLimitPoints - snapshot.monthlyRemainingAtStart,
      );
    }
  }

  checkAfterStep(currentCostDollars: number): BudgetCheckDecision {
    const { snapshot } = this;
    const usedSinceStartPoints =
      this.costDollarsToBudgetPoints(currentCostDollars);
    const agentRunSpendCap = this.options.agentRunSpendCap;
    if (
      agentRunSpendCap &&
      !this.hasEmittedAgentRunSpendCap &&
      currentCostDollars >= agentRunSpendCap.capDollars
    ) {
      this.hasEmittedAgentRunSpendCap = true;
      const monthlyRemainingDollars =
        snapshot.monthlyRemainingAtStart / POINTS_PER_DOLLAR;
      const hit: AgentRunSpendCapHit = {
        runCostDollars: Math.round(currentCostDollars * 100) / 100,
        runCapDollars: Math.round(agentRunSpendCap.capDollars * 100) / 100,
        monthlyRemainingDollars:
          Math.round(monthlyRemainingDollars * 100) / 100,
        capBasis: agentRunSpendCap.basis,
        premiumContinuationAllowed: canContinueProAgentRunWithPremium(
          this.options.extraUsageConfig,
        ),
      };
      writeRateLimitWarning(this.writer, {
        warningType: "agent-run-spend-cap",
        subscription: "pro",
        mode: "agent",
        resetTime: snapshot.monthlyResetTime.toISOString(),
        runCostDollars: hit.runCostDollars,
        runCapDollars: hit.runCapDollars,
        monthlyRemainingDollars: hit.monthlyRemainingDollars,
        capBasis: hit.capBasis,
        premiumContinuationAllowed: hit.premiumContinuationAllowed,
        midStream: true,
      });
      this.options.onAgentRunSpendCapHit?.(hit);
      return { type: "abort-agent-run-spend-cap", hit };
    }

    this.recentStepCostsPoints = [
      ...this.recentStepCostsPoints,
      Math.max(0, usedSinceStartPoints - this.lastUsedSinceStartPoints),
    ].slice(-RECENT_STEP_COST_WINDOW);
    this.lastUsedSinceStartPoints = usedSinceStartPoints;

    if (snapshot.chargeAllUsage) {
      this.lastProjectedUsedPoints = usedSinceStartPoints;
      const overflowPoints = usedSinceStartPoints;
      const overflowDollars =
        this.overflowPointsToExtraUsageDollars(overflowPoints);
      const guardrailRemaining = snapshot.extraUsageMonthlyRemainingAtStart;
      const guardrailAllowsOverflow =
        guardrailRemaining === undefined ||
        overflowPoints <=
          this.extraUsageDollarsToBudgetPoints(guardrailRemaining);
      const overflowCapPoints = this.extraUsageOverflowCapPoints();
      const hasExtraCushion =
        overflowCapPoints !== undefined &&
        overflowCapPoints > 0 &&
        overflowPoints <= overflowCapPoints;

      if (hasExtraCushion) {
        return { type: "continue" };
      }

      const capReason: LimitCapReason =
        snapshot.capReasonOnExhaustion ??
        (!guardrailAllowsOverflow ? "extra_usage_cap" : "monthly_exhausted");
      const abortDetails = this.buildAbortDetails({
        capReason,
        overflowDollars,
        projectedUsedPoints: snapshot.monthlyLimitPoints + overflowPoints,
      });
      this.emit({
        usedPercent: 100,
        projectedUsedPoints: snapshot.monthlyLimitPoints,
        cutOff: true,
        capReason,
      });
      return { type: "abort", details: abortDetails };
    }

    const projectedUsedPoints =
      snapshot.monthlyLimitPoints -
      snapshot.monthlyRemainingAtStart +
      usedSinceStartPoints;
    const usedPercent =
      (projectedUsedPoints / snapshot.monthlyLimitPoints) * 100;
    this.lastProjectedUsedPoints = projectedUsedPoints;

    const thresholdBeforeStep = this.highestThresholdEmitted;
    let abortDetails: BudgetAbortDetails | null = null;

    for (const threshold of BUDGET_THRESHOLDS) {
      if (usedPercent < threshold) {
        continue;
      }

      if (threshold === 100) {
        const overflowPoints = Math.max(
          0,
          projectedUsedPoints - snapshot.monthlyLimitPoints,
        );
        const overflowDollars =
          this.overflowPointsToExtraUsageDollars(overflowPoints);
        const guardrailRemaining = snapshot.extraUsageMonthlyRemainingAtStart;
        const guardrailAllowsOverflow =
          guardrailRemaining === undefined ||
          overflowPoints <=
            this.extraUsageDollarsToBudgetPoints(guardrailRemaining);
        const overflowCapPoints = this.extraUsageOverflowCapPoints();
        const hasExtraCushion =
          overflowCapPoints !== undefined &&
          overflowCapPoints > 0 &&
          overflowPoints <= overflowCapPoints;

        if (hasExtraCushion) {
          if (threshold <= this.highestThresholdEmitted) {
            continue;
          }
          this.highestThresholdEmitted = threshold;
          writeRateLimitWarning(this.writer, {
            warningType: "extra-usage-active",
            bucketType: "monthly",
            resetTime: snapshot.monthlyResetTime.toISOString(),
            subscription: this.subscription,
            capReason: "extra_usage_active",
            midStream: true,
          });
        } else {
          const capReason: LimitCapReason =
            snapshot.capReasonOnExhaustion ??
            (this.subscription === "free"
              ? "free_monthly_exhausted"
              : !guardrailAllowsOverflow
                ? "extra_usage_cap"
                : "monthly_exhausted");
          abortDetails = this.buildAbortDetails({
            capReason,
            overflowDollars,
            projectedUsedPoints,
          });
          this.emit({
            usedPercent: 100,
            projectedUsedPoints: snapshot.monthlyLimitPoints,
            cutOff: true,
            capReason,
          });
        }
      } else {
        if (threshold <= this.highestThresholdEmitted) {
          continue;
        }
        this.highestThresholdEmitted = threshold;
        this.emit({ usedPercent, projectedUsedPoints });
      }
    }

    if (abortDetails) return { type: "abort", details: abortDetails };
    this.writeMonthlyUsageProgress({
      usedPercent,
      projectedUsedPoints,
      warnedThisStep: this.highestThresholdEmitted !== thresholdBeforeStep,
    });
    return { type: "continue" };
  }

  private pointsToCents(points: number): number {
    return Math.round((points / POINTS_PER_DOLLAR) * 100);
  }

  /**
   * Between the 75% warning and the 100% transition, send the amount the
   * monthly warning shows whenever its cents change. A cache hit can lower
   * the initial estimate. A threshold warning already carries the new amount.
   */
  private writeMonthlyUsageProgress(args: {
    usedPercent: number;
    projectedUsedPoints: number;
    warnedThisStep: boolean;
  }): void {
    if (this.monthlyUsageShownCents === undefined) return;
    const usedCents = this.pointsToCents(args.projectedUsedPoints);
    if (args.warnedThisStep) {
      this.monthlyUsageShownCents = usedCents;
      return;
    }
    if (
      args.usedPercent < BUDGET_THRESHOLDS[0] ||
      args.usedPercent >= 100 ||
      usedCents === this.monthlyUsageShownCents
    ) {
      return;
    }
    this.monthlyUsageShownCents = usedCents;
    this.writer.write({
      type: MONTHLY_USAGE_PROGRESS_PART_TYPE,
      data: {
        resetTime: this.snapshot.monthlyResetTime.toISOString(),
        limitDollars: this.snapshot.monthlyLimitPoints / POINTS_PER_DOLLAR,
        usedDollars: usedCents / 100,
        // Same rounding as the token-bucket warning below 100%.
        remainingPercent: Math.max(1, Math.round(100 - args.usedPercent)),
      } satisfies MonthlyUsageProgressData,
      transient: true,
    });
  }

  private nextStepCostPoints(): number {
    const costs = this.recentStepCostsPoints;
    const latest = costs.at(-1) ?? 0;
    const growth = costs.length > 1 ? Math.max(0, latest - costs.at(-2)!) : 0;
    return Math.max(0, ...costs, latest + growth);
  }

  /**
   * Prices a model request at the model's uncached input and output rates, in
   * the points `checkAfterStep` charges. Unknown models use the conservative
   * default rate card.
   */
  estimateModelRequestPoints({
    modelName,
    inputTokens,
  }: {
    modelName: string;
    inputTokens: number;
  }): { inputPoints: number; outputPointsPerToken: number } {
    const PER_MILLION = 1_000_000;
    return {
      inputPoints: this.costDollarsToBudgetPoints(
        calculateRawModelUsageCostDollars({
          inputTokens,
          outputTokens: 0,
          modelName,
        }),
      ),
      outputPointsPerToken:
        this.costDollarsToBudgetPoints(
          calculateRawModelUsageCostDollars({
            inputTokens,
            outputTokens: PER_MILLION,
            modelName,
          }) -
            calculateRawModelUsageCostDollars({
              inputTokens,
              outputTokens: 0,
              modelName,
            }),
        ) / PER_MILLION,
    };
  }

  /**
   * Pass the same cumulative run cost as checkAfterStep. Project only the
   * increase in billed points since that check, without recording another
   * step, advancing the trend, or emitting a billing warning. Undefined before
   * the first step, or when extra usage has no cap or balance that stops it.
   */
  getStopHeadroom(currentCostDollars?: number): BudgetStopHeadroom | undefined {
    if (this.lastProjectedUsedPoints === undefined) return undefined;
    const additionalPoints =
      currentCostDollars === undefined
        ? 0
        : Math.max(
            0,
            this.costDollarsToBudgetPoints(currentCostDollars) -
              this.lastUsedSinceStartPoints,
          );
    const used = this.lastProjectedUsedPoints + additionalPoints;
    const overflowCapPoints = this.extraUsageOverflowCapPoints() ?? 0;
    if (!Number.isFinite(overflowCapPoints)) return undefined;
    if (this.snapshot.chargeAllUsage) {
      return {
        remainingPoints: overflowCapPoints - used,
        recentStepCostPoints: Math.max(0, ...this.recentStepCostsPoints),
        nextStepCostPoints: this.nextStepCostPoints(),
        usedPercent:
          overflowCapPoints > 0 ? (used / overflowCapPoints) * 100 : 100,
      };
    }
    return {
      remainingPoints:
        this.snapshot.monthlyLimitPoints + overflowCapPoints - used,
      recentStepCostPoints: Math.max(0, ...this.recentStepCostsPoints),
      nextStepCostPoints: this.nextStepCostPoints(),
      usedPercent: (used / this.snapshot.monthlyLimitPoints) * 100,
    };
  }

  private usesBillableMultiplier(): boolean {
    return (
      this.snapshot.applyUsageMultiplier ??
      (this.subscription !== "free" && !this.snapshot.paidDailyFreeAllowance)
    );
  }

  private costDollarsToBudgetPoints(costDollars: number): number {
    if (this.usesBillableMultiplier()) {
      return billableCostDollarsToPoints(costDollars);
    }
    if (!Number.isFinite(costDollars) || costDollars <= 0) return 0;
    return Math.ceil(costDollars * POINTS_PER_DOLLAR);
  }

  private overflowPointsToExtraUsageDollars(overflowPoints: number): number {
    if (!Number.isFinite(overflowPoints) || overflowPoints <= 0) return 0;
    if (this.usesBillableMultiplier()) {
      return extraUsagePointsToDollars(
        includedPointsToExtraUsagePoints(overflowPoints),
      );
    }
    return overflowPoints / POINTS_PER_DOLLAR;
  }

  private extraUsageDollarsToBudgetPoints(dollars: number): number {
    if (!Number.isFinite(dollars)) return Infinity;
    if (dollars <= 0) return 0;
    if (!this.usesBillableMultiplier()) {
      return Math.floor(dollars * POINTS_PER_DOLLAR + 1e-9);
    }
    // Match extraUsagePointsToDollars() without IEEE-754 floor drift so
    // checkAfterStep() and getStopHeadroom() agree on the exact cutoff point.
    let points = extraUsageDollarsToPoints(dollars);
    while (
      extraUsagePointsToDollars(includedPointsToExtraUsagePoints(points + 1)) <=
      dollars + 1e-12
    ) {
      points += 1;
    }
    return points;
  }

  private extraUsageOverflowCapPoints(): number | undefined {
    const capDollars = this.extraUsageOverflowCapDollars();
    if (capDollars === undefined) return undefined;
    return this.extraUsageDollarsToBudgetPoints(capDollars);
  }

  /**
   * Largest overflow past the included budget that extra usage absorbs, from
   * the run-start snapshot. Undefined when extra usage cannot absorb any.
   */
  private extraUsageOverflowCapDollars(): number | undefined {
    const { snapshot } = this;
    if (
      snapshot.extraUsageOverflowAllowed === false ||
      !snapshot.extraUsageEnabledAtStart
    )
      return undefined;
    return Math.min(
      snapshot.extraUsageMonthlyRemainingAtStart ?? Infinity,
      snapshot.extraUsageAutoReload
        ? Infinity
        : snapshot.extraUsageBalanceAtStart,
    );
  }

  private buildAbortDetails(args: {
    capReason: LimitCapReason;
    overflowDollars: number;
    projectedUsedPoints: number;
  }): BudgetAbortDetails {
    const monthlyLimitDollars =
      this.snapshot.monthlyLimitPoints / POINTS_PER_DOLLAR;
    const monthlyRemainingDollarsAtStart =
      this.snapshot.monthlyRemainingAtStart / POINTS_PER_DOLLAR;
    const extraUsageMonthlyRemainingDollars =
      this.snapshot.extraUsageMonthlyRemainingAtStart;
    const extraUsageAvailable = (this.extraUsageOverflowCapDollars() ?? 0) > 0;

    return {
      capReason: args.capReason,
      billingStopReason: this.getBillingStopReason({
        capReason: args.capReason,
        overflowDollars: args.overflowDollars,
      }),
      midStream: true,
      projectedCostDollars:
        Math.round((args.projectedUsedPoints / POINTS_PER_DOLLAR) * 100) / 100,
      overflowDollars: Math.round(args.overflowDollars * 100) / 100,
      monthlyLimitDollars,
      monthlyRemainingDollarsAtStart:
        Math.round(monthlyRemainingDollarsAtStart * 100) / 100,
      extraUsageEnabled: this.snapshot.extraUsageEnabledAtStart,
      extraUsageHasBalance: this.snapshot.extraUsageHasBalanceAtStart,
      extraUsageBalanceDollars:
        Math.round(this.snapshot.extraUsageBalanceAtStart * 100) / 100,
      extraUsageAutoReloadEnabled: this.snapshot.extraUsageAutoReload,
      ...(extraUsageMonthlyRemainingDollars !== undefined && {
        extraUsageMonthlyRemainingDollars:
          Math.round(extraUsageMonthlyRemainingDollars * 100) / 100,
      }),
      extraUsageAvailable,
    };
  }

  private getBillingStopReason(args: {
    capReason: LimitCapReason;
    overflowDollars: number;
  }): BudgetBillingStopReason {
    if (this.snapshot.extraUsageOverflowAllowed === false) {
      return "extra_usage_overflow_disabled";
    }
    if (args.capReason === "extra_usage_cap") {
      return "monthly_extra_usage_spending_cap_hit";
    }
    if (!this.snapshot.extraUsageEnabledAtStart) {
      return "extra_usage_disabled";
    }
    if (
      !this.snapshot.extraUsageAutoReload &&
      this.snapshot.extraUsageBalanceAtStart <= 0
    ) {
      return "extra_usage_balance_empty";
    }
    if (
      !this.snapshot.extraUsageAutoReload &&
      this.snapshot.extraUsageBalanceAtStart < args.overflowDollars
    ) {
      return "extra_usage_balance_insufficient";
    }
    return "monthly_included_exhausted";
  }

  private emit(args: {
    usedPercent: number;
    projectedUsedPoints: number;
    cutOff?: boolean;
    capReason?: LimitCapReason;
  }): void {
    const allowance = this.snapshot.paidDailyFreeAllowance;
    // The cut-off keeps the token-bucket warning: it drives blocked-chat
    // billing recovery and its cap reason already names this allowance.
    if (allowance && !args.cutOff) {
      writeRateLimitWarning(this.writer, {
        warningType: "paid-daily-free-allowance",
        resetTime: this.snapshot.monthlyResetTime.toISOString(),
        subscription: this.subscription,
        mode: allowance.mode,
        costLimitDollars: this.snapshot.monthlyLimitPoints / POINTS_PER_DOLLAR,
        usedDollars:
          Math.round((args.projectedUsedPoints / POINTS_PER_DOLLAR) * 100) /
          100,
        midStream: true,
      });
      return;
    }
    const ctx: TokenBucketEmitContext = {
      bucketType: this.snapshot.budgetPeriod ?? "monthly",
      allowancePeriod: this.snapshot.allowancePeriod,
      usedPercent: args.usedPercent,
      projectedUsedPoints: args.projectedUsedPoints,
      monthlyLimitPoints: this.snapshot.monthlyLimitPoints,
      resetTime: this.snapshot.monthlyResetTime,
      subscription: this.subscription,
      midStream: true,
      cutOff: args.cutOff,
      capReason: args.capReason,
    };
    emitTokenBucketThresholdWarning(this.writer, ctx);
  }
}
