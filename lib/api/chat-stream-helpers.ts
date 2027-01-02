import { isInferenceCyberModel } from "@/lib/ai/inference";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_1214_CANONICAL_SLUG,
  isDeepSeekFlashRouteServedModelId,
  isDeepSeekFlashLogicalModelKey,
} from "@/lib/experiments/paid-deepseek-1017";
/**
 * Chat Stream Helpers
 *
 * Utility functions extracted from chat-handler to keep it clean and focused.
 */

import type {
  LanguageModel,
  UIMessage,
  UIMessageStreamWriter,
  ToolSet,
  ModelMessage,
  SystemModelMessage,
} from "ai";
import { NoSuchModelError } from "ai";
import { buildPromptCacheOptions } from "@/lib/ai/prompt-cache";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_MODEL_KEY,
} from "@/lib/experiments/max-ergo-keys";
import type {
  ChatMode,
  ExtraUsageConfig,
  SandboxPreference,
  SelectedModel,
  SubscriptionTier,
  Todo,
  UserCustomization,
} from "@/types";
import type { FreeAllowancePeriod } from "@/lib/rate-limit/free-allowance-period";
import {
  GLM_5_3_FLASH_SLUG,
  GLM_5_3_SLUG,
  GROK_4_5_SLUG,
  GROK_4_6_SLUG,
  getOpenRouterProviderRoutingForModel,
  isAnthropicModel,
  myProvider,
  supportsMultimodalToolResults,
} from "@/lib/ai/providers";
import type { ModelName } from "@/lib/ai/providers";
import type { AbliteratedAssignment } from "@/lib/experiments/abliterated-model";
import type { Id } from "@/convex/_generated/dataModel";
import type { UIMessagePart } from "ai";
import {
  writeRateLimitWarning,
  createSummarizationCompletedPart,
  findSummarizationInsertIndex,
} from "@/lib/utils/stream-writer-utils";
import { POINTS_PER_DOLLAR } from "@/lib/rate-limit/token-bucket";
import { insertAgentSteerParts, type AgentSteer } from "@/lib/chat/agent-steer";
import { countMessagesTokens, safeCountTokens } from "@/lib/token-utils";
import {
  checkAndSummarizeIfNeeded,
  type EnsureSandbox,
  type SummarizationUsage,
} from "@/lib/chat/summarization";
import type { ProviderPromptPressure } from "@/lib/chat/summarization/provider-pressure";
import { getNotes } from "@/lib/db/actions";
import { generateNotesSection } from "@/lib/system-prompt/notes";
import {
  buildRelevantNotesSection,
  recordRelevantRecallExposure,
  type RelevantNotesSection,
  type RelevantRecallScope,
} from "@/lib/notes/recall";
import { logger } from "@/lib/logger";
import { UsageTracker } from "@/lib/usage-tracker";
import { ChatSDKError } from "@/lib/errors";
import type { LimitCapReason } from "@/lib/limit-pressure";
import {
  getExtraUsageBalance,
  getTeamExtraUsageState,
} from "@/lib/extra-usage";
import {
  systemPrompt,
  SYSTEM_PROMPT_RUNTIME_BOUNDARY,
} from "@/lib/system-prompt";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import {
  extractErrorDetails,
  getProviderStatusCode,
} from "@/lib/utils/error-utils";
import { redactSensitiveErrorMessage } from "@/lib/utils/error-redaction";
import {
  CONTEXT_USAGE_PART_TYPE,
  isContextUsagePart,
  type ContextPressureSnapshot,
} from "@/lib/chat/context-pressure";
import { AGENT_LONG_HEARTBEAT_PART_TYPE } from "@/lib/chat/agent-long-heartbeat";
import {
  GLM_RECOVERY_MODEL_KEYS,
  getPaidModelSwitchRecoveryModel,
  isPaidDeepSeekRecoveryModel,
  usesPaidRecoveryPolicy,
} from "@/lib/chat/paid-deepseek-recovery";

/**
 * Check if messages contain file attachments
 */
export function hasFileAttachments(
  messages: Array<{ parts?: Array<{ type?: string }> }>,
): boolean {
  return messages.some((msg) =>
    msg.parts?.some((part) => part.type === "file"),
  );
}

/**
 * Count total file attachments and how many are images
 */
export function countFileAttachments(
  messages: Array<{ parts?: Array<{ type?: string; mediaType?: string }> }>,
): { totalFiles: number; imageCount: number } {
  let totalFiles = 0;
  let imageCount = 0;

  for (const msg of messages) {
    if (!msg.parts) continue;
    for (const part of msg.parts) {
      if (part.type !== "file") continue;
      totalFiles++;
      if ((part.mediaType ?? "").startsWith("image/")) {
        imageCount++;
      }
    }
  }

  return { totalFiles, imageCount };
}

/**
 * Remove image file parts from messages. Used for free-tier users continuing
 * chats that already contain images uploaded while paid. Messages that would
 * end up empty get a text placeholder so turn structure stays intact.
 */
export function stripImageAttachments<
  T extends { parts?: Array<{ type?: string; mediaType?: string }> },
>(messages: T[]): T[] {
  return messages.map((msg) => {
    if (!msg.parts) return msg;
    const filtered = msg.parts.filter(
      (p) => !(p.type === "file" && (p.mediaType ?? "").startsWith("image/")),
    );
    if (filtered.length === msg.parts.length) return msg;
    return {
      ...msg,
      parts:
        filtered.length > 0
          ? filtered
          : [
              {
                type: "text",
                text: "[Image attachment hidden — image attachments are a paid-plan feature and aren't available on the free plan.]",
              },
            ],
    } as T;
  });
}

/**
 * Send rate limit warnings based on subscription and rate limit info
 */
export function sendRateLimitWarnings(
  writer: UIMessageStreamWriter,
  options: {
    subscription: SubscriptionTier;
    mode: ChatMode;
    rateLimitInfo: {
      remaining: number;
      limit: number;
      resetTime: Date;
      monthly?: { remaining: number; limit: number; resetTime: Date };
      extraUsagePointsDeducted?: number;
      rateLimitSkipped?: boolean;
    };
    extraUsageConfig?: ExtraUsageConfig;
    paidDailyFreeAllowance?: {
      costLimitDollars: number;
      resetTime: Date;
    };
  },
): void {
  const {
    subscription,
    mode,
    rateLimitInfo,
    extraUsageConfig,
    paidDailyFreeAllowance,
  } = options;

  if (paidDailyFreeAllowance) {
    writeRateLimitWarning(writer, {
      warningType: "paid-daily-free-allowance",
      resetTime: paidDailyFreeAllowance.resetTime.toISOString(),
      subscription,
      mode,
      costLimitDollars: paidDailyFreeAllowance.costLimitDollars,
    });
    return;
  }

  if (subscription === "free") {
    // Warn when roughly 30% of daily limit remains (minimum threshold of 1)
    const warningThreshold = Math.max(1, Math.ceil(rateLimitInfo.limit * 0.3));
    if (
      !rateLimitInfo.rateLimitSkipped &&
      rateLimitInfo.remaining <= warningThreshold
    ) {
      writeRateLimitWarning(writer, {
        warningType: "sliding-window",
        remaining: rateLimitInfo.remaining,
        resetTime: rateLimitInfo.resetTime.toISOString(),
        mode,
        subscription,
      });
    }
  } else if (rateLimitInfo.monthly) {
    const canUseExtraUsage =
      !!extraUsageConfig?.enabled &&
      (extraUsageConfig.hasBalance || extraUsageConfig.autoReloadEnabled) &&
      (extraUsageConfig.monthlyRemainingDollars === undefined ||
        extraUsageConfig.monthlyRemainingDollars > 0);
    const isUsingExtraUsage =
      !!rateLimitInfo.extraUsagePointsDeducted &&
      rateLimitInfo.extraUsagePointsDeducted > 0;

    // Paid users with extra usage: warn when credits are being used, including
    // the edge case where the included bucket is empty before output starts.
    if (
      isUsingExtraUsage ||
      (rateLimitInfo.monthly.remaining <= 0 && canUseExtraUsage)
    ) {
      writeRateLimitWarning(writer, {
        warningType: "extra-usage-active",
        bucketType: "monthly",
        resetTime: rateLimitInfo.monthly.resetTime.toISOString(),
        subscription,
        capReason: "extra_usage_active",
      });
    } else {
      // Paid users without extra usage: warn at 75% and 90%
      const usedPercent =
        100 -
        (rateLimitInfo.monthly.remaining / rateLimitInfo.monthly.limit) * 100;

      if (usedPercent >= 75) {
        emitTokenBucketThresholdWarning(writer, {
          usedPercent,
          projectedUsedPoints:
            rateLimitInfo.monthly.limit - rateLimitInfo.monthly.remaining,
          monthlyLimitPoints: rateLimitInfo.monthly.limit,
          resetTime: rateLimitInfo.monthly.resetTime,
          subscription,
          capReason: "monthly_near_limit",
        });
      }
    }
  }
}

