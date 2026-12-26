import { countMissingCompactionSections } from "./structured-summary";
import { randomUUID } from "node:crypto";
import {
  INFERENCE_CYBER_FLAG,
  INFERENCE_CYBER_MODEL_KEY,
  isInferenceConfigured,
  isInferenceCyberModel,
} from "@/lib/ai/inference";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  getPostHogBooleanFlagDecisionForUser,
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";
import type { SummarizationUsage } from "@/lib/chat/summarization/helpers";
import type { PreparedPromptVariant } from "./prepared-compaction";
import type { LatePrimaryReceipt } from "./startup-overlap";
import { InvalidCompactionSummaryError } from "./startup-compaction";
import type { ChatMode, SelectedModel, SubscriptionTier } from "@/types";
import { extractOpenRouterMetadataFromError } from "@/lib/api/openrouter-metadata";
import type { AgentContextPolicy } from "@/lib/ai/agent-context-budget";
import { getSafeProviderErrorCode } from "@/lib/ai/inference-request-recovery";
import { describeBedrockToolPairing } from "@/lib/ai/openrouter-tool-pairing-diagnostic";

function historyEstimateBand(tokens: number) {
  if (tokens < 100_000) return "lt_100k";
  if (tokens < 200_000) return "lt_200k";
  if (tokens < 400_000) return "lt_400k";
  return "gte_400k";
}

export const COMPACTION_POLICY_VERSION = "deepseek_morph_cache_v1";
export const COMPACTION_FALLBACK_MODEL = "model-glm-5.3-flash";
/** Primary compaction model: 1M-context DeepSeek V4.1 Flash routed to morph/fp8 first. */
export const DEEPSEEK_COMPACTION_PRIMARY_MODEL =
  DEEPSEEK_FLASH_LATEST_MODEL_KEY;
// Keep per-model policy labels so compaction monitoring cannot mix cohorts.
export const MAX_CONTEXT_COMPACTION_POLICY_VERSION =
  "max_deepseek_morph_cache_v1";
export const PRO_CONTEXT_COMPACTION_POLICY_VERSION =
  "pro_deepseek_morph_cache_v1";
// Paid Auto/Fast 480K context shares the expanded summary input policy,
// under its own labels so its compactions never mix with Pro/Max.
export const PAID_480K_CONTEXT_COMPACTION_POLICY_VERSION =
  "paid_480k_deepseek_morph_cache_v1";
export const MAX_CONTEXT_SUMMARY_INPUT_TOKENS = 484_000;
// Checkpoint instruction for an ordinary foreground paid 480K Flash
// compaction. Separate from the prepared-compaction experiment.
const FOREGROUND_BRIEF_FLAG = "agent-foreground-brief-v1";
const FOREGROUND_BRIEF_PLANS: readonly string[] = [
  "pro",
  "pro-plus",
  "ultra",
  "team",
];
export const COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS = 16_384;
type CompactionModel =
  | typeof DEEPSEEK_FLASH_LATEST_MODEL_KEY
  | typeof DEEPSEEK_FLASH_LEGACY_MODEL_KEY
  | typeof INFERENCE_CYBER_MODEL_KEY
  | typeof COMPACTION_FALLBACK_MODEL;
export type CompactionSelection = {
  model: CompactionModel;
  fallbackModel?: CompactionModel;
  largeSummary?: boolean;
  expandedAgentContext?: boolean;
  policy:
    | typeof COMPACTION_POLICY_VERSION
    | typeof MAX_CONTEXT_COMPACTION_POLICY_VERSION
    | typeof PRO_CONTEXT_COMPACTION_POLICY_VERSION
    | typeof PAID_480K_CONTEXT_COMPACTION_POLICY_VERSION;
  flagEnabled: boolean | null;
};

// Both adapters send OpenAI chat messages. Only use the shared pairing
// counts, never Bedrock-specific ID or name restrictions. An unmatched
// call is evidence about the request, not a diagnosis of the rejection.
function rejectedSummaryShape(error: unknown) {
  let current = error;
  for (let depth = 0; depth <= 4; depth++) {
    if (!current || typeof current !== "object") break;
    const record = current as Record<string, unknown>;
    current = record.cause;
    if (record.statusCode === 400) {
      const body = Object.getOwnPropertyDescriptor(
        record,
        "requestBodyValues",
      )?.value;
      const counts = describeBedrockToolPairing(body);
      if (counts.evidence === "unavailable") continue;
      return {
        summary_pairing_evidence: counts.evidence,
        summary_message_count: counts.message_count,
        summary_tool_call_count: counts.assistant_tool_call_count,
        summary_unmatched_calls: counts.unmatched_tool_call_count,
        summary_unmatched_results: counts.unmatched_tool_result_count,
        summary_duplicate_calls_in_turn:
          counts.duplicate_tool_call_id_in_turn_count,
        summary_duplicate_results: counts.duplicate_tool_result_id_count,
      };
    }
  }
}

