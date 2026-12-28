import {
  AGENT_MODEL_CONTEXT_FLAG,
  type AgentModelContextVariant,
  type AgentModelContextFlag,
} from "@/lib/experiments/agent-model-context";
import {
  agentRunEventUuid,
  agentRunRegionProperties,
  modelRecoveryAnalyticsProperties,
  type AgentRunRegions,
} from "@/lib/analytics/agent-run-reporting";
import {
  localRecoveryAnalyticsProperties,
  localStopAnalyticsProperties,
  type LocalRunRecoverySummary,
} from "@/lib/chat/local-connection-stop";
import {
  resumeAnalyticsProperties,
  type AgentResumeTrigger,
} from "@/lib/chat/manual-agent-resume";
import {
  FREE_ASK_DEEPSEEK_1214_KEY,
  FREE_ASK_MODEL_OUTCOME_EVENT,
} from "@/lib/experiments/free-ask-deepseek-1214";
import { parseCloudAcquisitionStage } from "@/lib/ai/tools/utils/cloud-acquisition-budget";
/**
 * Chat Handler Wide Event Logger
 *
 * Encapsulates wide event logging for chat/agent API requests.
 * Keeps the chat handler clean by providing a simple interface.
 */

import {
  createWideEventBuilder,
  logger,
  type ChatWideEvent,
  type ProviderRequestDiagnostics,
  type WideEventBuilder,
} from "@/lib/logger";
import type { ChatApiEndpoint } from "@/lib/api/agent-endpoints";
import type { ProviderFailedImageReferenceDiagnostics } from "@/lib/ai/provider-failed-image-reference";
import type {
  ProviderImageReferenceMatchCounts,
  ProviderRequestMediaCounts,
} from "@/lib/ai/provider-request-media";
import type {
  AgentPermissionMode,
  ChatMode,
  ExtraUsageConfig,
  SandboxInfo,
  SandboxBootInfo,
} from "@/types";
import { isSubscriptionTier } from "@/types";
import type { ChatSDKError } from "@/lib/errors";
import type { ModerationTiming } from "@/lib/moderation";
import type { PostHog } from "posthog-node";
import { after } from "next/server";
import { phLogger } from "@/lib/posthog/server";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";
import type { AnalyticsRequestContext } from "@/lib/analytics/request-context";
import {
  getExperimentAnalyticsProperties,
  type ExperimentAnalyticsContext,
} from "@/lib/analytics/experiment-context";
import type { AgentStepLimitTelemetry } from "@/lib/analytics/agent-step-limit-telemetry";
import type { AbliteratedModelTelemetry } from "@/lib/analytics/abliterated-model";
import {
  ABLITERATED_EXPERIMENT_KEY,
  ABLITERATED_MAX_EXPERIMENT_KEY,
  ABLITERATED_PAID_FIRST_STEP_KEY,
  ABLITERATED_PAID_MODERATED_DEFAULT_KEY,
  ABLITERATED_PAID_THREE_STEPS_KEY,
  ABLITERATED_PAID_MODERATED_THREE_STEPS_DEFAULT_KEY,
  ABLITERATED_PRO_THREE_STEPS_KEY,
  isFreeThreeStepsPolicy,
} from "@/lib/experiments/abliteration-keys";
import { buildAgentPerformanceDiagnostics } from "@/lib/analytics/agent-performance-diagnostics";
import {
  EXTRA_USAGE_MULTIPLIER,
  extraUsagePointsToDollars,
} from "@/convex/lib/extraUsagePricing";
import {
  EXTRA_USAGE_REQUEST_MULTIPLIER,
  NORMAL_USAGE_MULTIPLIER,
  POINTS_PER_DOLLAR,
} from "@/lib/rate-limit/usage-pricing";
import type { UsageCostRecord } from "@/lib/usage-tracker";
import type { UsageLogPersistence } from "@/lib/db/actions";
import {
  knownIncurredCostLowerBound,
  usageCostEventUuid,
  usageLogProperties,
} from "@/lib/analytics/serving-cost";
import { cacheHistoryProperties } from "@/lib/analytics/cache-history";
import {
  pruneReplayProperties,
  type PruneReplay,
} from "@/lib/chat/compaction/prune-replay";
import type { SandboxSessionUsage } from "@/lib/ai/tools";
import type { TriggerRunCostBreakdown } from "@/lib/billing/trigger-run-cost";
import type { UsageDeductionResult } from "@/lib/rate-limit";
import type { BudgetAbortDetails } from "@/lib/chat/budget-monitor";
import {
  extractOpenRouterMetadataFromError,
  mergeOpenRouterMetadata,
  type OpenRouterModelMetadata,
} from "@/lib/api/openrouter-metadata";
import {
  extractErrorDetails,
  extractRetryAttempts,
  getProviderErrorCategory,
  getProviderStatusCode,
  type ProviderErrorCategory,
} from "@/lib/utils/error-utils";
import {
  getLimitPressureContext,
  getLimitTypeForCapReason,
  type LimitCapReason,
} from "@/lib/limit-pressure";

export const USAGE_SETTLEMENT_SUCCESS_SAMPLE_RATE = 0.005;
export const AGENT_PERFORMANCE_LOG_SAMPLE_RATE = 0.01;
export const USAGE_PRICING_VERSION = `request-${NORMAL_USAGE_MULTIPLIER.toFixed(2)}-extra-${EXTRA_USAGE_REQUEST_MULTIPLIER.toFixed(2)}-v2`;

const usagePricingAnalyticsProperties = {
  usage_pricing_version: USAGE_PRICING_VERSION,
  request_usage_multiplier: NORMAL_USAGE_MULTIPLIER,
  included_usage_multiplier: NORMAL_USAGE_MULTIPLIER,
  extra_usage_multiplier: EXTRA_USAGE_REQUEST_MULTIPLIER,
  extra_usage_balance_multiplier: EXTRA_USAGE_MULTIPLIER,
  effective_extra_usage_multiplier: Number(
    (EXTRA_USAGE_REQUEST_MULTIPLIER * EXTRA_USAGE_MULTIPLIER).toFixed(4),
  ),
} as const;

const telemetrySampleBucket = (id: string): number => {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 10_000;
};

export const isUsageSettlementSuccessSampled = (
  usageSettlementId: string,
): boolean =>
  telemetrySampleBucket(usageSettlementId) <
  USAGE_SETTLEMENT_SUCCESS_SAMPLE_RATE * 10_000;

export const isAgentPerformanceLogSampled = (runId: string): boolean =>
  telemetrySampleBucket(`agent-performance:${runId}`) <
  AGENT_PERFORMANCE_LOG_SAMPLE_RATE * 10_000;

export interface ChatLoggerConfig {
  chatId: string;
  endpoint: ChatApiEndpoint;
  requestId?: string;
}

export interface RequestDetails {
  mode: ChatMode;
  isRegenerate: boolean;
}

export interface UserContext {
  id: string;
  subscription: string;
  region?: string;
}

export interface ChatContext {
  messageCount: number;
  estimatedInputTokens: number;
  isNewChat: boolean;
  fileCount?: number;
  imageCount?: number;
  notesEnabled: boolean;
}

export interface RateLimitContext {
  pointsDeducted?: number;
  extraUsagePointsDeducted?: number;
  monthly?: { remaining: number; limit: number };
  remaining?: number;
  subscription: string;
}

export interface StreamResult {
  finishReason?: string;
  wasAborted: boolean;
  wasPreemptiveTimeout: boolean;
  hadSummarization: boolean;
}