/**
 * Inputs to {@link emitTokenBucketThresholdWarning}. Both start-of-stream
 * (`sendRateLimitWarnings`) and mid-stream (`BudgetMonitor`) callers build
 * one of these and let the helper format the dollar/severity payload.
 */
export interface TokenBucketEmitContext {
  bucketType?: "daily" | "monthly";
  /** Free experiment policy. bucketType stays "monthly" for old clients. */
  allowancePeriod?: FreeAllowancePeriod;
  /** Used percentage (0–100+), pre-rounding. */
  usedPercent: number;
  /** Points consumed against the monthly bucket so far. */
  projectedUsedPoints: number;
  /** Monthly bucket size in points. */
  monthlyLimitPoints: number;
  /** When the bucket resets. */
  resetTime: Date;
  subscription: SubscriptionTier;
  /** Set when the warning is emitted from inside an active stream. */
  midStream?: boolean;
  /** Set when the response was cut off because the bucket hit 0. */
  cutOff?: boolean;
  /** Monetization/guardrail reason that should drive the client CTA. */
  capReason?: LimitCapReason;
}

export function emitTokenBucketThresholdWarning(
  writer: UIMessageStreamWriter,
  ctx: TokenBucketEmitContext,
): void {
  // 0 means exhausted to the client, so only a spent bucket may round to it.
  const remainingPercent =
    ctx.usedPercent >= 100 ? 0 : Math.max(1, Math.round(100 - ctx.usedPercent));
  const severity: "info" | "warning" =
    ctx.usedPercent >= 90 ? "warning" : "info";
  writeRateLimitWarning(writer, {
    warningType: "token-bucket",
    bucketType: ctx.bucketType ?? "monthly",
    ...(ctx.allowancePeriod ? { allowancePeriod: ctx.allowancePeriod } : {}),
    remainingPercent,
    resetTime: ctx.resetTime.toISOString(),
    subscription: ctx.subscription,
    severity,
    usedDollars:
      Math.round((ctx.projectedUsedPoints / POINTS_PER_DOLLAR) * 100) / 100,
    limitDollars: ctx.monthlyLimitPoints / POINTS_PER_DOLLAR,
    ...(ctx.capReason ? { capReason: ctx.capReason } : {}),
    ...(ctx.midStream ? { midStream: true } : {}),
    ...(ctx.cutOff ? { cutOff: true } : {}),
  });
}

/**
 * Check if an error is an xAI safety check error (403 from api.x.ai)
 * These are false positives that should be suppressed from logging
 */
export function isXaiSafetyError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  // Handle both direct errors (from generateText) and wrapped errors (from streamText onError)
  const apiError =
    "error" in error && error.error instanceof Error
      ? (error.error as Error & {
          statusCode?: number;
          url?: string;
          responseBody?: string;
        })
      : (error as Error & {
          statusCode?: number;
          url?: string;
          responseBody?: string;
        });

  return (
    apiError.statusCode === 403 &&
    typeof apiError.url === "string" &&
    apiError.url.includes("api.x.ai") &&
    typeof apiError.responseBody === "string"
  );
}

const PROVIDER_CAPACITY_ERROR_PATTERN =
  /\bprovider_unavailable\b|\bcurrently at capacity\b|\bhigh demand\b/i;

const stringifyErrorField = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
};

/** Check if a pre-stream provider API error should trigger model fallback. */
export function isProviderApiError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  const details = extractErrorDetails(error);
  const statusCode = getProviderStatusCode(details);
  const providerErrorText = [
    details.errorMessage,
    details.providerErrorMessage,
    details.providerRawError,
    details.responseBody,
    details.providerData,
  ]
    .map(stringifyErrorField)
    .join(" ");

  // xAI returns this when Grok is temporarily saturated. It is safe to retry
  // with the configured fallback because the request never produced output.
  if (
    statusCode != null &&
    statusCode >= 500 &&
    PROVIDER_CAPACITY_ERROR_PATTERN.test(providerErrorText)
  ) {
    return true;
  }

  const err = error as {
    statusCode?: number;
    responseBody?: string;
    data?: {
      error?: {
        code?: number;
        message?: string;
        metadata?: { raw?: string; provider_name?: string };
      };
    };
  };

  // Must be a 400 error
  if (err.statusCode !== 400 && err.data?.error?.code !== 400) return false;

  // Check for INVALID_ARGUMENT in response body or nested metadata
  const responseBody = err.responseBody || "";
  const rawMetadata = err.data?.error?.metadata?.raw || "";
  const combined = responseBody + rawMetadata;

  return combined.includes("INVALID_ARGUMENT");
}

/**
 * Compute total context usage from messages.
 */
export interface ContextUsageData {
  usedTokens: number;
  maxTokens: number;
}

export function computeContextUsage(
  messages: UIMessage[],
  fileTokens: Record<Id<"files">, number>,
  systemTokens: number,
  maxTokens: number,
): ContextUsageData {
  const usedTokens = systemTokens + countMessagesTokens(messages, fileTokens);
  return { usedTokens, maxTokens };
}

export function isContextUsageEnabled(
  subscription: SubscriptionTier,
  mode?: ChatMode,
): boolean {
  if (subscription !== "free") return true;
  return mode === "agent";
}

export interface SummarizationStepResult {
  summarizationAttempted: boolean;
  summarizationSkipReason?: import("@/lib/chat/summarization/helpers").SummarizationSkipReason;
  needsSummarization: boolean;
  summarizedMessages?: UIMessage[];
  contextUsage?: ContextUsageData;
  summarizationUsage?: SummarizationUsage;
}

export async function runSummarizationStep(options: {
  compactionPolicy?: import("@/lib/chat/summarization/compaction-policy").CompactionModelPolicy;
  messages: UIMessage[];
  subscription: SubscriptionTier;
  languageModel: LanguageModel;
  mode: ChatMode;
  writer: UIMessageStreamWriter;
  chatId: string | null;
  fileTokens: Record<Id<"files">, number>;
  todos: Todo[];
  abortSignal?: AbortSignal;
  ensureSandbox?: EnsureSandbox;
  systemPromptTokens: number;
  ctxSystemTokens: number;
  ctxMaxTokens: number;
  providerInputTokens?: number;
  preparedInputTokens?: number;
  /** When true, preparedInputTokens is the projected send and replaces the UI estimate. */
  preparedInputTokensAuthoritative?: boolean;
  chatSystemPrompt: string;
  tools?: ToolSet;
  providerOptions?: Record<string, Record<string, unknown>>;
  modelMessages?: ModelMessage[];
  sourceUiMessages?: UIMessage[];
  transcriptMessages?: UIMessage[];
  providerPromptPressure?: ProviderPromptPressure | null;
  onPhaseDuration?: import("@/lib/chat/summarization").ContextCompactionPhaseReporter;
  startupCompaction?: import("@/lib/chat/summarization/startup-compaction").StartupCompactionContext;
  registerBackgroundWork?: import("@/lib/chat/summarization").BackgroundWorkRegistrar;
}): Promise<SummarizationStepResult> {
  const {
    summarizationAttempted,
    summarizationSkipReason,
    needsSummarization,
    summarizedMessages,
    summarizationUsage,
  } = await checkAndSummarizeIfNeeded({
    uiMessages: options.messages,
    sourceUiMessages: options.sourceUiMessages,
    subscription: options.subscription,
    languageModel: options.languageModel,
    mode: options.mode,
    writer: options.writer,
    chatId: options.chatId,
    fileTokens: options.fileTokens,
    todos: options.todos,
    abortSignal: options.abortSignal,
    ensureSandbox: options.ensureSandbox,
    systemPromptTokens: options.systemPromptTokens,
    providerInputTokens: options.providerInputTokens ?? 0,
    preparedInputTokens: options.preparedInputTokens,
    preparedInputTokensAuthoritative: options.preparedInputTokensAuthoritative,
    chatSystemPrompt: options.chatSystemPrompt,
    tools: options.tools,
    providerOptions: options.providerOptions,
    modelMessages: options.modelMessages,
    transcriptMessages: options.transcriptMessages,
    maxTokensOverride: options.ctxMaxTokens,
    providerPromptPressure: options.providerPromptPressure,
    onPhaseDuration: options.onPhaseDuration,
    startupCompaction: options.startupCompaction,
    compactionPolicy: options.compactionPolicy,
    registerBackgroundWork: options.registerBackgroundWork,
  });

  if (!needsSummarization) {
    return {
      summarizationAttempted,
      ...(summarizationSkipReason && { summarizationSkipReason }),
      needsSummarization: false,
    };
  }

  const contextUsage = isContextUsageEnabled(options.subscription, options.mode)
    ? computeContextUsage(
        summarizedMessages,
        options.fileTokens,
        options.ctxSystemTokens,
        options.ctxMaxTokens,
      )
    : undefined;

  return {
    summarizationAttempted,
    needsSummarization: true,
    summarizedMessages,
    contextUsage,
    summarizationUsage,
  };
}

/**
 * Tracks summarization state and handles inserting the summarization badge
 * into message parts at the correct position during save. It also carries the
 * current provider attempt's display-only context snapshot to the response
 * being saved.
 */
