import "server-only";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
  isDeepSeekFlashLogicalModelKey,
} from "@/lib/experiments/paid-deepseek-1017";

import {
  AGENT_CONCISE_CHECKPOINT_PROMPT,
  getCompactionResponseFormat,
} from "./structured-summary";

import {
  CompactionModelPolicy,
  COMPACTION_FALLBACK_MODEL,
  COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
  MAX_CONTEXT_SUMMARY_INPUT_TOKENS,
  hasStructuredCompactionSummary,
} from "@/lib/chat/summarization/compaction-policy";
import { resolveOpenRouterProviderSlug } from "@/lib/ai/openrouter-provider-slugs";
import { isInferenceCyberModel } from "@/lib/ai/inference";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";

import {
  UIMessage,
  UIMessageStreamWriter,
  LanguageModel,
  ToolSet,
  ModelMessage,
} from "ai";
import { v4 as uuidv4 } from "uuid";
import { SubscriptionTier, ChatMode, Todo, AnySandbox } from "@/types";
import { countMessagesTokens, safeCountTokens } from "@/lib/token-utils";
import { estimateSummaryInputTokens } from "./helpers";
import {
  startSummarizationProgress,
  writeSummarizationFailed,
  writeSummarizationCompleted,
} from "@/lib/utils/stream-writer-utils";
import {
  getSandboxArtifactDirectory,
  isCentrifugoSandbox,
  isCloudSandbox,
} from "@/lib/ai/tools/utils/sandbox-types";
import type { CentrifugoSandbox } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import type { Id } from "@/convex/_generated/dataModel";
import { myProvider } from "@/lib/ai/providers";
import {
  isRecoverableStartupCompactionError,
  isCompactionTimeout,
  STARTUP_COMPACTION_FALLBACK_MODELS,
  STARTUP_COMPACTION_VARIANT,
  InvalidCompactionSummaryError,
  type StartupCompactionContext,
} from "./startup-compaction";
import {
  STARTUP_PRIMARY_HARD_STOP_MS,
  StartupSummaryAttempt,
} from "./startup-overlap";
import type { ProviderPromptPressure } from "./provider-pressure";
import type { PreparedPromptVariant } from "./prepared-compaction";

import {
  MESSAGES_TO_KEEP_UNSUMMARIZED,
  getSummaryInputMaxTokens,
  getSummarizationThresholdTokens,
} from "./constants";
import {
  NO_SUMMARIZATION,
  generateSummaryText,
  buildSummaryMessage,
  persistSummary,
  isSummaryMessage,
  extractSummaryText,
  buildSummaryPersistenceMetadata,
  persistSummaryTranscript,
  resolveSummarizationMaxTokens,
} from "./helpers";
import type { SummarizationResult, SummarizationUsage } from "./helpers";
import {
  getRetainedTailBudgetTokens,
  selectRetainedTailForSummarization,
} from "./retained-tail";
import {
  appendUserMessageContext,
  buildUserMessageContext,
} from "./user-message-context";

import { buildRuntimeContext, appendRuntimeContext } from "./runtime-context";
import { buildTranscriptNotice } from "./in-run-persistence";
import type { SummaryPersistenceMetadata } from "./helpers";

export type { SummarizationResult, SummarizationUsage } from "./helpers";

export type EnsureSandbox = () => Promise<AnySandbox>;

type CompactionLogReason =
  "provider_pressure" | "provider_input_tokens" | "estimated_token_threshold";

type SummarizationAttempt = "primary" | "fallback";

export type ContextCompactionPhase = "summary_generation" | "transcript_saving";
export type ContextCompactionPhaseReporter = (
  phase: ContextCompactionPhase,
  durationMs: number,
) => void;
export type BackgroundWorkRegistrar = (work: Promise<void>) => void;

export const CONTEXT_COMPACTION_MODEL_NAME = "model-glm-5.3-flash";
const CONTEXT_COMPACTION_MODEL_CHAIN = [
  CONTEXT_COMPACTION_MODEL_NAME,
  ...STARTUP_COMPACTION_FALLBACK_MODELS,
] as const;
const SUMMARIZATION_RETRY_MODEL_BY_MODE: Record<ChatMode, string> = {
  ask: "fallback-ask-model",
  agent: "fallback-agent-model",
};
// Keep the adjacent legacy wire fallback after the current logical primary.
const SUMMARIZATION_RETRY_FALLBACK_MODEL_SLUGS = [DEEPSEEK_1017_SLUG] as const;
const SUMMARIZATION_ATTEMPT_ERROR_KEY = "__hackeraiSummarizationAttempt";
// Final summary-only recovery for a rolling Grok Bedrock checkpoint whose
// policy chain ends in a GLM Flash timeout. Non-Flash GLM 5.3 is registered
// with a 1M context and supports strict output on our allowed ZDR routes.
const GROK_ROLLING_TIMEOUT_RECOVERY_MODEL = "model-glm-5.3";

const getLanguageModelId = (
  languageModel: LanguageModel,
): string | undefined => {
  const modelId = (languageModel as { modelId?: unknown }).modelId;
  return typeof modelId === "string" && modelId.length > 0
    ? modelId
    : undefined;
};

const getErrorRecord = (error: unknown): Record<string, unknown> | null =>
  typeof error === "object" && error !== null
    ? (error as Record<string, unknown>)
    : null;

const getHeaderValue = (
  headers: unknown,
  headerName: string,
): string | undefined => {
  if (!headers) return undefined;
  if (headers instanceof Headers) {
    return (
      headers.get(headerName) ??
      headers.get(headerName.toLowerCase()) ??
      undefined
    );
  }
  if (typeof headers !== "object" || headers === null) return undefined;

  const lowerHeaderName = headerName.toLowerCase();
  for (const [key, value] of Object.entries(
    headers as Record<string, unknown>,
  )) {
    if (key.toLowerCase() !== lowerHeaderName) continue;
    return typeof value === "string" ? value : undefined;
  }

  return undefined;
};

const getBoundedErrorMessage = (error: unknown): string | undefined => {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
};

const getBoundedErrorStack = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || !error.stack) return undefined;
  return error.stack.length > 1200
    ? `${error.stack.slice(0, 1200)}...`
    : error.stack;
};

const markSummarizationAttemptError = (
  error: unknown,
  attempt: SummarizationAttempt,
  modelName?: string,
) => {
  const record = getErrorRecord(error);
  if (record) {
    record[SUMMARIZATION_ATTEMPT_ERROR_KEY] = attempt;
    if (modelName) record.__hackeraiSummarizationModel = modelName;
  }
};

const getSummarizationAttemptFromError = (
  error: unknown,
): SummarizationAttempt => {
  const record = getErrorRecord(error);
  return record?.[SUMMARIZATION_ATTEMPT_ERROR_KEY] === "fallback"
    ? "fallback"
    : "primary";
};

const getSummarizationModelFromError = (error: unknown): LanguageModel => {
  const modelName = getErrorRecord(error)?.__hackeraiSummarizationModel;
  return myProvider.languageModel(
    typeof modelName === "string" ? modelName : CONTEXT_COMPACTION_MODEL_NAME,
  );
};

const summarizeSummarizationErrorForLog = (error: unknown) => {
  const record = getErrorRecord(error);
  const responseBody =
    typeof record?.responseBody === "string" ? record.responseBody : undefined;

  return {
    error_name:
      error instanceof Error && error.name ? error.name : typeof error,
    error_message: getBoundedErrorMessage(error),
    error_stack: getBoundedErrorStack(error),
    provider_status_code:
      typeof record?.statusCode === "number" ? record.statusCode : undefined,
    openrouter_generation_id: getHeaderValue(
      record?.responseHeaders,
      "x-generation-id",
    ),
    response_body_empty:
      responseBody !== undefined ? responseBody.trim().length === 0 : undefined,
    response_body_length: responseBody?.length,
  };
};

