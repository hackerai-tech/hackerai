import {
  INFERENCE_CYBER_FALLBACK_MODEL_ID,
  INFERENCE_CYBER_MODEL_ID,
  INFERENCE_CYBER_MODEL_KEY,
  INFERENCE_CYBER_PRICING,
} from "@/lib/ai/inference";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_1214_CANONICAL_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import { randomUUID } from "node:crypto";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_MODEL_KEY,
} from "@/lib/experiments/max-ergo-keys";
import { mergeIncludedDebits } from "./included-debit";
import { limitPaidBucket } from "./paid-bucket";
import { ChatSDKError } from "@/lib/errors";
import type {
  SubscriptionTier,
  RateLimitInfo,
  ExtraUsageConfig,
  IncludedUsageDebit,
  ExtraUsageDebit,
  ExtraUsageRefundAllocation,
} from "@/types";
import { createRedisClient, formatTimeRemaining } from "./redis";
import {
  deductFromBalance,
  refundToBalance,
  deductFromTeamBalance,
  refundToTeamBalance,
  type DeductBalanceResult,
} from "@/lib/extra-usage";
import { getSuspensionMessage } from "@/lib/suspensionMessage";
import {
  getLimitPressureContext,
  type LimitCapReason,
} from "@/lib/limit-pressure";
import { isUserRateLimitKey } from "./key-cleanup";
import {
  getMaxMonthlyCredits,
  MONTHLY_CREDITS,
  NORMAL_USAGE_MULTIPLIER,
  POINTS_PER_DOLLAR,
  includedPointsToExtraUsagePoints,
  extraUsagePointsToIncludedPoints,
} from "./usage-pricing";

export { isUserRateLimitKey } from "./key-cleanup";
export {
  getMaxMonthlyCredits,
  NORMAL_USAGE_MULTIPLIER,
  POINTS_PER_DOLLAR,
  EXTRA_USAGE_REQUEST_MULTIPLIER,
  includedPointsToExtraUsagePoints,
  extraUsagePointsToIncludedPoints,
  usesCanonicalTokenBilling,
} from "./usage-pricing";

// =============================================================================
// Configuration
// =============================================================================

type ModelPricing = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

const DEFAULT_PRICING: ModelPricing = {
  input: 0.5,
  output: 3.0,
  cacheRead: 0.5,
  cacheWrite: 0.5,
};
const GROK_4_6_BASE_PRICING: ModelPricing = {
  input: 2.0,
  output: 6.0,
  cacheRead: 0.5,
  cacheWrite: 2.0,
};
const GROK_4_6_LONG_CONTEXT_PRICING: ModelPricing = {
  input: 4.0,
  output: 12.0,
  cacheRead: 1.0,
  cacheWrite: 4.0,
};
const GROK_4_6_LONG_CONTEXT_PROMPT_TOKENS = 200_000;
// Amazon Bedrock US rate, used as Ergo 1.0's canonical billing rate card and
// fallback estimate. Observed COGS measurement still records actual upstream
// provider invoices separately.
const ERGO_1_PRICING: ModelPricing = {
  input: 1.1,
  output: 3.3,
  cacheRead: 0.033,
  cacheWrite: 1.1,
};
const DEEPSEEK_V4_FLASH_PRICING: ModelPricing = {
  input: 0.09,
  output: 0.18,
  cacheRead: 0.018,
  cacheWrite: 0.09,
};
const DEEPSEEK_V4_FLASH_0731_PRICING: ModelPricing = {
  input: 0.14,
  output: 0.28,
  cacheRead: 0.0028,
  cacheWrite: 0.14,
};
const DEEPSEEK_V4_PRO_PRICING: ModelPricing = {
  input: 0.435,
  output: 0.87,
  cacheRead: 0.003625,
  cacheWrite: 0.435,
};
const OPUS_4_6_PRICING: ModelPricing = {
  input: 5.0,
  output: 25.0,
  cacheRead: 0.5,
  cacheWrite: 6.25,
};
const GLM_5_2_PRICING: ModelPricing = {
  input: 0.76,
  output: 2.42,
  cacheRead: 0.14,
  cacheWrite: 0.76,
};
const GLM_5_3_PRICING: ModelPricing = {
  input: 1.4,
  output: 4.4,
  cacheRead: 0.26,
  cacheWrite: 1.4,
};
// Use the undiscounted OpenRouter ceiling so budget checks remain conservative
// when the launch promotion or selected upstream provider changes.
const GLM_5_3_FLASH_PRICING: ModelPricing = {
  input: 0.15,
  output: 0.5,
  cacheRead: 0.03,
  cacheWrite: 0.15,
};
const DEEPSEEK_V4_FLASH_VISION_PRICING: ModelPricing = {
  input: 0.44,
  output: 1.32,
  cacheRead: 0.014,
  cacheWrite: 0.44,
};
// Use the weekday peak ceiling from OpenRouter, including cached input.
const DEEPSEEK_V4_1_FLASH_PRICING: ModelPricing = {
  input: 0.3,
  output: 1.2,
  cacheRead: 0.006,
  cacheWrite: 0.3,
};

/** Model pricing: $/1M tokens per model, including provider cache rates. */
const MODEL_PRICING_MAP: Record<string, ModelPricing> = {
  default: DEFAULT_PRICING,
  // Canonical billing rate card for multi-provider DeepSeek V4.1 Flash routes;
  // observed COGS measurement still records actual provider invoices separately.
  [DEEPSEEK_FLASH_LATEST_MODEL_KEY]: DEEPSEEK_V4_1_FLASH_PRICING,
  [DEEPSEEK_FLASH_LEGACY_MODEL_KEY]: DEEPSEEK_V4_1_FLASH_PRICING,
  [DEEPSEEK_1017_SLUG]: DEEPSEEK_V4_1_FLASH_PRICING,
  [DEEPSEEK_1017_CANONICAL_SLUG]: DEEPSEEK_V4_1_FLASH_PRICING,
  [DEEPSEEK_1214_SLUG]: DEEPSEEK_V4_1_FLASH_PRICING,
  [DEEPSEEK_1214_CANONICAL_SLUG]: DEEPSEEK_V4_1_FLASH_PRICING,
  [INFERENCE_CYBER_MODEL_ID]: INFERENCE_CYBER_PRICING,
  [INFERENCE_CYBER_FALLBACK_MODEL_ID]: INFERENCE_CYBER_PRICING,
  [INFERENCE_CYBER_MODEL_KEY]: INFERENCE_CYBER_PRICING,
  // Grok 4.6 shares the $2/$6 base rate, with a 2x tier from 200k prompt
  // tokens handled by getModelPricing when the input size is available.
  "model-grok-4.6": GROK_4_6_BASE_PRICING,
  [GROK_4_6_BEDROCK_MODEL_KEY]: GROK_4_6_BASE_PRICING,
  [MAX_ERGO_MODEL_KEY]: ERGO_1_PRICING,
  [ERGO_1_SLUG]: ERGO_1_PRICING,
  [ERGO_1_CANONICAL_SLUG]: ERGO_1_PRICING,
  "model-grok-4.5": GROK_4_6_BASE_PRICING,
  "model-grok-4.5-pro": GROK_4_6_BASE_PRICING,
  "fallback-agent-model": GROK_4_6_BASE_PRICING,
  "fallback-ask-model": GROK_4_6_BASE_PRICING,
  // Ask allowance rescue and free Agent use V4.1. Historical provider
  // response slugs below retain their original prices.
  "ask-model-free": DEEPSEEK_V4_1_FLASH_PRICING,
  "ask-model-free-glm": GLM_5_3_FLASH_PRICING,
  "ask-model-free-deepseek-v41": DEEPSEEK_V4_1_FLASH_PRICING,
  "agent-model-free": DEEPSEEK_V4_1_FLASH_PRICING,
  "model-deepseek-v4-pro-0813": DEEPSEEK_V4_PRO_PRICING,
  "model-deepseek-v4-flash-vision": DEEPSEEK_V4_1_FLASH_PRICING,
  "model-deepseek-v4-flash-vision-pro": DEEPSEEK_V4_1_FLASH_PRICING,
  // Baseline OpenRouter rates: $0.76 in / $2.42 out per 1M tokens.
  // OpenRouter rates: $1.40 in / $4.40 out / $0.26 cached input per 1M tokens.
  "model-glm-5.3": GLM_5_3_PRICING,
  "model-glm-5.3-flash": GLM_5_3_FLASH_PRICING,
  "model-glm-5.3-flash-pro": GLM_5_3_FLASH_PRICING,
  "model-glm-5.3-flash-agent": GLM_5_3_FLASH_PRICING,
  // Provider response ids can reach accounting before local-key normalization.
  // Historical Grok 4.5 responses retain their original flat pricing.
  "x-ai/grok-4.5": GROK_4_6_BASE_PRICING,
  "x-ai/grok-4.5-20260708": GROK_4_6_BASE_PRICING,
  "x-ai/grok-4.6": GROK_4_6_BASE_PRICING,
  "deepseek/deepseek-v4-flash": DEEPSEEK_V4_FLASH_PRICING,
  "deepseek/deepseek-v4-flash-20260423": DEEPSEEK_V4_FLASH_PRICING,
  "deepseek/deepseek-v4-flash-0731": DEEPSEEK_V4_FLASH_0731_PRICING,
  "deepseek/deepseek-v4-flash-20260731": DEEPSEEK_V4_FLASH_0731_PRICING,
  "deepseek/deepseek-v4-pro": DEEPSEEK_V4_PRO_PRICING,
  "deepseek/deepseek-v4-pro-0813": DEEPSEEK_V4_PRO_PRICING,
  "deepseek/deepseek-v4.1-flash": DEEPSEEK_V4_1_FLASH_PRICING,
  "deepseek/deepseek-v4.1-flash-20260910": DEEPSEEK_V4_1_FLASH_PRICING,
  "deepseek/deepseek-v4-flash-vision-exp": DEEPSEEK_V4_FLASH_VISION_PRICING,
  "anthropic/claude-opus-4.6": OPUS_4_6_PRICING,
  "z-ai/glm-5.2": GLM_5_2_PRICING,
  "z-ai/glm-5.2-20260616": GLM_5_2_PRICING,
  "z-ai/glm-5.3": GLM_5_3_PRICING,
  "z-ai/glm-5.3-20260816": GLM_5_3_PRICING,
  "z-ai/glm-5.3-flash": GLM_5_3_FLASH_PRICING,
};

const GROK_4_6_MODEL_IDS = new Set([
  "model-grok-4.6",
  GROK_4_6_BEDROCK_MODEL_KEY,
  "fallback-agent-model",
  "fallback-ask-model",
  "x-ai/grok-4.6",
]);

const getModelPricing = (
  modelName?: string,
  inputTokens?: number,
): ModelPricing => {
  if (!modelName) return DEFAULT_PRICING;

  if (
    GROK_4_6_MODEL_IDS.has(modelName) &&
    normalizeTokenCount(inputTokens ?? 0) >= GROK_4_6_LONG_CONTEXT_PROMPT_TOKENS
  ) {
    return GROK_4_6_LONG_CONTEXT_PRICING;
  }

  const exactPricing = MODEL_PRICING_MAP[modelName];
  if (exactPricing) return exactPricing;

  if (/^anthropic\/claude-4\.6-opus-\d{8}$/.test(modelName)) {
    return OPUS_4_6_PRICING;
  }

  return DEFAULT_PRICING;
};

const normalizeTokenCount = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, value) : 0;

/** Convert raw provider/tool spend into paid-plan included-usage points. */
export const billableCostDollarsToPoints = (costDollars: number): number =>
  Number.isFinite(costDollars) && costDollars > 0
    ? Math.max(
        1,
        Math.ceil(
          Number(
            (costDollars * POINTS_PER_DOLLAR * NORMAL_USAGE_MULTIPLIER).toFixed(
              6,
            ),
          ),
        ),
      )
    : 0;

/** 30 days in seconds — used for Redis TTLs aligned with billing cycles. */
const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
const BILLING_CREDIT_STATE_TTL_SECONDS = 35 * 24 * 60 * 60;
const REDIS_SCAN_COUNT = 500;
const REDIS_DELETE_BATCH_SIZE = 100;
const RATE_LIMIT_SERVICE_NOT_CONFIGURED =
  "Rate limiting service is not configured";

const throwRateLimitServiceNotConfigured = (): never => {
  throw new ChatSDKError("rate_limit:chat", RATE_LIMIT_SERVICE_NOT_CONFIGURED);
};

type RedisClient = NonNullable<ReturnType<typeof createRedisClient>>;

export type UsageDeductionFailureReason =
  | "extra_usage_unavailable"
  | "insufficient_funds"
  | "monthly_cap_exceeded"
  | "member_cap_exceeded"
  | "member_disabled"
  | "pool_disabled"
  | "auto_reload_failed"
  | "deduction_failed";

export interface UsageDeductionResult {
  /** An unacknowledged debit may have committed and requires reconciliation. */
  usageDeductionOutcomeUnknown?: boolean;
  /** Points deducted from the paid plan's included-usage bucket. */
  includedPointsDeducted: number;
  includedUsageDebit?: IncludedUsageDebit;
  /** Stored points deducted from the prepaid Extra Usage balance. */
  extraUsagePointsDeducted: number;
  extraUsageDebits?: readonly ExtraUsageDebit[];
  /** Uncovered cost expressed in included-usage pricing points. */
  uncoveredPoints: number;
  usageDeductionFailed: boolean;
  usageDeductionFailureReason?: UsageDeductionFailureReason;
}

export type BillingCreditTransitionIdentity = {
  subscriptionId: string;
  invoiceId: string;
  occurredAtMs: number;
};

export type DelinquencyCreditHoldResult = {
  outcome: "applied" | "already_applied" | "stale";
  remainingPoints: number;
  previousAllocationPoints: number;
};

export type PaidCreditResetResult = {
  outcome: "applied" | "already_applied" | "stale";
  recoveredFromPaymentFailure: boolean;
  paymentFailureAtMs?: number;
};

const emptyUsageDeductionResult = (): UsageDeductionResult => ({
  includedPointsDeducted: 0,
  extraUsagePointsDeducted: 0,
  uncoveredPoints: 0,
  usageDeductionFailed: false,
});

const nonNegativePoints = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;

const finiteNonNegativePoints = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;

const getDeductionFailureReason = (
  result: DeductBalanceResult,
): UsageDeductionFailureReason => {
  if (result.monthlyCapExceeded) return "monthly_cap_exceeded";
  if (result.memberCapExceeded) return "member_cap_exceeded";
  if (result.memberDisabled) return "member_disabled";
  if (result.poolDisabled) return "pool_disabled";
  if (result.autoReloadResult?.success === false) return "auto_reload_failed";
  if (result.insufficientFunds) return "insufficient_funds";
  return "deduction_failed";
};

type MonthlyLimiter = {
  limiter: {
    limit: (
      key: string,
      options?: { rate?: number; allowPartial?: boolean },
    ) => Promise<{
      remaining: number;
      reset: number;
      success?: boolean;
      deducted?: number;
      includedUsageDebit?: IncludedUsageDebit;
    }>;
  };
  key: string;
};

