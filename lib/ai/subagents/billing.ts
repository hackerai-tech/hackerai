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

type SubagentBillingCapacityInput = {
  userId: string;
  organizationId?: string;
  subscription: SubscriptionTier;
  freeQuotaSubject?: string;
  freeLimits?: FreeLimitPolicy;
  /** The parent run's frozen weekly window, when it is in the weekly arm. */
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
 * so only its shared cost budget (the parent's month or frozen week) needs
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