export class SummarizationTracker {
  hasSummarized = false;
  private records: Array<{
    part: UIMessagePart<any, any>;
    atStep: number;
  }> = [];
  private contextPressure:
    { id: string; data: ContextPressureSnapshot } | undefined;
  private steers: Array<{
    steer: AgentSteer;
    afterToolCallId?: string;
    /** The first saved response that showed it; a retry's new message skips it. */
    messageId?: string;
  }> = [];

  /**
   * @param onCompactionRecorded Called synchronously with this tracker's
   * running count after each accepted compaction. Rejected summaries, which
   * only reach `recordSummarizationUsage`, never call it.
   */
  constructor(
    private readonly onCompactionRecorded?: (completedCount: number) => void,
  ) {}

  get summarizationCount(): number {
    return this.records.length;
  }

  /** Each valid measurement replaces the last; only the latest is saved. */
  recordContextPressure(snapshot: ContextPressureSnapshot, id: string): void {
    this.contextPressure = { id, data: { ...snapshot } };
  }

  /**
   * A new provider attempt saves a new response. It must not inherit the
   * previous attempt's snapshot, which belongs to that response.
   */
  clearContextPressure(): void {
    this.contextPressure = undefined;
  }

  /**
   * Record a steer the run read before a step, after the tool call it followed.
   * Saved responses show it there; retries keep it ahead of their output.
   */
  recordSteer(steer: AgentSteer, afterToolCallId?: string): void {
    this.steers.push({ steer, afterToolCallId });
  }

  /**
   * Record that summarization completed at the given step and accumulate
   * usage into the provided UsageTracker.
   */
  recordSummarization(
    stepNumber: number,
    usage: SummarizationUsage | undefined,
    usageTracker: UsageTracker,
  ): void {
    this.hasSummarized = true;
    const part = createSummarizationCompletedPart();
    this.records.push({
      part: {
        ...part,
        id: `summarization-status-${this.records.length + 1}`,
      } as UIMessagePart<any, any>,
      atStep: stepNumber,
    });

    this.recordSummarizationUsage(usage, usageTracker);
    try {
      this.onCompactionRecorded?.(this.records.length);
    } catch {
      // Display-only reporting must never change generation or billing.
    }
  }

  /** Account for generated-summary usage, whether accepted or rejected. */
  recordSummarizationUsage(
    usage: SummarizationUsage | undefined,
    usageTracker: UsageTracker,
  ): void {
    if (usage) {
      usageTracker.accumulateSummarization(usage);
    }
  }

  /**
   * Insert summarization parts into an assistant message at the correct
   * position (before the step-start for the step where summarization happened)
   * and replace any streamed context snapshot with this attempt's latest one.
   * Returns the original message unchanged when neither applies.
   */
  processMessageForSave<T extends { id?: string; role: string; parts: any[] }>(
    message: T,
  ): T {
    if (message.role !== "assistant") return message;
    const response = withoutContextUsageParts(message);
    const saved = this.withSteerParts(this.withSummarizationParts(response));
    // A diagnostics snapshot never makes a response without its own content
    // eligible for persistence.
    return response.parts?.some(
      (part) => part?.type !== AGENT_LONG_HEARTBEAT_PART_TYPE,
    )
      ? this.withContextPressure(saved)
      : saved;
  }

  /**
   * Place recorded steers in a saved response without other save processing,
   * for checkpoint saves that keep their own parts. Each steer belongs to the
   * first response saved after it was read.
   */
  withSteerParts<T extends { id?: string; role: string; parts: any[] }>(
    message: T,
  ): T {
    if (message.role !== "assistant") return message;
    const steers = this.steers.filter(
      (record) =>
        record.messageId === undefined || record.messageId === message.id,
    );
    for (const record of steers) record.messageId ??= message.id;
    return insertAgentSteerParts(message, steers);
  }

  /** Appends exactly one tracked snapshot. */
  private withContextPressure<T extends { role: string; parts: any[] }>(
    message: T,
  ): T {
    if (!this.contextPressure) return message;
    return {
      ...message,
      parts: [
        ...message.parts,
        {
          type: CONTEXT_USAGE_PART_TYPE,
          ...this.contextPressure,
        },
      ],
    };
  }

  private withSummarizationParts<T extends { role: string; parts: any[] }>(
    message: T,
  ): T {
    if (this.records.length === 0) {
      return message;
    }
    const parts = [...message.parts];
    const insertions = this.records
      .map((record, recordIndex) => ({
        ...record,
        recordIndex,
        insertionIndex: findSummarizationInsertIndex(
          message.parts,
          record.atStep,
        ),
      }))
      .sort(
        (a, b) =>
          b.insertionIndex - a.insertionIndex || b.recordIndex - a.recordIndex,
      );

    for (const insertion of insertions) {
      parts.splice(insertion.insertionIndex, 0, insertion.part);
    }
    return { ...message, parts };
  }
}

/** Streamed snapshots are replaced by the tracker's value for this response. */
const withoutContextUsageParts = <T extends { parts: any[] }>(message: T): T =>
  message.parts?.some(isContextUsagePart)
    ? {
        ...message,
        parts: message.parts.filter((part) => !isContextUsagePart(part)),
      }
    : message;

export type AgentCompactionTallyOutcome =
  "recorded" | "unchanged" | "stale" | "not_found" | "deleting";

/**
 * Persists one Agent run's completed-compaction count as absolute snapshots.
 * Sends run one at a time and carry the latest count, so queued reports
 * coalesce. `flush` resends the latest unconfirmed snapshot once, for example
 * when the run's first report raced its chat association, and returns the
 * queue so the caller can wait for it. Each send is bounded by `send` itself.
 */
export function createAgentCompactionReporter({
  send,
  registerBackgroundWork,
  signal,
  onError,
}: {
  send: (completedCount: number) => Promise<AgentCompactionTallyOutcome>;
  registerBackgroundWork: (work: Promise<void>) => void;
  signal: AbortSignal;
  onError: (error: unknown) => void;
}) {
  let latest: number | undefined;
  let confirmed = -1;
  let closed = false;
  let retryScheduled = false;
  let queue: Promise<void> = Promise.resolve();

  const deliver = async () => {
    if (closed || latest === undefined || latest <= confirmed) return;
    const completedCount = latest;
    try {
      const outcome = await send(completedCount);
      if (outcome === "recorded" || outcome === "unchanged") {
        confirmed = Math.max(confirmed, completedCount);
      } else if (outcome === "not_found" || outcome === "deleting") {
        closed = true;
      }
    } catch (error) {
      try {
        onError(error);
      } catch {
        // Display-only reporting must never fail the run, even while logging.
      }
    }
  };
  const enqueue = () => {
    queue = queue.then(deliver);
    registerBackgroundWork(queue);
  };

  return {
    report(completedCount: number) {
      // A compaction that finishes after the run was stopped is not counted.
      if (signal.aborted) return;
      latest = Math.max(latest ?? 0, completedCount);
      enqueue();
    },
    flush(): Promise<void> {
      // A later flush, such as final cleanup after the stream's own flush,
      // waits for the retry already queued instead of resolving early.
      if (retryScheduled) return queue;
      if (closed || latest === undefined || latest <= confirmed)
        return Promise.resolve();
      retryScheduled = true;
      enqueue();
      return queue;
    },
  };
}

/**
 * OpenRouter `models` fallback chain, expressed in local registry keys.
 *
 * When the primary 5xx's, rate-limits, or otherwise errors before any tokens
 * stream, OpenRouter rolls forward through this list and bills at the served
 * model's rate (response.modelId reflects what actually ran).
 *
 * DeepSeek Flash routes try GLM 5.3 Flash before the established recovery
 * models. V4 Pro 0813 remains only as a recovery model. Paid routes drop GLM
 * from every chain (see lib/chat/paid-deepseek-recovery.ts).
 *
 * Keys and values are registry names (see lib/ai/providers.ts) — the actual
 * OpenRouter slugs are resolved at request-build time so this stays in sync
 * with the registry.
 */
const GROK_4_6_FALLBACK_CHAIN = [
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  "model-glm-5.3",
] as const satisfies readonly ModelName[];

const PRO_TEXT_FALLBACK_CHAIN = [
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  "model-glm-5.3",
] as const satisfies readonly ModelName[];

// OpenRouter rejects requests whose `models` fallback array has more than
// three entries. Longer logical routes can still be used by app-side retries.
const OPENROUTER_MAX_FALLBACK_MODELS = 3;

const DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN = [
  "model-glm-5.3-flash",
  "model-deepseek-v4-pro-0813",
  "model-glm-5.3",
] as const satisfies readonly ModelName[];

const GLM_FLASH_AGENT_FALLBACK_CHAIN = [
  "model-deepseek-v4-flash-vision",
  "model-deepseek-v4-pro-0813",
  "model-glm-5.3",
] as const satisfies readonly ModelName[];

// Free Agent runs the current DeepSeek Flash snapshot at max reasoning and
// falls back only to the GLM Flash Agent route.
const FREE_AGENT_FALLBACK_CHAIN = [
  "model-glm-5.3-flash-agent",
] as const satisfies readonly ModelName[];