const deductAdditionalUsagePoints = async ({
  monthly,
  userId,
  subscription,
  additionalCostPoints,
  extraUsageConfig,
  organizationId,
  usageSettlementId,
  settlementOperationId = randomUUID(),
}: {
  monthly: MonthlyLimiter;
  userId: string;
  subscription: SubscriptionTier;
  additionalCostPoints: number;
  extraUsageConfig?: ExtraUsageConfig;
  organizationId?: string;
  usageSettlementId?: string;
  settlementOperationId?: string;
}): Promise<UsageDeductionResult> => {
  const normalizedAdditionalCost = nonNegativePoints(additionalCostPoints);
  if (normalizedAdditionalCost <= 0) return emptyUsageDeductionResult();

  const buildDeltaResult = (
    includedPointsDeducted: number = 0,
    extraUsagePointsDeducted: number = 0,
    failureReason?: UsageDeductionFailureReason,
    outcomeUnknown = false,
  ): UsageDeductionResult => {
    const coveredPoints =
      nonNegativePoints(includedPointsDeducted) +
      extraUsagePointsToIncludedPoints(
        nonNegativePoints(extraUsagePointsDeducted),
      );
    const uncoveredPoints = Math.max(
      0,
      Math.ceil(normalizedAdditionalCost - coveredPoints),
    );
    return {
      includedPointsDeducted: nonNegativePoints(includedPointsDeducted),
      extraUsagePointsDeducted: nonNegativePoints(extraUsagePointsDeducted),
      uncoveredPoints,
      usageDeductionFailed: uncoveredPoints > 0 || !!failureReason,
      ...(failureReason && { usageDeductionFailureReason: failureReason }),
      ...(outcomeUnknown && { usageDeductionOutcomeUnknown: true }),
    };
  };

  let includedDeducted = 0;
  let includedUsageDebit: IncludedUsageDebit | undefined;

  if (!extraUsageConfig?.chargeAllUsage && normalizedAdditionalCost > 0) {
    // PAID_BUCKET_LIMIT_SCRIPT with allowPartial=true atomically consumes up to
    // the remaining balance (0 when exhausted) in a single Redis round-trip.
    const bucketResult = await monthly.limiter.limit(monthly.key, {
      rate: normalizedAdditionalCost,
      allowPartial: true,
    });
    includedUsageDebit = bucketResult.includedUsageDebit;
    includedDeducted =
      bucketResult.deducted ??
      (bucketResult.success !== false ? normalizedAdditionalCost : 0);
  }

  const fromExtraUsage = normalizedAdditionalCost - includedDeducted;
  const extraUsagePointsToDeduct =
    includedPointsToExtraUsagePoints(fromExtraUsage);
  let extraUsageDeducted = 0;
  let failureReason: UsageDeductionFailureReason | undefined;
  let outcomeUnknown = false;

  if (extraUsagePointsToDeduct > 0) {
    if (
      extraUsageConfig?.enabled &&
      (extraUsageConfig.hasBalance || extraUsageConfig.autoReloadEnabled)
    ) {
      const isTeamPool = subscription === "team" && !!organizationId;
      const deductResult = await (async () => {
        try {
          return isTeamPool
            ? await deductFromTeamBalance(
                organizationId!,
                userId,
                extraUsagePointsToDeduct,
                usageSettlementId,
                settlementOperationId,
              )
            : await deductFromBalance(
                userId,
                extraUsagePointsToDeduct,
                usageSettlementId,
                settlementOperationId,
              );
        } catch (error) {
          console.error("Failed to deduct extra usage delta:", error);
          return {
            outcomeUnknown: true,
            success: false,
            newBalanceDollars: 0,
            insufficientFunds: false,
            monthlyCapExceeded: false,
          };
        }
      })();
      if (deductResult.success) {
        extraUsageDeducted = extraUsagePointsToDeduct;
      } else {
        failureReason = getDeductionFailureReason(deductResult);
        outcomeUnknown = deductResult.outcomeUnknown === true;
      }
    } else {
      failureReason = "extra_usage_unavailable";
    }
  }

  return {
    ...buildDeltaResult(
      includedDeducted,
      extraUsageDeducted,
      failureReason,
      outcomeUnknown,
    ),
    ...(includedUsageDebit && { includedUsageDebit }),
    ...(extraUsageDeducted > 0 && {
      extraUsageDebits: [
        {
          operationId: settlementOperationId,
          remainingPoints: extraUsageDeducted,
        },
      ],
    }),
  };
};

const scanRedisKeys = async (
  redis: RedisClient,
  pattern: string,
): Promise<string[]> => {
  let cursor = "0";
  const keys: string[] = [];

  do {
    const [nextCursor, batch] = await redis.scan(cursor, {
      match: pattern,
      count: REDIS_SCAN_COUNT,
    });
    keys.push(...batch);
    cursor = nextCursor;
  } while (cursor !== "0");

  return keys;
};

const deleteRedisKeys = async (
  redis: RedisClient,
  keys: string[],
): Promise<void> => {
  for (let index = 0; index < keys.length; index += REDIS_DELETE_BATCH_SIZE) {
    await redis.del(...keys.slice(index, index + REDIS_DELETE_BATCH_SIZE));
  }
};

// =============================================================================
// Cost Calculation
// =============================================================================

/**
 * Cache hits are unknown at admission. Reserve the highest input rate for
 * the whole estimate, then release any savings when provider usage settles.
 */
export const calculatePreflightInputCost = (
  tokens: number,
  modelName?: string,
): number => {
  if (tokens <= 0) return 0;
  const pricing = getModelPricing(modelName, tokens);
  const rate = Math.max(pricing.input, pricing.cacheWrite, pricing.cacheRead);
  const cost = (tokens * rate) / 1_000_000;
  // The settlement converter maps non-finite costs to zero. Admission must fail closed.
  if (!Number.isFinite(cost)) throw new Error("Invalid paid usage estimate");
  return billableCostDollarsToPoints(cost);
};

/**
 * Calculate point cost for tokens.
 * @param tokens - Number of tokens
 * @param type - "input" or "output"
 * @param modelName - Optional model name for model-specific pricing
 */
export const calculateTokenCost = (
  tokens: number,
  type: "input" | "output",
  modelName?: string,
  promptTokens?: number,
): number => {
  if (tokens <= 0) return 0;
  const pricing = getModelPricing(
    modelName,
    type === "input" ? tokens : promptTokens,
  );
  const price = type === "input" ? pricing.input : pricing.output;
  const costPoints =
    (tokens / 1_000_000) * price * POINTS_PER_DOLLAR * NORMAL_USAGE_MULTIPLIER;
  return Math.ceil(Number(costPoints.toFixed(6)));
};

/**
 * Estimate raw model cost for analytics/reporting only.
 * Unlike calculateTokenCost, this intentionally excludes the normal usage
 * multiplier so unit economics reflects provider-priced usage cost.
 */
export const calculateRawTokenCost = (
  tokens: number,
  type: "input" | "output",
  modelName?: string,
): number => {
  if (tokens <= 0) return 0;
  const pricing = getModelPricing(
    modelName,
    type === "input" ? tokens : undefined,
  );
  const price = type === "input" ? pricing.input : pricing.output;
  return Math.ceil((tokens / 1_000_000) * price * POINTS_PER_DOLLAR);
};

/**
 * Estimate raw model spend without applying HackerAI's billing multiplier.
 *
 * Provider usage reports cache reads/writes as subsets of input tokens. Price
 * each subset at its model-specific rate and leave unknown models at the
 * conservative full-input default.
 */
export const calculateRawModelUsageCostDollars = ({
  inputTokens,
  outputTokens,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  modelName,
}: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  modelName?: string;
}): number => {
  const normalizedInput = normalizeTokenCount(inputTokens);
  const normalizedOutput = normalizeTokenCount(outputTokens);
  const normalizedCacheRead = Math.min(
    normalizedInput,
    normalizeTokenCount(cacheReadTokens),
  );
  const normalizedCacheWrite = Math.min(
    normalizedInput - normalizedCacheRead,
    normalizeTokenCount(cacheWriteTokens),
  );
  const uncachedInput =
    normalizedInput - normalizedCacheRead - normalizedCacheWrite;
  const pricing = getModelPricing(modelName, normalizedInput);

  return (
    (uncachedInput * pricing.input +
      normalizedCacheRead * pricing.cacheRead +
      normalizedCacheWrite * pricing.cacheWrite +
      normalizedOutput * pricing.output) /
    1_000_000
  );
};

// =============================================================================
// Budget Limits
// =============================================================================

/**
 * Get monthly budget limit for a subscription tier (shared between agent and ask modes).
 * @returns { monthly: monthly budget in points }
 */
export const getBudgetLimits = (
  subscription: SubscriptionTier,
): { monthly: number } => {
  return { monthly: MONTHLY_CREDITS[subscription] ?? 0 };
};

/** Get monthly budget in dollars (full subscription price, shared between modes) */
export const getSubscriptionPrice = (
  subscription: SubscriptionTier,
): number => {
  return (MONTHLY_CREDITS[subscription] ?? 0) / POINTS_PER_DOLLAR;
};

// =============================================================================
// Rate Limiting
// =============================================================================

/** Build the Redis key used by the monthly token bucket. */
export const getMonthlyBucketKey = (userId: string, tier: SubscriptionTier) =>
  `usage:monthly:${userId}:${tier}`;

const normalizeCycleAllocation = (
  defaultAllocation: number,
  tierMax: number,
  requestedAllocation?: number,
): number => {
  const normalized = finiteNonNegativePoints(requestedAllocation);
  return normalized === null
    ? defaultAllocation
    : Math.min(tierMax, normalized);
};

const getStoredCycleAllocation = async (
  redis: RedisClient,
  monthlyKey: string,
  tierMax: number,
): Promise<number | null> => {
  const stored = finiteNonNegativePoints(
    await redis.hget(monthlyKey, "cycleAllocation"),
  );
  return stored === null ? null : Math.min(tierMax, stored);
};

const CAP_CYCLE_ALLOCATION_SCRIPT = `
local key = KEYS[1]
local requestedAllocation = tonumber(ARGV[1])
local tierMax = tonumber(ARGV[2])
local targetRefilledAt = tonumber(ARGV[3])
local defaultAllocation = tonumber(ARGV[4]) or tierMax

local currentTokens = tonumber(redis.call("HGET", key, "tokens")) or defaultAllocation
local previousAllocation = tonumber(redis.call("HGET", key, "cycleAllocation")) or defaultAllocation
local targetAllocation = math.min(previousAllocation, requestedAllocation)
local previousRemaining = math.max(0, math.min(previousAllocation, currentTokens))
local previousOffset = tonumber(redis.call("HGET", key, "tierChangeConsumedOffset")) or 0
local consumed = math.max(0, previousAllocation - previousRemaining) + previousOffset
local targetRemaining = math.max(0, targetAllocation - consumed)
local targetOffset = math.max(0, consumed - (targetAllocation - targetRemaining))
local pointsRemoved = math.max(0, currentTokens - targetRemaining)

-- A refund during a payment hold must not exceed the lowered allocation.
redis.call("HDEL", key, "preHoldAllocation")
if targetRefilledAt >= 0 then
  redis.call(
    "HSET",
    key,
    "tokens", targetRemaining,
    "cycleAllocation", targetAllocation,
    "tierChangeConsumedOffset", targetOffset,
    "cycleTierMax", tierMax,
    "refilledAt", targetRefilledAt,
    "billingPeriodEndMs", targetRefilledAt + 30 * 24 * 60 * 60 * 1000
  )
  redis.call("PERSIST", key)
else
  redis.call(
    "HSET",
    key,
    "tokens", targetRemaining,
    "cycleAllocation", targetAllocation,
    "tierChangeConsumedOffset", targetOffset,
    "cycleTierMax", tierMax
  )
end

return {
  previousAllocation,
  math.max(0, currentTokens),
  targetAllocation,
  targetRemaining,
  pointsRemoved
}
`;

const FREEZE_DELINQUENT_BUCKET_SCRIPT = `
local bucketKey = KEYS[1]
local tierMax = tonumber(ARGV[1])
local transitionAtMs = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local expireSeconds = tonumber(ARGV[4])
local subscriptionId = ARGV[5]
local invoiceId = ARGV[6]
local defaultAllocation = tonumber(ARGV[7]) or tierMax

local existingTransitionType = redis.call("HGET", bucketKey, "billingTransitionType")
local existingTransitionAtMs = tonumber(redis.call("HGET", bucketKey, "billingTransitionAtMs"))
local existingSubscriptionId = redis.call("HGET", bucketKey, "billingSubscriptionId")
local existingInvoiceId = redis.call("HGET", bucketKey, "billingInvoiceId")
local currentTokens = tonumber(redis.call("HGET", bucketKey, "tokens")) or 0
local currentAllocation = tonumber(redis.call("HGET", bucketKey, "cycleAllocation")) or 0

if existingTransitionType == "payment_failed"
  and existingSubscriptionId == subscriptionId
  and existingInvoiceId == invoiceId then
  redis.call("PERSIST", bucketKey)
  return {2, currentTokens, currentAllocation}
end

if existingTransitionAtMs and existingTransitionAtMs >= transitionAtMs then
  return {0, currentTokens, currentAllocation}
end

local bucketExists = redis.call("EXISTS", bucketKey) == 1
local allocation = tonumber(redis.call("HGET", bucketKey, "cycleAllocation"))
if not allocation then
  allocation = bucketExists and defaultAllocation or 0
end
allocation = math.max(0, math.min(tierMax, allocation))
local remaining = math.max(0, math.min(allocation, currentTokens))
local cycleStartedAt = tonumber(redis.call("HGET", bucketKey, "cycleStartedAt")) or nowMs
-- Refunds of usage from the already-paid cycle can still return its points up
-- to this allocation. Another failed invoice must not lower it to the held balance.
local preHoldAllocation = existingTransitionType == "payment_failed"
  and tonumber(redis.call("HGET", bucketKey, "preHoldAllocation"))
  or allocation

redis.call(
  "HSET",
  bucketKey,
  "tokens", remaining,
  "cycleAllocation", remaining,
  "preHoldAllocation", preHoldAllocation,
  "cycleTierMax", tierMax,
  "cycleStartedAt", cycleStartedAt,
  "refilledAt", nowMs,
  "billingTransitionType", "payment_failed",
  "billingTransitionAtMs", transitionAtMs,
  "billingSubscriptionId", subscriptionId,
  "billingInvoiceId", invoiceId
)
redis.call("PERSIST", bucketKey)
return {1, remaining, allocation}
`;

