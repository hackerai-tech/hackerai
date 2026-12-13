/** Exact snapshot alias; free routing uses it only in its separate experiment. */
export const DEEPSEEK_1017_MODEL_KEY = "model-deepseek-v4.1-flash-1017-pro";
export const DEEPSEEK_1017_SLUG = "deepseek/deepseek-v4.1-flash-1017";
export const DEEPSEEK_1017_CANONICAL_SLUG =
  "deepseek/deepseek-v4.1-flash-20261017";

/**
 * Preferred OpenRouter endpoint order for DeepSeek V4.1 Flash within the
 * account's Allowed Providers. Uses exact variant slugs where providers also
 * expose higher-cost `/fast` tiers, keeping `allow_fallbacks: true` for
 * resilience and cross-model fallbacks.
 */
export const DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING: {
  order: string[];
  allow_fallbacks: true;
} = {
  order: [
    "morph/fp8",
    "inference-net/fp8",
    "inference-net/us",
    "reka",
    "fireworks/spot",
    "together/spot",
    "modal",
    "fireworks",
    "baseten",
    "together",
    "google-vertex/global",
  ],
  allow_fallbacks: true,
};

const DEEPSEEK_1017_ROUTE_KEYS: ReadonlySet<string> = new Set([
  DEEPSEEK_1017_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
  "model-deepseek-v4-flash-vision",
  "model-deepseek-v4-flash-vision-pro",
  "agent-model-free",
  "ask-model-free",
  "ask-model-free-deepseek-v41",
]);

/** Returns whether a model key or OpenRouter slug routes to DeepSeek V4.1 Flash 1017. */
export const isDeepSeek1017Route = (modelName?: string): boolean =>
  typeof modelName === "string" && DEEPSEEK_1017_ROUTE_KEYS.has(modelName);