const GLM_FLASH_RECOVERY_FALLBACK_CHAIN = [
  "model-deepseek-v4-pro-0813",
  "model-glm-5.3",
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
] as const satisfies readonly ModelName[];

const DEEPSEEK_V4_PRO_0813_FALLBACK_CHAIN = [
  ...PRO_TEXT_FALLBACK_CHAIN,
] as const satisfies readonly ModelName[];

const MODEL_FALLBACK_CHAIN: Partial<Record<ModelName, readonly ModelName[]>> = {
  "ask-model-free": DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN,
  "ask-model-free-glm": GLM_FLASH_AGENT_FALLBACK_CHAIN,
  "ask-model-free-deepseek-v41": DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN,
  "agent-model-free": FREE_AGENT_FALLBACK_CHAIN,
  "model-glm-5.3-flash-agent": GLM_FLASH_AGENT_FALLBACK_CHAIN,
  "model-deepseek-v4-pro-0813": DEEPSEEK_V4_PRO_0813_FALLBACK_CHAIN,
  "model-grok-4.6": GROK_4_6_FALLBACK_CHAIN,
  "model-grok-4.5": [DEEPSEEK_FLASH_LATEST_MODEL_KEY],
  "model-grok-4.5-pro": [DEEPSEEK_FLASH_LATEST_MODEL_KEY],
  "model-glm-5.3": [DEEPSEEK_FLASH_LATEST_MODEL_KEY],
  "model-glm-5.3-flash": GLM_FLASH_RECOVERY_FALLBACK_CHAIN,
  "model-glm-5.3-flash-pro": GLM_FLASH_RECOVERY_FALLBACK_CHAIN,
  "model-deepseek-v4-flash-vision": DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN,
  "model-deepseek-v4-flash-vision-pro": DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN,
  [DEEPSEEK_FLASH_LATEST_MODEL_KEY]: DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN,
  [DEEPSEEK_FLASH_LEGACY_MODEL_KEY]: DEEPSEEK_V4_1_FLASH_FALLBACK_CHAIN,
  "fallback-agent-model": GROK_4_6_FALLBACK_CHAIN,
  "fallback-ask-model": GROK_4_6_FALLBACK_CHAIN,
};

const AUTO_MODEL_KEYS = new Set<string>([
  "ask-model-free",
  "ask-model-free-glm",
  "ask-model-free-deepseek-v41",
  "agent-model-free",
]);
const EXPLICIT_RETRY_MODEL_KEYS = new Set<string>([
  "model-glm-5.3",
  "model-grok-4.6",
  GROK_4_6_BEDROCK_MODEL_KEY,
  MAX_ERGO_MODEL_KEY,
]);
const EXPLICIT_DEEPSEEK_PRO_RETRY_MODEL_KEYS = new Set<string>([
  "model-deepseek-v4-pro-0813",
]);

export function isAutoModelSelectionForRetry({
  selectedModel,
  selectedModelOverride,
}: {
  selectedModel: string;
  selectedModelOverride?: SelectedModel | null;
}): boolean {
  return (
    !selectedModelOverride ||
    selectedModelOverride === "auto" ||
    (selectedModelOverride === "hackerai-max" &&
      isDeepSeekFlashLogicalModelKey(selectedModel)) ||
    AUTO_MODEL_KEYS.has(selectedModel) ||
    EXPLICIT_RETRY_MODEL_KEYS.has(selectedModel)
  );
}

export function isExplicitDeepSeekProSelectionForRetry({
  selectedModel,
  selectedModelOverride,
  mode,
}: {
  selectedModel: string;
  selectedModelOverride?: SelectedModel | null;
  mode?: ChatMode;
}): boolean {
  return (
    selectedModelOverride === "hackerai-pro" &&
    (isDeepSeekFlashLogicalModelKey(selectedModel) ||
      EXPLICIT_DEEPSEEK_PRO_RETRY_MODEL_KEYS.has(selectedModel) ||
      (mode === "agent" &&
        selectedModel === "model-deepseek-v4-flash-vision-pro"))
  );
}

const HIGH_REASONING_MODELS = [
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  "model-grok-4.5-pro",
  "model-grok-4.6",
  "model-deepseek-v4-pro-0813",
  "model-glm-5.3",
  "model-glm-5.3-flash-pro",
  "model-deepseek-v4-flash-vision-pro",
] as const satisfies readonly ModelName[];

const isHighReasoningModel = (modelName?: string): boolean =>
  typeof modelName === "string" &&
  (HIGH_REASONING_MODELS as readonly string[]).includes(modelName);

type FallbackOptions = {
  /** Max uses explicit recovery so each model gets its own reasoning policy. */
  selectedModelOverride?: SelectedModel;
  /** Authenticated paid Agent request using Auto (including the default selector). */
  isPaidAutoAgentRequest?: boolean;
  /** Preserve the authenticated free Ask policy across model retries. */
  isFreeAskRequest?: boolean;
  hasMultimodalToolResults?: boolean;
  hasPdfAttachments?: boolean;
  pdfParserEngine?: "mistral-ocr" | "cloudflare-ai";
  reasoningOverride?: ProviderReasoningOverride;
  excludedModelSlugs?: readonly string[];
  /** OpenRouter upstream slugs to avoid on a bounded transport recovery. */
  ignoredProviderSlugs?: readonly string[];
  requestedModelSlug?: string;
  /** Stable OpenRouter sticky-routing key for cache-capable model requests. */
  cacheSessionId?: string;
  /** Paid routes never fall back to GLM; free routes keep their chains. */
  subscription?: SubscriptionTier;
};

export type ProviderReasoningOverride = {
  enabled: boolean;
  effort?: string;
  exclude?: boolean;
};

const HIGH_OR_GREATER_REASONING_EFFORTS = new Set(["high", "xhigh", "max"]);

const isHighOrGreaterReasoningOverride = (
  reasoningOverride: ProviderReasoningOverride | undefined,
): reasoningOverride is ProviderReasoningOverride & { effort: string } =>
  reasoningOverride?.enabled === true &&
  reasoningOverride.exclude !== true &&
  typeof reasoningOverride.effort === "string" &&
  HIGH_OR_GREATER_REASONING_EFFORTS.has(reasoningOverride.effort);

const getFallbackKeys = (
  modelName?: string,
): readonly ModelName[] | undefined => {
  if (!modelName) return undefined;
  return MODEL_FALLBACK_CHAIN[modelName as ModelName];
};

/** The route's fallback chain without GLM when the route is paid. */
const getRecoveryFallbackKeys = (
  modelName?: string,
  subscription?: SubscriptionTier,
): readonly ModelName[] | undefined => {
  const keys = getFallbackKeys(modelName);
  return keys && modelName && usesPaidRecoveryPolicy(modelName, subscription)
    ? keys.filter((key) => !GLM_RECOVERY_MODEL_KEYS.has(key))
    : keys;
};

/**
 * Returns the first app-side retry model for a failed provider route.
 * Paid DeepSeek routes switch to Ergo for text, or Grok 4.6 on Bedrock with
 * images or PDFs, and no paid route falls back to GLM.
 */
export function getRetryFallbackModel(
  modelName: ModelName,
  mode: ChatMode,
  selectedModelOverride?: SelectedModel,
  options: { hasImageInputs?: boolean; subscription?: SubscriptionTier } = {},
): ModelName {
  const fallback = getRouteRetryFallbackModel(
    modelName,
    mode,
    selectedModelOverride,
  );
  if (!usesPaidRecoveryPolicy(modelName, options.subscription)) return fallback;
  if (
    isPaidDeepSeekRecoveryModel(modelName, options.subscription) &&
    !isDeepSeekFlashLogicalModelKey(fallback)
  ) {
    return getPaidModelSwitchRecoveryModel(options.hasImageInputs === true);
  }
  return GLM_RECOVERY_MODEL_KEYS.has(fallback)
    ? DEEPSEEK_FLASH_LATEST_MODEL_KEY
    : fallback;
}

function getRouteRetryFallbackModel(
  modelName: ModelName,
  mode: ChatMode,
  selectedModelOverride?: SelectedModel,
): ModelName {
  // Text-only Max Ergo keeps Grok 4.6 on Bedrock as its fallback.
  if (modelName === MAX_ERGO_MODEL_KEY) return GROK_4_6_BEDROCK_MODEL_KEY;
  // Max serves Grok 4.6 only through Amazon Bedrock. Every Max route recovers
  // on the current DeepSeek Flash snapshot with its own literal max reasoning.
  if (
    (mode === "agent" && selectedModelOverride === "hackerai-max") ||
    modelName === GROK_4_6_BEDROCK_MODEL_KEY
  )
    return DEEPSEEK_FLASH_LATEST_MODEL_KEY;
  if (
    modelName === "model-glm-5.3-flash-agent" ||
    modelName === "ask-model-free-glm"
  ) {
    return "model-deepseek-v4-flash-vision";
  }
  if (modelName === "agent-model-free") return "model-glm-5.3-flash-agent";
  if (
    isDeepSeekFlashLogicalModelKey(modelName) ||
    modelName === "ask-model-free" ||
    modelName === "ask-model-free-deepseek-v41" ||
    modelName === "model-deepseek-v4-flash-vision" ||
    modelName === "model-deepseek-v4-flash-vision-pro"
  ) {
    return "model-glm-5.3-flash";
  }
  if (modelName === "model-deepseek-v4-pro-0813") {
    return "model-glm-5.3";
  }
  if (
    modelName === "model-grok-4.6" ||
    modelName === "model-grok-4.5" ||
    modelName === "model-grok-4.5-pro" ||
    modelName === "fallback-agent-model" ||
    modelName === "fallback-ask-model" ||
    modelName === "model-glm-5.3"
  ) {
    return DEEPSEEK_FLASH_LATEST_MODEL_KEY;
  }
  if (
    modelName === "model-glm-5.3-flash" ||
    modelName === "model-glm-5.3-flash-pro"
  ) {
    return "model-deepseek-v4-pro-0813";
  }
  return "model-grok-4.6";
}