const isMalformedProviderJsonError = (
  error: unknown,
  depth: number = 0,
): boolean => {
  if (depth > 4) return false;

  const message = error instanceof Error ? error.message : String(error);
  const record = getErrorRecord(error);
  const responseBody =
    typeof record?.responseBody === "string" ? record.responseBody : undefined;
  const statusCode =
    typeof record?.statusCode === "number" ? record.statusCode : undefined;

  if (
    message.includes("Invalid JSON response") ||
    message.includes("JSON parsing failed") ||
    (error instanceof Error && error.name === "AI_JSONParseError") ||
    (statusCode === 200 &&
      responseBody !== undefined &&
      responseBody.trim().length === 0)
  ) {
    return true;
  }

  if (Array.isArray(record?.errors)) {
    return record.errors.some((nestedError) =>
      isMalformedProviderJsonError(nestedError, depth + 1),
    );
  }

  return record?.cause !== undefined
    ? isMalformedProviderJsonError(record.cause, depth + 1)
    : false;
};

const buildSummarizationRetryProviderOptions = (
  providerOptions?: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> => {
  const retryProviderOptions: Record<string, Record<string, unknown>> = {};
  for (const [providerName, options] of Object.entries(providerOptions ?? {})) {
    retryProviderOptions[providerName] = { ...options };
  }

  retryProviderOptions.openrouter = {
    ...(retryProviderOptions.openrouter ?? {}),
    reasoning: { enabled: true, effort: "low" },
    models: [...SUMMARIZATION_RETRY_FALLBACK_MODEL_SLUGS],
  };

  return retryProviderOptions;
};

const buildContextCompactionProviderOptions = (
  providerOptions?: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> => {
  const openrouter = providerOptions?.openrouter ?? {};
  return {
    openrouter: {
      ...(typeof openrouter.user === "string" ? { user: openrouter.user } : {}),
      reasoning: { enabled: true, effort: "low" },
    },
  };
};

// OpenRouter's manual order overrides session affinity. Prefer the first
// already permitted tier of the provider that served the warm Flash step.
// A display name is never itself an endpoint or permission to add one.
function preferWarmProvider(
  provider: Record<string, unknown>,
  warmProvider?: string,
) {
  const { order, ignore } = provider;
  const slug = resolveOpenRouterProviderSlug(warmProvider);
  if (
    !slug ||
    !Array.isArray(order) ||
    !order.every((entry) => typeof entry === "string") ||
    provider.only !== undefined ||
    provider.sort !== undefined ||
    provider.allow_fallbacks !== true
  )
    return provider;
  const index = order.findIndex(
    (entry) => entry === slug || entry.startsWith(slug + "/"),
  );
  if (
    index <= 0 ||
    (Array.isArray(ignore) &&
      (ignore.includes(slug) || ignore.includes(order[index])))
  )
    return provider;
  const preferred = [...order];
  preferred.unshift(...preferred.splice(index, 1));
  return { ...provider, order: preferred };
}

const buildDeepSeekCompactionProviderOptions = (
  providerOptions?: Record<string, Record<string, unknown>>,
  preservePrefix = false,
  warmProvider?: string,
): Record<string, Record<string, unknown>> => {
  const openrouter = providerOptions?.openrouter ?? {};
  const incomingProvider =
    preservePrefix &&
    openrouter.provider &&
    typeof openrouter.provider === "object" &&
    !Array.isArray(openrouter.provider)
      ? (openrouter.provider as Record<string, unknown>)
      : undefined;
  return {
    openrouter: {
      ...(typeof openrouter.user === "string" ? { user: openrouter.user } : {}),
      ...(typeof openrouter.session_id === "string"
        ? { session_id: openrouter.session_id }
        : {}),
      ...(preservePrefix && Array.isArray(openrouter.plugins)
        ? { plugins: openrouter.plugins }
        : {}),
      ...(preservePrefix && Array.isArray(openrouter.models)
        ? { models: openrouter.models }
        : {}),
      // The summary has its own deadline even when it reuses the Agent prefix.
      reasoning: { enabled: true, effort: "low" },
      provider: incomingProvider
        ? {
            ...preferWarmProvider(incomingProvider, warmProvider),
            data_collection: "deny",
          }
        : {
            ...DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
            data_collection: "deny",
          },
    },
  };
};

const buildStartupCompactionProviderOptions = (
  providerOptions?: Record<string, Record<string, unknown>>,
  structuredMode?: ChatMode,
  preferGlmProvider = true,
): Record<string, Record<string, unknown>> => ({
  openrouter: {
    ...buildContextCompactionProviderOptions(providerOptions).openrouter,
    // Request JSON at the adapter boundary; validate after capturing billable usage.
    ...(structuredMode
      ? { response_format: getCompactionResponseFormat(structuredMode) }
      : {}),
    provider: {
      sort: structuredMode ? "latency" : "throughput",
      ...(structuredMode ? { require_parameters: true } : {}),
      ...(structuredMode && preferGlmProvider
        ? {
            // Modal can stop with reasoning but no final checkpoint. Prefer the
            // validated route, retaining other providers and model fallback.
            order: ["baseten"],
            ignore: ["modal"],
          }
        : {}),
      data_collection: "deny",
    },
  },
});

const reportPhaseDuration = (
  reporter: ContextCompactionPhaseReporter | undefined,
  phase: ContextCompactionPhase,
  startedAt: number,
) => {
  reporter?.(phase, Math.max(0, Math.round(Date.now() - startedAt)));
};

const logContextCompactionRetrying = ({
  chatId,
  mode,
  subscription,
  reason,
  attempt,
  languageModel,
  retryModelName,
  error,
}: {
  chatId: string | null;
  mode: ChatMode;
  subscription: SubscriptionTier;
  reason: CompactionLogReason;
  attempt: SummarizationAttempt;
  languageModel: LanguageModel;
  retryModelName: string;
  error: unknown;
}) => {
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "chat_context_compaction_retrying",
      service: "chat-handler",
      timestamp: new Date().toISOString(),
      chat_id: chatId ?? undefined,
      mode,
      subscription,
      reason,
      compaction_model: CONTEXT_COMPACTION_MODEL_NAME,
      summarization_attempt: attempt,
      model_id: getLanguageModelId(languageModel),
      retry_model_name: retryModelName,
      retry_without_tools: true,
      ...summarizeSummarizationErrorForLog(error),
    }),
  );
};

const logContextCompactionFailed = ({
  chatId,
  mode,
  subscription,
  reason,
  attempt,
  languageModel,
  fallbackResult,
  error,
}: {
  chatId: string | null;
  mode: ChatMode;
  subscription: SubscriptionTier;
  reason: CompactionLogReason;
  attempt: SummarizationAttempt;
  languageModel: LanguageModel;
  fallbackResult: "no_summarization";
  error: unknown;
}) => {
  console.error(
    JSON.stringify({
      level: "error",
      event: "chat_context_compaction_failed",
      service: "chat-handler",
      timestamp: new Date().toISOString(),
      chat_id: chatId ?? undefined,
      mode,
      subscription,
      reason,
      summarization_attempt: attempt,
      model_id: getLanguageModelId(languageModel),
      fallback_result: fallbackResult,
      ...summarizeSummarizationErrorForLog(error),
    }),
  );
};

export interface CheckAndSummarizeOptions {
  compactionPolicy?: CompactionModelPolicy;
  uiMessages: UIMessage[];
  /** History before injected notes/reminders; falls back to uiMessages for direct callers. */
  sourceUiMessages?: UIMessage[];
  subscription: SubscriptionTier;
  languageModel: LanguageModel;
  mode: ChatMode;
  writer: UIMessageStreamWriter;
  chatId: string | null;
  fileTokens?: Record<Id<"files">, number>;
  todos?: Todo[];
  abortSignal?: AbortSignal;
  ensureSandbox?: EnsureSandbox;
  systemPromptTokens?: number;
  providerInputTokens?: number;
  /** Prepared model request estimate, including its system prompt. */
  preparedInputTokens?: number;
  /**
   * The prepared estimate measures the exact request the next send makes, so
   * it replaces the UI estimate. Provider-reported input and provider pressure
   * still require a summary.
   */
  preparedInputTokensAuthoritative?: boolean;
  chatSystemPrompt?: string;
  tools?: ToolSet;
  providerOptions?: Record<string, Record<string, unknown>>;
  modelMessages?: ModelMessage[];
  transcriptMessages?: UIMessage[];
  maxTokensOverride?: number;
  providerPromptPressure?: ProviderPromptPressure | null;
  onPhaseDuration?: ContextCompactionPhaseReporter;
  registerBackgroundWork?: BackgroundWorkRegistrar;
  startupCompaction?: StartupCompactionContext;
}

