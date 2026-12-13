import { mergeIncludedDebits } from "./included-debit";
import type {
  ExtraUsageDebit,
  IncludedUsageDebit,
  RateLimitInfo,
} from "@/types";
import {
  billableCostDollarsToPoints,
  extraUsagePointsToIncludedPoints,
  type UsageDeductionFailureReason,
  type UsageDeductionResult,
} from "./token-bucket";

export type UsageSettlementState = {
  usageDeductionOutcomeUnknown?: boolean;
  includedPointsDeducted: number;
  includedUsageDebit?: IncludedUsageDebit;
  extraUsagePointsDeducted: number;
  extraUsageDebits?: readonly ExtraUsageDebit[];
  uncoveredPoints: number;
  usageDeductionFailed: boolean;
  usageDeductionFailureReason?: UsageDeductionFailureReason;
};

const nonNegativePoints = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;

export const createUsageSettlementState = (
  rateLimitInfo: RateLimitInfo,
): UsageSettlementState => {
  return {
    includedPointsDeducted: nonNegativePoints(rateLimitInfo.pointsDeducted),
    includedUsageDebit: rateLimitInfo.includedUsageDebit,
    extraUsagePointsDeducted: nonNegativePoints(
      rateLimitInfo.extraUsagePointsDeducted,
    ),
    extraUsageDebits: rateLimitInfo.extraUsageDebits,
    uncoveredPoints: 0,
    usageDeductionFailed: false,
  };
};

export const getUsageSettlementInitialDeduction = (
  state: UsageSettlementState,
): Pick<
  RateLimitInfo,
  | "pointsDeducted"
  | "includedUsageDebit"
  | "extraUsagePointsDeducted"
  | "extraUsageDebits"
> & {
  usageDeductionOutcomeUnknown?: boolean;
} => ({
  pointsDeducted: state.includedPointsDeducted,
  extraUsagePointsDeducted: state.extraUsagePointsDeducted,
  ...(state.includedUsageDebit && {
    includedUsageDebit: state.includedUsageDebit,
  }),
  ...(state.extraUsageDebits && { extraUsageDebits: state.extraUsageDebits }),
  ...(state.usageDeductionOutcomeUnknown && {
    usageDeductionOutcomeUnknown: true,
  }),
});

export const getSettledUsagePoints = (state: UsageSettlementState): number =>
  state.includedPointsDeducted +
  extraUsagePointsToIncludedPoints(state.extraUsagePointsDeducted);

export const getUnsettledUsagePoints = (
  state: UsageSettlementState,
  currentCostDollars: number,
): number =>
  Math.max(
    0,
    Math.ceil(
      billableCostDollarsToPoints(currentCostDollars) -
        getSettledUsagePoints(state),
    ),
  );

// Settle every newly accrued model-step delta. A balance captured when the run
// started is not a safe cushion because another parallel run can spend it.
export const shouldSettleUsageMidRun = ({
  state,
  currentCostDollars,
}: {
  state: UsageSettlementState;
  currentCostDollars: number;
  force?: boolean;
}): boolean =>
  !state.usageDeductionOutcomeUnknown &&
  getUnsettledUsagePoints(state, currentCostDollars) > 0;

export const addUsageDeductionDelta = (
  state: UsageSettlementState,
  result: UsageDeductionResult,
): UsageDeductionResult => {
  if (result.usageDeductionOutcomeUnknown)
    state.usageDeductionOutcomeUnknown = true;
  state.includedPointsDeducted += nonNegativePoints(
    result.includedPointsDeducted,
  );
  state.includedUsageDebit = mergeIncludedDebits(
    state.includedUsageDebit,
    result.includedUsageDebit,
  );
  state.extraUsagePointsDeducted += nonNegativePoints(
    result.extraUsagePointsDeducted,
  );
  if (result.extraUsageDebits) {
    state.extraUsageDebits = [
      ...(state.extraUsageDebits ?? []),
      ...result.extraUsageDebits,
    ];
  }
  state.uncoveredPoints += nonNegativePoints(result.uncoveredPoints);
  state.usageDeductionFailed =
    state.usageDeductionFailed || result.usageDeductionFailed;
  if (result.usageDeductionFailureReason) {
    state.usageDeductionFailureReason = result.usageDeductionFailureReason;
  }
  return {
    includedPointsDeducted: state.includedPointsDeducted,
    extraUsagePointsDeducted: state.extraUsagePointsDeducted,
    ...(state.includedUsageDebit && {
      includedUsageDebit: state.includedUsageDebit,
    }),
    ...(state.extraUsageDebits && { extraUsageDebits: state.extraUsageDebits }),
    uncoveredPoints: state.uncoveredPoints,
    usageDeductionFailed: state.usageDeductionFailed,
    ...(state.usageDeductionOutcomeUnknown && {
      usageDeductionOutcomeUnknown: true,
    }),
    ...(state.usageDeductionFailureReason && {
      usageDeductionFailureReason: state.usageDeductionFailureReason,
    }),
  };
};

export const replaceUsageSettlementState = (
  state: UsageSettlementState,
  cumulativeResult: UsageDeductionResult,
): void => {
  if (cumulativeResult.usageDeductionOutcomeUnknown)
    state.usageDeductionOutcomeUnknown = true;
  state.includedPointsDeducted = nonNegativePoints(
    cumulativeResult.includedPointsDeducted,
  );
  state.extraUsagePointsDeducted = nonNegativePoints(
    cumulativeResult.extraUsagePointsDeducted,
  );
  state.includedUsageDebit = cumulativeResult.includedUsageDebit;
  state.extraUsageDebits = cumulativeResult.extraUsageDebits;
  state.uncoveredPoints = nonNegativePoints(cumulativeResult.uncoveredPoints);
  state.usageDeductionFailed =
    cumulativeResult.usageDeductionFailed ||
    !!state.usageDeductionOutcomeUnknown;
  state.usageDeductionFailureReason = state.usageDeductionOutcomeUnknown
    ? "deduction_failed"
    : cumulativeResult.usageDeductionFailureReason;
};
