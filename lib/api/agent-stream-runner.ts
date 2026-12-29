import {
  INFERENCE_MAX_IMAGES_PER_REQUEST,
  isInferenceCyberModel,
} from "@/lib/ai/inference";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";
import { convertToModelMessagesWithSteers } from "@/lib/chat/agent-steer-model-messages";
import {
  AGENT_BROWSER_EXTENDED_GUIDANCE,
  getSandboxBrowserGuidance,
  messagesContainExtendedBrowserGuidance,
  messagesNeedExtendedBrowserGuidance,
} from "@/lib/ai/browser-guidance";
import { createBrowserHandoffNoteProjector } from "@/lib/ai/browser-handoff/context";
import {
  AGENT_LIMIT_WRAPUP_NOTE_ID,
  type AgentLimitWrapUp,
} from "@/lib/chat/agent-limit-wrapup";
import {
  BUDGET_FINISH_DELIVERY_TOOL,
  USAGE_BUDGET_FINISH_REASON,
  affordableFinishTokens,
  budgetFinishActiveTools,
  budgetFinishNotice as formatBudgetFinishNotice,
  decideBudgetFinish,
  getBudgetFinishUsage,
  type AgentBudgetFinishOptions,
  type AgentBudgetFinishPhase,
  type AgentBudgetFinishReason,
  type BudgetFinishDecision,
} from "@/lib/chat/agent-budget-finish";
import {
  createAgentSteerPart,
  type AgentSteerInbox,
} from "@/lib/chat/agent-steer";
import { recoverBrowserHandoffCompletion } from "@/lib/ai/browser-handoff/completion-recovery";
import {
  getAgentContextBudget,
  getAgentContextPolicy,
  getRoutePriceCliffBudgetCap,
  type AgentContextPolicy,
} from "@/lib/ai/agent-context-budget";
import {
  providerRecoverySourceDigests,
  restoreProviderRecoveryContext,
  type ProviderRecoveryContext,
} from "@/lib/chat/provider-recovery-context";
import {
  getAgentModelContextFlag,
  type AgentModelContextVariant,
} from "@/lib/experiments/agent-model-context";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  isDeepSeekFlashLogicalModelKey,
  DEEPSEEK_1017_SLUG,
  isDeepSeekFlashRoute,
  isDeepSeekFlashRouteServedModelId,
  FLASH_PRIMARY_HEADER,
  DEEPSEEK_1214_SLUG,
  normalizeFlashSnapshot,
} from "@/lib/experiments/paid-deepseek-1017";
import type { AuxiliaryVisionDescriptionCacheWriter } from "@/lib/chat/auxiliary-vision";
import {
  LocalConnectionLostError,
  LOCAL_CONNECTION_LOST_FINISH_REASON,
} from "@/lib/chat/local-connection-stop";
import {
  BROWSER_HANDOFF_ABANDONED_FINISH_REASON,
  BrowserHandoffAbandonedError,
} from "@/lib/chat/manual-agent-resume";
import type {
  AbliteratedModelTelemetry,
  ModelStepRouting,
} from "@/lib/analytics/abliterated-model";
import {
  resolveAbliterationModelForGenerationStep,
  type AbliterationGenerationStepLimit,
} from "@/lib/experiments/abliterated-model-steps";
import {
  CompactionModelPolicy,
  MAX_CONTEXT_SUMMARY_INPUT_TOKENS,
} from "@/lib/chat/summarization/compaction-policy";
import type { createAgentCancellationUsage } from "@/lib/analytics/agent-cancellation-usage";
import type { FlashAgentStart } from "@/lib/ai/flash-agent-start";
import { withProviderModelHistory } from "@/lib/ai/provider-model-history";
import { getProviderRequestMediaCounts } from "@/lib/ai/provider-request-media";
import { getProviderFailedImageReferenceDiagnostics } from "@/lib/ai/provider-failed-image-reference";
import { usesGlmFlashForStandardVision } from "@/lib/chat/auxiliary-vision-eligibility";
import {
  AbliterationVisionError,
  createAbliterationVisionPreprocessor,
} from "@/lib/chat/abliteration-vision";
import {
  getProviderToolCallDiagnostics,
  splitProviderToolCallBatches,
} from "@/lib/chat/provider-tool-call-batches";
/**
 * Shared streamText factory for the agent loop.
 *
 * Both the Next.js chat handler and the trigger.dev agent-long task
 * run the same multi-step tool loop. This module owns the single canonical
 * implementation of that loop — prepareStep, stopWhen, onChunk, onStepFinish,
 * streamText.onFinish, onError, onAbort — so divergence is impossible.
 *
 * Callers supply:
 *  - AgentStreamState   a mutable object; the runner reads and writes it in
 *                       place so callers see every update (finalMessages,
 *                       ctxUsage, stop-flags, finish reason, …).
 *  - AgentStreamContext immutable config + stable dependency references.
 */

import {
  asSchema,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type UIMessage,
  type UIMessageStreamWriter,
  type ToolSet,
} from "ai";
import { randomUUID } from "crypto";
import {
  ModelHistoryReplay,
  MODEL_HISTORY_FLAG,
  historyDigest,
  sourceMessageDigests,
  parseModelHistory,
  restoreModelHistory,
  isReplayableTextHistory,
  prepareReplayAuthorization,
  type ModelHistorySnapshot,
} from "@/lib/chat/model-history";
import {
  loadModelHistory,
  saveModelHistory,
  ModelHistoryTimeoutError,
} from "@/lib/db/model-history";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  cacheHistoryProperties,
  sampleCacheHistoryStart,
  type CacheHistoryTelemetry,
} from "@/lib/analytics/cache-history";
import {
  getAppendedNotesUpdate,
  type NoteInjectionOpts,
} from "./chat-stream-helpers";
import { createOpenRouterCacheSessionId } from "@/lib/ai/openrouter-cache-session";
import { addPromptCacheBreakpoints } from "@/lib/ai/prompt-cache";
import {
  buildProviderOptions,
  buildSystemPrompt,
  applyPrepareStepReminders,
  runSummarizationStep,
  getFallbackSlugs,
  isXaiSafetyError,
  resolveServedModelForCostAccounting,
} from "@/lib/api/chat-stream-helpers";
import {
  CONTEXT_USAGE_PART_TYPE,
  CONTEXT_USAGE_SNAPSHOT_ID_PREFIX,
  toContextPressureSnapshot,
} from "@/lib/chat/context-pressure";
import {
  elapsedTimeExceeds,
  tokenExhaustedAfterSummarization,
  doomLoopDetected,
  PREEMPTIVE_TIMEOUT_FINISH_REASON,
  TOKEN_EXHAUSTION_FINISH_REASON,
  STEP_LIMIT_FINISH_REASON,
  DOOM_LOOP_FINISH_REASON,
  BUDGET_EXHAUSTION_FINISH_REASON,
  AGENT_RUN_SPEND_CAP_FINISH_REASON,
  POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON,
} from "@/lib/chat/stop-conditions";
import {
  detectDoomLoop,
  generateDoomLoopNudge,
} from "@/lib/chat/doom-loop-detection";
import {
  buildRepeatedToolOutputNotice,
  RepeatedToolOutputRecovery,
  ToolLoopObserver,
  type AgentGuardrailObservation,
  type RepeatedToolOutputNotice,
} from "@/lib/chat/tool-loop-observer";
import {
  buildToolFailureNotice,
  ToolFailureRecovery,
  type ToolFailureNotice,
} from "@/lib/chat/tool-failure-recovery";
import {
  createAssistantContentLoopMonitor,
  type AssistantContentLoopDetection,
} from "@/lib/chat/agent-long-provider-retry";
import {
  filterEmptyAssistantMessages,
  repairAnthropicModelMessagesWithTelemetry,
  pruneToolOutputs,
  pruneModelMessages,
  limitModelImageToolResults,
  type ModelPruneCheckpointState,
} from "@/lib/chat/compaction/prune-tool-outputs";
import {
  isProviderMultimodalToolResultRejectionError,
  toolResultsContainImageViewResult,
  uiMessagesContainImageViewResult,
} from "@/lib/chat/multimodal-tool-result-recovery";
import {
  isAnthropicModel,
  isDeepSeekModel,
  PDF_PARSER_ENGINE_HEADER,
  PDF_PARSER_RECOVERY_HEADER,
} from "@/lib/ai/providers";
import { MAX_OUTPUT_TOKENS } from "@/lib/ai/output-limits";
import { ptySessionManager } from "@/lib/ai/tools/utils/pty-session-manager";
import {
  getMaxTokensForSubscription,
  safeCountTokens,
} from "@/lib/token-utils";
import { countTokensOnce } from "@/lib/token-count-cache";
import { isValidTokenCount } from "@/lib/token-usage";
import { getSummarizationThresholdTokens } from "@/lib/chat/summarization/constants";
import {
  compactModelMessagesInRun,
  finishPreparedInRunCompaction,
  generatePreparedRollingSummary,
  type CacheAlignedCompactionPrefix,
  type CompactModelMessagesInRunOptions,
  type InRunModelCompactionResult,
} from "@/lib/chat/summarization";
import {
  isPreparedCompactionWindow,
  PreparedRollingCompaction,
  type GeneratePreparedSummary,
  type PreparedCompactionBoundary,
  type PreparedCompactionOutcome,
} from "@/lib/chat/summarization/prepared-compaction";
import { reservePreparedCompactionOpportunity } from "@/lib/rate-limit/prepared-compaction";
import {
  reportPreparedCompactionStart,
  exposePreparedPrompt,
  isPreparedCompactionEnabled,
  getPreparedPromptVariant,
  reportPreparedCompaction,
} from "@/lib/experiments/prepared-compaction";
import {
  boundModelMessagesForSummarization,
  compactModelMessagesForSummarization,
  estimateSummaryInputTokens,
} from "@/lib/chat/summarization/helpers";
import {
  buildCompactedRollingBase,
  buildRollingModelMessages,
  estimateToolSchemaTokens,
  RollingCompactionAttempts,
  type RollingModelContextCheckpoint,
} from "@/lib/chat/summarization/rolling-context";
import {
  buildContextBudgetProjectionDiagnostics,
  CONTEXT_BUDGET_ANNOTATION_IMAGE_MAX_ANNOTATIONS,
  CONTEXT_BUDGET_DECISION_NOT_EVALUATED,
  projectWithoutOrphanedFileAnnotations,
  type ContextBudgetDecision,
} from "@/lib/chat/summarization/context-budget-diagnostics";
import {
  withProviderRequestSizeRecovery,
  type ProviderRequestRetryParams,
  type ProviderRequestSizeRecoveryState,
} from "@/lib/chat/provider-request-size-recovery";
import { getProviderPromptPressure } from "@/lib/chat/summarization/provider-pressure";
import { getMaxStepsForUser } from "@/lib/chat/chat-processor";

import { isAgentMode } from "@/lib/utils/mode-helpers";
import {
  extractSubagentDeliveryClaims,
  requiresSubagentParentGate,
  SUBAGENT_PARENT_GATE_EXTRA_STEPS,
  type SubagentDeliveryClaim,
  type SubagentParentCompletionGate,
  type SubagentParentCompletionState,
} from "@/lib/ai/subagents/parent-delivery";
import { waitForPendingSubagentsOnFinish } from "@/lib/ai/subagents/parent-finish-wait";
import {
  isIncompletePostSummarizationStop,
  POST_SUMMARIZATION_CONTINUATION_PROMPT,
} from "@/lib/chat/post-summarization-continuation";
import {
  PLATFORM_AUTHORIZATION_ANNOTATION,
  preparePlatformAuthorizationForModel,
  sanitizeToolResultAuthorization,
} from "@/lib/chat/platform-authorization";
import { createPromptSerializationTools } from "@/lib/ai/tools/prompt-serialization";
import {
  getAgentToolStartFamily,
  getInferenceUserImageBytesBucket,
  type AgentMemoryActivity,
  type InferenceRequestSizeCompactionSnapshot,
} from "@/lib/chat/agent-long-memory-telemetry";
import {
  writeSummarizationCleared,
  writeSummarizationCompleted,
} from "@/lib/utils/stream-writer-utils";
import {
  extractOpenRouterMetadata,
  extractOpenRouterMetadataFromError,
  fetchOpenRouterGenerationMetadata,
  mergeOpenRouterMetadata,
  type OpenRouterModelMetadata,
} from "@/lib/api/openrouter-metadata";
import { getOpenRouterUpstreamInferenceCostFromUsageRaw } from "@/lib/provider-usage-cost";
import {
  classifyProviderOverflowError,
  isProviderContentBlockedFinishReasonError,
  isProviderContentFilterFinishReason,
} from "@/lib/utils/error-utils";
import { createProviderContentBlockedRefundLifecycle } from "@/lib/api/provider-content-blocked-refund";
import type { UsageTracker } from "@/lib/usage-tracker";
import {
  observeServedModelFallback,
  recordRequestedModelFallback,
  type ObservedModelFallback,
} from "@/convex/lib/usageModelSelection";
import type {
  BudgetAbortDetails,
  BudgetMonitor,
} from "@/lib/chat/budget-monitor";
import type { UsageRefundTracker } from "@/lib/rate-limit";
import type {
  ProviderReasoningOverride,
  SummarizationTracker,
} from "@/lib/api/chat-stream-helpers";
import type { ChatLogger } from "@/lib/api/chat-logger";
import type { ChatApiEndpoint } from "@/lib/api/agent-endpoints";
import type { createTrackedProvider } from "@/lib/ai/providers";
import type {
  ProviderRequestDiagnostics,
  ProviderRequestRetentionDiagnostics,
} from "@/lib/logger";
import type { ChatMode, SelectedModel, SubscriptionTier } from "@/types";
import type { AgentStartupPhase } from "@/lib/chat/agent-run-timing";
import { namespaceLanguageModelToolCalls } from "@/lib/ai/tool-call-id-namespace";
import {
  withProviderStreamTimeout,
  type ProviderStreamTimeoutOptions,
} from "@/lib/ai/provider-stream-timeout";
import {
  guardLanguageModelProviderResponse,
  MAX_PROVIDER_TOOL_CALLS_PER_RESPONSE,
} from "@/lib/ai/provider-response-guard";

class AgentContextBudgetError extends Error {
  name = "AgentContextBudgetError";
}

const STANDARD_AGENT_VISION_MODEL = "model-grok-4.5";
const PRO_AGENT_VISION_MODEL = "model-grok-4.5-pro";
const STANDARD_AGENT_GLM_VISION_MODEL = "model-glm-5.3-flash";
const PRO_AGENT_GLM_VISION_MODEL = "model-glm-5.3-flash-pro";
const STANDARD_AGENT_DEEPSEEK_VISION_MODEL = "model-deepseek-v4-flash-vision";
const PRO_AGENT_DEEPSEEK_VISION_MODEL = "model-deepseek-v4-flash-vision-pro";
const STANDARD_AGENT_TEXT_MODEL = STANDARD_AGENT_DEEPSEEK_VISION_MODEL;
const PRO_AGENT_TEXT_MODEL = PRO_AGENT_DEEPSEEK_VISION_MODEL;

const uiMessagesContainImageAttachment = (messages: UIMessage[]): boolean =>
  messages.some((message) =>
    message.parts?.some(
      (part) =>
        part.type === "file" &&
        typeof part.mediaType === "string" &&
        part.mediaType.startsWith("image/"),
    ),
  );

export const omitPdfFilePartsFromModelMessages = (
  messages: ModelMessage[],
): ModelMessage[] => {
  let changed = false;
  const nextMessages = messages.flatMap<ModelMessage>((message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) {
      return message;
    }
    const content = message.content.filter((part) => {
      const shouldRemove =
        part.type === "file" && part.mediaType === "application/pdf";
      changed ||= shouldRemove;
      return !shouldRemove;
    });
    if (content.length === message.content.length) return message;
    return content.length === 0 ? [] : { ...message, content };
  });
  return changed ? nextMessages : messages;
};

const getResponseHeader = (
  headers: unknown,
  name: string,
): string | undefined => {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (!headers || typeof headers !== "object") return undefined;
  const headerRecord = headers as Record<string, unknown>;
  const target = name.toLowerCase();
  const entry = Object.entries(headerRecord).find(
    ([key]) => key.toLowerCase() === target,
  );
  return typeof entry?.[1] === "string" ? entry[1] : undefined;
};

export const resolveAgentModelAfterSummarization = (
  modelName: string,
  mode: ChatMode,
  compactedContextHasImages: boolean,
): string => {
  if (mode !== "agent" || compactedContextHasImages) return modelName;
  if (modelName === STANDARD_AGENT_VISION_MODEL) {
    return STANDARD_AGENT_TEXT_MODEL;
  }
  if (modelName === PRO_AGENT_VISION_MODEL) {
    return PRO_AGENT_TEXT_MODEL;
  }
  if (modelName === STANDARD_AGENT_GLM_VISION_MODEL) {
    return STANDARD_AGENT_TEXT_MODEL;
  }
  if (modelName === PRO_AGENT_GLM_VISION_MODEL) {
    return PRO_AGENT_TEXT_MODEL;
  }
  if (modelName === STANDARD_AGENT_DEEPSEEK_VISION_MODEL) {
    return STANDARD_AGENT_TEXT_MODEL;
  }
  if (modelName === PRO_AGENT_DEEPSEEK_VISION_MODEL) {
    return PRO_AGENT_TEXT_MODEL;
  }
  return modelName;
};

const isCacheStableHistoryRoute = (modelId: string): boolean =>
  modelId.startsWith("deepseek/deepseek-v4") ||
  modelId.startsWith("amazon/ergo-1.0") ||
  modelId.startsWith("x-ai/grok-4.6");

const isSameHistoryRouteModel = (
  responseModelId: string,
  historyRoute: string,
): boolean => {
  if (responseModelId === historyRoute) return true;
  if (responseModelId.startsWith(`${historyRoute}-`)) return true;
  // The logical Flash route may be served by either DeepSeek snapshot.
  return (
    isDeepSeekFlashRouteServedModelId(historyRoute) &&
    isDeepSeekFlashRouteServedModelId(responseModelId)
  );
};

export const resolveAgentModelForImageToolResults = (
  modelName: string,
  mode: ChatMode,
  hasImageToolResults: boolean,
  selectedModelOverride?: SelectedModel,
  auxiliaryVisionEnabled = false,
  directGlmVisionEnabled = false,
  subscription?: SubscriptionTier,
): string => {
  if (mode !== "agent" || !hasImageToolResults || auxiliaryVisionEnabled) {
    return modelName;
  }
  // Durable Max text starts on Ergo and inline Max text on Bedrock.
  // Keep the legacy GLM promotion and independent model policies intact.
  if (selectedModelOverride === "hackerai-max") {
    return modelName === MAX_ERGO_MODEL_KEY ||
      modelName === GROK_4_6_BEDROCK_MODEL_KEY ||
      modelName === "model-glm-5.3"
      ? DEEPSEEK_FLASH_LATEST_MODEL_KEY
      : modelName;
  }
  // Paid recovery legs stay off the failed DeepSeek route; text-only Ergo
  // continues on Grok 4.6 on Bedrock.
  if (modelName === MAX_ERGO_MODEL_KEY) return GROK_4_6_BEDROCK_MODEL_KEY;
  if (modelName === GROK_4_6_BEDROCK_MODEL_KEY) return modelName;
  // Native Fast, Pro and free Agent DeepSeek need no promotion. The dedicated
  // Standard vision alias also stays on GLM after compaction removes images
  // from the context.
  if (
    isDeepSeekFlashLogicalModelKey(modelName) ||
    modelName === "agent-model-free" ||
    modelName === "model-glm-5.3-flash-agent" ||
    modelName === PRO_AGENT_DEEPSEEK_VISION_MODEL
  )
    return modelName;
  if (directGlmVisionEnabled) {
    if (usesGlmFlashForStandardVision(subscription, selectedModelOverride)) {
      return STANDARD_AGENT_GLM_VISION_MODEL;
    }
    if (
      selectedModelOverride === "hackerai-pro" ||
      (!selectedModelOverride &&
        (modelName === "model-deepseek-v4-pro-0813" ||
          modelName === PRO_AGENT_GLM_VISION_MODEL ||
          modelName === PRO_AGENT_DEEPSEEK_VISION_MODEL))
    ) {
      return PRO_AGENT_DEEPSEEK_VISION_MODEL;
    }
    return STANDARD_AGENT_DEEPSEEK_VISION_MODEL;
  }
  if (
    selectedModelOverride === "hackerai-pro" ||
    (!selectedModelOverride && modelName === "model-deepseek-v4-pro-0813")
  ) {
    return PRO_AGENT_DEEPSEEK_VISION_MODEL;
  }
  if (isDeepSeekModel(modelName)) {
    return STANDARD_AGENT_DEEPSEEK_VISION_MODEL;
  }
  return modelName;
};

export const resolveFallbackServedTelemetry = ({
  requestedModel,
  responseModel,
  fallbackModels,
}: {
  requestedModel: string;
  responseModel?: string;
  fallbackModels: string[];
}): boolean | undefined => {
  if (!responseModel) return undefined;
  const served = normalizeFlashSnapshot(responseModel);
  if (served === normalizeFlashSnapshot(requestedModel)) return false;
  if (requestedModel === DEEPSEEK_1214_SLUG && served === DEEPSEEK_1017_SLUG)
    return true;
  return fallbackModels.includes(served) ||
    (served === DEEPSEEK_1214_SLUG &&
      fallbackModels.includes(DEEPSEEK_1017_SLUG))
    ? true
    : undefined;
};

export const retryUsesDifferentModel = (
  selectedModel: string,
  retryModel: string,
): boolean => retryModel !== selectedModel;

/** Bounded threshold-relative band for startup summary gate telemetry. */
const startupSummaryGateBand = (tokens: number, threshold: number) =>
  tokens <= threshold
    ? "within"
    : tokens <= threshold * 1.5
      ? "over_lt_1_5x"
      : tokens <= threshold * 2
        ? "over_1_5x_to_2x"
        : "over_gte_2x";

// ---------------------------------------------------------------------------
// Mutable state — the runner updates these in place; callers read them back.
// ---------------------------------------------------------------------------

export type AgentStreamState = {
  compactionPolicy?: CompactionModelPolicy;
  /** Open opportunity; its stream, a replacement stream or demand ends it. */
  preparedCompaction?: PreparedRollingCompaction;
  /** Compaction cycle that already had its one opportunity, across retries. */
  preparedCompactionCycle?: number;
  cacheHistoryTelemetry?: CacheHistoryTelemetry;
  /** Current UI messages fed into the model; updated each prepareStep. */
  finalMessages: UIMessage[];
  /** UI history before injected reminders/notes, kept for source-derived checkpoints. */
  sourceUiMessages?: UIMessage[];
  /** Raw UI messages captured before in-memory pruning, for transcript sidecars. */
  transcriptSourceMessages?: UIMessage[];
  /** Context-window usage data; updated after summarization and each step. */
  ctxUsage: { usedTokens: number; maxTokens: number };
  lastStepInputTokens: number;
  /** One actual context-budget exposure across retries in this run. */
  agentContextBudgetExposed?: boolean;
  /** One startup summary gate comparison across retries in this run. */
  startupSummaryGateRecorded?: boolean;
  requestSizeRecovery?: ProviderRequestSizeRecoveryState;
  browserHandoffRecovery?: { attempted?: boolean };
  /**
   * Latched once the parent tries to finish while deferred background checks
   * are still pending; survives provider retries until all results are delivered.
   */
  finishingDeferredSubagents?: boolean;
  providerRecoveryContext?: ProviderRecoveryContext;
  /** Set in streamText.onFinish; read by the caller's toUIMessageStream.onFinish. */
  streamFinishReason: string | undefined;
  /** Snapshot when onFinish starts, before cancellation during async settlement. */
  providerTerminalFinishReasonBeforeAbort?: string;
  streamUsage: Record<string, unknown> | undefined;
  responseModel: string | undefined;
  /** Set only when provider/retry state can identify fallback serving. */
  fallbackServed: boolean | undefined;
  /**
   * Usage-ledger fallback observed during this run. Unlike fallbackServed it
   * is sticky: retries and usage resets keep it. Never read for routing.
   */
  usageModelFallback?: ObservedModelFallback;
  /** Original provider/AI SDK error captured from streamText.onError. */
  providerError: unknown;
  /** Attribution from the failing request only, never merged with prior steps. */
  providerErrorMetadata?: OpenRouterModelMetadata;
  /** Best-effort OpenRouter IDs/provider attribution, including failed streams. */
  openRouterMetadata: OpenRouterModelMetadata;
  /** True when a provider rejected an image-bearing tool result. */
  providerRejectedMultimodalToolResults: boolean;
  /** Stop-condition flags set by the respective onFired callbacks. */
  configuredMaxSteps: number;
  /** Total completed model steps across provider attempts in this request. */
  agentStepCount: number;
  /** Whether the latest completed model step produced text, for limit stops. */
  lastStepHasText: boolean;
  /** Preserve the actual final step across step-limit and billing overrides. */
  budgetStepFinish?: string;
  /** Provider-only continuation context; never a tool permission or persisted user claim. */
  hasCompletedAbliterationStep: boolean;
  /** User messages already sent with the platform annotation in this run. */
  annotatedUserMessages: Set<string>;
  /** Observation history survives provider retries, but never retains tool content. */
  toolLoopObserver: ToolLoopObserver;
  /** Aggregate-only recovery state survives provider replacements. */
  pendingToolCycleRecovery?: {
    toolNames: string[];
    repeatCount: number;
    cycleLength: number;
    confirmedNonExecution?: true;
    toolCallCount?: number;
  };
  toolCycleRecoveryCount: number;
  /** Varied explicit failures of one tool; counts only, shared by replacements. */
  toolFailureRecovery: ToolFailureRecovery;
  /** Consecutive varied terminal calls returning identical non-empty output. */
  repeatedToolOutputRecovery: RepeatedToolOutputRecovery;
  /** True only when the final provider attempt stopped at the step condition. */
  stoppedDueToStepLimit: boolean;
  stoppedDueToTokenExhaustion: boolean;
  /** Maps to stoppedDueToPreemptiveTimeout in chat-handler, stoppedDueToElapsedTimeout in agent-long. */
  stoppedDueToElapsedTimeout: boolean;
  stoppedDueToDoomLoop: boolean;
  stoppedDueToAssistantContentLoop: boolean;
  assistantContentLoopDetection: AssistantContentLoopDetection | undefined;
  stoppedDueToBudgetExhaustion: boolean;
  stoppedDueToAgentRunSpendCap: boolean;
  stoppedDueToPostSummarizationIncomplete: boolean;
  postSummarizationContinuationActive: boolean;
  postSummarizationToolCallCount: number;
  postSummarizationText: string;
  budgetAbortDetails: BudgetAbortDetails | undefined;
  /**
   * Latched on dispatch of either protected step, even on a disconnect.
   * Every later step, including those of
   * a replacement stream, is the final report. A completed usage finish ends
   * with USAGE_BUDGET_FINISH_REASON instead of a normal or limit stop.
   */
  budgetFinishReason?: AgentBudgetFinishReason;
};