const summarizeFileTokensForLog = (fileTokens: Record<Id<"files">, number>) => {
  const values = Object.values(fileTokens).filter(
    (tokens) => Number.isFinite(tokens) && tokens > 0,
  );

  return {
    file_count: values.length,
    total_file_tokens: values.reduce((total, tokens) => total + tokens, 0),
    largest_file_tokens: values.length > 0 ? Math.max(...values) : 0,
  };
};

const getCompactionLogReason = ({
  providerPromptPressure,
  providerInputTokens,
  summarizationThreshold,
}: {
  providerPromptPressure?: ProviderPromptPressure | null;
  providerInputTokens: number;
  summarizationThreshold: number;
}): CompactionLogReason => {
  if (providerPromptPressure) return "provider_pressure";
  if (providerInputTokens > summarizationThreshold) {
    return "provider_input_tokens";
  }
  return "estimated_token_threshold";
};

const logContextCompactionStarted = ({
  chatId,
  mode,
  subscription,
  reason,
  totalEstimatedTokens,
  systemPromptTokens,
  providerInputTokens,
  preparedInputTokens,
  maxTokens,
  summarizationThreshold,
  providerPromptPressure,
  fileTokens,
  cutoffMessageId,
  retainedTail,
  compactionModel,
}: {
  compactionModel: string;
  chatId: string | null;
  mode: ChatMode;
  subscription: SubscriptionTier;
  reason: CompactionLogReason;
  totalEstimatedTokens: number;
  systemPromptTokens: number;
  providerInputTokens: number;
  preparedInputTokens: number;
  maxTokens: number;
  summarizationThreshold: number;
  providerPromptPressure?: ProviderPromptPressure | null;
  fileTokens: Record<Id<"files">, number>;
  cutoffMessageId: string;
  retainedTail?: {
    budget_tokens: number;
    retained_tokens: number;
    retained_message_count: number;
    retained_part_count: number;
    projected_part_count: number;
  };
}) => {
  const fileTokenSummary = summarizeFileTokensForLog(fileTokens);

  console.info(
    JSON.stringify({
      level: "info",
      event: "chat_context_compaction_started",
      service: "chat-handler",
      timestamp: new Date().toISOString(),
      chat_id: chatId ?? undefined,
      mode,
      subscription,
      reason,
      compaction_model: compactionModel,
      total_estimated_tokens: totalEstimatedTokens,
      system_prompt_tokens: systemPromptTokens,
      provider_input_tokens: providerInputTokens,
      prepared_input_tokens: preparedInputTokens,
      max_tokens: maxTokens,
      threshold_tokens: summarizationThreshold,
      ...fileTokenSummary,
      provider_pressure_reason: providerPromptPressure?.reason,
      provider_pressure_reasons: providerPromptPressure?.reasons,
      provider_pressure_serialized_message_bytes:
        providerPromptPressure?.serializedMessageBytes,
      provider_pressure_tool_result_count:
        providerPromptPressure?.toolResultCount,
      provider_pressure_message_count: providerPromptPressure?.messageCount,
      cutoff_message_id: cutoffMessageId,
      retained_tail_budget_tokens: retainedTail?.budget_tokens,
      retained_tail_tokens: retainedTail?.retained_tokens,
      retained_tail_message_count: retainedTail?.retained_message_count,
      retained_tail_part_count: retainedTail?.retained_part_count,
      retained_tail_projected_part_count: retainedTail?.projected_part_count,
    }),
  );
};

const generateSummaryTextWithRetry = async ({
  messagesToSummarize,
  modelMessages,
  mode,
  chatSystemPrompt,
  hasExistingSummary,
  tools,
  providerOptions,
  abortSignal,
  summaryInputMaxTokens,
  chatId,
  subscription,
  reason,
  onPhaseDuration,
  startupCompaction,
  onRetry,
  compactionPolicy,
  persistence = "durable",
  nextStepModelName,
  cacheAlignedPrefix,
  foregroundAssignment,
}: {
  messagesToSummarize: UIMessage[];
  modelMessages?: ModelMessage[];
  mode: ChatMode;
  chatSystemPrompt: string;
  hasExistingSummary: boolean;
  tools?: ToolSet;
  providerOptions?: Record<string, Record<string, unknown>>;
  abortSignal?: AbortSignal;
  summaryInputMaxTokens: number;
  chatId: string | null;
  subscription: SubscriptionTier;
  reason: CompactionLogReason;
  onPhaseDuration?: ContextCompactionPhaseReporter;
  startupCompaction?: StartupCompactionContext;
  onRetry?: () => void;
  compactionPolicy?: CompactionModelPolicy;
  persistence?: "durable" | "run_scoped";
  /** Set only by the ordinary rolling continuation; see compactModelMessagesInRun. */
  nextStepModelName?: string;
  /** Exact cached prompt prefix from the preceding DeepSeek Flash step. */
  cacheAlignedPrefix?: CacheAlignedCompactionPrefix;
  foregroundAssignment?: Promise<PreparedPromptVariant | undefined>;
}): Promise<
  Awaited<ReturnType<typeof generateSummaryText>> & {
    languageModel: LanguageModel;
    attempt: SummarizationAttempt;
  }
