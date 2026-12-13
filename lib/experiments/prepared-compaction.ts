import type {
  PreparedCompactionVariant as Variant,
  PreparedCompactionReceipt,
} from "@/lib/chat/summarization/prepared-compaction";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";
import { calculateRawModelUsageCostDollars } from "@/lib/rate-limit/token-bucket";
import { DEEPSEEK_1017_MODEL_KEY } from "./paid-deepseek-1017";

const FLAG = "agent-prepared-compaction-v2";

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
) {
  phLogger.event("$experiment_exposure", {
    userId,
    $feature_flag: FLAG,
    $feature_flag_response: variant,
    [`$feature/${FLAG}`]: variant,
    compaction_run_id: runId,
    $process_person_profile: false,
  });
}

type Opportunity = PreparedCompactionReceipt & {
  userId: string;
  runId: string;
  variant: Variant;
};

// Only discarded work is incremental to the normal run cost receipt. Missing
// provider usage is unknown, including when a cancellation races the response.
export function reportPreparedCompaction({
  userId,
  runId,
  variant,
  outcome,
  required,
  blockingMs,
  usage,
  preparationMs,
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
      variant === "control" || outcome === "adopted" ? 0 : cost,
    $process_person_profile: false,
  });
}