/** Any failure of the active treatment route gets one baseline attempt. */
export function shouldRetryAbliterationError(
  assignment: Pick<AbliteratedAssignment, "variant"> | undefined,
  failedModel: string,
  abortSignal: AbortSignal,
): boolean {
  return (
    assignment?.variant === "test" &&
    isInferenceCyberModel(failedModel) &&
    !abortSignal.aborted
  );
}

const CONTENT_FILTER_RETRY_CANDIDATES = [
  "model-glm-5.3",
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  "model-grok-4.6",
] as const satisfies readonly ModelName[];

/**
 * Pick a retry model that differs from the model OpenRouter actually served.
 * The served model can itself be an internal fallback, so the configured
 * primary model is not sufficient for this decision. A request with images
 * skips the models that only read text.
 */
export function getContentFilterRetryModel(
  modelName: ModelName,
  mode: ChatMode,
  servedModel?: string,
  preferredFallbackOverride?: ModelName,
  options: { subscription?: SubscriptionTier; hasImageInputs?: boolean } = {},
): ModelName {
  const preferredFallback =
    preferredFallbackOverride ??
    getRetryFallbackModel(modelName, mode, undefined, options);
  if (!servedModel) return preferredFallback;

  const paid = usesPaidRecoveryPolicy(modelName, options.subscription);
  const route = [
    modelName,
    ...(getRecoveryFallbackKeys(modelName, options.subscription) ?? []),
  ];
  const servedIndex = route.findIndex((candidate) => {
    const candidateSlug = resolveSlug(candidate);
    return (
      candidateSlug !== undefined &&
      areEquivalentProviderModelIds(candidateSlug, servedModel)
    );
  });
  const candidates = [
    ...(servedIndex >= 0 ? route.slice(servedIndex + 1) : []),
    preferredFallback,
    ...CONTENT_FILTER_RETRY_CANDIDATES,
  ];
  const retryModel = candidates.find((candidate) => {
    if (paid && GLM_RECOVERY_MODEL_KEYS.has(candidate)) return false;
    if (options.hasImageInputs && !supportsMultimodalToolResults(candidate))
      return false;
    const candidateSlug = resolveSlug(candidate);
    return (
      candidateSlug !== undefined &&
      !areEquivalentProviderModelIds(candidateSlug, servedModel)
    );
  });
  if (!retryModel) {
    throw new Error(
      `No content-filter retry model differs from served model ${servedModel}`,
    );
  }
  return retryModel;
}

const resolveSlug = (modelName: string): string | undefined => {
  try {
    const lm = myProvider.languageModel(modelName) as { modelId?: unknown };
    return typeof lm?.modelId === "string" ? lm.modelId : undefined;
  } catch (err) {
    if (err instanceof NoSuchModelError) {
      // Stale fallback entry — treat as "no slug" so it can't bring down the
      // primary request. Anything else is an unexpected failure and surfaces.
      return undefined;
    }
    throw err;
  }
};

/**
 * Resolve a model's fallback chain to OpenRouter slugs.
 * Returns at most the number of fallback models accepted by OpenRouter, or an
 * empty array if the model has no chain or all entries are stale.
 */
export function getFallbackSlugs(
  modelName?: string,
  mode?: ChatMode,
  options: FallbackOptions = {},
): string[] {
  return resolveFallbackSlugs(
    getRecoveryFallbackKeys(modelName, options.subscription),
    mode,
    options,
  );
}

function resolveFallbackSlugs(
  fallbackKeys: readonly ModelName[] | undefined,
  mode: ChatMode | undefined,
  options: FallbackOptions,
): string[] {
  // Transparent fallbacks share reasoning options and can lower context capacity.
  // Max instead uses bounded, context-checked app-side recovery attempts.
  if (mode === "agent" && options.selectedModelOverride === "hackerai-max")
    return [];
  const excludedModelSlugs = options.excludedModelSlugs ?? [];
  return (
    fallbackKeys
      ?.map((key) => resolveSlug(key))
      .filter((s): s is string => typeof s === "string" && s.length > 0)
      .filter(
        (slug) =>
          !excludedModelSlugs.some((excludedSlug) =>
            areEquivalentProviderModelIds(slug, excludedSlug),
          ),
      ) ?? []
  ).slice(0, OPENROUTER_MAX_FALLBACK_MODELS);
}

const OPENROUTER_RESPONSE_MODEL_COST_KEYS: Record<string, string> = {
  [DEEPSEEK_1017_SLUG]: DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  [DEEPSEEK_1017_CANONICAL_SLUG]: DEEPSEEK_FLASH_LEGACY_MODEL_KEY,
  [DEEPSEEK_1214_SLUG]: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  [DEEPSEEK_1214_CANONICAL_SLUG]: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  "deepseek/deepseek-v4-flash": "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-20260423": "deepseek/deepseek-v4-flash",
  // Historical provider responses keep their original rates even though the
  // persisted registry alias now routes to V4.1.
  "deepseek/deepseek-v4-flash-0731": "deepseek/deepseek-v4-flash-0731",
  "deepseek/deepseek-v4-flash-20260731": "deepseek/deepseek-v4-flash-0731",
  "deepseek/deepseek-v4-pro-0813": "model-deepseek-v4-pro-0813",
  "deepseek/deepseek-v4-pro-20260813": "model-deepseek-v4-pro-0813",
  "x-ai/grok-4.5": "model-grok-4.5",
  "x-ai/grok-4.5-20260708": "model-grok-4.5",
  "x-ai/grok-4.6": "model-grok-4.6",
  [ERGO_1_SLUG]: MAX_ERGO_MODEL_KEY,
  [ERGO_1_CANONICAL_SLUG]: MAX_ERGO_MODEL_KEY,
  "z-ai/glm-5.3": "model-glm-5.3",
  "z-ai/glm-5.3-20260816": "model-glm-5.3",
  [GLM_5_3_FLASH_SLUG]: "model-glm-5.3-flash",
  // Keep historical responses separate from the active generic vision alias.
  "deepseek/deepseek-v4.1-flash": "model-deepseek-v4-flash-vision",
  "deepseek/deepseek-v4.1-flash-20260910": "model-deepseek-v4-flash-vision",
};

function resolveOpenRouterResponseModelCostKey(
  responseModel: string,
): string | undefined {
  return OPENROUTER_RESPONSE_MODEL_COST_KEYS[responseModel];
}

function areEquivalentProviderModelIds(
  firstModelId: string,
  secondModelId: string,
): boolean {
  if (firstModelId === secondModelId) return true;
  // The transport expands the logical route. Exclude it as a unit so a
  // content-filter retry cannot reintroduce the snapshot that just refused.
  if (
    isDeepSeekFlashRouteServedModelId(firstModelId) &&
    isDeepSeekFlashRouteServedModelId(secondModelId)
  )
    return true;
  const firstKey = resolveOpenRouterResponseModelCostKey(firstModelId);
  const secondKey = resolveOpenRouterResponseModelCostKey(secondModelId);
  return firstKey !== undefined && firstKey === secondKey;
}

export function resolveServedModelForCostAccounting({
  modelName,
  responseModel,
}: {
  modelName: string;
  responseModel?: string;
  mode?: ChatMode;
  options?: FallbackOptions;
}): string {
  if (!responseModel) return modelName;
  // Both Cyber revisions share a billing key. Keep the wire ID in response metadata.
  if (isInferenceCyberModel(modelName) && isInferenceCyberModel(responseModel))
    return modelName;

  const candidateKeys = [
    modelName as ModelName,
    ...(getFallbackKeys(modelName) ?? []),
  ];
  const matchedKey = candidateKeys.find(
    (key) => resolveSlug(key) === responseModel,
  );

  return (
    matchedKey ??
    resolveOpenRouterResponseModelCostKey(responseModel) ??
    responseModel
  );
}

/**
 * Build provider options for streamText
 */