export function initAgentStreamState(
  finalMessages: UIMessage[],
  ctxUsage: { usedTokens: number; maxTokens: number },
): AgentStreamState {
  return {
    finalMessages,
    ctxUsage,
    lastStepInputTokens: 0,
    streamFinishReason: undefined,
    streamUsage: undefined,
    responseModel: undefined,
    fallbackServed: undefined,
    providerError: undefined,
    openRouterMetadata: {},
    providerRejectedMultimodalToolResults: false,
    configuredMaxSteps: 0,
    agentStepCount: 0,
    lastStepHasText: false,
    hasCompletedAbliterationStep: false,
    annotatedUserMessages: new Set(),
    toolLoopObserver: new ToolLoopObserver(),
    toolCycleRecoveryCount: 0,
    toolFailureRecovery: new ToolFailureRecovery(),
    repeatedToolOutputRecovery: new RepeatedToolOutputRecovery(),
    stoppedDueToStepLimit: false,
    stoppedDueToTokenExhaustion: false,
    stoppedDueToElapsedTimeout: false,
    stoppedDueToDoomLoop: false,
    stoppedDueToAssistantContentLoop: false,
    assistantContentLoopDetection: undefined,
    stoppedDueToBudgetExhaustion: false,
    stoppedDueToAgentRunSpendCap: false,
    stoppedDueToPostSummarizationIncomplete: false,
    postSummarizationContinuationActive: false,
    postSummarizationToolCallCount: 0,
    postSummarizationText: "",
    budgetAbortDetails: undefined,
  };
}

export const resetServedModelTelemetryForRetry = (
  state: Pick<AgentStreamState, "responseModel" | "fallbackServed">,
): void => {
  state.responseModel = undefined;
  state.fallbackServed = undefined;
};

/**
 * Resets per-attempt stream state before starting a retry leg so stop reasons,
 * provider errors, and served-model telemetry from the failed attempt cannot
 * leak into the recovery attempt.
 */
export const resetAgentStreamStateForRetry = (
  state: AgentStreamState,
): void => {
  state.openRouterMetadata = {};
  state.lastStepInputTokens = 0;
  state.budgetStepFinish = undefined;
  state.stoppedDueToStepLimit = false;
  state.streamFinishReason = undefined;
  state.providerTerminalFinishReasonBeforeAbort = undefined;
  state.providerError = undefined;
  state.providerErrorMetadata = undefined;
  state.providerRejectedMultimodalToolResults = false;
  state.stoppedDueToTokenExhaustion = false;
  state.stoppedDueToElapsedTimeout = false;
  state.stoppedDueToDoomLoop = false;
  state.stoppedDueToAssistantContentLoop = false;
  state.assistantContentLoopDetection = undefined;
  state.stoppedDueToBudgetExhaustion = false;
  state.stoppedDueToAgentRunSpendCap = false;
  state.stoppedDueToPostSummarizationIncomplete = false;
  state.postSummarizationContinuationActive = false;
  state.postSummarizationToolCallCount = 0;
  state.postSummarizationText = "";
  state.budgetAbortDetails = undefined;
  resetServedModelTelemetryForRetry(state);
};

/**
 * Ask and Agent callers mark an explicit alternate stream route, including a
 * different provider for the same model, before starting it. Reporting only.
 */
export const recordExplicitModelFallback = (
  state: Pick<AgentStreamState, "usageModelFallback">,
  requestedModelId: string,
): void => {
  state.usageModelFallback = recordRequestedModelFallback(
    state.usageModelFallback,
    requestedModelId,
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const getOpenRouterFileAnnotations = (
  providerMetadata: unknown,
): unknown[] | undefined => {
  if (!isRecord(providerMetadata)) return undefined;
  const openrouter = providerMetadata.openrouter;
  if (!isRecord(openrouter) || !Array.isArray(openrouter.annotations)) {
    return undefined;
  }
  return openrouter.annotations.length > 0
    ? [...openrouter.annotations]
    : undefined;
};

export const addOpenRouterFileAnnotationsToLastAssistantMessage = (
  messages: ModelMessage[],
  annotations: unknown[] | undefined,
): ModelMessage[] => {
  if (!annotations?.length) return messages;

  const index = messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  if (index < 0) return messages;

  const message = messages[index] as ModelMessage & {
    providerOptions?: Record<string, unknown>;
  };
  const providerOptions = isRecord(message.providerOptions)
    ? message.providerOptions
    : {};
  const openrouter = isRecord(providerOptions.openrouter)
    ? providerOptions.openrouter
    : {};
  const nextMessages = [...messages];
  nextMessages[index] = {
    ...message,
    providerOptions: {
      ...providerOptions,
      openrouter: {
        ...openrouter,
        annotations,
      },
    },
  } as ModelMessage;
  return nextMessages;
};

const fileAnnotationHash = (annotation: unknown): string | undefined => {
  if (
    !isRecord(annotation) ||
    annotation.type !== "file" ||
    !isRecord(annotation.file) ||
    typeof annotation.file.name !== "string"
  )
    return undefined;
  const { hash } = annotation.file;
  return typeof hash === "string" && hash.length > 0 ? hash : undefined;
};

/**
 * Attach this request's parsed PDFs to its own assistant response, including
 * the first PDF turn. Leave the cached prefix and original documents intact.
 * Ambiguous responses fall back to ordinary provider parsing.
 */
const attachResponseFileAnnotations = ({
  sentMessages,
  trailingMessages,
  responseAnnotations,
}: {
  sentMessages: readonly ModelMessage[];
  trailingMessages: ModelMessage[];
  responseAnnotations: unknown[] | undefined;
}): ModelMessage[] => {
  try {
    const response = trailingMessages[0];
    if (
      !responseAnnotations?.length ||
      responseAnnotations.length >
        CONTEXT_BUDGET_ANNOTATION_IMAGE_MAX_ANNOTATIONS ||
      response?.role !== "assistant" ||
      response.providerOptions?.openrouter?.annotations !== undefined ||
      trailingMessages.some(
        (message, index) => index > 0 && message.role === "assistant",
      )
    )
      return trailingMessages;

    const files = responseAnnotations.filter(
      (annotation) => isRecord(annotation) && annotation.type === "file",
    );
    if (
      !files.length ||
      files.length > getProviderRequestMediaCounts(sentMessages).pdf_file_parts
    )
      return trailingMessages;

    const present = new Set<string>();
    let remaining = CONTEXT_BUDGET_ANNOTATION_IMAGE_MAX_ANNOTATIONS;
    for (const message of sentMessages) {
      if (message.role !== "assistant") continue;
      const stored = message.providerOptions?.openrouter?.annotations;
      if (!Array.isArray(stored)) continue;
      remaining -= stored.length;
      if (remaining < 0) return trailingMessages;
      for (const annotation of stored) {
        const hash = fileAnnotationHash(annotation);
        if (hash) present.add(hash);
      }
    }
    const fresh: unknown[] = [];
    for (const file of files) {
      const hash = fileAnnotationHash(file);
      if (!hash) return trailingMessages;
      if (present.has(hash)) continue;
      present.add(hash);
      fresh.push(file);
    }
    if (fresh.length > remaining) return trailingMessages;
    return addOpenRouterFileAnnotationsToLastAssistantMessage(
      trailingMessages,
      fresh,
    );
  } catch {
    return trailingMessages;
  }
};

/** Shared by the rolling estimate and the actual provider request. */
export const projectOpenRouterFileAnnotationsForRequest = ({
  messages,
  annotations,
  routeAwareContext,
  modelId,
  rolling = false,
}: {
  messages: ModelMessage[];
  annotations: unknown[] | undefined;
  routeAwareContext: boolean;
  modelId: string;
  rolling?: boolean;
}) =>
  routeAwareContext &&
  (modelId === DEEPSEEK_1017_SLUG || modelId === DEEPSEEK_1214_SLUG)
    ? projectWithoutOrphanedFileAnnotations(messages, annotations, rolling)
    : { messages, annotations };

const ESTIMATED_BYTES_PER_TOKEN = 4;

const incrementCount = (counts: Record<string, number>, key: string): void => {
  counts[key] = (counts[key] ?? 0) + 1;
};

const getSerializedBytes = (value: unknown): number | undefined => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return undefined;
  }
};

const getContentType = (part: unknown): string => {
  if (isRecord(part) && typeof part.type === "string") return part.type;
  if (part == null) return "empty";
  if (Array.isArray(part)) return "array";
  return typeof part;
};

const summarizeContentTypes = (content: unknown): string[] => {
  if (typeof content === "string") return content.trim() ? ["text"] : ["empty"];
  if (!Array.isArray(content)) return [getContentType(content)];
  if (content.length === 0) return ["empty"];
  return content.map(getContentType);
};

const addContentPartCounts = (
  content: unknown,
  counts: Record<string, number>,
): void => {
  for (const type of summarizeContentTypes(content)) {
    incrementCount(counts, type);
  }
};

const contentHasToolCall = (content: unknown): boolean =>
  Array.isArray(content) &&
  content.some((part) => isRecord(part) && part.type === "tool-call");

const combineAbortSignals = (signals: AbortSignal[]): AbortSignal => {
  const abortSignalAny = (
    AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof abortSignalAny === "function") {
    return abortSignalAny(signals);
  }

  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };

  for (const signal of signals) {
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }

  return controller.signal;
};

const summarizeProviderOptions = (
  providerOptions: unknown,
): Pick<
  ProviderRequestDiagnostics,
  | "reasoning_enabled"
  | "reasoning_effort"
  | "fallback_model_count"
  | "fallback_model_slugs"
  | "has_user_attribution"
> => {
  const openrouter =
    isRecord(providerOptions) && isRecord(providerOptions.openrouter)
      ? providerOptions.openrouter
      : undefined;
  const reasoning = isRecord(openrouter?.reasoning)
    ? openrouter.reasoning
    : undefined;
  const fallbackModelSlugs = Array.isArray(openrouter?.models)
    ? openrouter.models.filter(
        (model): model is string => typeof model === "string",
      )
    : [];

  return {
    reasoning_enabled:
      typeof reasoning?.enabled === "boolean" ? reasoning.enabled : undefined,
    reasoning_effort:
      typeof reasoning?.effort === "string" ? reasoning.effort : undefined,
    fallback_model_count: fallbackModelSlugs.length,
    fallback_model_slugs:
      fallbackModelSlugs.length > 0 ? fallbackModelSlugs : undefined,
    has_user_attribution: typeof openrouter?.user === "string",
  };
};

/** Measure input shape; current UI references leave this boundary only as counts. */
const buildProviderRequestDiagnostics = (args: {
  modelName: string;
  requestedSlug?: string;
  stepIndex: number;
  source: ProviderRequestDiagnostics["source"];
  messages: ModelMessage[];
  pairingInputs?: { raw: ModelMessage[]; rolling: ModelMessage[] };
  sourceUiMessages: readonly UIMessage[];
  providerOptions: unknown;
  activeTools: readonly unknown[] | undefined;
  availableToolCount: number;
  contextUsage: { usedTokens: number; maxTokens: number };
  systemTokens: number;
  maxOutputTokens: number;
  hasMultimodalToolResults: boolean;
}): ProviderRequestDiagnostics => {
  const roleCounts: Record<string, number> = {};
  const contentPartCounts: Record<string, number> = {};

  for (const message of args.messages) {
    const messageRecord = message as Record<string, unknown>;
    const role =
      typeof messageRecord.role === "string" ? messageRecord.role : "unknown";
    incrementCount(roleCounts, role);
    addContentPartCounts(messageRecord.content, contentPartCounts);
  }

  const lastMessage = args.messages.at(-1) as
    Record<string, unknown> | undefined;
  const serializedBytes = getSerializedBytes(args.messages);
  const contextUsedPercent =
    args.contextUsage.maxTokens > 0
      ? Math.round(
          (args.contextUsage.usedTokens / args.contextUsage.maxTokens) * 1000,
        ) / 10
      : 0;

  return {
    model: args.modelName,
    requested_model_slug: args.requestedSlug,
    step_index: args.stepIndex,
    source: args.source,
    message_count: args.messages.length,
    role_counts: roleCounts,
    content_part_counts: contentPartCounts,
    media_counts: getProviderRequestMediaCounts(
      args.messages,
      undefined,
      args.sourceUiMessages,
    ),
    last_message_role:
      typeof lastMessage?.role === "string" ? lastMessage.role : undefined,
    last_message_content_types: summarizeContentTypes(lastMessage?.content),
    trailing_assistant_has_tool_call:
      lastMessage?.role === "assistant"
        ? contentHasToolCall(lastMessage.content)
        : undefined,
    serialized_message_bytes: serializedBytes,
    estimated_serialized_message_tokens:
      serializedBytes != null
        ? Math.ceil(serializedBytes / ESTIMATED_BYTES_PER_TOKEN)
        : undefined,
    context_used_tokens: args.contextUsage.usedTokens,
    context_max_tokens: args.contextUsage.maxTokens,
    context_used_percent: contextUsedPercent,
    system_tokens: args.systemTokens,
    max_output_tokens: args.maxOutputTokens,
    tool_count: args.availableToolCount,
    active_tool_count: args.activeTools?.length ?? args.availableToolCount,
    active_tools_mode: args.activeTools ? "subset" : "all",
    ...summarizeProviderOptions(args.providerOptions),
    has_multimodal_tool_results: args.hasMultimodalToolResults,
    platform_authorization_annotation_appended: args.messages.some(
      (message) =>
        message.role === "user" &&
        (typeof message.content === "string"
          ? message.content.includes(PLATFORM_AUTHORIZATION_ANNOTATION)
          : message.content.some(
              (part) =>
                part.type === "text" &&
                part.text.includes(PLATFORM_AUTHORIZATION_ANNOTATION),
            )),
    ),
    ...getProviderToolCallDiagnostics(args.messages, args.pairingInputs),
  };
};

/**
 * Display-only Agent context pressure: the provider-reported input of this
 * step and the compaction threshold active for it. A missing or malformed
 * report keeps the previous valid snapshot. One stable part ID per response
 * replaces the previous value live, and the tracker carries it to the save.
 */
const reportContextPressure = (
  ctx: Pick<AgentStreamContext, "mode" | "writer" | "summarizationTracker">,
  usedTokens: number | undefined,
  compactionThresholdTokens: number,
  partId: string,
): void => {
  if (ctx.mode !== "agent") return;
  const snapshot = toContextPressureSnapshot(
    usedTokens,
    compactionThresholdTokens,
  );
  if (!snapshot) return;
  try {
    ctx.summarizationTracker.recordContextPressure(snapshot, partId);
    ctx.writer.write({
      type: CONTEXT_USAGE_PART_TYPE,
      id: partId,
      data: snapshot,
    });
  } catch {
    // Display diagnostics must never disrupt generation.
  }
};

// ---------------------------------------------------------------------------
// Immutable context — everything the runner needs besides mutable state.
// ---------------------------------------------------------------------------

export type AgentStreamContext = {
  cancellationUsage?: ReturnType<typeof createAgentCancellationUsage>;
  providerReceiptEnvironment?: "production" | "preview";
  flashStart?: FlashAgentStart;
  runtimeCheckpoint?: import("@/lib/chat/agent-runtime-checkpoint").AgentRuntimeCheckpoint;
  /** Agent only: asks the model to deliver files and report before a stop. */
  limitWrapUp?: AgentLimitWrapUp;
  /**
   * Eligible treatment only, with limitWrapUp: plans a delivery step and a
   * tool-free final report while they still fit before the step or usage stop.
   */
  budgetFinish?: AgentBudgetFinishOptions;
  canRecoverBrowserHandoff?: (signal?: AbortSignal) => Promise<boolean>;
  browserHandoffGoalObjective?: string;
  waitForBrowserHandoff?: (signal?: AbortSignal) => Promise<boolean>;
  getBrowserHandoffNotes?: () => Promise<
    Array<{ id: string; text: string; createdAt?: number }>
  >;
  /** Follow-ups the user sent to this run, read before each model step. */
  steerInbox?: AgentSteerInbox;
  /**
   * The caller always runs ptySessionManager.closeAll again before its process
   * can stop. The answer then ends without waiting for record saves that were
   * left open behind their results. Otherwise nothing would wait for them.
   */
  drainsLateSaves?: boolean;
  cacheVisionDescription?: AuxiliaryVisionDescriptionCacheWriter;
  /**
   * Durable Agent runs only: copy-on-write renewal of expired run-minted
   * file-view preview URLs before every provider request. Never mutates its
   * input, re-executes tools or adds a fallback when renewal fails.
   */
  renewProviderImageUrls?: (
    messages: ModelMessage[],
  ) => Promise<ModelMessage[]>;
  triggerRunId?: string;
  onAgentGuardrail?: (observation: AgentGuardrailObservation) => void;
  providerStreamTimeout?: ProviderStreamTimeoutOptions;
  abliteratedTelemetry?: AbliteratedModelTelemetry;
  abliteratedStepRouting?: {
    baselineModel: string;
    generationStepLimit?: AbliterationGenerationStepLimit;
  };
  trackedProvider: ReturnType<typeof createTrackedProvider>;
  currentSystemPrompt: string;
  /** Reloads bounded workspace network context for E2B runs only. */
  cloudNetworkPrompt?: () => Promise<string>;
  tools: ToolSet;
  mode: ChatMode;
  endpoint: ChatApiEndpoint;
  userId: string;
  subscription: SubscriptionTier;
  selectedModelOverride?: SelectedModel;
  chatId: string;
  fileTokens: Record<string, number>;
  noteInjectionOpts: NoteInjectionOpts;
  systemPromptTokens: number;
  ctxSystemTokens: number;
  ctxMaxTokens: number;
  agentModelContextEnabled?: boolean;
  agentModelContextVariant?: AgentModelContextVariant;
  streamStartTime: number;
  contextUsageOn: boolean;
  isReasoningModel: boolean;
  platformAuthorized: boolean;
  /** Images are represented as auxiliary descriptions; never promote the active model. */
  auxiliaryVisionEnabled?: boolean;
  /** Eligible paid image turns promote directly to GLM Flash before summary recovery. */
  directGlmVisionEnabled?: boolean;
  providerReasoningOverride?: {
    modelName: string;
    reasoning: ProviderReasoningOverride;
  };
  /** Provider model IDs that must not be used by an OpenRouter fallback. */
  excludedProviderModelSlugs?: readonly string[];
  /** Upstream exclusions apply only to the current recovery model leg. */
  ignoredProviderSlugs?: readonly string[];
  /** Starts a new OpenRouter sticky session when the failed upstream is unknown. */
  cacheSessionRecoveryKey?: string;
  /** elapsedTimeExceeds threshold; callers supply their platform ceiling. */
  maxDurationMs: number;
  getActiveElapsedTimeMs?: () => number;

  // Dependencies
  writer: UIMessageStreamWriter;
  abortController: AbortController;
  summarizationTracker: SummarizationTracker;
  usageTracker: UsageTracker;
  budgetMonitor: BudgetMonitor | null;
  sandboxManager: {
    getSandboxType(toolName: string): string | undefined;
    getSandboxInfo?(): import("@/types").SandboxInfo | null;
    supportsInteractivePty?(): Promise<boolean>;
    /** Fresh verification of the run's watched local host before completion. */
    confirmLocalConnection?(signal?: AbortSignal): Promise<void>;
  };
  getTodoManager: () => { getAllTodos: () => import("@/types").Todo[] };
  ensureSandbox: import("@/lib/chat/summarization").EnsureSandbox;
  chatLogger: ChatLogger | undefined;
  usageRefundTracker: UsageRefundTracker;
  onBudgetAbort?: (details: BudgetAbortDetails & { model: string }) => void;
  onModelStreamStart?: () => void;
  /** Called at the provider adapter for Max, or before the prepared step otherwise. */
  onProviderRequestStart?: (
    configuredModel: string,
    hasImageInputs?: boolean,
  ) => void;
  onModelStreamFinish?: () => void;
  onModelChunk?: () => void;
  /** Content-free lifecycle and delta widths for the worker's sampled memory log. */
  onMemoryActivity?: (activity: AgentMemoryActivity) => void;
  onModelStepSelected?: (modelName: string) => void;
  onStartupCompactionAttempt?: (
    attempt: import("@/lib/chat/summarization/startup-compaction").StartupCompactionAttempt,
  ) => void;
  onStartupPhaseDuration?: (
    phase: AgentStartupPhase,
    durationMs: number,
  ) => void;
  registerBackgroundWork?: (work: Promise<void>) => void;
  onProviderRequestDiagnostics?: (
    diagnostics: ProviderRequestDiagnostics,
    retention: ProviderRequestRetentionDiagnostics,
  ) => void;
  /** Current cumulative runtime cost outside UsageTracker, such as a sandbox. */
  getSandboxCostDollars?: () => number | Promise<number>;
  /** Current cumulative Trigger.dev run cost, including compute and invocation. */
  getTriggerRunCostDollars?: () => number;
  /** Revalidate shared capacity before starting each cost-incurring model step. */
  checkBudgetBeforeStep?: () => Promise<void>;
  settleUsageAfterStep?: (args: {
    currentCostDollars: number;
    sandboxCostDollars: number;
    triggerRunCostDollars: number;
    force: boolean;
    model: string;
  }) => Promise<void>;
  subagentCompletionGate?: SubagentParentCompletionGate;

  /**
   * Platform-specific: return a finish-reason string if a hard platform
   * timeout fired synchronously (Vercel: preemptiveTimeout.isPreemptive()),
   * or null when no hard timeout applies (trigger.dev: always null).
   */
  getHardTimeoutReason: () => string | null;
};

// ---------------------------------------------------------------------------
// The shared factory — returns a streamText result (not awaited).
// ---------------------------------------------------------------------------

