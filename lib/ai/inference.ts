import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { withInferenceRequestRecovery } from "./inference-request-recovery";
import {
  INFERENCE_CALL_TAG_HEADERS,
  withProviderCallTag,
} from "./provider-call-tag";
import { withStreamErrorParts } from "./stream-error-parts";

export const INFERENCE_CYBER_MODEL_KEY = "model-inference-cyber";
export const INFERENCE_CYBER_MODEL_ID = "deepseek-v4.1-flash-1214-cyber";
export const INFERENCE_CYBER_FALLBACK_MODEL_ID =
  "deepseek-v4.1-flash-1017-cyber";
export { INFERENCE_CYBER_FLAG } from "../experiments/abliteration-keys";
// Native capacity validated through the normal Agent attachment allowance.
// Count the entire prompt, including tool screenshots, against this budget.
export const INFERENCE_MAX_IMAGES_PER_REQUEST = 20;

export const isInferenceCyberModel = (model?: string) =>
  model === INFERENCE_CYBER_MODEL_KEY ||
  model === INFERENCE_CYBER_MODEL_ID ||
  model === INFERENCE_CYBER_FALLBACK_MODEL_ID;

export const isInferenceConfigured = () =>
  Boolean(process.env.INFERENCE_API_KEY?.trim());

const inferenceProvider = createOpenAICompatible({
  name: "inference",
  baseURL: "https://api.inference.net/v1",
  apiKey: process.env.INFERENCE_API_KEY,
  includeUsage: true,
  // Both revisions share it, so a fallback request gets its own call tag.
  fetch: withProviderCallTag(INFERENCE_CALL_TAG_HEADERS),
});

/** The registered model; streaming and summary generation share its recovery. */
export const inference = (modelId: typeof INFERENCE_CYBER_MODEL_ID) =>
  withStreamErrorParts(
    withInferenceRequestRecovery(
      inferenceProvider(modelId),
      inferenceProvider(INFERENCE_CYBER_FALLBACK_MODEL_ID),
    ),
  );

// USD per million tokens, both Cyber revisions verified against the catalog 2026-12-15.
export const INFERENCE_CYBER_PRICING = {
  input: 0.3,
  cacheRead: 0.007,
  cacheWrite: 0.3,
  output: 1,
};