const APPLY_PAID_BUCKET_RESET_SCRIPT = `
local bucketKey = KEYS[1]
local remaining = tonumber(ARGV[1])
local allocation = tonumber(ARGV[2])
local tierMax = tonumber(ARGV[3])
local cycleStartedAt = tonumber(ARGV[4])
local refilledAt = tonumber(ARGV[5])
local expireSeconds = tonumber(ARGV[6])
local transitionAtMs = tonumber(ARGV[7])
local subscriptionId = ARGV[8]
local invoiceId = ARGV[9]
local periodEndMs = tonumber(ARGV[10])

local existingTransitionType = redis.call("HGET", bucketKey, "billingTransitionType")
local existingTransitionAtMs = tonumber(redis.call("HGET", bucketKey, "billingTransitionAtMs"))
local existingSubscriptionId = redis.call("HGET", bucketKey, "billingSubscriptionId")
local existingInvoiceId = redis.call("HGET", bucketKey, "billingInvoiceId")

if existingTransitionType == "paid"
  and existingSubscriptionId == subscriptionId
  and existingInvoiceId == invoiceId then
  if periodEndMs > 0 then
    redis.call("HSET", bucketKey, "billingPeriodEndMs", periodEndMs)
    redis.call("PERSIST", bucketKey)
  end
  return {2, 0, 0}
end

if existingTransitionAtMs and existingTransitionAtMs > transitionAtMs then
  return {0, 0, 0}
end
if existingTransitionAtMs
  and existingTransitionAtMs == transitionAtMs
  and existingTransitionType ~= "payment_failed" then
  return {0, 0, 0}
end

local recoveredFromPaymentFailure = existingTransitionType == "payment_failed"
  and existingSubscriptionId == subscriptionId
  and existingInvoiceId == invoiceId

redis.call("DEL", bucketKey)
redis.call(
  "HSET",
  bucketKey,
  "tokens", remaining,
  "cycleAllocation", allocation,
  "cycleTierMax", tierMax,
  "cycleStartedAt", cycleStartedAt,
  "refilledAt", refilledAt,
  "billingTransitionType", "paid",
  "billingTransitionAtMs", transitionAtMs,
  "billingSubscriptionId", subscriptionId,
  "billingInvoiceId", invoiceId
)
if periodEndMs > 0 then
  redis.call("HSET", bucketKey, "billingPeriodEndMs", periodEndMs)
  redis.call("PERSIST", bucketKey)
else
  redis.call("EXPIRE", bucketKey, expireSeconds)
end
return {
  1,
  recoveredFromPaymentFailure and 1 or 0,
  recoveredFromPaymentFailure and existingTransitionAtMs or 0
}
`;

// Record the verified paid annual invoice as the bucket's latest paid
// transition, so APPLY_PAID_BUCKET_RESET_SCRIPT and
// FREEZE_DELINQUENT_BUCKET_SCRIPT reject older invoices and cannot install or
// restore a monthly deadline. Holds, another subscription, newer evidence and
// ties leave the bucket unchanged.
//
// - Missing bucket: create a marker-only hash. The paid limiter initializes it
//   exactly like a missing bucket; its TTL equals a fresh bucket's first one.
// - Timer-only bucket: add the marker, keeping balance and expiry.
// - Monthly deadline: remove only that deadline. The first timer refill uses
//   the bucket's own boundary. The deadline must equal the credited Stripe
//   period, or belong to a completed tier-change migration whose receipt
//   matches the invoice the credit reverses (KEYS[2]) and whose hash has
//   the proration fields with no conflicting billing transition.
//
// Current balance, allocation and spend are preserved; the annual allocation
// is scheduled for the first timer refill.
const RESTORE_ANNUAL_ALLOWANCE_SCHEDULE_SCRIPT = `
local bucketKey = KEYS[1]
local migrationReceiptKey = KEYS[2]
local subscriptionId = ARGV[1]
local invoiceId = ARGV[2]
local transitionAtMs = tonumber(ARGV[3])
local replacedPeriodEndMs = tonumber(ARGV[4])
local interval = tonumber(ARGV[5])
local nextAllocation = tonumber(ARGV[6])
local tierMax = tonumber(ARGV[7])
local defaultAllocation = tonumber(ARGV[8]) or tierMax

local function recordPaidTransition()
  redis.call(
    "HSET",
    bucketKey,
    "billingTransitionType", "paid",
    "billingTransitionAtMs", transitionAtMs,
    "billingSubscriptionId", subscriptionId,
    "billingInvoiceId", invoiceId
  )
end

if redis.call("EXISTS", bucketKey) == 0 then
  recordPaidTransition()
  redis.call("PEXPIRE", bucketKey, 2 * interval)
  return "recorded"
end

local periodEnd = tonumber(redis.call("HGET", bucketKey, "billingPeriodEndMs"))
local transitionType = redis.call("HGET", bucketKey, "billingTransitionType")
local existingSubscriptionId = redis.call("HGET", bucketKey, "billingSubscriptionId")
local existingInvoiceId = redis.call("HGET", bucketKey, "billingInvoiceId")
local existingTransitionAtMs = tonumber(redis.call("HGET", bucketKey, "billingTransitionAtMs"))

if not periodEnd
  and transitionType == "paid"
  and existingSubscriptionId == subscriptionId
  and existingInvoiceId == invoiceId then
  return "already_applied"
end
if transitionType == "payment_failed" then
  return "held"
end
if existingSubscriptionId and existingSubscriptionId ~= subscriptionId then
  return "other_subscription"
end
if existingTransitionAtMs and existingTransitionAtMs >= transitionAtMs then
  return "stale"
end

if not periodEnd then
  recordPaidTransition()
  redis.call("HSET", bucketKey, "nextCycleAllocation", nextAllocation)
  return "recorded"
end

if periodEnd ~= replacedPeriodEndMs then
  local startedAt = tonumber(redis.call("HGET", bucketKey, "cycleStartedAt"))
  local storedTierMax = tonumber(redis.call("HGET", bucketKey, "cycleTierMax"))
  local migrated = migrationReceiptKey
    and redis.call("EXISTS", migrationReceiptKey) == 1
    and not transitionType
    and not existingSubscriptionId
    and not existingInvoiceId
    and not existingTransitionAtMs
    and redis.call("HEXISTS", bucketKey, "tierChangeConsumedOffset") == 1
    and (storedTierMax == tierMax or storedTierMax == defaultAllocation)
    and startedAt
    and startedAt <= transitionAtMs
    and startedAt < periodEnd
  if not migrated then
    return "deadline_mismatch"
  end
end

redis.call("HDEL", bucketKey, "billingPeriodEndMs")
redis.call(
  "HSET",
  bucketKey,
  "refilledAt", periodEnd - interval,
  "nextCycleAllocation", nextAllocation
)
recordPaidTransition()
return "applied"
`;

export const getCycleExpireSeconds = (
  periodEndSeconds?: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): number => {
  if (
    !periodEndSeconds ||
    !Number.isFinite(periodEndSeconds) ||
    periodEndSeconds <= nowSeconds
  ) {
    return THIRTY_DAYS_SECONDS;
  }

  // Keep display metadata alive through 31-day billing periods and webhook lag.
  const oneDayBufferSeconds = 24 * 60 * 60;
  return Math.max(
    THIRTY_DAYS_SECONDS,
    Math.ceil(periodEndSeconds - nowSeconds + oneDayBufferSeconds),
  );
};

/**
 * Create rate limiter for a user (shared between agent and ask modes).
 * Single monthly bucket replacing the old session+weekly dual buckets.
 */
const createRateLimiter = (
  redis: ReturnType<typeof createRedisClient>,
  userId: string,
  subscription: SubscriptionTier,
) => {
  const { monthly: monthlyLimit } = getBudgetLimits(subscription);
  const maxMonthlyLimit = getMaxMonthlyCredits(subscription);

  return {
    monthlyLimit,
    maxMonthlyLimit,
    monthly: {
      limiter: {
        limit: (
          key: string,
          options?: { rate?: number; allowPartial?: boolean },
        ) =>
          limitPaidBucket(
            redis!,
            `usage:monthly:${key}`,
            monthlyLimit,
            options?.rate ?? 1,
            Date.now(),
            options?.allowPartial ?? false,
            maxMonthlyLimit,
          ),
      },
      key: `${userId}:${subscription}`,
    },
  };
};

const getContinueWithCreditsHint = (subscription: SubscriptionTier): string => {
  if (subscription === "team")
    return "Ask your team admin to add team extra usage credits to keep going now.";
  const upgradeHint =
    subscription === "pro"
      ? " or upgrade to Pro+ or Ultra for higher limits"
      : subscription === "pro-plus"
        ? " or upgrade to Ultra for higher limits"
        : "";
  return `To keep going now, add extra usage credits in Settings${upgradeHint}.`;
};

const getPaidLimitMetadata = (
  subscription: SubscriptionTier,
  extraUsageConfig: ExtraUsageConfig | undefined,
  reset: number,
  capReason: LimitCapReason,
  extra: Record<string, unknown> = {},
) => ({
  resetTimestamp: reset,
  subscription,
  capReason,
  extraUsageEnabled: extraUsageConfig?.enabled ?? false,
  extraUsageHasBalance: extraUsageConfig?.hasBalance ?? false,
  extraUsageAutoReloadEnabled: extraUsageConfig?.autoReloadEnabled ?? false,
  ...(extraUsageConfig?.balanceDollars !== undefined && {
    extraUsageBalanceDollars: extraUsageConfig.balanceDollars,
  }),
  ...(extraUsageConfig?.monthlyCapDollars !== undefined && {
    extraUsageMonthlyCapDollars: extraUsageConfig.monthlyCapDollars,
  }),
  ...(extraUsageConfig?.monthlySpentDollars !== undefined && {
    extraUsageMonthlySpentDollars: extraUsageConfig.monthlySpentDollars,
  }),
  ...(extraUsageConfig?.monthlyRemainingDollars !== undefined && {
    extraUsageMonthlyRemainingDollars: extraUsageConfig.monthlyRemainingDollars,
  }),
  ...getLimitPressureContext({ subscription, capReason }),
  ...extra,
});

const createMonthlyLimitError = (
  subscription: SubscriptionTier,
  extraUsageConfig: ExtraUsageConfig | undefined,
  reset: number,
  extra?: Record<string, unknown>,
) =>
  new ChatSDKError(
    "rate_limit:chat",
    `You've hit your monthly usage limit.\n\nYour limit resets ${formatTimeRemaining(new Date(reset))}. ${getContinueWithCreditsHint(subscription)}`,
    getPaidLimitMetadata(
      subscription,
      extraUsageConfig,
      reset,
      "monthly_exhausted",
      extra,
    ),
  );

/** Whether admission tries to charge Extra Usage for what the plan can't cover. */
const wouldChargeExtraUsage = (
  extraUsageConfig: ExtraUsageConfig | undefined,
): boolean =>
  Boolean(
    extraUsageConfig?.enabled &&
    (extraUsageConfig.hasBalance || extraUsageConfig.autoReloadEnabled),
  );

/**
 * Check rate limit using token bucket and deduct estimated input cost upfront.
 * Used for all paid users (Pro, Pro+, Ultra, Team) in both agent and ask modes.
 * Supports extra usage charging when limit is exceeded.
 */