/** Capture provider classifications without storing response bodies or user content. */
function compactionProviderFailure(
  error: unknown,
  depth = 0,
): {
  provider_status_code?: number;
  provider_error_code?: string;
} {
  if (depth > 4 || typeof error !== "object" || error === null) return {};
  const record = error as Record<string, unknown>;
  const status = record.statusCode;
  // Shared exact allowlist, including Inference's capacity_exceeded.
  const code = getSafeProviderErrorCode(record);
  return {
    ...compactionProviderFailure(record.cause, depth + 1),
    ...(typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? { provider_status_code: status }
      : {}),
    ...(code ? { provider_error_code: code } : {}),
  };
}

// Missing sections catch plain refusal prose; headings cannot prove fidelity.
export function hasStructuredCompactionSummary(text: string, mode: ChatMode) {
  return countMissingCompactionSections(text, mode) === 0;
}

/** Kept in AgentStreamState so provider retries and repeated compactions share assignment. */
export class CompactionModelPolicy {
  private assignment?: Promise<CompactionSelection>;
  private foregroundVariant?: Promise<PreparedPromptVariant | undefined>;

  constructor(
    private readonly context: {
      userId: string;
      runId: string;
      chatId: string | null;
      mode: ChatMode;
      subscription: SubscriptionTier;
      baselineModel: string;
      selectedModel?: SelectedModel;
      /** Existing shouldUncensorResponse result, never the continuation signal. */
      platformAuthorized: boolean;
      /** Shorthand for the `expanded` policy, retained for subagent callers. */
      expandedAgentContext?: boolean;
      /** The top-level run's resolved policy; takes precedence over the shorthand. */
      agentContextPolicy?: AgentContextPolicy;
      onDiscardedUsage: (usage: SummarizationUsage) => void;
    },
  ) {}

  resolve(): Promise<CompactionSelection> {
    return (this.assignment ??= this.evaluate());
  }

  /**
   * Silent per-run assignment for paid 480K Agent runs; never rejects. The
   * caller decides whether a compaction is eligible and exposes on dispatch.
   * Unknown values and failed lookups keep the default instruction.
   */
  foregroundPromptVariant(): Promise<PreparedPromptVariant | undefined> {
    return (this.foregroundVariant ??= this.evaluateForegroundVariant());
  }