> => {
  const startedAt = Date.now();
  abortSignal?.throwIfAborted();
  try {
    const assignment = await compactionPolicy?.resolve();
    abortSignal?.throwIfAborted();
    if (assignment && compactionPolicy) {
      const deepSeekPrimary = isDeepSeekFlashLogicalModelKey(assignment.model);
      // Started by compactModelMessagesInRun; settles before compaction telemetry.
      const foregroundVariant =
        foregroundAssignment &&
        persistence === "run_scoped" &&
        mode === "agent" &&
        deepSeekPrimary
          ? await foregroundAssignment
          : undefined;
      abortSignal?.throwIfAborted();
      const telemetry = compactionPolicy.start(assignment, persistence);
      const inferencePrimary = isInferenceCyberModel(assignment.model);
      const models = deepSeekPrimary
        ? [
            ...new Set([
              DEEPSEEK_FLASH_LATEST_MODEL_KEY,
              ...(assignment.fallbackModel ? [assignment.fallbackModel] : []),
              COMPACTION_FALLBACK_MODEL,
            ]),
          ]
        : [
            ...new Set([
              assignment.model,
              ...(inferencePrimary ? [DEEPSEEK_FLASH_LATEST_MODEL_KEY] : []),
              ...(inferencePrimary
                ? [COMPACTION_FALLBACK_MODEL]
                : assignment.fallbackModel
                  ? [assignment.fallbackModel]
                  : []),
              ...(inferencePrimary
                ? []
                : assignment.expandedAgentContext
                  ? [DEEPSEEK_FLASH_LATEST_MODEL_KEY]
                  : STARTUP_COMPACTION_FALLBACK_MODELS),
            ]),
          ];
      const effectiveInputMaxTokens = assignment.expandedAgentContext
        ? MAX_CONTEXT_SUMMARY_INPUT_TOKENS
        : summaryInputMaxTokens;
      const cacheAlignedInputBudget = Math.max(
        effectiveInputMaxTokens,
        MAX_CONTEXT_SUMMARY_INPUT_TOKENS,
      );
      let servedModel: string | undefined;
      let grokTimeoutRecovery = false;
      // Agent startup only: the user is waiting, so the first attempt keeps
      // running past its limit while the next model starts.
      const primary =
        startupCompaction && mode === "agent" && deepSeekPrimary
          ? new StartupSummaryAttempt(abortSignal)
          : undefined;
      const finishTelemetry = (outcome: "completed" | "error" | "aborted") => {
        const late = primary?.lateReceipt();
        telemetry.finish(outcome, servedModel, ...(late ? [late] : []));
      };
      const finishWithPrimary = (
        summary: Awaited<ReturnType<typeof generateSummaryText>>,
      ) => {
        servedModel = models[0];
        finishTelemetry("completed");
        return {
          ...summary,
          languageModel: myProvider.languageModel(models[0]),
          attempt: "primary" as const,
        };
      };
      try {
        // The array iterator is live, so the one appended recovery model runs.
        for (const [index, modelName] of models.entries()) {
          abortSignal?.throwIfAborted();
          const languageModel = myProvider.languageModel(modelName);
          const attemptStartedAt = Date.now();
          const isDeepSeek = isDeepSeekFlashLogicalModelKey(modelName);
          const useCacheAlignedPrefix =
            index === 0 &&
            isDeepSeek &&
            Boolean(
              cacheAlignedPrefix && cacheAlignedPrefix.messages.length > 0,
            ) &&
            estimateSummaryInputTokens(cacheAlignedPrefix!.messages) <=
              cacheAlignedInputBudget;
          // Primary DeepSeek V4.1 Flash runs plain markdown validated by
          // hasStructuredCompactionSummary so morph/fp8 routing and KV prefix
          // caching stay intact without json_schema/require_parameters overrides.
          const isStructuredRecovery =
            grokTimeoutRecovery ||
            (!isInferenceCyberModel(modelName) &&
              !(isDeepSeek && index === 0) &&
              (assignment.expandedAgentContext === true ||
                deepSeekPrimary ||
                (assignment.flagEnabled === true &&
                  modelName === "model-glm-5.3-flash")));
          const attemptProviderOptions = isInferenceCyberModel(modelName)
            ? { inference: { reasoningEffort: "low" } }
            : isDeepSeek && !isStructuredRecovery
              ? buildDeepSeekCompactionProviderOptions(
                  useCacheAlignedPrefix
                    ? (cacheAlignedPrefix!.providerOptions ?? providerOptions)
                    : providerOptions,
                  useCacheAlignedPrefix,
                )
              : buildStartupCompactionProviderOptions(
                  providerOptions,
                  isStructuredRecovery ? mode : undefined,
                  modelName === "model-glm-5.3-flash",
                );
          const attemptOptions: {
            cacheAlignedPrefix: boolean;
            historyTokens?: number;
          } = { cacheAlignedPrefix: useCacheAlignedPrefix };
          // Only the assigned primary Flash request; fallbacks are unchanged.
          const primaryVariant =
            index === 0 && isDeepSeek && !isStructuredRecovery
              ? foregroundVariant
              : undefined;
          let discardedUsage: SummarizationUsage | undefined;
          const overlappingPrimary = index === 0 ? primary : undefined;
          const startupAttempt =
            overlappingPrimary ??
            (primary?.late && new StartupSummaryAttempt(abortSignal));
          startupCompaction?.onAttempt?.({
            variant: assignment.policy,
            fallbackUsed: index > 0,
          });
          try {
            const request = generateSummaryText(
              useCacheAlignedPrefix ? [] : messagesToSummarize,
              languageModel,
              mode,
              useCacheAlignedPrefix
                ? cacheAlignedPrefix!.systemPrompt
                : chatSystemPrompt,
              hasExistingSummary,
              useCacheAlignedPrefix ? cacheAlignedPrefix!.tools : undefined,
              attemptProviderOptions,
              startupAttempt?.signal ?? abortSignal,
              useCacheAlignedPrefix
                ? cacheAlignedPrefix!.messages
                : modelMessages,
              useCacheAlignedPrefix
                ? cacheAlignedInputBudget
                : effectiveInputMaxTokens,
              {
                maxRetries: 0,
                preservePrefix: useCacheAlignedPrefix,
                onHistoryEstimated: (tokens) => {
                  if (isDeepSeek) attemptOptions.historyTokens = tokens;
                },
                // Direct providers must finish the full checkpoint before
                // returning; retain bounded recovery and cancellation.
                timeout: overlappingPrimary
                  ? STARTUP_PRIMARY_HARD_STOP_MS
                  : isInferenceCyberModel(modelName)
                    ? 120_000
                    : grokTimeoutRecovery
                      ? 60_000
                      : isStructuredRecovery
                        ? 75_000
                        : 60_000,
                maxOutputTokens: COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
                structuredSummary: isStructuredRecovery,
                validateText: (text) =>
                  hasStructuredCompactionSummary(text, mode),
                onDiscardedUsage: (usage) => {
                  if (startupAttempt?.chargeable === false) return;
                  discardedUsage = usage;
                  telemetry.onDiscardedUsage(usage);
                },
                ...(primaryVariant && {
                  onDispatch: () =>
                    telemetry.exposeForegroundPrompt(primaryVariant),
                  ...(primaryVariant === "concise" && {
                    summarizationPrompt: AGENT_CONCISE_CHECKPOINT_PROMPT,
                  }),
                }),
                ...(overlappingPrimary && {
                  onDispatch: overlappingPrimary.startLimit,
                }),
              },
            );
            const lateSummary =
              primary?.late &&
              (await Promise.race([
                primary.late,
                request.then(() => undefined),
              ]));
            if (lateSummary) {
              startupAttempt?.cancel();
              telemetry.attempt(
                modelName,
                "aborted",
                Date.now() - attemptStartedAt,
                undefined,
                "superseded",
                undefined,
                attemptOptions,
              );
              return finishWithPrimary(lateSummary);
            }
            const result = await (overlappingPrimary
              ? overlappingPrimary.untilLimit(request)
              : request);
            servedModel = modelName;
            telemetry.attempt(
              modelName,
              "completed",
              Date.now() - attemptStartedAt,
              result.usage,
              undefined,
              undefined,
              attemptOptions,
            );
            finishTelemetry("completed");
            return {
              ...result,
              languageModel,
              attempt:
                index === 0 ? ("primary" as const) : ("fallback" as const),
            };
          } catch (error) {
            telemetry.attempt(
              modelName,
              abortSignal?.aborted ? "aborted" : "error",
              Date.now() - attemptStartedAt,
              discardedUsage,
              abortSignal?.aborted
                ? "canceled"
                : error instanceof InvalidCompactionSummaryError
                  ? error.reason
                  : isCompactionTimeout(error)
                    ? "timeout"
                    : "provider_error",
              error,
              attemptOptions,
            );
            markSummarizationAttemptError(
              error,
              index === 0 ? "primary" : "fallback",
              modelName,
            );
            if (
              !abortSignal?.aborted &&
              // Both Max experiment arms keep the same compaction recovery.
              (nextStepModelName === GROK_4_6_BEDROCK_MODEL_KEY ||
                nextStepModelName === MAX_ERGO_MODEL_KEY) &&
              index === models.length - 1 &&
              modelName === COMPACTION_FALLBACK_MODEL &&
              !models.includes(GROK_ROLLING_TIMEOUT_RECOVERY_MODEL) &&
              isCompactionTimeout(error)
            ) {
              grokTimeoutRecovery = true;
              models.push(GROK_ROLLING_TIMEOUT_RECOVERY_MODEL);
              onRetry?.();
              continue;
            }
            if (
              abortSignal?.aborted ||
              index === models.length - 1 ||
              !(
                isInferenceCyberModel(modelName) ||
                // DeepSeek primary or recovery may reject or refuse a prompt;
                // advance through the remaining fallback chain cleanly.
                isDeepSeek ||
                error instanceof InvalidCompactionSummaryError ||
                isMalformedProviderJsonError(error) ||
                isRecoverableStartupCompactionError(error)
              )
            ) {
              // No model is left to start, so wait for a first attempt that is
              // still running.
              const lateSummary =
                index > 0 && !abortSignal?.aborted && (await primary?.late);
              if (lateSummary) return finishWithPrimary(lateSummary);
              abortSignal?.throwIfAborted();
              throw error;
            }
            onRetry?.();
          }
        }
        throw new Error("Compaction model chain was empty");
      } catch (error) {
        finishTelemetry(abortSignal?.aborted ? "aborted" : "error");
        throw error;
      } finally {
        primary?.cancel();
      }
    }
    if (!startupCompaction || mode !== "agent") {
      const languageModel = myProvider.languageModel(
        CONTEXT_COMPACTION_MODEL_NAME,
      );
      try {
        const result = await generateSummaryText(
          messagesToSummarize,
          languageModel,
          mode,
          chatSystemPrompt,
          hasExistingSummary,
          tools,
          buildContextCompactionProviderOptions(providerOptions),
          abortSignal,
          modelMessages,
          summaryInputMaxTokens,
        );
        return { ...result, languageModel, attempt: "primary" };
      } catch (error) {
        if (abortSignal?.aborted || !isMalformedProviderJsonError(error)) {
          markSummarizationAttemptError(
            error,
            "primary",
            CONTEXT_COMPACTION_MODEL_NAME,
          );
          throw error;
        }

        const retryModelName = SUMMARIZATION_RETRY_MODEL_BY_MODE[mode];
        const retryLanguageModel = myProvider.languageModel(retryModelName);
        onRetry?.();
        logContextCompactionRetrying({
          chatId,
          mode,
          subscription,
          reason,
          attempt: "primary",
          languageModel,
          retryModelName,
          error,
        });

        try {
          const result = await generateSummaryText(
            messagesToSummarize,
            retryLanguageModel,
            mode,
            chatSystemPrompt,
            hasExistingSummary,
            undefined,
            buildSummarizationRetryProviderOptions(providerOptions),
            abortSignal,
            modelMessages,
            summaryInputMaxTokens,
          );
          return {
            ...result,
            languageModel: retryLanguageModel,
            attempt: "fallback",
          };
        } catch (retryError) {
          markSummarizationAttemptError(retryError, "fallback", retryModelName);
          throw retryError;
        }
      }
    }

    for (const [index, modelName] of CONTEXT_COMPACTION_MODEL_CHAIN.entries()) {
      abortSignal?.throwIfAborted();
      const attempt: SummarizationAttempt =
        index === 0 ? "primary" : "fallback";
      const languageModel = myProvider.languageModel(modelName);
      startupCompaction.onAttempt?.({
        variant: STARTUP_COMPACTION_VARIANT,
        fallbackUsed: index > 0,
      });
      try {
        const result = await generateSummaryText(
          messagesToSummarize,
          languageModel,
          mode,
          chatSystemPrompt,
          hasExistingSummary,
          index === 0 ? tools : undefined,
          buildStartupCompactionProviderOptions(providerOptions),
          abortSignal,
          modelMessages,
          summaryInputMaxTokens,
          { maxRetries: 0 },
        );

        return { ...result, languageModel, attempt };
      } catch (error) {
        markSummarizationAttemptError(error, attempt, modelName);
        const retryModelName = CONTEXT_COMPACTION_MODEL_CHAIN[index + 1];
        if (
          abortSignal?.aborted ||
          retryModelName === undefined ||
          !(
            isMalformedProviderJsonError(error) ||
            isRecoverableStartupCompactionError(error)
          )
        ) {
          throw error;
        }

        onRetry?.();
        logContextCompactionRetrying({
          chatId,
          mode,
          subscription,
          reason,
          attempt,
          languageModel,
          retryModelName,
          error,
        });
      }
    }

    throw new Error("Context compaction model chain was empty");
  } finally {
    reportPhaseDuration(onPhaseDuration, "summary_generation", startedAt);
  }
};