export const checkTokenBucketLimit = async (
  userId: string,
  subscription: SubscriptionTier,
  estimatedInputTokens: number = 0,
  extraUsageConfig?: ExtraUsageConfig,
  modelName?: string,
  organizationId?: string,
): Promise<RateLimitInfo> => {
  const redis = createRedisClient();

  if (!redis) {
    if (process.env.NODE_ENV === "production") {
      throwRateLimitServiceNotConfigured();
    }

    // Skip rate limiting if Redis is not configured in local dev/test.
    const { monthly } = getBudgetLimits(subscription);
    return {
      remaining: monthly,
      resetTime: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      limit: monthly,
      rateLimitSkipped: true,
    };
  }

  let admissionOperationId: string | undefined;
  try {
    // For team users: detect new bucket so we can apply seat debt after creation
    if (subscription === "team" && !organizationId) {
      console.warn(
        `[checkTokenBucketLimit] Team user ${userId} missing organizationId — seat debt enforcement skipped`,
      );
    }
    const isNewTeamBucket =
      subscription === "team" &&
      organizationId &&
      !(await redis.exists(getMonthlyBucketKey(userId, "team")));

    const { monthly, monthlyLimit, maxMonthlyLimit } = createRateLimiter(
      redis,
      userId,
      subscription,
    );

    if (subscription === "free" || monthlyLimit === 0) {
      throw new ChatSDKError(
        "rate_limit:chat",
        "Cloud sandbox is not available on the free tier. Use a local sandbox or upgrade to Pro.",
      );
    }

    const estimatedCost = calculatePreflightInputCost(
      estimatedInputTokens,
      modelName,
    );

    const continueWithCreditsHint = getContinueWithCreditsHint(subscription);
    const emptyCreditsHint =
      subscription === "team"
        ? "your team's extra usage balance is empty"
        : "your extra usage balance is empty";
    const limitMetadata = (
      reset: number,
      capReason: LimitCapReason,
      extra?: Record<string, unknown>,
    ) =>
      getPaidLimitMetadata(
        subscription,
        extraUsageConfig,
        reset,
        capReason,
        extra,
      );
    const monthlyLimitError = (reset: number) =>
      createMonthlyLimitError(
        subscription,
        extraUsageConfig,
        reset,
        admissionOperationId
          ? { extraUsageAdmissionOperationId: admissionOperationId }
          : undefined,
      );

    let effectiveMonthlyLimit = monthlyLimit;

    // Helper to build RateLimitInfo from a limiter result
    const buildResult = (
      result: {
        remaining: number;
        reset: number;
        includedUsageDebit?: IncludedUsageDebit;
      },
      pointsDeducted: number,
      extraUsagePointsDeducted?: number,
      extraUsageAdmissionOperationId?: string,
    ): RateLimitInfo => ({
      remaining: result.remaining,
      resetTime: new Date(result.reset),
      limit: effectiveMonthlyLimit,
      monthly: {
        remaining: result.remaining,
        limit: effectiveMonthlyLimit,
        resetTime: new Date(result.reset),
      },
      pointsDeducted,
      ...(result.includedUsageDebit && {
        includedUsageDebit: result.includedUsageDebit,
      }),
      ...(extraUsageAdmissionOperationId && { extraUsageAdmissionOperationId }),
      ...(extraUsagePointsDeducted !== undefined && {
        extraUsagePointsDeducted,
      }),
      ...(extraUsageAdmissionOperationId &&
        extraUsagePointsDeducted && {
          extraUsageDebits: [
            {
              operationId: extraUsageAdmissionOperationId,
              remainingPoints: extraUsagePointsDeducted,
            },
          ],
        }),
    });

    // Initialize a new seat and transfer its debt in one transaction before
    // another request can observe and spend an undebited allowance.
    if (isNewTeamBucket) {
      await applyTeamSeatDebt(userId, organizationId!);
    }

    // Step 1: Attempt direct atomic debit in one Redis Lua round-trip.
    // PAID_BUCKET_LIMIT_SCRIPT clamps cycleAllocation/tokens up to maxMonthlyLimit,
    // rejects without deducting when debit > tokens, and returns the effective limit.
    // Models excluded from the plan allowance (chargeAllUsage) peek with rate: 0.
    const monthlyCheck = await monthly.limiter.limit(monthly.key, {
      rate: extraUsageConfig?.chargeAllUsage ? 0 : estimatedCost,
    });

    if (
      typeof monthlyCheck.limit === "number" &&
      Number.isFinite(monthlyCheck.limit) &&
      monthlyCheck.limit >= 0
    ) {
      effectiveMonthlyLimit = Math.min(maxMonthlyLimit, monthlyCheck.limit);
    }

    // Happy path (and zero-cost capacity checks): single Redis round-trip.
    if (
      monthlyCheck.success &&
      (!extraUsageConfig?.chargeAllUsage || estimatedCost === 0)
    ) {
      return buildResult(monthlyCheck, estimatedCost);
    }

    // Step 2: Insufficient plan capacity (or chargeAllUsage): try Extra Usage.
    // Because PAID_BUCKET_LIMIT_SCRIPT does not deduct on a rejected attempt,
    // monthlyCheck.remaining holds the exact unspent balance.
    const shortfall = extraUsageConfig?.chargeAllUsage
      ? estimatedCost
      : Math.max(0, estimatedCost - monthlyCheck.remaining);
    const extraUsageShortfall = includedPointsToExtraUsagePoints(shortfall);

    // If we're over limit, try extra usage (prepaid balance)
    if (extraUsageShortfall > 0) {
      if (wouldChargeExtraUsage(extraUsageConfig)) {
        // Team users draw from the org's shared pool with per-member caps;
        // everyone else hits their personal balance.
        const isTeamPool = subscription === "team" && !!organizationId;
        admissionOperationId = crypto.randomUUID();
        const deductResult = isTeamPool
          ? await deductFromTeamBalance(
              organizationId!,
              userId,
              extraUsageShortfall,
              undefined,
              admissionOperationId,
            )
          : await deductFromBalance(
              userId,
              extraUsageShortfall,
              undefined,
              admissionOperationId,
            );

        if (deductResult.success) {
          // Extra usage covered the shortfall. Deduct only what subscription contributed.
          const bucketDeduct = estimatedCost - shortfall;

          // An exhausted bucket reports success: false even for the zero-rate
          // peek above. When Extra Usage covers the whole request there is no
          // subscription debit to validate, so that failed peek must not block
          // an otherwise successful paid request.
          if (bucketDeduct <= 0) {
            return buildResult(
              monthlyCheck,
              0,
              extraUsageShortfall,
              admissionOperationId,
            );
          }

          const monthlyResult = await monthly.limiter.limit(monthly.key, {
            rate: bucketDeduct,
          });

          if (!monthlyResult.success) {
            try {
              await refundExtraUsage(
                userId,
                subscription,
                extraUsageShortfall,
                organizationId,
                [
                  {
                    operationId: admissionOperationId,
                    remainingPoints: extraUsageShortfall,
                  },
                ],
              );
            } catch (refundError) {
              console.error(
                "[checkTokenBucketLimit] Failed to refund extra usage after bucket debit failed:",
                refundError,
              );
            }
            throw monthlyLimitError(monthlyResult.reset);
          }

          return buildResult(
            monthlyResult,
            bucketDeduct,
            extraUsageShortfall,
            admissionOperationId,
          );
        }

        // Deduction failed - check why
        if (deductResult.insufficientFunds) {
          const resetTime = formatTimeRemaining(new Date(monthlyCheck.reset));

          // Team-pool specific: admin disabled this member's pool access.
          if (deductResult.memberDisabled) {
            const msg = `Your team admin has paused your access to team extra usage. Ask them to re-enable it to continue beyond your subscription limit.`;
            throw new ChatSDKError(
              "rate_limit:chat",
              msg,
              limitMetadata(monthlyCheck.reset, "team_member_disabled"),
            );
          }

          // Team-pool specific: admin disabled the pool entirely.
          if (deductResult.poolDisabled) {
            const msg = `Your team's extra usage pool is disabled.\n\nYour subscription limit resets ${resetTime}. Ask your team admin to enable team extra usage to continue.`;
            throw new ChatSDKError(
              "rate_limit:chat",
              msg,
              limitMetadata(monthlyCheck.reset, "team_pool_disabled"),
            );
          }

          // Team-pool specific: this member hit their per-member monthly cap.
          if (deductResult.memberCapExceeded) {
            const msg = `You've hit your team-set monthly spending limit.\n\nYour limit resets ${resetTime}. Ask your team admin to raise your limit to continue.`;
            throw new ChatSDKError(
              "rate_limit:chat",
              msg,
              limitMetadata(monthlyCheck.reset, "team_member_cap"),
            );
          }

          if (deductResult.monthlyCapExceeded) {
            const msg = `You've hit your monthly extra usage spending limit.\n\nYour limit resets ${resetTime}. To keep going now, increase your spending limit in Settings.`;
            throw new ChatSDKError(
              "rate_limit:chat",
              msg,
              limitMetadata(monthlyCheck.reset, "extra_usage_cap"),
            );
          }

          // If we tried auto-reload and Stripe declined the card, give the
          // user a precise message naming the decline reason instead of the
          // generic "balance is empty" copy. Checked AFTER the cap branches
          // so capped users still see the cap message (deductPoints returns
          // insufficientFunds: true alongside the cap flags).
          if (
            deductResult.autoReloadTriggered &&
            deductResult.autoReloadResult &&
            deductResult.autoReloadResult.success === false
          ) {
            const reason =
              deductResult.autoReloadResult.reason ?? "payment_failed";
            // Suspended customers (flagged by the fraud webhook) short-circuit
            // before any charge attempt. Render the suspension message instead
            // of the "update your payment method" copy — they can't fix it.
            const msg =
              reason === "customer_blocked"
                ? getSuspensionMessage(null)
                : `Auto-reload couldn't charge your card (${reason}). Update your payment method in Settings, then try again.`;
            throw new ChatSDKError("rate_limit:chat", msg, {
              ...limitMetadata(monthlyCheck.reset, "auto_reload_failed", {
                autoReloadFailed: true,
                autoReloadFailureReason: reason,
              }),
            });
          }

          const msg = `You've hit your usage limit and ${emptyCreditsHint}.\n\nYour limit resets ${resetTime}. ${continueWithCreditsHint}`;
          throw new ChatSDKError(
            "rate_limit:chat",
            msg,
            limitMetadata(monthlyCheck.reset, "monthly_exhausted"),
          );
        }

        // Deduction failed for a service reason (not insufficient funds) —
        // tell the user to retry instead of a misleading "add credits" message.
        throw new ChatSDKError(
          "rate_limit:chat",
          "Extra usage billing is temporarily unavailable. Please try again in a few moments.",
          limitMetadata(monthlyCheck.reset, "billing_unavailable"),
        );
      }

      // No extra usage enabled - throw standard rate limit error
      throw monthlyLimitError(monthlyCheck.reset);
    }

    // Direct debit was rejected without an extra-usage shortfall.
    throw monthlyLimitError(monthlyCheck.reset);
  } catch (error) {
    if (error instanceof ChatSDKError) {
      if (admissionOperationId) {
        error.metadata = {
          ...error.metadata,
          extraUsageAdmissionOperationId: admissionOperationId,
        };
      }
      throw error;
    }
    throw new ChatSDKError(
      "rate_limit:chat",
      `Rate limiting service unavailable: ${error instanceof Error ? error.message : "Unknown error"}`,
      admissionOperationId
        ? { extraUsageAdmissionOperationId: admissionOperationId }
        : undefined,
    );
  }
};

/**
 * The refusal `checkTokenBucketLimit` is certain to give any request on an
 * empty plan, found without debiting anything. Undefined whenever the answer
 * depends on more than the plan: any allowance is left, or Extra Usage would be
 * tried first and can succeed or fail for its own reasons.
 */
export const findExhaustedPlanError = async (
  userId: string,
  subscription: SubscriptionTier,
  extraUsageConfig?: ExtraUsageConfig,
  organizationId?: string,
): Promise<ChatSDKError | undefined> => {
  if (wouldChargeExtraUsage(extraUsageConfig)) return undefined;
  const plan = await checkTokenBucketLimit(
    userId,
    subscription,
    0,
    extraUsageConfig,
    undefined,
    organizationId,
  );
  return plan.remaining > 0
    ? undefined
    : createMonthlyLimitError(
        subscription,
        extraUsageConfig,
        plan.resetTime.getTime(),
      );
};

/**
 * Deduct an already-computed usage delta. Used for selective mid-run Agent
 * settlement after a provider step has reported actual usage.
 */
export const deductUsageDelta = async (
  userId: string,
  subscription: SubscriptionTier,
  additionalCostPoints: number,
  extraUsageConfig?: ExtraUsageConfig,
  organizationId?: string,
  usageSettlementId?: string,
  settlementSequence?: number,
): Promise<UsageDeductionResult> => {
  const redis = createRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return emptyUsageDeductionResult();
    }
    throwRateLimitServiceNotConfigured();
  }

  try {
    const { monthly, monthlyLimit } = createRateLimiter(
      redis,
      userId,
      subscription,
    );
    if (monthlyLimit === 0) return emptyUsageDeductionResult();

    return deductAdditionalUsagePoints({
      monthly,
      userId,
      subscription,
      additionalCostPoints,
      extraUsageConfig,
      organizationId,
      usageSettlementId,
      settlementOperationId:
        usageSettlementId && settlementSequence !== undefined
          ? `wallet-v1:${usageSettlementId}:step:${settlementSequence}`
          : undefined,
    });
  } catch (error) {
    console.error("Failed to deduct usage delta:", error);
    return {
      ...emptyUsageDeductionResult(),
      uncoveredPoints: nonNegativePoints(additionalCostPoints),
      usageDeductionFailed: nonNegativePoints(additionalCostPoints) > 0,
      usageDeductionFailureReason: "deduction_failed",
    };
  }
};

/**
 * Deduct additional cost after processing (output + any input difference).
 * If extra usage was used for input (bucket at 0), also deducts output from extra usage.
 * If we over-estimated input cost, refunds the difference back to the bucket.
 *
 * @param resolvedCostDollars - If provided, uses the UsageTracker's resolved
 *   provider or hybrid total instead of recalculating aggregate tokens with one
 *   model. This includes model + sandbox + tool costs.
 * @param nonModelCostDollars - Sandbox session and tool costs (always accurate). When resolvedCostDollars
 *   is undefined (non-clean streams), this is added on top of token-based model cost.
 */
export const deductUsage = async (
  userId: string,
  subscription: SubscriptionTier,
  estimatedInputTokens: number,
  actualInputTokens: number,
  actualOutputTokens: number,
  extraUsageConfig?: ExtraUsageConfig,
  resolvedCostDollars?: number,
  modelName?: string,
  nonModelCostDollars: number = 0,
  organizationId?: string,
  initialDeduction?: Pick<
    RateLimitInfo,
    | "pointsDeducted"
    | "includedUsageDebit"
    | "extraUsagePointsDeducted"
    | "extraUsageDebits"
  > & { usageDeductionOutcomeUnknown?: boolean },
  actualModelName?: string,
  usageSettlementId?: string,
): Promise<UsageDeductionResult> => {
  const redis = createRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return emptyUsageDeductionResult();
    }
    throwRateLimitServiceNotConfigured();
  }

  let lastKnownDeductionResult = emptyUsageDeductionResult();
  let actualCostPoints = 0;

  const withFinalCoverage = (
    result: UsageDeductionResult,
    failureReason?: UsageDeductionResult["usageDeductionFailureReason"],
  ): UsageDeductionResult => {
    const coveredPoints =
      result.includedPointsDeducted +
      extraUsagePointsToIncludedPoints(result.extraUsagePointsDeducted);
    const uncoveredPoints = Math.max(
      0,
      Math.ceil(actualCostPoints - coveredPoints),
    );
    return {
      ...result,
      uncoveredPoints,
      usageDeductionFailed: uncoveredPoints > 0 || !!failureReason,
      ...(failureReason && { usageDeductionFailureReason: failureReason }),
    };
  };

  try {
    const { monthly, monthlyLimit } = createRateLimiter(
      redis,
      userId,
      subscription,
    );
    if (monthlyLimit === 0) return emptyUsageDeductionResult();

    // Calculate estimated input cost (already deducted upfront)
    const estimatedInputCost = calculatePreflightInputCost(
      estimatedInputTokens,
      modelName,
    );
    const initialIncludedPoints = nonNegativePoints(
      initialDeduction?.pointsDeducted ?? estimatedInputCost,
    );
    const initialExtraUsagePoints = nonNegativePoints(
      initialDeduction?.extraUsagePointsDeducted,
    );
    let includedUsageDebit = initialDeduction?.includedUsageDebit;
    let extraUsageDebits = initialDeduction?.extraUsageDebits;
    const buildDeductionResult = (
      includedDeltaPoints: number = 0,
      extraUsageDeltaPoints: number = 0,
      includedRefundPoints: number = 0,
      extraUsageRefundPoints: number = 0,
    ): UsageDeductionResult => ({
      includedPointsDeducted: Math.max(
        0,
        initialIncludedPoints +
          nonNegativePoints(includedDeltaPoints) -
          nonNegativePoints(includedRefundPoints),
      ),
      extraUsagePointsDeducted: Math.max(
        0,
        initialExtraUsagePoints +
          nonNegativePoints(extraUsageDeltaPoints) -
          nonNegativePoints(extraUsageRefundPoints),
      ),
      ...(includedUsageDebit && { includedUsageDebit }),
      ...(extraUsageDebits?.length && { extraUsageDebits }),
      uncoveredPoints: 0,
      usageDeductionFailed: false,
    });
    lastKnownDeductionResult = buildDeductionResult();

    // Calculate actual billable cost from the UsageTracker's resolved provider
    // or hybrid total. Legacy callers without a resolved total retain the
    // aggregate token fallback.
    if (
      resolvedCostDollars !== undefined &&
      Number.isFinite(resolvedCostDollars) &&
      resolvedCostDollars >= 0
    ) {
      actualCostPoints = billableCostDollarsToPoints(resolvedCostDollars);
    } else {
      const modelForActualCost = actualModelName ?? modelName;
      const actualInputCost = calculateTokenCost(
        actualInputTokens,
        "input",
        modelForActualCost,
      );
      const outputCost = calculateTokenCost(
        actualOutputTokens,
        "output",
        modelForActualCost,
        actualInputTokens,
      );
      const nonModelCostPoints =
        nonModelCostDollars > 0
          ? billableCostDollarsToPoints(nonModelCostDollars)
          : 0;
      actualCostPoints = actualInputCost + outputCost + nonModelCostPoints;
    }

    // A lost action response is not proof of no debit. Preserve acknowledged
    // totals without charging or refunding an unknown debit during finalization.
    if (initialDeduction?.usageDeductionOutcomeUnknown) {
      return withFinalCoverage(
        { ...lastKnownDeductionResult, usageDeductionOutcomeUnknown: true },
        "deduction_failed",
      );
    }

    const initialCoveredPoints =
      initialDeduction !== undefined
        ? initialIncludedPoints +
          extraUsagePointsToIncludedPoints(initialExtraUsagePoints)
        : estimatedInputCost;

    // Calculate the difference between what has already been deducted and actual cost
    const costDifference = actualCostPoints - initialCoveredPoints;

    // If we over-estimated (pre-deducted more than actual), refund the difference
    if (costDifference < 0) {
      const pointsToRefund = Math.abs(costDifference);
      const extraUsageRefundTarget = Math.min(
        initialExtraUsagePoints,
        Math.floor(pointsToRefund),
      );

      if (extraUsageRefundTarget > 0) {
        const refundResult = await refundExtraUsage(
          userId,
          subscription,
          extraUsageRefundTarget,
          organizationId,
          extraUsageDebits,
        );

        if (!refundResult.success) {
          return lastKnownDeductionResult;
        }

        extraUsageDebits = refundResult.remainingDebits;
        lastKnownDeductionResult = buildDeductionResult(
          0,
          0,
          0,
          extraUsageRefundTarget,
        );
      }

      const refundedExtraUsageCoverage = extraUsagePointsToIncludedPoints(
        extraUsageRefundTarget,
      );
      const includedRefundPoints = Math.min(
        Math.max(0, Math.floor(pointsToRefund - refundedExtraUsageCoverage)),
        initialIncludedPoints,
      );
      if (includedRefundPoints > 0) {
        const refunded = await refundBucketTokens(
          userId,
          subscription,
          includedRefundPoints,
          usageSettlementId
            ? `${usageSettlementId}:settlement-refund`
            : randomUUID(),
          includedUsageDebit,
        );
        if (refunded === null) {
          return withFinalCoverage(
            lastKnownDeductionResult,
            "deduction_failed",
          );
        }
        if (includedUsageDebit) {
          const remainingPoints =
            includedUsageDebit.remainingPoints - includedRefundPoints;
          includedUsageDebit =
            remainingPoints > 0
              ? { ...includedUsageDebit, remainingPoints }
              : undefined;
        }
        lastKnownDeductionResult = buildDeductionResult(
          0,
          0,
          includedRefundPoints,
          extraUsageRefundTarget,
        );
      }

      return lastKnownDeductionResult;
    }

    // If actual cost equals estimate, nothing more to do
    if (costDifference === 0)
      return withFinalCoverage(lastKnownDeductionResult);

    // Otherwise, we need to charge the additional cost.
    const deltaResult = await deductAdditionalUsagePoints({
      monthly,
      userId,
      subscription,
      additionalCostPoints: Math.ceil(costDifference),
      extraUsageConfig,
      organizationId,
      usageSettlementId,
      settlementOperationId: usageSettlementId
        ? `wallet-v1:${usageSettlementId}:final`
        : undefined,
    });
    includedUsageDebit = mergeIncludedDebits(
      includedUsageDebit,
      deltaResult.includedUsageDebit,
    );
    if (deltaResult.extraUsageDebits) {
      extraUsageDebits = [
        ...(extraUsageDebits ?? []),
        ...deltaResult.extraUsageDebits,
      ];
    }
    lastKnownDeductionResult = buildDeductionResult(
      deltaResult.includedPointsDeducted,
      deltaResult.extraUsagePointsDeducted,
    );
    if (deltaResult.usageDeductionOutcomeUnknown) {
      lastKnownDeductionResult.usageDeductionOutcomeUnknown = true;
    }
    return withFinalCoverage(
      lastKnownDeductionResult,
      deltaResult.usageDeductionFailureReason,
    );
  } catch (error) {
    console.error("Failed to deduct usage:", error);
    return withFinalCoverage(lastKnownDeductionResult, "deduction_failed");
  }
};