function posthogProviderException(
  error: unknown,
  details: Record<string, unknown>,
  providerErrorFingerprint?: string,
): Error {
  const message = getPostHogProviderExceptionMessage(
    details,
    providerErrorFingerprint,
  );
  if (!(error instanceof Error)) {
    const enriched = new Error(message);
    const errorName = details.errorName;
    if (
      typeof errorName === "string" &&
      errorName.length > 0 &&
      errorName !== "UnknownError"
    ) {
      enriched.name = errorName;
    }
    return enriched;
  }
  const enriched = new Error(message);
  enriched.name = error.name;
  if (typeof details.errorStack === "string") {
    enriched.stack = details.errorStack;
  }
  // Do not attach the original provider error as a cause. AI SDK errors carry
  // enumerable responseBody/data fields, and telemetry transports may traverse
  // or serialize those properties even when the top-level message is safe.
  return enriched;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const IMAGE_DIAGNOSTIC_SHARED_KEYS = [
  "user_image_parts",
  "tool_image_parts",
  "url_expiry_hint_expired_images",
  "url_expiry_hint_near_images",
  "url_expiry_hint_later_images",
  "url_expiry_hint_unknown_images",
  "user_url_images_with_file_reference_match",
  "user_url_images_without_file_reference_match",
] as const;

const IMAGE_DIAGNOSTIC_MEDIA_KEYS = [
  "url_images",
  ...IMAGE_DIAGNOSTIC_SHARED_KEYS,
] as const satisfies readonly (keyof ProviderRequestMediaCounts)[];

const IMAGE_DIAGNOSTIC_MATCH_KEYS = [
  "image_parts",
  ...IMAGE_DIAGNOSTIC_SHARED_KEYS,
] as const satisfies readonly (keyof ProviderImageReferenceMatchCounts)[];

const FAILED_IMAGE_REFERENCE_STATUSES: Record<
  ProviderFailedImageReferenceDiagnostics["status"],
  true
> = {
  matched: true,
  unmatched: true,
  redacted: true,
  unavailable: true,
  ambiguous: true,
  bounded: true,
  unreadable: true,
};

const FAILED_IMAGE_REFERENCE_CANDIDATE_COUNTS: Record<
  NonNullable<ProviderFailedImageReferenceDiagnostics["candidate_count"]>,
  true
> = { none: true, one: true, multiple: true };

// Only the failing SDK call can identify the response. Never combine a
// wrapper's status with a previous attempt's headers or inspect the body.
function openRouterForbiddenResponse(error: unknown) {
  try {
    if (
      !(error instanceof Error) ||
      error.name !== "AI_APICallError" ||
      !("statusCode" in error) ||
      error.statusCode !== 403 ||
      !("url" in error) ||
      (error.url !== "https://openrouter.ai/api/v1/chat/completions" &&
        error.url !== "https://us.openrouter.ai/api/v1/chat/completions")
    )
      return;
    // The AI SDK extracts fetch headers into a lowercase string record.
    const headers = "responseHeaders" in error && error.responseHeaders;
    if (!headers || typeof headers !== "object") return "unknown";
    if ("cf-mitigated" in headers && headers["cf-mitigated"] === "challenge")
      return "challenge";
    const type = "content-type" in headers && headers["content-type"];
    if (typeof type !== "string" || !type) return "unknown";
    switch (type.split(";", 1)[0].trim().toLowerCase()) {
      case "text/html":
        return "html";
      case "application/json":
        return "json";
      default:
        return "other";
    }
  } catch {
    // An unreadable diagnostic must not replace the original failure.
    return;
  }
}

/**
 * Flat, parseable image-fetch evidence for a rejected provider request. The
 * PostHog OTLP exporter truncates each attribute to 2,000 characters and keeps
 * at most 80 attributes, so the nested provider_request can arrive as invalid
 * JSON or be dropped. This projection holds only safe-integer counts and closed
 * enums (worst case well under 2,000 characters); callers place it beside
 * request_id, ahead of variable-length error fields. Never add URLs or text.
 */
const getProviderImageDiagnostic = (
  category: ProviderErrorCategory,
  providerRequest: ProviderRequestDiagnostics | undefined,
): Record<string, number | string> | undefined => {
  if (category !== "provider_4xx") return undefined;
  try {
    const media = providerRequest?.media_counts;
    if (!media || !isCount(media.url_images) || media.url_images === 0)
      return undefined;

    const diagnostic: Record<string, number | string> = {};
    for (const key of IMAGE_DIAGNOSTIC_MEDIA_KEYS) {
      const value = media[key];
      if (isCount(value)) diagnostic[key] = value;
    }
    const failed = providerRequest.failed_image_reference;
    const status = failed?.status;
    if (
      failed &&
      typeof status === "string" &&
      FAILED_IMAGE_REFERENCE_STATUSES[status] === true
    ) {
      diagnostic.failed_reference_status = status;
      const candidateCount = failed.candidate_count;
      if (
        typeof candidateCount === "string" &&
        FAILED_IMAGE_REFERENCE_CANDIDATE_COUNTS[candidateCount] === true
      )
        diagnostic.failed_reference_candidate_count = candidateCount;
      for (const key of IMAGE_DIAGNOSTIC_MATCH_KEYS) {
        const value = failed.matches?.[key];
        if (isCount(value)) diagnostic[`failed_reference_${key}`] = value;
      }
    }
    return diagnostic;
  } catch {
    // Optional diagnostics cannot prevent the underlying error from being logged.
    return undefined;
  }
};

const truncateLogString = (value: string, maxLength = 500): string =>
  value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;

const COMPACT_CHAT_ERROR_METADATA_KEYS = [
  "db_operation",
  "db_error_name",
  "db_error_message",
  "db_error_code",
  "db_cause_error_code",
  "db_failure_stage",
  "finish_reason",
  "message_role",
  "mode",
  "parts_size_kb",
  "part_count",
  "largest_part_type",
  "largest_part_size_kb",
  "tool_part_count",
  "data_part_count",
  "reasoning_chars",
  "was_aborted",
  "was_preemptive_timeout",
  "empty_prompt",
  "truncation_dropped_all_messages",
  "empty_after_processing",
  "existing_messages_count",
  "new_messages_count",
  "all_messages_count",
  "total_tokens_before",
  "max_tokens",
  "file_ids_count",
  "largest_file_token",
  "processing_input_message_count",
  "processing_input_user_message_count",
  "processing_input_assistant_message_count",
  "processing_input_system_message_count",
  "processing_input_other_role_message_count",
  "processing_input_empty_parts_message_count",
  "processing_input_part_count",
  "processing_input_text_part_count",
  "processing_input_nonempty_text_part_count",
  "processing_input_file_part_count",
  "processing_input_file_with_url_count",
  "processing_input_file_with_file_id_count",
  "processing_input_local_desktop_file_part_count",
  "processing_input_local_desktop_file_with_local_path_count",
  "processing_input_local_desktop_file_missing_local_path_count",
  "processing_input_ui_only_part_count",
  "processing_input_step_start_part_count",
  "processing_input_reasoning_part_count",
  "processing_input_nonempty_reasoning_part_count",
  "processing_input_tool_part_count",
  "processing_input_data_part_count",
  "processing_input_other_part_count",
  "processing_input_regenerate",
  "processing_input_auto_continue",
  "processing_input_sandbox_preference",
  "capReason",
  "limitType",
  "costGuardrail",
  "paidMonthlyExhaustion",
  "upgradeAvailable",
  "addCreditAvailable",
  "primaryCta",
  "eligibleCtas",
  "resetTimestamp",
  "providerErrorCategory",
  "providerStatusCode",
  "providerErrorRetriable",
  "paidDailyFreeAllowance",
  "upload_failure_kind",
  "upload_failure_phase",
  "upload_failure_reason",
  "upload_failure_cause",
  "upload_failure_transient_sandbox_command",
  "upload_failure_sandbox_readiness_reason",
  "upload_failure_sandbox_provider",
  "upload_failure_error_name",
  "upload_failure_error_code",
  "upload_failure_error_http_status",
  "upload_failure_error_request_id",
  "upload_failure_error_retryable",
  "upload_failure_protocol",
  "upload_failure_url_length",
  "upload_retried_after_reconnect",
  "localSandboxFallbackBlocked",
  "sandboxFallbackReason",
  "requestedPreference",
  "actualSandbox",
] as const;

const compactChatErrorMetadata = (
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (!metadata) return undefined;

  const compact: Record<string, unknown> = {};
  for (const key of COMPACT_CHAT_ERROR_METADATA_KEYS) {
    const value = metadata[key];
    if (value !== undefined) compact[key] = value;
  }
  const acquisitionStage =
    metadata.upload_failure_phase === "acquisition"
      ? parseCloudAcquisitionStage(metadata.upload_failure_acquisition_stage)
      : undefined;
  if (acquisitionStage)
    compact.upload_failure_acquisition_stage = acquisitionStage;

  return Object.keys(compact).length > 0 ? compact : undefined;
};

const isRetriableChatSDKError = (error: ChatSDKError): boolean =>
  error.type === "rate_limit" ||
  error.metadata?.providerErrorRetriable === true ||
  error.metadata?.upload_failure_transient_sandbox_command === true;

const providerErrorEventName = (category: ProviderErrorCategory): string =>
  category === "content_blocked"
    ? "provider_content_blocked"
    : category === "stream_terminated"
      ? "provider_stream_terminated"
      : "provider_streaming_error";

const providerErrorMessage = (category: ProviderErrorCategory): string =>
  category === "content_blocked"
    ? "Provider content blocked"
    : category === "stream_terminated"
      ? "Provider stream terminated"
      : category === "timeout"
        ? "Provider stream timeout"
        : "Provider streaming error";

const SYNTHETIC_SSE_JSON_ERROR_MESSAGE = "JSON error injected into SSE stream";

const sanitizeProviderFingerprintPart = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, "_")
    .slice(0, 160);