export function buildProviderOptions(
  isReasoningModel: boolean,
  userId?: string,
  modelName?: string,
  mode?: ChatMode,
  options: FallbackOptions = {},
) {
  // Direct provider: never send OpenRouter routing, plugins, or user IDs.
  if (isInferenceCyberModel(options.requestedModelSlug)) {
    return {
      inference: {
        reasoningEffort:
          options.selectedModelOverride === "hackerai-max" ||
          options.selectedModelOverride === "hackerai-pro"
            ? "max"
            : options.selectedModelOverride === "hackerai-fast"
              ? "low"
              : "high",
      },
    } as Record<"inference", { reasoningEffort: "max" | "high" | "low" }>;
  }
  const modelId =
    options.requestedModelSlug ??
    (modelName ? resolveSlug(modelName) : undefined);
  const isDeepSeekV4 = modelId?.startsWith("deepseek/deepseek-v4") ?? false;
  // Free Ask keeps mandatory reasoning low even when a caller supplies a
  // different reasoning override.
  const isFreeAsk =
    mode === "ask" &&
    (options.isFreeAskRequest === true ||
      modelName === "ask-model-free" ||
      modelName === "ask-model-free-glm" ||
      modelName === "ask-model-free-deepseek-v41");
  const isGrok45 = modelId === GROK_4_5_SLUG;
  const isGrok46 = modelId === GROK_4_6_SLUG;
  // Agent DeepSeek routes default to high; paid Auto and free Agent opt into
  // max below and explicit Fast uses low on the current Flash snapshot.
  const isAgentDeepSeekV4 = mode === "agent" && isDeepSeekV4;
  const usesMaxDeepSeekReasoning =
    isAgentDeepSeekV4 &&
    (options.isPaidAutoAgentRequest === true ||
      modelName === "agent-model-free");
  const fallbackSlugs = getFallbackSlugs(modelName, mode, options);
  // Reasoning follows the route's full chain, so excluded models and the
  // paid GLM filter do not change the primary model's reasoning effort.
  const reasoningFallbackSlugs = resolveFallbackSlugs(
    getFallbackKeys(modelName),
    mode,
    { ...options, excludedModelSlugs: undefined },
  );
  // OpenRouter applies one reasoning configuration to both the primary model
  // and every provider fallback. Ask GLM vision uses high, legacy Standard Grok
  // vision uses medium, and Pro/full reasoning routes remain high. Agent GLM
  // Flash routes omit this option so each provider model uses its default.
  const isMediumGrok45Vision = modelName === "model-grok-4.5" && isGrok45;
  const isStandardGlmFlashVision = modelName === "model-glm-5.3-flash";
  const isTitleGeneration = modelName === "title-generator-model";
  const usesDefaultGlmFlashAgentReasoning =
    mode === "agent" && modelId === GLM_5_3_FLASH_SLUG && !isTitleGeneration;
  const routesThroughHighReasoningModel =
    isGrok45 ||
    isGrok46 ||
    reasoningFallbackSlugs.includes(GROK_4_5_SLUG) ||
    reasoningFallbackSlugs.includes(GROK_4_6_SLUG) ||
    reasoningFallbackSlugs.includes(GLM_5_3_SLUG);
  // Only explicit tier requests on the snapshot use this policy. The legacy
  // vision aliases also serve allowance rescue and retain their own defaults.
  const isExplicitPaidFlashTier =
    mode === "agent" &&
    isDeepSeekFlashLogicalModelKey(modelName) &&
    isDeepSeekFlashRouteServedModelId(modelId) &&
    (options.selectedModelOverride === "hackerai-fast" ||
      options.selectedModelOverride === "hackerai-pro");
  const baseProviderRouting = modelId
    ? getOpenRouterProviderRoutingForModel(modelId, modelName)
    : undefined;
  const providerRouting = options.ignoredProviderSlugs?.length
    ? (() => {
        const ignore = [...new Set(options.ignoredProviderSlugs)];
        if (baseProviderRouting && "order" in baseProviderRouting) {
          const { order, ...restBase } = baseProviderRouting;
          const filteredOrder = order.filter(
            (entry) =>
              !ignore.some(
                (slug) => entry === slug || entry.startsWith(`${slug}/`),
              ),
          );
          return {
            ...restBase,
            ...(filteredOrder.length > 0 ? { order: filteredOrder } : {}),
            ignore,
          };
        }
        return {
          ...baseProviderRouting,
          ignore,
        };
      })()
    : baseProviderRouting;
  // Max uses the same high effort for native Grok text and vision, including
  // continuation steps whose caller still carries an older reasoning override.
  const usesFixedMaxGrokReasoning =
    isGrok46 && options.selectedModelOverride === "hackerai-max";
  // GLM titles need mandatory reasoning, kept low for the small output budget.
  // Max Ergo uses the same fixed high effort as Grok Max.
  const reasoning =
    modelName === MAX_ERGO_MODEL_KEY
      ? { enabled: true, effort: "high" }
      : isExplicitPaidFlashTier
        ? {
            enabled: true,
            effort:
              options.selectedModelOverride === "hackerai-pro" ? "max" : "low",
          }
        : isDeepSeekFlashLogicalModelKey(modelName)
          ? {
              enabled: true,
              effort:
                mode === "agent" &&
                options.selectedModelOverride === "hackerai-max"
                  ? "max"
                  : options.selectedModelOverride === "hackerai-fast"
                    ? "low"
                    : "high",
            }
          : isTitleGeneration
            ? { enabled: true, effort: "low" }
            : isStandardGlmFlashVision
              ? {
                  enabled: true,
                  effort: "high",
                }
              : isMediumGrok45Vision
                ? {
                    enabled: true,
                    effort: "medium",
                  }
                : routesThroughHighReasoningModel
                  ? !usesFixedMaxGrokReasoning &&
                    isHighOrGreaterReasoningOverride(options.reasoningOverride)
                    ? options.reasoningOverride
                    : {
                        enabled: true,
                        effort: "high",
                      }
                  : (options.reasoningOverride ??
                    (isHighReasoningModel(modelName) || isAgentDeepSeekV4
                      ? {
                          enabled: true,
                          effort: "high",
                        }
                      : isReasoningModel
                        ? {
                            enabled: true,
                            ...(isDeepSeekV4 ? { effort: "xhigh" } : {}),
                          }
                        : { enabled: false }));

  return {
    openrouter: {
      ...(!usesDefaultGlmFlashAgentReasoning && {
        reasoning: isFreeAsk
          ? { enabled: true, effort: "low" }
          : usesMaxDeepSeekReasoning
            ? { enabled: true, effort: "max" }
            : reasoning,
      }),
      ...(options.hasPdfAttachments && isDeepSeekV4
        ? {
            plugins: [
              {
                id: "file-parser" as const,
                pdf: { engine: options.pdfParserEngine ?? "mistral-ocr" },
              },
            ],
          }
        : {}),
      ...(userId && { user: userId }),
      ...buildPromptCacheOptions(modelId ?? "", options.cacheSessionId)
        .openrouter,
      ...((providerRouting ||
        isExplicitPaidFlashTier ||
        usesMaxDeepSeekReasoning) && {
        provider: {
          ...providerRouting,
          ...((isExplicitPaidFlashTier || usesMaxDeepSeekReasoning) && {
            require_parameters: true,
          }),
        },
      }),
      ...(fallbackSlugs.length > 0 && { models: fallbackSlugs }),
    },
  } as const;
}

const ANTHROPIC_CACHE_BREAKPOINT = {
  openrouter: { cacheControl: { type: "ephemeral" as const } },
};

/**
 * Cache the reusable instructions before runtime context, then the full prompt.
 * Non-Anthropic routes and stored prompts without a boundary keep their shape.
 */
export function buildSystemPrompt(
  systemPrompt: string,
  modelName: string,
  requestedModelSlug?: string,
): string | SystemModelMessage | SystemModelMessage[] {
  const needsExplicitCache =
    isAnthropicModel(modelName) ||
    modelName === GROK_4_6_BEDROCK_MODEL_KEY ||
    (requestedModelSlug !== undefined &&
      requestedModelSlug.startsWith("anthropic/"));
  if (!needsExplicitCache) return systemPrompt;
  const boundary = systemPrompt.indexOf(SYSTEM_PROMPT_RUNTIME_BOUNDARY);
  const contents =
    boundary > 0
      ? [systemPrompt.slice(0, boundary), systemPrompt.slice(boundary)]
      : [systemPrompt];
  const messages: SystemModelMessage[] = contents.map((content) => ({
    role: "system",
    content,
    providerOptions: ANTHROPIC_CACHE_BREAKPOINT,
  }));
  return messages.length === 1 ? messages[0] : messages;
}

/**
 * Appends a <system-reminder> block to the last user message's text part.
 * Returns a new array (does not mutate input).
 */
export function appendSystemReminderToLastUserMessage(
  messages: UIMessage[],
  reminderContent: string,
): UIMessage[] {
  const result = [...messages];
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i].role === "user") {
      const parts = [...(result[i].parts || [])];
      const textPartIndex = parts.findIndex((p) => p.type === "text");

      if (textPartIndex >= 0) {
        const textPart = parts[textPartIndex] as { type: "text"; text: string };
        parts[textPartIndex] = {
          ...textPart,
          text: `${textPart.text}\n\n<system-reminder>\n${reminderContent}\n</system-reminder>`,
        };
      } else {
        parts.push({
          type: "text" as const,
          text: `<system-reminder>\n${reminderContent}\n</system-reminder>`,
        });
      }

      result[i] = { ...result[i], parts };
      break;
    }
  }
  return result;
}

