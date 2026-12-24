import {
  DEEPSEEK_1017_CANONICAL_SLUG,
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1214_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
} from "../experiments/paid-deepseek-1017";
import {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_MODEL_KEY,
} from "../experiments/max-ergo-keys";
import type { SubscriptionTier } from "@/types";

/** Points per dollar (1 point = $0.0001). */
export const POINTS_PER_DOLLAR = 10_000;

/**
 * Multi-provider OpenRouter models billed from deterministic canonical token
 * rates in `MODEL_PRICING_MAP` rather than fluctuating upstream wholesale
 * invoices. Observed COGS telemetry still records actual provider spend.
 */
const CANONICAL_TOKEN_BILLED_MODEL_IDS: ReadonlySet<string> = new Set([
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_1214_CANONICAL_SLUG,
  "model-deepseek-v4-flash-vision",
  "model-deepseek-v4-flash-vision-pro",
  "agent-model-free",
  "ask-model-free",
  "ask-model-free-deepseek-v41",
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-20260910",
  MAX_ERGO_MODEL_KEY,
  ERGO_1_SLUG,
  ERGO_1_CANONICAL_SLUG,
]);

export const usesCanonicalTokenBilling = (modelName?: string): boolean =>
  typeof modelName === "string" &&
  CANONICAL_TOKEN_BILLED_MODEL_IDS.has(modelName);

/**
 * Which DeepSeek V4.1 Flash rates price a run. `paid` is the lower rate that
 * draws down subscription allowances and Extra Usage. `standard` is the peak
 * provider ceiling. It meters free allowances and estimates unreported costs.
 */
export type UsageRateCard = "standard" | "paid";

/** The paid daily free allowance is a free allowance, so it stays standard. */
export const resolveUsageRateCard = ({
  subscription,
  usesPaidDailyFreeAllowance = false,
}: {
  subscription: SubscriptionTier;
  usesPaidDailyFreeAllowance?: boolean;
}): UsageRateCard =>
  subscription === "free" || usesPaidDailyFreeAllowance ? "standard" : "paid";

/**
 * Default monthly allowances, in points, used whenever a bucket does not
 * record an explicit price-specific allocation. Keeps grandfathered and annual
 * Pro buckets fail-closed at $25 instead of silently upgrading them to $29.
 */
export const MONTHLY_CREDITS: Record<string, number> = {
  free: 0,
  pro: 250_000,
  "pro-plus": 600_000,
  ultra: 2_000_000,
  team: 400_000,
};

/**
 * Maximum monthly allowances, in points, permitted for price-specific tier
 * variants (currently $29/month Pro). Stored `cycleAllocation` values are
 * clamped to this ceiling while missing allocations fall back to
 * `MONTHLY_CREDITS[tier]`.
 */
export const MAX_MONTHLY_CREDITS: Record<string, number> = {
  ...MONTHLY_CREDITS,
  pro: 290_000,
};

export const getMaxMonthlyCredits = (subscription: string): number =>
  MAX_MONTHLY_CREDITS[subscription] ?? MONTHLY_CREDITS[subscription] ?? 0;

/**
 * Request usage pricing multiplier applied to raw provider and tool cost before
 * deducting points from either included allowance or Extra Usage.
 */
export const NORMAL_USAGE_MULTIPLIER = 1.2;

/**
 * Both balances share the request multiplier. Keep the separate analytics name
 * so historical pricing versions remain comparable. Stored Extra Usage points
 * retain their 1.5x dollar conversion without revaluing purchased balances.
 */
export const EXTRA_USAGE_REQUEST_MULTIPLIER = NORMAL_USAGE_MULTIPLIER;

/** Convert included-usage points into the stored points charged to Extra Usage. */
export const includedPointsToExtraUsagePoints = (points: number): number =>
  Number.isFinite(points) && points > 0
    ? Math.ceil(Number(points.toFixed(6)))
    : 0;

/** Express stored Extra Usage points in included-usage coverage units. */
export const extraUsagePointsToIncludedPoints = (points: number): number =>
  Number.isFinite(points) && points > 0 ? points : 0;
