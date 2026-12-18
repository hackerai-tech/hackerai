import type {
  PreparedCompactionVariant as Variant,
  PreparedCompactionReceipt,
  PreparedPromptVariant,
} from "@/lib/chat/summarization/prepared-compaction";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";
import { calculateRawModelUsageCostDollars } from "@/lib/rate-limit/token-bucket";
import { DEEPSEEK_1017_MODEL_KEY } from "./paid-deepseek-1017";

const FLAG = "agent-prepared-compaction-v2";

const POLICY_FLAG = "agent-prepared-compaction-v3";
type PreparationPolicy = "control" | "predictive";

// Nested only within the admitted prepared arm. Missing assignment preserves V2.
export async function getPreparationPolicy(
  userId: string,
  subscription: string,
): Promise<PreparationPolicy | undefined> {
  const value = await getPostHogFeatureFlagVariantForUser(POLICY_FLAG, userId, {
    sendFeatureFlagEvents: false,
    personProperties: { subscription, subscription_tier: subscription },
  });
  return value === "control" || value === "predictive" ? value : undefined;
}

const BRIEF_FLAG = "agent-prepared-brief-v1";

// Nested only within the admitted prepared arm. Missing assignment keeps the
// existing checkpoint instruction and is never exposed.
export async function getPreparedPromptVariant(
  userId: string,
  subscription: string,
): Promise<PreparedPromptVariant | undefined> {
  const value = await getPostHogFeatureFlagVariantForUser(BRIEF_FLAG, userId, {
    sendFeatureFlagEvents: false,
    personProperties: { subscription, subscription_tier: subscription },
  });
  return value === "control" || value === "concise" ? value : undefined;
}

/** Emit only when an assigned prepared generation actually starts. */
export function exposePreparedPrompt(
  userId: string,
  variant: PreparedPromptVariant,
  runId: string,
) {
  phLogger.event("$experiment_exposure", {
    userId,
    $feature_flag: BRIEF_FLAG,
    $feature_flag_response: variant,
    [`$feature/${BRIEF_FLAG}`]: variant,
    compaction_run_id: runId,
    $process_person_profile: false,
  });
}

export async function getPreparedCompactionVariant(
  userId: string,
  subscription: string,
): Promise<Variant | undefined> {
  if (!userId || !["pro", "pro-plus", "ultra", "team"].includes(subscription))
    return;
  const value = await getPostHogFeatureFlagVariantForUser(FLAG, userId, {
    sendFeatureFlagEvents: false,
    personProperties: { subscription, subscription_tier: subscription },
  });
  return value === "control" || value === "prepared" ? value : undefined;
}

export function exposePreparedCompaction(
  userId: string,
  variant: Variant,
  runId: string,
  policy?: PreparationPolicy,
) {
  phLogger.event("$experiment_exposure", {
    userId,
    $feature_flag: FLAG,
    $feature_flag_response: variant,
    [`$feature/${FLAG}`]: variant,
    ...(policy && { preparation_policy: policy }),
    compaction_run_id: runId,
    $process_person_profile: false,
  });
  if (policy) {
    phLogger.event("$experiment_exposure", {
      userId,
      $feature_flag: POLICY_FLAG,
      $feature_flag_response: policy,
      [`$feature/${POLICY_FLAG}`]: policy,
      compaction_run_id: runId,
      $process_person_profile: false,
    });
  }
}

type Opportunity = PreparedCompactionReceipt & {
  userId: string;
  runId: string;
  variant: Variant;
  policy?: PreparationPolicy;
};

// Only discarded work is incremental to the normal run cost receipt. Missing
// provider usage is unknown, including when a cancellation races the response.
export function reportPreparedCompaction({
  userId,
  runId,
  variant,
  policy,
  promptVariant,
  outcome,
  required,
  blockingMs,
  usage,
  preparationMs,
  timeoutSource,
}: Opportunity) {
  const cost =
    usage?.cost ??
    (usage?.inputTokensReported
      ? calculateRawModelUsageCostDollars({
          ...usage,
          modelName: DEEPSEEK_1017_MODEL_KEY,
        })
      : null);
  phLogger.event("agent_prepared_compaction_outcome", {
    userId,
    compaction_run_id: runId,
    [`$feature/${FLAG}`]: variant,
    ...(policy && {
      [`$feature/${POLICY_FLAG}`]: policy,
      preparation_policy: policy,
      preparation_started: outcome !== "skipped",
    }),
    ...(promptVariant && {
      [`$feature/${BRIEF_FLAG}`]: promptVariant,
      prepared_prompt_variant: promptVariant,
    }),
    ...(timeoutSource && { timeout_source: timeoutSource }),
    variant,
    outcome,
    required,
    blocking_ms: blockingMs,
    preparation_ms: preparationMs,
    input_tokens: usage?.inputTokensReported ? usage.inputTokens : null,
    output_tokens: usage?.outputTokens,
    cache_read_tokens: usage?.cacheReadTokens,
    cost_reported: usage?.cost !== undefined,
    preparation_cost_dollars: cost,
    discarded_cost_dollars:
      variant === "control" || outcome === "adopted" || outcome === "skipped"
        ? 0
        : cost,
    $process_person_profile: false,
  });
}