const startTranscriptSave = ({
  messages,
  modelMessages,
  ensureSandbox,
  mode,
  chatId,
  scope,
  onPhaseDuration,
}: {
  messages: UIMessage[];
  modelMessages?: ModelMessage[];
  ensureSandbox?: EnsureSandbox;
  mode: ChatMode;
  chatId: string | null;
  scope: "durable" | "run_scoped";
  onPhaseDuration?: ContextCompactionPhaseReporter;
}) => {
  let settledPath: string | null | undefined;
  const startedAt = Date.now();
  const promise: Promise<string | null> =
    ensureSandbox && mode === "agent"
      ? ensureSandbox()
          .then((sandbox) =>
            saveTranscriptToSandbox(messages, sandbox, modelMessages),
          )
          .catch((error) => {
            console.error(
              JSON.stringify({
                level: "error",
                event: "chat_context_transcript_save_failed",
                service: "chat-handler",
                timestamp: new Date().toISOString(),
                chat_id: chatId ?? undefined,
                mode,
                persistence: scope,
                error_message:
                  error instanceof Error ? error.message : String(error),
              }),
            );
            return null;
          })
      : Promise.resolve(null);

  const trackedPromise = promise.then((path) => {
    settledPath = path;
    return path;
  });
  void trackedPromise.finally(() => {
    reportPhaseDuration(onPhaseDuration, "transcript_saving", startedAt);
  });

  return {
    promise: trackedPromise,
    getSettledPath: () => settledPath,
  };
};

