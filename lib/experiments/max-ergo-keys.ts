// Pure constants so Convex validators can import them without server code.
// The experiment identifiers are historical: they keep existing task-outcome
// reservations readable. Max Agent text routing to Ergo is permanent.
export const MAX_ERGO_KEY = "max_ergo_text_v1";
export const MAX_ERGO_FEEDBACK_PHASE = "max_ergo_text_feedback_v1";
/**
 * Amazon Ergo on any zero-data-retention OpenRouter provider. Text-only; Max
 * media uses DeepSeek Flash. The persisted key keeps its historical Bedrock name.
 */
export const MAX_ERGO_MODEL_KEY = "model-ergo-1.0-bedrock";
export const ERGO_1_SLUG = "amazon/ergo-1.0";
export const ERGO_1_CANONICAL_SLUG = "amazon/ergo-1.0-20261201";