export async function createAgentStream(
  modelName: string,
  ctx: AgentStreamContext,
  state: AgentStreamState,
) {
  const usageLeg = ctx.cancellationUsage?.beginLeg();
  const closeAllOptions = { waitForLateSaves: !ctx.drainsLateSaves };
  const reportMemoryActivity = (activity: AgentMemoryActivity) => {
    try {
      ctx.onMemoryActivity?.(activity);
    } catch {
      // A diagnostic sink must never fail a provider call or tool execution.
    }
  };
  const configuredMaxSteps = getMaxStepsForUser(ctx.mode);
  const generationStepOffset = state.agentStepCount;
  // A replacement stream can inherit the previous response's SDK parts.
  // Keep each attempt's snapshot from overwriting that recovery prefix.
  const contextPressurePartId = `${CONTEXT_USAGE_SNAPSHOT_ID_PREFIX}-${generationStepOffset}`;
  state.configuredMaxSteps = configuredMaxSteps;
  try {
    // Callers save the previous attempt's response before starting this one;
    // a replacement stream must measure its own response.
    ctx.summarizationTracker.clearContextPressure();
  } catch {
    // Display diagnostics must never disrupt generation.
  }
  const reportGuardrail = (
    observation: Omit<
      AgentGuardrailObservation,
      "step_count" | "configured_max_steps"
    >,
    { deduplicate = true }: { deduplicate?: boolean } = {},
  ) => {
    if (
      deduplicate &&
      !state.toolLoopObserver.shouldReport(
        observation.reason,
        observation.action,
        observation.repeat_count,
      )
    )
      return;
    try {
      ctx.onAgentGuardrail?.({
        ...observation,
        // Provider-supplied unknown tool names may contain user content.
        tool_names: observation.tool_names.map((name) =>
          Object.hasOwn(ctx.tools, name) ? name : "unknown",
        ),
        step_count: state.agentStepCount,
        configured_max_steps: configuredMaxSteps,
      });
    } catch {
      // Observability must never interrupt the model stream or usage settlement.
    }
  };
  const toolCallRunNamespace = randomUUID().replaceAll("-", "").slice(0, 8);
  const stepUsageCostIndexes: Array<number | undefined> = [];
  let pendingDeliveryClaims: SubagentDeliveryClaim[] = [];
  let stepInjectedClaims: SubagentDeliveryClaim[] = [];
  let stepHasDeferredSubagents = false;
  let hasObservedSubagents = false;
  const parentGateReminder =
    "A delegated subagent is still active or has an unconsumed result. Call wait_for_agents now. You cannot finish this response until every delegated result has been incorporated.";
  const resolveParentGate = async (
    toolResults: readonly unknown[],
    options?: { includeDeferred?: boolean },
  ): Promise<{
    blocked: boolean;
    hasDeferredPending: boolean;
    completionState?: SubagentParentCompletionState;
    reminder?: string;
    toolChoice?: { type: "tool"; toolName: "wait_for_agents" };
  }> => {
    stepInjectedClaims = [];
    stepHasDeferredSubagents = false;
    const gate = ctx.subagentCompletionGate;
    if (!gate) return { blocked: false, hasDeferredPending: false };

    const claims = extractSubagentDeliveryClaims(toolResults);
    let injectedClaims: SubagentDeliveryClaim[] = [];
    if (claims.length > 0) {
      hasObservedSubagents = true;
      try {
        await gate.markInjected(claims);
        pendingDeliveryClaims = claims;
        injectedClaims = claims;
        stepInjectedClaims = claims;
      } catch {
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "subagent_result_injection_ack_failed",
            service: "agent-stream",
            environment:
              process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
            request_id: ctx.chatId,
            claim_count: claims.length,
          }),
        );
        return {
          blocked: true,
          hasDeferredPending: false,
          reminder: parentGateReminder,
          toolChoice: { type: "tool", toolName: "wait_for_agents" },
        };
      }
    }

    try {
      const completionState = await gate.getState();
      hasObservedSubagents ||=
        completionState.activeCount > 0 ||
        completionState.unconsumedSubagentIds.length > 0;
      const hasAnyPending = requiresSubagentParentGate(
        completionState,
        injectedClaims,
        { includeDeferred: true },
      );
      if (!hasAnyPending) {
        state.finishingDeferredSubagents = false;
        return { blocked: false, hasDeferredPending: false, completionState };
      }
      const includeDeferred =
        Boolean(options?.includeDeferred) ||
        Boolean(state.finishingDeferredSubagents);
      const blocked = requiresSubagentParentGate(
        completionState,
        injectedClaims,
        { includeDeferred },
      );
      if (!blocked) {
        stepHasDeferredSubagents = true;
        return { blocked: false, hasDeferredPending: true, completionState };
      }
      if (
        includeDeferred &&
        !requiresSubagentParentGate(completionState, injectedClaims)
      ) {
        state.finishingDeferredSubagents = true;
      }
      gate.onBlocked?.(completionState);
      return {
        blocked: true,
        hasDeferredPending: false,
        completionState,
        reminder: parentGateReminder,
        toolChoice: { type: "tool", toolName: "wait_for_agents" },
      };
    } catch {
      if (!hasObservedSubagents) {
        return { blocked: false, hasDeferredPending: false };
      }
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "subagent_parent_gate_lookup_failed",
          service: "agent-stream",
          environment:
            process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
          request_id: ctx.chatId,
        }),
      );
      return {
        blocked: true,
        hasDeferredPending: false,
        reminder: parentGateReminder,
        toolChoice: { type: "tool", toolName: "wait_for_agents" },
      };
    }
  };
  const shouldWaitForDeferredSubagentsOnFinish = async (
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const gate = ctx.subagentCompletionGate;
    if (!gate || !stepHasDeferredSubagents || signal?.aborted) return false;
    try {
      const completionState = await gate.getState();
      if (signal?.aborted) return false;
      const pending = requiresSubagentParentGate(
        completionState,
        stepInjectedClaims,
        { includeDeferred: true },
      );
      if (!pending) return false;
      state.finishingDeferredSubagents = true;
      gate.onBlocked?.(completionState);
      return true;
    } catch {
      if (signal?.aborted) return false;
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "subagent_parent_gate_lookup_failed",
          service: "agent-stream",
          environment:
            process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
          request_id: ctx.chatId,
        }),
      );
      state.finishingDeferredSubagents = true;
      return true;
    }
  };
  const getActiveToolsWithExclusions = async (
    excludedToolNames: ReadonlySet<string> = new Set(),
  ): Promise<Array<keyof typeof ctx.tools> | undefined> => {
    const hasExclusions = excludedToolNames.size > 0;
    const withoutExcludedTools = (toolName: string) =>
      !excludedToolNames.has(toolName);
    let supportsPty: boolean | undefined;
    try {
      supportsPty = await ctx.sandboxManager.supportsInteractivePty?.();
    } catch (error) {
      console.warn("[agent-stream] PTY capability probe failed:", error);
      return hasExclusions
        ? (Object.keys(ctx.tools).filter(withoutExcludedTools) as Array<
            keyof typeof ctx.tools
          >)
        : undefined;
    }
    if (supportsPty !== false) {
      return hasExclusions
        ? (Object.keys(ctx.tools).filter(withoutExcludedTools) as Array<
            keyof typeof ctx.tools
          >)
        : undefined;
    }

    return Object.keys(ctx.tools).filter(
      (toolName) =>
        toolName !== "interact_terminal_session" &&
        withoutExcludedTools(toolName),
    ) as Array<keyof typeof ctx.tools>;
  };
  const getActiveTools = async (): Promise<
    Array<keyof typeof ctx.tools> | undefined
  > => getActiveToolsWithExclusions();
  const requestedLanguageModel = ctx.trackedProvider.languageModel(modelName);
  const requestedSlug = requestedLanguageModel.modelId;
  let lastRequestedSlug = requestedSlug;
  // The provider adapter keeps the registry's logical ID. Attribute a legacy
  // recovery only when the actual request started with the latest snapshot.
  const wirePrimary = (headers: unknown) =>
    getResponseHeader(headers, FLASH_PRIMARY_HEADER) === DEEPSEEK_1214_SLUG
      ? DEEPSEEK_1214_SLUG
      : lastRequestedSlug;
  let activeStepModelName = modelName;
  let activeStepRouting: ModelStepRouting = {};
  const assistantContentLoopMonitor = createAssistantContentLoopMonitor();
  const assistantContentLoopAbortController = new AbortController();
  // A forecast can stop the SDK without claiming a billing or user stop.
  const forecastPause = ctx.budgetFinish ? new AbortController() : undefined;
  const abortSignal = combineAbortSignals([
    ...(forecastPause ? [forecastPause.signal] : []),
    ctx.abortController.signal,
    assistantContentLoopAbortController.signal,
  ]);
  // Free Ask hides its usage meter with a zero display budget. Compaction still
  // needs the existing subscription budget to retain source history.
  let activeContextBudget =
    ctx.ctxMaxTokens > 0
      ? ctx.ctxMaxTokens
      : getMaxTokensForSubscription(ctx.subscription, { mode: ctx.mode });
  const contextFlag = getAgentModelContextFlag(ctx.selectedModelOverride);
  const expandedContextEnabled =
    ctx.mode === "agent" &&
    ctx.agentModelContextEnabled &&
    contextFlag !== undefined;
  // Derived from the run's final selector, so a normalized Max request cannot
  // keep a stale policy. Explicit Pro/Max still needs the caller's snapshot.
  const paidContext =
    !expandedContextEnabled &&
    getAgentContextPolicy({
      subscription: ctx.subscription,
      mode: ctx.mode,
      selectedModelOverride: ctx.selectedModelOverride,
    }) === "paid_480k";
  const contextPolicy: AgentContextPolicy = expandedContextEnabled
    ? "expanded"
    : paidContext
      ? "paid_480k"
      : "baseline";
  // Route-aware budgets, pre-send enforcement and prepared-input estimates.
  const routeAwareContext =
    ctx.mode === "agent" &&
    (ctx.agentModelContextEnabled === true || paidContext);
  let lastPreparedInputEstimate = 0;
  // Failure diagnostics only: the compaction decision value actually compared
  // in the current prepareStep. Reset per step so a guard never reports a
  // previous step's or stream's decision.
  let contextBudgetDecision: ContextBudgetDecision =
    CONTEXT_BUDGET_DECISION_NOT_EVALUATED;
  let contextBudgetStepIndex: number | undefined;
  let lastCompletedResponseMessages: ModelMessage[] = [];
  let summarizationThreshold = getSummarizationThresholdTokens(
    getMaxTokensForSubscription(ctx.subscription, { mode: ctx.mode }),
  );
  let rollingContextCheckpoint: RollingModelContextCheckpoint | undefined;
  const modelPruneCheckpoint: ModelPruneCheckpointState = {
    prunedToolCallIds: new Set<string>(),
    elidedImageKeys: new Set<string>(),
  };
  let browserGuidanceAnchor: { messageCount: number; text: string } | undefined;
  let extendedBrowserGuidanceAnchor:
    { messageCount: number; text: string } | undefined;
  const compactionAttempts = new RollingCompactionAttempts();
  const canSummarizeAgain = () => compactionAttempts.canCompact();
  let toolHistoryRepairReported = false;
  // Max counts retries beneath recovery middleware, including rejected adapter calls.
  const countMaxAdapterCalls = ctx.selectedModelOverride === "hackerai-max";
  const getNamespacedLanguageModel = (
    languageModel: LanguageModel,
    stepIndex: number,
  ): LanguageModel => {
    const wrapAttempt = (attemptModel: LanguageModel): LanguageModel => {
      const start =
        ctx.mode === "agent" && stepIndex === 0 ? ctx.flashStart : undefined;
      const withHistory = start?.wrap ?? withProviderModelHistory;
      const historyModel =
        ctx.chatLogger || countMaxAdapterCalls || start || usageLeg
          ? withHistory(attemptModel, {
              configured: activeStepModelName,
              generationStep: stepIndex + 1,
              observeUsage: usageLeg?.observeUsage,
              onStart: (entry) => {
                ctx.chatLogger?.recordProviderModelCall(entry);
                if (countMaxAdapterCalls && !abortSignal.aborted) {
                  // Below recovery middleware: each real adapter call counts,
                  // including rejected requests and compacted same-step retries.
                  ctx.usageTracker.recordModelCall?.();
                  const hasImageInputs =
                    streamHasImageViewResults ||
                    uiMessagesContainImageAttachment(state.finalMessages);
                  ctx.onProviderRequestStart?.(entry.requested, hasImageInputs);
                }
              },
            })
          : attemptModel;
      const telemetryModel =
        ctx.abliteratedTelemetry?.wrap(
          historyModel,
          stepIndex,
          activeStepRouting,
        ) ?? historyModel;
      return ctx.providerStreamTimeout
        ? withProviderStreamTimeout(telemetryModel, ctx.providerStreamTimeout)
        : telemetryModel;
    };
    // An Inference failure reaches the caller's selected-model recovery,
    // which carries the usual platform authorization context.
    const recoveryModel = wrapAttempt(languageModel);
    const sizeRecoveryModel =
      ctx.mode === "agent"
        ? withProviderRequestSizeRecovery(recoveryModel, {
            state: (state.requestSizeRecovery ??= { attempted: false }),
            abortSignal,
            configuredModelName: activeStepModelName,
            compact: compactRejectedRequest,
            commit: commitRejectedRequestSummary,
            // The converted request: SDK-downloaded URL images are bytes here.
            ...(ctx.onMemoryActivity &&
              isInferenceCyberModel(activeStepModelName) && {
                observePrompt: (prompt) =>
                  reportMemoryActivity({
                    inferenceUserImageBytes:
                      (prompt && getInferenceUserImageBytesBucket(prompt)) ??
                      null,
                  }),
              }),
          })
        : recoveryModel;
    const guardedModel = guardLanguageModelProviderResponse(sizeRecoveryModel, {
      onPromptRepaired: (report) => {
        if (toolHistoryRepairReported) return;
        toolHistoryRepairReported = true;
        console.warn(
          JSON.stringify({
            level: "warn",
            event:
              report.repairedToolInputCount > 0
                ? "provider_prompt_tool_history_repaired"
                : "provider_prompt_tool_name_repaired",
            reason:
              report.repairedToolInputCount > 0
                ? "invalid_tool_input"
                : "empty_tool_name",
            model: activeStepModelName,
            step: stepIndex + 1,
            mode: ctx.mode,
            user_id: /^user_[0-9A-HJKMNP-TV-Z]{26}$/.test(ctx.userId)
              ? ctx.userId
              : undefined,
            chat_id:
              /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
                ctx.chatId,
              )
                ? ctx.chatId
                : undefined,
            trigger_run_id:
              ctx.triggerRunId && /^run_[a-z0-9]{20,32}$/.test(ctx.triggerRunId)
                ? ctx.triggerRunId
                : undefined,
            removed_tool_call_count: report.removedToolCallCount,
            removed_tool_result_count: report.removedToolResultCount,
            repaired_tool_input_count: report.repairedToolInputCount,
          }),
        );
      },
      onToolCallsDropped: ({ droppedToolCallCount, maxToolCalls }) => {
        console.warn("[agent-stream] provider tool calls bounded", {
          event: "provider_tool_call_guard_applied",
          model:
            typeof languageModel === "string"
              ? languageModel
              : languageModel.modelId,
          step: stepIndex + 1,
          droppedToolCallCount,
          maxToolCalls,
        });
      },
      maxToolCalls: MAX_PROVIDER_TOOL_CALLS_PER_RESPONSE,
    });
    const handoffRecoveredModel =
      ctx.mode === "agent" &&
      ctx.canRecoverBrowserHandoff &&
      stepIndex + 1 < configuredMaxSteps
        ? recoverBrowserHandoffCompletion(guardedModel, {
            state: (state.browserHandoffRecovery ??= {}),
            canRecover: ctx.canRecoverBrowserHandoff,
            goalObjective: ctx.browserHandoffGoalObjective,
          })
        : guardedModel;
    const subagentCompletionGuardedModel =
      ctx.subagentCompletionGate &&
      stepIndex < configuredMaxSteps + SUBAGENT_PARENT_GATE_EXTRA_STEPS
        ? waitForPendingSubagentsOnFinish(handoffRecoveredModel, {
            shouldWait: shouldWaitForDeferredSubagentsOnFinish,
          })
        : handoffRecoveredModel;
    return namespaceLanguageModelToolCalls(
      subagentCompletionGuardedModel,
      `r${toolCallRunNamespace}c${ctx.summarizationTracker.summarizationCount}s${stepIndex}`,
    );
  };
  type AbortStepLike = {
    usage?: unknown;
    response?: Parameters<typeof extractOpenRouterMetadata>[0]["response"] & {
      modelId?: string;
    };
    providerMetadata?: unknown;
  };
  const recordAssistantContentLoopAbortState = (
    steps?: readonly AbortStepLike[],
  ) => {
    if (!state.stoppedDueToAssistantContentLoop) return;

    const lastStep = steps?.at(-1);
    state.streamFinishReason = DOOM_LOOP_FINISH_REASON;
    if (lastStep?.usage) {
      state.streamUsage = lastStep.usage as Record<string, unknown>;
    }
    state.responseModel = lastStep?.response?.modelId ?? state.responseModel;
    state.responseModel ??= lastRequestedSlug;
    state.fallbackServed = resolveFallbackServedTelemetry({
      requestedModel: wirePrimary(lastStep?.response?.headers),
      responseModel: state.responseModel,
      fallbackModels: getFallbackSlugs(activeStepModelName, ctx.mode, {
        hasMultimodalToolResults: streamHasImageViewResults,
        selectedModelOverride: ctx.selectedModelOverride,
        subscription: ctx.subscription,
      }),
    });
    if (state.fallbackServed) {
      state.usageModelFallback = observeServedModelFallback(
        state.usageModelFallback,
        { servedModel: state.responseModel, confirmedProviderFallback: true },
      );
    }

    const openRouterMetadata = lastStep
      ? extractOpenRouterMetadata({
          response: lastStep.response,
          providerMetadata: lastStep.providerMetadata,
        })
      : undefined;
    ctx.chatLogger?.setStreamResponse(
      state.responseModel,
      state.streamUsage,
      openRouterMetadata,
    );
  };

  type DoomLoopRecovery = {
    nudge?: string;
    excludedTools?: ReadonlySet<string>;
    toolFailure?: ToolFailureNotice;
    repeatedOutput?: RepeatedToolOutputNotice;
  };

  // Repeated results are a reason to inspect progress, not proof of failure.
  // Bound interventions across provider replacements; never force extra steps.
  const toolCycleNudge =
    "[REPEATED TOOL RESULTS] A tool/result cycle has repeated without new output. " +
    "Check whether this is intentional verification or stalled work. If stalled, inspect the error and prerequisites, revise the hypothesis, and choose a different verification step. " +
    "If blocked, explain the specific missing prerequisite and what remains unverified. Do not rerun completed work or treat repeated output as proof of success.";
  const confirmedFailureCycleNudge =
    "[REPEATED TOOL RESULTS] The same tool call was rejected without executing an operation. " +
    "Read the tool error and its required arguments. Do not submit the identical call again. " +
    "Correct the input or choose a different useful step; if the prerequisite is unavailable, explain what is blocked and what remains unverified.";
  const pendingToolCycleNudge = () =>
    state.pendingToolCycleRecovery?.confirmedNonExecution &&
    state.pendingToolCycleRecovery.cycleLength === 1 &&
    state.pendingToolCycleRecovery.toolCallCount === 1
      ? confirmedFailureCycleNudge
      : toolCycleNudge;
  let preparedToolCycleRecovery: AgentStreamState["pendingToolCycleRecovery"];
  let preparedToolFailureRecovery: ToolFailureNotice | undefined;
  let preparedRepeatedToolOutputRecovery: RepeatedToolOutputNotice | undefined;
  const markRecoveryPrepared = (recovery: DoomLoopRecovery) => {
    if (
      recovery.nudge?.includes(toolCycleNudge) ||
      recovery.nudge?.includes(confirmedFailureCycleNudge)
    )
      preparedToolCycleRecovery = state.pendingToolCycleRecovery;
    preparedToolFailureRecovery = recovery.toolFailure;
    preparedRepeatedToolOutputRecovery = recovery.repeatedOutput;
  };

  const getDoomLoopRecovery = (
    steps: unknown[],
    stepNumber: number,
  ): DoomLoopRecovery => {
    const loopCheck = detectDoomLoop(
      steps as Parameters<typeof detectDoomLoop>[0],
      // Agent repetition nudges come from the same result-aware observer as
      // the hard stop. Keep only malformed-input recovery in this path.
      isAgentMode(ctx.mode) ? null : undefined,
    );
    const toolFailure = isAgentMode(ctx.mode)
      ? state.toolFailureRecovery.getPendingNotice()
      : undefined;
    const repeatedOutput = isAgentMode(ctx.mode)
      ? state.repeatedToolOutputRecovery.getPendingNotice()
      : undefined;
    const pendingNudges = [
      ...(state.pendingToolCycleRecovery ? [pendingToolCycleNudge()] : []),
      ...(toolFailure ? [buildToolFailureNotice(toolFailure)] : []),
      ...(repeatedOutput
        ? [buildRepeatedToolOutputNotice(repeatedOutput)]
        : []),
    ];

    if (loopCheck.severity === "none") {
      return pendingNudges.length
        ? { nudge: pendingNudges.join("\n\n"), toolFailure, repeatedOutput }
        : {};
    }

    console.log(
      `[doom-loop] severity=${loopCheck.severity} reason=${loopCheck.reason ?? "unknown"} tools=${loopCheck.toolNames.join(",")} count=${loopCheck.consecutiveCount} step=${stepNumber}`,
    );

    if (loopCheck.severity !== "warning") {
      return {};
    }

    reportGuardrail({
      reason: loopCheck.reason ?? "repeated_tool_call",
      action: loopCheck.activeToolExclusions?.length ? "exclude" : "nudge",
      tool_names: loopCheck.toolNames,
      repeat_count: loopCheck.consecutiveCount,
    });

    const recovery: DoomLoopRecovery = {
      nudge: [generateDoomLoopNudge(loopCheck), ...pendingNudges].join("\n\n"),
      toolFailure,
      repeatedOutput,
    };
    console.log("[doom-loop] Injecting nudge as last user message");

    if (loopCheck.activeToolExclusions?.length) {
      recovery.excludedTools = new Set(loopCheck.activeToolExclusions);
      console.warn("[doom-loop] Applying active tool exclusions", {
        event: "doom_loop_tool_exclusion_recovery",
        chatId: ctx.chatId,
        modelName: activeStepModelName,
        requestedModel: lastRequestedSlug,
        responseModel: state.responseModel,
        reason: loopCheck.reason,
        consecutiveCount: loopCheck.consecutiveCount,
        rawInput: {},
        excludedTools: loopCheck.activeToolExclusions,
      });
    }

    return recovery;
  };

  const getActiveToolsForRecovery = async (
    recovery: DoomLoopRecovery,
  ): Promise<Array<keyof typeof ctx.tools> | undefined> =>
    recovery.excludedTools && recovery.excludedTools.size > 0
      ? getActiveToolsWithExclusions(recovery.excludedTools)
      : getActiveTools();

  const initialActiveTools = await getActiveTools();
  const maxOutputTokens = MAX_OUTPUT_TOKENS;
  let routeModelName = modelName;
  let streamHasImageViewResults =
    !ctx.auxiliaryVisionEnabled &&
    uiMessagesContainImageViewResult(state.finalMessages);
  // Keep the chosen vision model after compaction removes the image.
  // Non-Max Ergo recovery must stay off the failed Flash route.
  const pinMaxVisionRoute = () => {
    if (
      routeModelName === MAX_ERGO_MODEL_KEY ||
      ctx.selectedModelOverride === "hackerai-max"
    ) {
      routeModelName = resolveAgentModelForImageToolResults(
        routeModelName,
        ctx.mode,
        streamHasImageViewResults,
        ctx.selectedModelOverride,
      );
    }
  };
  pinMaxVisionRoute();
  let streamHasPdfAttachments = state.finalMessages.some((message) =>
    message.parts?.some(
      (part) => part.type === "file" && part.mediaType === "application/pdf",
    ),
  );
  let pdfParserEngine: "mistral-ocr" | "cloudflare-ai" = "mistral-ocr";
  let providerPdfAttachmentsDisabled = false;
  let openRouterFileAnnotations: unknown[] | undefined;
  const getPreVisionModelName = (stepIndex = generationStepOffset) =>
    ctx.abliteratedStepRouting
      ? resolveAbliterationModelForGenerationStep({
          treatmentModel: routeModelName,
          baselineModel: ctx.abliteratedStepRouting.baselineModel,
          generationStepLimit: ctx.abliteratedStepRouting.generationStepLimit,
          stepIndex,
        })
      : routeModelName;
  const getEffectiveModelName = (stepIndex = generationStepOffset) => {
    const effectiveModel = resolveAgentModelForImageToolResults(
      getPreVisionModelName(stepIndex),
      ctx.mode,
      streamHasImageViewResults,
      ctx.selectedModelOverride,
      ctx.auxiliaryVisionEnabled,
      ctx.directGlmVisionEnabled,
      ctx.subscription,
    );
    return effectiveModel;
  };
  const getEffectiveModelInfo = (stepIndex = generationStepOffset) => {
    const effectiveModelName = getEffectiveModelName(stepIndex);
    activeStepModelName = effectiveModelName;
    const preVisionModelName = getPreVisionModelName(stepIndex);
    activeStepRouting = {
      plannedBaselineContinuation:
        isInferenceCyberModel(routeModelName) &&
        preVisionModelName !== routeModelName,
      visionRoute: preVisionModelName !== effectiveModelName,
      fallbackModels: getFallbackSlugs(effectiveModelName, ctx.mode, {
        hasMultimodalToolResults: streamHasImageViewResults,
        selectedModelOverride: ctx.selectedModelOverride,
        subscription: ctx.subscription,
      }),
    };
    ctx.onModelStepSelected?.(effectiveModelName);
    const languageModel = ctx.trackedProvider.languageModel(effectiveModelName);
    lastRequestedSlug = languageModel.modelId;
    if (routeAwareContext) {
      activeContextBudget = getAgentContextBudget({
        policy: contextPolicy,
        mode: ctx.mode,
        subscription: ctx.subscription,
        modelId: languageModel.modelId,
        fallbackModelIds: activeStepRouting.fallbackModels,
      });
      summarizationThreshold =
        getSummarizationThresholdTokens(activeContextBudget);
      state.ctxUsage = { ...state.ctxUsage, maxTokens: activeContextBudget };
    } else {
      const priceCliffCap = getRoutePriceCliffBudgetCap(
        languageModel.modelId,
        activeStepRouting.fallbackModels,
      );
      if (priceCliffCap !== undefined && activeContextBudget > priceCliffCap) {
        activeContextBudget = priceCliffCap;
        summarizationThreshold =
          getSummarizationThresholdTokens(activeContextBudget);
        state.ctxUsage = { ...state.ctxUsage, maxTokens: activeContextBudget };
      }
    }

    return {
      modelName: effectiveModelName,
      languageModel,
      requestedSlug: languageModel.modelId,
    };
  };
  const getStepProviderOptions = (
    effectiveModelName = getEffectiveModelName(),
  ) => {
    const requestedModelSlug =
      ctx.trackedProvider.languageModel(effectiveModelName).modelId;
    const cacheSessionId = createOpenRouterCacheSessionId({
      chatId: ctx.chatId,
      mode: ctx.mode,
      requestedModelSlug,
      recoveryKey: ctx.cacheSessionRecoveryKey,
      receiptEnvironment: ctx.providerReceiptEnvironment,
    });
    return buildProviderOptions(
      ctx.isReasoningModel,
      ctx.userId,
      effectiveModelName,
      ctx.mode,
      {
        requestedModelSlug,
        selectedModelOverride: ctx.selectedModelOverride,
        subscription: ctx.subscription,
        cacheSessionId,
        isPaidAutoAgentRequest:
          ctx.mode === "agent" &&
          ctx.subscription !== "free" &&
          (!ctx.selectedModelOverride || ctx.selectedModelOverride === "auto"),
        isFreeAskRequest: ctx.mode === "ask" && ctx.subscription === "free",
        hasMultimodalToolResults: streamHasImageViewResults,
        hasPdfAttachments:
          streamHasPdfAttachments && !providerPdfAttachmentsDisabled,
        pdfParserEngine,
        excludedModelSlugs: ctx.excludedProviderModelSlugs,
        ignoredProviderSlugs: ctx.ignoredProviderSlugs,
        ...(ctx.providerReasoningOverride?.modelName === effectiveModelName && {
          reasoningOverride: ctx.providerReasoningOverride.reasoning,
        }),
      },
    );
  };
  const preprocessAbliterationImages = createAbliterationVisionPreprocessor({
    getAttachmentMessages: () => state.finalMessages,
    cacheDescription: ctx.cacheVisionDescription,
    userId: ctx.userId,
    chatId: ctx.chatId,
    requestId: ctx.chatLogger?.getRequestId?.(),
    triggerRunId: ctx.triggerRunId,
    abortSignal,
    onCost: (cost) => {
      ctx.usageTracker.providerCost += cost;
      ctx.usageTracker.nonModelCost += cost;
      ctx.chatLogger?.getBuilder().addToolCost(cost);
    },
  });
  let latestToolCallBatchSplitCount = 0;
  let trustedHistoryPrefix: ModelMessage[] = [];
  const hasPlatformAnnotationContext = () =>
    ctx.platformAuthorized || state.hasCompletedAbliterationStep;
  let toolSchemaInputEstimate: Promise<number> | undefined;
  const getToolSchemaInputEstimate = () =>
    (toolSchemaInputEstimate ??= estimateToolSchemaTokens(ctx.tools));
  const pauseIfUnaffordable = (limit: number) => {
    if (limit !== 0 || !forecastPause) return;
    abortSignal.throwIfAborted();
    state.budgetFinishReason = "usage";
    state.budgetStepFinish = undefined;
    forecastPause.abort();
    abortSignal.throwIfAborted();
  };
  // Use the same cumulative cost for settlement and forecasting. A title or
  // discarded summary can finish while the previous step is settling.
  const readRunCosts = async () => {
    const sandboxCostDollars = (await ctx.getSandboxCostDollars?.()) ?? 0;
    const triggerRunCostDollars = ctx.getTriggerRunCostDollars?.() ?? 0;
    const currentCostDollars =
      ctx.usageTracker.computeCostDollars(activeStepModelName) +
      sandboxCostDollars +
      triggerRunCostDollars;
    return { currentCostDollars, sandboxCostDollars, triggerRunCostDollars };
  };
  // Keep the decision through a request-size retry. Preparation can cost
  // points even when the prompt itself did not need compaction.
  let finishReserve:
    | {
        decision: BudgetFinishDecision;
        inputTokens: number;
      }
    | undefined;
  const repriceFinish = async (modelName: string, inputTokens: number) => {
    if (!finishReserve) return;
    const { decision } = finishReserve;
    const usage = getBudgetFinishUsage(
      ctx.budgetMonitor,
      { modelName, inputTokens },
      (await readRunCosts()).currentCostDollars,
    );
    if (usage) {
      decision.maxOutputTokens = Math.min(
        decision.maxOutputTokens,
        affordableFinishTokens(usage, decision.phase),
      );
      pauseIfUnaffordable(decision.maxOutputTokens);
    }
    return decision.maxOutputTokens;
  };
  const prepareProviderMessages = async (
    messages: ModelMessage[],
    effectiveModelName = getEffectiveModelName(),
    enforceContextBudget = true,
    prepareStepNotices?: (
      messages: ModelMessage[],
      modelName: string,
    ) => Promise<ModelMessage[]>,
  ): Promise<ModelMessage[]> => {
    // Held SDK response messages and restored checkpoints can carry a preview
    // URL past its signed lifetime; project a fresh alias for this request.
    const renewedMessages =
      ctx.renewProviderImageUrls && !abortSignal.aborted
        ? await ctx.renewProviderImageUrls(messages)
        : messages;
    const toolCallRepair = isInferenceCyberModel(effectiveModelName)
      ? splitProviderToolCallBatches(renewedMessages)
      : { messages: renewedMessages, splitCount: 0 };
    latestToolCallBatchSplitCount = toolCallRepair.splitCount;
    // Describe images beyond Inference's native per-request budget.
    const visionMessages = isInferenceCyberModel(effectiveModelName)
      ? await preprocessAbliterationImages(toolCallRepair.messages, {
          maxNativeImages: INFERENCE_MAX_IMAGES_PER_REQUEST,
        })
      : toolCallRepair.messages;
    // Finish asynchronous schema estimation before the last budget check.
    // All tools conservatively bound requests that activate only a subset.
    const toolSchemaTokens =
      (enforceContextBudget && routeAwareContext) ||
      (ctx.mode === "agent" && compactionAttempts.pendingVerdict)
        ? await getToolSchemaInputEstimate()
        : 0;
    // Resolve the request-only notice after asynchronous preparation (including
    // any paid image descriptions), before authorization and cache decoration.
    const stepMessages = prepareStepNotices
      ? await prepareStepNotices(visionMessages, effectiveModelName)
      : visionMessages;
    const providerMessages = providerPdfAttachmentsDisabled
      ? omitPdfFilePartsFromModelMessages(stepMessages)
      : stepMessages;
    const nonEmptyMessages = filterEmptyAssistantMessages(providerMessages);
    let repairedMessages = nonEmptyMessages;

    if (isAnthropicModel(effectiveModelName)) {
      const repair =
        repairAnthropicModelMessagesWithTelemetry(nonEmptyMessages);
      if (repair.action !== "none") {
        ctx.chatLogger?.recordAnthropicPromptRepair({
          action: repair.action,
          reason: repair.reason,
          trailingAssistantContentTypes: repair.trailingAssistantContentTypes,
          model: effectiveModelName,
        });
      }
      repairedMessages = repair.messages as ModelMessage[];
    }

    const messagesWithAuthorization = historyEnabled
      ? prepareReplayAuthorization(
          repairedMessages,
          trustedHistoryPrefix,
          hasPlatformAnnotationContext(),
          effectiveModelName,
        )
      : preparePlatformAuthorizationForModel(
          repairedMessages,
          hasPlatformAnnotationContext(),
          effectiveModelName,
          state.annotatedUserMessages,
        );

    const requestModelId =
      ctx.trackedProvider.languageModel(effectiveModelName).modelId;
    // Scan the request itself, after any provider PDF omission above.
    // The original batch stays in `openRouterFileAnnotations` for later steps.
    const annotationProjection = projectOpenRouterFileAnnotationsForRequest({
      messages: messagesWithAuthorization,
      annotations: openRouterFileAnnotations,
      routeAwareContext,
      modelId: requestModelId,
    });
    const attachedFileAnnotations = annotationProjection.annotations;
    const prepared = addPromptCacheBreakpoints(
      addOpenRouterFileAnnotationsToLastAssistantMessage(
        annotationProjection.messages,
        attachedFileAnnotations,
      ),
      requestModelId,
      effectiveModelName,
    );
    let preparedMessageTokens: number | undefined;
    let preparedSystemTokens: number | undefined;
    // A failed compaction must not send expanded history to a smaller model.
    // Preserve the transcript for retry instead of silently deleting context.
    if (
      ctx.mode === "agent" &&
      (routeAwareContext || compactionAttempts.pendingVerdict)
    ) {
      preparedMessageTokens = estimateSummaryInputTokens(prepared);
      preparedSystemTokens = Math.max(
        ctx.systemPromptTokens + runtimePromptTokens,
        countTokensOnce(
          JSON.stringify(requestSystemPrompt(effectiveModelName)),
        ),
      );
      lastPreparedInputEstimate = preparedMessageTokens + preparedSystemTokens;
      if (compactionAttempts.pendingVerdict) {
        // Include fixed request overhead before falling back to this estimate
        // when the provider omits usage. All tools are a conservative bound
        // for steps that activate only a subset.
        compactionAttempts.pendingInputEstimate =
          lastPreparedInputEstimate +
          toolSchemaTokens +
          safeCountTokens(
            JSON.stringify({
              providerOptions: getStepProviderOptions(effectiveModelName),
              toolChoice: "auto",
            }),
          );
      }
      lastCompletedResponseMessages = [];
    }
    if (
      enforceContextBudget &&
      routeAwareContext &&
      lastPreparedInputEstimate + toolSchemaTokens > activeContextBudget
    ) {
      console.warn(
        JSON.stringify({
          event: "agent_context_budget_exceeded",
          chat_id: ctx.chatId,
          model: effectiveModelName,
          estimated_input_tokens: lastPreparedInputEstimate + toolSchemaTokens,
          tool_schema_tokens: toolSchemaTokens,
          previous_provider_input_tokens: state.lastStepInputTokens,
          max_tokens: activeContextBudget,
          compaction_attempt_count: compactionAttempts.attemptCount,
          unproductive_compaction_count: compactionAttempts.unproductiveCount,
          // Bounded, failure-only breakdown; never throws or tokenizes on
          // healthy requests.
          ...buildContextBudgetProjectionDiagnostics({
            stepIndex: contextBudgetStepIndex,
            decision: contextBudgetDecision,
            preparedMessageTokens,
            systemTokens: preparedSystemTokens,
            preparedMessages: prepared,
            attachedFileAnnotations,
          }),
        }),
      );
      throw new AgentContextBudgetError(
        "Conversation could not be compacted to fit the selected model. Please retry.",
      );
    }
    if (finishReserve) {
      // The normal guard includes every tool schema. The final report
      // sends none, so reserving all of them can suppress a usable report.
      const inputTokens = !compactionAttempts.pendingVerdict
        ? finishReserve.inputTokens
        : finishReserve.decision.phase === "final"
          ? lastPreparedInputEstimate
          : compactionAttempts.pendingInputEstimate;
      await repriceFinish(effectiveModelName, inputTokens);
    }
    if (historyEnabled) trustedHistoryPrefix = structuredClone(prepared);
    return prepared;
  };
  let rejectedRequestSource:
    | {
        messages: ModelMessage[];
        rawMessages: ModelMessage[];
        stepIndex: number;
      }
    | undefined;
  let rejectedRequestRecoveryMessages: ModelMessage[] | undefined;
  let lastSentCachePrefix:
    | {
        modelName: string;
        systemPrompt: string;
        messages: ModelMessage[];
        rawMessageCount: number;
        activeTools: Array<keyof typeof ctx.tools> | undefined;
        providerOptions?: Record<string, Record<string, unknown>>;
        handoffNoteIds: Set<string>;
        // Keep the receipt on the request itself. A replacement must not reuse it.
        usage?: {
          inputTokens?: number;
          cacheReadTokens?: number;
          warmProvider?: string;
        };
        // Parsed-file annotations from this request's own response only.
        fileAnnotations?: unknown[];
      }
    | undefined;
  // Draining reports telemetry only; it never delays the model step.
  const settlePreparedCompaction = (work: Promise<void>) => {
    if (ctx.registerBackgroundWork) ctx.registerBackgroundWork(work);
    else void work;
  };
  const takePreparedCompaction = () => {
    const opportunity = state.preparedCompaction;
    if (opportunity !== ownedPreparedCompaction) return undefined;
    state.preparedCompaction = undefined;
    if (
      opportunity &&
      opportunity.cycle !== ctx.summarizationTracker.summarizationCount
    ) {
      settlePreparedCompaction(opportunity.close("finish"));
      return undefined;
    }
    return opportunity;
  };
  let ownedPreparedCompaction: PreparedRollingCompaction | undefined;
  const closePreparedCompaction = (
    reason: "finish" | "cancel",
    predecessor = false,
  ) => {
    const opportunity = state.preparedCompaction;
    // A late callback from an earlier stream must not end a successor's work.
    if (
      !opportunity ||
      (!predecessor && opportunity !== ownedPreparedCompaction)
    )
      return;
    state.preparedCompaction = undefined;
    settlePreparedCompaction(opportunity.close(reason));
  };
  // A replacement stream cancels its predecessor's opportunity. The cycle
  // stays marked, so a provider retry never launches another preparation.
  closePreparedCompaction("cancel", true);
  let limitWrapUpNotice: string | undefined;
  // Request-only instruction for the current finish phase. Never part of a
  // replay commit or compaction checkpoint.
  let budgetFinishNotice: string | undefined;
  let lateParentGateNotice: string | undefined;
  const limitWrapUpNotes = () =>
    limitWrapUpNotice
      ? [{ id: AGENT_LIMIT_WRAPUP_NOTE_ID, text: limitWrapUpNotice }]
      : [];
  // Bounded state for the worker's existing memory checkpoints while an
  // Inference request-size compaction is pending. Phase receipts mean only that
  // a completion callback ran; they do not prove success or explain growth.
  const startInferenceCompactionDiagnostic = () => {
    if (!ctx.onMemoryActivity || !isInferenceCyberModel(activeStepModelName))
      return undefined;
    let active = true;
    const snapshot: InferenceRequestSizeCompactionSnapshot = {
      stage: "preparing_inputs",
      summaryGeneration: "not_observed",
      transcriptSaving: "not_observed",
    };
    // The transcript save can settle after this call returns; once ended, a
    // late receipt must not describe a later provider request.
    const report = () => {
      if (active)
        reportMemoryActivity({
          inferenceRequestSizeCompaction: { ...snapshot },
        });
    };
    report();
    return {
      setStage: (stage: InferenceRequestSizeCompactionSnapshot["stage"]) => {
        snapshot.stage = stage;
        report();
      },
      onPhaseDuration: ((phase) => {
        if (phase === "summary_generation")
          snapshot.summaryGeneration = "observed";
        else if (phase === "transcript_saving")
          snapshot.transcriptSaving = "observed";
        report();
      }) satisfies CompactModelMessagesInRunOptions["onPhaseDuration"],
      end: () => {
        if (!active) return;
        active = false;
        reportMemoryActivity({ inferenceRequestSizeCompaction: null });
      },
    };
  };
  const compactRejectedRequest = async (): Promise<string | undefined> => {
    if (!rejectedRequestSource || !canSummarizeAgain()) return undefined;
    lastSentCachePrefix = undefined;
    const diagnostic = startInferenceCompactionDiagnostic();
    // Request-size recovery replaces the checkpoint a preparation covered.
    const preparedOpportunity = takePreparedCompaction();
    preparedOpportunity?.abort();
    const demandStartedAt = Date.now();
    try {
      await ctx.checkBudgetBeforeStep?.();
      abortSignal.throwIfAborted();
      compactionAttempts.record();
      const compactionInput: CompactModelMessagesInRunOptions = {
        compactionPolicy,
        // Use the existing bounded summary projection even for expanded Max.
        // The transcript save still receives the complete original history.
        modelMessages: boundModelMessagesForSummarization(
          compactModelMessagesForSummarization(rejectedRequestSource.messages),
        ),
        transcriptModelMessages: rejectedRequestSource.rawMessages,
        sourceUiMessages: state.sourceUiMessages ?? state.finalMessages,
        subscription: ctx.subscription,
        languageModel: ctx.trackedProvider.languageModel(activeStepModelName),
        mode: ctx.mode,
        writer: ctx.writer,
        chatId: ctx.chatId,
        todos: ctx.getTodoManager().getAllTodos(),
        abortSignal,
        ensureSandbox: ctx.ensureSandbox,
        systemPromptTokens: ctx.systemPromptTokens + runtimePromptTokens,
        chatSystemPrompt: historyEnabled
          ? frozenSystemPrompt
          : ctx.currentSystemPrompt + cloudNetworkSection,
        maxTokens: activeContextBudget,
        providerPromptPressure: {
          reason: "provider_request_rejected",
          reasons: ["provider_request_rejected"],
          toolResultCount: rejectedRequestSource.messages.reduce(
            (count, message) =>
              count +
              (message.role === "tool"
                ? message.content.filter((part) => part.type === "tool-result")
                    .length
                : 0),
            0,
          ),
          messageCount: rejectedRequestSource.messages.length,
          summarizationMaxTokensOverride: 128_000,
        },
        compactionIndex: ctx.summarizationTracker.summarizationCount + 1,
        hasExistingSummary: ctx.summarizationTracker.hasSummarized,
        registerBackgroundWork: ctx.registerBackgroundWork,
        onPhaseDuration: diagnostic?.onPhaseDuration,
      };
      diagnostic?.setStage("compaction_outstanding");
      const result = await compactModelMessagesInRun(compactionInput);
      diagnostic?.setStage("handling_result");
      if (!result) return undefined;
      // Bill the summary even if it is ineffective or the retry is rejected.
      ctx.summarizationTracker.recordSummarizationUsage(
        result.summarizationUsage,
        ctx.usageTracker,
      );
      writeSummarizationCleared(
        ctx.writer,
        ctx.summarizationTracker.summarizationCount + 1,
      );
      const summaryText = result.summaryMessage.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (!summaryText.trim()) return undefined;
      // This retry bypasses prepareStep and prepareProviderMessages. Re-read
      // private handoff instructions after lossy summarization, then apply the
      // same trusted annotation policy at the provider boundary.
      const handoffNotes = [
        ...((await ctx.getBrowserHandoffNotes?.()) ?? []),
        ...(ctx.steerInbox?.delivered() ?? []),
        ...limitWrapUpNotes(),
      ];
      rejectedRequestRecoveryMessages = projectHandoffNotes(
        [
          { role: "user", content: summaryText },
          { role: "user", content: POST_SUMMARIZATION_CONTINUATION_PROMPT },
        ],
        handoffNotes,
        1,
      );
      // The retry keeps this step's tools. Repeat the finish
      // instruction for this request only; the checkpoint above omits it.
      return [
        ...preparePlatformAuthorizationForModel(
          rejectedRequestRecoveryMessages,
          hasPlatformAnnotationContext(),
          activeStepModelName,
        ).map((message) => message.content),
        ...(budgetFinishNotice ? [budgetFinishNotice] : []),
      ].join("\n\n");
    } finally {
      diagnostic?.end();
      if (preparedOpportunity)
        settlePreparedCompaction(
          preparedOpportunity.finish(
            abortSignal.aborted ? "cancelled" : "stale",
            { required: true, blockingMs: Date.now() - demandStartedAt },
          ),
        );
    }
  };
  const commitRejectedRequestSummary = async (
    summary: string,
    retryParams: ProviderRequestRetryParams,
  ) => {
    if (!rejectedRequestSource) return;
    lastSentCachePrefix = undefined;
    // The provider wrapper commits a smaller replacement request. Wait for
    // the retried provider call before deciding whether it cleared pressure.
    // Keep the canonical transcript untouched. Future SDK steps project from
    // this checkpoint, so already completed tools are not submitted again.
    historyEnabled = false;
    historyReplay.reset();
    rollingContextCheckpoint = {
      // Keep notes as separate messages so subsequent projection recognizes
      // them and does not inject the same private update twice.
      baseMessages: rejectedRequestRecoveryMessages ?? [
        { role: "user", content: summary },
      ],
      rawMessageCursor: rejectedRequestSource.rawMessages.length,
    };
    saveProviderRecoveryContext(
      rollingContextCheckpoint.baseMessages,
      rejectedRequestSource.rawMessages,
    );
    compactionAttempts.lastRawMessageCount =
      rejectedRequestSource.rawMessages.length;
    // The retry bypasses normal preparation; include its system prompt and
    // fixed request controls before using the missing-usage fallback.
    lastPreparedInputEstimate =
      Math.max(
        safeCountTokens(JSON.stringify(retryParams.prompt)),
        safeCountTokens(summary) + ctx.systemPromptTokens + runtimePromptTokens,
      ) +
      safeCountTokens(
        JSON.stringify({
          tools: retryParams.tools,
          toolChoice: retryParams.toolChoice,
          providerOptions: retryParams.providerOptions,
        }),
      );
    compactionAttempts.pendingInputEstimate = lastPreparedInputEstimate;
    const retryLimit = await repriceFinish(
      activeStepModelName,
      lastPreparedInputEstimate,
    );
    if (retryLimit !== undefined)
      retryParams.maxOutputTokens = Math.min(
        retryParams.maxOutputTokens ?? retryLimit,
        retryLimit,
      );
    lastCompletedResponseMessages = [];
    state.ctxUsage = {
      usedTokens: lastPreparedInputEstimate,
      maxTokens: activeContextBudget,
    };
    ctx.summarizationTracker.recordSummarization(
      rejectedRequestSource.stepIndex,
      undefined,
      ctx.usageTracker,
    );
    writeSummarizationCompleted(
      ctx.writer,
      ctx.summarizationTracker.summarizationCount,
    );
    state.postSummarizationContinuationActive = true;
    state.postSummarizationToolCallCount = 0;
    state.postSummarizationText = "";
    phLogger.event("agent_request_size_recovery_attempted", {
      userId: ctx.userId,
      chat_id: ctx.chatId,
      run_id: ctx.triggerRunId,
      attempt: 1,
      $process_person_profile: false,
    });
  };
  let preparedBudgetFinish: BudgetFinishDecision | undefined;
  let latestProviderRequestDiagnostics: ProviderRequestDiagnostics | undefined;
  /** Snapshot the current request for the shared Ask and Agent diagnostic consumers. */
  const recordProviderRequestDiagnostics = (args: {
    modelName: string;
    requestedSlug?: string;
    stepIndex: number;
    source: ProviderRequestDiagnostics["source"];
    messages: ModelMessage[];
    rawMessages?: ModelMessage[];
    rollingMessages?: ModelMessage[];
    providerOptions: unknown;
    activeTools: Array<keyof typeof ctx.tools> | undefined;
    system?: unknown;
    handoffNoteIds?: string[];
  }) => {
    const rawMessages = args.rawMessages ?? args.messages;
    rejectedRequestSource = {
      messages: args.messages,
      rawMessages,
      // Summarization markers use the local, zero-based SDK step index.
      stepIndex:
        args.source === "initial"
          ? 0
          : Math.max(0, args.stepIndex - generationStepOffset - 1),
    };
    lastSentCachePrefix =
      typeof args.system === "string"
        ? {
            modelName: args.modelName,
            systemPrompt: args.system,
            messages: args.messages,
            rawMessageCount: rawMessages.length,
            activeTools: args.activeTools,
            providerOptions:
              args.providerOptions &&
              typeof args.providerOptions === "object" &&
              !Array.isArray(args.providerOptions)
                ? (args.providerOptions as Record<
                    string,
                    Record<string, unknown>
                  >)
                : undefined,
            handoffNoteIds: new Set(args.handoffNoteIds ?? []),
          }
        : undefined;
    latestProviderRequestDiagnostics = buildProviderRequestDiagnostics({
      modelName: args.modelName,
      requestedSlug: args.requestedSlug,
      stepIndex: args.stepIndex,
      source: args.source,
      messages: args.messages,
      pairingInputs:
        ctx.mode === "agent" &&
        args.source === "prepare_step" &&
        args.rawMessages &&
        args.rollingMessages
          ? { raw: args.rawMessages, rolling: args.rollingMessages }
          : undefined,
      sourceUiMessages: state.finalMessages,
      providerOptions: args.providerOptions,
      activeTools: args.activeTools,
      availableToolCount: Object.keys(ctx.tools).length,
      contextUsage: state.ctxUsage,
      systemTokens: ctx.systemPromptTokens + runtimePromptTokens,
      maxOutputTokens: preparedBudgetFinish?.maxOutputTokens ?? maxOutputTokens,
      hasMultimodalToolResults: streamHasImageViewResults,
    });
    latestProviderRequestDiagnostics.tool_call_batches_split =
      latestToolCallBatchSplitCount;
    ctx.chatLogger?.recordProviderRequestDiagnostics(
      latestProviderRequestDiagnostics,
    );
    ctx.onProviderRequestDiagnostics?.(latestProviderRequestDiagnostics, {
      raw_message_count: args.rawMessages?.length ?? args.messages.length,
      rolling_message_count:
        args.rollingMessages?.length ?? args.messages.length,
      final_ui_message_count: state.finalMessages.length,
      transcript_source_message_count:
        state.transcriptSourceMessages?.length ?? 0,
      summarization_count: ctx.summarizationTracker.summarizationCount,
      compaction_attempt_count: compactionAttempts.attemptCount,
    });
    return latestProviderRequestDiagnostics;
  };
  // Saved-history formatter rejections are reported once per invocation with
  // closed shape fields only; the original error still propagates unchanged.
  let historyFormatterStage: "initial" | "subsequent" = "initial";
  let historyFormatterFailureReported = false;
  const promptSerializationTools = createPromptSerializationTools(ctx.tools, {
    onFormatterFailure: (failure) => {
      if (historyFormatterFailureReported) return;
      historyFormatterFailureReported = true;
      phLogger.warn("Prompt history formatter failed", {
        event: "prompt_history_formatter_failed",
        prompt_history_formatter_diagnostic_version: 1,
        userId: ctx.userId,
        chat_id: ctx.chatId,
        run_id: ctx.triggerRunId,
        mode: ctx.mode,
        stage: historyFormatterStage,
        ...failure,
      });
    },
  });
  const initialSerializationStartedAt = Date.now();
  let initialSerializedMessages: ModelMessage[];
  try {
    initialSerializedMessages = await convertToModelMessagesWithSteers(
      state.finalMessages,
      {
        tools: promptSerializationTools,
      },
    );
    historyFormatterStage = "subsequent";
  } finally {
    ctx.onStartupPhaseDuration?.(
      "message_serialization",
      Date.now() - initialSerializationStartedAt,
    );
  }
  // Capture source identities before applying the provider-only checkpoint.
  // Later retries serialize the canonical transcript, including completed tools.
  let initialSourceDigests =
    ctx.mode === "agent"
      ? providerRecoverySourceDigests(initialSerializedMessages)
      : [];
  const recoveredContext =
    ctx.mode === "agent"
      ? restoreProviderRecoveryContext(
          state.providerRecoveryContext,
          initialSerializedMessages,
        )
      : undefined;
  if (recoveredContext) initialSerializedMessages = recoveredContext;
  else state.providerRecoveryContext = undefined;
  const initialModelInfo = getEffectiveModelInfo();
  const historyRoute = initialModelInfo.languageModel.modelId ?? "";
  const cloudNetworkPrompt = async () =>
    (await ctx.cloudNetworkPrompt?.()) ?? "";
  const sandboxBrowserPrompt = () =>
    ctx.mode === "agent"
      ? getSandboxBrowserGuidance(ctx.sandboxManager.getSandboxInfo?.()).trim()
      : "";
  let cloudNetworkSection = await cloudNetworkPrompt();
  let runtimePromptTokens = safeCountTokens(cloudNetworkSection);
  const historyEligible =
    !recoveredContext &&
    isCacheStableHistoryRoute(historyRoute) &&
    isReplayableTextHistory(initialSerializedMessages);
  const historyDecision = historyEligible
    ? await getPostHogBooleanFlagDecisionForUser(MODEL_HISTORY_FLAG, ctx.userId)
    : null;
  let historyEnabled = historyEligible && historyDecision === true;
  const firstAttempt = !state.cacheHistoryTelemetry;
  const telemetryRunId =
    state.cacheHistoryTelemetry?.runId ??
    ctx.usageTracker.usageSettlementId ??
    randomUUID();
  const historyTelemetry = (state.cacheHistoryTelemetry ??= {
    runId: telemetryRunId,
    eligible: historyEligible,
    assignment: !historyEligible
      ? "ineligible"
      : historyDecision === null
        ? "unavailable"
        : historyDecision
          ? "treatment"
          : "control",
    model: historyRoute,
    startedAt: Date.now(),
    sampled: historyEligible && sampleCacheHistoryStart(telemetryRunId),
    attempts: 0,
    exposures: 0,
    restores: 0,
    load: "not_attempted",
    save: "not_attempted",
  });
  historyTelemetry.attempts++;
  // One sampled start per eligible request, independent of treatment assignment.
  // Retries and tool steps never emit another start. Terminal events remain unsampled.
  if (firstAttempt && historyTelemetry.sampled)
    phLogger.event("cache_history_run_started", {
      userId: ctx.userId,
      chat_id: ctx.chatId,
      trigger_run_id: ctx.triggerRunId,
      mode: ctx.mode,
      ...cacheHistoryProperties(historyTelemetry),
    });
  const historyReplay = new ModelHistoryReplay();
  let historyRevision: number | undefined;
  let sourceModelMessages: ModelMessage[] = [];
  let frozenSystemPrompt = ctx.currentSystemPrompt + cloudNetworkSection;
  // All non-date prompt changes (including authorization/customization) invalidate replay.
  let historyIdentity = "";
  let sourceResponseCursor = 0;
  let historyRestored = false;
  let loadingHistory = false;
  if (historyEnabled) {
    try {
      const schemas = await Promise.all(
        Object.entries(ctx.tools).map(async ([name, tool]) => ({
          name,
          description: tool.description,
          schema: await asSchema(tool.inputSchema).jsonSchema,
          type: tool.type,
          strict: tool.strict,
          inputExamples: tool.inputExamples,
          providerOptions: tool.providerOptions,
        })),
      );
      historyIdentity = historyDigest({
        version: 1,
        model: historyRoute,
        ...(initialModelInfo.modelName === GROK_4_6_BEDROCK_MODEL_KEY && {
          explicitCache: true,
        }),
        mode: ctx.mode,
        subscription: ctx.subscription,
        authorization: hasPlatformAnnotationContext(),
        notesEnabled: ctx.noteInjectionOpts.shouldIncludeNotes,
        system: (ctx.currentSystemPrompt + cloudNetworkSection).replace(
          /^The current date is .+$/m,
          "The current date is <session-date>.",
        ),
        tools: schemas,
      });
      sourceModelMessages = await convertToModelMessagesWithSteers(
        state.sourceUiMessages ?? state.finalMessages,
        { tools: promptSerializationTools },
      );
      loadingHistory = true;
      const stored = await loadModelHistory(ctx.chatId, ctx.userId);
      loadingHistory = false;
      historyRevision = stored?.revision;
      const snapshot = parseModelHistory(stored?.payload ?? null);
      const restored = restoreModelHistory(
        snapshot,
        historyIdentity,
        sourceModelMessages,
        initialSerializedMessages,
      );
      historyTelemetry.load = !stored?.payload
        ? "missing"
        : !snapshot
          ? "invalid"
          : restored
            ? "restored"
            : "invalidated";
      if (restored && snapshot) {
        historyTelemetry.restores++;
        historyRestored = true;
        initialSerializedMessages = restored;
        frozenSystemPrompt = snapshot.system;
        trustedHistoryPrefix = structuredClone(snapshot.messages);
        if (snapshot.system !== ctx.currentSystemPrompt + cloudNetworkSection) {
          const date = ctx.currentSystemPrompt.match(
            /^The current date is .+$/m,
          )?.[0];
          initialSerializedMessages = historyReplay.append(
            initialSerializedMessages,
            "date",
            date,
          );
        }
      }
      if (restored) {
        // A resumed prefix may contain stale notes, including notes since deleted.
        // Fresh histories already receive notes from their caller.
        initialSerializedMessages = historyReplay.append(
          initialSerializedMessages,
          "notes",
          await getAppendedNotesUpdate([], ctx.noteInjectionOpts, true),
        );
      }
    } catch (error) {
      // Missing deployment/schema/storage is a control fallback, not a chat failure.
      if (loadingHistory)
        historyTelemetry.load =
          error instanceof ModelHistoryTimeoutError ? "timeout" : "error";
      historyTelemetry.fallback = "initialization";
      historyEnabled = false;
    }
  }
  let lastHistoryRequest: ModelMessage[] | undefined;
  const compactionPolicy = (state.compactionPolicy ??=
    new CompactionModelPolicy({
      userId: ctx.userId,
      runId: telemetryRunId,
      chatId: ctx.chatId,
      mode: ctx.mode,
      subscription: ctx.subscription,
      baselineModel: modelName,
      selectedModel: ctx.selectedModelOverride,
      platformAuthorized: ctx.platformAuthorized,
      agentContextPolicy: contextPolicy,
      onDiscardedUsage: (usage) =>
        ctx.summarizationTracker.recordSummarizationUsage(
          usage,
          ctx.usageTracker,
        ),
    }));
  let lastHistoryResponseCursor = 0;
  let pendingHistorySave:
    | {
        sourceBase: ModelMessage[];
        sourceResponseCursor: number;
        lastHistoryRequest: ModelMessage[];
        lastHistoryResponseCursor: number;
        responseMessages: ModelMessage[];
      }
    | undefined;
  let historyExposed = false;
  const exposeHistory = () => {
    if (historyExposed || !historyEnabled) return;
    historyExposed = true;
    historyTelemetry.exposures++;
    phLogger.event("cache_stable_history_exposed", {
      userId: ctx.userId,
      chat_id: ctx.chatId,
      mode: ctx.mode,
      model: historyRoute,
      variant: "v1",
      replay_restored: historyRestored,
      trigger_run_id: ctx.triggerRunId,
      ...cacheHistoryProperties(historyTelemetry),
    });
  };
  const requestSystemPrompt = (name: string) =>
    buildSystemPrompt(
      historyEnabled
        ? frozenSystemPrompt
        : ctx.currentSystemPrompt + cloudNetworkSection,
      name,
      ctx.trackedProvider.languageModel(name).modelId,
    );
  const initialProviderOptions = getStepProviderOptions(
    initialModelInfo.modelName,
  );
  const initialModelMessages = await prepareProviderMessages(
    initialSerializedMessages,
    initialModelInfo.modelName,
    false, // prepareStep must get a chance to compact before enforcing the budget.
  );
  const saveProviderRecoveryContext = (
    messages: ModelMessage[],
    raw: ModelMessage[],
  ) => {
    if (ctx.mode !== "agent") return;
    state.providerRecoveryContext = {
      source: [
        ...initialSourceDigests,
        ...providerRecoverySourceDigests(
          raw.slice(initialModelMessages.length),
        ),
      ],
      messages,
    };
  };
  const initialSystemPrompt = requestSystemPrompt(initialModelInfo.modelName);
  recordProviderRequestDiagnostics({
    modelName: initialModelInfo.modelName,
    requestedSlug: initialModelInfo.requestedSlug,
    stepIndex: generationStepOffset,
    source: "initial",
    messages: initialModelMessages,
    rawMessages: initialModelMessages,
    rollingMessages: initialModelMessages,
    providerOptions: initialProviderOptions,
    activeTools: initialActiveTools,
    system: initialSystemPrompt,
    handoffNoteIds: [],
  });

  const refundProviderContentBlockedIfSettled =
    createProviderContentBlockedRefundLifecycle({
      hasUsage: () => ctx.usageTracker.hasUsage,
      refund: () => ctx.usageRefundTracker.refund(),
    });

  const projectHandoffNotes = createBrowserHandoffNoteProjector();
  // A stopped run leaves new steers unread so the client can queue them.
  const readSteers = async (steps: unknown) => {
    const inbox = ctx.steerInbox;
    if (!inbox) return [];
    if (!abortSignal.aborted) {
      const claimed = await inbox.claim();
      const lastStep = Array.isArray(steps) ? steps.at(-1) : undefined;
      const afterToolCallId = (
        lastStep as { toolCalls?: Array<{ toolCallId?: string }> } | undefined
      )?.toolCalls?.at(-1)?.toolCallId;
      for (const steer of claimed) {
        ctx.summarizationTracker.recordSteer(steer, afterToolCallId);
        try {
          ctx.writer.write(createAgentSteerPart(steer));
        } catch {
          // The saved response still shows the steer if the live stream is gone.
        }
      }
    }
    return inbox.delivered();
  };
  let preparedRuntimeCheckpoint = false;
  let preparedLimitWrapUp = false;
  let preparedFinalReport = false;
  // The finish phase of the step in flight, for its stop and attribution.
  let dispatchedBudgetFinish:
    | { phase: AgentBudgetFinishPhase; reason: AgentBudgetFinishReason }
    | undefined;
  let completedUsageBudgetFinish = false;
  const budgetFinishEnabled =
    ctx.mode === "agent" &&
    ctx.limitWrapUp !== undefined &&
    ctx.budgetFinish !== undefined;
  return streamText({
    // Step results outlive prompt compaction. Do not retain another serialized
    // copy of every provider request; response messages still drive persistence.
    experimental_include: { requestBody: false },
    model: getNamespacedLanguageModel(
      initialModelInfo.languageModel,
      generationStepOffset,
    ),
    maxOutputTokens,
    system: initialSystemPrompt,
    messages: initialModelMessages,
    tools: ctx.tools,
    activeTools: initialActiveTools,
    abortSignal,
    providerOptions: initialProviderOptions,
    experimental_onStepStart: ({ model }) => {
      if (ctx.budgetFinish) state.budgetStepFinish = undefined;
      if (preparedRuntimeCheckpoint && !abortSignal.aborted) {
        ctx.runtimeCheckpoint?.recordExposure();
        preparedRuntimeCheckpoint = false;
      }
      if (preparedLimitWrapUp && !abortSignal.aborted) {
        ctx.limitWrapUp?.recordExposure();
        preparedLimitWrapUp = false;
      }
      dispatchedBudgetFinish = undefined;
      if (preparedBudgetFinish && !abortSignal.aborted) {
        const { phase, reason } = preparedBudgetFinish;
        preparedBudgetFinish = undefined;
        dispatchedBudgetFinish = { phase, reason };
        if (state.budgetFinishReason === undefined) {
          state.budgetFinishReason = reason;
          // Optional telemetry must not affect model execution.
          try {
            ctx.budgetFinish?.onExposed({ phase, reason });
          } catch {
            /* best effort */
          }
        }
      }
      if (!abortSignal.aborted && preparedToolCycleRecovery) {
        const recovery = preparedToolCycleRecovery;
        preparedToolCycleRecovery = undefined;
        state.pendingToolCycleRecovery = undefined;
        state.toolCycleRecoveryCount++;
        reportGuardrail(
          {
            reason: "repeated_tool_result_cycle",
            action: "nudge",
            tool_names: recovery.toolNames,
            repeat_count: recovery.repeatCount,
            cycle_length: recovery.cycleLength,
          },
          // These actual exposures are already bounded to two per run.
          { deduplicate: false },
        );
      }
      if (!abortSignal.aborted && preparedToolFailureRecovery) {
        const notice = preparedToolFailureRecovery;
        preparedToolFailureRecovery = undefined;
        state.toolFailureRecovery.recordExposure(notice);
        reportGuardrail(
          {
            reason: "repeated_tool_failure",
            action: "nudge",
            tool_names: [notice.toolName],
            repeat_count: notice.failureCount,
          },
          // Bounded by MAX_TOOL_FAILURE_NOTICES actual exposures per request.
          { deduplicate: false },
        );
      }
      if (!abortSignal.aborted && preparedRepeatedToolOutputRecovery) {
        const notice = preparedRepeatedToolOutputRecovery;
        preparedRepeatedToolOutputRecovery = undefined;
        state.repeatedToolOutputRecovery.recordExposure(notice);
        reportGuardrail(
          {
            reason: "repeated_tool_output",
            action: "nudge",
            tool_names: [notice.toolName],
            repeat_count: notice.repeatCount,
          },
          // Bounded by MAX_REPEATED_TOOL_OUTPUT_NOTICES actual exposures per request.
          { deduplicate: false },
        );
      }
      if (
        !abortSignal.aborted &&
        !state.agentContextBudgetExposed &&
        contextFlag !== undefined &&
        ctx.mode === "agent" &&
        (ctx.agentModelContextVariant !== undefined ||
          (ctx.agentModelContextEnabled &&
            activeContextBudget >
              getMaxTokensForSubscription(ctx.subscription)))
      ) {
        state.agentContextBudgetExposed = true;
        phLogger.event("agent_model_context_exposed", {
          userId: ctx.userId,
          chat_id: ctx.chatId,
          run_id: ctx.triggerRunId,
          flag_key: contextFlag,
          ...(ctx.agentModelContextVariant && {
            experiment_variant: ctx.agentModelContextVariant,
            [`$feature/${contextFlag}`]: ctx.agentModelContextVariant,
          }),
          model: model.modelId,
          context_max_tokens: activeContextBudget,
          compaction_threshold_tokens: summarizationThreshold,
          subscription_tier: ctx.subscription,
          selected_model: ctx.selectedModelOverride,
          $process_person_profile: false,
        });
      }
      if (!abortSignal.aborted && !countMaxAdapterCalls)
        ctx.usageTracker.recordModelCall?.();
      exposeHistory();
      reportMemoryActivity({ operation: "provider_stream" });
      ctx.onModelStreamStart?.();
      if (!abortSignal.aborted && !countMaxAdapterCalls)
        ctx.onProviderRequestStart?.(model.modelId);
    },
    experimental_onToolCallStart: (event) => {
      // Forward only a closed family, never the SDK tool call or messages.
      const toolStartFamily = ctx.onMemoryActivity
        ? getAgentToolStartFamily(event)
        : undefined;
      reportMemoryActivity({
        operation: "tool_execution",
        ...(toolStartFamily && { toolStartFamily }),
      });
      ctx.onModelStreamFinish?.();
    },

    prepareStep: async ({ steps, messages, stepNumber }) => {
      contextBudgetDecision = CONTEXT_BUDGET_DECISION_NOT_EVALUATED;
      contextBudgetStepIndex = undefined;
      preparedFinalReport = false;
      preparedBudgetFinish = undefined;
      finishReserve = undefined;
      budgetFinishNotice = undefined;
      lateParentGateNotice = undefined;
      reportMemoryActivity({ operation: "prepare_step" });
      await ctx.waitForBrowserHandoff?.(abortSignal);
      // Keep admission outside preparation recovery: an exhausted shared ledger
      // must never fall back to an unchecked provider request.
      await ctx.checkBudgetBeforeStep?.();
      const localGenerationStepIndex =
        Number.isInteger(stepNumber) && stepNumber >= 0
          ? stepNumber
          : steps.length;
      const generationStepIndex =
        generationStepOffset + localGenerationStepIndex;
      // Pin vision before pricing the first request that needs it.
      const lastStep = Array.isArray(steps) ? steps.at(-1) : undefined;
      const toolResults =
        (lastStep && (lastStep as { toolResults?: unknown[] }).toolResults) ||
        [];
      if (
        !ctx.auxiliaryVisionEnabled &&
        toolResultsContainImageViewResult(toolResults)
      ) {
        streamHasImageViewResults = true;
        pinMaxVisionRoute();
      }
      const forecastCost =
        budgetFinishEnabled && ctx.budgetMonitor && !abortSignal.aborted
          ? (await readRunCosts()).currentCostDollars
          : undefined;
      // Near a step or usage stop, the wrap-up joins the private notes below.
      // It stays where it first appeared, so the model keeps seeing it and later
      // requests reuse the provider's cached prompt prefix.
      limitWrapUpNotice =
        ctx.mode === "agent" && !abortSignal.aborted
          ? ctx.limitWrapUp?.prepare({
              completedSteps: generationStepIndex,
              maxSteps: configuredMaxSteps,
              budget: ctx.budgetMonitor?.getStopHeadroom(forecastCost),
              phaseGuided: budgetFinishEnabled,
            })
          : undefined;
      preparedLimitWrapUp = limitWrapUpNotice !== undefined;
      // Last billed input excludes newly returned tool output. Only
      // price the new suffix here, never tokenize the whole history.
      const finishInputTokens =
        forecastCost === undefined
          ? 0
          : Math.max(state.lastStepInputTokens, state.ctxUsage.usedTokens) +
            (steps.length && messages.at(-1)?.role === "tool"
              ? estimateSummaryInputTokens(messages.slice(-2) as ModelMessage[])
              : 0);
      // Decide before taking the runtime checkpoint, which asks the model to
      // keep working. A blocked parent gate below cancels the decision.
      const forecastFinish = (
        inputTokens: number,
        cost: number | undefined,
        modelName?: string,
      ) =>
        budgetFinishEnabled && !abortSignal.aborted
          ? decideBudgetFinish({
              latchedReason: state.budgetFinishReason,
              deliveryAvailable:
                Object.hasOwn(ctx.tools, BUDGET_FINISH_DELIVERY_TOOL) &&
                (!initialActiveTools ||
                  initialActiveTools.includes(BUDGET_FINISH_DELIVERY_TOOL)),
              completedSteps: generationStepIndex,
              maxSteps: configuredMaxSteps,
              usage: getBudgetFinishUsage(
                ctx.budgetMonitor,
                {
                  modelName:
                    modelName ?? getEffectiveModelName(generationStepIndex),
                  inputTokens,
                },
                cost,
              ),
            })
          : undefined;
      let budgetFinishDecision = forecastFinish(
        finishInputTokens,
        forecastCost,
      );
      // Read alongside the notes and steers, but only once the gates above pass.
      // The await below still reports a failure; the empty handler covers a
      // notes failure that leaves this step before reaching it.
      const cloudNetworkRead = cloudNetworkPrompt();
      cloudNetworkRead.catch(() => undefined);
      // Saved handoff notes can change the user's instructions. If the read
      // fails, retry/fail this step rather than act with silently missing context.
      // Steers are user messages too, replayed at the step where they were read.
      const handoffNotes = [
        ...((await ctx.getBrowserHandoffNotes?.()) ?? []),
        ...(await readSteers(steps)),
        ...limitWrapUpNotes(),
      ];
      const withHandoffNotes = (
        messages: ModelMessage[],
        compactedPrefixLength?: number,
      ): ModelMessage[] =>
        projectHandoffNotes(messages, handoffNotes, compactedPrefixLength);
      if (handoffNotes.length && historyEnabled) {
        historyEnabled = false;
        historyReplay.reset();
      }
      const nextCloudNetwork = await cloudNetworkRead;
      if (nextCloudNetwork !== cloudNetworkSection && historyEnabled) {
        historyEnabled = false;
        historyReplay.reset();
      }
      cloudNetworkSection = nextCloudNetwork;
      runtimePromptTokens = safeCountTokens(cloudNetworkSection);
      // Deliver dynamic sandbox browser guidance (e.g. v12/v13 once E2B boots)
      // and extended browser details (when browser automation is active) as
      // independent anchored user messages instead of mutating the system
      // prompt, so Step 0 -> Step 1 keeps its KV prompt cache prefix intact.
      const browserGuidance = sandboxBrowserPrompt();
      const extendedBrowserGuidance =
        ctx.mode === "agent" && messagesNeedExtendedBrowserGuidance(messages)
          ? AGENT_BROWSER_EXTENDED_GUIDANCE
          : "";
      const insertAnchoredGuidance = (
        input: ModelMessage[],
        anchor: { messageCount: number; text: string },
      ): ModelMessage[] => {
        let index = Math.min(anchor.messageCount, input.length);
        // A new handoff note can move an earlier steer past this anchor.
        // Keep the result batch together without moving the saved anchor.
        while (input[index]?.role === "tool") index++;
        return [
          ...input.slice(0, index),
          { role: "user", content: anchor.text },
          ...input.slice(index),
        ];
      };
      const withBrowserGuidance = (input: ModelMessage[]): ModelMessage[] => {
        let result = input;
        if (!extendedBrowserGuidance) {
          extendedBrowserGuidanceAnchor = undefined;
        } else {
          if (
            !extendedBrowserGuidanceAnchor ||
            extendedBrowserGuidanceAnchor.text !== extendedBrowserGuidance
          ) {
            extendedBrowserGuidanceAnchor = {
              messageCount: result.length,
              text: extendedBrowserGuidance,
            };
          }
          result = insertAnchoredGuidance(
            result,
            extendedBrowserGuidanceAnchor,
          );
        }
        if (!browserGuidance) {
          browserGuidanceAnchor = undefined;
          return result;
        }
        if (
          !browserGuidanceAnchor ||
          browserGuidanceAnchor.text !== browserGuidance
        ) {
          browserGuidanceAnchor = {
            messageCount: result.length,
            text: browserGuidance,
          };
        }
        return insertAnchoredGuidance(result, browserGuidanceAnchor);
      };
      // The runtime checkpoint asks the model to keep working, so it never
      // joins an active wrap-up. Append it as a trailing user message rather
      // than mutating the system prompt so prefix caching stays intact, and
      // keep it out of historyReplay commits and saved replay snapshots.
      let checkpointNotice =
        ctx.mode === "agent" &&
        !abortSignal.aborted &&
        !limitWrapUpNotice &&
        !budgetFinishDecision
          ? ctx.runtimeCheckpoint?.takeNotice()?.trim()
          : undefined;
      preparedRuntimeCheckpoint = false;
      const withRuntimeCheckpoint = (
        messages: ModelMessage[],
      ): ModelMessage[] => [
        ...messages,
        ...(checkpointNotice
          ? [{ role: "user" as const, content: checkpointNotice }]
          : []),
        ...(budgetFinishNotice
          ? [{ role: "user" as const, content: budgetFinishNotice }]
          : []),
        ...(lateParentGateNotice
          ? [{ role: "user" as const, content: lateParentGateNotice }]
          : []),
      ];
      preparedToolCycleRecovery = undefined;
      preparedToolFailureRecovery = undefined;
      preparedRepeatedToolOutputRecovery = undefined;
      contextBudgetStepIndex = generationStepIndex;
      const rawModelMessages = messages as ModelMessage[];
      if (
        historyEnabled &&
        (getEffectiveModelInfo(generationStepIndex).languageModel.modelId !==
          historyRoute ||
          !isReplayableTextHistory(rawModelMessages))
      ) {
        historyTelemetry.fallback = "route_or_content";
        historyEnabled = false;
        historyReplay.reset();
      }
      const projectedModelMessages = historyEnabled
        ? historyReplay.project(rawModelMessages)
        : buildRollingModelMessages(rawModelMessages, rollingContextCheckpoint);
      let rollingModelMessages = projectedModelMessages;
      // Anchor private notes before image elision changes prior tool messages.
      rollingModelMessages = withHandoffNotes(rollingModelMessages);
      if (!historyEnabled)
        rollingModelMessages = limitModelImageToolResults(
          rollingModelMessages as Array<Record<string, unknown>>,
          undefined,
          modelPruneCheckpoint,
        ).messages as ModelMessage[];
      const forceFinishStep =
        budgetFinishDecision !== undefined ||
        generationStepIndex >= configuredMaxSteps ||
        (limitWrapUpNotice !== undefined &&
          generationStepIndex + 1 >= configuredMaxSteps);
      let parentGate = await resolveParentGate(toolResults, {
        includeDeferred: forceFinishStep,
      });
      // A blocked parent must still call wait_for_agents; finish afterwards.
      if (parentGate.blocked) budgetFinishDecision = undefined;
      if (budgetFinishDecision)
        pauseIfUnaffordable(budgetFinishDecision.maxOutputTokens);
      // A late transition to delivery must respect the same exclusions even
      // when ordinary preparation fails and falls back to the initial tools.
      const loopRecovery = getDoomLoopRecovery(steps, steps.length);
      const prepareStepNotices = async (
        input: ModelMessage[],
        modelName: string,
      ) => {
        // Ordinary work had no reserve to reprice. Recheck after handoff,
        // compaction and vision costs, before choosing a notice or tools.
        if (
          !budgetFinishDecision &&
          forecastCost !== undefined &&
          !parentGate.blocked &&
          !abortSignal.aborted
        ) {
          const cost = (await readRunCosts()).currentCostDollars;
          const inputTokens = compactionAttempts.pendingVerdict
            ? estimateSummaryInputTokens(input) +
              ctx.systemPromptTokens +
              runtimePromptTokens
            : finishInputTokens;
          budgetFinishDecision = forecastFinish(inputTokens, cost, modelName);
        }
        if (budgetFinishDecision && parentGate.hasDeferredPending) {
          budgetFinishDecision = undefined;
          checkpointNotice = undefined;
          state.finishingDeferredSubagents = true;
          stepHasDeferredSubagents = false;
          if (parentGate.completionState) {
            ctx.subagentCompletionGate?.onBlocked?.(parentGate.completionState);
          }
          parentGate = {
            ...parentGate,
            blocked: true,
            hasDeferredPending: false,
            reminder: parentGateReminder,
            toolChoice: { type: "tool", toolName: "wait_for_agents" },
          };
          lateParentGateNotice = parentGateReminder;
        }
        if (budgetFinishDecision) {
          if (
            budgetFinishDecision.phase === "delivery" &&
            loopRecovery.excludedTools?.has(BUDGET_FINISH_DELIVERY_TOOL)
          ) {
            budgetFinishDecision = { ...budgetFinishDecision, phase: "final" };
          }
          checkpointNotice = undefined;
          preparedBudgetFinish = budgetFinishDecision;
          budgetFinishNotice = formatBudgetFinishNotice(budgetFinishDecision);
          if (ctx.budgetMonitor) {
            finishReserve = {
              decision: budgetFinishDecision,
              inputTokens: finishInputTokens,
            };
          }
        }
        // Replay commits the unannotated prefix before appending this notice.
        return historyEnabled ? input : withRuntimeCheckpoint(input);
      };
      const finishCallSettings = () => {
        // A blocked parent keeps its mandatory wait. Preserve the existing
        // last-step report rule for runs outside the budget treatment.
        const toolChoice =
          parentGate.toolChoice ??
          (budgetFinishDecision
            ? budgetFinishDecision.phase === "final"
              ? ("none" as const)
              : undefined
            : limitWrapUpNotice !== undefined &&
                generationStepIndex + 1 >= configuredMaxSteps
              ? ("none" as const)
              : undefined);
        preparedFinalReport =
          toolChoice === "none" && budgetFinishDecision?.reason !== "usage";
        preparedRuntimeCheckpoint = Boolean(checkpointNotice);
        return {
          ...(toolChoice ? { toolChoice } : {}),
          ...(budgetFinishDecision
            ? { maxOutputTokens: budgetFinishDecision.maxOutputTokens }
            : {}),
        };
      };
      // Without tools the SDK cannot execute a call even if a provider
      // ignores toolChoice "none"; stopWhen also ends the loop after it.
      const resolveStepActiveTools = (
        activeTools: Array<keyof typeof ctx.tools> | undefined,
      ): Array<keyof typeof ctx.tools> | undefined => {
        if (budgetFinishDecision)
          return budgetFinishActiveTools(
            budgetFinishDecision.phase,
            activeTools,
            Object.keys(ctx.tools),
          );
        if (!parentGate.blocked || !activeTools) return activeTools;
        return activeTools.includes("wait_for_agents")
          ? activeTools
          : [...activeTools, "wait_for_agents"];
      };
      try {
        const pruneResult = historyEnabled
          ? { prunedCount: 0, messages: state.finalMessages }
          : pruneToolOutputs(state.finalMessages);
        if (pruneResult.prunedCount > 0) {
          state.transcriptSourceMessages ??= state.finalMessages;
          state.finalMessages = pruneResult.messages;
          if (ctx.mode === "agent") {
            const previousSourceDigests = initialSourceDigests;
            initialSourceDigests = providerRecoverySourceDigests(
              await convertToModelMessagesWithSteers(state.finalMessages, {
                tools: promptSerializationTools,
              }),
            );
            const checkpoint = state.providerRecoveryContext;
            // Pruning changes canonical output representation, not the work
            // already summarized. Rebase only that verified source prefix;
            // the checkpoint may also cover later SDK responses from this run.
            const coveredPrefix = Math.min(
              previousSourceDigests.length,
              checkpoint?.source.length ?? 0,
            );
            if (
              checkpoint &&
              coveredPrefix > 0 &&
              previousSourceDigests.length === initialSourceDigests.length &&
              checkpoint.source
                .slice(0, coveredPrefix)
                .every(
                  (digest, index) => digest === previousSourceDigests[index],
                )
            ) {
              checkpoint.source = [
                ...initialSourceDigests.slice(0, coveredPrefix),
                ...checkpoint.source.slice(coveredPrefix),
              ];
            }
          }
        }

        const effectiveModelInfo = getEffectiveModelInfo(generationStepIndex);

        // Compaction checkpoints are replayed by later steps and replacement
        // streams. Add recovery guidance to this provider request only.
        const withRecoveryNudge = (messages: ModelMessage[]): ModelMessage[] =>
          !loopRecovery.nudge
            ? messages
            : historyEnabled
              ? historyReplay.append(messages, "recovery", loopRecovery.nudge)
              : [...messages, { role: "user", content: loopRecovery.nudge }];
        const prepareMessagesWithRuntimeCheckpoint = async (
          baseMessages: ModelMessage[],
          modelName: string,
          options?: {
            commitHistory?: boolean;
            updateResponseCursor?: boolean;
          },
        ): Promise<ModelMessage[]> => {
          const committedMessages = await prepareProviderMessages(
            baseMessages,
            modelName,
            true,
            prepareStepNotices,
          );
          if (historyEnabled) {
            if (options?.commitHistory) {
              // prepareProviderMessages just cloned `committedMessages` into
              // `trustedHistoryPrefix`; reuse that isolated snapshot across
              // replay checkpointing and save tracking instead of cloning twice more.
              historyReplay.commit(
                trustedHistoryPrefix,
                rawModelMessages.length,
                { clone: false },
              );
              lastHistoryRequest = trustedHistoryPrefix;
              if (options.updateResponseCursor) {
                lastHistoryResponseCursor =
                  rawModelMessages.length - initialModelMessages.length;
              }
            }
            return withRuntimeCheckpoint(committedMessages);
          }
          return committedMessages;
        };
        const providerPromptPressure = getProviderPromptPressure(
          rollingModelMessages,
          {
            mode: ctx.mode,
          },
        );
        const buildCacheAlignedPrefix = ():
          CacheAlignedCompactionPrefix | undefined => {
          if (
            steps.length === 0 ||
            !lastSentCachePrefix ||
            !isDeepSeekFlashRoute(lastSentCachePrefix.modelName) ||
            providerPromptPressure?.reason === "provider_request_rejected" ||
            rawModelMessages.length < lastSentCachePrefix.rawMessageCount ||
            (!ctx.auxiliaryVisionEnabled &&
              toolResultsContainImageViewResult(toolResults))
          ) {
            return undefined;
          }
          const trailingRawMessages = rawModelMessages.slice(
            lastSentCachePrefix.rawMessageCount,
          );
          if (
            getProviderRequestMediaCounts(trailingRawMessages).image_parts > 0
          ) {
            return undefined;
          }
          const sanitizedTrailing = filterEmptyAssistantMessages(
            providerPdfAttachmentsDisabled
              ? omitPdfFilePartsFromModelMessages(trailingRawMessages)
              : trailingRawMessages,
          ).map((message) => sanitizeToolResultAuthorization(message));
          const annotatedTrailing = providerPdfAttachmentsDisabled
            ? sanitizedTrailing
            : attachResponseFileAnnotations({
                sentMessages: lastSentCachePrefix.messages,
                trailingMessages: sanitizedTrailing,
                responseAnnotations: lastSentCachePrefix.fileAnnotations,
              });
          const pendingNoteMessages: ModelMessage[] = handoffNotes
            .filter((note) => !lastSentCachePrefix!.handoffNoteIds.has(note.id))
            .map((note) => ({ role: "user", content: note.text }));
          const prefixTools = (() => {
            if (!lastSentCachePrefix!.activeTools) return ctx.tools;
            const activeSet = new Set<string>(
              lastSentCachePrefix!.activeTools.map(String),
            );
            const filtered = Object.fromEntries(
              Object.entries(ctx.tools).filter(([name]) => activeSet.has(name)),
            );
            return Object.keys(filtered).length > 0 ? filtered : undefined;
          })();
          return {
            systemPrompt: lastSentCachePrefix.systemPrompt,
            messages: [
              ...lastSentCachePrefix.messages,
              ...annotatedTrailing,
              ...pendingNoteMessages,
            ],
            tools: prefixTools,
            providerOptions: lastSentCachePrefix.providerOptions,
          };
        };
        const hasExistingSummary = () =>
          ctx.summarizationTracker.hasSummarized ||
          state.finalMessages.some((message) =>
            message.parts.some(
              (part) =>
                part.type === "text" && part.text.includes("<context_summary>"),
            ),
          );
        const hasUnsafePreparedMedia = (messages: ModelMessage[]) => {
          const counts = getProviderRequestMediaCounts(messages);
          return (
            counts.image_parts > 0 ||
            counts.pdf_file_parts > 0 ||
            counts.other_file_parts > 0
          );
        };
        const preparedBoundary = (): PreparedCompactionBoundary => ({
          route: effectiveModelInfo.modelName,
          checkpoint: rollingContextCheckpoint,
          historyEnabled,
          projection: projectedModelMessages,
        });
        /**
         * Hermes-style preparation: near the paid 480K threshold, while a warm
         * DeepSeek Flash tool continuation proceeds, summarize the exact cached
         * prefix once per compaction cycle. Nothing here changes the request.
         */
        const prepareRollingCompaction = async () => {
          const usage = lastSentCachePrefix?.usage;
          const cycle = ctx.summarizationTracker.summarizationCount;
          if (
            ctx.mode !== "agent" ||
            contextPolicy !== "paid_480k" ||
            state.preparedCompaction ||
            state.preparedCompactionCycle === cycle ||
            !canSummarizeAgain() ||
            abortSignal.aborted ||
            limitWrapUpNotice !== undefined ||
            budgetFinishDecision !== undefined ||
            providerPromptPressure !== null ||
            steps.length === 0 ||
            toolResults.length === 0 ||
            !isDeepSeekFlashLogicalModelKey(effectiveModelInfo.modelName) ||
            !lastSentCachePrefix ||
            !isDeepSeekFlashLogicalModelKey(lastSentCachePrefix.modelName) ||
            !lastSentCachePrefix.providerOptions ||
            !usage
          )
            return;

          const rollingTokens =
            contextBudgetDecision.source === "rolling_check"
              ? contextBudgetDecision.inputTokens
              : 0;
          if (
            !isPreparedCompactionWindow({
              inputTokens: usage.inputTokens,
              rollingTokens,
              cacheReadTokens: usage.cacheReadTokens,
              thresholdTokens: summarizationThreshold,
            })
          )
            return;

          // Claim this cycle before the first await, including across retries.
          state.preparedCompactionCycle = cycle;
          if (
            !(await isPreparedCompactionEnabled(
              ctx.userId,
              ctx.subscription,
            )) ||
            abortSignal.aborted
          )
            return;
          const prefix = buildCacheAlignedPrefix();
          if (
            !prefix ||
            hasUnsafePreparedMedia(prefix.messages) ||
            hasUnsafePreparedMedia(projectedModelMessages) ||
            estimateSummaryInputTokens(prefix.messages) >
              MAX_CONTEXT_SUMMARY_INPUT_TOKENS ||
            !isDeepSeekFlashLogicalModelKey(
              (await compactionPolicy.resolve()).model,
            )
          )
            return;
          if (abortSignal.aborted) return;
          const summaryExists = hasExistingSummary();
          const generate: GeneratePreparedSummary = (
            signal,
            onDiscardedUsage,
            promptVariant,
          ) => {
            reportPreparedCompactionStart(
              ctx.userId,
              telemetryRunId,
              promptVariant,
            );
            if (promptVariant) {
              exposePreparedPrompt(ctx.userId, promptVariant, telemetryRunId);
            }
            return generatePreparedRollingSummary({
              prefix,
              warmProvider: usage.warmProvider,
              mode: ctx.mode,
              hasExistingSummary: summaryExists,
              abortSignal: signal,
              onDiscardedUsage,
              ...(promptVariant && { promptVariant }),
            });
          };
          if (
            !(await reservePreparedCompactionOpportunity(
              ctx.userId,
              abortSignal,
            )) ||
            abortSignal.aborted
          )
            return;
          const promptVariant = await getPreparedPromptVariant(
            ctx.userId,
            ctx.subscription,
          ).catch(() => undefined);
          if (abortSignal.aborted) return;
          const opportunity = PreparedRollingCompaction.start({
            cycle,
            boundary: preparedBoundary(),
            parentSignal: abortSignal,
            report: (receipt) =>
              reportPreparedCompaction({
                userId: ctx.userId,
                runId: telemetryRunId,
                ...receipt,
              }),
            promptVariant,
            generate,
          });
          if (!opportunity) return;
          state.preparedCompaction = ownedPreparedCompaction = opportunity;
        };
        const shouldCheckDurableSummary =
          ctx.summarizationTracker.summarizationCount === 0 &&
          steps.length === 0;
        // The ordinary send prunes old tool outputs from the rolling history.
        // Compute that projection once per source so the rolling estimate
        // measures what is actually sent and the batch checkpoint advances
        // once. Successful compaction replaces the source and resets the
        // checkpoint, so a projection never outlives its source.
        let sendPrune:
          | { source: ModelMessage[]; messages: ModelMessage[]; count: number }
          | undefined;
        const prunedSendMessages = (): ModelMessage[] => {
          if (sendPrune?.source !== rollingModelMessages) {
            const result = pruneModelMessages(
              rollingModelMessages as Array<Record<string, unknown>>,
              undefined,
              undefined,
              modelPruneCheckpoint,
            );
            sendPrune = {
              source: rollingModelMessages,
              messages:
                result.prunedCount > 0
                  ? (result.messages as ModelMessage[])
                  : rollingModelMessages,
              count: result.prunedCount,
            };
          }
          return sendPrune.messages;
        };
        // Records the value only when a gate actually evaluates it: the
        // short-circuited rolling comparison or the startup durable check.
        const rollingCheckInputTokens = async (): Promise<number> => {
          // History replay sends its exact unpruned projection unless it
          // compacts, so only the ordinary send measures the pruned one.
          const sendMessages = historyEnabled
            ? rollingModelMessages
            : prunedSendMessages();
          // The route-aware send guard counts parsed-file annotations attached
          // to the prepared request and the memoized tool schema estimate.
          // Count both here so compaction triggers before that guard fails.
          const decisionProjection = projectOpenRouterFileAnnotationsForRequest(
            {
              messages: sendMessages,
              annotations: openRouterFileAnnotations,
              routeAwareContext,
              modelId: effectiveModelInfo.requestedSlug,
              rolling: true,
            },
          );
          const decisionMessages = routeAwareContext
            ? addOpenRouterFileAnnotationsToLastAssistantMessage(
                decisionProjection.messages,
                decisionProjection.annotations,
              )
            : sendMessages;
          const inputTokens =
            estimateSummaryInputTokens(decisionMessages) +
            ctx.systemPromptTokens +
            runtimePromptTokens +
            (routeAwareContext ? await getToolSchemaInputEstimate() : 0);
          contextBudgetDecision = { source: "rolling_check", inputTokens };
          return inputTokens;
        };
        const shouldCompactInRun =
          !shouldCheckDurableSummary &&
          (providerPromptPressure !== null ||
            state.lastStepInputTokens > summarizationThreshold ||
            (ctx.mode === "agent" &&
              (await rollingCheckInputTokens()) > summarizationThreshold));

        // Startup authority is granted only after the exact first provider
        // request has been projected. The ordinary rolling check intentionally
        // omits prepareStep additions, so a fit there is not enough to skip a
        // durable summary. Build the same non-history messages that the normal
        // prepare path will send, including browser, recovery, parent and
        // notes reminders. The one-shot runtime checkpoint is added only to
        // the estimate below, since prepareProviderMessages adds it later.
        let startupGateMessages: ModelMessage[] | undefined;
        let startupGateInputTokens: number | undefined;
        if (
          routeAwareContext &&
          shouldCheckDurableSummary &&
          !shouldCompactInRun &&
          !historyEnabled &&
          !providerPromptPressure &&
          state.lastStepInputTokens <= summarizationThreshold &&
          !budgetFinishDecision &&
          forecastCost === undefined
        ) {
          let preparedStartupMessages = (await applyPrepareStepReminders(
            withBrowserGuidance(prunedSendMessages() as ModelMessage[]),
            {
              toolResults,
              noteInjectionOpts: ctx.noteInjectionOpts,
            },
          )) as ModelMessage[];
          if (loopRecovery.nudge) {
            preparedStartupMessages = [
              ...preparedStartupMessages,
              { role: "user", content: loopRecovery.nudge },
            ];
          }
          if (parentGate.reminder) {
            preparedStartupMessages = [
              ...preparedStartupMessages,
              { role: "user", content: parentGate.reminder },
            ];
          }
          startupGateMessages = preparedStartupMessages;

          const startupGateMessagesWithCheckpoint: ModelMessage[] =
            checkpointNotice
              ? [
                  ...preparedStartupMessages,
                  { role: "user" as const, content: checkpointNotice },
                ]
              : preparedStartupMessages;
          const startupGateProjection =
            projectOpenRouterFileAnnotationsForRequest({
              messages: startupGateMessagesWithCheckpoint,
              annotations: openRouterFileAnnotations,
              routeAwareContext,
              modelId: effectiveModelInfo.requestedSlug,
              rolling: true,
            });
          const startupGateMessagesWithFiles =
            addOpenRouterFileAnnotationsToLastAssistantMessage(
              startupGateProjection.messages,
              startupGateProjection.annotations,
            );
          const startupGateAuthorizedMessages =
            preparePlatformAuthorizationForModel(
              startupGateMessagesWithFiles,
              hasPlatformAnnotationContext(),
              effectiveModelInfo.modelName,
            );
          startupGateInputTokens =
            estimateSummaryInputTokens(startupGateAuthorizedMessages) +
            safeCountTokens(
              JSON.stringify(requestSystemPrompt(effectiveModelInfo.modelName)),
            ) +
            (await getToolSchemaInputEstimate());
        }

        if (
          canSummarizeAgain() &&
          (shouldCheckDurableSummary || shouldCompactInRun)
        ) {
          if (shouldCheckDurableSummary) {
            // Same request overhead as the route-aware send guard.
            const initialPreparedInputTokens = routeAwareContext
              ? lastPreparedInputEstimate + (await getToolSchemaInputEstimate())
              : undefined;
            // The initial estimate measures the unpruned serialized history,
            // but the ordinary send prunes old tool outputs first. Gate the
            // durable summary on that projected send so a tool-heavy history
            // that fits after pruning starts without a blocking summary.
            // History replay sends its exact unpruned projection, so it keeps
            // the initial estimate and its existing gate.
            const rollingProjectedInputTokens =
              initialPreparedInputTokens !== undefined
                ? await rollingCheckInputTokens()
                : undefined;
            const projectedInputTokens =
              startupGateInputTokens ?? rollingProjectedInputTokens;
            const projectionAuthoritative =
              routeAwareContext &&
              !historyEnabled &&
              projectedInputTokens !== undefined &&
              (projectedInputTokens > summarizationThreshold ||
                (startupGateInputTokens !== undefined &&
                  startupGateInputTokens <= summarizationThreshold));
            const durablePreparedInputTokens = projectionAuthoritative
              ? projectedInputTokens
              : initialPreparedInputTokens;
            if (
              initialPreparedInputTokens !== undefined &&
              projectedInputTokens !== undefined &&
              !state.startupSummaryGateRecorded
            ) {
              state.startupSummaryGateRecorded = true;
              const projectedWithinThreshold =
                projectedInputTokens <= summarizationThreshold;
              // Token counts and bounded enums only: no message content.
              phLogger.event("agent_startup_summary_gate", {
                userId: ctx.userId,
                chat_id: ctx.chatId,
                run_id: ctx.triggerRunId,
                initial_input_tokens: initialPreparedInputTokens,
                projected_input_tokens: projectedInputTokens,
                threshold_tokens: summarizationThreshold,
                initial_reason_band: startupSummaryGateBand(
                  initialPreparedInputTokens,
                  summarizationThreshold,
                ),
                projected_reason_band: startupSummaryGateBand(
                  projectedInputTokens,
                  summarizationThreshold,
                ),
                startup_guard_input_tokens:
                  startupGateInputTokens ?? projectedInputTokens,
                pruned_tool_output_count: historyEnabled
                  ? 0
                  : (sendPrune?.count ?? 0),
                history_replay: historyEnabled,
                provider_pressure: providerPromptPressure !== null,
                projection_authoritative: projectionAuthoritative,
                // The projection alone would skip a summary the initial
                // estimate starts; it applies only when authoritative.
                gate_would_skip:
                  providerPromptPressure === null &&
                  state.lastStepInputTokens <= summarizationThreshold &&
                  initialPreparedInputTokens > summarizationThreshold &&
                  projectedWithinThreshold,
                $process_person_profile: false,
              });
            }
            if (durablePreparedInputTokens !== undefined) {
              contextBudgetDecision = {
                source: "durable_check",
                inputTokens: durablePreparedInputTokens,
              };
            }
            const result = await runSummarizationStep({
              compactionPolicy,
              messages: state.finalMessages,
              sourceUiMessages: state.sourceUiMessages,
              modelMessages: rawModelMessages,
              subscription: ctx.subscription,
              languageModel: effectiveModelInfo.languageModel,
              mode: ctx.mode,
              writer: ctx.writer,
              chatId: ctx.chatId,
              fileTokens: ctx.fileTokens,
              todos: ctx.getTodoManager().getAllTodos(),
              abortSignal: ctx.abortController.signal,
              ensureSandbox: ctx.ensureSandbox,
              systemPromptTokens: ctx.systemPromptTokens + runtimePromptTokens,
              ctxSystemTokens:
                ctx.ctxSystemTokens +
                (ctx.contextUsageOn ? runtimePromptTokens : 0),
              ctxMaxTokens: activeContextBudget,
              providerInputTokens: state.lastStepInputTokens,
              preparedInputTokens: durablePreparedInputTokens,
              preparedInputTokensAuthoritative: projectionAuthoritative,
              chatSystemPrompt: historyEnabled
                ? frozenSystemPrompt
                : ctx.currentSystemPrompt + cloudNetworkSection,
              tools: ctx.tools,
              providerOptions: getStepProviderOptions(
                effectiveModelInfo.modelName,
              ),
              transcriptMessages: state.transcriptSourceMessages,
              providerPromptPressure,
              onPhaseDuration: ctx.onStartupPhaseDuration,
              ...(generationStepIndex === 0 &&
                ctx.mode === "agent" && {
                  startupCompaction: {
                    onAttempt: ctx.onStartupCompactionAttempt,
                  },
                }),
              registerBackgroundWork: ctx.registerBackgroundWork,
            });

            if (result.summarizationAttempted) {
              compactionAttempts.record(rawModelMessages.length);
            }

            if (result.needsSummarization && result.summarizedMessages) {
              ctx.summarizationTracker.recordSummarization(
                steps.length,
                result.summarizationUsage,
                ctx.usageTracker,
              );
              if (result.contextUsage) {
                state.ctxUsage = result.contextUsage;
              }
              state.finalMessages = result.summarizedMessages;
              if (ctx.mode === "agent")
                initialSourceDigests = providerRecoverySourceDigests(
                  await convertToModelMessagesWithSteers(state.finalMessages, {
                    tools: promptSerializationTools,
                  }),
                );
              // Durable summary changed the source projection: restart replay from its checkpoint.
              historyReplay.reset();
              state.transcriptSourceMessages = undefined;
              streamHasImageViewResults =
                !ctx.auxiliaryVisionEnabled &&
                uiMessagesContainImageViewResult(result.summarizedMessages);
              routeModelName = resolveAgentModelAfterSummarization(
                routeModelName,
                ctx.mode,
                streamHasImageViewResults ||
                  uiMessagesContainImageAttachment(result.summarizedMessages),
              );
              const continuationModelInfo =
                getEffectiveModelInfo(generationStepIndex);
              const availableTools =
                await getActiveToolsForRecovery(loopRecovery);
              const providerOptions = getStepProviderOptions(
                continuationModelInfo.modelName,
              );
              const summarySerializationStartedAt = Date.now();
              let summarizedModelMessages: ModelMessage[];
              try {
                summarizedModelMessages =
                  await convertToModelMessagesWithSteers(
                    result.summarizedMessages,
                    { tools: promptSerializationTools },
                  );
              } finally {
                ctx.onStartupPhaseDuration?.(
                  "message_serialization",
                  Date.now() - summarySerializationStartedAt,
                );
              }
              state.postSummarizationContinuationActive = true;
              state.postSummarizationToolCallCount = 0;
              state.postSummarizationText = "";
              summarizedModelMessages = [
                ...summarizedModelMessages,
                {
                  role: "user",
                  content: POST_SUMMARIZATION_CONTINUATION_PROMPT,
                },
                ...(parentGate.reminder
                  ? [{ role: "user" as const, content: parentGate.reminder }]
                  : []),
              ];
              rollingContextCheckpoint = {
                baseMessages: summarizedModelMessages,
                rawMessageCursor: rawModelMessages.length,
              };
              // The startup projection's prune batch belongs to the replaced
              // source; a retained tail must not inherit it as frozen.
              modelPruneCheckpoint.prunedToolCallIds.clear();
              modelPruneCheckpoint.elidedImageKeys.clear();
              // Durable summarization replaced the source UI itself. A run-local
              // checkpoint from the old source must no longer be replayed.
              state.providerRecoveryContext = undefined;
              if (historyEnabled) {
                sourceModelMessages = await convertToModelMessagesWithSteers(
                  result.summarizedMessages,
                  { tools: promptSerializationTools },
                );
                sourceResponseCursor =
                  rawModelMessages.length - initialModelMessages.length;
                lastHistoryResponseCursor = sourceResponseCursor;
              }
              // Keep notes out of the durable checkpoint; fetch the current
              // handoff context again on each step, including after compaction.
              summarizedModelMessages = withHandoffNotes(
                summarizedModelMessages,
                1,
              );
              const preparedMessages =
                await prepareMessagesWithRuntimeCheckpoint(
                  withRecoveryNudge(summarizedModelMessages),
                  continuationModelInfo.modelName,
                  { commitHistory: true },
                );
              const activeTools = resolveStepActiveTools(availableTools);
              const continuationSystemPrompt = requestSystemPrompt(
                continuationModelInfo.modelName,
              );
              recordProviderRequestDiagnostics({
                modelName: continuationModelInfo.modelName,
                requestedSlug: continuationModelInfo.requestedSlug,
                stepIndex: generationStepIndex + 1,
                source: "summarized_prepare_step",
                messages: preparedMessages,
                rawMessages: rawModelMessages,
                rollingMessages: summarizedModelMessages,
                providerOptions,
                activeTools,
                system: continuationSystemPrompt,
                handoffNoteIds: handoffNotes.map((note) => note.id),
              });
              markRecoveryPrepared(loopRecovery);
              return {
                model: getNamespacedLanguageModel(
                  continuationModelInfo.languageModel,
                  generationStepIndex,
                ),
                activeTools,
                providerOptions,
                messages: preparedMessages,
                system: continuationSystemPrompt,
                ...finishCallSettings(),
              };
            }
          } else if (
            rawModelMessages.length === compactionAttempts.lastRawMessageCount
          ) {
            // Never repeatedly summarize the same raw source cursor. A later
            // provider step advances the cursor and can become eligible again.
          } else {
            compactionAttempts.record(rawModelMessages.length);
            const demandStartedAt = Date.now();
            const preparedOpportunity = takePreparedCompaction();
            let preparedOutcome: PreparedCompactionOutcome | undefined;
            const compactionTrailingMessages: ModelMessage[] = [
              { role: "user", content: POST_SUMMARIZATION_CONTINUATION_PROMPT },
              ...(parentGate.reminder
                ? [{ role: "user" as const, content: parentGate.reminder }]
                : []),
            ];
            const inRunOptions = {
              compactionPolicy,
              modelMessages: rollingModelMessages,
              sourceUiMessages: state.sourceUiMessages ?? state.finalMessages,
              transcriptModelMessages: rawModelMessages,
              subscription: ctx.subscription,
              languageModel: effectiveModelInfo.languageModel,
              mode: ctx.mode,
              writer: ctx.writer,
              chatId: ctx.chatId,
              todos: ctx.getTodoManager().getAllTodos(),
              abortSignal: ctx.abortController.signal,
              ensureSandbox: ctx.ensureSandbox,
              systemPromptTokens: ctx.systemPromptTokens + runtimePromptTokens,
              providerInputTokens: state.lastStepInputTokens,
              chatSystemPrompt: historyEnabled
                ? frozenSystemPrompt
                : ctx.currentSystemPrompt + cloudNetworkSection,
              tools: ctx.tools,
              providerOptions: getStepProviderOptions(
                effectiveModelInfo.modelName,
              ),
              maxTokens: activeContextBudget,
              providerPromptPressure,
              compactionIndex: ctx.summarizationTracker.summarizationCount + 1,
              nextStepModelName: effectiveModelInfo.modelName,
              hasExistingSummary: hasExistingSummary(),
              registerBackgroundWork: ctx.registerBackgroundWork,
            } satisfies CompactModelMessagesInRunOptions;
            let inRunResult: InRunModelCompactionResult | null = null;
            let compactedBase:
              Awaited<ReturnType<typeof buildCompactedRollingBase>> | undefined;
            try {
              if (preparedOpportunity) {
                const newMessages = preparedOpportunity.newMessages(
                  projectedModelMessages,
                );
                if (
                  providerPromptPressure !== null ||
                  hasUnsafePreparedMedia(projectedModelMessages) ||
                  !preparedOpportunity.matches(preparedBoundary()) ||
                  // A large newly appended result can consume the recovered
                  // context immediately. Re-summarize it with the foreground.
                  estimateSummaryInputTokens(newMessages) >
                    summarizationThreshold / 4
                ) {
                  preparedOutcome = "stale";
                  preparedOpportunity.abort();
                } else {
                  // Waits for the one in-flight request rather than duplicating it.
                  const taken = await preparedOpportunity.take();
                  abortSignal.throwIfAborted();
                  if ("outcome" in taken) {
                    preparedOutcome = taken.outcome;
                  } else {
                    preparedOutcome = "ineffective";
                    const buildPreparedBase = (
                      compaction: InRunModelCompactionResult,
                    ) =>
                      buildCompactedRollingBase({
                        compaction,
                        sourceMessages: projectedModelMessages.slice(
                          0,
                          projectedModelMessages.length - newMessages.length,
                        ),
                        uncoveredMessages: newMessages,
                        comparisonMessages: rollingModelMessages,
                        tools: ctx.tools,
                        trailingMessages: compactionTrailingMessages,
                      });
                    const adopted = await finishPreparedInRunCompaction({
                      ...inRunOptions,
                      abortSignal,
                      summary: taken.summary,
                      accept: async (result) =>
                        (await buildPreparedBase(result)).effective,
                    });
                    const adoptedBase =
                      adopted && (await buildPreparedBase(adopted));
                    abortSignal.throwIfAborted();
                    if (adopted && adoptedBase && adoptedBase.effective) {
                      inRunResult = adopted;
                      compactedBase = adoptedBase;
                      preparedOutcome = "adopted";
                    }
                  }
                }
              }
              if (!compactedBase) {
                abortSignal.throwIfAborted();
                inRunResult = await compactModelMessagesInRun({
                  ...inRunOptions,
                  cacheAlignedPrefix: buildCacheAlignedPrefix(),
                  // Recovery after a prepared attempt keeps the default prompt.
                  foregroundPromptExperiment: !preparedOpportunity,
                });
                if (inRunResult)
                  compactedBase = await buildCompactedRollingBase({
                    compaction: inRunResult,
                    sourceMessages: rollingModelMessages,
                    tools: ctx.tools,
                    trailingMessages: compactionTrailingMessages,
                  });
              }
            } finally {
              // Blocking time covers waiting, adoption and any foreground fallback.
              if (preparedOpportunity)
                settlePreparedCompaction(
                  preparedOpportunity.finish(
                    abortSignal.aborted
                      ? "cancelled"
                      : (preparedOutcome ?? "failed"),
                    {
                      required: true,
                      blockingMs: Date.now() - demandStartedAt,
                    },
                  ),
                );
            }

            if (!inRunResult || !compactedBase) {
              // The helper clears its transient UI state. A later raw cursor
              // may retry while the bounded attempt budget remains.
            } else {
              const {
                baseMessages: nextBaseMessages,
                summaryMessageCount: compactedMessageCount,
                retainedTail: retainedModelTail,
                effective: effectiveCompaction,
              } = compactedBase;

              if (!effectiveCompaction) {
                ctx.summarizationTracker.recordSummarizationUsage(
                  inRunResult.summarizationUsage,
                  ctx.usageTracker,
                );
                writeSummarizationCleared(
                  ctx.writer,
                  ctx.summarizationTracker.summarizationCount + 1,
                );
                console.warn(
                  JSON.stringify({
                    level: "warn",
                    event: "agent_in_run_context_compaction_ineffective",
                    service: "chat-handler",
                    timestamp: new Date().toISOString(),
                    chat_id: ctx.chatId ?? undefined,
                    mode: ctx.mode,
                    compaction_attempt: compactionAttempts.attemptCount,
                    summarization_count:
                      ctx.summarizationTracker.summarizationCount,
                    raw_message_count: rawModelMessages.length,
                  }),
                );
              } else {
                ctx.summarizationTracker.recordSummarization(
                  steps.length,
                  inRunResult.summarizationUsage,
                  ctx.usageTracker,
                );
                writeSummarizationCompleted(
                  ctx.writer,
                  ctx.summarizationTracker.summarizationCount,
                );
                console.info(
                  JSON.stringify({
                    level: "info",
                    event: "agent_in_run_context_compaction_completed",
                    service: "chat-handler",
                    timestamp: new Date().toISOString(),
                    chat_id: ctx.chatId ?? undefined,
                    mode: ctx.mode,
                    subscription: ctx.subscription,
                    compaction_attempt: compactionAttempts.attemptCount,
                    summarization_count:
                      ctx.summarizationTracker.summarizationCount,
                    persistence: "run_scoped",
                    raw_message_count: rawModelMessages.length,
                    retained_model_tail_message_count: retainedModelTail.length,
                  }),
                );
                rollingContextCheckpoint = {
                  baseMessages: nextBaseMessages,
                  rawMessageCursor: rawModelMessages.length,
                };
                modelPruneCheckpoint.prunedToolCallIds.clear();
                modelPruneCheckpoint.elidedImageKeys.clear();
                browserGuidanceAnchor = undefined;
                extendedBrowserGuidanceAnchor = undefined;
                saveProviderRecoveryContext(nextBaseMessages, rawModelMessages);
                if (historyEnabled) {
                  lastHistoryResponseCursor =
                    rawModelMessages.length - initialModelMessages.length;
                }
                rollingModelMessages = withHandoffNotes(
                  nextBaseMessages,
                  compactedMessageCount,
                );
                streamHasImageViewResults =
                  !ctx.auxiliaryVisionEnabled &&
                  limitModelImageToolResults(
                    nextBaseMessages as Array<Record<string, unknown>>,
                  ).totalImageCount > 0;
                routeModelName = resolveAgentModelAfterSummarization(
                  routeModelName,
                  ctx.mode,
                  streamHasImageViewResults,
                );
                const continuationModelInfo =
                  getEffectiveModelInfo(generationStepIndex);
                state.postSummarizationContinuationActive = true;
                state.postSummarizationToolCallCount = 0;
                state.postSummarizationText = "";

                const availableTools =
                  await getActiveToolsForRecovery(loopRecovery);
                const providerOptions = getStepProviderOptions(
                  continuationModelInfo.modelName,
                );
                const continuationMessages = historyEnabled
                  ? historyReplay.append(
                      withRecoveryNudge(
                        withHandoffNotes(
                          nextBaseMessages,
                          compactedMessageCount,
                        ),
                      ),
                      "sandbox_browser_runtime",
                      browserGuidance || undefined,
                    )
                  : withRecoveryNudge(
                      withBrowserGuidance(
                        withHandoffNotes(
                          nextBaseMessages,
                          compactedMessageCount,
                        ),
                      ),
                    );
                const preparedMessages =
                  await prepareMessagesWithRuntimeCheckpoint(
                    continuationMessages,
                    continuationModelInfo.modelName,
                    { commitHistory: true },
                  );
                const activeTools = resolveStepActiveTools(availableTools);
                const continuationSystemPrompt = requestSystemPrompt(
                  continuationModelInfo.modelName,
                );
                recordProviderRequestDiagnostics({
                  modelName: continuationModelInfo.modelName,
                  requestedSlug: continuationModelInfo.requestedSlug,
                  stepIndex: generationStepIndex + 1,
                  source: "summarized_prepare_step",
                  messages: preparedMessages,
                  rawMessages: rawModelMessages,
                  rollingMessages: nextBaseMessages,
                  providerOptions,
                  activeTools,
                  system: continuationSystemPrompt,
                  handoffNoteIds: handoffNotes.map((note) => note.id),
                });
                markRecoveryPrepared(loopRecovery);
                return {
                  model: getNamespacedLanguageModel(
                    continuationModelInfo.languageModel,
                    generationStepIndex,
                  ),
                  activeTools,
                  providerOptions,
                  messages: preparedMessages,
                  system: continuationSystemPrompt,
                  ...finishCallSettings(),
                };
              }
            }
          }
        }

        if (!shouldCheckDurableSummary && !shouldCompactInRun) {
          try {
            await prepareRollingCompaction();
          } catch {
            // Preparation is optional; the ordinary step proceeds unchanged.
          }
        }

        const currentMessages = (
          historyEnabled && !shouldCompactInRun
            ? rollingModelMessages
            : prunedSendMessages()
        ) as Array<Record<string, unknown>>;

        let updatedMessages = historyEnabled
          ? historyReplay.append(
              historyReplay.append(
                historyReplay.append(
                  currentMessages as ModelMessage[],
                  "notes",
                  await getAppendedNotesUpdate(
                    toolResults,
                    ctx.noteInjectionOpts,
                  ),
                ),
                "extended_browser_guidance",
                extendedBrowserGuidance &&
                  !messagesContainExtendedBrowserGuidance(
                    currentMessages as ModelMessage[],
                  )
                  ? extendedBrowserGuidance
                  : undefined,
              ),
              "sandbox_browser_runtime",
              browserGuidance || undefined,
            )
          : (startupGateMessages ??
            (await applyPrepareStepReminders(
              withBrowserGuidance(
                currentMessages as ModelMessage[],
              ) as typeof currentMessages,
              {
                toolResults,
                noteInjectionOpts: ctx.noteInjectionOpts,
              },
            )));

        if (loopRecovery.nudge) {
          updatedMessages = historyEnabled
            ? historyReplay.append(
                updatedMessages as ModelMessage[],
                "recovery",
                loopRecovery.nudge,
              )
            : startupGateMessages === undefined
              ? ([
                  ...updatedMessages,
                  { role: "user", content: loopRecovery.nudge },
                ] as typeof updatedMessages)
              : updatedMessages;
        } else if (historyEnabled && historyReplay.hasEvent("recovery")) {
          updatedMessages = historyReplay.append(
            updatedMessages as ModelMessage[],
            "recovery",
            "The earlier loop-recovery intervention is complete. Continue the current task under the current tool permissions.",
          );
        }
        if (parentGate.reminder) {
          updatedMessages = historyEnabled
            ? historyReplay.append(
                updatedMessages as ModelMessage[],
                "parent",
                parentGate.reminder,
              )
            : startupGateMessages === undefined
              ? ([
                  ...updatedMessages,
                  { role: "user", content: parentGate.reminder },
                ] as typeof updatedMessages)
              : updatedMessages;
        } else if (historyEnabled && historyReplay.hasEvent("parent")) {
          updatedMessages = historyReplay.append(
            updatedMessages as ModelMessage[],
            "parent",
            "The earlier delegated-result waiting requirement is now satisfied. Continue the current task under the current tool permissions.",
          );
        }

        const availableTools = await getActiveToolsForRecovery(loopRecovery);
        const providerOptions = getStepProviderOptions(
          effectiveModelInfo.modelName,
        );
        const preparedMessages = (await prepareMessagesWithRuntimeCheckpoint(
          updatedMessages as ModelMessage[],
          effectiveModelInfo.modelName,
          { commitHistory: true, updateResponseCursor: true },
        )) as typeof messages;
        const activeTools = resolveStepActiveTools(availableTools);
        const stepSystemPrompt = requestSystemPrompt(
          effectiveModelInfo.modelName,
        );
        recordProviderRequestDiagnostics({
          modelName: effectiveModelInfo.modelName,
          requestedSlug: effectiveModelInfo.requestedSlug,
          stepIndex: generationStepIndex + 1,
          source: "prepare_step",
          messages: preparedMessages as ModelMessage[],
          rawMessages: rawModelMessages,
          rollingMessages: rollingModelMessages,
          providerOptions,
          activeTools,
          system: stepSystemPrompt,
          handoffNoteIds: handoffNotes.map((note) => note.id),
        });
        markRecoveryPrepared(loopRecovery);
        return {
          model: getNamespacedLanguageModel(
            effectiveModelInfo.languageModel,
            generationStepIndex,
          ),
          activeTools,
          providerOptions,
          messages: preparedMessages,
          system: stepSystemPrompt,
          ...finishCallSettings(),
        };
      } catch (error) {
        // Do not persist a request assembled through the recovery path as an exact replay.
        historyTelemetry.fallback = "prepare_error";
        historyEnabled = false;
        historyReplay.reset();
        if (
          error instanceof AgentContextBudgetError ||
          error instanceof AbliterationVisionError ||
          abortSignal.aborted
        )
          throw error;
        if (error instanceof DOMException && error.name === "AbortError") {
          // Expected on user stop
        } else {
          console.error("[agent-stream] prepareStep error:", error);
        }
        const fallbackModelInfo = getEffectiveModelInfo(generationStepIndex);
        const providerOptions = getStepProviderOptions(
          fallbackModelInfo.modelName,
        );
        const fallbackMessages = (await prepareProviderMessages(
          rollingModelMessages,
          fallbackModelInfo.modelName,
          true,
          prepareStepNotices,
        )) as typeof messages;
        // Outside a finish phase, undefined keeps the stream's initial tools.
        const fallbackActiveTools = budgetFinishDecision
          ? resolveStepActiveTools(initialActiveTools)
          : undefined;
        recordProviderRequestDiagnostics({
          modelName: fallbackModelInfo.modelName,
          requestedSlug: lastRequestedSlug,
          stepIndex: generationStepIndex + 1,
          source: "prepare_step",
          messages: fallbackMessages as ModelMessage[],
          rawMessages: rawModelMessages,
          rollingMessages: rollingModelMessages,
          providerOptions,
          activeTools: fallbackActiveTools,
        });
        return {
          model: getNamespacedLanguageModel(
            fallbackModelInfo.languageModel,
            generationStepIndex,
          ),
          ...(fallbackActiveTools ? { activeTools: fallbackActiveTools } : {}),
          providerOptions,
          messages: fallbackMessages,
          ...finishCallSettings(),
          system: buildSystemPrompt(
            ctx.currentSystemPrompt + cloudNetworkSection,
            fallbackModelInfo.modelName,
            fallbackModelInfo.requestedSlug,
          ),
        };
      }
    },

    stopWhen: [
      async ({ steps }) => {
        const completedGenerationSteps = generationStepOffset + steps.length;
        if (completedGenerationSteps < configuredMaxSteps) return false;
        const gate = ctx.subagentCompletionGate;
        if (gate) {
          try {
            const completionState = await gate.getState();
            const hasActive = completionState.activeCount > 0;
            const hasUnconsumed =
              completionState.unconsumedSubagentIds.length > 0;
            const withinActiveReserve =
              completedGenerationSteps <
              configuredMaxSteps + SUBAGENT_PARENT_GATE_EXTRA_STEPS;
            const withinResultReserve =
              completedGenerationSteps <=
              configuredMaxSteps + SUBAGENT_PARENT_GATE_EXTRA_STEPS;
            if (
              (hasActive && withinActiveReserve) ||
              (hasUnconsumed && withinResultReserve)
            ) {
              hasObservedSubagents = true;
              gate.onBlocked?.(completionState);
              return false;
            }
          } catch {
            if (
              hasObservedSubagents &&
              completedGenerationSteps <
                configuredMaxSteps + SUBAGENT_PARENT_GATE_EXTRA_STEPS
            ) {
              return false;
            }
          }
        }
        state.stoppedDueToStepLimit = true;
        reportGuardrail({
          reason: "step_limit",
          action: "halt",
          tool_names: [],
          repeat_count: 1,
        });
        return true;
      },
      tokenExhaustedAfterSummarization({
        get threshold() {
          return summarizationThreshold;
        },
        getLastStepInputTokens: () =>
          (ctx.agentModelContextEnabled || paidContext) && !canSummarizeAgain()
            ? Math.max(
                state.lastStepInputTokens,
                lastPreparedInputEstimate +
                  estimateSummaryInputTokens(lastCompletedResponseMessages),
              )
            : state.lastStepInputTokens,
        getHasSummarized: () =>
          ctx.summarizationTracker.hasSummarized ||
          compactionAttempts.attemptCount > 0,
        // Let the provider finish the latest compacted request before using
        // its prompt size to decide whether another attempt is possible.
        getCanSummarizeAgain: () =>
          compactionAttempts.pendingVerdict || canSummarizeAgain(),
        onFired: () => {
          state.stoppedDueToTokenExhaustion = true;
        },
      }),
      elapsedTimeExceeds({
        maxDurationMs: ctx.maxDurationMs,
        getElapsedTimeMs:
          ctx.getActiveElapsedTimeMs ??
          (() => Date.now() - ctx.streamStartTime),
        onFired: () => {
          state.stoppedDueToElapsedTimeout = true;
        },
      }),
      // The final report has no tools. If a provider still returns a call, it
      // is never executed and the loop ends here instead of starting a step.
      () => dispatchedBudgetFinish?.phase === "final",
      () => {
        const cycle = state.toolLoopObserver.getCurrentCycle();
        if (
          !isAgentMode(ctx.mode) ||
          !cycle?.confirmedNonExecution ||
          cycle.cycleLength !== 1 ||
          cycle.toolCallCount !== 1 ||
          cycle.repeatCount < 4
        )
          return false;
        // The three-repeat nudge was followed by the same rejected call.
        // That call never reached the sandbox; stop before another model step.
        state.stoppedDueToDoomLoop = true;
        reportGuardrail({
          reason: "repeated_confirmed_tool_failure",
          action: "halt",
          tool_names: cycle.toolNames,
          repeat_count: cycle.repeatCount,
          cycle_length: cycle.cycleLength,
        });
        return true;
      },
      doomLoopDetected({
        getToolResultCycle: isAgentMode(ctx.mode)
          ? () => state.toolLoopObserver.getCurrentCycle()
          : undefined,
        onFired: (result) => {
          state.stoppedDueToDoomLoop = true;
          reportGuardrail({
            reason: result.reason ?? "repeated_tool_call",
            action: "halt",
            tool_names: result.toolNames,
            repeat_count: result.consecutiveCount,
            ...(result.cycleLength !== undefined
              ? { cycle_length: result.cycleLength }
              : {}),
          });
        },
      }),
    ],

    onChunk: async (chunk) => {
      if (ctx.onMemoryActivity) {
        const part = chunk.chunk;
        if (part.type === "text-delta" || part.type === "reasoning-delta") {
          reportMemoryActivity({
            delta: part.type === "text-delta" ? "text" : "reasoning",
            utf16Units: part.text.length,
          });
        } else if (part.type === "tool-input-delta") {
          reportMemoryActivity({
            delta: "tool_input",
            utf16Units: part.delta.length,
          });
        }
      }
      ctx.onModelChunk?.();
      if (chunk.chunk.type === "text-delta") {
        if (state.postSummarizationContinuationActive) {
          state.postSummarizationText += chunk.chunk.text;
        }

        const loopDetection = assistantContentLoopMonitor.appendDelta(
          chunk.chunk.text,
        );
        if (
          loopDetection.detected &&
          !state.stoppedDueToAssistantContentLoop &&
          !ctx.abortController.signal.aborted
        ) {
          state.stoppedDueToAssistantContentLoop = true;
          state.assistantContentLoopDetection = loopDetection;
          console.warn("[agent-stream] assistant content loop detected", {
            event: "assistant_content_loop_detected",
            chatId: ctx.chatId,
            endpoint: ctx.endpoint,
            mode: ctx.mode,
            modelName: activeStepModelName,
            requestedModel: lastRequestedSlug,
            responseModel: state.responseModel,
            reason: loopDetection.reason,
            repeatCount: loopDetection.repeatCount,
          });
          recordAssistantContentLoopAbortState();
          assistantContentLoopAbortController.abort();
        }
      }

      if (chunk.chunk.type === "tool-call") {
        if (state.postSummarizationContinuationActive) {
          state.postSummarizationToolCallCount++;
        }
        ctx.chatLogger?.recordToolCall(
          chunk.chunk.toolName,
          ctx.sandboxManager.getSandboxType(chunk.chunk.toolName),
        );
      }
    },

    onStepFinish: async ({
      content,
      usage,
      response,
      providerMetadata,
      toolCalls,
      toolResults,
      text,
      finishReason,
    }) => {
      reportMemoryActivity({ operation: "step_finalize" });
      lastCompletedResponseMessages = response?.messages ?? [];
      // A text-only final report ends the loop without reaching stopWhen, so
      // attribute the step-limit stop here.
      const finishedFinalReport = preparedFinalReport;
      if (finishedFinalReport) {
        preparedFinalReport = false;
        state.stoppedDueToStepLimit = true;
      }
      if (dispatchedBudgetFinish && !abortSignal.aborted) {
        // A planned usage finish ends the run before the usage stop: the final
        // report, or a delivery step that answered without calling a tool.
        if (
          dispatchedBudgetFinish.reason === "usage" &&
          (dispatchedBudgetFinish.phase === "final" || !toolCalls?.length)
        )
          completedUsageBudgetFinish = true;
      }
      if (ctx.subscription === "free") {
        ctx.abliteratedTelemetry?.recordToolStep(
          toolCalls ?? [],
          toolResults ?? [],
          content.filter((part) => part.type === "tool-error"),
        );
      }
      // An assignment, failed attempt, reasoning-only output or vision baseline
      // cannot activate this context. State survives retries within this run only.
      if (
        ctx.abliteratedStepRouting &&
        isInferenceCyberModel(activeStepModelName) &&
        isInferenceCyberModel(response.modelId) &&
        ["stop", "tool-calls", "length"].includes(finishReason) &&
        (Boolean(text?.trim()) ||
          toolCalls?.some(
            (call) =>
              Object.hasOwn(ctx.tools, call.toolName) &&
              !("invalid" in call && call.invalid),
          ))
      ) {
        state.hasCompletedAbliterationStep = true;
      }
      // Never persist an earlier partial candidate after an unsupported final step.
      pendingHistorySave = undefined;
      if (
        historyEnabled &&
        response.modelId &&
        !isSameHistoryRouteModel(response.modelId, historyRoute)
      ) {
        historyTelemetry.fallback = "response_model";
        historyEnabled = false;
        historyReplay.reset();
      }
      if (
        historyEnabled &&
        lastHistoryRequest &&
        historyRevision !== undefined &&
        !abortSignal.aborted
      ) {
        pendingHistorySave = {
          sourceBase: sourceModelMessages,
          sourceResponseCursor,
          lastHistoryRequest,
          lastHistoryResponseCursor,
          responseMessages: response.messages,
        };
      }
      ctx.onModelStreamFinish?.();
      state.agentStepCount += 1;
      // Report after the increment so the halt carries the completed count.
      if (finishedFinalReport) {
        reportGuardrail({
          reason: "step_limit",
          action: "halt",
          tool_names: [],
          repeat_count: 1,
        });
      }
      state.lastStepHasText = Boolean(text?.trim());
      if (ctx.budgetFinish) {
        state.budgetStepFinish = toolCalls?.length
          ? "tool-calls"
          : finishReason;
      }
      // Ledger reporting only: a served model in this step's provider fallback
      // chain is a confirmed fallback; any other served ID is normal routing.
      state.usageModelFallback = observeServedModelFallback(
        state.usageModelFallback,
        {
          servedModel: response?.modelId,
          confirmedProviderFallback:
            resolveFallbackServedTelemetry({
              requestedModel: wirePrimary(response?.headers),
              responseModel: response?.modelId,
              fallbackModels: getFallbackSlugs(activeStepModelName, ctx.mode, {
                hasMultimodalToolResults: streamHasImageViewResults,
                selectedModelOverride: ctx.selectedModelOverride,
                subscription: ctx.subscription,
              }),
            }) === true,
        },
      );
      const responsePdfParserEngine = getResponseHeader(
        response?.headers,
        PDF_PARSER_ENGINE_HEADER,
      );
      if (responsePdfParserEngine === "cloudflare-ai") {
        pdfParserEngine = "cloudflare-ai";
      }
      if (
        getResponseHeader(response?.headers, PDF_PARSER_RECOVERY_HEADER) ===
        "sandbox"
      ) {
        providerPdfAttachmentsDisabled = true;
        streamHasPdfAttachments = false;
      }
      if (pendingDeliveryClaims.length > 0 && ctx.subagentCompletionGate) {
        try {
          await ctx.subagentCompletionGate.markConsumed(pendingDeliveryClaims);
          pendingDeliveryClaims = [];
        } catch (error) {
          console.warn(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "warn",
              event: "subagent_result_consumption_ack_failed",
              service: "agent-stream",
              environment:
                process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
              request_id: ctx.chatId,
              claim_count: pendingDeliveryClaims.length,
              error_name: error instanceof Error ? error.name : "unknown",
            }),
          );
        }
      }
      const responseFileAnnotations =
        getOpenRouterFileAnnotations(providerMetadata);
      openRouterFileAnnotations =
        responseFileAnnotations ?? openRouterFileAnnotations;
      // The run-level batch above may come from an earlier request.
      if (lastSentCachePrefix)
        lastSentCachePrefix.fileAnnotations = responseFileAnnotations;
      let stepUsageCostIndex: number | undefined;
      // A malformed count is unknown: it must not lower context usage or
      // confirm that an earlier compaction recovered the context.
      const reportedInputTokens = isValidTokenCount(usage?.inputTokens)
        ? usage.inputTokens
        : undefined;
      if (usage) {
        const stepAccountingModel = resolveServedModelForCostAccounting({
          modelName: activeStepModelName,
          responseModel: response?.modelId,
          mode: ctx.mode,
          options: {
            hasMultimodalToolResults: streamHasImageViewResults,
          },
        });
        stepUsageCostIndex = ctx.usageTracker.accumulateStep(
          usage as Parameters<typeof ctx.usageTracker.accumulateStep>[0],
          stepAccountingModel,
        );
        usageLeg?.stepRecorded();
        state.lastStepInputTokens = reportedInputTokens ?? 0;
        if (reportedInputTokens) {
          state.ctxUsage = {
            ...state.ctxUsage,
            usedTokens: reportedInputTokens,
          };
        }
      }
      const stepOpenRouterMetadata = extractOpenRouterMetadata({
        response,
        providerMetadata,
      });
      if (lastSentCachePrefix && paidContext) {
        lastSentCachePrefix.usage = {
          inputTokens: reportedInputTokens,
          cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
          // Use only this step's provider. A fallback snapshot or a prior
          // step's merged metadata cannot establish affinity for the primary.
          warmProvider:
            response?.modelId &&
            normalizeFlashSnapshot(response.modelId) === DEEPSEEK_1214_SLUG
              ? stepOpenRouterMetadata.provider_name
              : undefined,
        };
      }
      compactionAttempts.confirm(reportedInputTokens, summarizationThreshold);
      reportContextPressure(
        ctx,
        reportedInputTokens,
        summarizationThreshold,
        contextPressurePartId,
      );
      stepUsageCostIndexes.push(stepUsageCostIndex);

      state.openRouterMetadata = mergeOpenRouterMetadata(
        stepOpenRouterMetadata,
        state.openRouterMetadata,
      );
      ctx.chatLogger?.setModelResponse?.(
        response?.modelId,
        state.openRouterMetadata,
      );
      ctx.usageTracker.setAuthoritativeModelCostForStep(
        stepUsageCostIndex,
        stepOpenRouterMetadata.openrouter_upstream_inference_cost,
        {
          isByok: stepOpenRouterMetadata.openrouter_is_byok,
          chargedCost: stepOpenRouterMetadata.openrouter_charged_cost,
        },
      );

      const { currentCostDollars, sandboxCostDollars, triggerRunCostDollars } =
        await readRunCosts();
      if (isAgentMode(ctx.mode)) {
        try {
          const observation = state.toolLoopObserver.observe(
            toolCalls ?? [],
            toolResults ?? [],
            new Set(Object.keys(ctx.tools)),
          );
          if (!state.toolLoopObserver.getCurrentCycle()) {
            state.pendingToolCycleRecovery = undefined;
          }
          if (observation) {
            if (
              state.toolCycleRecoveryCount < 2 &&
              !state.pendingToolCycleRecovery
            ) {
              state.pendingToolCycleRecovery = observation;
            }
            reportGuardrail({
              reason: "repeated_tool_result_cycle",
              action: "observe",
              tool_names: observation.toolNames,
              repeat_count: observation.repeatCount,
              cycle_length: observation.cycleLength,
              run_cost_dollars: currentCostDollars,
            });
          }
        } catch {
          // Unknown progress must not reuse an earlier cycle or block settlement.
          state.toolLoopObserver.reset();
          state.pendingToolCycleRecovery = undefined;
        }
        try {
          const failure = state.toolFailureRecovery.observe(
            toolCalls ?? [],
            toolResults ?? [],
            // Exact repeats already receive the cycle notice and hard stop.
            { armNotice: !state.toolLoopObserver.getCurrentCycle() },
          );
          if (failure) {
            reportGuardrail({
              reason: "repeated_tool_failure",
              action: "observe",
              tool_names: [failure.toolName],
              repeat_count: failure.failureCount,
              run_cost_dollars: currentCostDollars,
            });
          }
        } catch {
          state.toolFailureRecovery.reset();
        }
        try {
          const repeatedOutput = state.repeatedToolOutputRecovery.observe(
            toolCalls ?? [],
            toolResults ?? [],
            {
              armNotice:
                !state.toolLoopObserver.getCurrentCycle() &&
                !state.toolFailureRecovery.getPendingNotice(),
            },
          );
          if (repeatedOutput) {
            reportGuardrail({
              reason: "repeated_tool_output",
              action: "observe",
              tool_names: [repeatedOutput.toolName],
              repeat_count: repeatedOutput.repeatCount,
              run_cost_dollars: currentCostDollars,
            });
          }
        } catch {
          state.repeatedToolOutputRecovery.reset();
        }
      }
      const budgetDecision =
        ctx.budgetMonitor?.checkAfterStep(currentCostDollars);
      await ctx.settleUsageAfterStep?.({
        currentCostDollars,
        sandboxCostDollars,
        triggerRunCostDollars,
        force:
          budgetDecision?.type === "abort" ||
          budgetDecision?.type === "abort-agent-run-spend-cap",
        model: response?.modelId ?? activeStepModelName,
      });
      if (budgetDecision?.type === "abort-agent-run-spend-cap") {
        state.stoppedDueToAgentRunSpendCap = true;
        ctx.abortController.abort();
      } else if (budgetDecision?.type === "abort") {
        state.stoppedDueToBudgetExhaustion = true;
        state.budgetAbortDetails = budgetDecision.details;
        ctx.abortController.abort();
        try {
          ctx.onBudgetAbort?.({
            ...budgetDecision.details,
            model: activeStepModelName,
          });
        } catch (error) {
          console.error("[agent-stream] onBudgetAbort failed:", error);
        }
      }
    },

    onFinish: async (finishResult) => {
      closePreparedCompaction(abortSignal.aborted ? "cancel" : "finish");
      state.providerTerminalFinishReasonBeforeAbort =
        !ctx.abortController.signal.aborted &&
        (finishResult.finishReason === "error" ||
          isProviderContentFilterFinishReason(finishResult.finishReason))
          ? finishResult.finishReason
          : undefined;
      // A final response can arrive while the user is taking control. Hold normal
      // completion so caller cleanup cannot close the browser underneath them.
      ctx.onModelStreamFinish?.();
      const handoffAbandoned = () =>
        ctx.abortController.signal.reason instanceof
        BrowserHandoffAbandonedError;
      if (!abortSignal.aborted) {
        try {
          await ctx.waitForBrowserHandoff?.(abortSignal);
        } catch (error) {
          // An abandoned handoff is a resumable stop: settle this response's
          // usage below. Any other interruption still propagates unchanged.
          if (!handoffAbandoned()) throw error;
        }
      }
      // Close terminals first: a confirmed exit is a known outcome, so an
      // open healthy session never reads as uncertain work below. A kill
      // whose exit is unconfirmed records the terminal as possibly running
      // and only requires the same fresh proof; it is never a lost connection.
      await ptySessionManager
        .closeAll(ctx.chatId, closeAllOptions)
        .catch((err) =>
          console.error("[agent-stream] PTY closeAll (onFinish) failed:", err),
        );
      // A model can finish while its selected host is recovering. Completion
      // waits for fresh proof of the same session, or for the loss; a stop,
      // budget or timeout never waits on the host.
      let localConnectionLoss: LocalConnectionLostError | undefined;
      if (
        !abortSignal.aborted &&
        ctx.getHardTimeoutReason() === null &&
        !state.stoppedDueToElapsedTimeout &&
        !state.stoppedDueToBudgetExhaustion &&
        !state.stoppedDueToAgentRunSpendCap
      ) {
        try {
          await ctx.sandboxManager.confirmLocalConnection?.(abortSignal);
        } catch (error) {
          if (error instanceof LocalConnectionLostError)
            localConnectionLoss = error;
          else if (!abortSignal.aborted) throw error;
        }
      }
      const hardReason = ctx.getHardTimeoutReason();
      const { finishReason, usage, response } = finishResult;
      if (
        hardReason === null &&
        state.postSummarizationContinuationActive &&
        isIncompletePostSummarizationStop({
          finishReason,
          text: state.postSummarizationText,
          toolCallCount: state.postSummarizationToolCallCount,
        })
      ) {
        state.stoppedDueToPostSummarizationIncomplete = true;
        console.warn("[agent-stream] post-summarization continuation stalled", {
          event: "post_summarization_continuation_incomplete",
          chatId: ctx.chatId,
          endpoint: ctx.endpoint,
          mode: ctx.mode,
          modelName: activeStepModelName,
          requestedModel: lastRequestedSlug,
          textChars: state.postSummarizationText.length,
          toolCallCount: state.postSummarizationToolCallCount,
        });
      }
      if (
        localConnectionLoss ||
        ctx.abortController.signal.reason instanceof LocalConnectionLostError
      ) {
        state.streamFinishReason = LOCAL_CONNECTION_LOST_FINISH_REASON;
      } else if (handoffAbandoned()) {
        state.streamFinishReason = BROWSER_HANDOFF_ABANDONED_FINISH_REASON;
      } else if (hardReason !== null) {
        state.streamFinishReason = hardReason;
      } else if (state.stoppedDueToElapsedTimeout) {
        state.streamFinishReason = PREEMPTIVE_TIMEOUT_FINISH_REASON;
      } else if (
        budgetFinishEnabled &&
        (finishReason === "error" ||
          isProviderContentFilterFinishReason(finishReason))
      ) {
        state.streamFinishReason = finishReason;
      } else if (state.stoppedDueToStepLimit) {
        state.streamFinishReason = STEP_LIMIT_FINISH_REASON;
      } else if (state.stoppedDueToTokenExhaustion) {
        state.streamFinishReason = TOKEN_EXHAUSTION_FINISH_REASON;
      } else if (state.stoppedDueToDoomLoop) {
        state.streamFinishReason = DOOM_LOOP_FINISH_REASON;
      } else if (state.stoppedDueToAssistantContentLoop) {
        state.streamFinishReason = DOOM_LOOP_FINISH_REASON;
      } else if (state.stoppedDueToAgentRunSpendCap) {
        state.streamFinishReason = AGENT_RUN_SPEND_CAP_FINISH_REASON;
      } else if (state.stoppedDueToBudgetExhaustion) {
        state.streamFinishReason = BUDGET_EXHAUSTION_FINISH_REASON;
      } else if (completedUsageBudgetFinish) {
        state.streamFinishReason = USAGE_BUDGET_FINISH_REASON;
      } else if (state.stoppedDueToPostSummarizationIncomplete) {
        state.streamFinishReason = POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON;
      } else {
        state.streamFinishReason = finishReason;
      }
      state.streamUsage = usage as Record<string, unknown>;
      state.responseModel = response?.modelId;

      const finishMetadata = finishResult as {
        providerMetadata?: unknown;
        steps?: Array<{
          response?: typeof response;
          providerMetadata?: unknown;
          usage?: { raw?: unknown };
        }>;
      };
      const stepOpenRouterMetadatas = Array.isArray(finishMetadata.steps)
        ? finishMetadata.steps.map((step) => {
            const metadata = extractOpenRouterMetadata({
              response: step.response,
              providerMetadata: step.providerMetadata,
            });
            return {
              ...metadata,
              openrouter_upstream_inference_cost:
                metadata.openrouter_upstream_inference_cost ??
                getOpenRouterUpstreamInferenceCostFromUsageRaw(step.usage?.raw),
            };
          })
        : [];
      for (const [index, metadata] of stepOpenRouterMetadatas.entries()) {
        ctx.usageTracker.setAuthoritativeModelCostForStep(
          stepUsageCostIndexes[index],
          metadata.openrouter_upstream_inference_cost,
          {
            isByok: metadata.openrouter_is_byok,
            chargedCost: metadata.openrouter_charged_cost,
          },
        );
      }
      const finishOpenRouterMetadata = extractOpenRouterMetadata({
        response,
        providerMetadata: finishMetadata.providerMetadata,
      });
      const openRouterMetadata = mergeOpenRouterMetadata(
        finishOpenRouterMetadata,
        stepOpenRouterMetadatas.at(-1),
      );
      state.openRouterMetadata = mergeOpenRouterMetadata(
        openRouterMetadata,
        state.openRouterMetadata,
      );

      ctx.usageTracker.setAuthoritativeModelCostForStep(
        stepUsageCostIndexes.at(-1),
        openRouterMetadata.openrouter_upstream_inference_cost,
        {
          isByok: openRouterMetadata.openrouter_is_byok,
          chargedCost: openRouterMetadata.openrouter_charged_cost,
        },
      );

      const fallbackSlugs = getFallbackSlugs(activeStepModelName, ctx.mode, {
        hasMultimodalToolResults: streamHasImageViewResults,
        selectedModelOverride: ctx.selectedModelOverride,
        subscription: ctx.subscription,
      });
      const requested = wirePrimary(response?.headers);
      state.fallbackServed = resolveFallbackServedTelemetry({
        requestedModel: requested,
        responseModel: state.responseModel,
        fallbackModels: fallbackSlugs,
      });
      if (state.fallbackServed) {
        state.usageModelFallback = observeServedModelFallback(
          state.usageModelFallback,
          { servedModel: state.responseModel, confirmedProviderFallback: true },
        );
      }
      if (state.fallbackServed && state.responseModel) {
        ctx.chatLogger?.recordModelFallback({
          requested,
          served: state.responseModel,
          chain:
            requested === DEEPSEEK_1214_SLUG
              ? [DEEPSEEK_1017_SLUG, ...fallbackSlugs.slice(0, 2)]
              : fallbackSlugs,
          model: activeStepModelName,
        });
      }
      ctx.chatLogger?.setStreamResponse(
        state.responseModel,
        state.streamUsage,
        openRouterMetadata,
      );

      await refundProviderContentBlockedIfSettled({
        finishReason,
        settled: true,
      });

      if (
        historyEnabled &&
        pendingHistorySave &&
        historyRevision !== undefined &&
        !abortSignal.aborted &&
        state.streamFinishReason === "stop"
      ) {
        const source = [
          ...pendingHistorySave.sourceBase,
          ...pendingHistorySave.responseMessages.slice(
            pendingHistorySave.sourceResponseCursor,
          ),
        ];
        const digests = sourceMessageDigests(source);
        const replay = [
          ...pendingHistorySave.lastHistoryRequest,
          ...pendingHistorySave.responseMessages
            .slice(pendingHistorySave.lastHistoryResponseCursor)
            .map(sanitizeToolResultAuthorization),
        ];
        if (
          digests.length === source.length &&
          isReplayableTextHistory(replay)
        ) {
          const historyToSave: ModelHistorySnapshot = {
            version: 1,
            identity: historyIdentity,
            source: digests,
            messages: replay,
            system: frozenSystemPrompt,
          };
          // Accounting/cleanup above must never wait on optional replay storage.
          // The database wrapper also bounds the work if no registrar is available.
          historyTelemetry.save = "pending";
          const save = saveModelHistory(
            ctx.chatId,
            ctx.userId,
            historyRevision,
            ctx.streamStartTime,
            historyToSave,
          )
            .then((result) => {
              historyTelemetry.save = result;
            })
            .catch((error) => {
              historyTelemetry.save =
                error instanceof ModelHistoryTimeoutError ? "timeout" : "error";
            });
          if (ctx.registerBackgroundWork) ctx.registerBackgroundWork(save);
          else await save;
        }
      }
    },

    onError: async ({ error }) => {
      closePreparedCompaction("cancel");
      // Some transports report a disconnect while settling an aborted stream.
      // Keep errors observed before Stop, but do not create a provider failure
      // from a callback that begins after the caller has canceled the request.
      if (ctx.abortController.signal.aborted) {
        await refundProviderContentBlockedIfSettled({ error, settled: false });
        if (
          !isProviderContentBlockedFinishReasonError(error) &&
          !ctx.usageTracker.hasUsage
        ) {
          await ctx.usageRefundTracker.refund();
        }
        await ptySessionManager
          .closeAll(ctx.chatId, closeAllOptions)
          .catch((err) =>
            console.error(
              "[agent-stream] PTY closeAll (canceled error) failed:",
              err,
            ),
          );
        return;
      }
      state.providerError = error;
      const errorOpenRouterMetadata = extractOpenRouterMetadataFromError(error);
      state.providerErrorMetadata = errorOpenRouterMetadata;
      state.openRouterMetadata = mergeOpenRouterMetadata(
        errorOpenRouterMetadata,
        state.openRouterMetadata,
      );
      ctx.chatLogger?.setModelResponse?.(undefined, state.openRouterMetadata);
      await refundProviderContentBlockedIfSettled({
        error,
        settled: false,
      });
      if (
        streamHasImageViewResults &&
        isProviderMultimodalToolResultRejectionError(error)
      ) {
        state.providerRejectedMultimodalToolResults = true;
      }
      const overflowKind = classifyProviderOverflowError(error);
      if (overflowKind) {
        state.stoppedDueToTokenExhaustion = true;
        state.streamFinishReason = TOKEN_EXHAUSTION_FINISH_REASON;
        console.warn("[agent-stream] provider overflow detected", {
          overflowKind,
          chatId: ctx.chatId,
          model: activeStepModelName,
          hadSummarization: ctx.summarizationTracker.hasSummarized,
        });
      }
      if (
        !isProviderContentBlockedFinishReasonError(error) &&
        ctx.mode !== "agent" &&
        !ctx.usageTracker.hasUsage
      ) {
        await ctx.usageRefundTracker.refund();
      }
      await ptySessionManager
        .closeAll(ctx.chatId, closeAllOptions)
        .catch((err) =>
          console.error("[agent-stream] PTY closeAll (onError) failed:", err),
        );

      // The generation endpoint can lag the stream failure. Keep it out of the
      // latency-sensitive /api/chat path and run it only after refunds/cleanup.
      if (
        ctx.endpoint !== "/api/chat" &&
        errorOpenRouterMetadata.openrouter_generation_id &&
        (!errorOpenRouterMetadata.openrouter_request_id ||
          !errorOpenRouterMetadata.openrouter_upstream_id ||
          !errorOpenRouterMetadata.provider_name)
      ) {
        const generationMetadata = await fetchOpenRouterGenerationMetadata(
          errorOpenRouterMetadata.openrouter_generation_id,
        );
        state.providerErrorMetadata = mergeOpenRouterMetadata(
          errorOpenRouterMetadata,
          generationMetadata,
        );
        state.openRouterMetadata = mergeOpenRouterMetadata(
          errorOpenRouterMetadata,
          mergeOpenRouterMetadata(generationMetadata, state.openRouterMetadata),
        );
      }

      if (!isXaiSafetyError(error)) {
        const fallbackSlugs = getFallbackSlugs(activeStepModelName, ctx.mode, {
          hasMultimodalToolResults: streamHasImageViewResults,
          selectedModelOverride: ctx.selectedModelOverride,
          subscription: ctx.subscription,
        });
        ctx.chatLogger?.recordProviderError(error, {
          mode: ctx.mode,
          model: activeStepModelName,
          requestedModelSlug: lastRequestedSlug,
          fallbackModelSlugs:
            fallbackSlugs.length > 0 ? fallbackSlugs : undefined,
          userId: ctx.userId,
          subscription: ctx.subscription,
          providerRequest: latestProviderRequestDiagnostics && {
            ...latestProviderRequestDiagnostics,
            failed_image_reference:
              rejectedRequestSource &&
              getProviderFailedImageReferenceDiagnostics(
                error,
                rejectedRequestSource.messages,
                state.finalMessages,
              ),
          },
          openRouterMetadata: state.providerErrorMetadata,
        });
      }
    },

    onAbort: async ({ steps }) => {
      closePreparedCompaction("cancel");
      if (
        ctx.abortController.signal.reason instanceof LocalConnectionLostError
      ) {
        state.streamFinishReason = LOCAL_CONNECTION_LOST_FINISH_REASON;
      } else if (
        ctx.abortController.signal.reason instanceof
        BrowserHandoffAbandonedError
      ) {
        state.streamFinishReason = BROWSER_HANDOFF_ABANDONED_FINISH_REASON;
      }
      recordAssistantContentLoopAbortState(steps);
      await refundProviderContentBlockedIfSettled({
        error: state.providerError,
        finishReason: state.streamFinishReason,
        settled: true,
      });
      await ptySessionManager
        .closeAll(ctx.chatId, closeAllOptions)
        .catch((err) =>
          console.error("[agent-stream] PTY closeAll (onAbort) failed:", err),
        );
    },
  });
}