/**
 * Refund bucket tokens by adding capacity back to the monthly token bucket.
 * The token update and per-refund marker are written atomically so an
 * ambiguous network response can be retried without applying credit twice.
 */
const REFUND_BUCKET_TOKENS_SCRIPT = `
local bucketKey = KEYS[1]
local refundField = ARGV[1]
local pointsToRefund = tonumber(ARGV[2])
local defaultLimit = tonumber(ARGV[3])

local currentTokens = tonumber(redis.call("HGET", bucketKey, "tokens") or "0")
-- A closed allowance is settled without crediting the replacement bucket.
-- A missing owner cannot authorize a refund or recreate a removed bucket.
if not ARGV[4] or redis.call("HGET", bucketKey, "debitCycleId") ~= ARGV[4] then
  return {2, currentTokens}
end
local previouslyRestored = redis.call("HGET", bucketKey, refundField)
if previouslyRestored then
  return {0, currentTokens, tonumber(previouslyRestored)}
end

local cycleAllocation = tonumber(redis.call("HGET", bucketKey, "cycleAllocation"))
local refundCap = cycleAllocation or defaultLimit
-- A payment hold lowers the allocation to the remaining balance. The debit
-- still belongs to the paid cycle, so its refund may raise that held balance.
if redis.call("HGET", bucketKey, "billingTransitionType") == "payment_failed" then
  local preHoldAllocation = tonumber(redis.call("HGET", bucketKey, "preHoldAllocation"))
  refundCap = math.max(refundCap, preHoldAllocation or 0)
end
local nextTokens = math.min(currentTokens + pointsToRefund, refundCap)
local restored = math.max(0, nextTokens - currentTokens)
redis.call("HSET", bucketKey, "tokens", nextTokens, refundField, restored)
if cycleAllocation and nextTokens > cycleAllocation then
  redis.call("HSET", bucketKey, "cycleAllocation", nextTokens)
end
return {1, nextTokens, restored}
`;

const refundBucketTokens = async (
  userId: string,
  subscription: SubscriptionTier,
  pointsToRefund: number,
  refundId: string,
  debit?: IncludedUsageDebit,
): Promise<number | null> => {
  if (!debit) return 0;
  const refundable = Math.min(pointsToRefund, debit.remainingPoints);
  if (refundable <= 0) return 0;

  const redis = createRedisClient();
  if (!redis) return null;

  const { monthly: monthlyLimit } = getBudgetLimits(subscription);
  const monthlyKey = getMonthlyBucketKey(userId, subscription);

  try {
    const [outcome, , restored] = await redis.eval<
      (string | number)[],
      [number, number, number?]
    >(
      REFUND_BUCKET_TOKENS_SCRIPT,
      [monthlyKey],
      [`usage-refund:${refundId}`, refundable, monthlyLimit, debit.cycleId],
    );
    return outcome === 2 ? 0 : (restored ?? 0);
  } catch (error) {
    console.error("Failed to refund bucket tokens:", error);
    return null;
  }
};

/**
 * Initialize a paid allowance. Subscription invoice handlers use the
 * idempotent payment transition below rather than this administrative helper.
 */
export const resetRateLimitBuckets = async (
  userId: string,
  subscription: SubscriptionTier,
  periodEndSeconds?: number,
  cycleAllocationPoints?: number,
): Promise<void> => {
  await initProratedBucket(
    userId,
    subscription,
    1.0,
    0,
    periodEndSeconds,
    cycleAllocationPoints,
  );
};

/**
 * Freeze a past-due subscriber at the credits remaining when renewal failed.
 *
 * The transition is atomic and durable beyond the recovery window. Duplicate
 * failures preserve usage since the first hold, while failures older than a
 * recorded paid transition are ignored.
 */
export const freezeRateLimitBucketForDelinquency = async (
  userId: string,
  subscription: SubscriptionTier,
  transition: BillingCreditTransitionIdentity,
): Promise<DelinquencyCreditHoldResult> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const defaultAllocation = MONTHLY_CREDITS[subscription] ?? 0;
  const tierMax = getMaxMonthlyCredits(subscription);
  if (tierMax <= 0) {
    throw new Error(
      `Cannot freeze a delinquency bucket for tier "${subscription}"`,
    );
  }

  const nowMs = Date.now();
  const transitionAtMs =
    Number.isFinite(transition.occurredAtMs) && transition.occurredAtMs > 0
      ? Math.floor(transition.occurredAtMs)
      : nowMs;
  const [outcomeCode, remainingPoints, previousAllocationPoints] =
    await redis.eval<
      [number, number, number, number, string, string, number],
      [number, number, number]
    >(
      FREEZE_DELINQUENT_BUCKET_SCRIPT,
      [getMonthlyBucketKey(userId, subscription)],
      [
        tierMax,
        transitionAtMs,
        nowMs,
        BILLING_CREDIT_STATE_TTL_SECONDS,
        transition.subscriptionId,
        transition.invoiceId,
        defaultAllocation,
      ],
    );

  return {
    outcome:
      outcomeCode === 1
        ? "applied"
        : outcomeCode === 2
          ? "already_applied"
          : "stale",
    remainingPoints: finiteNonNegativePoints(remainingPoints) ?? 0,
    previousAllocationPoints:
      finiteNonNegativePoints(previousAllocationPoints) ?? 0,
  };
};

/**
 * Atomically replace the monthly bucket after a paid subscription invoice.
 *
 * A duplicate paid event cannot refill credits twice, and a paid event older
 * than a recorded failure cannot clear a newer delinquency hold.
 */
export const resetRateLimitBucketAfterPayment = async (
  userId: string,
  subscription: SubscriptionTier,
  transition: BillingCreditTransitionIdentity,
  periodEndSeconds?: number,
  cycleAllocationPoints?: number,
): Promise<PaidCreditResetResult> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const defaultAllocation = MONTHLY_CREDITS[subscription] ?? 0;
  const tierMax = getMaxMonthlyCredits(subscription);
  if (tierMax <= 0) {
    throw new Error(`Cannot reset a paid bucket for tier "${subscription}"`);
  }

  const cycleAllocation = normalizeCycleAllocation(
    defaultAllocation,
    tierMax,
    cycleAllocationPoints,
  );
  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const refilledAt =
    periodEndSeconds &&
    Number.isFinite(periodEndSeconds) &&
    periodEndSeconds > nowSeconds
      ? (periodEndSeconds - THIRTY_DAYS_SECONDS) * 1000
      : nowMs;
  const transitionAtMs =
    Number.isFinite(transition.occurredAtMs) && transition.occurredAtMs > 0
      ? Math.floor(transition.occurredAtMs)
      : nowMs;
  const [outcomeCode, recoveredCode, paymentFailureAtMsRaw] = await redis.eval<
    [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      string,
      string,
      number,
    ],
    [number, number, number]
  >(
    APPLY_PAID_BUCKET_RESET_SCRIPT,
    [getMonthlyBucketKey(userId, subscription)],
    [
      cycleAllocation,
      cycleAllocation,
      tierMax,
      nowMs,
      refilledAt,
      getCycleExpireSeconds(periodEndSeconds, nowSeconds),
      transitionAtMs,
      transition.subscriptionId,
      transition.invoiceId,
      periodEndSeconds &&
      Number.isFinite(periodEndSeconds) &&
      periodEndSeconds > 0
        ? periodEndSeconds * 1000
        : 0,
    ],
  );

  return {
    outcome:
      outcomeCode === 1
        ? "applied"
        : outcomeCode === 2
          ? "already_applied"
          : "stale",
    recoveredFromPaymentFailure: recoveredCode === 1,
    ...(recoveredCode === 1 &&
      typeof paymentFailureAtMsRaw === "number" &&
      Number.isFinite(paymentFailureAtMsRaw) &&
      paymentFailureAtMsRaw > 0 && {
        paymentFailureAtMs: paymentFailureAtMsRaw,
      }),
  };
};

export type AnnualAllowanceScheduleOutcome =
  | "applied"
  | "recorded"
  | "already_applied"
  | "held"
  | "other_subscription"
  | "stale"
  | "deadline_mismatch";

const ANNUAL_ALLOWANCE_SCHEDULE_OUTCOMES = new Set<string>([
  "applied",
  "recorded",
  "already_applied",
  "held",
  "other_subscription",
  "stale",
  "deadline_mismatch",
]);

/**
 * Move a same-tier monthly bucket onto the annual 30-day refill schedule after
 * a paid monthly-to-annual change, and record that invoice so older monthly
 * invoices cannot install a deadline afterwards. Current usage and cap are
 * preserved; the annual allocation takes effect at the first timer refill.
 * "applied" and "recorded" change the bucket; other outcomes leave it as is.
 */
export const restoreAnnualAllowanceSchedule = async (
  userId: string,
  subscription: SubscriptionTier,
  transition: BillingCreditTransitionIdentity & {
    replacedPeriodEndMs: number;
    /** Invoice whose debit the signed credit reverses, when Stripe names it. */
    creditedInvoiceId?: string;
    /** Price-specific annual allowance; defaults to the tier allowance. */
    cycleAllocationPoints?: number;
  },
): Promise<AnnualAllowanceScheduleOutcome> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const defaultAllocation = MONTHLY_CREDITS[subscription] ?? 0;
  const tierMax = getMaxMonthlyCredits(subscription);
  if (tierMax <= 0) {
    throw new Error(
      `Cannot restore an annual allowance for tier "${subscription}"`,
    );
  }
  const { occurredAtMs, replacedPeriodEndMs, creditedInvoiceId } = transition;
  if (
    !Number.isSafeInteger(replacedPeriodEndMs) ||
    replacedPeriodEndMs <= 0 ||
    !Number.isFinite(occurredAtMs) ||
    occurredAtMs <= 0
  ) {
    throw new Error("Invalid annual allowance transition");
  }

  const outcome = await redis.eval<
    [string, string, number, number, number, number, number, number],
    string
  >(
    RESTORE_ANNUAL_ALLOWANCE_SCHEDULE_SCRIPT,
    [
      getMonthlyBucketKey(userId, subscription),
      // A completed tier change records its receipt under the paid invoice.
      ...(creditedInvoiceId
        ? [
            tierChangeCompletedKey(
              tierChangeStashKey(userId, creditedInvoiceId),
            ),
          ]
        : []),
    ],
    [
      transition.subscriptionId,
      transition.invoiceId,
      Math.floor(occurredAtMs),
      replacedPeriodEndMs,
      THIRTY_DAYS_SECONDS * 1000,
      normalizeCycleAllocation(
        defaultAllocation,
        tierMax,
        transition.cycleAllocationPoints,
      ),
      tierMax,
      defaultAllocation,
    ],
  );
  if (!ANNUAL_ALLOWANCE_SCHEDULE_OUTCOMES.has(outcome)) {
    throw new Error("Unexpected annual allowance transition result");
  }
  return outcome as AnnualAllowanceScheduleOutcome;
};

export type CycleAllocationCapResult = {
  created: boolean;
  previousAllocation: number;
  previousRemaining: number;
  targetAllocation: number;
  targetRemaining: number;
  pointsRemoved: number;
};

/**
 * Lower an existing cycle allocation without restoring already-consumed usage.
 * Used by one-time billing migrations; safe to rerun.
 */