  private async evaluateForegroundVariant() {
    const { userId, mode, subscription, agentContextPolicy } = this.context;
    if (
      !userId ||
      mode !== "agent" ||
      agentContextPolicy !== "paid_480k" ||
      !FOREGROUND_BRIEF_PLANS.includes(subscription)
    )
      return undefined;
    try {
      const value = await getPostHogFeatureFlagVariantForUser(
        FOREGROUND_BRIEF_FLAG,
        userId,
        {
          sendFeatureFlagEvents: false,
          personProperties: { subscription, subscription_tier: subscription },
        },
      );
      return value === "control" || value === "concise" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async evaluate(): Promise<CompactionSelection> {
    const policy =
      this.context.mode !== "agent"
        ? "baseline"
        : (this.context.agentContextPolicy ??
          (this.context.expandedAgentContext ? "expanded" : "baseline"));
    const paidContext = policy === "paid_480k";
    const expandedAgentContext = policy !== "baseline";
    const policyVersion = paidContext
      ? PAID_480K_CONTEXT_COMPACTION_POLICY_VERSION
      : expandedAgentContext
        ? this.context.selectedModel === "hackerai-pro"
          ? PRO_CONTEXT_COMPACTION_POLICY_VERSION
          : MAX_CONTEXT_COMPACTION_POLICY_VERSION
        : COMPACTION_POLICY_VERSION;
    // DeepSeek V4.1 Flash (morph/fp8 first, 1M context) runs primary for both
    // cache-aligned in-run compaction and cold startup checkpoints. When
    // Inference Cyber is enabled, keep it as the immediate abliterated fallback
    // before GLM 5.3 Flash.
    const inferenceFallbackEnabled =
      isInferenceConfigured() &&
      (await getPostHogBooleanFlagDecisionForUser(
        INFERENCE_CYBER_FLAG,
        this.context.userId,
        {
          subscription: this.context.subscription,
          subscription_tier: this.context.subscription,
        },
        { sendFeatureFlagEvents: false },
      )) === true;
    return {
      model: DEEPSEEK_COMPACTION_PRIMARY_MODEL,
      ...(inferenceFallbackEnabled && {
        fallbackModel: INFERENCE_CYBER_MODEL_KEY,
      }),
      largeSummary: true,
      policy: policyVersion,
      flagEnabled: inferenceFallbackEnabled,
      ...(expandedAgentContext && { expandedAgentContext: true }),
    };
  }

  start(assignment: CompactionSelection, scope: "durable" | "run_scoped") {
    const properties = {
      userId: this.context.userId,
      compaction_policy: assignment.policy,
      summary_output_16k: true,
      compaction_flag_key:
        isInferenceCyberModel(assignment.model) ||
        isInferenceCyberModel(assignment.fallbackModel)
          ? INFERENCE_CYBER_FLAG
          : null,
      compaction_flag_enabled: assignment.flagEnabled,
      compaction_moderation_selected: this.context.platformAuthorized,
      compaction_run_id: this.context.runId,
      compaction_id: randomUUID(),
      chat_id: this.context.chatId,
      mode: this.context.mode,
      subscription_tier: this.context.subscription,
      baseline_model: this.context.baselineModel,
      assigned_model: assignment.model,
      persistence: scope,
      telemetry_version: 9,
      $process_person_profile: false,
    };
    phLogger.event("compaction_model_started", properties);
    let attempts = 0;
    let fallbackUsed = false;
    // Set only once the assigned primary request is dispatched. Later
    // fallback attempts keep the label; attempt_index/served_model separate them.
    let foregroundVariant: PreparedPromptVariant | undefined;
    const foregroundProperties = () =>
      foregroundVariant && {
        foreground_prompt_variant: foregroundVariant,
        [`$feature/${FOREGROUND_BRIEF_FLAG}`]: foregroundVariant,
      };
    const startedAt = Date.now();
    return {
      onDiscardedUsage: this.context.onDiscardedUsage,
      exposeForegroundPrompt: (variant: PreparedPromptVariant) => {
        if (foregroundVariant) return;
        foregroundVariant = variant;
        phLogger.event(
          "$experiment_exposure",
          {
            userId: this.context.userId,
            $feature_flag: FOREGROUND_BRIEF_FLAG,
            $feature_flag_response: variant,
            [`$feature/${FOREGROUND_BRIEF_FLAG}`]: variant,
            compaction_id: properties.compaction_id,
            compaction_run_id: properties.compaction_run_id,
            $process_person_profile: false,
          },
          { flush: true },
        );
      },
      attempt: (
        model: string,
        outcome: "completed" | "error" | "aborted",
        durationMs: number,
        usage?: SummarizationUsage,
        failureReason?:
          | InvalidCompactionSummaryError["reason"]
          | "provider_error"
          | "timeout"
          | "canceled"
          // A first startup attempt finished after its limit, before this one.
          | "superseded",
        error?: unknown,
        options?: { cacheAlignedPrefix?: boolean; historyTokens?: number },
      ) => {
        attempts++;
        // A timed-out preparation can send the very first foreground request to recovery.
        fallbackUsed ||= attempts > 1 || model !== assignment.model;
        const errorMetadata = extractOpenRouterMetadataFromError(error);
        const failure = compactionProviderFailure(error);
        const history = options?.historyTokens;
        phLogger.event("compaction_model_attempt_finished", {
          ...properties,
          ...foregroundProperties(),
          attempt_index: attempts,
          served_model: model,
          cache_aligned_prefix: options?.cacheAlignedPrefix === true,
          ...(model === DEEPSEEK_FLASH_LATEST_MODEL_KEY &&
            history !== undefined &&
            Number.isFinite(history) &&
            history >= 0 && {
              summary_history_estimate_v1: historyEstimateBand(history),
            }),
          outcome,
          failure_reason: failureReason ?? null,
          ...(failureReason === "missing_sections" &&
            error instanceof InvalidCompactionSummaryError &&
            error.structuredFailureKind && {
              structured_summary_diagnostic_version: 1,
              structured_summary_failure_kind: error.structuredFailureKind,
            }),
          ...failure,
          ...(failure.provider_status_code === 400 &&
            !failure.provider_error_code &&
            isInferenceCyberModel(model) &&
            rejectedSummaryShape(error)),
          duration_ms: durationMs,
          input_tokens: usage?.inputTokens ?? null,
          output_tokens: usage?.outputTokens ?? null,
          cache_read_tokens: usage?.cacheReadTokens ?? null,
          usage_reported: usage?.inputTokensReported === true,
          cost_dollars: usage?.cost ?? null,
          cost_reported: usage?.cost !== undefined,
          upstream_provider:
            usage?.upstreamProvider ??
            errorMetadata.provider_name?.slice(0, 80) ??
            null,
          generation_id:
            usage?.generationId ??
            errorMetadata.openrouter_generation_id?.slice(0, 128) ??
            null,
          finish_reason: usage?.finishReason ?? null,
          reasoning_tokens: usage?.reasoningTokens ?? null,
        });
      },
      // An exposed compaction flushes its attempt receipts with this outcome.
      finish: (
        outcome: "completed" | "error" | "aborted",
        model?: string,
        latePrimary?: LatePrimaryReceipt,
      ) => {
        const finished = {
          ...properties,
          ...foregroundProperties(),
          outcome,
          served_model: model ?? null,
          attempt_count: attempts,
          fallback_used: fallbackUsed,
          primary_success:
            outcome === "completed" && attempts === 1 && !fallbackUsed,
          duration_ms: Date.now() - startedAt,
          // The attempt event already reported this call as a timeout at its
          // limit. What it did afterwards belongs here, not in a second event.
          ...(latePrimary && {
            late_primary_outcome: latePrimary.outcome,
            late_primary_duration_ms: latePrimary.durationMs,
            late_primary_cost_dollars: latePrimary.usage?.cost ?? null,
          }),
        };
        if (foregroundVariant)
          phLogger.event("compaction_model_finished", finished, {
            flush: true,
          });
        else phLogger.event("compaction_model_finished", finished);
      },
    };
  }
}