const buildProviderErrorFingerprint = (details: {
  category: ProviderErrorCategory;
  origin?: "browser_handoff_read";
  statusCode?: number;
  requestedModelSlug?: string;
  modelProviderSlug?: string;
  providerName?: string;
}): string => {
  const providerPart = details.providerName ?? details.modelProviderSlug;
  return [
    "provider_error",
    details.category,
    details.statusCode ? `status_${details.statusCode}` : undefined,
    details.origin ? `origin_${details.origin}` : undefined,
    providerPart
      ? `provider_${sanitizeProviderFingerprintPart(providerPart)}`
      : undefined,
    details.requestedModelSlug
      ? `model_${sanitizeProviderFingerprintPart(details.requestedModelSlug)}`
      : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join("|");
};

const providerCategoryDiagnosticMessage = (
  category: ProviderErrorCategory,
  statusCode?: number,
): string => {
  const suffix = statusCode ? ` (${statusCode})` : "";
  switch (category) {
    case "rate_limited":
      return `Provider rate limited${suffix}`;
    case "content_blocked":
      return `Provider content blocked${suffix}`;
    case "provider_5xx":
      return `Provider server error${suffix}`;
    case "provider_4xx":
      return `Provider request rejected${suffix}`;
    case "stream_terminated":
      return "Provider stream terminated";
    case "timeout":
      return "Provider stream timeout";
    case "unknown":
      return "Provider streaming error";
  }
};

const providerWideErrorType = (
  category: ProviderErrorCategory | undefined,
): string => {
  if (category === "content_blocked") return "ProviderContentBlocked";
  if (category === "stream_terminated") return "ProviderStreamTerminated";
  if (category === "timeout") return "ProviderTimeout";
  if (category) return "ProviderError";
  return "UnexpectedError";
};

const getProviderDiagnosticMessage = (
  details: Record<string, unknown>,
): string => {
  for (const key of ["providerRawError", "providerErrorMessage"] as const) {
    const value = details[key];
    if (typeof value === "string" && value.length > 0 && value !== "undefined")
      return value;
  }

  const errorMessage = details.errorMessage;
  if (
    typeof errorMessage === "string" &&
    errorMessage.length > 0 &&
    errorMessage !== "undefined"
  ) {
    if (errorMessage !== SYNTHETIC_SSE_JSON_ERROR_MESSAGE) {
      return errorMessage;
    }

    const category = getProviderErrorCategory(details);
    if (category !== "unknown") {
      return providerCategoryDiagnosticMessage(
        category,
        getProviderStatusCode(details),
      );
    }
  }

  return "Provider streaming error";
};

const getPostHogProviderExceptionMessage = (
  details: Record<string, unknown>,
  providerErrorFingerprint?: string,
): string => {
  const message = getProviderDiagnosticMessage(details);
  return details.errorMessage === SYNTHETIC_SSE_JSON_ERROR_MESSAGE &&
    providerErrorFingerprint
    ? `${message} [${providerErrorFingerprint}]`
    : message;
};

const isRetriableProviderCategory = (
  category: ProviderErrorCategory,
): boolean =>
  category === "rate_limited" ||
  category === "provider_5xx" ||
  category === "stream_terminated" ||
  category === "timeout";

const shouldCaptureProviderException = (
  category: ProviderErrorCategory,
): boolean => category !== "stream_terminated" && category !== "timeout";

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const getModelProviderSlug = (modelSlug: string | undefined) =>
  modelSlug?.includes("/") ? modelSlug.split("/", 1)[0] : undefined;

type ExtraUsageTelemetryContext = {
  enabled?: boolean;
  hasBalance?: boolean;
  balanceDollars?: number;
  monthlyCapDollars?: number;
  monthlySpentDollars?: number;
  monthlyRemainingDollars?: number;
  autoReloadEnabled?: boolean;
};

const numberMetadata = (
  metadata: Record<string, unknown> | undefined,
  key: string,
): number | undefined => {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
};

const booleanMetadata = (
  metadata: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined => {
  const value = metadata?.[key];
  return typeof value === "boolean" ? value : undefined;
};

const extraUsageTelemetryFromConfig = (
  extraUsageConfig: ExtraUsageConfig | undefined,
): ExtraUsageTelemetryContext | undefined =>
  extraUsageConfig
    ? {
        enabled: extraUsageConfig.enabled,
        hasBalance: extraUsageConfig.hasBalance,
        balanceDollars: extraUsageConfig.balanceDollars,
        monthlyCapDollars: extraUsageConfig.monthlyCapDollars,
        monthlySpentDollars: extraUsageConfig.monthlySpentDollars,
        monthlyRemainingDollars: extraUsageConfig.monthlyRemainingDollars,
        autoReloadEnabled: extraUsageConfig.autoReloadEnabled,
      }
    : undefined;

const extraUsageTelemetryFromMetadata = (
  metadata: Record<string, unknown> | undefined,
): ExtraUsageTelemetryContext | undefined => {
  const enabled = booleanMetadata(metadata, "extraUsageEnabled");
  const hasBalance = booleanMetadata(metadata, "extraUsageHasBalance");
  const autoReloadEnabled = booleanMetadata(
    metadata,
    "extraUsageAutoReloadEnabled",
  );
  const balanceDollars = numberMetadata(metadata, "extraUsageBalanceDollars");
  const monthlyCapDollars = numberMetadata(
    metadata,
    "extraUsageMonthlyCapDollars",
  );
  const monthlySpentDollars = numberMetadata(
    metadata,
    "extraUsageMonthlySpentDollars",
  );
  const monthlyRemainingDollars = numberMetadata(
    metadata,
    "extraUsageMonthlyRemainingDollars",
  );

  if (
    enabled === undefined &&
    hasBalance === undefined &&
    autoReloadEnabled === undefined &&
    balanceDollars === undefined &&
    monthlyCapDollars === undefined &&
    monthlySpentDollars === undefined &&
    monthlyRemainingDollars === undefined
  ) {
    return undefined;
  }

  return {
    enabled,
    hasBalance,
    balanceDollars,
    monthlyCapDollars,
    monthlySpentDollars,
    monthlyRemainingDollars,
    autoReloadEnabled,
  };
};

const getAgentBillingStopReason = (
  capReason: LimitCapReason,
  extraUsage: ExtraUsageTelemetryContext | undefined,
):
  | "monthly_included_exhausted"
  | "extra_usage_balance_empty"
  | "extra_usage_balance_insufficient"
  | "monthly_extra_usage_spending_cap_hit"
  | "auto_reload_failed"
  | "billing_unavailable"
  | "team_extra_usage_guardrail"
  | "unknown" => {
  if (capReason === "extra_usage_cap") {
    return "monthly_extra_usage_spending_cap_hit";
  }
  if (capReason === "auto_reload_failed") return "auto_reload_failed";
  if (capReason === "billing_unavailable") return "billing_unavailable";
  if (
    capReason === "team_member_cap" ||
    capReason === "team_member_disabled" ||
    capReason === "team_pool_disabled"
  ) {
    return "team_extra_usage_guardrail";
  }
  if (capReason === "monthly_exhausted") {
    if (extraUsage?.enabled && !extraUsage.autoReloadEnabled) {
      return (extraUsage.balanceDollars ?? 0) > 0
        ? "extra_usage_balance_insufficient"
        : "extra_usage_balance_empty";
    }
    return "monthly_included_exhausted";
  }
  return "unknown";
};

/**
 * Creates a chat logger instance for tracking wide events
 */
export function createChatLogger(config: ChatLoggerConfig) {
  const builder = createWideEventBuilder(
    config.chatId,
    config.endpoint,
    config.requestId,
  );

  // Cache identity/context fields so emitChatError can fire discrete PostHog
  // events without forcing the call site to thread them through. Populated by
  // the corresponding setX methods below.
  let userId: string | undefined;
  let subscription: string | undefined;
  let mode: ChatMode | undefined;
  let monthlyRemainingPercent: number | undefined;
  let extraUsageTelemetry: ExtraUsageTelemetryContext | undefined;
  let lastProviderErrorCategory: ProviderErrorCategory | undefined;
  let lastProviderErrorStatusCode: number | undefined;
  const setModelResponse = (
    responseModel: string | undefined,
    openRouterMetadata?: OpenRouterModelMetadata,
  ) => {
    if (responseModel) {
      builder.setActualModel(responseModel);
    }
    if (openRouterMetadata) {
      builder.setOpenRouterMetadata(openRouterMetadata);
    }
  };

  return {
    /**
     * Correlation/model fields safe to copy into lifecycle logs.
     */
    getDiagnosticContext() {
      return builder.getDiagnosticContext();
    },

    getRequestId() {
      return builder.getDiagnosticContext().request_id;
    },

    /**
     * Set initial request details
     */
    setRequestDetails(details: RequestDetails) {
      mode = details.mode;
      builder.setRequestDetails(details);
    },

    /**
     * Set user context
     */
    setUser(user: UserContext) {
      userId = user.id;
      subscription = user.subscription;
      builder.setUser(user);
    },

    /**
     * Set chat context and model
     */
    setChat(chat: ChatContext, model: string) {
      builder.setChat(chat);
      builder.setModel(model);
    },

    /**
     * Set rate limit and extra usage context
     */
    setRateLimit(
      context: RateLimitContext,
      extraUsageConfig?: ExtraUsageConfig,
    ) {
      monthlyRemainingPercent = context.monthly
        ? Math.round((context.monthly.remaining / context.monthly.limit) * 100)
        : undefined;
      builder.setExtraUsage(extraUsageConfig);
      builder.setRateLimit({
        pointsDeducted: context.pointsDeducted,
        extraUsagePointsDeducted: context.extraUsagePointsDeducted,
        monthlyRemainingPercent,
        freeRemaining:
          context.subscription === "free" ? context.remaining : undefined,
      });
      extraUsageTelemetry = extraUsageTelemetryFromConfig(extraUsageConfig);
    },

    /**
     * Start stream timing
     */
    startStream() {
      builder.startStream();
    },

    /**
     * Record the first model chunk (first call wins within a request)
     */
    markFirstChunk() {
      builder.markFirstChunk();
    },

    /**
     * Set sandbox execution info
     */
    setSandbox(info: ChatWideEvent["sandbox"] | null) {
      if (info) {
        builder.setSandbox(info);
      }
    },

    /**
     * Record sandbox boot timing (first call wins within a request).
     */
    setSandboxBoot(info: SandboxBootInfo) {
      builder.setSandboxBoot(info);
    },

    /**
     * Record a tool call
     */
    recordToolCall(name: string, sandboxType?: string) {
      builder.recordToolCall(name, sandboxType);
    },

    /**
     * Set model and usage from stream response
     */
    setStreamResponse(
      responseModel: string | undefined,
      usage: Record<string, unknown> | undefined,
      openRouterMetadata?: OpenRouterModelMetadata,
    ) {
      setModelResponse(responseModel, openRouterMetadata);
      builder.setUsage(usage, openRouterMetadata?.openrouter_is_byok);
    },

    /**
     * Preserve the latest completed model/provider attribution before the
     * whole stream finishes, so abort and timeout logs can still identify it.
     */
    setModelResponse,

    recordProviderModelCall: (
      entry: Parameters<typeof builder.recordProviderModelCall>[0],
    ) => {
      builder.recordProviderModelCall(entry);
    },

    /**
     * Record Anthropic prompt repair before provider call.
     */
    recordAnthropicPromptRepair(repair: {
      action: "appended_continue" | "trimmed";
      reason:
        "useful_assistant_tail" | "no_useful_content" | "dangling_tool_call";
      trailingAssistantContentTypes?: string[];
      model: string;
    }) {
      builder.recordAnthropicPromptRepair(repair);
      phLogger.event("anthropic_prompt_repaired", {
        userId,
        chat_id: config.chatId,
        endpoint: config.endpoint,
        mode,
        subscription,
        model: repair.model,
        action: repair.action,
        reason: repair.reason,
        trailing_assistant_content_types: repair.trailingAssistantContentTypes,
      });
    },

    /**
     * Record that OpenRouter served a configured fallback model.
     */
    recordModelFallback(fallback: {
      requested: string | undefined;
      served: string;
      chain: string[];
      model: string;
    }) {
      builder.recordModelFallback({
        served: fallback.served,
        chain: fallback.chain,
      });
      phLogger.event("model_fallback_served", {
        userId,
        chat_id: config.chatId,
        endpoint: config.endpoint,
        mode,
        subscription,
        configured_model: fallback.model,
        requested_model: fallback.requested,
        served_model: fallback.served,
        fallback_chain: fallback.chain,
      });
    },

    /**
     * Record sanitized provider request shape for later error diagnosis.
     */
    recordProviderRequestDiagnostics(diagnostics: ProviderRequestDiagnostics) {
      builder.setProviderRequestDiagnostics(diagnostics);
    },

    /**
     * Set cache metrics for the wide event
     */
    setCacheMetrics(metrics: {
      cacheHitRate: number | null;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }) {
      builder.setCacheMetrics(metrics);
    },

    /**
     * Record a provider streaming error. Fans out to:
     *   - Vercel runtime logs (structured JSON via logger.warn/logger.error)
     *   - PostHog telemetry (warnings for transport closes, exceptions for errors)
     *   - The wide event (had_provider_error + provider_error fields)
     *
     * Does NOT change outcome — emitSuccess/emitChatError still decides that.
     */
    recordProviderError(
      error: unknown,
      context: {
        mode?: string;
        model?: string;
        requestedModelSlug?: string;
        fallbackModelSlugs?: string[];
        userId?: string;
        subscription?: string;
        providerRequest?: ProviderRequestDiagnostics;
        openRouterMetadata?: OpenRouterModelMetadata;
      },
    ) {
      const details = extractErrorDetails(error);
      const browserHandoffRead = details.errorOrigin === "browser_handoff_read";
      // prepareStep can fail before a provider call. Its context still describes
      // the previous request, which cannot identify the owner of a safety read.
      const {
        providerRequest,
        openRouterMetadata: providedOpenRouterMetadata,
        ...providerContext
      } = browserHandoffRead
        ? {
            mode: context.mode,
            userId: context.userId,
            subscription: context.subscription,
          }
        : context;
      const openRouterMetadata: OpenRouterModelMetadata = browserHandoffRead
        ? {}
        : mergeOpenRouterMetadata(
            providedOpenRouterMetadata ?? {},
            extractOpenRouterMetadataFromError(error),
          );
      const attempts = extractRetryAttempts(error);
      const category = getProviderErrorCategory(details);
      const providerStatusCode = getProviderStatusCode(details);
      const diagnosticMessage = getProviderDiagnosticMessage(details);
      const providerName = browserHandoffRead
        ? undefined
        : nonEmptyString(details.providerName);
      const attributedProviderName =
        nonEmptyString(openRouterMetadata.provider_name) ?? providerName;
      const configuredModel =
        nonEmptyString(providerContext.model) ??
        nonEmptyString(providerRequest?.model);
      const requestedModelSlug =
        nonEmptyString(providerContext.requestedModelSlug) ??
        nonEmptyString(providerRequest?.requested_model_slug);
      const modelProviderSlug = getModelProviderSlug(requestedModelSlug);
      const openrouterGenerationId = browserHandoffRead
        ? undefined
        : nonEmptyString(
            openRouterMetadata.openrouter_generation_id ??
              details.openrouterGenerationId,
          );
      const providerErrorFingerprint = buildProviderErrorFingerprint({
        category,
        origin:
          details.errorOrigin === "browser_handoff_read"
            ? "browser_handoff_read"
            : undefined,
        statusCode: providerStatusCode,
        requestedModelSlug,
        modelProviderSlug,
        providerName: attributedProviderName,
      });
      const normalizedProviderContext = {
        ...(browserHandoffRead && {
          selected_model: undefined,
          requested_model_slug: undefined,
          model_provider_slug: undefined,
        }),
        // Clear response-level attribution inherited from diagnostic context.
        // A previous successful step does not identify this failed call.
        response_model: nonEmptyString(
          openRouterMetadata.openrouter_selected_model,
        ),
        provider_name: attributedProviderName,
        provider_name_source: attributedProviderName
          ? "openrouter_error_metadata"
          : undefined,
        ...(configuredModel && { configured_model: configuredModel }),
        ...(requestedModelSlug && { requested_model_slug: requestedModelSlug }),
        ...(modelProviderSlug && { model_provider_slug: modelProviderSlug }),
        openrouter_generation_id: openrouterGenerationId,
        openrouter_request_id: openRouterMetadata.openrouter_request_id,
        openrouter_upstream_id: openRouterMetadata.openrouter_upstream_id,
      };
      lastProviderErrorCategory = category;
      lastProviderErrorStatusCode = providerStatusCode;

      const logContext = {
        ...builder.getDiagnosticContext(),
        event: providerErrorEventName(category),
        chat_id: config.chatId,
        endpoint: config.endpoint,
        provider_error_category: category,
        ...providerContext,
        ...details,
        ...normalizedProviderContext,
        provider_attribution_available: attributedProviderName !== undefined,
        provider_diagnostic_message: diagnosticMessage,
        provider_error_fingerprint: providerErrorFingerprint,
        ...(providerStatusCode && { provider_status_code: providerStatusCode }),
        ...(attempts && { provider_attempts: attempts }),
        ...(providerRequest && { provider_request: providerRequest }),
      };

      if (!shouldCaptureProviderException(category)) {
        logger.warn(providerErrorMessage(category), logContext);
      } else {
        logger.error(
          providerErrorMessage(category),
          error instanceof Error ? error : undefined,
          logContext,
        );
      }

      const providerImageDiagnostic = getProviderImageDiagnostic(
        category,
        providerRequest,
      );
      const forbiddenResponse =
        !browserHandoffRead && providerStatusCode === 403
          ? openRouterForbiddenResponse(error)
          : undefined;
      const phContext = {
        ...builder.getDiagnosticContext(),
        // Keep within the first OTLP attributes; see getProviderImageDiagnostic.
        ...(forbiddenResponse && {
          openrouter_403_response_v1: forbiddenResponse,
        }),
        ...(providerImageDiagnostic && {
          provider_image_diagnostic_v1: providerImageDiagnostic,
        }),
        event: providerErrorEventName(category),
        chatId: config.chatId,
        endpoint: config.endpoint,
        providerErrorCategory: category,
        ...providerContext,
        ...details,
        ...normalizedProviderContext,
        provider_attribution_available: attributedProviderName !== undefined,
        providerDiagnosticMessage: diagnosticMessage,
        providerErrorFingerprint,
        ...(providerStatusCode && { providerStatusCode }),
        ...(attempts && { provider_attempts: attempts }),
        ...(providerRequest && { provider_request: providerRequest }),
      };

      if (!shouldCaptureProviderException(category)) {
        phLogger.warn(providerErrorMessage(category), phContext);
      } else {
        phLogger.error(providerErrorMessage(category), {
          error: posthogProviderException(
            error,
            details,
            providerErrorFingerprint,
          ),
          ...phContext,
        });
      }

      builder.markProviderError({
        category,
        statusCode: providerStatusCode,
        url: details.providerUrl as string | undefined,
        reason: (error as { reason?: string })?.reason,
        message: diagnosticMessage,
        retriable:
          typeof details.isRetryable === "boolean"
            ? details.isRetryable
            : isRetriableProviderCategory(category),
        providerName: attributedProviderName,
        providerNameSource: attributedProviderName
          ? "openrouter_error_metadata"
          : undefined,
        configuredModel,
        requestedModelSlug,
        modelProviderSlug,
        openrouterGenerationId,
        openrouterRequestId: openRouterMetadata.openrouter_request_id,
        openrouterUpstreamId: openRouterMetadata.openrouter_upstream_id,
        providerErrorFingerprint,
        attempts,
      });
    },

    /**
     * Finalize and emit success event
     */
    emitSuccess(result: StreamResult) {
      builder.setStreamResult(result);
      if (result.wasAborted) {
        builder.setAborted();
      } else {
        builder.setSuccess();
      }
      logger.info(builder.build());
    },

    /**
     * Finalize and emit error event for ChatSDKError
     */
    emitChatError(error: ChatSDKError) {
      const cause =
        typeof error.cause === "string"
          ? truncateLogString(error.cause)
          : undefined;

      builder.setError({
        type: "ChatSDKError",
        code: `${error.type}:${error.surface}`,
        message: error.message,
        cause,
        statusCode: error.statusCode,
        retriable: isRetriableChatSDKError(error),
        metadata: compactChatErrorMetadata(error.metadata),
      });
      logger.info(builder.build());

      if (error.type === "rate_limit" && subscription) {
        const capReason =
          (error.metadata?.capReason as LimitCapReason | undefined) ??
          "unknown";
        const resetTimestamp = error.metadata?.resetTimestamp as
          number | undefined;
        const subscriptionTier = isSubscriptionTier(subscription)
          ? subscription
          : undefined;
        const pressure = subscriptionTier
          ? getLimitPressureContext({
              subscription: subscriptionTier,
              capReason,
            })
          : {
              limitType: getLimitTypeForCapReason(capReason),
              costGuardrail: false,
              paidMonthlyExhaustion: false,
              upgradeAvailable: false,
              addCreditAvailable: false,
              primaryCta: undefined,
              eligibleCtas: [],
            };
        const paidDailyFreeAllowance =
          error.metadata?.paidDailyFreeAllowance &&
          typeof error.metadata.paidDailyFreeAllowance === "object"
            ? (error.metadata.paidDailyFreeAllowance as Record<string, unknown>)
            : undefined;
        const rateLimitExtraUsageTelemetry =
          extraUsageTelemetry ??
          extraUsageTelemetryFromMetadata(error.metadata);

        phLogger.event(
          PAID_FUNNEL_EVENTS.limitHit,
          paidFunnelProperties({
            userId,
            subscription_tier: subscription,
            mode,
            limit_type: pressure.limitType,
            cap_reason: capReason,
            monthly_remaining_percent: monthlyRemainingPercent,
            reset_timestamp: resetTimestamp,
            cost_guardrail: pressure.costGuardrail,
            paid_monthly_exhaustion: pressure.paidMonthlyExhaustion,
            upgrade_available: pressure.upgradeAvailable,
            add_credit_available: pressure.addCreditAvailable,
            primary_cta: pressure.primaryCta,
            eligible_ctas: pressure.eligibleCtas,
            paid_daily_free_allowance_available:
              paidDailyFreeAllowance?.available,
            paid_daily_free_allowance_unavailable_reason:
              paidDailyFreeAllowance?.unavailableReason,
            paid_daily_free_allowance_requests_today:
              paidDailyFreeAllowance?.requestsUsed,
            paid_daily_free_allowance_cost_used_today_dollars:
              paidDailyFreeAllowance?.costUsedDollars,
            paid_daily_free_allowance_cost_remaining_dollars:
              paidDailyFreeAllowance?.costRemainingDollars,
            paid_daily_free_allowance_cost_limit_dollars:
              paidDailyFreeAllowance?.costLimitDollars,
            chat_id: config.chatId,
            endpoint: config.endpoint,
            $set: {
              subscription_tier: subscription,
              last_limit_hit_at: new Date().toISOString(),
              ...(pressure.paidMonthlyExhaustion && {
                paid_monthly_last_exhausted_at: new Date().toISOString(),
                paid_monthly_last_exhausted_tier: subscription,
              }),
            },
          }),
        );

        if (mode === "agent" && subscription !== "free") {
          phLogger.event("agent_billing_stop", {
            userId,
            user_id: userId,
            subscription,
            subscription_tier: subscription,
            mode,
            endpoint: config.endpoint,
            chat_id: config.chatId,
            cap_reason: capReason,
            limit_type: pressure.limitType,
            billing_stop_reason: getAgentBillingStopReason(
              capReason,
              rateLimitExtraUsageTelemetry,
            ),
            mid_stream: false,
            monthly_remaining_percent: monthlyRemainingPercent,
            reset_timestamp: resetTimestamp,
            cost_guardrail: pressure.costGuardrail,
            add_credit_available: pressure.addCreditAvailable,
            primary_cta: pressure.primaryCta,
            eligible_ctas: pressure.eligibleCtas,
            extra_usage_enabled: rateLimitExtraUsageTelemetry?.enabled,
            extra_usage_has_balance: rateLimitExtraUsageTelemetry?.hasBalance,
            extra_usage_balance_dollars:
              rateLimitExtraUsageTelemetry?.balanceDollars,
            extra_usage_auto_reload_enabled:
              rateLimitExtraUsageTelemetry?.autoReloadEnabled,
            extra_usage_monthly_remaining_dollars:
              rateLimitExtraUsageTelemetry?.monthlyRemainingDollars,
            monthly_spending_cap_remaining_dollars:
              rateLimitExtraUsageTelemetry?.monthlyRemainingDollars,
            $set: {
              subscription_tier: subscription,
              last_agent_billing_stop_at: new Date().toISOString(),
            },
          });
        }
      }
    },

    /**
     * Finalize and emit error event for unexpected or previously recorded
     * provider errors.
     */
    emitUnexpectedError(error: unknown) {
      const details = extractErrorDetails(error);
      const inferredProviderCategory = getProviderErrorCategory(details);
      const providerCategory =
        lastProviderErrorCategory ??
        (inferredProviderCategory !== "unknown"
          ? inferredProviderCategory
          : undefined);
      const diagnosticMessage = getProviderDiagnosticMessage(details);
      const message =
        diagnosticMessage !== "Provider streaming error"
          ? diagnosticMessage
          : "Unknown error occurred";

      if (!providerCategory) {
        logger.error(
          "Unexpected error in chat route",
          error instanceof Error ? error : undefined,
          { event: "chat_route_unexpected_error", chatId: config.chatId },
        );
      }

      builder.setError({
        type: providerWideErrorType(providerCategory),
        message,
        statusCode: lastProviderErrorStatusCode ?? 503,
        retriable: providerCategory
          ? isRetriableProviderCategory(providerCategory)
          : false,
      });
      logger.info(builder.build());
    },

    /**
     * Get recorded tool calls
     */
    getToolCalls() {
      return builder.getToolCalls();
    },

    /**
     * Get the underlying builder (for advanced use cases)
     */
    getBuilder(): WideEventBuilder {
      return builder;
    },
  };
}

export type ChatLogger = ReturnType<typeof createChatLogger>;

export function captureAgentBudgetAbort({
  posthog,
  userId,
  subscription,
  chatId,
  endpoint,
  mode,
  selectedModel,
  selectedModelOverride,
  configuredModelId,
  responseModel,
  isAutoContinue,
  details,
}: {
  posthog: PostHog | null;
  userId: string;
  subscription: string;
  chatId: string;
  endpoint: ChatApiEndpoint;
  mode: ChatMode;
  selectedModel: string;
  selectedModelOverride?: string;
  configuredModelId?: string;
  responseModel?: string;
  isAutoContinue?: boolean;
  details: BudgetAbortDetails & { model?: string };
}) {
  if (mode !== "agent") return;

  const properties = {
    user_id: userId,
    subscription,
    subscription_tier: subscription,
    chat_id: chatId,
    endpoint,
    mode,
    model: selectedModel,
    selected_model: selectedModel,
    selected_model_override: selectedModelOverride,
    configured_model: configuredModelId,
    response_model: responseModel,
    active_model: details.model,
    is_auto_continue: isAutoContinue === true,
    cap_reason: details.capReason,
    billing_stop_reason: details.billingStopReason,
    mid_stream: true,
    projected_cost_dollars: details.projectedCostDollars,
    overflow_dollars: details.overflowDollars,
    monthly_limit_dollars: details.monthlyLimitDollars,
    monthly_remaining_dollars_at_start: details.monthlyRemainingDollarsAtStart,
    extra_usage_enabled: details.extraUsageEnabled,
    extra_usage_has_balance: details.extraUsageHasBalance,
    extra_usage_balance_dollars: details.extraUsageBalanceDollars,
    extra_usage_auto_reload_enabled: details.extraUsageAutoReloadEnabled,
    extra_usage_monthly_remaining_dollars:
      details.extraUsageMonthlyRemainingDollars,
    monthly_spending_cap_remaining_dollars:
      details.extraUsageMonthlyRemainingDollars,
    extra_usage_available: details.extraUsageAvailable,
    $set: {
      subscription_tier: subscription,
      last_agent_billing_stop_at: new Date().toISOString(),
    },
  };

  posthog?.capture({
    distinctId: userId,
    event: "agent_mid_stream_budget_aborted",
    properties,
  });

  console.info(
    JSON.stringify({
      level: "info",
      event: "agent_mid_stream_budget_aborted",
      service: "chat-handler",
      timestamp: new Date().toISOString(),
      ...properties,
      $set: undefined,
    }),
  );
}

/**
 * Capture aggregated tool usage to PostHog at end of request.
 * One event is emitted per request with a JSON tool-count map so exact tool
 * totals remain queryable without one billable event per tool.
 */
export function captureToolCalls({
  posthog,
  chatLogger,
  userId,
  mode,
  triggerRunId,
}: {
  posthog: PostHog | null;
  chatLogger: ChatLogger | undefined;
  userId: string;
  mode: ChatMode;
  triggerRunId?: string;
}) {
  if (!posthog || !chatLogger) return;
  const toolCalls = chatLogger.getToolCalls();
  if (toolCalls.length === 0) return;

  const aggregatedToolCalls = new Map<
    string,
    { name: string; count: number }
  >();

  for (const tool of toolCalls) {
    const existing = aggregatedToolCalls.get(tool.name);
    if (existing) {
      existing.count += 1;
      continue;
    }
    aggregatedToolCalls.set(tool.name, { name: tool.name, count: 1 });
  }

  const tools = Array.from(aggregatedToolCalls.values());
  posthog.capture({
    distinctId: userId,
    event: "hackerai-tool_usage",
    properties: {
      mode,
      toolCountsByName: JSON.stringify(
        Object.fromEntries(tools.map((tool) => [tool.name, tool.count])),
      ),
      totalCount: toolCalls.length,
      distinctToolCount: tools.length,
      ...(triggerRunId && { trigger_run_id: triggerRunId }),
      tool_usage_event_version: 2,
      $process_person_profile: false,
    },
  });
}

export type AgentRunOutcome = "success" | "aborted" | "error";

export type AgentAbortSource =
  | "budget_wrapup"
  | "budget_exhausted"
  | "agent_spend_cap"
  | "elapsed_timeout"
  | "user_wait_timeout"
  | "user_wait_failed"
  | "approval_timeout"
  | "browser_handoff_abandoned"
  | "user_stop"
  | "request_cancel"
  | "unknown";

export function resolveAgentAbortSource({
  outcome,
  stoppedDueToBudgetExhaustion = false,
  stoppedDueToAgentRunSpendCap = false,
  stoppedDueToElapsedTimeout = false,
  userStopRequested = false,
  budgetWrapUp = false,
  requestCancelled = false,
  stopSource,
}: {
  outcome: AgentRunOutcome;
  stoppedDueToBudgetExhaustion?: boolean;
  stoppedDueToAgentRunSpendCap?: boolean;
  stoppedDueToElapsedTimeout?: boolean;
  userStopRequested?: boolean;
  budgetWrapUp?: boolean;
  requestCancelled?: boolean;
  stopSource?: import("@/lib/chat/agent-stop-signal").AgentStopSignalSource;
}): AgentAbortSource | undefined {
  if (outcome !== "aborted") return undefined;
  if (stopSource === "browser_handoff_abandoned")
    return "browser_handoff_abandoned";
  if (stoppedDueToBudgetExhaustion) return "budget_exhausted";
  if (stoppedDueToAgentRunSpendCap) return "agent_spend_cap";
  if (stoppedDueToElapsedTimeout) return "elapsed_timeout";
  if (stopSource === "wait_for_user_timeout") return "user_wait_timeout";
  if (stopSource === "wait_for_user") return "user_wait_failed";
  if (stopSource === "approval_timeout") return "approval_timeout";
  if (userStopRequested) return "user_stop";
  if (requestCancelled) return "request_cancel";
  if (budgetWrapUp) return "budget_wrapup";
  return "unknown";
}

type AgentCompletionAnalyticsArgs = {
  agentModelContextVariant?: AgentModelContextVariant;
  agentModelContextFlag?: AgentModelContextFlag;
  cacheHistoryTelemetry?: import("@/lib/analytics/cache-history").CacheHistoryTelemetry;
  usageMeasurement?: ReturnType<
    import("@/lib/usage-tracker").UsageTracker["measurementProperties"]
  >;
  // Every completion path must explicitly forward its request telemetry.
  abliteratedProviderSummary:
    ReturnType<AbliteratedModelTelemetry["getSummary"]> | undefined;
  posthog: PostHog | null;
  userId: string;
  chatId: string;
  endpoint: ChatApiEndpoint;
  mode: ChatMode;
  subscription: string;
  sandboxInfo: SandboxInfo | null;
  outcome: AgentRunOutcome;
  hasResponseContent: boolean;
  responseMessageId?: string;
  abortSource?: AgentAbortSource;
  chatLogger: ChatLogger | undefined;
  selectedModel: string;
  configuredModelId: string;
  responseModel?: string;
  fallbackServed?: boolean;
  finishReason?: string;
  budgetAbortDetails?: BudgetAbortDetails;
  agentPermissionMode?: AgentPermissionMode;
  triggerRunId?: string;
  triggerUsageDurationMs?: number;
  triggerTotalCostUsd?: number;
  startupTimingVersion?: 1;
  routePreTriggerDurationMs?: number;
  triggerTaskStartLatencyMs?: number;
  taskToFirstModelStartMs?: number;
  requestToFirstModelStartMs?: number;
  requestToFirstModelChunkMs?: number;
  startupCompactionVariant?: import("@/lib/chat/summarization/startup-compaction").StartupCompactionVariant;
  startupCompactionFallbackUsed?: boolean;
  startupSubphaseTimingVersion?: 1;
  startupSummaryGenerationDurationMs?: number;
  startupTranscriptSavingDurationMs?: number;
  startupSandboxContextDurationMs?: number;
  startupMessageSerializationDurationMs?: number;
  approvalWaitCount?: number;
  approvalWaitDurationMs?: number;
  activeModelStreamDurationMs?: number;
  activeTerminalWaitDurationMs?: number;
  activeSandboxRecoveryDurationMs?: number;
  handledToolFailureCount?: number;
  messageCount?: number;
  estimatedInputTokens?: number;
  attachmentCount?: number;
  imageAttachmentCount?: number;
  isNewChat?: boolean;
  hadSummarization?: boolean;
  isAutoContinue?: boolean;
  stepLimitTelemetry?: AgentStepLimitTelemetry;
  pruneReplay?: PruneReplay;
  budgetFinishAssignment?: boolean | null;
  budgetFinishResult?: "model" | "fallback";
  experiment?: ExperimentAnalyticsContext;
  upstreamProvider?: string;
  providerErrorProvider?: string;
  providerErrorCategory?: string;
  providerErrorStatusCode?: number;
  providerRecoveryAttempts?: number;
  providerRecoveryModels?: readonly string[];
  providerRecoverySucceeded?: boolean;
  /** OpenRouter provider slugs a recovery leg excluded. */
  providerRecoveryIgnoredProviders?: readonly string[];
  /** A recovery leg left an unidentified provider on a fresh session. */
  providerRecoverySessionReset?: boolean;
  /** Model of the recovery leg that served the final response. */
  providerRecoveryServedModel?: string;
  /** First abort reason; only a constructed error contributes closed fields. */
  localConnectionLostError?: unknown;
  /** Added by run reporting; only its own history contributes closed fields. */
  modelRecoveryHistory?: unknown;
  /** Final retry synthesized an empty-answer error after a finish continuation. */
  finishContinuationTerminalEmpty?: boolean;
  /** Added by run reporting: outages the watched local host recovered from. */
  localRecoverySummary?: LocalRunRecoverySummary;
  /** Added by run reporting: the manual-resume stop this run resumed. */
  resumeFromFinishReason?: string;
  resumeTrigger?: AgentResumeTrigger;
  /** Added by run reporting: the project the task belongs to, if any. */
  projectId?: string;
  /** Added by run reporting: general-delegation tools were available. */
  generalDelegationAvailable?: boolean;
  /** Added by run reporting. */
  regions?: AgentRunRegions;
};

export function captureAgentRun({
  agentModelContextFlag = AGENT_MODEL_CONTEXT_FLAG,
  agentModelContextVariant,
  cacheHistoryTelemetry,
  usageMeasurement,
  abliteratedProviderSummary,
  posthog,
  userId,
  chatId,
  mode,
  subscription,
  sandboxInfo,
  outcome,
  abortSource,
  selectedModel,
  configuredModelId,
  responseModel,
  fallbackServed,
  finishReason,
  budgetAbortDetails,
  agentPermissionMode,
  triggerRunId,
  triggerUsageDurationMs,
  triggerTotalCostUsd,
  startupTimingVersion,
  routePreTriggerDurationMs,
  triggerTaskStartLatencyMs,
  taskToFirstModelStartMs,
  requestToFirstModelStartMs,
  requestToFirstModelChunkMs,
  startupCompactionVariant,
  startupCompactionFallbackUsed,
  startupSubphaseTimingVersion,
  startupSummaryGenerationDurationMs,
  startupTranscriptSavingDurationMs,
  startupSandboxContextDurationMs,
  startupMessageSerializationDurationMs,
  approvalWaitCount,
  approvalWaitDurationMs,
  activeModelStreamDurationMs,
  activeTerminalWaitDurationMs,
  activeSandboxRecoveryDurationMs,
  handledToolFailureCount,
  messageCount,
  estimatedInputTokens,
  attachmentCount,
  imageAttachmentCount,
  isNewChat,
  hadSummarization,
  isAutoContinue,
  stepLimitTelemetry,
  pruneReplay,
  budgetFinishAssignment,
  budgetFinishResult,
  experiment,
  upstreamProvider,
  providerErrorProvider,
  providerErrorCategory,
  providerErrorStatusCode,
  providerRecoveryAttempts,
  providerRecoveryModels,
  providerRecoverySucceeded,
  providerRecoveryIgnoredProviders,
  providerRecoverySessionReset,
  providerRecoveryServedModel,
  localConnectionLostError,
  modelRecoveryHistory,
  finishContinuationTerminalEmpty,
  localRecoverySummary,
  resumeFromFinishReason,
  resumeTrigger,
  projectId,
  generalDelegationAvailable,
  regions,
}: Omit<
  AgentCompletionAnalyticsArgs,
  | "endpoint"
  | "chatLogger"
  | "abliteratedProviderSummary"
  | "hasResponseContent"
> &
  Partial<Pick<AgentCompletionAnalyticsArgs, "abliteratedProviderSummary">>) {
  if (mode !== "agent") return;
  const performanceDiagnostics = buildAgentPerformanceDiagnostics({
    triggerUsageDurationMs,
    routePreTriggerDurationMs,
    triggerTaskStartLatencyMs,
    taskToFirstModelStartMs,
    requestToFirstModelStartMs,
    requestToFirstModelChunkMs,
    approvalWaitDurationMs,
    activeModelStreamDurationMs,
    activeTerminalWaitDurationMs,
    activeSandboxRecoveryDurationMs,
  });
  const performanceDiagnosticProperties = performanceDiagnostics
    ? {
        performance_diagnostics_version: performanceDiagnostics.version,
        initial_delay_phase: performanceDiagnostics.initialDelayPhase,
        initial_delay_phase_duration_ms:
          performanceDiagnostics.initialDelayPhaseDurationMs,
        ...(performanceDiagnostics.providerFirstChunkDurationMs !==
          undefined && {
          provider_first_chunk_duration_ms:
            performanceDiagnostics.providerFirstChunkDurationMs,
        }),
        primary_runtime_phase: performanceDiagnostics.primaryRuntimePhase,
        primary_runtime_phase_duration_ms:
          performanceDiagnostics.primaryRuntimePhaseDurationMs,
        accounted_runtime_duration_ms:
          performanceDiagnostics.accountedRuntimeDurationMs,
        ...(performanceDiagnostics.unattributedRuntimeDurationMs !==
          undefined && {
          unattributed_runtime_duration_ms:
            performanceDiagnostics.unattributedRuntimeDurationMs,
        }),
        ...(performanceDiagnostics.firstOutputSlow !== undefined && {
          first_output_slow: performanceDiagnostics.firstOutputSlow,
        }),
        ...(performanceDiagnostics.runtimeSlow !== undefined && {
          runtime_slow: performanceDiagnostics.runtimeSlow,
        }),
      }
    : undefined;

  // Keep complete percentile data on the existing completion event. Duplicate
  // diagnostic logs retain errors and a stable 1% sample of other slow runs.
  if (
    (performanceDiagnostics?.firstOutputSlow ||
      performanceDiagnostics?.runtimeSlow) &&
    (outcome === "error" ||
      isAgentPerformanceLogSampled(triggerRunId ?? chatId))
  ) {
    logger.warn("Slow agent run detected", {
      event: "agent_performance_diagnostic",
      log_sample_rate:
        outcome === "error" ? 1 : AGENT_PERFORMANCE_LOG_SAMPLE_RATE,
      service: "agent-long",
      chat_id: chatId,
      ...(triggerRunId && { trigger_run_id: triggerRunId }),
      outcome,
      subscription_tier: subscription,
      selected_model: selectedModel,
      configured_model: configuredModelId,
      ...(responseModel && { response_model: responseModel }),
      ...(upstreamProvider && { upstream_provider: upstreamProvider }),
      ...(sandboxInfo?.type && { sandbox_type: sandboxInfo.type }),
      ...(sandboxInfo?.provider && {
        sandbox_provider: sandboxInfo.provider,
      }),
      ...(triggerUsageDurationMs !== undefined && {
        trigger_usage_duration_ms: triggerUsageDurationMs,
      }),
      ...(requestToFirstModelChunkMs !== undefined && {
        request_to_first_model_chunk_ms: requestToFirstModelChunkMs,
      }),
      ...(triggerTaskStartLatencyMs !== undefined && {
        trigger_task_start_latency_ms: triggerTaskStartLatencyMs,
      }),
      ...(startupCompactionVariant !== undefined && {
        startup_compaction_variant: startupCompactionVariant,
        startup_compaction_fallback_used: startupCompactionFallbackUsed,
      }),
      ...(startupSubphaseTimingVersion !== undefined && {
        startup_subphase_timing_version: startupSubphaseTimingVersion,
      }),
      ...(startupSummaryGenerationDurationMs !== undefined && {
        startup_summary_generation_duration_ms:
          startupSummaryGenerationDurationMs,
      }),
      ...(startupTranscriptSavingDurationMs !== undefined && {
        startup_transcript_saving_duration_ms:
          startupTranscriptSavingDurationMs,
      }),
      ...(startupSandboxContextDurationMs !== undefined && {
        startup_sandbox_context_duration_ms: startupSandboxContextDurationMs,
      }),
      ...(startupMessageSerializationDurationMs !== undefined && {
        startup_message_serialization_duration_ms:
          startupMessageSerializationDurationMs,
      }),
      ...(activeModelStreamDurationMs !== undefined && {
        active_model_stream_duration_ms: activeModelStreamDurationMs,
      }),
      ...(activeTerminalWaitDurationMs !== undefined && {
        active_terminal_wait_duration_ms: activeTerminalWaitDurationMs,
      }),
      ...(approvalWaitDurationMs !== undefined && {
        approval_wait_duration_ms: approvalWaitDurationMs,
      }),
      ...(activeSandboxRecoveryDurationMs !== undefined && {
        active_sandbox_recovery_duration_ms: activeSandboxRecoveryDurationMs,
      }),
      finish_reason: finishReason || "unknown",
      run_metadata_version: 1,
      ...(abortSource && { abort_source: abortSource }),
      ...(providerErrorCategory && {
        provider_error_category: providerErrorCategory,
      }),
      ...(providerErrorStatusCode !== undefined && {
        provider_error_status_code: providerErrorStatusCode,
      }),
      ...performanceDiagnosticProperties,
      ...(messageCount !== undefined && { message_count: messageCount }),
      ...(estimatedInputTokens !== undefined && {
        estimated_input_tokens: estimatedInputTokens,
      }),
      ...(attachmentCount !== undefined && {
        attachment_count: attachmentCount,
      }),
      ...(imageAttachmentCount !== undefined && {
        image_attachment_count: imageAttachmentCount,
      }),
      ...(isNewChat !== undefined && { is_new_chat: isNewChat }),
      ...(hadSummarization !== undefined && {
        had_summarization: hadSummarization,
      }),
    });
  }

  if (!posthog) return;
  posthog.capture({
    distinctId: userId,
    event: "hackerai-agent_run",
    ...(triggerRunId && {
      uuid: agentRunEventUuid(triggerRunId, "hackerai-agent_run"),
    }),
    properties: {
      ...(agentModelContextVariant && {
        [`$feature/${agentModelContextFlag}`]: agentModelContextVariant,
      }),
      ...cacheHistoryProperties(cacheHistoryTelemetry),
      ...usageMeasurement,
      ...(handledToolFailureCount !== undefined && {
        handled_tool_failure_count: handledToolFailureCount,
      }),
      mode,
      subscription,
      subscription_tier: subscription,
      chat_id: chatId,
      ...(projectId && { project_id: projectId }),
      ...(generalDelegationAvailable && { subagent_available: true }),
      ...agentRunRegionProperties(regions),
      outcome,
      ...(outcome === "aborted" &&
        abortSource && { abort_source: abortSource }),
      selected_model: selectedModel,
      configured_model: configuredModelId,
      ...(agentPermissionMode && {
        agent_permission_mode: agentPermissionMode,
      }),
      ...(triggerRunId && { trigger_run_id: triggerRunId }),
      ...(triggerUsageDurationMs !== undefined && {
        trigger_usage_duration_ms: triggerUsageDurationMs,
      }),
      ...(triggerTotalCostUsd !== undefined && {
        trigger_total_cost_usd: triggerTotalCostUsd,
      }),
      ...(startupTimingVersion !== undefined && {
        startup_timing_version: startupTimingVersion,
      }),
      ...(routePreTriggerDurationMs !== undefined && {
        route_pre_trigger_duration_ms: routePreTriggerDurationMs,
      }),
      ...(triggerTaskStartLatencyMs !== undefined && {
        trigger_task_start_latency_ms: triggerTaskStartLatencyMs,
      }),
      ...(taskToFirstModelStartMs !== undefined && {
        task_to_first_model_start_ms: taskToFirstModelStartMs,
      }),
      ...(requestToFirstModelStartMs !== undefined && {
        request_to_first_model_start_ms: requestToFirstModelStartMs,
      }),
      ...(requestToFirstModelChunkMs !== undefined && {
        request_to_first_model_chunk_ms: requestToFirstModelChunkMs,
      }),
      ...(startupCompactionVariant !== undefined && {
        startup_compaction_variant: startupCompactionVariant,
        startup_compaction_fallback_used: startupCompactionFallbackUsed,
      }),
      ...(startupSubphaseTimingVersion !== undefined && {
        startup_subphase_timing_version: startupSubphaseTimingVersion,
      }),
      ...(startupSummaryGenerationDurationMs !== undefined && {
        startup_summary_generation_duration_ms:
          startupSummaryGenerationDurationMs,
      }),
      ...(startupTranscriptSavingDurationMs !== undefined && {
        startup_transcript_saving_duration_ms:
          startupTranscriptSavingDurationMs,
      }),
      ...(startupSandboxContextDurationMs !== undefined && {
        startup_sandbox_context_duration_ms: startupSandboxContextDurationMs,
      }),
      ...(startupMessageSerializationDurationMs !== undefined && {
        startup_message_serialization_duration_ms:
          startupMessageSerializationDurationMs,
      }),
      ...(approvalWaitCount !== undefined && {
        approval_wait_count: approvalWaitCount,
      }),
      ...(approvalWaitDurationMs !== undefined && {
        approval_wait_duration_ms: approvalWaitDurationMs,
      }),
      ...(activeModelStreamDurationMs !== undefined && {
        active_model_stream_duration_ms: activeModelStreamDurationMs,
      }),
      ...(activeTerminalWaitDurationMs !== undefined && {
        active_terminal_wait_duration_ms: activeTerminalWaitDurationMs,
      }),
      ...(activeSandboxRecoveryDurationMs !== undefined && {
        active_sandbox_recovery_duration_ms: activeSandboxRecoveryDurationMs,
      }),
      ...performanceDiagnosticProperties,
      ...(messageCount !== undefined && { message_count: messageCount }),
      ...(estimatedInputTokens !== undefined && {
        estimated_input_tokens: estimatedInputTokens,
      }),
      ...(attachmentCount !== undefined && {
        attachment_count: attachmentCount,
      }),
      ...(imageAttachmentCount !== undefined && {
        image_attachment_count: imageAttachmentCount,
      }),
      ...(isNewChat !== undefined && { is_new_chat: isNewChat }),
      ...(hadSummarization !== undefined && {
        had_summarization: hadSummarization,
      }),
      is_auto_continue: isAutoContinue ?? null,
      ...(responseModel && { response_model: responseModel }),
      ...(responseModel &&
        fallbackServed !== undefined && { fallback_served: fallbackServed }),
      // Versioned call-level evidence supersedes the old final-model flag.
      ...abliteratedProviderSummary,
      ...(abliteratedProviderSummary?.model_routing_telemetry_version === 1 && {
        legacy_fallback_served: fallbackServed,
      }),
      ...(sandboxInfo?.type && {
        sandbox_type: sandboxInfo.type,
      }),
      ...(sandboxInfo?.provider && {
        sandbox_provider: sandboxInfo.provider,
      }),
      finish_reason: finishReason || "unknown",
      run_metadata_version: 1,
      ...(upstreamProvider && { upstream_provider: upstreamProvider }),
      ...(providerErrorProvider && {
        provider_error_provider: providerErrorProvider,
      }),
      ...(providerErrorCategory && {
        provider_error_category: providerErrorCategory,
      }),
      ...(providerErrorStatusCode !== undefined && {
        provider_error_status_code: providerErrorStatusCode,
      }),
      ...(providerRecoveryAttempts !== undefined && {
        provider_recovery_attempts: providerRecoveryAttempts,
      }),
      ...(providerRecoveryModels && {
        provider_recovery_models: [...providerRecoveryModels],
      }),
      ...(providerRecoverySucceeded !== undefined && {
        provider_recovery_succeeded: providerRecoverySucceeded,
      }),
      ...(providerRecoveryIgnoredProviders?.length && {
        provider_recovery_ignored_providers: [
          ...providerRecoveryIgnoredProviders,
        ],
      }),
      ...(providerRecoverySessionReset && {
        provider_recovery_session_reset: true,
      }),
      ...(providerRecoveryServedModel && {
        provider_recovery_served_model: providerRecoveryServedModel,
      }),
      ...pruneReplayProperties(pruneReplay),
      ...(budgetFinishAssignment !== undefined && {
        budget_finish_assignment: budgetFinishAssignment ?? "unknown",
        budget_finish_result: budgetFinishResult,
      }),
      ...(stepLimitTelemetry && {
        step_limit_telemetry_version: stepLimitTelemetry.version,
        configured_max_steps: stepLimitTelemetry.configuredMaxSteps,
        agent_step_count: stepLimitTelemetry.stepCount,
        step_limit_reached: stepLimitTelemetry.stepLimitReached,
        final_step_has_text: stepLimitTelemetry.finalStepHasText,
        initial_todo_count: stepLimitTelemetry.initialTodoCount,
        initial_unfinished_todo_count:
          stepLimitTelemetry.initialUnfinishedTodoCount,
        final_todo_count: stepLimitTelemetry.finalTodoCount,
        final_unfinished_todo_count:
          stepLimitTelemetry.finalUnfinishedTodoCount,
        todo_write_count: stepLimitTelemetry.todoWriteCount,
        todo_created_this_run_count: stepLimitTelemetry.todoCreatedThisRunCount,
        todo_updated_this_run_count: stepLimitTelemetry.todoUpdatedThisRunCount,
        todo_removed_this_run_count: stepLimitTelemetry.todoRemovedThisRunCount,
        current_run_todo_count: stepLimitTelemetry.currentRunTodoCount,
        current_run_unfinished_todo_count:
          stepLimitTelemetry.currentRunUnfinishedTodoCount,
      }),
      ...(budgetAbortDetails && {
        budget_abort_cap_reason: budgetAbortDetails.capReason,
        budget_abort_billing_stop_reason: budgetAbortDetails.billingStopReason,
        budget_abort_mid_stream: budgetAbortDetails.midStream,
      }),
      ...localStopAnalyticsProperties(localConnectionLostError),
      ...localRecoveryAnalyticsProperties(
        localRecoverySummary,
        localConnectionLostError,
      ),
      ...resumeAnalyticsProperties(resumeFromFinishReason, resumeTrigger),
      ...modelRecoveryAnalyticsProperties(modelRecoveryHistory, outcome),
      ...(outcome === "error" &&
        typeof finishContinuationTerminalEmpty === "boolean" && {
          finish_continuation_terminal_empty_v1:
            finishContinuationTerminalEmpty,
        }),
      ...getExperimentAnalyticsProperties(experiment),
    },
  });
}

export function captureAgentCompletionAnalytics(
  args: AgentCompletionAnalyticsArgs,
) {
  const { posthog, userId, mode, subscription, sandboxInfo, outcome } = args;
  // Operational success only means the run finished without an unhandled error.
  // A guardrail halt, limit, or unknown finish reason is not a natural completion.
  const naturalCompletion =
    outcome === "success" &&
    args.hasResponseContent &&
    !args.stepLimitTelemetry?.stepLimitReached &&
    args.finishReason === "stop";
  if (args.experiment?.key === FREE_ASK_DEEPSEEK_1214_KEY) {
    try {
      posthog?.capture({
        distinctId: userId,
        event: FREE_ASK_MODEL_OUTCOME_EVENT,
        properties: {
          ...getExperimentAnalyticsProperties(args.experiment),
          ...args.usageMeasurement,
          chat_id: args.chatId,
          message_id: args.responseMessageId ?? args.experiment.requestId,
          mode,
          subscription_tier: subscription,
          outcome,
          has_response_content: args.hasResponseContent,
          natural_completion: naturalCompletion,
          natural_completion_version: 2,
          duration_ms:
            args.experiment.startedAt === undefined
              ? undefined
              : Math.max(0, Date.now() - args.experiment.startedAt),
          time_to_first_chunk_ms:
            args.experiment.startedAt !== undefined &&
            args.experiment.firstModelChunkAt !== undefined
              ? Math.max(
                  0,
                  args.experiment.firstModelChunkAt - args.experiment.startedAt,
                )
              : undefined,
          request_to_first_model_chunk_ms: args.requestToFirstModelChunkMs,
          active_model_stream_duration_ms: args.activeModelStreamDurationMs,
          selected_model: args.selectedModel,
          configured_model: args.configuredModelId,
          response_model: args.responseModel,
          fallback_served: args.fallbackServed,
          finish_reason: args.finishReason,
          abort_source: args.abortSource,
          provider_error_category: args.providerErrorCategory,
          provider_error_status_code: args.providerErrorStatusCode,
          provider_recovery_attempts: args.providerRecoveryAttempts,
          provider_recovery_succeeded: args.providerRecoverySucceeded,
          handled_tool_failure_count: args.handledToolFailureCount,
          step_limit_reached:
            args.stepLimitTelemetry?.stepLimitReached ?? false,
          sandbox_type: sandboxInfo?.type,
          sandbox_provider: sandboxInfo?.provider,
          $insert_id: `${args.experiment.requestId}:free-ask-1214-outcome`,
          $process_person_profile: false,
        },
      });
    } catch {
      // Outcome reporting must not interrupt persistence or billing.
    }
  }
  // A successful response with content is activation evidence; metered cost
  // alone also occurs on failed requests. Keep this separate from
  // task-completion claims. One rule qualifies both events below.
  const completedResponse =
    outcome === "success" && args.hasResponseContent && !args.isAutoContinue;
  if (completedResponse) {
    // Canonical for every plan and model policy, so a user who upgrades keeps
    // counting as an activator and their paid replies stay in guardrails.
    try {
      posthog?.capture({
        distinctId: userId,
        event: "chat_response_completed",
        properties: {
          completion_definition_version: 1,
          mode,
          subscription_tier: subscription,
          $process_person_profile: false,
        },
      });
    } catch {
      // Analytics must never interrupt response persistence.
    }
    // Legacy free-only event, kept for existing readouts.
    if (subscription === "free") {
      try {
        posthog?.capture({
          distinctId: userId,
          event: "free_response_completed",
          properties: {
            activation_definition_version: 1,
            mode,
            subscription_tier: subscription,
            $process_person_profile: false,
          },
        });
      } catch {
        // Analytics must never interrupt response persistence.
      }
    }
  }

  if (
    args.experiment?.key === ABLITERATED_EXPERIMENT_KEY ||
    args.experiment?.key === ABLITERATED_MAX_EXPERIMENT_KEY ||
    args.experiment?.key === ABLITERATED_PAID_FIRST_STEP_KEY ||
    args.experiment?.key === ABLITERATED_PAID_MODERATED_DEFAULT_KEY ||
    args.experiment?.key === ABLITERATED_PAID_THREE_STEPS_KEY ||
    args.experiment?.key ===
      ABLITERATED_PAID_MODERATED_THREE_STEPS_DEFAULT_KEY ||
    args.experiment?.key === ABLITERATED_PRO_THREE_STEPS_KEY ||
    isFreeThreeStepsPolicy(args.experiment?.key)
  ) {
    try {
      posthog?.capture({
        distinctId: userId,
        event: "abliterated_model_response_outcome",
        properties: {
          ...args.abliteratedProviderSummary,
          ...getExperimentAnalyticsProperties(args.experiment),
          ...(isFreeThreeStepsPolicy(args.experiment?.key) &&
            args.experiment && {
              ...args.usageMeasurement,
              message_id: args.responseMessageId ?? args.experiment.requestId,
              trigger_run_id: args.triggerRunId,
              natural_completion: naturalCompletion,
              natural_completion_version: 2,
              request_to_first_model_chunk_ms: args.requestToFirstModelChunkMs,
              active_model_stream_duration_ms: args.activeModelStreamDurationMs,
              approval_wait_duration_ms: args.approvalWaitDurationMs,
              handled_tool_failure_count: args.handledToolFailureCount,
              attachment_count: args.attachmentCount,
              image_attachment_count: args.imageAttachmentCount,
              sandbox_type: sandboxInfo?.type,
              sandbox_provider: sandboxInfo?.provider,
              trigger_total_cost_usd: args.triggerTotalCostUsd,
              provider_error_category: args.providerErrorCategory,
              provider_error_status_code: args.providerErrorStatusCode,
              ...(args.experiment.requestId && {
                $insert_id: `${args.experiment.requestId}:free-three-step-outcome`,
              }),
            }),
          chat_id: args.chatId,
          mode,
          subscription_tier: subscription,
          outcome,
          has_response_content: args.hasResponseContent,
          step_limit_reached:
            args.stepLimitTelemetry?.stepLimitReached ?? false,
          abort_source: args.abortSource,
          finish_reason: args.finishReason,
          configured_model: args.configuredModelId,
          response_model: args.responseModel,
          fallback_served:
            args.abliteratedProviderSummary?.model_routing_telemetry_version ===
            1
              ? args.abliteratedProviderSummary.fallback_served
              : args.fallbackServed,
          ...(args.abliteratedProviderSummary
            ?.model_routing_telemetry_version === 1 && {
            legacy_fallback_served: args.fallbackServed,
          }),
          provider_recovery_attempts: args.providerRecoveryAttempts,
          provider_recovery_succeeded: args.providerRecoverySucceeded,
          budget_abort_cap_reason: args.budgetAbortDetails?.capReason,
          $process_person_profile: false,
        },
      });
    } catch {
      /* Analytics must never interrupt response persistence. */
    }
  }
  captureAgentRun({
    agentModelContextVariant: args.agentModelContextVariant,
    agentModelContextFlag: args.agentModelContextFlag,
    cacheHistoryTelemetry: args.cacheHistoryTelemetry,
    usageMeasurement: args.usageMeasurement,
    abliteratedProviderSummary: args.abliteratedProviderSummary,
    posthog,
    userId,
    chatId: args.chatId,
    mode,
    subscription,
    sandboxInfo,
    outcome,
    abortSource: args.abortSource,
    selectedModel: args.selectedModel,
    configuredModelId: args.configuredModelId,
    responseModel: args.responseModel,
    fallbackServed: args.fallbackServed,
    finishReason: args.finishReason,
    budgetAbortDetails: args.budgetAbortDetails,
    agentPermissionMode: args.agentPermissionMode,
    triggerRunId: args.triggerRunId,
    handledToolFailureCount: args.handledToolFailureCount,
    triggerUsageDurationMs: args.triggerUsageDurationMs,
    triggerTotalCostUsd: args.triggerTotalCostUsd,
    startupTimingVersion: args.startupTimingVersion,
    routePreTriggerDurationMs: args.routePreTriggerDurationMs,
    triggerTaskStartLatencyMs: args.triggerTaskStartLatencyMs,
    taskToFirstModelStartMs: args.taskToFirstModelStartMs,
    requestToFirstModelStartMs: args.requestToFirstModelStartMs,
    requestToFirstModelChunkMs: args.requestToFirstModelChunkMs,
    startupCompactionVariant: args.startupCompactionVariant,
    startupCompactionFallbackUsed: args.startupCompactionFallbackUsed,
    startupSubphaseTimingVersion: args.startupSubphaseTimingVersion,
    startupSummaryGenerationDurationMs: args.startupSummaryGenerationDurationMs,
    startupTranscriptSavingDurationMs: args.startupTranscriptSavingDurationMs,
    startupSandboxContextDurationMs: args.startupSandboxContextDurationMs,
    startupMessageSerializationDurationMs:
      args.startupMessageSerializationDurationMs,
    approvalWaitCount: args.approvalWaitCount,
    approvalWaitDurationMs: args.approvalWaitDurationMs,
    activeModelStreamDurationMs: args.activeModelStreamDurationMs,
    activeTerminalWaitDurationMs: args.activeTerminalWaitDurationMs,
    activeSandboxRecoveryDurationMs: args.activeSandboxRecoveryDurationMs,
    messageCount: args.messageCount,
    estimatedInputTokens: args.estimatedInputTokens,
    attachmentCount: args.attachmentCount,
    imageAttachmentCount: args.imageAttachmentCount,
    isNewChat: args.isNewChat,
    hadSummarization: args.hadSummarization,
    isAutoContinue: args.isAutoContinue,
    stepLimitTelemetry: args.stepLimitTelemetry,
    pruneReplay: args.pruneReplay,
    budgetFinishAssignment: args.budgetFinishAssignment,
    budgetFinishResult: args.budgetFinishResult,
    experiment: args.experiment,
    upstreamProvider: args.upstreamProvider,
    providerErrorProvider: args.providerErrorProvider,
    providerErrorCategory: args.providerErrorCategory,
    providerErrorStatusCode: args.providerErrorStatusCode,
    providerRecoveryAttempts: args.providerRecoveryAttempts,
    providerRecoveryModels: args.providerRecoveryModels,
    providerRecoverySucceeded: args.providerRecoverySucceeded,
    providerRecoveryIgnoredProviders: args.providerRecoveryIgnoredProviders,
    providerRecoverySessionReset: args.providerRecoverySessionReset,
    providerRecoveryServedModel: args.providerRecoveryServedModel,
    localConnectionLostError: args.localConnectionLostError,
    modelRecoveryHistory: args.modelRecoveryHistory,
    finishContinuationTerminalEmpty: args.finishContinuationTerminalEmpty,
    localRecoverySummary: args.localRecoverySummary,
    resumeFromFinishReason: args.resumeFromFinishReason,
    resumeTrigger: args.resumeTrigger,
    projectId: args.projectId,
    generalDelegationAvailable: args.generalDelegationAvailable,
    regions: args.regions,
  });
}

/**
 * Capture one cost event per request with usage. In PostHog, answer
 * "how much does each user cost you?" by summing cost_dollars on
 * hackerai-usage_cost grouped by distinct_id (or user_id). Sum
 * consumption_contribution_dollars for extra-usage value consumed minus
 * provider/tool cost; subscription revenue is intentionally reported
 * separately.
 */
export function captureUsageCost({
  cacheHistoryTelemetry,
  usageMeasurement,
  posthog,
  userId,
  subscription,
  organizationId,
  chatId,
  endpoint,
  mode,
  agentPermissionMode,
  usage,
  responseModel,
  paidDailyFreeAllowance,
  usageSettlement,
  sandboxUsage,
  triggerRunUsage,
  analyticsRequestContext,
  experiment,
  triggerRunId,
  usageSettlementId,
  canceledUsageRecovery,
  usageLog,
  subagent,
  moderationTiming,
}: {
  cacheHistoryTelemetry?: import("@/lib/analytics/cache-history").CacheHistoryTelemetry;
  usageMeasurement?: ReturnType<
    import("@/lib/usage-tracker").UsageTracker["measurementProperties"]
  >;
  posthog: PostHog | null;
  userId: string;
  subscription: string;
  organizationId?: string;
  chatId: string;
  endpoint: ChatApiEndpoint;
  mode: ChatMode;
  agentPermissionMode?: AgentPermissionMode;
  usage: UsageCostRecord;
  responseModel?: string;
  paidDailyFreeAllowance?: {
    active: boolean;
    cutOff?: boolean;
    requestsToday?: number;
    costLimitDollars?: number;
    resetTimestamp?: number;
  };
  usageSettlement?: {
    id: string;
    midRunCount: number;
  };
  sandboxUsage?: SandboxSessionUsage;
  triggerRunUsage?: TriggerRunCostBreakdown;
  analyticsRequestContext?: AnalyticsRequestContext;
  fallbackServed?: boolean;
  experiment?: ExperimentAnalyticsContext;
  triggerRunId?: string;
  /** Present for every tier, including Free and allowance rescue. */
  usageSettlementId?: string;
  canceledUsageRecovery?: boolean;
  usageLog?: UsageLogPersistence | "not_applicable";
  /** Child execution costs are separate records; never add them to the parent. */
  subagent?: { id: string; parentTriggerRunId: string };
  /** The moderation call this request waited for before its first model call. */
  moderationTiming?: ModerationTiming;
}) {
  if (!posthog) return;
  const settlementId = usageSettlementId ?? usageSettlement?.id;
  const eventUuid = triggerRunId
    ? agentRunEventUuid(triggerRunId, "hackerai-usage_cost")
    : settlementId
      ? usageCostEventUuid(settlementId)
      : undefined;
  const includedUsageValueDollars =
    usage.includedPointsDeducted / POINTS_PER_DOLLAR;
  const extraUsageChargeDollars = extraUsagePointsToDollars(
    usage.extraUsagePointsDeducted,
  );
  const coveredUsageValueDollars =
    includedUsageValueDollars + extraUsageChargeDollars;
  const coveredUsageCostDollars =
    usage.includedCostDollars + usage.extraUsageCostDollars;
  const coveredUsageContributionDollars =
    coveredUsageValueDollars - coveredUsageCostDollars;
  posthog.capture({
    distinctId: userId,
    event: "hackerai-usage_cost",
    ...(eventUuid && { uuid: eventUuid }),
    properties: {
      cost_accounting_status: "recorded",
      ...(canceledUsageRecovery && { usage_settlement_source: "on_cancel" }),
      ...cacheHistoryProperties(cacheHistoryTelemetry),
      ...usageMeasurement,
      ...usageLogProperties(usageLog),
      user_id: userId,
      ...(triggerRunId && { trigger_run_id: triggerRunId }),
      ...(settlementId && { usage_settlement_id: settlementId }),
      ...(subagent && {
        cost_scope: "subagent",
        subagent_id: subagent.id,
        parent_trigger_run_id: subagent.parentTriggerRunId,
      }),
      subscription,
      subscription_tier: subscription,
      ...(organizationId && { organization_id: organizationId }),
      chat_id: chatId,
      endpoint,
      mode,
      ...(agentPermissionMode && {
        agent_permission_mode: agentPermissionMode,
      }),
      model: usage.model,
      ...(responseModel && { response_model: responseModel }),
      usage_type: usage.type,
      cost_dollars: usage.costDollars,
      included_cost_dollars: usage.includedCostDollars,
      extra_usage_cost_dollars: usage.extraUsageCostDollars,
      uncovered_cost_dollars: usage.uncoveredCostDollars,
      included_points_deducted: usage.includedPointsDeducted,
      extra_usage_points_deducted: usage.extraUsagePointsDeducted,
      usage_economics_version: 2,
      ...usagePricingAnalyticsProperties,
      included_usage_value_dollars: includedUsageValueDollars,
      extra_usage_charge_dollars: extraUsageChargeDollars,
      covered_usage_value_dollars: coveredUsageValueDollars,
      covered_usage_cost_dollars: coveredUsageCostDollars,
      covered_usage_contribution_dollars: coveredUsageContributionDollars,
      ...(coveredUsageValueDollars > 0 && {
        covered_usage_margin_ratio:
          coveredUsageContributionDollars / coveredUsageValueDollars,
      }),
      consumption_contribution_dollars:
        extraUsageChargeDollars - usage.costDollars,
      uncovered_points: usage.uncoveredPoints,
      usage_deduction_failed: usage.usageDeductionFailed,
      ...(usage.usageDeductionOutcomeUnknown && {
        usage_deduction_outcome_unknown: true,
      }),
      usage_deduction_failure_reason: usage.usageDeductionFailureReason,
      model_cost_dollars: usage.modelCostDollars,
      non_model_cost_dollars: usage.nonModelCostDollars,
      ...(usage.billedCostDollars !== undefined && {
        billed_cost_dollars: usage.billedCostDollars,
      }),
      ...(usage.billedModelCostDollars !== undefined && {
        billed_model_cost_dollars: usage.billedModelCostDollars,
      }),
      ...(sandboxUsage && {
        sandbox_cost_accounting_version: 2,
        sandbox_cost_source: "request_runtime_rate",
        sandbox_cost_dollars: sandboxUsage.totalCostDollars,
        sandbox_e2b_runtime_ms: sandboxUsage.e2bRuntimeMs,
        sandbox_e2b_cost_dollars: sandboxUsage.e2bCostDollars,
      }),
      ...(triggerRunUsage && {
        trigger_run_cost_accounting_version: 1,
        trigger_run_cost_source: "trigger_usage_api",
        trigger_run_cost_dollars: triggerRunUsage.totalCostDollars,
        trigger_compute_cost_dollars: triggerRunUsage.computeCostDollars,
        trigger_base_cost_dollars: triggerRunUsage.baseCostDollars,
        trigger_usage_duration_ms: triggerRunUsage.durationMs,
        // Taken at settlement; the run keeps computing afterwards.
        trigger_cost_is_final: false,
      }),
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      total_tokens: usage.totalTokens,
      cache_read_tokens: usage.cacheReadTokens ?? 0,
      cache_write_tokens: usage.cacheWriteTokens ?? 0,
      cost_source: usage.costSource,
      ...(moderationTiming && {
        moderation_wait_ms: moderationTiming.waitMs,
        moderation_failed: moderationTiming.failed,
      }),
      ...(analyticsRequestContext?.posthogSessionId && {
        $session_id: analyticsRequestContext.posthogSessionId,
      }),
      ...(usageSettlement && {
        usage_settlement_id: usageSettlement.id,
        mid_run_usage_settlement_count: usageSettlement.midRunCount,
        usage_settlement_step_events_sampled: isUsageSettlementSuccessSampled(
          usageSettlement.id,
        ),
        usage_settlement_success_sample_rate:
          USAGE_SETTLEMENT_SUCCESS_SAMPLE_RATE,
        usage_settlement_summary_version: 1,
      }),
      ...(paidDailyFreeAllowance?.active && {
        limit_rescue_type: "paid_daily_free_allowance",
        paid_daily_free_allowance_active: true,
        paid_daily_free_allowance_cut_off:
          paidDailyFreeAllowance.cutOff === true,
        paid_daily_free_allowance_requests_today:
          paidDailyFreeAllowance.requestsToday,
        paid_daily_free_allowance_cost_limit_dollars:
          paidDailyFreeAllowance.costLimitDollars,
        paid_daily_free_allowance_reset_timestamp:
          paidDailyFreeAllowance.resetTimestamp,
      }),
      ...getExperimentAnalyticsProperties(experiment),
    },
  });
}

/**
 * Coverage record for a request whose normal cost capture did not happen.
 * Full cost is unknown (null); known measurements are lower bounds only. It
 * shares the recorded event's UUID, so it cannot add a second cost record.
 */
export function captureIncompleteUsageCost({
  posthog,
  userId,
  subscription,
  organizationId,
  chatId,
  endpoint,
  mode,
  usageSettlementId,
  triggerRunId,
  subagent,
  usageMeasurement,
  latestTriggerCostDollars,
  failureStage,
  canceled,
}: {
  posthog: PostHog | null;
  userId: string;
  subscription: string;
  organizationId?: string;
  chatId: string;
  endpoint: ChatApiEndpoint;
  mode: ChatMode;
  usageSettlementId: string;
  triggerRunId?: string;
  subagent?: { id: string; parentTriggerRunId: string };
  usageMeasurement?: ReturnType<
    import("@/lib/usage-tracker").UsageTracker["measurementProperties"]
  >;
  latestTriggerCostDollars?: number;
  failureStage: "setup" | "model_stream" | "settlement";
  canceled: boolean;
}) {
  if (!posthog) return;
  posthog.capture({
    distinctId: userId,
    event: "hackerai-usage_cost",
    uuid: triggerRunId
      ? agentRunEventUuid(triggerRunId, "hackerai-usage_cost")
      : usageCostEventUuid(usageSettlementId),
    properties: {
      ...usageMeasurement,
      cost_accounting_status: "incomplete",
      usage_settlement_status: "unknown",
      cost_dollars: null,
      model_cost_dollars: null,
      non_model_cost_dollars: null,
      known_incurred_cost_lower_bound_dollars: knownIncurredCostLowerBound({
        knownIncurredCostDollars:
          usageMeasurement?.usage_known_incurred_cost_dollars,
        trackedTriggerCostDollars:
          usageMeasurement?.usage_trigger_run_cost_dollars,
        latestTriggerCostDollars,
      }),
      ...(latestTriggerCostDollars !== undefined && {
        known_trigger_cost_dollars: latestTriggerCostDollars,
        trigger_cost_is_final: false,
      }),
      failure_stage: failureStage,
      failure_kind: canceled ? "canceled" : "error",
      user_id: userId,
      subscription,
      subscription_tier: subscription,
      ...(organizationId && { organization_id: organizationId }),
      chat_id: chatId,
      endpoint,
      mode,
      usage_settlement_id: usageSettlementId,
      ...(triggerRunId && { trigger_run_id: triggerRunId }),
      ...(subagent && {
        cost_scope: "subagent",
        subagent_id: subagent.id,
        parent_trigger_run_id: subagent.parentTriggerRunId,
      }),
      $process_person_profile: false,
    },
  });
}

/**
 * Capture every anomalous provider-step settlement and a deterministic sample
 * of routine successful runs. Sampling by settlement ID keeps complete step
 * sequences for sampled runs instead of producing random gaps within a run.
 */
export function captureUsageSettlement({
  posthog,
  userId,
  subscription,
  organizationId,
  chatId,
  endpoint,
  mode,
  model,
  requestId,
  usageSettlementId,
  settlementSequence,
  currentCostDollars,
  requestedDeltaPoints,
  sandboxCostDollars,
  triggerRunCostDollars,
  deduction,
  forced,
  experiment,
}: {
  posthog: PostHog | null;
  userId: string;
  subscription: string;
  organizationId?: string;
  chatId: string;
  endpoint: ChatApiEndpoint;
  mode: ChatMode;
  model: string;
  requestId?: string;
  usageSettlementId: string;
  settlementSequence: number;
  currentCostDollars: number;
  requestedDeltaPoints: number;
  sandboxCostDollars?: number;
  triggerRunCostDollars?: number;
  deduction: UsageDeductionResult;
  forced: boolean;
  experiment?: ExperimentAnalyticsContext;
}) {
  if (!posthog) return;
  const runSampled = isUsageSettlementSuccessSampled(usageSettlementId);
  const anomalous =
    forced ||
    deduction.uncoveredPoints > 0 ||
    deduction.usageDeductionFailed ||
    deduction.usageDeductionFailureReason !== undefined;
  if (!anomalous && !runSampled) return;

  posthog.capture({
    distinctId: userId,
    event: "hackerai-usage_settlement",
    properties: {
      user_id: userId,
      subscription,
      subscription_tier: subscription,
      ...(organizationId && { organization_id: organizationId }),
      chat_id: chatId,
      ...(requestId && { request_id: requestId }),
      usage_settlement_id: usageSettlementId,
      endpoint,
      mode,
      model,
      settlement_sequence: settlementSequence,
      current_cost_dollars: currentCostDollars,
      requested_delta_points: requestedDeltaPoints,
      ...(sandboxCostDollars !== undefined && {
        sandbox_cost_dollars: sandboxCostDollars,
        sandbox_cost_source: "configured_baseline_estimate",
        sandbox_cost_accounting_version: 1,
      }),
      ...(triggerRunCostDollars !== undefined && {
        trigger_run_cost_dollars: triggerRunCostDollars,
        trigger_run_cost_source: "trigger_usage_api",
        trigger_run_cost_accounting_version: 1,
      }),
      included_points_deducted: deduction.includedPointsDeducted,
      extra_usage_points_deducted: deduction.extraUsagePointsDeducted,
      uncovered_points: deduction.uncoveredPoints,
      usage_deduction_failed: deduction.usageDeductionFailed,
      ...(deduction.usageDeductionOutcomeUnknown && {
        usage_deduction_outcome_unknown: true,
      }),
      usage_deduction_failure_reason: deduction.usageDeductionFailureReason,
      forced,
      ...usagePricingAnalyticsProperties,
      settlement_capture_reason: anomalous ? "anomaly" : "sampled_success",
      settlement_run_sampled: runSampled,
      settlement_success_sample_rate: USAGE_SETTLEMENT_SUCCESS_SAMPLE_RATE,
      settlement_event_version: 2,
      ...getExperimentAnalyticsProperties(experiment),
    },
  });
}

export function shutdownPostHog(posthog: PostHog | null) {
  if (!posthog) return;
  after(() => posthog.shutdown());
}