export type NoteInjectionOpts = {
  userId: string;
  subscription: SubscriptionTier;
  shouldIncludeNotes: boolean;
  /**
   * Present only when notes_relevant_recall_v1 was evaluated on for this
   * request. Replaces the general-notes dump with bounded relevant recall.
   */
  relevantRecall?: RelevantRecallScope;
};

const NOTE_MUTATION_TOOLS = new Set([
  "create_note",
  "update_note",
  "delete_note",
]);

/** Failed note mutations change nothing, so they never trigger a refresh. */
export function hasSuccessfulNoteMutation(toolResults: unknown): boolean {
  return (
    Array.isArray(toolResults) &&
    toolResults.some((result) => {
      const entry = result as { toolName?: string; output?: unknown };
      return (
        NOTE_MUTATION_TOOLS.has(entry?.toolName ?? "") &&
        (entry.output as { success?: unknown } | undefined)?.success !== false
      );
    })
  );
}

/** Renders the current notes block; rejects when the lookup fails. */
async function loadNotesSection(opts: NoteInjectionOpts): Promise<string> {
  if (opts.relevantRecall) {
    return (
      await buildRelevantNotesSection({
        userId: opts.userId,
        scope: opts.relevantRecall,
      })
    ).section;
  }
  return generateNotesSection(await getNotes({ ...opts, throwOnError: true }));
}

// Without this, a failed lookup looks the same as having no saved notes.
const NOTES_LOOKUP_FAILED =
  "Saved notes could not be loaded for this task. Use list_notes before you rely on the user's preferences or earlier observations.";

/**
 * Fetches user notes and injects them into messages via <system-reminder>.
 * Returns the (possibly updated) messages array.
 */
export async function injectNotesIntoMessages(
  messages: UIMessage[],
  opts: NoteInjectionOpts & {
    /**
     * Notes fetch started earlier in the request so it overlaps other
     * preflight work instead of adding a round-trip right before the model
     * call. Falls back to fetching here when absent. Ignored by recall.
     */
    preloadedNotes?: Promise<Awaited<ReturnType<typeof getNotes>>>;
    /** The same for relevant recall, from `preloadRelevantNotesSection`. */
    preloadedRecall?: Promise<RelevantNotesSection | undefined>;
    /** The model can look notes up itself, so tell it when loading failed. */
    hasNotesTools?: boolean;
  },
): Promise<UIMessage[]> {
  if (!opts.shouldIncludeNotes) return messages;

  try {
    let notesContent: string;
    if (opts.relevantRecall) {
      const recalled =
        (await opts.preloadedRecall) ??
        (await buildRelevantNotesSection({
          userId: opts.userId,
          scope: opts.relevantRecall,
        }));
      recordRelevantRecallExposure(opts.userId, recalled);
      notesContent = recalled.section;
    } else {
      notesContent = generateNotesSection(
        await (opts.preloadedNotes ??
          getNotes({
            userId: opts.userId,
            subscription: opts.subscription,
            throwOnError: true,
          })),
      );
    }
    if (!notesContent) return messages;

    return appendSystemReminderToLastUserMessage(messages, notesContent);
  } catch (error) {
    logger.warn("Failed to fetch notes, continuing without them", {
      userId: opts.userId,
      error: redactSensitiveErrorMessage(
        error instanceof Error ? error.message : String(error),
      ),
    });
    return opts.hasNotesTools
      ? appendSystemReminderToLastUserMessage(messages, NOTES_LOOKUP_FAILED)
      : messages;
  }
}

// Regex to match a system-reminder block that contains <notes>.
// Uses \s* instead of literal \n so it stays in sync even if the
// template strings in appendSystemReminderToLastUserMessage or
// generateNotesSection change their whitespace slightly.
const NOTES_REMINDER_REGEX =
  /<system-reminder>\s*<notes>[\s\S]*?<\/notes>\s*<\/system-reminder>/;

/**
 * Replaces the notes <system-reminder> block inside a text string.
 * Returns the original string unchanged if no notes block is found.
 */
export function replaceNotesBlock(
  text: string,
  newNotesContent: string,
): string {
  if (NOTES_REMINDER_REGEX.test(text)) {
    return newNotesContent
      ? text.replace(
          NOTES_REMINDER_REGEX,
          `<system-reminder>\n${newNotesContent}\n</system-reminder>`,
        )
      : text.replace(NOTES_REMINDER_REGEX, "");
  }
  return text;
}

/**
 * Updates the notes in model messages (ModelMessage[]) from prepareStep.
 * Preserves full conversation history (tool calls, results, assistant messages).
 *
 * The AI SDK does NOT preserve `<system-reminder>` text that was injected into
 * user messages via `appendSystemReminderToLastUserMessage`. So on subsequent
 * agentic steps, the notes block will be missing from prepareStep's messages.
 *
 * Strategy:
 * 1. Try to find and replace an existing `<notes>` block (in case the SDK
 *    does preserve it in some path).
 * 2. If no block is found, append the notes as a new `<system-reminder>` to
 *    the last user message — this ensures the model always sees fresh notes.
 */
export async function refreshNotesInModelMessages(
  messages: Array<Record<string, unknown>>,
  opts: NoteInjectionOpts,
): Promise<Array<Record<string, unknown>>> {
  if (!opts.shouldIncludeNotes) return messages;

  try {
    // A failed lookup throws and keeps the existing block; it must never be
    // mistaken for every note having been deleted.
    const newNotesContent = await loadNotesSection(opts);

    // First pass: try to replace (or remove) an existing notes block.
    // replaceNotesBlock handles empty newNotesContent by removing the block.
    const result = [...messages];
    for (let i = result.length - 1; i >= 0; i--) {
      const msg = result[i];
      if (msg.role !== "user") continue;

      const content = msg.content;

      if (typeof content === "string") {
        const updated = replaceNotesBlock(content, newNotesContent);
        if (updated !== content) {
          result[i] = { ...msg, content: updated };
          return result;
        }
      } else if (Array.isArray(content)) {
        const parts = [...(content as Array<Record<string, unknown>>)];
        for (let j = 0; j < parts.length; j++) {
          if (parts[j].type !== "text") continue;
          const text = parts[j].text as string;
          const updated = replaceNotesBlock(text, newNotesContent);
          if (updated !== text) {
            parts[j] = { ...parts[j], text: updated };
            result[i] = { ...msg, content: parts };
            return result;
          }
        }
      }
    }

    // Nothing to append if user has no notes (and no existing block to remove)
    if (!newNotesContent) return messages;

    // No existing notes block found (AI SDK strips <system-reminder> from its
    // internal message state). Append the notes to the last user message.
    return appendReminderToModelMessages(result, newNotesContent);
  } catch (error) {
    logger.warn("Failed to refresh notes in prepareStep, continuing without", {
      userId: opts.userId,
      error: redactSensitiveErrorMessage(
        error instanceof Error ? error.message : String(error),
      ),
    });
    return messages;
  }
}

/** Updated facts are new history, not an edit to an already-sent user request. */
export async function getAppendedNotesUpdate(
  toolResults: unknown[],
  opts: NoteInjectionOpts,
): Promise<string | undefined> {
  if (!opts.shouldIncludeNotes || !hasSuccessfulNoteMutation(toolResults))
    return;
  try {
    const notes = await loadNotesSection(opts);
    return opts.relevantRecall
      ? `Current relevant saved notes for this task. This snapshot supersedes earlier saved-note snapshots; it does not change the user's task or permissions.\n${notes || "No relevant saved notes."}`
      : `Current saved notes. This snapshot supersedes earlier saved-note snapshots; it does not change the user's task or permissions.\n${notes || "No saved notes remain."}`;
  } catch {
    return; // A failed lookup must never be represented as notes being deleted.
  }
}

/**
 * Loads the current notes block for re-injection after context compaction so
 * saved preferences and target observations survive summary replacement.
 * Fails open to undefined so a transient notes lookup error never aborts a run.
 */
export async function buildPostCompactionNotesReminder(
  opts: NoteInjectionOpts,
): Promise<string | undefined> {
  if (!opts.shouldIncludeNotes) return undefined;
  try {
    const notes = await loadNotesSection(opts);
    return notes
      ? `<system-reminder>\n${notes}\n</system-reminder>`
      : undefined;
  } catch (error) {
    logger.warn("Failed to re-inject notes after compaction", {
      userId: opts.userId,
      error: redactSensitiveErrorMessage(
        error instanceof Error ? error.message : String(error),
      ),
    });
    return undefined;
  }
}

/**
 * Appends a <system-reminder> block to the last user message in a ModelMessage array.
 * Used in prepareStep to inject runtime reminders without mutating the original.
 */
