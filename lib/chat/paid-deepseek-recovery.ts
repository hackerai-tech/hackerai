import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_MODEL_KEY,
} from "@/lib/experiments/max-ergo-keys";
import type { SelectedModel, SubscriptionTier } from "@/types";

/**
 * Paid recovery policy. A paid, non-Max Agent route served by DeepSeek
 * through OpenRouter recovers from an upstream failure in this order:
 *
 * 1. the same model, skipping the upstream that failed (or on a fresh
 *    OpenRouter session when the upstream is unknown);
 * 2. Ergo (any ZDR OpenRouter provider) for text, or Grok 4.6 on Bedrock
 *    when the request has images or PDFs (the Max text/vision split);
 * 3. Grok 4.6 on Bedrock when a text Ergo leg fails.
 *
 * Paid recovery never uses GLM 5.3 or GLM 5.3 Flash; free recovery keeps its
 * chains. A paid, non-Max run pays at most the canonical DeepSeek Flash rates for an
 * Ergo or Bedrock recovery step it did not pick.
 */

/** Keys that only paid routes select. */
const PAID_ONLY_DEEPSEEK_MODEL_KEYS: ReadonlySet<string> = new Set([
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  "model-deepseek-v4-flash-vision-pro",
]);

/** DeepSeek keys that free routes can also select. */
const SHARED_DEEPSEEK_MODEL_KEYS: ReadonlySet<string> = new Set([
  "model-deepseek-v4-flash-vision",
  "model-deepseek-v4-pro-0813",
]);

export const GLM_RECOVERY_MODEL_KEYS: ReadonlySet<string> = new Set([
  "model-glm-5.3",
  "model-glm-5.3-flash",
  "model-glm-5.3-flash-pro",
  "model-glm-5.3-flash-agent",
]);

/**
 * Recovery models priced above the canonical DeepSeek Flash rate card, by registry key and by the
 * OpenRouter id a subagent step records.
 */
const PAID_RATE_CAPPED_RECOVERY_MODEL_IDS: ReadonlySet<string> = new Set([
  MAX_ERGO_MODEL_KEY,
  ERGO_1_SLUG,
  ERGO_1_CANONICAL_SLUG,
  GROK_4_6_BEDROCK_MODEL_KEY,
  "model-grok-4.6",
  "x-ai/grok-4.6",
]);

/**
 * Whether recovery for this route follows the paid policy. Without a known
 * subscription, only a paid-only key is treated as paid.
 */
export const usesPaidRecoveryPolicy = (
  modelName: string,
  subscription?: SubscriptionTier,
): boolean =>
  subscription === undefined
    ? PAID_ONLY_DEEPSEEK_MODEL_KEYS.has(modelName)
    : subscription !== "free";

/** A DeepSeek route that recovers through the paid chain. */
export const isPaidDeepSeekRecoveryModel = (
  modelName: string,
  subscription?: SubscriptionTier,
): boolean =>
  (PAID_ONLY_DEEPSEEK_MODEL_KEYS.has(modelName) ||
    SHARED_DEEPSEEK_MODEL_KEYS.has(modelName)) &&
  usesPaidRecoveryPolicy(modelName, subscription);

/** Step 2: Ergo cannot read images or PDFs, so media requests use Grok. */
export const getPaidModelSwitchRecoveryModel = (
  needsVision: boolean,
): typeof MAX_ERGO_MODEL_KEY | typeof GROK_4_6_BEDROCK_MODEL_KEY =>
  needsVision ? GROK_4_6_BEDROCK_MODEL_KEY : MAX_ERGO_MODEL_KEY;

/**
 * The next leg after a failed leg of a paid DeepSeek route. A failed DeepSeek
 * leg retries the same model while its provider skip is unused, then falls back
 * to Ergo (for text) and Grok 4.6 on Bedrock. A model that cannot hold the
 * continuation is skipped; the chain ends after Grok 4.6 on Bedrock.
 */
export const getNextPaidDeepSeekRecoveryModel = ({
  failedModel,
  providerSkipAvailable,
  needsVision,
  fits,
}: {
  failedModel: string;
  /** The failed leg was a transport failure and no skip leg has run yet. */
  providerSkipAvailable: boolean;
  needsVision: boolean;
  /** Whether the continuation fits the model; an unknown size does not. */
  fits: (modelName: string) => boolean;
}): string | undefined => {
  if (
    PAID_ONLY_DEEPSEEK_MODEL_KEYS.has(failedModel) ||
    SHARED_DEEPSEEK_MODEL_KEYS.has(failedModel)
  ) {
    if (providerSkipAvailable) return failedModel;
    const switched = getPaidModelSwitchRecoveryModel(needsVision);
    if (fits(switched)) return switched;
    if (switched === MAX_ERGO_MODEL_KEY && fits(GROK_4_6_BEDROCK_MODEL_KEY)) {
      return GROK_4_6_BEDROCK_MODEL_KEY;
    }
    return undefined;
  }
  if (failedModel === MAX_ERGO_MODEL_KEY) {
    return fits(GROK_4_6_BEDROCK_MODEL_KEY)
      ? GROK_4_6_BEDROCK_MODEL_KEY
      : undefined;
  }
  return undefined;
};

export type ModelBillingRateCap = {
  /** Billed steps cost at most the same tokens at this model's rates. */
  rateModel: string;
  /** Step models (registry keys or OpenRouter ids) the cap applies to. */
  appliesTo: ReadonlySet<string>;
};

/**
 * A paid, non-Max run pays at most the canonical DeepSeek Flash rates for a recovery step
 * served by Ergo or Grok 4.6, unless that model is the route the run selected.
 */
export const getPaidRecoveryBillingRateCap = ({
  routeModel,
  subscription,
  selectedModelOverride,
}: {
  routeModel: string;
  subscription?: SubscriptionTier;
  selectedModelOverride?: SelectedModel | null;
}): ModelBillingRateCap | undefined =>
  subscription !== undefined &&
  subscription !== "free" &&
  selectedModelOverride !== "hackerai-max" &&
  !PAID_RATE_CAPPED_RECOVERY_MODEL_IDS.has(routeModel)
    ? {
        rateModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        appliesTo: PAID_RATE_CAPPED_RECOVERY_MODEL_IDS,
      }
    : undefined;
