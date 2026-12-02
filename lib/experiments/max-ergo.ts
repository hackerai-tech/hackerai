import type { PostHog } from "posthog-node";
import type { UIMessage } from "ai";
import type { ChatMode, SelectedModel, SubscriptionTier } from "@/types";
import { getPostHogFlagWithoutExposure } from "@/lib/posthog/flag-assignment";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { uiMessagesContainImageViewResult } from "@/lib/chat/multimodal-tool-result-recovery";
import {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_KEY,
  MAX_ERGO_MODEL_KEY,
} from "./max-ergo-keys";

export {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_FEEDBACK_PHASE,
  MAX_ERGO_KEY,
  MAX_ERGO_MODEL_KEY,
} from "./max-ergo-keys";

const GROK_4_6_SLUG = "x-ai/grok-4.6";
// Reuse the routing taxonomy of earlier Max trials; experiment_key isolates it.
export const MAX_ERGO_EXPOSURE_EVENT = "flash_routing_experiment_exposed";
export const MAX_ERGO_OUTCOME_EVENT = "paid_model_response_outcome";

export type MaxErgoAssignment = {
  key: typeof MAX_ERGO_KEY;
  variant: "control" | "test";
  /** Model for the first step: Ergo only for text-only test requests. */
  modelKey: typeof MAX_ERGO_MODEL_KEY | typeof GROK_4_6_BEDROCK_MODEL_KEY;
  baselineModel: typeof GROK_4_6_BEDROCK_MODEL_KEY;
  hasProviderMedia: boolean;
};

const isErgoSlug = (modelId: string) =>
  modelId === ERGO_1_SLUG || modelId === ERGO_1_CANONICAL_SLUG;

/**
 * Ergo accepts text only. Uploaded images and PDFs, or image tool results
 * anywhere in the history, keep the whole request on Grok 4.6.
 */
export function messagesNeedMaxVisionModel(messages: UIMessage[]): boolean {
  return (
    messages.some((message) =>
      message.parts?.some(
        (part) =>
          part.type === "file" &&
          ((part.mediaType ?? "").startsWith("image/") ||
            part.mediaType === "application/pdf"),
      ),
    ) || uiMessagesContainImageViewResult(messages)
  );
}

/**
 * Assign an entitled explicit Max Agent request after Max routing resolved to
 * Grok on Bedrock. A missing flag or PostHog error keeps the shipped route.
 */
export async function evaluateMaxErgo(args: {
  posthog: Pick<PostHog, "getFeatureFlagResult"> | null;
  userId: string;
  subscription: SubscriptionTier;
  mode: ChatMode;
  selectedModelOverride?: SelectedModel;
  selectedModel: string;
  hasProviderMedia: boolean;
  limitRescue?: boolean;
}): Promise<MaxErgoAssignment | undefined> {
  if (
    !args.posthog ||
    !args.userId ||
    args.mode !== "agent" ||
    args.subscription === "free" ||
    args.selectedModelOverride !== "hackerai-max" ||
    args.selectedModel !== GROK_4_6_BEDROCK_MODEL_KEY ||
    args.limitRescue
  )
    return;
  try {
    const variant = await getPostHogFlagWithoutExposure(
      args.posthog,
      MAX_ERGO_KEY,
      args.userId,
      { subscription: args.subscription, subscription_tier: args.subscription },
    );
    if (variant !== "control" && variant !== "test") return;
    return {
      key: MAX_ERGO_KEY,
      variant,
      baselineModel: GROK_4_6_BEDROCK_MODEL_KEY,
      modelKey:
        variant === "test" && !args.hasProviderMedia
          ? MAX_ERGO_MODEL_KEY
          : GROK_4_6_BEDROCK_MODEL_KEY,
      hasProviderMedia: args.hasProviderMedia,
    };
  } catch {
    return;
  }
}

/** Ergo text steps recover on Grok on Bedrock, then the existing Grok chain. */
export const isMaxErgoModel = (modelName: string | undefined): boolean =>
  modelName === MAX_ERGO_MODEL_KEY;

type Capture = Pick<PostHog, "capture">;
type Outcome = {
  outcome: "success" | "error" | "aborted";
  naturalCompletion: boolean;
  responseMessageId?: string;
  responseModel?: string;
  finishReason?: string;
  abortSource?: string;
  durationMs?: number;
  firstChunkMs?: number;
  recoveryAttempts?: number;
  recoverySucceeded?: boolean;
  handledToolFailures?: number;
  stepLimitReached?: boolean;
  usage?: Record<string, number>;
};

/**
 * One request-scoped recorder that survives provider recovery. It records
 * routing and outcomes only; it never accepts prompts, files or tool content.
 */
export class MaxModelTelemetry {
  private exposed = false;
  private terminalRecorded = false;
  private attempts = 0;
  private ergoAttempts = 0;
  private grokAttempts = 0;
  private completedSteps = 0;
  private imageToolSteps = 0;
  private toolCalls = 0;
  private readonly startedAt = Date.now();
  private readonly properties;
  hasImageInputs: boolean;
  get hasAssignedExposure() {
    return this.exposed;
  }

