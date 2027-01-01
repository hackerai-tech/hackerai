import type {
  PreparedCompactionReceipt,
  PreparedPromptVariant,
} from "@/lib/chat/summarization/prepared-compaction";
import {
  getPostHogBooleanFlagDecisionForUser,
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";
import { calculateRawModelUsageCostDollars } from "@/lib/rate-limit/token-bucket";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "./paid-deepseek-1017";

// Operational switch only. Missing or unavailable configuration keeps ordinary
// on-demand compaction and spends no daily preparation slot.
export async function isPreparedCompactionEnabled(
  userId: string,
  subscription: string,
): Promise<boolean> {
  if (!userId || !["pro", "pro-plus", "ultra", "team"].includes(subscription))
    return false;
  const enabled = await getPostHogBooleanFlagDecisionForUser(
    "agent-prepared-compaction-enabled",
    userId,
    { subscription, subscription_tier: subscription },
    { sendFeatureFlagEvents: false },
  ).catch(() => false);
  return enabled === true;
}

const BRIEF_FLAG = "agent-prepared-brief-v1";

// Only for admitted preparations. Missing assignment keeps the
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

/**
 * Emit only when an assigned prepared generation actually starts. Sends the
 * start receipt queued just before it in the same flush.
 */
export function exposePreparedPrompt(
  userId: string,
  variant: PreparedPromptVariant,
  runId: string,
) {
  phLogger.event(
    "$experiment_exposure",
    {
      userId,
      $feature_flag: BRIEF_FLAG,
      $feature_flag_response: variant,
      [`$feature/${BRIEF_FLAG}`]: variant,
      compaction_run_id: runId,
      $process_person_profile: false,
    },
    { flush: true },
  );
}

/**
 * An assigned start is flushed by the exposure that immediately follows it.
 * The Trigger run ID identifies the worker even if no terminal is ever sent.
 */
export function reportPreparedCompactionStart(
  userId: string,
  runId: string,
  promptVariant?: PreparedPromptVariant,
  triggerRunId?: string,
) {
  phLogger.event(
    "agent_prepared_compaction_started",
    {
      userId,
      compaction_run_id: runId,
      ...(typeof triggerRunId === "string" &&
        /^run_[a-z0-9]{20,32}$/.test(triggerRunId) && {
          trigger_run_id: triggerRunId,
        }),
      ...(promptVariant && { prepared_prompt_variant: promptVariant }),
      $process_person_profile: false,
    },
    { flush: !promptVariant },
  );
}

type Opportunity = PreparedCompactionReceipt & {
  userId: string;
  runId: string;
};

// Only discarded work is incremental to the normal run cost receipt. Missing
// provider usage is unknown, including when a cancellation races the response.
export function reportPreparedCompaction({
  userId,
  runId,
  promptVariant,
  outcome,
  required,
  blockingMs,
  usage,
  preparationMs,
  timeoutSource,
  failureReason,
  missingHeadingCount,
}: Opportunity) {
  const cost =
    usage?.cost ??
    (usage?.inputTokensReported
      ? calculateRawModelUsageCostDollars({
          ...usage,
          modelName: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        })
      : null);
  phLogger.event(
    "agent_prepared_compaction_outcome",
    {
      userId,
      compaction_run_id: runId,
      ...(promptVariant && {
        [`$feature/${BRIEF_FLAG}`]: promptVariant,
        prepared_prompt_variant: promptVariant,
      }),
      ...(timeoutSource && { timeout_source: timeoutSource }),
      ...(outcome === "failed" &&
        failureReason && {
          failure_reason: failureReason,
          ...(failureReason === "missing_sections" &&
            Number.isInteger(missingHeadingCount) && {
              missing_heading_count: missingHeadingCount,
            }),
        }),
      outcome,
      required,
      blocking_ms: blockingMs,
      preparation_ms: preparationMs,
      input_tokens: usage?.inputTokensReported ? usage.inputTokens : null,
      output_tokens: usage?.outputTokens,
      cache_read_tokens: usage?.cacheReadTokens,
      cost_reported: usage?.cost !== undefined,
      preparation_cost_dollars: cost,
      discarded_cost_dollars: outcome === "adopted" ? 0 : cost,
      $process_person_profile: false,
    },
    { flush: true },
  );
}