export function appendReminderToModelMessages(
  messages: Array<Record<string, unknown>>,
  reminderText: string,
): Array<Record<string, unknown>> {
  const result = [...messages];
  const reminder = `<system-reminder>\n${reminderText}\n</system-reminder>`;
  for (let i = result.length - 1; i >= 0; i--) {
    const msg = result[i];
    if (msg.role !== "user") continue;
    const content = msg.content;
    if (typeof content === "string") {
      result[i] = { ...msg, content: `${content}\n\n${reminder}` };
    } else if (Array.isArray(content)) {
      const parts = [...content];
      const textIdx = parts.findLastIndex(
        (p: unknown) => (p as Record<string, unknown>).type === "text",
      );
      if (textIdx >= 0) {
        const part = parts[textIdx] as Record<string, unknown>;
        parts[textIdx] = {
          ...part,
          text: `${part.text as string}\n\n${reminder}`,
        };
      } else {
        parts.push({ type: "text", text: reminder });
      }
      result[i] = { ...msg, content: parts };
    }
    break;
  }
  return result;
}

/**
 * Shared logic for the post-prune section of prepareStep in both
 * chat-handler.ts and agent-task.ts: refreshes notes if a note tool
 * was used.
 */
export async function applyPrepareStepReminders(
  messages: Array<Record<string, unknown>>,
  opts: {
    toolResults: unknown[];
    noteInjectionOpts: NoteInjectionOpts;
  },
): Promise<Array<Record<string, unknown>>> {
  // Append refreshed notes as a new user turn instead of rewriting an earlier
  // user message in place, preserving provider prompt-cache prefixes.
  const notesUpdate = await getAppendedNotesUpdate(
    opts.toolResults,
    opts.noteInjectionOpts,
  );
  if (notesUpdate) {
    return [
      ...messages,
      {
        role: "user",
        content: `<system-reminder>\n${notesUpdate}\n</system-reminder>`,
      },
    ];
  }

  return messages;
}

/**
 * Free-tier agent mode is restricted to the local sandbox.
 * Model overrides are normalized to auto before stream setup.
 * Throws ChatSDKError("forbidden:chat") if the sandbox gate fails.
 */
export function assertFreeAgentGates(args: {
  mode: ChatMode;
  subscription: SubscriptionTier;
  sandboxPreference: SandboxPreference | undefined;
}): void {
  const { mode, subscription, sandboxPreference } = args;
  if (!isAgentMode(mode) || subscription !== "free") return;

  const isLocalSandbox = sandboxPreference && sandboxPreference !== "e2b";
  if (!isLocalSandbox) {
    throw new ChatSDKError(
      "forbidden:chat",
      "Agent mode on the free plan requires a local sandbox. Install the desktop app or upgrade to Pro for cloud access.",
    );
  }
}

export { assertChatModeAccess } from "@/lib/utils/mode-helpers";

/**
 * Build the extra-usage config for paid users with `extra_usage_enabled`.
 * Falls back to an optimistic config if the balance lookup fails so a
 * transient Convex error doesn't silently disable extra usage and force
 * the user into the hard subscription limit.
 */
export async function buildExtraUsageConfig(args: {
  userId: string;
  subscription: SubscriptionTier;
  userCustomization: UserCustomization | null | undefined;
  organizationId?: string;
  failClosedOnLookupError?: boolean;
}): Promise<ExtraUsageConfig | undefined> {
  const {
    userId,
    subscription,
    userCustomization,
    organizationId,
    failClosedOnLookupError = false,
  } = args;
  if (subscription === "free") return undefined;

  // Team users: extra usage is org-funded and admin-controlled. Personal
  // extra_usage settings are ignored — overflow routes through the team pool.
  if (subscription === "team") {
    if (!organizationId) return undefined;
    const state = await getTeamExtraUsageState(organizationId, userId);
    if (!state) {
      if (failClosedOnLookupError) {
        throw new ChatSDKError(
          "rate_limit:chat",
          "Current team billing authorization could not be verified. Start a new Agent request and try again.",
        );
      }
      console.warn(
        `[chat-handler] getTeamExtraUsageState returned null for org ${organizationId}, using optimistic extra usage config`,
      );
      return { enabled: true, hasBalance: true, autoReloadEnabled: false };
    }
    if (!state.enabled || state.memberDisabled) return undefined;
    return {
      enabled: true,
      hasBalance: state.balanceDollars > 0,
      balanceDollars: state.balanceDollars,
      autoReloadEnabled: state.autoReloadEnabled,
      ...(state.monthlyCapDollars !== undefined && {
        monthlyCapDollars: state.monthlyCapDollars,
      }),
      ...(state.monthlySpentDollars !== undefined && {
        monthlySpentDollars: state.monthlySpentDollars,
      }),
      ...(state.monthlyRemainingDollars !== undefined && {
        monthlyRemainingDollars: state.monthlyRemainingDollars,
      }),
    };
  }

  if (!(userCustomization?.extra_usage_enabled ?? false)) return undefined;

  const balanceInfo = await getExtraUsageBalance(userId);

  if (!balanceInfo) {
    if (failClosedOnLookupError) {
      throw new ChatSDKError(
        "rate_limit:chat",
        "Current extra usage authorization could not be verified. Start a new Agent request and try again.",
      );
    }
    console.warn(
      `[chat-handler] getExtraUsageBalance returned null for user ${userId}, using optimistic extra usage config`,
    );
    return { enabled: true, hasBalance: true, autoReloadEnabled: false };
  }

  return {
    enabled: true,
    hasBalance: balanceInfo.balanceDollars > 0,
    balanceDollars: balanceInfo.balanceDollars,
    autoReloadEnabled: balanceInfo.autoReloadEnabled,
    ...(balanceInfo.monthlyCapDollars !== undefined && {
      monthlyCapDollars: balanceInfo.monthlyCapDollars,
    }),
    ...(balanceInfo.monthlySpentDollars !== undefined && {
      monthlySpentDollars: balanceInfo.monthlySpentDollars,
    }),
    ...(balanceInfo.monthlyRemainingDollars !== undefined && {
      monthlyRemainingDollars: balanceInfo.monthlyRemainingDollars,
    }),
  };
}

/**
 * Pre-flight token estimate used to size the rate-limit deduction before
 * the actual stream runs. File tokens are excluded (PDF counts are
 * inaccurate; deductUsage reconciles against real provider cost). Tool
 * schemas can't be computed here (they depend on sandboxManager), so we
 * approximate: ~1500 for agent (~8 tools), ~500 for ask (~4 tools).
 */
export interface PreflightInputEstimate {
  estimatedInputTokens: number;
  systemPromptText: string | null;
  systemPromptTokens: number;
}

export async function estimatePreflightInputDetails(args: {
  mode: ChatMode;
  subscription: SubscriptionTier;
  userId: string;
  selectedModel: ModelName;
  selectedModelOverride?: SelectedModel;
  userCustomization: UserCustomization | null | undefined;
  truncatedMessages: UIMessage[];
  cloudSandboxProvider?: "e2b";
}): Promise<PreflightInputEstimate> {
  const {
    mode,
    subscription,
    userId,
    selectedModel,
    selectedModelOverride,
    userCustomization,
    truncatedMessages,
    cloudSandboxProvider,
  } = args;
  if (!isAgentMode(mode) && subscription === "free") {
    return {
      estimatedInputTokens: 0,
      systemPromptText: null,
      systemPromptTokens: 0,
    };
  }

  const messageTokens = countMessagesTokens(truncatedMessages);
  const estimatedSystemPrompt = await systemPrompt(
    userId,
    mode,
    subscription,
    selectedModel,
    userCustomization,
    null,
    "full_access",
    false,
    cloudSandboxProvider,
    selectedModelOverride,
  );
  const systemTokens = safeCountTokens(estimatedSystemPrompt);
  const toolSchemaOverhead = isAgentMode(mode) ? 1500 : 500;
  return {
    estimatedInputTokens: messageTokens + systemTokens + toolSchemaOverhead,
    systemPromptText: estimatedSystemPrompt,
    systemPromptTokens: systemTokens,
  };
}

export async function estimatePreflightInputTokens(args: {
  mode: ChatMode;
  subscription: SubscriptionTier;
  userId: string;
  selectedModel: ModelName;
  selectedModelOverride?: SelectedModel;
  userCustomization: UserCustomization | null | undefined;
  truncatedMessages: UIMessage[];
}): Promise<number> {
  const { estimatedInputTokens } = await estimatePreflightInputDetails(args);
  return estimatedInputTokens;
}

/**
 * Builds the `messageMetadata` callback for `result.toUIMessageStream(...)`,
 * attaching consistent start/finish timing metadata across primary and retry
 * streams in Ask and Agent-Long.
 */
export function createStreamMessageMetadata({
  mode,
  startTime,
  recoverySourceMessageId,
  triggerRunId,
}: {
  mode: ChatMode;
  startTime: number;
  recoverySourceMessageId?: string;
  triggerRunId?: string;
}) {
  return ({ part }: { part: { type: string } }) => {
    if (part.type === "start") {
      return {
        mode,
        createdAt: startTime,
        generationStartedAt: startTime,
        ...(triggerRunId && { triggerRunId }),
        ...(recoverySourceMessageId && {
          recoverySourceMessageId,
        }),
      };
    }

    if (part.type === "finish") {
      return {
        mode,
        createdAt: startTime,
        generationStartedAt: startTime,
        generationTimeMs: Date.now() - startTime,
      };
    }
  };
}
