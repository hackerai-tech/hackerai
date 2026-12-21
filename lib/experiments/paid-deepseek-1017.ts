/** The current logical key for new DeepSeek Flash requests. */
export const DEEPSEEK_FLASH_LATEST_MODEL_KEY =
  "model-deepseek-v4.1-flash-1214-pro";
/** Persisted pre-1214 key retained only for history and migration compatibility. */
export const DEEPSEEK_FLASH_LEGACY_MODEL_KEY =
  "model-deepseek-v4.1-flash-1017-pro";
/** @deprecated Use DEEPSEEK_FLASH_LEGACY_MODEL_KEY only for compatibility reads. */
export const DEEPSEEK_1017_MODEL_KEY = DEEPSEEK_FLASH_LEGACY_MODEL_KEY;

/** Returns whether a registry key is the current or legacy paid Flash key. */
export const isDeepSeekFlashLogicalModelKey = (modelName?: string): boolean =>
  modelName === DEEPSEEK_FLASH_LATEST_MODEL_KEY ||
  modelName === DEEPSEEK_FLASH_LEGACY_MODEL_KEY;
export const DEEPSEEK_1017_SLUG = "deepseek/deepseek-v4.1-flash-1017";
export const DEEPSEEK_1017_CANONICAL_SLUG =
  "deepseek/deepseek-v4.1-flash-20261017";
/**
 * Current and legacy snapshots. These IDs appear on the wire and in responses.
 */
export const DEEPSEEK_1214_SLUG = "deepseek/deepseek-v4.1-flash-1214";
export const DEEPSEEK_1214_CANONICAL_SLUG =
  "deepseek/deepseek-v4.1-flash-20261214";

/**
 * Preferred OpenRouter endpoint order for DeepSeek V4.1 Flash within the
 * account's Allowed Providers. Keeps `morph/fp8` first when healthy, puts
 * fast standard/spot endpoints ahead of high-tail-latency `inference-net` and
 * `reka` queues, and uses exact variant slugs where providers also expose
 * higher-cost `/fast` tiers while keeping `allow_fallbacks: true` for
 * resilience and cross-model fallbacks.
 */
export const DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING: {
  order: string[];
  allow_fallbacks: true;
} = {
  order: [
    "morph/fp8",
    "fireworks/spot",
    "together/spot",
    "modal",
    "fireworks",
    "baseten",
    "together",
    "google-vertex/global",
    "inference-net/fp8",
    "inference-net/us",
    "reka",
  ],
  allow_fallbacks: true,
};

export const FLASH_PRIMARY_HEADER = "x-hackerai-flash-primary";

export function normalizeFlashSnapshot(slug: string) {
  if (slug === DEEPSEEK_1214_CANONICAL_SLUG) return DEEPSEEK_1214_SLUG;
  if (slug === DEEPSEEK_1017_CANONICAL_SLUG) return DEEPSEEK_1017_SLUG;
  return slug;
}

const DEEPSEEK_FLASH_ROUTE_KEYS: ReadonlySet<string> = new Set([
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
]);

/** Returns whether a model key or provider slug belongs to the Flash family. */
export const isDeepSeekFlashRoute = (modelName?: string): boolean =>
  typeof modelName === "string" && DEEPSEEK_FLASH_ROUTE_KEYS.has(modelName);

/** @deprecated Use isDeepSeekFlashRoute. */
export const isDeepSeek1017Route = (modelName?: string): boolean =>
  isDeepSeekFlashRoute(modelName);

const DEEPSEEK_FLASH_ROUTE_SERVED_MODEL_IDS: ReadonlySet<string> = new Set([
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_1214_CANONICAL_SLUG,
]);

/** Returns whether an OpenRouter model ID is a Flash family snapshot. */
export const isDeepSeekFlashRouteServedModelId = (modelId?: string): boolean =>
  typeof modelId === "string" &&
  DEEPSEEK_FLASH_ROUTE_SERVED_MODEL_IDS.has(modelId);

/** @deprecated Use isDeepSeekFlashRouteServedModelId. */
export const isDeepSeek1017RouteServedModelId = (modelId?: string): boolean =>
  isDeepSeekFlashRouteServedModelId(modelId);