  constructor(
    private readonly posthog: Capture | null,
    private readonly userId: string,
    readonly assignment: MaxErgoAssignment,
    args: {
      requestId: string;
      chatId: string;
      subscription: string;
      release?: string;
      environment: string;
    },
  ) {
    this.hasImageInputs = assignment.hasProviderMedia;
    this.properties = {
      experiment_key: assignment.key,
      experiment_variant: assignment.variant,
      [`$feature/${assignment.key}`]: assignment.variant,
      experiment_request_id: args.requestId,
      request_id: args.requestId,
      message_id: args.requestId,
      chat_id: args.chatId,
      subscription_tier: args.subscription,
      mode: "agent",
      selected_model_override: "hackerai-max",
      assigned_model: assignment.modelKey,
      baseline_model: assignment.baselineModel,
      initial_input_kind: assignment.hasProviderMedia ? "media" : "text",
      experiment_release: args.release ?? "unknown",
      environment: args.environment,
      max_model_measurement_version: 2,
      $process_person_profile: false,
    };
    this.capture("max_model_routing_assigned", {}, "assignment");
  }

  /** Allowlisted attribution for shared run and usage-cost events. */
  analyticsProperties(): Record<string, string> {
    return {
      max_model_experiment_key: this.assignment.key,
      max_model_experiment_variant: this.assignment.variant,
      [`$feature/${this.assignment.key}`]: this.assignment.variant,
    };
  }

  private capture(
    event: string,
    fields: Record<string, unknown>,
    suffix: string,
  ) {
    try {
      this.posthog?.capture({
        distinctId: this.userId,
        event,
        properties: {
          ...this.properties,
          ...fields,
          $insert_id: `${this.properties.request_id}:max-model:${suffix}`,
        },
      });
    } catch {
      /* Measurement cannot interrupt a task. */
    }
  }

  providerStarted(configuredModel: string, hasImages: boolean) {
    this.hasImageInputs ||= hasImages;
    this.attempts++;
    const servesErgo = isErgoSlug(configuredModel);
    const servesGrok = configuredModel.startsWith(GROK_4_6_SLUG);
    if (servesErgo) this.ergoAttempts++;
    if (servesGrok) this.grokAttempts++;
    const fields = {
      configured_model: configuredModel,
      has_image_inputs: this.hasImageInputs,
      provider_attempt: this.attempts,
    };
    this.capture(
      "max_model_provider_started",
      fields,
      `provider:${this.attempts}`,
    );
    // Control is exposed where test would have used Ergo: a text-only Grok step.
    const assignedProvider =
      this.assignment.variant === "test"
        ? servesErgo
        : servesGrok && !this.hasImageInputs;
    if (this.exposed || !assignedProvider) return;
    this.exposed = true;
    this.capture(
      MAX_ERGO_EXPOSURE_EVENT,
      { ...fields, exposure_surface: "provider_request" },
      "exposure",
    );
  }

  providerCompleted(args: {
    responseModel?: string;
    finishReason: string;
    toolCalls: number;
    hasImageToolResults: boolean;
  }) {
    this.completedSteps++;
    this.toolCalls += args.toolCalls;
    if (args.hasImageToolResults) this.imageToolSteps++;
    this.capture(
      "max_model_provider_completed",
      {
        response_model: args.responseModel,
        finish_reason: args.finishReason,
        tool_call_count: args.toolCalls,
        has_image_tool_results: args.hasImageToolResults,
        provider_step: this.completedSteps,
      },
      `step:${this.completedSteps}`,
    );
  }

  recordTerminal(args: Outcome) {
    if (this.terminalRecorded) return;
    this.terminalRecorded = true;
    const usage = args.usage;
    this.capture(
      MAX_ERGO_OUTCOME_EVENT,
      {
        message_id: args.responseMessageId ?? this.properties.message_id,
        exposed_to_assigned_model: this.exposed,
        outcome: args.outcome,
        natural_completion: args.naturalCompletion,
        // The founder decision metric: did the user stop the response?
        user_stopped:
          args.outcome === "aborted" &&
          (args.abortSource === "user_stop" ||
            args.abortSource === "request_cancel"),
        response_model: args.responseModel,
        finish_reason: args.finishReason ?? "unknown",
        abort_source: args.abortSource,
        duration_ms:
          args.durationMs ?? Math.max(0, Date.now() - this.startedAt),
        time_to_first_chunk_ms: args.firstChunkMs,
        provider_attempt_count: this.attempts,
        ergo_attempt_count: this.ergoAttempts,
        grok_attempt_count: this.grokAttempts,
        // Ergo began, then a later attempt or step used Grok on the test arm.
        switched_to_grok:
          this.assignment.variant === "test" &&
          this.ergoAttempts > 0 &&
          this.grokAttempts > 0,
        provider_completed_step_count: this.completedSteps,
        image_tool_step_count: this.imageToolSteps,
        tool_call_count: this.toolCalls,
        provider_recovery_attempts: args.recoveryAttempts ?? 0,
        provider_recovery_succeeded: args.recoverySucceeded,
        handled_tool_failure_count: args.handledToolFailures,
        step_limit_reached: args.stepLimitReached ?? null,
        observed_cost_dollars: usage?.usage_observed_model_cost_dollars ?? null,
        discarded_retry_cost_dollars:
          usage?.usage_discarded_retry_cost_dollars ?? null,
        usage_model_calls_started: usage?.usage_model_calls_started ?? null,
        usage_model_records: usage?.usage_model_records ?? null,
        usage_provider_cost_records: usage?.usage_provider_cost_records ?? null,
        cost_reporting_complete:
          usage !== undefined &&
          this.attempts > 0 &&
          usage.usage_model_calls_started === this.attempts &&
          usage.usage_model_records >= usage.usage_model_calls_started &&
          usage.usage_input_reported_records >=
            usage.usage_model_records + usage.usage_summary_records &&
          usage.usage_cache_read_reported_records >=
            usage.usage_model_records + usage.usage_summary_records,
      },
      "outcome",
    );
  }
}