export const capCurrentCycleAllocation = async (
  userId: string,
  subscription: SubscriptionTier,
  requestedAllocation: number,
  periodEndSeconds?: number,
): Promise<CycleAllocationCapResult> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const { monthly: defaultAllocation } = getBudgetLimits(subscription);
  const tierMax = getMaxMonthlyCredits(subscription);
  if (tierMax <= 0) {
    throw new Error(`Cannot set a cycle allocation for tier "${subscription}"`);
  }

  const requestedTargetAllocation = normalizeCycleAllocation(
    defaultAllocation,
    tierMax,
    requestedAllocation,
  );
  const monthlyKey = getMonthlyBucketKey(userId, subscription);
  const keyExists = Boolean(await redis.exists(monthlyKey));

  if (!keyExists) {
    await initProratedBucket(
      userId,
      subscription,
      1.0,
      0,
      periodEndSeconds,
      requestedTargetAllocation,
    );
    const createdAllocation = await getStoredCycleAllocation(
      redis,
      monthlyKey,
      tierMax,
    );
    if (createdAllocation !== requestedTargetAllocation) {
      throw new Error(
        `Failed to initialize the current cycle for user ${userId}`,
      );
    }
    if (!periodEndSeconds) {
      await redis.expire(monthlyKey, getCycleExpireSeconds());
    }
    return {
      created: true,
      previousAllocation: defaultAllocation,
      previousRemaining: defaultAllocation,
      targetAllocation: requestedTargetAllocation,
      targetRemaining: requestedTargetAllocation,
      pointsRemoved: 0,
    };
  }

  const { monthly } = createRateLimiter(redis, userId, subscription);
  await monthly.limiter.limit(monthly.key, { rate: 0 });
  const nowSeconds = Math.floor(Date.now() / 1000);
  const targetRefilledAt =
    periodEndSeconds &&
    Number.isFinite(periodEndSeconds) &&
    periodEndSeconds > nowSeconds
      ? (periodEndSeconds - THIRTY_DAYS_SECONDS) * 1000
      : -1;
  const [
    previousAllocation,
    previousRemaining,
    targetAllocation,
    targetRemaining,
    pointsRemoved,
  ] = await redis.eval<
    [number, number, number, number],
    [number, number, number, number, number]
  >(
    CAP_CYCLE_ALLOCATION_SCRIPT,
    [monthlyKey],
    [requestedTargetAllocation, tierMax, targetRefilledAt, defaultAllocation],
  );
  if (!periodEndSeconds) {
    await redis.expire(
      monthlyKey,
      getCycleExpireSeconds(undefined, nowSeconds),
    );
  }

  return {
    created: false,
    previousAllocation,
    previousRemaining,
    targetAllocation,
    targetRemaining,
    pointsRemoved,
  };
};

/**
 * Remove account-scoped rate-limit state after deletion. Email-scoped quotas
 * survive until their normal expiry so deleting and recreating an account
 * cannot reset its free usage.
 * Best-effort: returns the number of deleted keys, never throws.
 */
export const deleteUserRateLimitKeys = async (
  userId: string,
  _freeQuotaSubject?: string,
): Promise<number> => {
  const redis = createRedisClient();
  if (!redis) return 0;

  try {
    const userKeys = (await scanRedisKeys(redis, `*${userId}*`)).filter((key) =>
      isUserRateLimitKey(key, userId),
    );
    // Identity-scoped quotas outlive account deletion until their own TTLs.
    // Recreating an account must not reset the allowance of the same email.
    const keys = Array.from(new Set(userKeys));
    if (keys.length === 0) return 0;
    await deleteRedisKeys(redis, keys);
    return keys.length;
  } catch (error) {
    console.error(
      `[deleteUserRateLimitKeys] Failed for user ${userId}:`,
      error,
    );
    return 0;
  }
};

// =============================================================================
// Tier-change proration
// =============================================================================

const TIER_CHANGE_STASH_TTL_SECONDS = 24 * 60 * 60;
const TIER_CHANGE_COMPLETED_TTL_SECONDS = 35 * 24 * 60 * 60;
const THIRTY_DAYS_MS = THIRTY_DAYS_SECONDS * 1000;

export type TierChangeIdentity = {
  subscriptionId: string;
  targetTier: SubscriptionTier;
  transitionId: string;
};

const tierChangeStashKey = (userId: string, transitionId: string) =>
  `upgrade:carryover:${userId}:${transitionId}`;
const tierChangeClaimKey = (stashKey: string) => `${stashKey}:claim`;
const tierChangeCompletedKey = (stashKey: string) => `${stashKey}:completed`;

export type TierChangeBucketState = {
  version: 3 | 4;
  oldTier: SubscriptionTier | null;
  oldPlanMax: number;
  targetTier: SubscriptionTier | null;
  subscriptionId: string | null;
  transitionId: string | null;
  remaining: number;
  cycleAllocation: number;
  consumedCredits: number;
  resetAtMs: number;
};

export type TierChangeCredits = {
  consumedCredits: number;
  incrementalCredits: number;
  cycleAllocation: number;
  remainingCredits: number;
};

export type AppliedTierChangeBucket = TierChangeCredits & {
  proratedRatio: number;
  resetAtMs: number;
};

const parseTierChangeBucketState = (
  raw: string | Record<string, unknown>,
): TierChangeBucketState => {
  const parsed =
    typeof raw === "string"
      ? (JSON.parse(raw) as Record<string, unknown>)
      : raw;
  const remaining = finiteNonNegativePoints(parsed.remaining) ?? 0;
  const legacyConsumed = finiteNonNegativePoints(parsed.consumed) ?? 0;
  const cycleAllocation =
    finiteNonNegativePoints(parsed.cycleAllocation) ??
    remaining + legacyConsumed;
  const consumedCredits = Math.max(
    cycleAllocation - Math.min(remaining, cycleAllocation),
    finiteNonNegativePoints(parsed.consumedCredits) ?? legacyConsumed,
  );
  // Version 3 stashes did not retain the old plan ceiling. Preserve their
  // previous calculation until their 24-hour TTL expires.
  const oldPlanMax =
    finiteNonNegativePoints(parsed.oldPlanMax) || cycleAllocation;
  const resetAtMs = finiteNonNegativePoints(parsed.resetAtMs) ?? 0;
  const oldTier =
    typeof parsed.oldTier === "string" && parsed.oldTier in MONTHLY_CREDITS
      ? (parsed.oldTier as SubscriptionTier)
      : null;
  const targetTier =
    typeof parsed.targetTier === "string" &&
    parsed.targetTier in MONTHLY_CREDITS
      ? (parsed.targetTier as SubscriptionTier)
      : null;
  const subscriptionId =
    typeof parsed.subscriptionId === "string" && parsed.subscriptionId
      ? parsed.subscriptionId
      : null;
  const transitionId =
    typeof parsed.transitionId === "string" && parsed.transitionId
      ? parsed.transitionId
      : null;

  return {
    version: parsed.version === 4 ? 4 : 3,
    oldTier,
    oldPlanMax,
    targetTier,
    subscriptionId,
    transitionId,
    remaining: Math.min(remaining, cycleAllocation),
    cycleAllocation,
    consumedCredits,
    resetAtMs,
  };
};

const STASH_TIER_CHANGE_BUCKET_SCRIPT = `
local bucketKey = KEYS[1]
local stashKey = KEYS[2]
local completedKey = KEYS[3]
local oldCycleMax = tonumber(ARGV[1])
local resetAtMs = tonumber(ARGV[2])
local oldTier = ARGV[3]
local ttlSeconds = tonumber(ARGV[4])
local subscriptionId = ARGV[5]
local targetTier = ARGV[6]
local transitionId = ARGV[7]
local oldDefaultAllocation = tonumber(ARGV[8]) or oldCycleMax
local oldTierMax = tonumber(ARGV[9]) or oldCycleMax
if oldTierMax < oldCycleMax then oldTierMax = oldCycleMax end

if redis.call("EXISTS", completedKey) == 1 then
  redis.call("DEL", bucketKey)
  return nil
end

local existing = redis.call("GET", stashKey)
if existing then
  redis.call("DEL", bucketKey)
  return existing
end

-- Legacy buckets without an explicit cycleAllocation were provisioned at the
-- fail-closed tier default ($25 for Pro), never at a higher price variant ($29).
-- An explicitly stored allocation (for example a $29 cycle held after a switch
-- to annual before its first refill) stays bounded by the tier ceiling so
-- already-consumed points are not under-counted.
local missingAllocation = math.min(oldCycleMax, oldDefaultAllocation)
local storedAllocation = tonumber(redis.call("HGET", bucketKey, "cycleAllocation"))
local allocation = storedAllocation
  and math.max(0, math.min(oldTierMax, storedAllocation))
  or math.max(0, missingAllocation)
local tokens = tonumber(redis.call("HGET", bucketKey, "tokens")) or allocation
local remaining = math.max(0, math.min(allocation, tokens))
local consumedOffset = tonumber(redis.call("HGET", bucketKey, "tierChangeConsumedOffset")) or 0
local state = cjson.encode({
  version = 4,
  oldTier = oldTier,
  oldPlanMax = oldCycleMax,
  targetTier = targetTier,
  subscriptionId = subscriptionId,
  transitionId = transitionId,
  remaining = remaining,
  cycleAllocation = allocation,
  consumedCredits = allocation - remaining + consumedOffset,
  resetAtMs = resetAtMs
})

redis.call("SET", stashKey, state, "EX", ttlSeconds)
redis.call("DEL", bucketKey)
return state
`;

const CLAIM_TIER_CHANGE_BUCKET_SCRIPT = `
local stashKey = KEYS[1]
local claimKey = KEYS[2]
local completedKey = KEYS[3]
local ttlSeconds = tonumber(ARGV[1])

if redis.call("EXISTS", completedKey) == 1 then
  return nil
end

local raw = redis.call("GET", claimKey)
if raw then return raw end

raw = redis.call("GET", stashKey)
if not raw then return nil end

redis.call("SET", claimKey, raw, "EX", ttlSeconds)
return raw
`;

const SET_MONTHLY_BUCKET_STATE_SCRIPT = `
local bucketKey = KEYS[1]
local remaining = tonumber(ARGV[1])
local allocation = tonumber(ARGV[2])
local tierMax = tonumber(ARGV[3])
local cycleStartedAt = tonumber(ARGV[4])
local refilledAt = tonumber(ARGV[5])
local expireSeconds = tonumber(ARGV[6])
local periodEndMs = tonumber(ARGV[7])

redis.call("DEL", bucketKey)
redis.call(
  "HSET",
  bucketKey,
  "tokens", remaining,
  "cycleAllocation", allocation,
  "cycleTierMax", tierMax,
  "cycleStartedAt", cycleStartedAt,
  "refilledAt", refilledAt
)
if periodEndMs > 0 then
  redis.call("HSET", bucketKey, "billingPeriodEndMs", periodEndMs)
  redis.call("PERSIST", bucketKey)
else
  redis.call("EXPIRE", bucketKey, expireSeconds)
end
return remaining
`;

const APPLY_TIER_CHANGE_BUCKET_SCRIPT = `
local bucketKey = KEYS[1]
local stashKey = KEYS[2]
local claimKey = KEYS[3]
local completedKey = KEYS[4]
local expectedClaim = ARGV[1]
local desiredRemaining = tonumber(ARGV[2])
local allocation = tonumber(ARGV[3])
local tierMax = tonumber(ARGV[4])
local cycleStartedAt = tonumber(ARGV[5])
local refilledAt = tonumber(ARGV[6])
local expireSeconds = tonumber(ARGV[7])
local completedTtlSeconds = tonumber(ARGV[8])
local periodEndMs = tonumber(ARGV[9])
local carriedConsumed = tonumber(ARGV[10])
local defaultAllocation = tonumber(ARGV[11]) or tierMax

if redis.call("GET", claimKey) ~= expectedClaim then
  return {0, 0}
end
if redis.call("GET", stashKey) ~= expectedClaim then
  return {0, 0}
end

-- A request can create the target-tier bucket in the short interval between
-- Stripe changing the entitlement and this migration. Preserve that usage.
local existingTokens = tonumber(redis.call("HGET", bucketKey, "tokens"))
local existingAllocation = redis.call("HGET", bucketKey, "cycleAllocation")
local remaining = desiredRemaining
local provisionalConsumed = 0
if existingTokens and not existingAllocation then
  provisionalConsumed = math.max(0, defaultAllocation - existingTokens)
  remaining = math.max(0, desiredRemaining - provisionalConsumed)
end
local consumedOffset = math.max(0, carriedConsumed + provisionalConsumed - (allocation - remaining))

redis.call("DEL", bucketKey)
redis.call(
  "HSET",
  bucketKey,
  "tokens", remaining,
  "cycleAllocation", allocation,
  "tierChangeConsumedOffset", consumedOffset,
  "cycleTierMax", tierMax,
  "cycleStartedAt", cycleStartedAt,
  "refilledAt", refilledAt
)
if periodEndMs > 0 then
  redis.call("HSET", bucketKey, "billingPeriodEndMs", periodEndMs)
  redis.call("PERSIST", bucketKey)
else
  redis.call("EXPIRE", bucketKey, expireSeconds)
end
redis.call("SET", completedKey, "1", "EX", completedTtlSeconds)
redis.call("DEL", stashKey, claimKey)
return {1, remaining}
`;

/**
 * Atomically preserve the authoritative old-cycle allocation and remaining
 * credits, then remove the old-tier bucket. Throws on storage failures so
 * Stripe retries the event instead of accepting a partially applied change.
 */
export const stashTierChangeBucketState = async (
  userId: string,
  oldTier: SubscriptionTier,
  options: {
    identity: TierChangeIdentity;
    oldCycleAllocationPoints?: number;
  },
): Promise<TierChangeBucketState | null> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const oldDefaultAllocation = MONTHLY_CREDITS[oldTier] ?? 0;
  const oldTierMax = getMaxMonthlyCredits(oldTier);
  if (oldTierMax <= 0) {
    throw new Error(`Cannot migrate a bucket from tier "${oldTier}"`);
  }
  const oldCycleMax = normalizeCycleAllocation(
    oldDefaultAllocation,
    oldTierMax,
    options.oldCycleAllocationPoints,
  );

  const { monthly } = createRateLimiter(redis, userId, oldTier);
  const snapshot = await monthly.limiter.limit(monthly.key, { rate: 0 });
  const resetAtMs =
    Number.isFinite(snapshot.reset) && snapshot.reset > Date.now()
      ? snapshot.reset
      : Date.now() + THIRTY_DAYS_MS;
  const stashKey = tierChangeStashKey(userId, options.identity.transitionId);
  const raw = await redis.eval<
    [number, number, string, number, string, string, string, number, number],
    string | null
  >(
    STASH_TIER_CHANGE_BUCKET_SCRIPT,
    [
      getMonthlyBucketKey(userId, oldTier),
      stashKey,
      tierChangeCompletedKey(stashKey),
    ],
    [
      oldCycleMax,
      resetAtMs,
      oldTier,
      TIER_CHANGE_STASH_TTL_SECONDS,
      options.identity.subscriptionId,
      options.identity.targetTier,
      options.identity.transitionId,
      oldDefaultAllocation,
      oldTierMax,
    ],
  );

  return raw ? parseTierChangeBucketState(raw) : null;
};