export interface CacheAlignedCompactionPrefix {
  systemPrompt: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface CompactModelMessagesInRunOptions {
  compactionPolicy?: CompactionModelPolicy;
  modelMessages: ModelMessage[];
  /** UI history excludes synthetic SDK continuation/approval messages. */
  sourceUiMessages?: UIMessage[];
  /** Raw cumulative SDK history used only for the transcript sidecar. */
  transcriptModelMessages: ModelMessage[];
  subscription: SubscriptionTier;
  languageModel: LanguageModel;
  mode: ChatMode;
  writer: UIMessageStreamWriter;
  chatId: string | null;
  todos?: Todo[];
  abortSignal?: AbortSignal;
  ensureSandbox?: EnsureSandbox;
  systemPromptTokens?: number;
  providerInputTokens?: number;
  chatSystemPrompt?: string;
  tools?: ToolSet;
  providerOptions?: Record<string, Record<string, unknown>>;
  maxTokens: number;
  providerPromptPressure?: ProviderPromptPressure | null;
  compactionIndex: number;
  hasExistingSummary: boolean;
  onPhaseDuration?: ContextCompactionPhaseReporter;
  registerBackgroundWork?: BackgroundWorkRegistrar;
  /**
   * Effective model key of the step this checkpoint prepares. Pass it only from
   * the ordinary rolling continuation: for Grok Bedrock, a policy chain ending
   * in a GLM Flash timeout gets one final DeepSeek V4 Pro attempt.
   */
  nextStepModelName?: string;
  /** Exact cached prefix from the preceding DeepSeek Flash step for KV cache reuse. */
  cacheAlignedPrefix?: CacheAlignedCompactionPrefix;
  /**
   * Set only by the top-level Agent runner for an ordinary demand compaction
   * with no prepared attempt. The policy limits assignment to paid 480K plans;
   * only its DeepSeek primary request may use the concise instruction.
   */
  foregroundPromptExperiment?: boolean;
}

export interface InRunModelCompactionResult {
  summaryMessage: UIMessage;
  summaryText: string;
  /** Base checkpoint text before any optional transcript notice. */
  checkpointText?: string;
  transcriptPath?: string | null;
  transcriptSavePromise?: Promise<string | null>;
  compactionModel?: string;
  compactionReason?: SummaryPersistenceMetadata["reason"];
  summarizationUsage: SummarizationResult["summarizationUsage"];
  userMessageContextTokens: number;
  runtimeContextTokens?: number;
}

/** Adds the latest user intent, runtime context, todos and transcript to a checkpoint. */
const buildInRunCompactionResult = ({
  summary,
  sourceUiMessages,
  modelMessages,
  todos,
  savedPath,
  transcriptSavePromise,
  compactionReason,
}: {
  summary: { text: string; usage: SummarizationUsage };
  sourceUiMessages: UIMessage[];
  modelMessages: ModelMessage[];
  todos: Todo[];
  savedPath: string | null | undefined;
  transcriptSavePromise?: Promise<string | null>;
  compactionReason?: SummaryPersistenceMetadata["reason"];
}): InRunModelCompactionResult => {
  const userMessageContext = buildUserMessageContext(
    sourceUiMessages,
    modelMessages,
  );
  const runtimeContext = buildRuntimeContext(sourceUiMessages, modelMessages);
  const checkpointText = appendRuntimeContext(
    appendUserMessageContext(summary.text, userMessageContext),
    runtimeContext,
  );
  let finalSummaryText = checkpointText;
  if (savedPath) finalSummaryText += buildTranscriptNotice(savedPath);
  return {
    summaryMessage: buildSummaryMessage(finalSummaryText, todos),
    summaryText: finalSummaryText,
    checkpointText,
    transcriptPath: savedPath,
    transcriptSavePromise,
    compactionModel: summary.usage.model,
    compactionReason,
    summarizationUsage: summary.usage,
    userMessageContextTokens: safeCountTokens(userMessageContext),
    runtimeContextTokens: safeCountTokens(runtimeContext),
  };
};

/**
 * The first cache-aligned DeepSeek attempt of generateSummaryTextWithRetry,
 * run ahead of demand: same model, exact prefix, provider options, 16K cap and
 * validation, but no fallback chain, retries, compaction_model telemetry or
 * usage callbacks into billing. The caller owns every usage receipt. The
 * concise treatment replaces only the Agent checkpoint instruction.
 */
export const generatePreparedRollingSummary = ({
  prefix,
  warmProvider,
  mode,
  hasExistingSummary,
  abortSignal,
  onDiscardedUsage,
  promptVariant,
}: {
  prefix: CacheAlignedCompactionPrefix;
  warmProvider?: string;
  mode: ChatMode;
  hasExistingSummary: boolean;
  abortSignal: AbortSignal;
  onDiscardedUsage: (usage: SummarizationUsage) => void;
  promptVariant?: PreparedPromptVariant;
}): Promise<{ text: string; usage: SummarizationUsage }> =>
  generateSummaryText(
    [],
    myProvider.languageModel(DEEPSEEK_FLASH_LATEST_MODEL_KEY),
    mode,
    prefix.systemPrompt,
    hasExistingSummary,
    prefix.tools,
    buildDeepSeekCompactionProviderOptions(
      prefix.providerOptions,
      true,
      warmProvider,
    ),
    abortSignal,
    prefix.messages,
    MAX_CONTEXT_SUMMARY_INPUT_TOKENS,
    {
      maxRetries: 0,
      preservePrefix: true,
      timeout: 60_000,
      maxOutputTokens: COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
      structuredSummary: false,
      validateText: (text) => hasStructuredCompactionSummary(text, mode),
      onDiscardedUsage,
      ...(promptVariant === "concise" &&
        mode === "agent" && {
          summarizationPrompt: AGENT_CONCISE_CHECKPOINT_PROMPT,
        }),
    },
  );

/**
 * Turns a prepared summary into the ordinary in-run checkpoint at actual
 * demand. `accept` sees the checkpoint before any UI or transcript effect, so
 * a rejected preparation leaves the foreground path as if it never existed.
 */
export const finishPreparedInRunCompaction = async ({
  summary,
  accept,
  modelMessages,
  sourceUiMessages = [],
  transcriptModelMessages,
  todos = [],
  mode,
  writer,
  chatId,
  subscription,
  compactionIndex,
  abortSignal,
  ensureSandbox,
  onPhaseDuration,
  registerBackgroundWork,
}: Pick<
  CompactModelMessagesInRunOptions,
  | "modelMessages"
  | "sourceUiMessages"
  | "transcriptModelMessages"
  | "todos"
  | "mode"
  | "writer"
  | "chatId"
  | "subscription"
  | "compactionIndex"
  | "abortSignal"
  | "ensureSandbox"
  | "onPhaseDuration"
  | "registerBackgroundWork"
> & {
  summary: { text: string; usage: SummarizationUsage };
  accept: (result: InRunModelCompactionResult) => Promise<boolean>;
}): Promise<InRunModelCompactionResult | null> => {
  const resultInput = { summary, sourceUiMessages, modelMessages, todos };
  const provisional = buildInRunCompactionResult({
    ...resultInput,
    savedPath: null,
  });
  if (!(await accept(provisional))) return null;
  abortSignal?.throwIfAborted();
  console.info(
    JSON.stringify({
      level: "info",
      event: "agent_in_run_context_compaction_started",
      service: "chat-handler",
      timestamp: new Date().toISOString(),
      chat_id: chatId ?? undefined,
      mode,
      subscription,
      reason: "prepared",
      compaction_index: compactionIndex,
      persistence: "run_scoped",
      model_message_count: modelMessages.length,
    }),
  );
  const progress = startSummarizationProgress(
    writer,
    compactionIndex,
    abortSignal,
  );
  try {
    // Give a fast transcript write time to supply its recovery link. A slow
    // sandbox must not stall a ready summary or delay Stop.
    const transcriptSave = startTranscriptSave({
      messages: [],
      modelMessages: transcriptModelMessages,
      ensureSandbox,
      mode,
      chatId,
      scope: "run_scoped",
      onPhaseDuration,
    });
    registerBackgroundWork?.(transcriptSave.promise.then(() => undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release!: () => void;
    const deadline = new Promise<null>((resolve) => {
      release = () => resolve(null);
      timer = setTimeout(release, 1_500);
    });
    abortSignal?.addEventListener("abort", release, { once: true });
    try {
      abortSignal?.throwIfAborted();
      const racedPath = await Promise.race([transcriptSave.promise, deadline]);
      abortSignal?.throwIfAborted();
      const settledPath = transcriptSave.getSettledPath();
      const savedPath = racedPath ?? settledPath;
      return buildInRunCompactionResult({
        ...resultInput,
        savedPath,
        transcriptSavePromise:
          savedPath === undefined ? transcriptSave.promise : undefined,
        compactionReason: "token_threshold",
      });
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", release);
    }
  } finally {
    progress.stop();
  }
};

/**
 * Compacts the live ModelMessage history without updating latest_summary_id.
 *
 * In-flight assistant/tool messages do not have a durable chat message cutoff
 * yet, so persisting this summary would make reloads duplicate that work. The
 * caller keeps the result as a run-scoped rolling checkpoint instead.
 */
export const compactModelMessagesInRun = async ({
  modelMessages,
  sourceUiMessages = [],
  transcriptModelMessages,
  subscription,
  mode,
  writer,
  chatId,
  todos = [],
  abortSignal,
  ensureSandbox,
  systemPromptTokens = 0,
  providerInputTokens = 0,
  chatSystemPrompt = "",
  tools,
  providerOptions,
  maxTokens,
  providerPromptPressure,
  compactionIndex,
  hasExistingSummary,
  onPhaseDuration,
  registerBackgroundWork,
  compactionPolicy,
  nextStepModelName,
  cacheAlignedPrefix,
  foregroundPromptExperiment,
}: CompactModelMessagesInRunOptions): Promise<InRunModelCompactionResult | null> => {
  // Overlap the memoized silent assignment with the policy lookup below.
  const foregroundAssignment =
    foregroundPromptExperiment && !abortSignal?.aborted
      ? compactionPolicy?.foregroundPromptVariant()
      : undefined;
  const summarizationThreshold = getSummarizationThresholdTokens(maxTokens);
  const compactionReason = getCompactionLogReason({
    providerPromptPressure,
    providerInputTokens,
    summarizationThreshold,
  });

  console.info(
    JSON.stringify({
      level: "info",
      event: "agent_in_run_context_compaction_started",
      service: "chat-handler",
      timestamp: new Date().toISOString(),
      chat_id: chatId ?? undefined,
      mode,
      subscription,
      reason: compactionReason,
      compaction_index: compactionIndex,
      persistence: "run_scoped",
      compaction_model:
        (await compactionPolicy?.resolve())?.model ??
        CONTEXT_COMPACTION_MODEL_NAME,
      model_message_count: modelMessages.length,
      provider_input_tokens: providerInputTokens,
      estimated_input_tokens:
        estimateSummaryInputTokens(modelMessages) + systemPromptTokens,
      max_tokens: maxTokens,
      threshold_tokens: summarizationThreshold,
      system_prompt_tokens: systemPromptTokens,
      provider_pressure_reason: providerPromptPressure?.reason,
      provider_pressure_serialized_message_bytes:
        providerPromptPressure?.serializedMessageBytes,
    }),
  );
  const progress = startSummarizationProgress(
    writer,
    compactionIndex,
    abortSignal,
  );

  try {
    const summaryPromise = generateSummaryTextWithRetry({
      onRetry: progress.retry,
      messagesToSummarize: [],
      modelMessages,
      mode,
      chatSystemPrompt,
      hasExistingSummary,
      tools,
      providerOptions,
      abortSignal,
      summaryInputMaxTokens: getSummaryInputMaxTokens(maxTokens),
      chatId,
      subscription,
      reason: compactionReason,
      onPhaseDuration,
      compactionPolicy,
      persistence: "run_scoped",
      nextStepModelName,
      cacheAlignedPrefix,
      foregroundAssignment,
    });
    const transcriptSave = startTranscriptSave({
      messages: [],
      modelMessages: transcriptModelMessages,
      ensureSandbox,
      mode,
      chatId,
      scope: "run_scoped",
      onPhaseDuration,
    });
    registerBackgroundWork?.(transcriptSave.promise.then(() => undefined));

    const summaryResult = await summaryPromise;
    const savedPath = transcriptSave.getSettledPath();
    const persistedReason: SummaryPersistenceMetadata["reason"] =
      compactionReason === "provider_pressure"
        ? "provider_pressure"
        : compactionReason === "provider_input_tokens"
          ? "provider_input_threshold"
          : "token_threshold";
    const result = buildInRunCompactionResult({
      summary: summaryResult,
      sourceUiMessages,
      modelMessages,
      todos,
      savedPath,
      transcriptSavePromise:
        savedPath === undefined ? transcriptSave.promise : undefined,
      compactionReason: persistedReason,
    });

    console.info(
      JSON.stringify({
        level: "info",
        event: "agent_in_run_context_compaction_generated",
        service: "chat-handler",
        timestamp: new Date().toISOString(),
        chat_id: chatId ?? undefined,
        mode,
        subscription,
        compaction_index: compactionIndex,
        persistence: "run_scoped",
        compaction_model:
          summaryResult.usage.model ?? CONTEXT_COMPACTION_MODEL_NAME,
        summary_input_tokens: summaryResult.usage.inputTokens,
        summary_output_tokens: summaryResult.usage.outputTokens,
        estimated_compacted_input_tokens:
          summaryResult.usage.estimatedCompactedInputTokens,
      }),
    );

    return result;
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    const failedAttempt = getSummarizationAttemptFromError(error);
    logContextCompactionFailed({
      chatId,
      mode,
      subscription,
      reason: compactionReason,
      attempt: failedAttempt,
      languageModel: getSummarizationModelFromError(error),
      fallbackResult: "no_summarization",
      error,
    });
    writeSummarizationFailed(writer, compactionIndex);
    return null;
  } finally {
    progress.stop();
  }
};

const FAILED_TRANSCRIPT_CLEANUP_TIMEOUT_MS = 5_000;

/** Clean up only the file created by this Desktop transcript attempt. */
const confirmFailedTranscriptRemoved = async (
  sandbox: CentrifugoSandbox,
  path: string,
): Promise<boolean> => {
  const signal = AbortSignal.timeout(FAILED_TRANSCRIPT_CLEANUP_TIMEOUT_MS);
  const stat = () =>
    sandbox.files.stat(path, {
      signal,
      timeoutMs: FAILED_TRANSCRIPT_CLEANUP_TIMEOUT_MS,
    });

  try {
    const { kind } = await stat();
    if (kind === "missing") return true;
    if (kind !== "file") return false;

    try {
      await sandbox.files.remove(path, { signal });
      return true;
    } catch {
      // Native remove reports an error if the file disappeared since stat.
      return (await stat()).kind === "missing";
    }
  } catch {
    return false;
  }
};

/**
 * Writes a JSON transcript of the summarized messages to the sandbox.
 * Native Desktop uses the selected project; other local clients use /tmp.
 *
 * Content is written as a Buffer (not a string) so that ConvexSandbox's binary
 * chunking path is used, avoiding the shell argument size limits that occur when
 * large strings are embedded in heredoc commands.
 *
 * Each attempt writes a fresh path and never reuses or appends to a failed one.
 * Native Desktop retries require confirmed cleanup of the previous attempt.
 *
 * Returns the file path if saved, or null on failure.
 */
const saveTranscriptToSandbox = async (
  messages: UIMessage[],
  sandbox: AnySandbox,
  modelMessages?: ModelMessage[],
): Promise<string | null> => {
  const maxRetries = 2;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let desktopWritePath: string | undefined;
    try {
      const transcriptId = uuidv4();
      const dir = getSandboxArtifactDirectory(sandbox, "agent-transcripts");
      const path = `${dir}/${transcriptId}.json`;

      // E2B needs an explicit mkdir since its files.write doesn't create parents.
      // CentrifugoSandbox's files.write already calls ensureDirectory internally
      // with proper Windows path/shell handling, so skip the raw mkdir for it.
      if (isCloudSandbox(sandbox)) {
        await sandbox.commands.run(`mkdir -p ${dir}`, { timeoutMs: 5000 });
      }

      // Save as structured JSON — model messages (mid-stream, with separate
      // tool-call/tool-result parts) when available, otherwise UI messages
      const content = JSON.stringify(modelMessages ?? messages, null, 2);
      if (isCloudSandbox(sandbox)) {
        // E2B uploads via HTTP — no shell argument limits, string is fine
        await sandbox.files.write(path, content);
      } else {
        // ConvexSandbox/TauriSandbox: pass as ArrayBuffer to trigger binary
        // chunking in ConvexSandbox, avoiding shell argument size limits that
        // occur when large strings are embedded in heredoc commands.
        const buf = new TextEncoder().encode(content);
        if (sandbox.supportsNativeFileRelay()) desktopWritePath = path;
        await sandbox.files.write(path, buf.buffer as ArrayBuffer);
      }

      return path;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const isPublishError = errorMsg.includes("Failed to publish");
      const isUnrecoverable =
        errorMsg.includes("connection closed") ||
        errorMsg.includes("connection lost") ||
        errorMsg.includes("program not found");
      if (
        desktopWritePath &&
        isCentrifugoSandbox(sandbox) &&
        !(await confirmFailedTranscriptRemoved(sandbox, desktopWritePath))
      ) {
        console.warn(
          "[Summarization] Could not confirm cleanup of a failed Desktop transcript; stopping retries.",
        );
        return null;
      }

      if (isPublishError && !isUnrecoverable && attempt < maxRetries) {
        console.warn(
          `[Summarization] Transcript save failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying...`,
          error,
        );
        // Brief delay before retry to allow connection recovery
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      console.warn("[Summarization] Failed to save transcript:", error);
      return null;
    }
  }
  return null;
};

/** Builds a durable checkpoint when needed, preserving source intent and a bounded tail. */
export const checkAndSummarizeIfNeeded = async ({
  uiMessages,
  sourceUiMessages,
  subscription,
  mode,
  writer,
  chatId,
  fileTokens = {},
  todos = [],
  abortSignal,
  ensureSandbox,
  systemPromptTokens = 0,
  providerInputTokens = 0,
  preparedInputTokens = 0,
  preparedInputTokensAuthoritative = false,
  chatSystemPrompt = "",
  tools,
  providerOptions,
  modelMessages,
  transcriptMessages,
  maxTokensOverride,
  providerPromptPressure,
  onPhaseDuration,
  registerBackgroundWork,
  startupCompaction,
  compactionPolicy,
}: CheckAndSummarizeOptions): Promise<SummarizationResult> => {
  // Detect and separate synthetic summary message from real messages
  let realMessages: UIMessage[];
  let existingSummaryText: string | null = null;
  let existingSummaryMessage: UIMessage | null = null;

  if (uiMessages.length > 0 && isSummaryMessage(uiMessages[0])) {
    realMessages = uiMessages.slice(1);
    existingSummaryText = extractSummaryText(uiMessages[0]);
    existingSummaryMessage = uiMessages[0];
  } else {
    realMessages = uiMessages;
  }

  // Guard: need enough real messages to split
  if (realMessages.length <= MESSAGES_TO_KEEP_UNSUMMARIZED) {
    return NO_SUMMARIZATION(uiMessages, "no_messages");
  }

  // Check token threshold on full messages (including summary) to determine need
  const effectiveMaxTokensOverride =
    providerPromptPressure?.summarizationMaxTokensOverride ?? maxTokensOverride;
  const maxTokens = resolveSummarizationMaxTokens(
    subscription,
    effectiveMaxTokensOverride,
  );
  const summarizationThreshold = getSummarizationThresholdTokens(maxTokens);
  // Defer full-history BPE tokenization until a non-authoritative threshold
  // check or compaction telemetry actually needs it (eliminates redundant
  // full-history encodes on authoritative turns and double-encodes on Ask).
  let cachedEstimatedTokens: number | undefined;
  const getTotalEstimatedTokens = () =>
    (cachedEstimatedTokens ??=
      countMessagesTokens(uiMessages, fileTokens) + systemPromptTokens);
  // Restored or provider-prepared history can exceed the smaller UI estimate.
  // Use the same estimate as the final guard without changing the hard limit.
  const preparedInputPressure = preparedInputTokens > summarizationThreshold;
  const providerInputPressure = providerInputTokens > summarizationThreshold;
  // An authoritative projection already measures what will be sent (for
  // example after old tool outputs are pruned), so the larger unpruned UI
  // estimate must not force a summary that request does not need.
  const needsCompaction =
    Boolean(providerPromptPressure) ||
    preparedInputPressure ||
    providerInputPressure ||
    (!(preparedInputTokensAuthoritative && preparedInputTokens > 0) &&
      getTotalEstimatedTokens() > summarizationThreshold);
  if (!needsCompaction) {
    return NO_SUMMARIZATION(uiMessages, "below_threshold");
  }

  const retainedTailBudget = getRetainedTailBudgetTokens(
    summarizationThreshold,
  );
  const userMessageContext = buildUserMessageContext(
    sourceUiMessages ?? uiMessages,
  );
  const runtimeContext = buildRuntimeContext(sourceUiMessages ?? uiMessages);
  let tailSelection = selectRetainedTailForSummarization(realMessages, {
    budgetTokens: Math.max(
      0,
      retainedTailBudget -
        safeCountTokens(userMessageContext) -
        safeCountTokens(runtimeContext),
    ),
    fileTokens,
  });

  if (
    tailSelection.headMessages.length === 0 &&
    (providerPromptPressure || preparedInputPressure) &&
    !tailSelection.retainedTail?.projected_part_count
  ) {
    tailSelection = {
      headMessages: realMessages,
      tailMessages: [],
      cutoffMessageId: realMessages.at(-1)?.id ?? null,
    };
  }

  const hasSummarizableHead =
    tailSelection.headMessages.length > 0 ||
    existingSummaryMessage !== null ||
    (tailSelection.retainedTail?.projected_part_count ?? 0) > 0;

  if (!hasSummarizableHead || !tailSelection.cutoffMessageId) {
    return NO_SUMMARIZATION(
      uiMessages,
      hasSummarizableHead ? "missing_cutoff" : "no_summarizable_head",
    );
  }

  const messagesToSummarize = existingSummaryMessage
    ? [existingSummaryMessage, ...tailSelection.headMessages]
    : tailSelection.headMessages;

  const cutoffMessageId = tailSelection.cutoffMessageId;
  const compactionReason = getCompactionLogReason({
    providerPromptPressure,
    providerInputTokens,
    summarizationThreshold,
  });
  logContextCompactionStarted({
    compactionModel:
      (await compactionPolicy?.resolve())?.model ??
      CONTEXT_COMPACTION_MODEL_NAME,
    chatId,
    mode,
    subscription,
    reason: compactionReason,
    totalEstimatedTokens: getTotalEstimatedTokens(),
    systemPromptTokens,
    providerInputTokens,
    preparedInputTokens,
    maxTokens,
    summarizationThreshold,
    providerPromptPressure,
    fileTokens,
    cutoffMessageId,
    retainedTail: tailSelection.retainedTail,
  });

  const progress = startSummarizationProgress(writer, 1, abortSignal);

  try {
    // Run summary generation and transcript saving in parallel — they are
    // independent (transcript is formatted from raw messages, not the summary).
    const summaryPromise = generateSummaryTextWithRetry({
      onRetry: progress.retry,
      messagesToSummarize,
      mode,
      chatSystemPrompt,
      hasExistingSummary: !!existingSummaryText,
      tools,
      providerOptions,
      abortSignal,
      summaryInputMaxTokens: getSummaryInputMaxTokens(maxTokens),
      chatId,
      subscription,
      reason: compactionReason,
      onPhaseDuration,
      startupCompaction,
      compactionPolicy,
    });

    // In agent modes, save the full transcript of summarized messages to the sandbox
    // so the agent can consult the raw conversation later if context is lost
    const transcriptSave = startTranscriptSave({
      messages: transcriptMessages ?? tailSelection.headMessages,
      modelMessages,
      ensureSandbox,
      mode,
      chatId,
      scope: "durable",
      onPhaseDuration,
    });

    const summaryResult = await summaryPromise;
    const savedPath = transcriptSave.getSettledPath();

    const {
      text: summaryText,
      usage: summarizationUsage,
      languageModel: summaryLanguageModel,
    } = summaryResult;
    const checkpointText = appendRuntimeContext(
      appendUserMessageContext(summaryText, userMessageContext),
      runtimeContext,
    );
    let finalSummaryText = checkpointText;
    if (savedPath) {
      finalSummaryText += buildTranscriptNotice(savedPath);
    }

    const summaryMessage = buildSummaryMessage(finalSummaryText, todos);
    const metadata = buildSummaryPersistenceMetadata({
      providerInputTokens,
      threshold: summarizationThreshold,
      languageModel: summaryLanguageModel,
      transcriptPath: savedPath,
      retainedTail: tailSelection.retainedTail,
      reason: providerPromptPressure ? "provider_pressure" : undefined,
    });

    await persistSummary(chatId, finalSummaryText, cutoffMessageId, metadata);
    writeSummarizationCompleted(writer, 1);

    if (savedPath === undefined) {
      const attachTranscriptWork = transcriptSave.promise.then(async (path) => {
        if (!path) return;
        await persistSummaryTranscript(
          chatId,
          `${checkpointText}${buildTranscriptNotice(path)}`,
          cutoffMessageId,
          path,
        );
      });
      registerBackgroundWork?.(attachTranscriptWork);
    }

    return {
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summaryMessage, ...tailSelection.tailMessages],
      cutoffMessageId,
      summaryText: finalSummaryText,
      summarizationUsage,
    };
  } catch (error) {
    if (abortSignal?.aborted) {
      throw error;
    }
    const failedAttempt = getSummarizationAttemptFromError(error);
    logContextCompactionFailed({
      chatId,
      mode,
      subscription,
      reason: compactionReason,
      attempt: failedAttempt,
      languageModel: getSummarizationModelFromError(error),
      fallbackResult: "no_summarization",
      error,
    });
    writeSummarizationFailed(writer, 1);
    return {
      ...NO_SUMMARIZATION(uiMessages),
      summarizationAttempted: true,
    };
  } finally {
    progress.stop();
  }
};
