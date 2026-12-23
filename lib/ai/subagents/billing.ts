import type { UsageTracker } from "@/lib/usage-tracker";
import type { FreeLimitPolicy } from "@/lib/rate-limit/free-config";
import type { FreeAllowancePolicy } from "@/lib/rate-limit/free-allowance-period";
import {
  checkFreeMonthlyCostLimit,
  checkRateLimitCapacity,
} from "@/lib/rate-limit";
import type {
  ExtraUsageConfig,
  RateLimitInfo,
  SubscriptionTier,
} from "@/types";
import { canUseExtraUsage } from "@/types";

/** Keep parent reservations on the live child's rate card even if the provider invoice differs. */
export const subagentSettlementCosts = (
  tracker: UsageTracker,
  selectedModel: string,
  responseModel?: string,
  pendingTriggerCost = 0,
) => ({
  costDollars:
    tracker.computeObservedCostDollars(selectedModel, responseModel) +
    pendingTriggerCost,
  budgetCostDollars:
    tracker.computeCostDollars(selectedModel, responseModel) +
    pendingTriggerCost,
});

export type SubagentBillingPolicy = "included_or_extra" | "extra_only";

/** Freeze the parent's resolved billing classification before delegation. */
export const subagentBillingPolicyFromParent = (
  extraUsageConfig: ExtraUsageConfig | undefined,
): SubagentBillingPolicy =>
  extraUsageConfig?.chargeAllUsage ? "extra_only" : "included_or_extra";

/**
 * Reapply the immutable parent classification to freshly loaded balance state.
 * An extra-only child cannot fall back to included credits if Extra Usage is
 * disabled, exhausted, or otherwise unavailable after it was delegated.
 */
export const applySubagentBillingPolicy = (
  policy: SubagentBillingPolicy,
  extraUsageConfig: ExtraUsageConfig | undefined,
): ExtraUsageConfig | undefined => {
  if (policy === "included_or_extra") return extraUsageConfig;
  if (!extraUsageConfig || !canUseExtraUsage(extraUsageConfig)) {
    throw new Error(
      "Extra Usage is required for this delegated Max task but is no longer available.",
    );
  }
  return { ...extraUsageConfig, chargeAllUsage: true };
};

type SubagentBillingCapacityInput = {
  userId: string;
  organizationId?: string;
  subscription: SubscriptionTier;
  freeQuotaSubject?: string;
  freeLimits?: FreeLimitPolicy;
  /** The parent run's frozen Free experiment policy, when it has one. */
  freeAllowance?: FreeAllowancePolicy;
  extraUsageConfig?: ExtraUsageConfig;
  modelName: string;
};

export type SubagentBillingCapacityDependencies = {
  checkFreeMonthlyCostLimit: typeof checkFreeMonthlyCostLimit;
  checkRateLimitCapacity: typeof checkRateLimitCapacity;
};

const defaultDependencies: SubagentBillingCapacityDependencies = {
  checkFreeMonthlyCostLimit,
  checkRateLimitCapacity,
};

/**
 * Revalidate the cost capacity for a child without charging another user
 * request. A free child is part of the already-authorized parent Agent request,
 * so only its shared cost budget (the parent's frozen Free policy) needs
 * another preflight check.
 */
export const checkSubagentBillingCapacity = async (
  input: SubagentBillingCapacityInput,
  dependencies: SubagentBillingCapacityDependencies = defaultDependencies,
): Promise<RateLimitInfo | undefined> => {
  if (input.subscription === "free") {
    await dependencies.checkFreeMonthlyCostLimit(
      input.freeQuotaSubject ?? input.userId,
      input.freeLimits,
      input.freeAllowance,
    );
    return undefined;
  }

  return await dependencies.checkRateLimitCapacity(
    input.userId,
    "agent",
    input.subscription,
    input.extraUsageConfig,
    input.modelName,
    input.organizationId,
    input.freeQuotaSubject,
  );
};