/**
 * Compute the new cycle from the old cycle, not from the whole new plan.
 * Upgrades add only the prorated difference between plan ceilings. Downgrades
 * cap the cycle immediately without restoring already-consumed credits.
 */
export const calculateTierChangeCredits = (
  newCycleMax: number,
  oldCycleAllocation: number,
  oldRemaining: number,
  proratedRatio: number,
  oldPlanMax = oldCycleAllocation,
  priorConsumedCredits = oldCycleAllocation - oldRemaining,
): TierChangeCredits => {
  const normalizedNewMax = Math.max(0, Math.round(newCycleMax));
  const normalizedOldAllocation = Math.max(0, Math.round(oldCycleAllocation));
  const normalizedOldPlanMax = Math.max(0, Math.round(oldPlanMax));
  const normalizedOldRemaining = Math.min(
    normalizedOldAllocation,
    Math.max(0, Math.round(oldRemaining)),
  );
  const normalizedRatio = Number.isFinite(proratedRatio)
    ? Math.max(0, Math.min(1, proratedRatio))
    : 0;
  const consumedCredits = Math.max(
    normalizedOldAllocation - normalizedOldRemaining,
    Number.isFinite(priorConsumedCredits)
      ? Math.max(0, Math.round(priorConsumedCredits))
      : 0,
  );
  const isUpgrade = normalizedNewMax >= normalizedOldPlanMax;
  const incrementalCredits = isUpgrade
    ? Math.floor((normalizedNewMax - normalizedOldPlanMax) * normalizedRatio)
    : 0;
  const cycleAllocation = isUpgrade
    ? normalizedOldAllocation + incrementalCredits
    : Math.min(normalizedOldAllocation, normalizedNewMax);

  return {
    consumedCredits,
    incrementalCredits,
    cycleAllocation,
    remainingCredits: Math.max(0, cycleAllocation - consumedCredits),
  };
};

const writeMonthlyBucketState = async (
  redis: RedisClient,
  userId: string,
  tier: SubscriptionTier,
  cycleAllocation: number,
  remainingCredits: number,
  periodEndSeconds?: number,
): Promise<void> => {
  const defaultAllocation = MONTHLY_CREDITS[tier] ?? 0;
  const tierMax = getMaxMonthlyCredits(tier);
  if (tierMax <= 0) {
    throw new Error(`Cannot initialize a bucket for tier "${tier}"`);
  }

  const normalizedAllocation = normalizeCycleAllocation(
    defaultAllocation,
    tierMax,
    cycleAllocation,
  );
  const normalizedRemaining = Math.min(
    normalizedAllocation,
    Math.max(0, Math.round(remainingCredits)),
  );
  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const refilledAt =
    periodEndSeconds &&
    Number.isFinite(periodEndSeconds) &&
    periodEndSeconds > nowSeconds
      ? (periodEndSeconds - THIRTY_DAYS_SECONDS) * 1000
      : nowMs;
  await redis.eval<
    [number, number, number, number, number, number, number],
    number
  >(
    SET_MONTHLY_BUCKET_STATE_SCRIPT,
    [getMonthlyBucketKey(userId, tier)],
    [
      normalizedRemaining,
      normalizedAllocation,
      tierMax,
      nowMs,
      refilledAt,
      getCycleExpireSeconds(periodEndSeconds, nowSeconds),
      periodEndSeconds &&
      Number.isFinite(periodEndSeconds) &&
      periodEndSeconds > 0
        ? periodEndSeconds * 1000
        : 0,
    ],
  );
};

/**
 * Claim and apply one stashed tier change. Missing state is a safe no-op: an
 * unrelated subscription-update invoice must never mint a fresh bucket.
 */
export const applyProratedTierChangeBucket = async (
  userId: string,
  newTier: SubscriptionTier,
  options: {
    identity: TierChangeIdentity;
    proratedRatio?: number;
    periodEndSeconds?: number;
    cycleAllocationPoints?: number;
  },
): Promise<AppliedTierChangeBucket | null> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const stashKey = tierChangeStashKey(userId, options.identity.transitionId);
  const claimKey = tierChangeClaimKey(stashKey);
  const completedKey = tierChangeCompletedKey(stashKey);
  const raw = await redis.eval<[number], string | null>(
    CLAIM_TIER_CHANGE_BUCKET_SCRIPT,
    [stashKey, claimKey, completedKey],
    [TIER_CHANGE_STASH_TTL_SECONDS],
  );
  if (!raw) return null;

  const state = parseTierChangeBucketState(raw);
  if (
    state.subscriptionId !== options.identity.subscriptionId ||
    state.targetTier !== newTier ||
    state.transitionId !== options.identity.transitionId
  ) {
    return null;
  }
  const nowMs = Date.now();
  const fallbackResetAtMs =
    options.periodEndSeconds && Number.isFinite(options.periodEndSeconds)
      ? options.periodEndSeconds * 1000
      : 0;
  const storedResetAtMs = state.resetAtMs || fallbackResetAtMs;
  // Never let a delayed proration webhook overwrite a newer renewal bucket.
  if (storedResetAtMs > 0 && storedResetAtMs <= nowMs) return null;

  const defaultAllocation = MONTHLY_CREDITS[newTier] ?? 0;
  const tierMax = getMaxMonthlyCredits(newTier);
  const newCycleMax = normalizeCycleAllocation(
    defaultAllocation,
    tierMax,
    options.cycleAllocationPoints,
  );
  const derivedRatio = Math.max(
    0,
    Math.min(1, (state.resetAtMs - nowMs) / THIRTY_DAYS_MS),
  );
  const proratedRatio =
    options.proratedRatio !== undefined
      ? Math.max(0, Math.min(1, options.proratedRatio))
      : derivedRatio;
  const credits = calculateTierChangeCredits(
    newCycleMax,
    state.cycleAllocation,
    state.remaining,
    proratedRatio,
    state.oldPlanMax,
    state.consumedCredits,
  );
  const periodEndSeconds =
    storedResetAtMs > nowMs ? Math.ceil(storedResetAtMs / 1000) : undefined;
  const refilledAt = periodEndSeconds
    ? (periodEndSeconds - THIRTY_DAYS_SECONDS) * 1000
    : nowMs;
  const [applied, appliedRemaining] = await redis.eval<
    [
      string,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ],
    [number, number]
  >(
    APPLY_TIER_CHANGE_BUCKET_SCRIPT,
    [getMonthlyBucketKey(userId, newTier), stashKey, claimKey, completedKey],
    [
      raw,
      credits.remainingCredits,
      credits.cycleAllocation,
      tierMax,
      nowMs,
      refilledAt,
      getCycleExpireSeconds(periodEndSeconds, Math.floor(nowMs / 1000)),
      TIER_CHANGE_COMPLETED_TTL_SECONDS,
      // Only monthly invoices supply this option. Preserve the stashed cycle's
      // deadline; annual tier changes must retain their timer-based refill.
      options.periodEndSeconds &&
      Number.isFinite(options.periodEndSeconds) &&
      options.periodEndSeconds > 0 &&
      periodEndSeconds
        ? periodEndSeconds * 1000
        : 0,
      credits.consumedCredits,
      defaultAllocation,
    ],
  );
  if (applied !== 1) return null;

  return {
    ...credits,
    remainingCredits: appliedRemaining,
    proratedRatio,
    resetAtMs: storedResetAtMs,
  };
};

/**
 * Initialize a prorated token bucket for a mid-cycle upgrade.
 * Writes the prorated allocation and remaining credits atomically.
 *
 * @param consumedCredits - Credits already consumed from the old tier this cycle.
 *   Deducted from the prorated allocation so users can't "double-dip".
 * @param periodEndSeconds - Optional Stripe `current_period_end` (unix seconds).
 *   When supplied, expiry of the paid allowance follows this deadline and
 *   requires a new paid invoice instead of an automatic 30-day refill.
 */
export const initProratedBucket = async (
  userId: string,
  newTier: SubscriptionTier,
  proratedRatio: number,
  consumedCredits: number = 0,
  periodEndSeconds?: number,
  cycleAllocationPoints?: number,
): Promise<void> => {
  const redis = createRedisClient();
  if (!redis) return;

  const defaultAllocation = MONTHLY_CREDITS[newTier] ?? 0;
  const newTierMax = getMaxMonthlyCredits(newTier);
  if (newTierMax === 0) return;

  const cycleMax = normalizeCycleAllocation(
    defaultAllocation,
    newTierMax,
    cycleAllocationPoints,
  );
  const normalizedRatio = Number.isFinite(proratedRatio)
    ? Math.max(0, Math.min(1, proratedRatio))
    : 0;
  const cycleAllocation = Math.floor(cycleMax * normalizedRatio);
  const totalCredits = Math.max(
    0,
    cycleAllocation - Math.max(0, Math.round(consumedCredits)),
  );

  try {
    await writeMonthlyBucketState(
      redis,
      userId,
      newTier,
      cycleAllocation,
      totalCredits,
      periodEndSeconds,
    );
  } catch (error) {
    console.error(`[initProratedBucket] Failed for user ${userId}:`, error);
  }
};

// =============================================================================
// Team Seat Rotation Protection
// =============================================================================

const TEAM_CREDITS = MONTHLY_CREDITS["team"] ?? 0;

/** Redis key for accumulated removed-member usage per org. */
const orgRemovedUsageKey = (orgId: string) => `team:removed_usage:${orgId}`;

/**
 * Redis hash with what each member used themselves, by user, to price the seat
 * they left. The counter above is the total the next new member inherits.
 */
const orgRemovedSeatsKey = (orgId: string) => `team:removed_seats:${orgId}`;

/** Redis key recording the latest paid renewal that cleared org seat debt. */
const orgRemovedUsageResetKey = (orgId: string) =>
  `team:removed_usage_reset:${orgId}`;

/** Redis key to ensure seat debt is applied only once per user per cycle. */
const debtAppliedKey = (orgId: string, userId: string) =>
  `team:debt_applied:${orgId}:${userId}`;

export type TeamMemberUsage = {
  consumedPoints: number;
  /** When a timer refreshes this usage. Absent if a paid renewal does. */
  refreshesAtMs?: number;
  /** End of the paid period this usage belongs to, when the bucket has one. */
  periodEndMs?: number;
};

/**
 * Get how many points a team member has consumed from their current cycle
 * bucket without mutating Redis. Respects expired annual timer refills so
 * usage from a finished cycle is never carried onto a replacement seat.
 * Returns 0 points if no bucket exists.
 */
export const getTeamMemberUsage = async (
  userId: string,
  nowMs: number = Date.now(),
): Promise<TeamMemberUsage> => {
  const redis = createRedisClient();
  if (!redis) return { consumedPoints: 0 };

  try {
    const bucket = await redis.hgetall<Record<string, unknown>>(
      getMonthlyBucketKey(userId, "team"),
    );
    if (!bucket || bucket.tokens === undefined || bucket.tokens === null) {
      return { consumedPoints: 0 };
    }

    const rawTokens = Number(bucket.tokens);
    if (!Number.isFinite(rawTokens)) {
      return { consumedPoints: 0 };
    }

    const held = bucket.billingTransitionType === "payment_failed";
    const rawAllocation = Number(
      held
        ? (bucket.preHoldAllocation ?? bucket.cycleAllocation)
        : bucket.cycleAllocation,
    );
    const allocation = Number.isFinite(rawAllocation)
      ? Math.max(0, Math.min(TEAM_CREDITS, rawAllocation))
      : TEAM_CREDITS;
    const tokens = Math.max(0, Math.min(allocation, rawTokens));

    const periodEnd = Number(bucket.billingPeriodEndMs);
    const hasPeriodEnd = Number.isFinite(periodEnd) && periodEnd > 0;
    const refilledAt = Number(bucket.refilledAt);
    // Annual and timer-based buckets refill after 30 days without a webhook.
    const refreshesAtMs =
      !hasPeriodEnd && Number.isFinite(refilledAt)
        ? refilledAt + THIRTY_DAYS_MS
        : undefined;
    if (!held && refreshesAtMs !== undefined && nowMs >= refreshesAtMs) {
      return { consumedPoints: 0 };
    }

    return {
      consumedPoints: Math.max(0, allocation - tokens),
      ...(refreshesAtMs !== undefined && { refreshesAtMs }),
      ...(hasPeriodEnd && { periodEndMs: periodEnd }),
    };
  } catch (error) {
    console.error(`[getTeamMemberUsage] Failed for user ${userId}:`, error);
    return { consumedPoints: 0 };
  }
};

/** How a member's record is stored in `orgRemovedSeatsKey`. */
type RemovedSeatRecord = {
  /** Usage in their bucket that the counter already includes. */
  points: number;
  /**
   * Usage in their bucket that no seat credit may be reduced for: they
   * inherited it, or a new member or a seat reduction already took it over.
   */
  cleared: number;
  /** 0 when only a paid renewal refreshes it. */
  refreshesAtMs: number;
  /** When they left, or when the paid period they used it in ended. */
  usedUntilMs: number;
  /** Set while their seat is given up: usage put back into their bucket. */
  returned?: number;
};

// The bucket survives removal, so a member who returns and leaves again in the
// same cycle reports the earlier usage too. Count only what they added since.
const ADD_ORG_REMOVED_USAGE_SCRIPT = `
local debtKey = KEYS[1]
local seatsKey = KEYS[2]
local userId = ARGV[1]
local points = tonumber(ARGV[2])
local refreshesAtMs = tonumber(ARGV[3])
local usedUntilMs = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local recordId = ARGV[6]

local raw = redis.call("HGET", seatsKey, userId)
local prior = raw and cjson.decode(raw)
local counted, cleared = 0, 0
if prior and prior.refreshesAtMs == refreshesAtMs then
  counted = math.min(points, prior.points)
  cleared = math.min(points, prior.cleared)
end
if recordId ~= userId then redis.call("HDEL", seatsKey, userId) end
redis.call("HSET", seatsKey, recordId, cjson.encode({
  points = points,
  cleared = cleared,
  refreshesAtMs = refreshesAtMs,
  usedUntilMs = usedUntilMs
}))
redis.call("EXPIRE", seatsKey, ttl)

local debt = redis.call("INCRBY", debtKey, points - counted)
if redis.call("TTL", debtKey) < 0 then
  redis.call("EXPIRE", debtKey, ttl)
end
return debt
`;

/**
 * Record what a removed member used, so the next new member inherits it and a
 * seat reduction does not credit it. A deleted account's record moves to an
 * anonymous `recordId`, which must be unique.
 */
export const addOrgRemovedUsage = async (
  orgId: string,
  userId: string,
  { consumedPoints, refreshesAtMs, periodEndMs }: TeamMemberUsage,
  recordId: string = userId,
): Promise<void> => {
  if (consumedPoints <= 0) return;

  const redis = createRedisClient();
  if (!redis) return;

  try {
    await redis.eval(
      ADD_ORG_REMOVED_USAGE_SCRIPT,
      [orgRemovedUsageKey(orgId), orgRemovedSeatsKey(orgId)],
      [
        userId,
        consumedPoints,
        refreshesAtMs ?? 0,
        Math.min(Date.now(), periodEndMs ?? Infinity),
        THIRTY_DAYS_SECONDS,
        recordId,
      ],
    );
  } catch (error) {
    console.error(`[addOrgRemovedUsage] Failed for org ${orgId}:`, error);
  }
};

/** What a departed member used themselves on a seat that is still paid for. */
export type RemovedSeatUsage = {
  userId: string;
  usedPoints: number;
  usedUntilMs: number;
  refreshesAtMs?: number;
};

/**
 * Usage departed members left on seats that no reduction has given up yet.
 * Throws when Redis cannot answer, so used seats are never priced as unused.
 */
export const getOrgRemovedSeats = async (
  orgId: string,
): Promise<RemovedSeatUsage[]> => {
  const redis = createRedisClient();
  if (!redis) return [];

  const records = await redis.hgetall<Record<string, RemovedSeatRecord>>(
    orgRemovedSeatsKey(orgId),
  );
  return Object.entries(records ?? {})
    .filter(([, { points, cleared }]) => points > cleared)
    .map(([userId, { points, cleared, usedUntilMs, refreshesAtMs }]) => ({
      userId,
      usedPoints: points - cleared,
      usedUntilMs,
      ...(refreshesAtMs > 0 && { refreshesAtMs }),
    }));
};

/** A departed member's seat being given up, and the usage its price covers. */
export type RemovedSeatClaim = {
  userId: string;
  /** Must still match the record, or the reduction was priced on old usage. */
  usedPoints: number;
  /** Usage paid for by reducing the credit, beyond the time already elapsed. */
  settledPoints: number;
};

// Giving up a seat settles its usage: the time already elapsed and the reduced
// credit paid for it, so no new member inherits it. The part the credit paid
// for returns to the departed member's own allowance. Without that, buying a
// seat back for them would charge for an allowance they cannot use.
const CLAIM_REMOVED_SEATS_SCRIPT = `
local debtKey = KEYS[1]
local seatsKey = KEYS[2]
local claims = cjson.decode(ARGV[1])
local tierMax = tonumber(ARGV[2])
local seats = {}
local used = 0
for i, claim in ipairs(claims) do
  local raw = redis.call("HGET", seatsKey, claim.userId)
  local seat = raw and cjson.decode(raw)
  if not seat or seat.points - seat.cleared ~= claim.usedPoints then
    return 0
  end
  seats[i] = seat
  used = used + claim.usedPoints
end
for i, claim in ipairs(claims) do
  local seat = seats[i]
  local bucketKey = KEYS[2 + i]
  local allocation = tonumber(redis.call("HGET", bucketKey, "cycleAllocation")) or tierMax
  local tokens = tonumber(redis.call("HGET", bucketKey, "tokens")) or allocation
  seat.returned = math.max(0, math.min(allocation - tokens, claim.settledPoints))
  if seat.returned > 0 then
    redis.call("HSET", bucketKey, "tokens", tokens + seat.returned)
  end
  seat.points = seat.points - seat.returned
  seat.cleared = seat.points
  redis.call("HSET", seatsKey, claim.userId, cjson.encode(seat))
end
local debt = math.max(0, tonumber(redis.call("GET", debtKey)) or 0)
if debt > 0 then
  redis.call("DECRBY", debtKey, math.min(debt, used))
end
return 1
`;

const removedSeatClaimKeys = (orgId: string, claims: RemovedSeatClaim[]) => [
  orgRemovedUsageKey(orgId),
  orgRemovedSeatsKey(orgId),
  ...claims.map(({ userId }) => getMonthlyBucketKey(userId, "team")),
];

/**
 * Give up departed members' seats before Stripe reduces the quantity, so an
 * unknown Stripe outcome can never deduct the same usage twice. Returns false,
 * changing nothing, when a record changed after the reduction was priced.
 */
export const claimOrgRemovedSeats = async (
  orgId: string,
  claims: RemovedSeatClaim[],
): Promise<boolean> => {
  if (claims.length === 0) return true;

  const redis = createRedisClient();
  if (!redis) return true;

  const claimed = await redis.eval<[string, number], number>(
    CLAIM_REMOVED_SEATS_SCRIPT,
    removedSeatClaimKeys(orgId, claims),
    [JSON.stringify(claims), TEAM_CREDITS],
  );
  return claimed === 1;
};

const RELEASE_REMOVED_SEATS_SCRIPT = `
local debtKey = KEYS[1]
local seatsKey = KEYS[2]
local restored = 0
for i, claim in ipairs(cjson.decode(ARGV[1])) do
  local raw = redis.call("HGET", seatsKey, claim.userId)
  local seat = raw and cjson.decode(raw)
  if seat and seat.returned then
    if seat.returned > 0 then
      local tokens = tonumber(redis.call("HGET", KEYS[2 + i], "tokens")) or 0
      redis.call("HSET", KEYS[2 + i], "tokens", math.max(0, tokens - seat.returned))
    end
    seat.points = seat.points + seat.returned
    seat.cleared = seat.points - claim.usedPoints
    seat.returned = nil
    redis.call("HSET", seatsKey, claim.userId, cjson.encode(seat))
    restored = restored + claim.usedPoints
  end
end
if restored > 0 then
  redis.call("INCRBY", debtKey, restored)
  if redis.call("TTL", debtKey) < 0 then
    redis.call("EXPIRE", debtKey, tonumber(ARGV[2]))
  end
end
return restored
`;

/** Undo a claim once Stripe has definitely rejected the seat reduction. */
export const releaseOrgRemovedSeats = async (
  orgId: string,
  claims: RemovedSeatClaim[],
): Promise<void> => {
  if (claims.length === 0) return;

  const redis = createRedisClient();
  if (!redis) return;

  await redis.eval(
    RELEASE_REMOVED_SEATS_SCRIPT,
    removedSeatClaimKeys(orgId, claims),
    [JSON.stringify(claims), THIRTY_DAYS_SECONDS],
  );
};

const CLEAR_ORG_REMOVED_USAGE_SCRIPT = `
local debtKey = KEYS[1]
local stateKey = KEYS[2]
local seatsKey = KEYS[3]
local transitionAtMs = tonumber(ARGV[1])
local subscriptionId = ARGV[2]
local invoiceId = ARGV[3]

local existingTransitionAtMs = tonumber(redis.call("HGET", stateKey, "billingTransitionAtMs"))
local existingSubscriptionId = redis.call("HGET", stateKey, "billingSubscriptionId")
local existingInvoiceId = redis.call("HGET", stateKey, "billingInvoiceId")

if existingSubscriptionId == subscriptionId and existingInvoiceId == invoiceId then
  return 2
end

if existingTransitionAtMs and existingTransitionAtMs >= transitionAtMs then
  return 0
end

redis.call("DEL", debtKey, seatsKey)
redis.call(
  "HSET",
  stateKey,
  "billingTransitionAtMs", transitionAtMs,
  "billingSubscriptionId", subscriptionId,
  "billingInvoiceId", invoiceId
)
redis.call("PERSIST", stateKey)
return 1
`;

export type OrgRemovedUsageResetOutcome =
  "applied" | "already_applied" | "stale" | "skipped";

/**
 * Atomically clear the org-level removed-member usage counter once per paid
 * invoice. Duplicate, concurrent, or older out-of-order deliveries for the
 * same or earlier transition leave newly accumulated cycle debt intact.
 */
export const clearOrgRemovedUsage = async (
  orgId: string,
  transition: BillingCreditTransitionIdentity,
): Promise<OrgRemovedUsageResetOutcome> => {
  const redis = createRedisClient();
  if (!redis) return "skipped";

  const transitionAtMs =
    Number.isFinite(transition.occurredAtMs) && transition.occurredAtMs > 0
      ? Math.floor(transition.occurredAtMs)
      : Date.now();

  const outcomeCode = await redis.eval<[number, string, string], number>(
    CLEAR_ORG_REMOVED_USAGE_SCRIPT,
    [
      orgRemovedUsageKey(orgId),
      orgRemovedUsageResetKey(orgId),
      orgRemovedSeatsKey(orgId),
    ],
    [transitionAtMs, transition.subscriptionId, transition.invoiceId],
  );

  return outcomeCode === 1
    ? "applied"
    : outcomeCode === 2
      ? "already_applied"
      : "stale";
};

const APPLY_TEAM_SEAT_DEBT_SCRIPT = `
local bucketKey = KEYS[1]
local debtKey = KEYS[2]
local flagKey = KEYS[3]
local seatsKey = KEYS[4]
local tierMax = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local userId = ARGV[4]
local interval = tonumber(ARGV[5])
if redis.call("EXISTS", flagKey) == 1 then return 0 end

local allocation = tonumber(redis.call("HGET", bucketKey, "cycleAllocation")) or tierMax
allocation = math.max(0, math.min(tierMax, allocation))
local tokens = tonumber(redis.call("HGET", bucketKey, "tokens")) or allocation
tokens = math.max(0, math.min(allocation, tokens))
local debt = math.max(0, tonumber(redis.call("GET", debtKey)) or 0)
local debit = math.min(debt, tierMax, tokens)
if debit > 0 then
  redis.call("HSET", bucketKey, "tokens", tokens - debit)
  redis.call("HSETNX", bucketKey, "refilledAt", now)
  redis.call("DECRBY", debtKey, debit)
end

-- The new member fills one vacant seat: take it to be the most used one. What
-- they inherit beyond that came from the next ones, so it is not priced again.
local open = {}
local entries = redis.call("HGETALL", seatsKey)
for i = 1, #entries, 2 do
  local seat = cjson.decode(entries[i + 1])
  local used = seat.points - seat.cleared
  if used > 0 then
    open[#open + 1] = { userId = entries[i], seat = seat, used = used }
  end
end
table.sort(open, function(a, b) return a.used > b.used end)
local inherited = debit
for i, entry in ipairs(open) do
  if i > 1 and inherited <= 0 then break end
  local taken = i == 1 and entry.used or math.min(inherited, entry.used)
  entry.seat.cleared = entry.seat.cleared + taken
  inherited = inherited - taken
  redis.call("HSET", seatsKey, entry.userId, cjson.encode(entry.seat))
end
-- If they leave, their seat is priced without what they inherited here.
if debit > 0 then
  local refreshesAtMs = 0
  if not redis.call("HGET", bucketKey, "billingPeriodEndMs") then
    refreshesAtMs = tonumber(redis.call("HGET", bucketKey, "refilledAt")) + interval
  end
  redis.call("HSET", seatsKey, userId, cjson.encode({
    points = 0,
    cleared = debit,
    refreshesAtMs = refreshesAtMs,
    usedUntilMs = 0
  }))
  redis.call("EXPIRE", seatsKey, ttl)
end
redis.call("SET", flagKey, "1", "EX", ttl)
return debit
`;

/**
 * Transfer removed-member usage to a new seat atomically. The organization
 * counter decreases only by the points actually consumed, and concurrent
 * requests cannot observe a new full allowance before its debt is applied.
 */
export const applyTeamSeatDebt = async (
  userId: string,
  orgId: string,
): Promise<void> => {
  const redis = createRedisClient();
  if (!redis) return;

  await redis.eval(
    APPLY_TEAM_SEAT_DEBT_SCRIPT,
    [
      getMonthlyBucketKey(userId, "team"),
      orgRemovedUsageKey(orgId),
      debtAppliedKey(orgId, userId),
      orgRemovedSeatsKey(orgId),
    ],
    [TEAM_CREDITS, Date.now(), THIRTY_DAYS_SECONDS, userId, THIRTY_DAYS_MS],
  );
};

// =============================================================================
// Refund
// =============================================================================

/** Return the newest deductions first, keeping the oldest held points for usage. */
async function refundExtraUsage(
  userId: string,
  subscription: SubscriptionTier,
  amountPoints: number,
  organizationId: string | undefined,
  debits: readonly ExtraUsageDebit[] | undefined,
): Promise<{ success: boolean; remainingDebits?: readonly ExtraUsageDebit[] }> {
  let allocations: ExtraUsageRefundAllocation[] | undefined;
  const remainingDebits = debits && [...debits];
  if (remainingDebits) {
    allocations = [];
    let unallocatedPoints = amountPoints;
    while (unallocatedPoints > 0 && remainingDebits.length > 0) {
      const debit = remainingDebits.pop()!;
      const amount = Math.min(unallocatedPoints, debit.remainingPoints);
      const remainingPoints = debit.remainingPoints - amount;
      allocations.push({
        operationId: debit.operationId,
        amountPoints: amount,
        remainingPoints,
      });
      if (remainingPoints > 0) {
        remainingDebits.push({ ...debit, remainingPoints });
      }
      unallocatedPoints -= amount;
    }
    // The accounting state must cover the entire refund if debit tracking is on.
    if (unallocatedPoints > 0) return { success: false };
  }

  const result =
    subscription === "team" && organizationId
      ? await refundToTeamBalance(
          organizationId,
          userId,
          amountPoints,
          ...(allocations ? [allocations] : []),
        )
      : await refundToBalance(
          userId,
          amountPoints,
          ...(allocations ? [allocations] : []),
        );
  return { success: result.success, remainingDebits };
}

export type UsageRefundResult = {
  includedPointsRefunded: number;
  extraUsagePointsRefunded: number;
  includedRefundFailed: boolean;
  extraUsageRefundFailed: boolean;
};

/**
 * Refund usage when a request fails after credits were deducted.
 * Refunds both token bucket credits and extra usage balance.
 */
export const refundUsage = async (
  userId: string,
  subscription: SubscriptionTier,
  pointsDeducted: number,
  extraUsagePointsDeducted: number,
  organizationId?: string,
  includedRefundId: string = randomUUID(),
  extraUsageDebits?: readonly ExtraUsageDebit[],
  includedUsageDebit?: IncludedUsageDebit,
): Promise<UsageRefundResult> => {
  const includedRefundPromise =
    pointsDeducted > 0
      ? refundBucketTokens(
          userId,
          subscription,
          pointsDeducted,
          includedRefundId,
          includedUsageDebit,
        )
      : Promise.resolve(0);
  const extraUsageRefundPromise = (async () => {
    if (extraUsagePointsDeducted <= 0) return true;
    const result = await refundExtraUsage(
      userId,
      subscription,
      extraUsagePointsDeducted,
      organizationId,
      extraUsageDebits,
    );
    return result.success;
  })();

  const [includedRefunded, extraUsageRefunded] = await Promise.all([
    includedRefundPromise,
    extraUsageRefundPromise,
  ]);

  return {
    includedPointsRefunded: includedRefunded ?? 0,
    extraUsagePointsRefunded: extraUsageRefunded ? extraUsagePointsDeducted : 0,
    includedRefundFailed: includedRefunded === null,
    extraUsageRefundFailed: extraUsagePointsDeducted > 0 && !extraUsageRefunded,
  };
};
