import {
  getPooledResumableStreamContext,
  setupChatStreamResumption,
} from "@/lib/api/chat-stream-resumption";
import { createSseStreamResponse } from "@/lib/api/sse-compression";
import { optimizeUiStreamForWire } from "@/lib/chat/ui-stream-wire-optimizer";
import { isFindingRetestsEnabled } from "@/lib/findings/retest-policy";
import {
  getLatestUserTaskText,
  isNotesRelevantRecallEnabled,
} from "@/lib/notes/recall";
import { isFindingHuntsEnabled } from "@/lib/findings/hunt-policy";
import { isFindingBountyReportEnabled } from "@/lib/findings/bounty-policy";
import { createChatFinishObserver } from "@/lib/api/chat-finish-observer";
import { markLoopRecoveryCheckpoint } from "@/lib/chat/message-reconciliation";
import { resolvePaidProAutoModel } from "@/lib/ai/paid-model-routing";
import { isExpandedAgentContextEligible } from "@/lib/experiments/agent-model-context";
import { getAgentContextPolicy } from "@/lib/ai/agent-context-budget";
import { isInferenceCyberModel } from "@/lib/ai/inference";
import {
  enforceRegionalSubscriptionFirst,
  subscriptionFirstCountryFromRequest,
} from "@/lib/experiments/regional-subscription-first.server";
import { formatToolStreamError } from "@/lib/chat/tool-stream-error";
import { hasCompletedAssistantText } from "@/lib/analytics/free-activation";
import {
  enforceFreeAgentActivationAskAdmission,
  evaluateFreeAgentActivation,
  isFinalAssistantSaveReceipt,
  parseDeferredRegenerateAssistantIds,
  persistThenRecordFreeAgentAskResponse,
  type FreeAgentActivationEnrollment,
} from "@/lib/activation/free-agent-activation.server";
import {
  appendProviderEmptyResponseFailure,
  getProviderOutputDiagnostics,
  hasUncertainProviderToolOutcome,
  isTerminalEmptyAssistantResponse,
  prepareProviderDisconnectContinuation,
  prepareAgentLoopContinuation,
  AGENT_LOOP_CONTINUATION_PROMPT,
  PROVIDER_DISCONNECT_CONTINUATION_PROMPT,
} from "@/lib/chat/agent-long-provider-retry";
import { createProviderErrorDeferral } from "@/lib/chat/provider-error-stream";
import { isTrustedBrowserHandoffReadFailure } from "@/lib/ai/browser-handoff/read-error";
import { selectTaskOutcomeSurvey } from "@/lib/feedback/select-task-outcome";
import { evaluateAbliteratedModel } from "@/lib/experiments/abliterated-model";
import { AbliteratedModelTelemetry } from "@/lib/analytics/abliterated-model";
import {
  createUIMessageStream,
  generateId,
  JsonToSseTransformStream,
} from "ai";
import { systemPrompt } from "@/lib/system-prompt";
import { getResumeSection } from "@/lib/system-prompt/resume";
import {
  AGENT_MAX_STREAM_DURATION_MS,
  BUDGET_EXHAUSTION_FINISH_REASON,
  getAgentAutoContinueStopSource,
} from "@/lib/chat/stop-conditions";
import { createTools } from "@/lib/ai/tools";
import { ptySessionManager } from "@/lib/ai/tools/utils/pty-session-manager";
import { generateTitleFromUserMessageWithWriter } from "@/lib/actions";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import type {
  LimitRescueRequest,
  Todo,
  SandboxPreference,
  SelectedModel,
  RateLimitInfo,
} from "@/types";
import {
  canUseExtraUsage,
  coerceSelectedModel,
  isLimitRescueRequest,
  normalizeMaxModelForSubscription,
  normalizeSelectedModelOverrideForSubscription,
  withExtraUsageBillingForModel,
} from "@/types";
import { getBaseTodosForRequest } from "@/lib/utils/todo-utils";
import {
  acquireFreeRunConcurrencyLock,
  checkFreeMonthlyCostLimit,
  checkRateLimit,
  deductUsage,
  deductUsageDelta,
  addUsageDeductionDelta,
  createUsageSettlementState,
  getUsageSettlementInitialDeduction,
  getUnsettledUsagePoints,
  getPaidDailyFreeAllowanceStatus,
  hasPaidDailyFreeAllowanceConsent,
  paidDailyFreeAllowanceStatusToMetadata,
  recordPaidDailyFreeAllowanceCost,
  recordFreeMonthlyCost,
  replaceUsageSettlementState,
  reservePaidDailyFreeAllowanceRequest,
  shouldSettleUsageMidRun,
  type PaidDailyFreeAllowanceReservation,
  UsageRefundTracker,
} from "@/lib/rate-limit";
import {
  BudgetMonitor,
  captureBudgetSnapshot,
} from "@/lib/chat/budget-monitor";
import { UsageTracker } from "@/lib/usage-tracker";
import type { UsageLogPersistence } from "@/lib/db/actions";
import {
  getMaxTokensForSubscription,
  safeCountTokens,
} from "@/lib/token-utils";
import { ChatSDKError } from "@/lib/errors";
import PostHogClient from "@/app/posthog";
import {
  checkFreeCostCapWithExposure,
  freeAllowancePolicyForAssignment,
  resolveFreeAllowanceResetAssignment,
} from "@/lib/experiments/free-allowance-reset";
import { getRegionalExecutionContextForVercelRequest } from "@/lib/api/trigger-region";
import {
  captureAgentBudgetAbort,
  captureAgentCompletionAnalytics,
  captureToolCalls,
  captureIncompleteUsageCost,
  captureUsageCost,
  captureUsageSettlement,
  createChatLogger,
  resolveAgentAbortSource,
  shutdownPostHog,
  type ChatLogger,
} from "@/lib/api/chat-logger";
import {
  KIMI_MAX_REASONING_EFFORT,
  shouldUseMaxKimiReasoning,
} from "@/lib/ai/kimi-reasoning";
import {
  countFileAttachments,
  stripImageAttachments,
  sendRateLimitWarnings,
  isProviderApiError,
  computeContextUsage,
  isContextUsageEnabled,
  SummarizationTracker,
  appendSystemReminderToLastUserMessage,
  injectNotesIntoMessages,
  assertFreeAgentGates,
  assertChatModeAccess,
  buildExtraUsageConfig,
  estimatePreflightInputTokens,
  getContentFilterRetryModel,
  getRetryFallbackModel,
  isAutoModelSelectionForRetry,
  isExplicitDeepSeekProSelectionForRetry,
  resolveServedModelForCostAccounting,
  shouldRetryAbliterationError,
} from "@/lib/api/chat-stream-helpers";
import { geolocation } from "@vercel/functions";
import { AbliterationVisionError } from "@/lib/chat/abliteration-vision";
import { NextRequest } from "next/server";
import {
  commitFreeAskRegenerateChain,
  getMessagesByChatId,
  getNotes,
  getUserCustomization,
  handleInitialChatAndUserMessage,
  prepareForNewStream,
  saveMessage,
  updateChat,
  updateChatTitle,
  validateFreeAskRegenerateChain,
} from "@/lib/db/actions";
import {
  createCancellationSubscriber,
  createPreemptiveTimeout,
} from "@/lib/utils/stream-cancellation";
import { v4 as uuidv4 } from "uuid";
import { processChatMessages, selectModel } from "@/lib/chat/chat-processor";
import { cacheAuxiliaryVisionDescription } from "@/lib/utils/file-transform-utils";
import {
  createVisionSummaryRecoveryController,
  describeImageAttachmentsWithAuxiliaryVision,
  describeImageWithAuxiliaryVision,
  getAuxiliaryVisionRecoveryFailureDiagnostic,
} from "@/lib/chat/auxiliary-vision";
import { summarizeIncompleteToolParts } from "@/lib/chat/tool-abort-utils";
import {
  hasVisibleAssistantContent,
  shouldSkipAbortedMessageSave,
  shouldUseUpdateOnlyForAbortedSave,
} from "@/lib/chat/abort-persistence";
import {
  BACKGROUND_WORK_DRAIN_TIMEOUT_MS,
  drainBackgroundWork,
} from "@/lib/chat/background-work-drain";
import { createTrackedProvider } from "@/lib/ai/providers";
import {
  getSandboxUploadFailureMetadata,
  getSandboxUploadUserMessage,
  recoverProviderVisibleImagesAfterSandboxUploadFailure,
  uploadSandboxFiles,
  getUploadBasePath,
  rewriteSandboxFilePathsInMessages,
  stripLocalDesktopSourcePaths,
} from "@/lib/utils/sandbox-file-utils";
import {
  getEmptyProcessedMessagesCause,
  getEmptyProcessedMessagesMetadata,
} from "@/lib/utils/local-attachment-messages";
import { after } from "next/server";
import {
  writeUploadStartStatus,
  writeUploadCompleteStatus,
  writeAutoContinue,
} from "@/lib/utils/stream-writer-utils";
import { Id } from "@/convex/_generated/dataModel";
import { phLogger } from "@/lib/posthog/server";
import {
  evaluateProPlusMaxIncluded,
  includesMaxForProPlus,
} from "@/lib/experiments/pro-plus-max-included";
import type { ExperimentAnalyticsContext } from "@/lib/analytics/experiment-context";
import { PAID_FUNNEL_EVENTS } from "@/lib/analytics/paid-funnel";
import { readAnalyticsRequestContext } from "@/lib/analytics/request-context";
import { buildAgentStepLimitTelemetry } from "@/lib/analytics/agent-step-limit-telemetry";
import {
  evaluateFlashRouting,
  getActiveFlashRoutingAssignment,
  createFlashRoutingExposureRecorder,
} from "@/lib/experiments/flash-routing";
import { isEligibleForDirectGlmVision } from "@/lib/chat/auxiliary-vision-eligibility";
import {
  capturePaidDailyFreeAllowanceServerEvent,
  createPaidDailyFreeAllowanceBudgetSnapshot,
  createPaidDailyFreeAllowanceRateLimitInfo,
  createPaidDailyFreeAllowanceUsageLogContext,
  getPaidDailyFreeAllowanceModel,
  getRateLimitErrorCapReason,
} from "@/lib/api/paid-daily-free-allowance-rescue";
import {
  createProviderContentBlockedFinishReasonError,
  extractErrorDetails,
  getProviderErrorCategory,
  getProviderStatusCode,
  getUserFriendlyProviderError,
  isProviderContentFilterFinishReason,
  isRetriableProviderStreamDisconnectError,
} from "@/lib/utils/error-utils";
import { getFailedOpenRouterProviderSlug } from "@/lib/api/provider-terminal-error";
import {
  getPaidRecoveryBillingRateCap,
  isPaidDeepSeekRecoveryModel,
} from "@/lib/chat/paid-deepseek-recovery";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";
import { messagesNeedMaxVisionModel } from "@/lib/ai/max-text-model";
import {
  requireChatId,
  requireChatMessagesArray,
  requireOptionalIdentifier,
  requireRetiredTemporaryFieldAbsent,
  requireVercelChatMode,
} from "@/lib/api/chat-request-validation";
import { resolveProjectExecutionContext } from "@/lib/chat/project-context";
import { isDesktopPreference } from "@/lib/sandbox/environment";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { canUseSchedules } from "@/lib/schedules/access";
import {
  createAgentStream,
  initAgentStreamState,
  recordExplicitModelFallback,
  resetServedModelTelemetryForRetry,
  retryUsesDifferentModel,
  type AgentStreamContext,
} from "@/lib/api/agent-stream-runner";
import {
  assertLocalSandboxFallbackAllowed,
  getSandboxFallbackPromptReminder,
  prepareSandboxContextForPrompt,
  writeSandboxFallbackEvent,
} from "@/lib/ai/tools/utils/sandbox-fallback";
import {
  omitImageViewToolResultsForProviderRetry,
  omitTrailingStepStartAssistantMessage,
  uiMessagesContainImageViewResult,
} from "@/lib/chat/multimodal-tool-result-recovery";
import {
  detectAssistantContentLoopFromParts,
  getProviderRetryUsageOptions,
  shouldRetryProviderStreamAfterNonDurableOutputLimit,
  shouldRetryProviderStreamAfterReasoningOnlyOutput,
  shouldRetryProviderStreamAfterInterruptedToolInput,
  shouldRetryProviderStreamWithFallback,
} from "@/lib/chat/agent-long-provider-retry";
import { FREE_RUN_LOCK_TTL_SECONDS } from "@/lib/rate-limit/free-config";

function getStreamContext() {
  try {
    return getPooledResumableStreamContext({ waitUntil: after });
  } catch (_) {
    return null;
  }
}

export { getStreamContext };

export const createChatHandler = () => {
  return async (req: NextRequest) => {
    const endpoint = "/api/chat" as const;
    const incomingRequestId =
      req.headers.get("x-vercel-id") ??
      req.headers.get("x-request-id") ??
      undefined;
    let preemptiveTimeout:
      ReturnType<typeof createPreemptiveTimeout> | undefined;

    // Track usage deductions for refund on error
    const usageRefundTracker = new UsageRefundTracker();

    // Wide event logger for structured logging
    let chatLogger: ChatLogger | undefined;
    let outerChatId: string | undefined;
    let posthog: ReturnType<typeof PostHogClient> = null;
    let releaseFreeRunLock: (() => Promise<void>) | undefined;
    let paidDailyFreeAllowanceUserId: string | undefined;
    let paidDailyFreeAllowanceReservation:
      PaidDailyFreeAllowanceReservation | undefined;
    let paidDailyFreeAllowanceFinalized = false;
    let paidDailyFreeAllowanceUsageTracker: UsageTracker | undefined;
    // Set once the request's cost sources exist; reports known costs when the
    // normal usage cost capture did not happen. Never affects billing.
    let reportIncompleteAskUsageCost:
      ((failureStage: "setup" | "settlement") => Promise<void>) | undefined;
    const releasePaidDailyFreeAllowanceReservation = async () => {
      if (
        !paidDailyFreeAllowanceUserId ||
        !paidDailyFreeAllowanceReservation ||
        paidDailyFreeAllowanceFinalized
      ) {
        return;
      }
      const result = await recordPaidDailyFreeAllowanceCost(
        paidDailyFreeAllowanceUserId,
        0,
        paidDailyFreeAllowanceReservation,
      );
      paidDailyFreeAllowanceFinalized = result.recorded;
      if (!result.recorded) {
        phLogger.warn("Paid daily free allowance lease release failed", {
          userId: paidDailyFreeAllowanceUserId,
          chatId: outerChatId,
          endpoint,
          cost_record_failure_reason: result.unavailableReason,
        });
      }
    };
    const releaseFreeRunLockOnce = async () => {
      const release = releaseFreeRunLock;
      if (!release) return;
      releaseFreeRunLock = undefined;
      await release();
    };

    try {
      const rawRequestBody: unknown = await req.json();
      requireRetiredTemporaryFieldAbsent(rawRequestBody);

      const {
        messages,
        mode: rawMode,
        todos,
        chatId: rawChatId,
        regenerate,
        sandboxPreference,
        selectedModel: rawSelectedModel,
        isAutoContinue: rawIsAutoContinue,
        isAutomaticContinuation: rawIsAutomaticContinuation,
        useClientMessagesForRegenerate,
        limitRescue: rawLimitRescue,
        projectId: rawProjectId,
        deferredRegenerateAssistantIds: rawDeferredRegenerateAssistantIds,
      } = rawRequestBody as {
        messages: unknown;
        mode: unknown;
        chatId: unknown;
        todos?: Todo[];
        regenerate?: boolean;
        sandboxPreference?: SandboxPreference;
        selectedModel?: string;
        isAutoContinue?: boolean;
        isAutomaticContinuation?: boolean;
        useClientMessagesForRegenerate?: boolean;
        limitRescue?: unknown;
        projectId?: unknown;
        deferredRegenerateAssistantIds?: unknown;
      };
      const mode = requireVercelChatMode(rawMode);
      const chatId = requireChatId(rawChatId);
      const deferredRegenerateAssistantIds =
        parseDeferredRegenerateAssistantIds(rawDeferredRegenerateAssistantIds, {
          regenerate: regenerate === true,
        });
      const analyticsRequestContext = readAnalyticsRequestContext(req.headers);
      const requestedProjectId = requireOptionalIdentifier(
        "projectId",
        rawProjectId,
      );
      // Only Agent turns continue automatically. On Ask the flag is just
      // client input, which must not hide the user's turn or exempt the
      // reply from free Ask accounting.
      const isAutoContinue = isAgentMode(mode) && rawIsAutoContinue === true;
      const isAutomaticContinuation =
        isAutoContinue && rawIsAutomaticContinuation === true;
      outerChatId = chatId;

      const limitRescue: LimitRescueRequest | undefined = isLimitRescueRequest(
        rawLimitRescue,
      )
        ? rawLimitRescue
        : undefined;

      chatLogger = createChatLogger({
        chatId,
        endpoint,
        requestId: incomingRequestId,
      });
      const requestId = chatLogger.getRequestId();
      chatLogger.setRequestDetails({
        mode,
        isRegenerate: !!regenerate,
      });
      const requestMessages = requireChatMessagesArray(messages);

      const identity = await getUserIDAndPro(req);
      const {
        userId,
        subscription,
        organizationId,
        freeQuotaSubject: legacyQuotaSubject,
        freeUsageQuotaSubject,
        analyticsAccountCohort,
        accountCreatedAt,
      } = identity;
      const freeQuotaSubject = freeUsageQuotaSubject ?? legacyQuotaSubject;
      paidDailyFreeAllowanceUserId = userId;
      const freeUsageSubject = freeQuotaSubject ?? userId;
      // Never rejects; overlaps the remaining preflight and is awaited only
      // at the cost-cap check, where exposure is recorded.
      const freeAllowanceResetAssignmentPromise =
        subscription === "free"
          ? resolveFreeAllowanceResetAssignment({
              posthog: (posthog ??= PostHogClient()),
              userId,
              subscription,
              freeUsageSubject,
              accountCreatedAt,
              analyticsAccountCohort,
            })
          : Promise.resolve(undefined);
      let selectedModelOverride: SelectedModel | undefined =
        normalizeSelectedModelOverrideForSubscription(
          coerceSelectedModel(rawSelectedModel ?? null),
          subscription,
        );
      await assertUserCanMakeCostIncurringRequest(userId, {
        retryNetworkFailure: true,
        signal: req.signal,
      });
      await enforceRegionalSubscriptionFirst({
        userId,
        subscription,
        country: subscriptionFirstCountryFromRequest(req),
        surface: "ask",
      });
      usageRefundTracker.setUser(userId, subscription, organizationId);
      assertChatModeAccess({ mode, subscription });
      if (deferredRegenerateAssistantIds && subscription !== "free") {
        throw new ChatSDKError(
          "bad_request:api",
          "Deferred regeneration is only available for free Ask requests.",
          {
            invalid_request_field: "deferredRegenerateAssistantIds",
            invalid_request_field_reason: "free_ask_only",
          },
        );
      }
      let freeAgentActivation: FreeAgentActivationEnrollment | undefined;
      if (subscription === "free") {
        const lock = await acquireFreeRunConcurrencyLock(
          freeUsageSubject,
          FREE_RUN_LOCK_TTL_SECONDS,
        );
        releaseFreeRunLock = lock.release;
        // Under the run lock and before quota or provider work, so parallel
        // tabs cannot pass the introduction limit. This route is Ask-only.
        freeAgentActivation = await evaluateFreeAgentActivation({
          request: req,
          identity,
          posthog: (posthog ??= PostHogClient()),
        });
        await enforceFreeAgentActivationAskAdmission(freeAgentActivation);
      }
      const userLocation = geolocation(req);
      const { triggerRegion: executionRegion, requestRegionClass } =
        getRegionalExecutionContextForVercelRequest(req, userLocation);

      // Add user context to logger (only region, not full location for privacy)
      chatLogger.setUser({
        id: userId,
        subscription,
        region: userLocation?.region,
      });

      assertFreeAgentGates({
        mode,
        subscription,
        sandboxPreference,
      });

      // Pre-emptive abort fires before Vercel's hard request timeout so we
      // can flush logs and refund usage; agent mode uses elapsedTimeExceeds.
      const userStopSignal = new AbortController();
      if (!isAgentMode(mode)) {
        preemptiveTimeout = createPreemptiveTimeout({
          chatId,
          endpoint,
          abortController: userStopSignal,
          requestId,
          userId,
          getLogContext: () => chatLogger?.getDiagnosticContext() ?? {},
        });
      }

      // These reads only depend on the authenticated user, so overlap them
      // instead of paying one Convex round-trip after another before the
      // model call. Mirrors the Trigger agent route's preflight.
      const agentModelContextEnabled = isExpandedAgentContextEligible(
        subscription,
        mode,
        selectedModelOverride,
      );
      const [userCustomization, fetched] = await Promise.all([
        getUserCustomization({ userId }),
        getMessagesByChatId({
          chatId,
          userId,
          subscription,
          newMessages: requestMessages,
          regenerate,
          mode,
          agentContextPolicy: getAgentContextPolicy({
            subscription,
            mode,
            selectedModelOverride,
          }),
          useClientMessagesForRegenerate,
        }),
      ]);
      const { chat, isNewChat, fileTokens } = fetched;

      // Notes are injected right before streaming. Start the fetch now so it
      // overlaps the remaining preflight instead of adding a serial
      // round-trip at the end. getNotes never rejects (it returns [] on error).
      const shouldIncludeNotes = userCustomization?.include_notes ?? true;
      // Relevant recall uses the same eligibility as the notes tools, so the
      // free Ask path keeps its existing behavior. Evaluated once per request.
      const notesRecallAssignment =
        shouldIncludeNotes && (subscription !== "free" || isAgentMode(mode))
          ? isNotesRelevantRecallEnabled(userId)
          : Promise.resolve(false);
      const preloadedNotes = shouldIncludeNotes
        ? notesRecallAssignment.then((recall) =>
            recall ? [] : getNotes({ userId, subscription }),
          )
        : undefined;

      const [projectContext, baseExtraUsageConfig] = await Promise.all([
        resolveProjectExecutionContext({
          chat,
          requestedProjectId,
          userId,
          mode,
          sandboxPreference,
        }),
        buildExtraUsageConfig({
          userId,
          subscription,
          userCustomization,
          organizationId,
        }),
      ]);
      const truncatedMessages =
        subscription === "free"
          ? stripImageAttachments(fetched.truncatedMessages)
          : fetched.truncatedMessages;

      let baseTodos: Todo[] = getBaseTodosForRequest(
        (chat?.todos as unknown as Todo[]) || [],
        { regenerate },
      );
      const extraUsageAvailable = canUseExtraUsage(baseExtraUsageConfig);
      const maxIncluded = includesMaxForProPlus(
        subscription === "pro-plus" && selectedModelOverride === "hackerai-max"
          ? await evaluateProPlusMaxIncluded({
              posthog: (posthog ??= PostHogClient()),
              userId,
              subscription,
            })
          : undefined,
        subscription,
      );
      selectedModelOverride =
        normalizeMaxModelForSubscription(selectedModelOverride, subscription, {
          extraUsageAvailable,
          maxIncluded,
        }) ?? undefined;
      const extraUsageConfig = withExtraUsageBillingForModel(
        baseExtraUsageConfig,
        selectedModelOverride,
        subscription,
        { maxIncluded },
      );
      const attachmentCounts = countFileAttachments(truncatedMessages);
      const directGlmVisionEnabled =
        (isAgentMode(mode) || attachmentCounts.imageCount > 0) &&
        isEligibleForDirectGlmVision({
          subscription,
          selectedModelOverride,
        });
      await handleInitialChatAndUserMessage({
        chatId,
        userId,
        messages: stripLocalDesktopSourcePaths(truncatedMessages),
        regenerate,
        chat,
        isHidden: isAutoContinue ? true : undefined,
        projectId: projectContext.projectId,
      });

      // The weekly window is frozen for this request's check and settlement.
      const freeAllowanceResetAssignment =
        await freeAllowanceResetAssignmentPromise;
      const freeAllowance = freeAllowancePolicyForAssignment(
        freeAllowanceResetAssignment,
      );
      const freeMonthlyBudgetSnapshot =
        subscription === "free"
          ? await checkFreeCostCapWithExposure(
              () =>
                checkFreeMonthlyCostLimit(
                  freeUsageSubject,
                  undefined,
                  freeAllowance,
                ),
              {
                posthog,
                userId,
                assignment: freeAllowanceResetAssignment,
                surface: isAgentMode(mode) ? "agent" : "ask",
                mode,
                dedupeId: requestId,
              },
            )
          : null;

      // Free ask: pre-flight rate-limit before any token counting/model work.
      const freeAskRateLimitInfo =
        mode === "ask" && subscription === "free"
          ? await checkRateLimit(
              userId,
              mode,
              subscription,
              undefined,
              undefined,
              undefined,
              undefined,
              freeQuotaSubject,
            )
          : null;

      const uploadBasePath = isAgentMode(mode)
        ? getUploadBasePath(sandboxPreference)
        : undefined;

      let {
        processedMessages,
        selectedModel,
        sandboxFiles,
        platformAuthorized,
        moderationChecked,
        allowsFreeAbliteration,
      } = await processChatMessages({
        messages: truncatedMessages,
        mode,
        userId,
        subscription,
        uploadBasePath,
        modelOverride: selectedModelOverride,
        extraUsageAvailable,
        maxIncluded,
        allowLocalDesktopFiles:
          isAgentMode(mode) && isDesktopPreference(sandboxPreference ?? "e2b"),
        directGlmVisionEnabled,
        chatId,
        requestId,
      });

      // Empty after processing → providers reject the request before the route can stream.
      if (!processedMessages || processedMessages.length === 0) {
        throw new ChatSDKError(
          "bad_request:api",
          getEmptyProcessedMessagesCause(truncatedMessages),
          getEmptyProcessedMessagesMetadata(truncatedMessages, {
            regenerate: !!regenerate,
            isAutoContinue: !!isAutoContinue,
            sandboxPreference,
          }),
        );
      }

      const assistantMessageId = uuidv4();
      // Keep the entitled Max baseline stable while shared security steps run.
      const maxBaselineModel =
        selectedModelOverride === "hackerai-max" ? selectedModel : undefined;
      const abliteratedExperiment = await evaluateAbliteratedModel({
        inferenceEnvironment:
          process.env.VERCEL_ENV === "production" ||
          process.env.VERCEL_ENV === "preview"
            ? process.env.VERCEL_ENV
            : undefined,
        posthog: (posthog ??= PostHogClient()),
        userId,
        selectedModel,
        subscription,
        mode,
        selectedModelOverride,
        moderationEligible: platformAuthorized,
        allowsFreeAbliteration,
        newUserTurn: !regenerate && !isAutoContinue,
        moderationChecked,
        messages: truncatedMessages,
        limitRescue: Boolean(limitRescue),
        diagnosticContext: {
          chatId,
          requestId,
          logAll: process.env.VERCEL_ENV === "preview",
        },
      });
      if (abliteratedExperiment) selectedModel = abliteratedExperiment.modelKey;

      const abliteratedTelemetry = abliteratedExperiment
        ? new AbliteratedModelTelemetry(posthog, userId, {
            assignment: abliteratedExperiment,
            messageId: assistantMessageId,
            chatId,
            mode,
            subscription,
            selectedModelOverride,
            release: process.env.VERCEL_GIT_COMMIT_SHA,
          })
        : undefined;

      const taskOutcomeSurvey = await selectTaskOutcomeSurvey({
        assignment: abliteratedExperiment,
        selectedModelOverride,
        posthog,
        userId,
        chatId,
        messageId: assistantMessageId,
        mode,
        subscription,
      });

      selectedModel = resolvePaidProAutoModel({
        userId,
        subscription,
        selectedModel,
        selectedModelOverride,
        limitRescue: Boolean(limitRescue),
        modelPolicyActive: Boolean(abliteratedExperiment),
      });
      let requestHasImages =
        countFileAttachments(fetched.truncatedMessages).imageCount > 0 ||
        uiMessagesContainImageViewResult(processedMessages);
      const flashRoutingAssignment = await evaluateFlashRouting({
        posthog,
        userId,
        mode,
        subscription,
        selectedModel,
        hasImages: requestHasImages,
        limitRescue: Boolean(limitRescue),
        modelPolicyActive: Boolean(abliteratedExperiment),
      });
      if (flashRoutingAssignment)
        selectedModel = flashRoutingAssignment.modelKey;
      const findingRetestAssignment = isAgentMode(mode)
        ? isFindingRetestsEnabled(userId)
        : Promise.resolve(false);
      // Ask never receives hunt tools.
      const findingHuntAssignment = isAgentMode(mode)
        ? isFindingHuntsEnabled(userId)
        : Promise.resolve(false);
      // Ask never receives the bug bounty report tool.
      const findingBountyReportAssignment = isAgentMode(mode)
        ? isFindingBountyReportEnabled(userId)
        : Promise.resolve(false);
      const scheduleToolsEnabled =
        isAgentMode(mode) && canUseSchedules(subscription);
      const notesEnabled =
        (subscription !== "free" || isAgentMode(mode)) &&
        (userCustomization?.include_notes ?? true);

      const estimatedInputTokens = await estimatePreflightInputTokens({
        mode,
        subscription,
        userId,
        selectedModel,
        selectedModelOverride,
        userCustomization,
        truncatedMessages,
      });

      // PostHog client for analytics.
      posthog ??= PostHogClient();
      const cloudSandboxSelection = {
        provider: "e2b",
        reason: "e2b_only",
      } as const;

      const fileCounts = countFileAttachments(truncatedMessages);
      const chatLogContext = {
        messageCount: truncatedMessages.length,
        estimatedInputTokens,
        isNewChat,
        fileCount: fileCounts.totalFiles,
        imageCount: fileCounts.imageCount,
        notesEnabled,
      };
      chatLogger.setChat(chatLogContext, selectedModel);

      let rateLimitInfo: RateLimitInfo;

      try {
        rateLimitInfo =
          freeAskRateLimitInfo ??
          (await checkRateLimit(
            userId,
            mode,
            subscription,
            estimatedInputTokens,
            extraUsageConfig,
            selectedModel,
            organizationId,
            freeQuotaSubject,
          ));
      } catch (error) {
        if (!(error instanceof ChatSDKError)) {
          throw error;
        }

        const capReason = getRateLimitErrorCapReason(error);
        if (capReason !== "monthly_exhausted") {
          if (limitRescue) {
            capturePaidDailyFreeAllowanceServerEvent({
              event: PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceBlocked,
              userId,
              subscription,
              mode,
              chatId,
              endpoint,
              extra: {
                blocked_reason: "not_monthly_exhausted",
                cap_reason: capReason,
              },
            });
          }
          throw error;
        }

        const allowanceContext = {
          userId,
          subscription,
          mode,
          capReason,
          hasAttachments: fileCounts.totalFiles > 0,
          selectedModel: selectedModelOverride ?? null,
        };
        const allowanceStatus =
          await getPaidDailyFreeAllowanceStatus(allowanceContext);
        const allowanceMetadata =
          paidDailyFreeAllowanceStatusToMetadata(allowanceStatus);
        error.metadata = {
          ...error.metadata,
          paidDailyFreeAllowance: allowanceMetadata,
        };

        if (!hasPaidDailyFreeAllowanceConsent(allowanceStatus, limitRescue)) {
          throw error;
        }

        const allowanceReservation = await reservePaidDailyFreeAllowanceRequest(
          allowanceContext,
          { requireExistingConsent: !limitRescue },
        );
        error.metadata = {
          ...error.metadata,
          paidDailyFreeAllowance: paidDailyFreeAllowanceStatusToMetadata(
            allowanceReservation.status,
          ),
        };

        if (!allowanceReservation.allowed) {
          capturePaidDailyFreeAllowanceServerEvent({
            event: PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceBlocked,
            userId,
            subscription,
            mode,
            chatId,
            endpoint,
            reservation: allowanceReservation,
            extra: {
              blocked_reason:
                allowanceReservation.blockReason ??
                allowanceReservation.status.unavailableReason,
              cap_reason: capReason,
            },
          });
          throw error;
        }

        paidDailyFreeAllowanceReservation = allowanceReservation;
        selectedModel = getPaidDailyFreeAllowanceModel(mode);
        chatLogger.setChat(chatLogContext, selectedModel);
        rateLimitInfo =
          createPaidDailyFreeAllowanceRateLimitInfo(allowanceReservation);
        capturePaidDailyFreeAllowanceServerEvent({
          event: PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceStarted,
          userId,
          subscription,
          mode,
          chatId,
          endpoint,
          reservation: allowanceReservation,
          extra: {
            selected_model: selectedModel,
          },
        });
      }

      const activeFlashRoutingAssignment = getActiveFlashRoutingAssignment(
        flashRoutingAssignment,
        selectedModel,
        !!paidDailyFreeAllowanceReservation,
      );
      const activeAbliteratedExperiment =
        !paidDailyFreeAllowanceReservation &&
        abliteratedExperiment?.modelKey === selectedModel
          ? abliteratedExperiment
          : undefined;
      const recordFlashRoutingExposure = createFlashRoutingExposureRecorder({
        posthog,
        assignment: activeFlashRoutingAssignment,
        userId,
        mode,
        subscription,
        requestId: assistantMessageId,
      });
      const routingExperimentContext: ExperimentAnalyticsContext | undefined =
        activeAbliteratedExperiment
          ? {
              key: activeAbliteratedExperiment.key,
              variant: activeAbliteratedExperiment.variant,
              requestId: assistantMessageId,
            }
          : activeFlashRoutingAssignment && {
              ...activeFlashRoutingAssignment,
              requestId: assistantMessageId,
              startedAt: Date.now(),
            };

      usageRefundTracker.recordDeductions(rateLimitInfo);

      chatLogger.setRateLimit(
        {
          pointsDeducted: rateLimitInfo.pointsDeducted,
          extraUsagePointsDeducted: rateLimitInfo.extraUsagePointsDeducted,
          monthly: rateLimitInfo.monthly,
          remaining: rateLimitInfo.remaining,
          subscription,
        },
        extraUsageConfig,
      );

      chatLogger.getBuilder().setAssistantId(assistantMessageId);

      // A potentially gated free Ask regeneration keeps the old answer saved
      // through setup, generation, cancellation and persistence failures.
      // Here, after every admission/preflight check, only verify (read-only)
      // that the owned trailing chain is exactly the one being replaced; the
      // old chain is deleted only after the replacement is durably saved.
      // Regenerate history already excludes that chain.
      if (deferredRegenerateAssistantIds) {
        await validateFreeAskRegenerateChain({
          chatId,
          userId,
          expectedAssistantIds: deferredRegenerateAssistantIds,
        });
        if (todos !== undefined) {
          baseTodos = getBaseTodosForRequest(todos, { regenerate });
        }
      }
      // `supersededAssistantId` is only ever this handler's own primary
      // attempt ID, passed after a successful provider retry.
      const commitDeferredRegenerate = deferredRegenerateAssistantIds
        ? (
              replacementAssistantId: string,
              finalTodos: Todo[],
              supersededAssistantId?: string,
            ) =>
            () =>
              commitFreeAskRegenerateChain({
                chatId,
                userId,
                expectedAssistantIds: deferredRegenerateAssistantIds,
                replacementAssistantId,
                ...(supersededAssistantId !== undefined && {
                  supersededAssistantId,
                }),
                todos: finalTodos,
              })
        : undefined;

      // Start cancellation subscriber (Redis pub/sub with fallback to polling)
      let subscriberStopped = false;
      const cancellationSubscriber = await createCancellationSubscriber({
        chatId,
        abortController: userStopSignal,
        onStop: () => {
          subscriberStopped = true;
        },
      });

      const summarizationTracker = new SummarizationTracker();
      const visionSummaryRecovery = createVisionSummaryRecoveryController({
        available: directGlmVisionEnabled,
        service: "chat-handler",
        requestId,
        userId,
        chatId,
        isUserAborted: () => userStopSignal.signal.aborted,
      });
      chatLogger.startStream();
      const observeFinish = createChatFinishObserver({
        requestId,
        userId,
        chatId,
        mode,
      });

      const stream = createUIMessageStream({
        onError: (error) => {
          // Surface ChatSDKError causes (e.g., upload failures) to the client
          // so MessageErrorState renders the user-actionable message.
          if (error instanceof ChatSDKError) {
            return typeof error.cause === "string"
              ? error.cause
              : error.message;
          }
          return getUserFriendlyProviderError(error);
        },
        execute: async ({ writer }) => {
          try {
            const usageTracker = new UsageTracker();
            paidDailyFreeAllowanceUsageTracker = usageTracker;
            const auxiliaryVision = directGlmVisionEnabled
              ? {
                  isEnabled: visionSummaryRecovery.isEnabled,
                  isAborted: () => userStopSignal.signal.aborted,
                  describeImage: async (args: {
                    image: string;
                    mediaType: string;
                    filename?: string;
                    source: "file_view";
                  }) => {
                    return await describeImageWithAuxiliaryVision({
                      ...args,
                      requestId,
                      userId,
                      chatId,
                      abortSignal: userStopSignal.signal,
                      onCost: (costDollars) => {
                        usageTracker.providerCost += costDollars;
                        usageTracker.nonModelCost += costDollars;
                        chatLogger?.getBuilder().addToolCost(costDollars);
                      },
                    });
                  },
                }
              : undefined;
            sendRateLimitWarnings(writer, {
              subscription,
              mode,
              rateLimitInfo,
              extraUsageConfig,
              ...(paidDailyFreeAllowanceReservation && {
                paidDailyFreeAllowance: {
                  costLimitDollars:
                    paidDailyFreeAllowanceReservation.status.costLimitDollars,
                  resetTime: paidDailyFreeAllowanceReservation.status.resetTime,
                },
              }),
            });

            const {
              cloudNetworkPrompt,
              tools,
              ensureSandbox,
              getTodoManager,
              getFileAccumulator,
              sandboxManager,
              getSandboxSessionCost,
              getSandboxSessionUsage,
              setCurrentModelName,
              getToolsForModel,
              getBrowserHandoffNotes,
              waitForBrowserHandoff,
              canRecoverBrowserHandoff,
            } = createTools(
              userId,
              chatId,
              writer,
              mode,
              userLocation,
              baseTodos,
              notesEnabled,
              assistantMessageId,
              sandboxPreference,
              process.env.CONVEX_SERVICE_ROLE_KEY,
              undefined, // appendMetadataStream
              (costDollars: number) => {
                usageTracker.providerCost += costDollars;
                usageTracker.nonModelCost += costDollars;
                chatLogger?.getBuilder().addToolCost(costDollars);
              },
              subscription,
              (info) => {
                chatLogger?.setSandboxBoot(info);
              },
              selectedModel,
              undefined,
              undefined,
              undefined,
              undefined,
              projectContext.workingDirectory,
              undefined,
              auxiliaryVision,
              {
                cloudSandboxProvider: cloudSandboxSelection.provider,
                cloudSandboxSelectionReason: cloudSandboxSelection.reason,
                triggerRegion: executionRegion,
                environment: process.env.VERCEL_ENV ?? "development",
                findingRetestToolsEnabled: await findingRetestAssignment,
                notesRelevantRecallEnabled:
                  notesEnabled && (await notesRecallAssignment),
                findingHuntToolsEnabled: await findingHuntAssignment,
                findingBountyReportToolsEnabled:
                  await findingBountyReportAssignment,
                ...(scheduleToolsEnabled && {
                  scheduleTools: { organizationId },
                }),
                signal: userStopSignal.signal,
                onReaderUsage: (usage) => usageTracker.recordReaderUsage(usage),
              },
            );

            let usageCostReported = false;
            let sandboxCostRecorded = false;
            reportIncompleteAskUsageCost = async (failureStage) => {
              if (usageCostReported) return;
              try {
                let usageMeasurement =
                  usageTracker.measurementProperties(selectedModel);
                if (!sandboxCostRecorded) {
                  // Read-only: settlement remains the only path that adds
                  // sandbox runtime to the tracker.
                  // Sandbox diagnostics may fail during teardown. Preserve
                  // model/tool measurements even when this component is unknown.
                  const sandboxCost = await getSandboxSessionUsage()
                    .then((usage) => usage.totalCostDollars)
                    .catch(() => 0);
                  usageMeasurement = {
                    ...usageMeasurement,
                    usage_observed_non_model_cost_dollars:
                      usageMeasurement.usage_observed_non_model_cost_dollars +
                      sandboxCost,
                    usage_known_incurred_cost_dollars:
                      usageMeasurement.usage_known_incurred_cost_dollars +
                      sandboxCost,
                  };
                }
                if (
                  usageMeasurement.usage_known_incurred_cost_dollars <= 0 &&
                  !usageTracker.hasIncurredMeasurement
                ) {
                  return;
                }
                usageCostReported = true;
                captureIncompleteUsageCost({
                  posthog,
                  userId,
                  subscription,
                  organizationId,
                  chatId,
                  endpoint,
                  mode,
                  usageSettlementId: usageTracker.usageSettlementId,
                  usageMeasurement,
                  failureStage:
                    failureStage === "setup" &&
                    usageMeasurement.usage_model_records > 0
                      ? "model_stream"
                      : failureStage,
                  canceled: userStopSignal.signal.aborted,
                });
              } catch (error) {
                console.warn("[chat-handler] incomplete usage cost failed", {
                  error_name: error instanceof Error ? error.name : "unknown",
                });
              }
            };

            // Helper to send file metadata via stream for resumable stream clients
            // Uses accumulated metadata directly - no DB query needed!
            const sendFileMetadataToStream = (
              fileMetadata: Array<{
                fileId: Id<"files">;
                name: string;
                mediaType: string;
                s3Key?: string;
                sizeBytes?: number;
              }>,
            ) => {
              if (!fileMetadata || fileMetadata.length === 0) return;

              writer.write({
                type: "data-file-metadata",
                data: {
                  messageId: assistantMessageId,
                  fileDetails: fileMetadata,
                },
              });
            };

            let sandboxContext: string | null = null;
            let sandboxFallbackReminder: string | null = null;
            if (isAgentMode(mode)) {
              const sandboxPromptContext = await prepareSandboxContextForPrompt(
                {
                  sandboxManager,
                  writer,
                  eventId: `sandbox-fallback-${assistantMessageId}`,
                  emitFallbackEvent: false,
                  onContextError: (error) => {
                    console.warn(
                      "Failed to get sandbox context for prompt:",
                      error,
                    );
                  },
                },
              );
              sandboxContext = sandboxPromptContext.sandboxContext;
              sandboxFallbackReminder = getSandboxFallbackPromptReminder(
                sandboxPromptContext.fallbackInfo,
              );
              try {
                assertLocalSandboxFallbackAllowed({
                  fallbackInfo: sandboxPromptContext.fallbackInfo,
                });
              } catch (error) {
                if (error instanceof ChatSDKError) {
                  preemptiveTimeout?.clear();
                  await usageRefundTracker.refund();
                  chatLogger?.emitChatError(error);
                }
                throw error;
              }
              if (sandboxPromptContext.fallbackInfo?.occurred) {
                writeSandboxFallbackEvent(
                  writer,
                  sandboxPromptContext.fallbackInfo,
                  `sandbox-fallback-${assistantMessageId}`,
                );
              }
            }

            if (isAgentMode(mode) && sandboxFiles && sandboxFiles.length > 0) {
              writeUploadStartStatus(
                writer,
                sandboxFiles.every((file) => file.kind === "localPath")
                  ? "Preparing local attachments on your computer"
                  : "Uploading attachments to the computer",
              );
              let uploadResult: Awaited<ReturnType<typeof uploadSandboxFiles>> =
                {
                  failedCount: 0,
                  pathRewrites: [],
                };
              try {
                uploadResult = await uploadSandboxFiles(
                  sandboxFiles,
                  ensureSandbox,
                  {
                    signal: userStopSignal.signal,
                    retryAfterReconnectOnTransientFailure: true,
                    logContext: {
                      service: "chat-handler",
                      requestId,
                      userId,
                      chatId,
                    },
                  },
                );
              } finally {
                writeUploadCompleteStatus(writer);
              }
              if (uploadResult.failedCount > 0) {
                const recoveredMessages =
                  recoverProviderVisibleImagesAfterSandboxUploadFailure(
                    processedMessages,
                    sandboxFiles,
                    uploadResult,
                    {
                      service: "chat-handler",
                      requestId,
                      userId,
                      chatId,
                    },
                  );
                if (recoveredMessages) {
                  processedMessages = recoveredMessages;
                } else {
                  const uploadError = new ChatSDKError(
                    "bad_request:sandbox",
                    getSandboxUploadUserMessage(uploadResult),
                    getSandboxUploadFailureMetadata(uploadResult),
                  );
                  // Errors thrown from execute are caught by createUIMessageStream's
                  // onError and never reach the outer catch, so refund / timeout
                  // clear / error logging must happen here. refund() is idempotent.
                  preemptiveTimeout?.clear();
                  await usageRefundTracker.refund();
                  chatLogger?.emitChatError(uploadError);
                  throw uploadError;
                }
              } else {
                processedMessages = rewriteSandboxFilePathsInMessages(
                  processedMessages,
                  uploadResult.pathRewrites,
                );
              }
            }

            // Generate the title in parallel for new tasks.
            const titlePromise = isNewChat
              ? generateTitleFromUserMessageWithWriter(
                  fetched.truncatedMessages,
                  writer,
                  (title) => updateChatTitle({ chatId, title }),
                  (costDollars) => {
                    usageTracker.providerCost += costDollars;
                    usageTracker.nonModelCost += costDollars;
                    chatLogger?.getBuilder().addToolCost(costDollars);
                  },
                )
              : Promise.resolve(undefined);

            const trackedProvider = createTrackedProvider();

            let currentSystemPrompt = await systemPrompt(
              userId,
              mode,
              subscription,
              selectedModel,
              userCustomization,
              sandboxContext,
              "full_access",
              false,
              cloudSandboxSelection.provider,
              selectedModelOverride,
            );

            const systemPromptTokens = safeCountTokens(currentSystemPrompt);

            const contextUsageOn = isContextUsageEnabled(subscription, mode);
            const ctxSystemTokens = contextUsageOn ? systemPromptTokens : 0;
            const ctxMaxTokens = contextUsageOn
              ? getMaxTokensForSubscription(subscription, { mode })
              : 0;
            // finalMessages will be set in prepareStep if summarization is needed
            let finalMessages = processedMessages;

            if (sandboxFallbackReminder) {
              finalMessages = appendSystemReminderToLastUserMessage(
                finalMessages,
                sandboxFallbackReminder,
              );
            }

            // Inject resume context into messages instead of system prompt
            // to keep the system prompt stable for caching
            const resumeContext = regenerate
              ? ""
              : getResumeSection(chat?.finish_reason);
            if (resumeContext) {
              finalMessages = appendSystemReminderToLastUserMessage(
                finalMessages,
                resumeContext,
              );
            }

            // Inject notes into messages instead of system prompt
            // to keep the system prompt stable for prompt caching
            const noteInjectionOpts = {
              userId,
              subscription,
              shouldIncludeNotes,
              relevantRecall: (await notesRecallAssignment)
                ? {
                    taskText: getLatestUserTaskText(truncatedMessages),
                    projectId: projectContext.projectId,
                  }
                : undefined,
            };
            finalMessages = await injectNotesIntoMessages(finalMessages, {
              ...noteInjectionOpts,
              preloadedNotes,
            });

            // Mutable stream state — updated in-place by the shared runner.
            const state = initAgentStreamState(
              finalMessages,
              contextUsageOn
                ? computeContextUsage(
                    truncatedMessages,
                    fileTokens,
                    ctxSystemTokens,
                    ctxMaxTokens,
                  )
                : { usedTokens: 0, maxTokens: 0 },
            );

            state.sourceUiMessages = processedMessages;

            // Mid-stream budget enforcement. Paid users use their subscription
            // bucket; free users use an internal monthly cost cap.
            const budgetSnapshot = captureBudgetSnapshot({
              rateLimitInfo,
              extraUsageConfig,
              subscription,
            });
            const paidDailyFreeAllowanceBudgetSnapshot =
              paidDailyFreeAllowanceReservation
                ? createPaidDailyFreeAllowanceBudgetSnapshot(
                    paidDailyFreeAllowanceReservation,
                    mode,
                  )
                : null;
            const effectiveBudgetSnapshot =
              paidDailyFreeAllowanceBudgetSnapshot ??
              budgetSnapshot ??
              (freeMonthlyBudgetSnapshot?.rateLimitSkipped
                ? null
                : freeMonthlyBudgetSnapshot);
            const isReasoningModel = isAgentMode(mode);

            const configuredModelId =
              trackedProvider.languageModel(selectedModel).modelId;
            const useMaxKimiReasoning = shouldUseMaxKimiReasoning({
              subscription,
              mode,
              selectedModel,
              configuredModelId,
            });
            const streamStartTime = Date.now();
            const budgetMonitor = effectiveBudgetSnapshot
              ? new BudgetMonitor(
                  effectiveBudgetSnapshot,
                  writer,
                  subscription,
                  {
                    extraUsageConfig,
                  },
                )
              : null;

            let isRetryWithFallback = false;
            let retryUsedFallbackModel = false;
            const retrySelectionModel =
              abliteratedExperiment &&
              isInferenceCyberModel(abliteratedExperiment.modelKey)
                ? abliteratedExperiment.baselineModel
                : selectedModel;
            const isAutoModel = isAutoModelSelectionForRetry({
              selectedModel: retrySelectionModel,
              selectedModelOverride,
            });
            let fallbackModel =
              abliteratedExperiment &&
              isInferenceCyberModel(abliteratedExperiment.modelKey)
                ? abliteratedExperiment.baselineModel
                : getRetryFallbackModel(
                    maxBaselineModel ?? selectedModel,
                    mode,
                    selectedModelOverride,
                    {
                      // Ergo reads neither images nor PDFs.
                      hasImageInputs:
                        requestHasImages ||
                        messagesNeedMaxVisionModel(fetched.truncatedMessages) ||
                        messagesNeedMaxVisionModel(processedMessages),
                      subscription,
                    },
                  );
            let activeModelName = selectedModel;
            const paidDeepSeekRoute =
              selectedModelOverride !== "hackerai-max" &&
              isPaidDeepSeekRecoveryModel(retrySelectionModel, subscription);
            // A recovery model the user did not pick bills at no more than
            // DeepSeek 1017's rates.
            usageTracker.setModelBillingRateCap(
              getPaidRecoveryBillingRateCap({
                routeModel: selectedModel,
                subscription,
                selectedModelOverride,
              }),
            );

            let hasRecordedUsage = false;
            // Snapshot cache tokens before fallback retry so we can isolate fallback-only metrics
            let preFallbackCacheRead = 0;
            let preFallbackCacheWrite = 0;
            const usageSettlementState =
              subscription === "free" || paidDailyFreeAllowanceReservation
                ? null
                : createUsageSettlementState(rateLimitInfo);
            let usageSettlementSequence = 0;

            // Observe title cost readiness before settlement, without overlapping timers.
            const deductAccumulatedUsage = async (
              assistantMessageIdForUsage = assistantMessageId,
              finishPhase: "primary" | "provider_retry" = "primary",
            ) => {
              try {
                if (hasRecordedUsage) return;
                // Title generation starts in parallel with the main stream.
                // Wait for it so its provider cost is included exactly once.
                await observeFinish(
                  "wait_title_generation",
                  () => titlePromise,
                  finishPhase,
                );
                await observeFinish(
                  "settle_usage",
                  async () => {
                    // Add cloud sandbox session cost (duration-based).
                    const sandboxUsage = await getSandboxSessionUsage();
                    const sandboxCost = sandboxUsage.totalCostDollars;
                    if (sandboxCost > 0) {
                      usageTracker.providerCost += sandboxCost;
                      usageTracker.nonModelCost += sandboxCost;
                      chatLogger?.getBuilder().addToolCost(sandboxCost);
                    }
                    sandboxCostRecorded = true;

                    if (!usageTracker.hasUsage) {
                      // Release an unused rescue lease so a failed provider start
                      // does not block the user's next sequential rescue.
                      if (paidDailyFreeAllowanceReservation) {
                        await releasePaidDailyFreeAllowanceReservation();
                        hasRecordedUsage = paidDailyFreeAllowanceFinalized;
                      }
                      // Nothing billable survived, but discarded retries were
                      // still incurred. Report them without charging.
                      await reportIncompleteAskUsageCost?.("settlement");
                      return;
                    }
                    hasRecordedUsage = true;
                    const usageRecordArgs = {
                      selectedModel,
                      selectedModelOverride,
                      responseModel: state.responseModel,
                      configuredModelId,
                      accountingModel: resolveServedModelForCostAccounting({
                        modelName: activeModelName,
                        responseModel: state.responseModel,
                        mode,
                      }),
                      rateLimitInfo,
                    };
                    let usageCostRecord =
                      usageTracker.createUsageCostRecord(usageRecordArgs);

                    // Use the same resolved provider/hybrid total that powers
                    // mid-run settlement. This preserves authoritative step costs
                    // and estimates only the individual steps missing provider cost.
                    const settledCostDollars = usageCostRecord.costDollars;
                    let usageLog: UsageLogPersistence | "not_applicable" =
                      "not_applicable";

                    if (paidDailyFreeAllowanceReservation) {
                      const allowanceCostRecord =
                        await recordPaidDailyFreeAllowanceCost(
                          userId,
                          usageCostRecord.costDollars,
                          paidDailyFreeAllowanceReservation,
                        );
                      paidDailyFreeAllowanceFinalized =
                        allowanceCostRecord.recorded;
                      if (!allowanceCostRecord.recorded) {
                        phLogger.warn(
                          "Paid daily free allowance cost recording failed",
                          {
                            userId,
                            chatId,
                            endpoint,
                            mode,
                            subscription,
                            selected_model: selectedModel,
                            cost_dollars: usageCostRecord.costDollars,
                            cost_record_failure_reason:
                              allowanceCostRecord.unavailableReason,
                          },
                        );
                      }
                      usageLog = await usageTracker.log({
                        userId,
                        organizationId,
                        chatId,
                        assistantMessageId: assistantMessageIdForUsage,
                        endpoint,
                        mode,
                        subscription,
                        selectedModel,
                        selectedModelOverride,
                        responseModel: state.responseModel,
                        configuredModelId,
                        accountingModel: usageRecordArgs.accountingModel,
                        rateLimitInfo,
                        modelFallback: state.usageModelFallback,
                      });
                      const cutOff = state.stoppedDueToBudgetExhaustion;
                      capturePaidDailyFreeAllowanceServerEvent({
                        event: cutOff
                          ? PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceCutOff
                          : PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceSucceeded,
                        userId,
                        subscription,
                        mode,
                        chatId,
                        endpoint,
                        reservation: paidDailyFreeAllowanceReservation,
                        extra: {
                          cost_dollars: usageCostRecord.costDollars,
                          model_cost_dollars: usageCostRecord.modelCostDollars,
                          non_model_cost_dollars:
                            usageCostRecord.nonModelCostDollars,
                          selected_model: selectedModel,
                          response_model: state.responseModel,
                          cost_source: usageCostRecord.costSource,
                          paid_daily_free_allowance_cost_recorded:
                            allowanceCostRecord.recorded,
                          paid_daily_free_allowance_cost_record_failure_reason:
                            allowanceCostRecord.recorded
                              ? undefined
                              : allowanceCostRecord.unavailableReason,
                          paid_daily_free_allowance_cost_record_next_dollars:
                            allowanceCostRecord.recorded
                              ? allowanceCostRecord.nextCostDollars
                              : undefined,
                        },
                      });
                    } else if (subscription === "free") {
                      await recordFreeMonthlyCost(
                        freeUsageSubject,
                        usageCostRecord.costDollars,
                        freeAllowance,
                      );
                    } else {
                      const deductionResult = await deductUsage(
                        userId,
                        subscription,
                        estimatedInputTokens,
                        usageTracker.inputTokens,
                        usageTracker.outputTokens,
                        extraUsageConfig,
                        settledCostDollars,
                        selectedModel,
                        usageTracker.nonModelCost,
                        organizationId,
                        usageSettlementState
                          ? getUsageSettlementInitialDeduction(
                              usageSettlementState,
                            )
                          : rateLimitInfo,
                        usageRecordArgs.accountingModel,
                        usageTracker.usageSettlementId,
                      );
                      if (usageSettlementState) {
                        usageRefundTracker.recordDeductions({
                          ...rateLimitInfo,
                          pointsDeducted:
                            deductionResult.includedPointsDeducted,
                          extraUsagePointsDeducted:
                            deductionResult.extraUsagePointsDeducted,
                        });
                        replaceUsageSettlementState(
                          usageSettlementState,
                          deductionResult,
                        );
                      }
                      if (deductionResult.uncoveredPoints > 0) {
                        state.stoppedDueToBudgetExhaustion = true;
                        if (state.streamFinishReason !== "error") {
                          state.streamFinishReason =
                            BUDGET_EXHAUSTION_FINISH_REASON;
                        }
                        phLogger.warn("Usage deduction left uncovered cost", {
                          chatId,
                          endpoint,
                          mode,
                          userId,
                          organizationId,
                          subscription,
                          selectedModel,
                          uncoveredPoints: deductionResult.uncoveredPoints,
                          usageDeductionFailureReason:
                            deductionResult.usageDeductionFailureReason,
                        });
                      }
                      const billingBreakdown =
                        deductionResult.includedPointsDeducted > 0 ||
                        deductionResult.extraUsagePointsDeducted > 0 ||
                        deductionResult.uncoveredPoints > 0 ||
                        deductionResult.usageDeductionFailed ||
                        !!deductionResult.usageDeductionFailureReason
                          ? deductionResult
                          : undefined;
                      usageCostRecord = usageTracker.createUsageCostRecord({
                        ...usageRecordArgs,
                        billingBreakdown,
                      });
                      usageLog = await usageTracker.log({
                        userId,
                        organizationId,
                        chatId,
                        assistantMessageId: assistantMessageIdForUsage,
                        endpoint,
                        mode,
                        subscription,
                        selectedModel,
                        selectedModelOverride,
                        responseModel: state.responseModel,
                        configuredModelId,
                        accountingModel: usageRecordArgs.accountingModel,
                        rateLimitInfo,
                        billingBreakdown,
                        modelFallback: state.usageModelFallback,
                      });
                    }
                    captureUsageCost({
                      cacheHistoryTelemetry: state.cacheHistoryTelemetry,
                      usageMeasurement:
                        usageTracker.measurementProperties(selectedModel),
                      usageSettlementId: usageTracker.usageSettlementId,
                      usageLog,
                      posthog,
                      userId,
                      subscription,
                      organizationId,
                      chatId,
                      endpoint,
                      mode,
                      usage: usageCostRecord,
                      ...(sandboxCost > 0 && { sandboxUsage }),
                      responseModel: state.responseModel,
                      analyticsRequestContext,
                      experiment: routingExperimentContext,
                      fallbackServed:
                        state.responseModel && retryUsedFallbackModel
                          ? true
                          : state.fallbackServed,
                      ...(usageSettlementState && {
                        usageSettlement: {
                          id: usageTracker.usageSettlementId,
                          midRunCount: usageSettlementSequence,
                        },
                      }),
                      ...(paidDailyFreeAllowanceReservation && {
                        paidDailyFreeAllowance:
                          createPaidDailyFreeAllowanceUsageLogContext(
                            paidDailyFreeAllowanceReservation,
                            state.stoppedDueToBudgetExhaustion,
                          ),
                      }),
                    });
                    usageCostReported = true;
                  },
                  finishPhase,
                );
              } catch (error) {
                // Settlement outcome is unknown here; report known costs only.
                await reportIncompleteAskUsageCost?.("settlement");
                throw error;
              }
              // The free run lock is released by each caller's finally, after
              // the final assistant save and activation counting, so another
              // tab cannot pass Ask admission before this response is counted.
            };

            const settleUsageAfterStep: AgentStreamContext["settleUsageAfterStep"] =
              async ({
                currentCostDollars,
                sandboxCostDollars,
                force,
                model,
              }) => {
                if (hasRecordedUsage) return;
                if (!usageSettlementState) return;
                if (
                  !shouldSettleUsageMidRun({
                    state: usageSettlementState,
                    currentCostDollars,
                    force,
                  })
                ) {
                  return;
                }

                const additionalCostPoints = getUnsettledUsagePoints(
                  usageSettlementState,
                  currentCostDollars,
                );
                if (additionalCostPoints <= 0) return;
                usageSettlementSequence += 1;

                let deductionResult: Awaited<
                  ReturnType<typeof deductUsageDelta>
                >;
                try {
                  deductionResult = await deductUsageDelta(
                    userId,
                    subscription,
                    additionalCostPoints,
                    extraUsageConfig,
                    organizationId,
                    usageTracker.usageSettlementId,
                    usageSettlementSequence,
                  );
                } catch (error) {
                  phLogger.warn("Mid-run usage settlement failed", {
                    event: "mid_run_usage_settlement_failed",
                    chat_id: chatId,
                    endpoint,
                    mode,
                    user_id: userId,
                    organization_id: organizationId,
                    subscription,
                    selected_model: selectedModel,
                    additional_cost_points: additionalCostPoints,
                    usage_settlement_id: usageTracker.usageSettlementId,
                    current_cost_dollars: currentCostDollars,
                    sandbox_cost_dollars: sandboxCostDollars,
                    force,
                    error_name:
                      error instanceof Error ? error.name : "UnknownError",
                  });
                  deductionResult = {
                    includedPointsDeducted: 0,
                    extraUsagePointsDeducted: 0,
                    uncoveredPoints: additionalCostPoints,
                    usageDeductionFailed: true,
                    usageDeductionFailureReason: "deduction_failed",
                  };
                }

                captureUsageSettlement({
                  posthog,
                  userId,
                  subscription,
                  organizationId,
                  chatId,
                  endpoint,
                  mode,
                  model,
                  requestId,
                  usageSettlementId: usageTracker.usageSettlementId,
                  settlementSequence: usageSettlementSequence,
                  currentCostDollars,
                  sandboxCostDollars,
                  requestedDeltaPoints: additionalCostPoints,
                  deduction: deductionResult,
                  forced: force,
                  experiment: routingExperimentContext,
                });

                usageRefundTracker.addDeductions(deductionResult);
                const cumulativeDeduction = addUsageDeductionDelta(
                  usageSettlementState,
                  deductionResult,
                );
                if (cumulativeDeduction.uncoveredPoints <= 0) return;

                state.stoppedDueToBudgetExhaustion = true;
                if (state.streamFinishReason !== "error") {
                  state.streamFinishReason = BUDGET_EXHAUSTION_FINISH_REASON;
                }
                phLogger.warn("Mid-run usage settlement left uncovered cost", {
                  event: "mid_run_usage_settlement_uncovered",
                  chat_id: chatId,
                  endpoint,
                  mode,
                  user_id: userId,
                  organization_id: organizationId,
                  subscription,
                  selected_model: selectedModel,
                  additional_cost_points: additionalCostPoints,
                  current_cost_dollars: currentCostDollars,
                  sandbox_cost_dollars: sandboxCostDollars,
                  included_points_deducted:
                    cumulativeDeduction.includedPointsDeducted,
                  extra_usage_points_deducted:
                    cumulativeDeduction.extraUsagePointsDeducted,
                  uncovered_points: cumulativeDeduction.uncoveredPoints,
                  usage_deduction_failure_reason:
                    cumulativeDeduction.usageDeductionFailureReason,
                  force,
                });
                userStopSignal.abort();
              };

            const backgroundStreamWork = new Set<Promise<void>>();
            const registerBackgroundStreamWork = (work: Promise<void>) => {
              backgroundStreamWork.add(work);
              void work.then(
                () => backgroundStreamWork.delete(work),
                () => backgroundStreamWork.delete(work),
              );
            };
            const drainBackgroundStreamWork = async () => {
              const result = await drainBackgroundWork(backgroundStreamWork, {
                signal: userStopSignal.signal,
              });
              if (result.status !== "completed") {
                phLogger.warn("Agent background work drain incomplete", {
                  event: "agent_background_work_drain_incomplete",
                  service: "chat-handler",
                  chat_id: chatId,
                  user_id: userId,
                  mode,
                  endpoint,
                  drain_status: result.status,
                  pending_work_count: result.pendingCount,
                  drain_duration_ms: result.durationMs,
                  drain_timeout_ms: BACKGROUND_WORK_DRAIN_TIMEOUT_MS,
                });
              }
            };

            // Shared runner context.
            const streamCtx: AgentStreamContext = {
              canRecoverBrowserHandoff,
              getBrowserHandoffNotes,
              waitForBrowserHandoff,
              cacheVisionDescription: cacheAuxiliaryVisionDescription,
              onAgentGuardrail: (observation) =>
                phLogger.warn("Agent guardrail observed", {
                  event: "agent_guardrail_observed",
                  configured_model: selectedModel,
                  userId,
                  user_id: userId,
                  request_id: requestId,
                  chat_id: chatId,
                  endpoint,
                  mode,
                  ...observation,
                }),
              abliteratedTelemetry,
              ...(activeAbliteratedExperiment &&
                isInferenceCyberModel(activeAbliteratedExperiment.modelKey) && {
                  abliteratedStepRouting: {
                    baselineModel: activeAbliteratedExperiment.baselineModel,
                    generationStepLimit:
                      activeAbliteratedExperiment.generationStepLimit,
                  },
                }),
              onProviderRequestStart: (configuredModel, hasImageInputs) => {
                recordFlashRoutingExposure(configuredModel);
                requestHasImages ||= Boolean(hasImageInputs);
                if (
                  selectedModelOverride === "hackerai-max" &&
                  requestHasImages
                ) {
                  fallbackModel = getRetryFallbackModel(
                    maxBaselineModel ?? selectedModel,
                    mode,
                    selectedModelOverride,
                    { hasImageInputs: true },
                  );
                }
                // Ergo cannot read images, so paid recovery uses Grok.
                else if (
                  requestHasImages &&
                  fallbackModel === MAX_ERGO_MODEL_KEY
                ) {
                  fallbackModel = GROK_4_6_BEDROCK_MODEL_KEY;
                }
              },
              trackedProvider,
              currentSystemPrompt,
              cloudNetworkPrompt,
              tools,
              mode,
              endpoint,
              userId,
              subscription,
              selectedModelOverride,
              chatId,
              fileTokens,
              noteInjectionOpts,
              systemPromptTokens,
              ctxSystemTokens,
              ctxMaxTokens,
              agentModelContextEnabled,
              streamStartTime,
              onModelChunk: () => {
                if (
                  routingExperimentContext &&
                  routingExperimentContext.firstModelChunkAt === undefined
                ) {
                  routingExperimentContext.firstModelChunkAt = Date.now();
                }
                chatLogger?.markFirstChunk();
              },
              onModelStepSelected: (modelName) => {
                activeModelName = modelName;
                setCurrentModelName(modelName);
              },
              contextUsageOn,
              isReasoningModel,
              platformAuthorized,
              get auxiliaryVisionEnabled() {
                return visionSummaryRecovery.isEnabled();
              },
              directGlmVisionEnabled,
              maxDurationMs: AGENT_MAX_STREAM_DURATION_MS,
              writer,
              abortController: userStopSignal,
              summarizationTracker,
              usageTracker,
              budgetMonitor,
              sandboxManager,
              getTodoManager,
              ensureSandbox,
              chatLogger,
              usageRefundTracker,
              registerBackgroundWork: registerBackgroundStreamWork,
              getSandboxCostDollars: getSandboxSessionCost,
              settleUsageAfterStep,
              ...(useMaxKimiReasoning && {
                providerReasoningOverride: {
                  modelName: selectedModel,
                  reasoning: {
                    enabled: true,
                    effort: KIMI_MAX_REASONING_EFFORT,
                  },
                },
              }),
              onBudgetAbort: (details) =>
                captureAgentBudgetAbort({
                  posthog,
                  userId,
                  subscription,
                  chatId,
                  endpoint,
                  mode,
                  selectedModel,
                  selectedModelOverride,
                  configuredModelId,
                  responseModel: state.responseModel,
                  isAutoContinue,
                  details,
                }),
              getHardTimeoutReason: () =>
                preemptiveTimeout?.isPreemptive() ? "timeout" : null,
            };

            let lastStreamModel = selectedModel;
            const createStream = (
              modelName: string,
              excludedProviderModelSlugs?: readonly string[],
            ) => {
              if (modelName !== selectedModel) {
                streamCtx.abliteratedStepRouting = undefined;
              }
              activeModelName = modelName;
              streamCtx.tools = getToolsForModel(modelName);
              streamCtx.excludedProviderModelSlugs = excludedProviderModelSlugs;
              setCurrentModelName(modelName);
              if (retryUsesDifferentModel(lastStreamModel, modelName)) {
                recordExplicitModelFallback(
                  state,
                  trackedProvider.languageModel(modelName).modelId,
                );
                lastStreamModel = modelName;
              }
              return createAgentStream(modelName, streamCtx, state);
            };

            let result;
            try {
              result = await createStream(selectedModel);
            } catch (error) {
              const shouldRecoverVisionApiError =
                directGlmVisionEnabled &&
                !visionSummaryRecovery.isEnabled() &&
                (countFileAttachments(state.finalMessages).imageCount > 0 ||
                  uiMessagesContainImageViewResult(state.finalMessages));
              const shouldRecoverAbliterationApiError =
                shouldRetryAbliterationError(
                  activeAbliteratedExperiment,
                  activeModelName,
                  userStopSignal.signal,
                );
              // If provider returns an API error before streaming, retry with fallback.
              if (
                !isRetryWithFallback &&
                !userStopSignal.signal.aborted &&
                !isTrustedBrowserHandoffReadFailure(error) &&
                (shouldRecoverAbliterationApiError ||
                  (isProviderApiError(error) &&
                    !(error instanceof AbliterationVisionError) &&
                    (isAutoModel || shouldRecoverVisionApiError)))
              ) {
                const apiRetryModel = shouldRecoverAbliterationApiError
                  ? fallbackModel
                  : shouldRecoverVisionApiError
                    ? selectModel(
                        mode,
                        subscription,
                        selectedModelOverride,
                        false,
                        false,
                        { extraUsageAvailable, maxIncluded },
                      )
                    : fallbackModel;
                phLogger.error("Provider API error, retrying with fallback", {
                  error,
                  chatId,
                  endpoint,
                  mode,
                  originalModel: selectedModel,
                  requestedModelSlug: configuredModelId,
                  fallbackModel: apiRetryModel,
                  fallbackModelSlug:
                    trackedProvider.languageModel(apiRetryModel).modelId,
                  userId,
                  subscription,
                  preFallbackCacheReadTokens: usageTracker.cacheReadTokens,
                  preFallbackCacheWriteTokens: usageTracker.cacheWriteTokens,
                  ...extractErrorDetails(error),
                });

                isRetryWithFallback = true;
                retryUsedFallbackModel = retryUsesDifferentModel(
                  selectedModel,
                  apiRetryModel,
                );
                resetServedModelTelemetryForRetry(state);
                state.lastStepInputTokens = 0;
                state.stoppedDueToStepLimit = false;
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
                preFallbackCacheRead = usageTracker.cacheReadTokens;
                preFallbackCacheWrite = usageTracker.cacheWriteTokens;
                // Discard the failed primary leg's model usage so the user is
                // only billed for the fallback. Non-model spend (sandbox/tools)
                // is preserved.
                usageTracker.prepareModelRetry();
                if (
                  shouldRecoverVisionApiError &&
                  !shouldRecoverAbliterationApiError
                ) {
                  visionSummaryRecovery.activate({
                    error,
                    source:
                      countFileAttachments(state.finalMessages).imageCount > 0
                        ? "attachment"
                        : "file_view",
                  });
                  try {
                    state.finalMessages =
                      await describeImageAttachmentsWithAuxiliaryVision({
                        messages: omitImageViewToolResultsForProviderRetry(
                          state.finalMessages,
                        ).messages,
                        requestId,
                        userId,
                        chatId,
                        abortSignal: userStopSignal.signal,
                        onCost: (costDollars) => {
                          usageTracker.providerCost += costDollars;
                          usageTracker.nonModelCost += costDollars;
                          chatLogger?.getBuilder().addToolCost(costDollars);
                        },
                        cacheDescription: cacheAuxiliaryVisionDescription,
                      });
                  } catch (summaryError) {
                    preemptiveTimeout?.clear();
                    await usageRefundTracker.refund();
                    userStopSignal.signal.throwIfAborted();
                    chatLogger?.emitUnexpectedError(summaryError);
                    throw error;
                  }
                }
                userStopSignal.signal.throwIfAborted();
                result = await createStream(apiRetryModel);
              } else {
                throw error;
              }
            }

            // onFinish below drops this attempt's terminal error/finish only
            // once its retry is merged; otherwise they are published unchanged.
            // A failed local safety read is never recovered: publish it at once.
            const primaryProviderErrors = createProviderErrorDeferral({
              publishImmediately: () =>
                isTrustedBrowserHandoffReadFailure(state.providerError),
            });
            const mergePrimaryStream = (
              stream: Parameters<typeof writer.merge>[0],
            ) => {
              writer.merge(stream.pipeThrough(primaryProviderErrors.filter()));
            };

            mergePrimaryStream(
              result.toUIMessageStream({
                onError: formatToolStreamError,
                generateMessageId: () => assistantMessageId,
                messageMetadata: ({ part }) => {
                  if (part.type === "start") {
                    return {
                      mode,
                      createdAt: streamStartTime,
                      generationStartedAt: streamStartTime,
                    };
                  }

                  if (part.type === "finish") {
                    return {
                      mode,
                      createdAt: streamStartTime,
                      generationStartedAt: streamStartTime,
                      generationTimeMs: Date.now() - streamStartTime,
                    };
                  }
                },
                onFinish: async ({ messages, isAborted }) => {
                  let retryScheduled = false;
                  let visionSummaryRecoveryFailure: unknown;
                  try {
                    const lastAssistantMessage = messages
                      .slice()
                      .reverse()
                      .find((m) => m.role === "assistant");
                    const lastAssistantMessageParts =
                      lastAssistantMessage?.parts ?? [];
                    const assistantContentLoopDetection =
                      state.assistantContentLoopDetection ??
                      (isAborted
                        ? { detected: false as const }
                        : detectAssistantContentLoopFromParts(
                            lastAssistantMessageParts,
                          ));
                    const stoppedDueToAssistantContentLoop =
                      state.stoppedDueToAssistantContentLoop ||
                      (!isAborted && assistantContentLoopDetection.detected);
                    const providerContentBlocked =
                      isProviderContentFilterFinishReason(
                        state.streamFinishReason,
                      );
                    const hasTerminalProviderStreamError =
                      state.streamFinishReason === "error" ||
                      providerContentBlocked ||
                      state.providerError != null;
                    const shouldRecoverAbliterationStreamError =
                      hasTerminalProviderStreamError &&
                      shouldRetryAbliterationError(
                        activeAbliteratedExperiment,
                        activeModelName,
                        userStopSignal.signal,
                      );
                    const shouldRetryReasoningOnlyProviderError =
                      shouldRetryProviderStreamAfterReasoningOnlyOutput(
                        lastAssistantMessageParts,
                        { hasTerminalProviderStreamError },
                      );
                    const shouldRetryNonDurableOutputLimit =
                      shouldRetryProviderStreamAfterNonDurableOutputLimit(
                        lastAssistantMessageParts,
                        { finishReason: state.streamFinishReason },
                      );
                    const shouldRetryExplicitDeepSeekProReasoning =
                      shouldRetryReasoningOnlyProviderError &&
                      isExplicitDeepSeekProSelectionForRetry({
                        selectedModel: retrySelectionModel,
                        selectedModelOverride,
                        mode,
                      });
                    const shouldRetryInterruptedToolInput =
                      shouldRetryProviderStreamAfterInterruptedToolInput(
                        lastAssistantMessageParts,
                        { hasTerminalProviderStreamError },
                      );
                    const shouldRetryWithFallback =
                      shouldRetryProviderStreamWithFallback(
                        lastAssistantMessageParts,
                        {
                          hasTerminalProviderStreamError:
                            hasTerminalProviderStreamError,
                          finishReason: state.streamFinishReason,
                          providerContentBlocked,
                          stoppedDueToDoomLoop: state.stoppedDueToDoomLoop,
                          stoppedDueToAssistantContentLoop,
                          detectAssistantContentLoop: !isAborted,
                        },
                      );
                    const terminalEmptyResponse =
                      isTerminalEmptyAssistantResponse(
                        lastAssistantMessageParts,
                        state.streamFinishReason,
                      );
                    const uncertainToolOutcome =
                      hasUncertainProviderToolOutcome(
                        lastAssistantMessageParts,
                      );
                    const loopTriggeredRetry =
                      stoppedDueToAssistantContentLoop ||
                      state.stoppedDueToDoomLoop;
                    const loopContinuation = loopTriggeredRetry
                      ? prepareAgentLoopContinuation(messages)
                      : undefined;
                    const loopRecoverySourceMessageId =
                      loopContinuation?.messages.findLast(
                        (message) => message.role === "assistant",
                      )?.id;
                    const emptyResponseContinuation =
                      terminalEmptyResponse && !uncertainToolOutcome
                        ? prepareProviderDisconnectContinuation(messages)
                        : undefined;
                    const loopRecoveryMessages = loopContinuation
                      ? [...state.finalMessages, ...loopContinuation.messages]
                      : undefined;
                    const imageRecovery =
                      state.providerRejectedMultimodalToolResults
                        ? omitImageViewToolResultsForProviderRetry(
                            loopRecoveryMessages ?? messages,
                          )
                        : {
                            messages: loopRecoveryMessages ?? messages,
                            omittedCount: 0,
                          };
                    const shouldRetryWithoutImageToolResults =
                      imageRecovery.omittedCount > 0 &&
                      !isAborted &&
                      !shouldRecoverAbliterationStreamError;
                    const hasImageAttachmentForRecovery =
                      countFileAttachments(
                        loopRecoveryMessages ?? state.finalMessages,
                      ).imageCount > 0;
                    const hasImageToolResultForRecovery =
                      uiMessagesContainImageViewResult(
                        loopRecoveryMessages ?? state.finalMessages,
                      );
                    // A paid DeepSeek transport failure retries the failed
                    // step's model without the failed upstream, before
                    // vision-summary or model-switch recovery.
                    const paidProviderSkip =
                      paidDeepSeekRoute &&
                      hasTerminalProviderStreamError &&
                      !providerContentBlocked &&
                      !shouldRecoverAbliterationStreamError &&
                      !loopTriggeredRetry &&
                      isPaidDeepSeekRecoveryModel(
                        activeModelName,
                        subscription,
                      ) &&
                      isRetriableProviderStreamDisconnectError(
                        state.providerError,
                      );
                    // Ergo cannot read images or PDFs, so paid recovery
                    // switches to Grok once this request has media.
                    if (
                      paidDeepSeekRoute &&
                      fallbackModel === MAX_ERGO_MODEL_KEY &&
                      messagesNeedMaxVisionModel([
                        ...state.finalMessages,
                        ...messages,
                      ])
                    )
                      fallbackModel = GROK_4_6_BEDROCK_MODEL_KEY;
                    const shouldRetryWithVisionSummary =
                      !paidProviderSkip &&
                      directGlmVisionEnabled &&
                      !shouldRecoverAbliterationStreamError &&
                      !visionSummaryRecovery.isEnabled() &&
                      !providerContentBlocked &&
                      hasTerminalProviderStreamError &&
                      (shouldRetryWithFallback ||
                        shouldRetryWithoutImageToolResults) &&
                      (hasImageAttachmentForRecovery ||
                        hasImageToolResultForRecovery);
                    const visionSummaryRecoveryError =
                      state.providerError ??
                      new Error("Direct vision route failed");

                    // Provider recovery cannot repair a failed local browser
                    // safety read; fence it before any model selection.
                    primaryProviderRecovery: if (
                      !isTrustedBrowserHandoffReadFailure(
                        state.providerError,
                      ) &&
                      !uncertainToolOutcome &&
                      (!loopTriggeredRetry || loopContinuation !== undefined) &&
                      (shouldRecoverAbliterationStreamError ||
                        shouldRetryWithFallback ||
                        emptyResponseContinuation ||
                        shouldRetryWithoutImageToolResults ||
                        shouldRetryWithVisionSummary) &&
                      !isRetryWithFallback
                    ) {
                      const retryReason =
                        terminalEmptyResponse && emptyResponseContinuation
                          ? "empty_answer_continuation"
                          : terminalEmptyResponse
                            ? "empty_answer"
                            : shouldRetryWithVisionSummary
                              ? "vision_summary_recovery"
                              : shouldRetryWithoutImageToolResults
                                ? "image_tool_result_rejection"
                                : providerContentBlocked
                                  ? "content_filter"
                                  : stoppedDueToAssistantContentLoop
                                    ? "assistant_content_loop"
                                    : state.stoppedDueToDoomLoop
                                      ? "doom_loop"
                                      : shouldRetryInterruptedToolInput
                                        ? "interrupted_tool_input"
                                        : shouldRetryNonDurableOutputLimit
                                          ? "non_durable_output_limit"
                                          : shouldRetryReasoningOnlyProviderError
                                            ? "reasoning_only_provider_error"
                                            : "incomplete_stream";
                      const blockedProviderModel = providerContentBlocked
                        ? state.responseModel
                        : undefined;
                      const retryModel = shouldRecoverAbliterationStreamError
                        ? fallbackModel
                        : paidProviderSkip
                          ? activeModelName
                          : shouldRetryWithVisionSummary
                            ? selectModel(
                                mode,
                                subscription,
                                selectedModelOverride,
                                false,
                                false,
                                { extraUsageAvailable, maxIncluded },
                              )
                            : shouldRetryWithoutImageToolResults
                              ? selectedModel
                              : providerContentBlocked
                                ? getContentFilterRetryModel(
                                    selectedModel,
                                    mode,
                                    blockedProviderModel,
                                    fallbackModel,
                                    { subscription },
                                  )
                                : fallbackModel;
                      const retryModelSlug =
                        trackedProvider.languageModel(retryModel).modelId;
                      const shouldAttemptProviderRetry =
                        (shouldRecoverAbliterationStreamError ||
                          !(
                            state.providerError instanceof
                            AbliterationVisionError
                          )) &&
                        (!isAborted || stoppedDueToAssistantContentLoop) &&
                        !userStopSignal.signal.aborted &&
                        (isAutoModel ||
                          paidProviderSkip ||
                          Boolean(emptyResponseContinuation) ||
                          shouldRecoverAbliterationStreamError ||
                          shouldRetryWithVisionSummary ||
                          providerContentBlocked ||
                          shouldRetryWithoutImageToolResults ||
                          loopTriggeredRetry ||
                          shouldRetryInterruptedToolInput ||
                          shouldRetryExplicitDeepSeekProReasoning);
                      let recoveredVisionMessages:
                        typeof state.finalMessages | undefined;
                      if (
                        shouldAttemptProviderRetry &&
                        shouldRetryWithVisionSummary
                      ) {
                        visionSummaryRecovery.activate({
                          error: visionSummaryRecoveryError,
                          source: hasImageAttachmentForRecovery
                            ? "attachment"
                            : "file_view",
                        });
                        try {
                          recoveredVisionMessages =
                            await describeImageAttachmentsWithAuxiliaryVision({
                              messages:
                                omitImageViewToolResultsForProviderRetry(
                                  loopRecoveryMessages ?? state.finalMessages,
                                ).messages,
                              requestId,
                              userId,
                              chatId,
                              abortSignal: userStopSignal.signal,
                              onCost: (costDollars) => {
                                usageTracker.providerCost += costDollars;
                                usageTracker.nonModelCost += costDollars;
                                chatLogger
                                  ?.getBuilder()
                                  .addToolCost(costDollars);
                              },
                              cacheDescription: cacheAuxiliaryVisionDescription,
                            });
                        } catch (summaryError) {
                          visionSummaryRecoveryFailure = summaryError;
                          phLogger.error("Vision summary recovery failed", {
                            event: "vision_summary_recovery_failed",
                            chatId,
                            endpoint,
                            mode,
                            userId,
                            subscription,
                            ...extractErrorDetails(summaryError),
                            ...getAuxiliaryVisionRecoveryFailureDiagnostic(
                              summaryError,
                            ),
                          });
                        }
                      }
                      phLogger.warn(
                        shouldRetryWithVisionSummary
                          ? "Direct vision routes failed - retrying with MiniMax summary"
                          : shouldRetryWithoutImageToolResults
                            ? "Provider rejected image tool output - retrying without images"
                            : retryReason === "content_filter"
                              ? "Provider content filter triggered fallback model retry"
                              : retryReason === "assistant_content_loop"
                                ? "Assistant content loop detected - triggering fallback"
                                : retryReason === "doom_loop"
                                  ? "Agent doom loop detected - triggering fallback"
                                  : retryReason === "interrupted_tool_input"
                                    ? "Provider stream errored during tool input - triggering bounded fallback"
                                    : retryReason ===
                                        "reasoning_only_provider_error"
                                      ? "Provider stream errored after reasoning-only output - triggering bounded fallback"
                                      : hasTerminalProviderStreamError
                                        ? "Provider stream errored before useful output - triggering fallback"
                                        : "Stream finished incomplete - triggering fallback",
                        {
                          chatId,
                          endpoint,
                          mode,
                          model: selectedModel,
                          userId,
                          subscription,
                          messageCount: messages.length,
                          ...getProviderOutputDiagnostics(
                            lastAssistantMessageParts,
                          ),
                          isRetryWithFallback,
                          assistantMessageId,
                          retryReason,
                          blockedProviderModel,
                          retryModel,
                          retryModelSlug,
                          stoppedDueToDoomLoop: state.stoppedDueToDoomLoop,
                          assistantContentLoop:
                            assistantContentLoopDetection.detected
                              ? {
                                  reason: assistantContentLoopDetection.reason,
                                  repeatCount:
                                    assistantContentLoopDetection.repeatCount,
                                }
                              : undefined,
                          shouldRetryInterruptedToolInput,
                          shouldRetryNonDurableOutputLimit,
                          imageToolResultsOmitted: imageRecovery.omittedCount,
                          visionSummaryRecovery: shouldRetryWithVisionSummary,
                        },
                      );

                      // Retry with the fallback model for content-filter,
                      // incomplete, or reasoning-only terminal provider streams.
                      // For image-tool rejection, retry the same selected model
                      // after replacing image outputs with text placeholders.
                      const retryMessageId = generateId();
                      if (
                        shouldAttemptProviderRetry &&
                        !visionSummaryRecoveryFailure &&
                        !userStopSignal.signal.aborted
                      ) {
                        await taskOutcomeSurvey?.linkMessage(retryMessageId);
                      }
                      isAborted ||= userStopSignal.signal.aborted;

                      if (
                        shouldAttemptProviderRetry &&
                        !visionSummaryRecoveryFailure &&
                        !userStopSignal.signal.aborted
                      ) {
                        isRetryWithFallback = true;
                        // A paid retry avoids the failed upstream, which
                        // Ergo and Kimi can share with DeepSeek. A skip with
                        // an unknown upstream uses a fresh OpenRouter session.
                        const failedProviderSlug = paidDeepSeekRoute
                          ? getFailedOpenRouterProviderSlug(
                              state.providerError,
                              state.providerErrorMetadata,
                            )
                          : undefined;
                        streamCtx.ignoredProviderSlugs = failedProviderSlug
                          ? [failedProviderSlug]
                          : undefined;
                        streamCtx.cacheSessionRecoveryKey =
                          paidProviderSkip && !failedProviderSlug
                            ? `${requestId}:provider-skip`
                            : undefined;
                        if (paidProviderSkip)
                          phLogger.info("Paid provider skip retry", {
                            event: "ask_paid_provider_skip_retry",
                            chatId,
                            mode,
                            retryModel,
                            ignoredProviderSlugs:
                              streamCtx.ignoredProviderSlugs ?? [],
                            sessionReset: Boolean(
                              streamCtx.cacheSessionRecoveryKey,
                            ),
                          });
                        state.lastStepInputTokens = 0;
                        state.stoppedDueToStepLimit = false;
                        state.streamFinishReason = undefined;
                        state.providerError = undefined;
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
                        const fallbackStartTime = Date.now();
                        preFallbackCacheRead = usageTracker.cacheReadTokens;
                        preFallbackCacheWrite = usageTracker.cacheWriteTokens;

                        retryUsedFallbackModel =
                          retryUsesDifferentModel(selectedModel, retryModel) ||
                          providerContentBlocked;
                        resetServedModelTelemetryForRetry(state);
                        if (loopContinuation) {
                          state.finalMessages = [
                            ...(shouldRetryWithVisionSummary
                              ? recoveredVisionMessages!
                              : imageRecovery.omittedCount > 0
                                ? imageRecovery.messages
                                : loopRecoveryMessages!),
                            {
                              id: generateId(),
                              role: "user",
                              metadata: { isAutoContinue: true },
                              parts: [
                                {
                                  type: "text",
                                  text: AGENT_LOOP_CONTINUATION_PROMPT,
                                },
                              ],
                            },
                          ];
                          usageTracker.prepareModelRetry({
                            isLoopRecovery: true,
                          });
                          const preservedFileIds = getFileAccumulator()
                            .getAll()
                            .map((file) => file.fileId);
                          for (const message of loopContinuation.messages) {
                            if (message.role !== "assistant") continue;
                            await observeFinish(
                              "save_message",
                              () =>
                                saveMessage({
                                  chatId,
                                  userId,
                                  message:
                                    summarizationTracker.processMessageForSave(
                                      message.id === loopRecoverySourceMessageId
                                        ? markLoopRecoveryCheckpoint(
                                            message,
                                            retryMessageId,
                                          )
                                        : message,
                                    ),
                                  extraFileIds: preservedFileIds,
                                  model: configuredModelId,
                                  mode,
                                  generationStartedAt: streamStartTime,
                                  generationTimeMs:
                                    fallbackStartTime - streamStartTime,
                                }),
                              "provider_retry",
                            );
                          }
                        } else if (
                          emptyResponseContinuation ||
                          shouldRecoverAbliterationStreamError
                        ) {
                          const continuation =
                            emptyResponseContinuation ??
                            prepareProviderDisconnectContinuation(messages);
                          if (!continuation?.preservedCompletedToolCount) {
                            usageTracker.prepareModelRetry(
                              getProviderRetryUsageOptions({
                                loopRecovery: loopTriggeredRetry,
                                nonDurableOutputLimit:
                                  shouldRetryNonDurableOutputLimit,
                              }),
                            );
                          }
                          if (
                            continuation &&
                            (continuation.preservedCompletedToolCount > 0 ||
                              continuation.preservedUnknownToolCount > 0)
                          ) {
                            state.finalMessages = [
                              ...state.finalMessages,
                              ...continuation.messages,
                              {
                                id: generateId(),
                                role: "user",
                                parts: [
                                  {
                                    type: "text",
                                    text: PROVIDER_DISCONNECT_CONTINUATION_PROMPT,
                                  },
                                ],
                              },
                            ];
                          }
                        } else if (shouldRetryWithVisionSummary) {
                          state.finalMessages = recoveredVisionMessages!;
                          usageTracker.prepareModelRetry(
                            getProviderRetryUsageOptions({
                              loopRecovery: loopTriggeredRetry,
                              nonDurableOutputLimit:
                                shouldRetryNonDurableOutputLimit,
                            }),
                          );
                        } else if (shouldRetryWithoutImageToolResults) {
                          state.finalMessages =
                            omitTrailingStepStartAssistantMessage(
                              imageRecovery.messages,
                            );
                        } else {
                          // Ordinary failed-provider retries replace model usage;
                          // loop recovery and output-limit legs stay billed.
                          usageTracker.prepareModelRetry(
                            getProviderRetryUsageOptions({
                              loopRecovery: loopTriggeredRetry,
                              nonDurableOutputLimit:
                                shouldRetryNonDurableOutputLimit,
                            }),
                          );
                        }

                        abliteratedTelemetry?.setMessageId(retryMessageId);
                        if (userStopSignal.signal.aborted) {
                          isAborted = true;
                          break primaryProviderRecovery;
                        }
                        const retryResult = await createStream(
                          retryModel,
                          blockedProviderModel
                            ? [blockedProviderModel]
                            : undefined,
                        );

                        writer.merge(
                          retryResult.toUIMessageStream({
                            onError: formatToolStreamError,
                            generateMessageId: () => retryMessageId,
                            messageMetadata: ({ part }) => {
                              if (part.type === "start") {
                                return {
                                  mode,
                                  createdAt: fallbackStartTime,
                                  generationStartedAt: fallbackStartTime,
                                  ...(loopRecoverySourceMessageId && {
                                    recoverySourceMessageId:
                                      loopRecoverySourceMessageId,
                                  }),
                                };
                              }

                              if (part.type === "finish") {
                                return {
                                  mode,
                                  createdAt: fallbackStartTime,
                                  generationStartedAt: fallbackStartTime,
                                  generationTimeMs:
                                    Date.now() - fallbackStartTime,
                                };
                              }
                            },
                            onFinish: async ({
                              messages: retryMessages,
                              isAborted: retryAborted,
                            }) => {
                              try {
                                const retryAssistant = retryMessages.findLast(
                                  (message) => message.role === "assistant",
                                );
                                // A failed local safety read is the terminal
                                // error; never replace it with a provider empty answer.
                                const retryEmptyResponse =
                                  !retryAborted &&
                                  !userStopSignal.signal.aborted &&
                                  !isTrustedBrowserHandoffReadFailure(
                                    state.providerError,
                                  ) &&
                                  isTerminalEmptyAssistantResponse(
                                    retryAssistant?.parts ?? [],
                                    state.streamFinishReason,
                                  );
                                if (retryEmptyResponse) {
                                  state.streamFinishReason = "error";
                                  state.providerError = new Error(
                                    "Provider completed without a usable answer",
                                  );
                                  appendProviderEmptyResponseFailure(
                                    retryMessages,
                                    retryMessageId,
                                    writer,
                                  );
                                }
                                // Cleanup for retry
                                preemptiveTimeout?.clear();
                                if (!subscriberStopped) {
                                  await observeFinish(
                                    "stop_cancellation_subscriber",
                                    () => cancellationSubscriber.stop(),
                                    "provider_retry",
                                  );
                                  subscriberStopped = true;
                                }

                                const sandboxInfo =
                                  sandboxManager.getSandboxInfo();
                                chatLogger!.setSandbox(sandboxInfo);
                                // Use fallback-only cache tokens (subtract pre-fallback snapshot)
                                // so the wide event isn't mixing cumulative cache with retry-only usage
                                const fallbackCacheRead =
                                  usageTracker.cacheReadTokens -
                                  preFallbackCacheRead;
                                const fallbackCacheWrite =
                                  usageTracker.cacheWriteTokens -
                                  preFallbackCacheWrite;
                                const fallbackCacheTotal =
                                  fallbackCacheRead + fallbackCacheWrite;
                                chatLogger!.setCacheMetrics({
                                  cacheHitRate:
                                    fallbackCacheTotal > 0
                                      ? fallbackCacheRead / fallbackCacheTotal
                                      : null,
                                  cacheReadTokens: fallbackCacheRead,
                                  cacheWriteTokens: fallbackCacheWrite,
                                });
                                captureToolCalls({
                                  posthog,
                                  chatLogger,
                                  userId,
                                  mode,
                                });
                                await observeFinish(
                                  "drain_background_work",
                                  () => drainBackgroundStreamWork(),
                                  "provider_retry",
                                );
                                // Final reconciliation can change the finish
                                // reason to budget-exhausted; do it before
                                // analytics and persistence consume state.
                                await deductAccumulatedUsage(
                                  retryMessageId,
                                  "provider_retry",
                                );
                                const providerContentBlocked =
                                  isProviderContentFilterFinishReason(
                                    state.streamFinishReason,
                                  );
                                // A local browser safety read can fail during a
                                // fallback leg; it is terminal, never success.
                                // A failed prepareStep never sets an "error"
                                // finish reason, so the error itself decides.
                                const retryTerminalTrustedLocalReadError =
                                  !retryAborted &&
                                  isTrustedBrowserHandoffReadFailure(
                                    state.providerError,
                                  );
                                const outcome = retryAborted
                                  ? "aborted"
                                  : providerContentBlocked ||
                                      retryTerminalTrustedLocalReadError ||
                                      retryEmptyResponse
                                    ? "error"
                                    : "success";
                                captureAgentCompletionAnalytics({
                                  responseMessageId: retryMessageId,
                                  cacheHistoryTelemetry:
                                    state.cacheHistoryTelemetry,
                                  usageMeasurement:
                                    usageTracker.measurementProperties(
                                      selectedModel,
                                    ),
                                  hasResponseContent:
                                    !retryEmptyResponse &&
                                    hasCompletedAssistantText(
                                      retryMessages,
                                      retryMessageId,
                                    ),
                                  abliteratedProviderSummary:
                                    abliteratedTelemetry?.getSummary(),
                                  posthog,
                                  userId,
                                  chatId,
                                  endpoint,
                                  mode,
                                  subscription,
                                  sandboxInfo,
                                  outcome,
                                  abortSource: resolveAgentAbortSource({
                                    outcome,
                                    stoppedDueToBudgetExhaustion:
                                      state.stoppedDueToBudgetExhaustion,
                                    stoppedDueToAgentRunSpendCap:
                                      state.stoppedDueToAgentRunSpendCap,
                                    stoppedDueToElapsedTimeout:
                                      state.stoppedDueToElapsedTimeout,
                                    userStopRequested:
                                      userStopSignal.signal.aborted,
                                  }),
                                  chatLogger,
                                  selectedModel,
                                  configuredModelId,
                                  responseModel: state.responseModel,
                                  fallbackServed:
                                    state.responseModel &&
                                    retryUsedFallbackModel
                                      ? true
                                      : state.fallbackServed,
                                  finishReason: state.streamFinishReason,
                                  budgetAbortDetails: state.budgetAbortDetails,
                                  isAutoContinue: !!isAutoContinue,
                                  experiment: routingExperimentContext,
                                  stepLimitTelemetry:
                                    buildAgentStepLimitTelemetry({
                                      configuredMaxSteps:
                                        state.configuredMaxSteps,
                                      stepCount: state.agentStepCount,
                                      stepLimitReached:
                                        state.stoppedDueToStepLimit,
                                      finalStepHasText: state.lastStepHasText,
                                      todoRunMetrics:
                                        getTodoManager().getRunMetrics(),
                                    }),
                                });
                                if (
                                  providerContentBlocked ||
                                  retryTerminalTrustedLocalReadError ||
                                  retryEmptyResponse
                                ) {
                                  chatLogger!.emitUnexpectedError(
                                    state.providerError ??
                                      createProviderContentBlockedFinishReasonError(),
                                  );
                                } else {
                                  chatLogger!.emitSuccess({
                                    finishReason: state.streamFinishReason,
                                    wasAborted: retryAborted,
                                    wasPreemptiveTimeout: false,
                                    hadSummarization:
                                      summarizationTracker.hasSummarized,
                                  });
                                }

                                const generatedTitle = await observeFinish(
                                  "wait_title_generation",
                                  () => titlePromise,
                                  "provider_retry",
                                );

                                {
                                  const mergedTodos =
                                    getTodoManager().mergeWith(
                                      baseTodos,
                                      retryMessageId,
                                    );

                                  if (
                                    generatedTitle ||
                                    state.streamFinishReason ||
                                    mergedTodos.length > 0
                                  ) {
                                    await observeFinish(
                                      "update_chat",
                                      () =>
                                        updateChat({
                                          chatId,
                                          title: generatedTitle,
                                          finishReason:
                                            state.streamFinishReason,
                                          todos: mergedTodos,
                                          defaultModelSlug: mode,
                                          sandboxType:
                                            sandboxManager.getEffectivePreference(),
                                          selectedModel: selectedModelOverride,
                                        }),
                                      "provider_retry",
                                    );
                                  } else {
                                    await observeFinish(
                                      "prepare_new_stream",
                                      () => prepareForNewStream({ chatId }),
                                      "provider_retry",
                                    );
                                  }

                                  const accumulatedFiles =
                                    getFileAccumulator().getAll();
                                  const newFileIds = accumulatedFiles.map(
                                    (f) => f.fileId,
                                  );

                                  // Only save NEW assistant messages from retry (skip already-saved user messages)
                                  await persistThenRecordFreeAgentAskResponse({
                                    enrollment: freeAgentActivation,
                                    mode,
                                    succeeded:
                                      outcome === "success" &&
                                      state.streamFinishReason !== "error" &&
                                      state.providerError == null,
                                    messages: retryMessages,
                                    responseId: retryMessageId,
                                    onPersistedSuccess:
                                      commitDeferredRegenerate?.(
                                        retryMessageId,
                                        mergedTodos,
                                        assistantMessageId,
                                      ),
                                    persist: async () => {
                                      let finalAssistantSaved = false;
                                      for (const msg of retryMessages) {
                                        if (msg.role !== "assistant") continue;

                                        const processed =
                                          summarizationTracker.processMessageForSave(
                                            msg,
                                          );

                                        const acknowledgement =
                                          await observeFinish(
                                            "save_message",
                                            () =>
                                              saveMessage({
                                                chatId,
                                                userId,
                                                message: processed,
                                                extraFileIds: newFileIds,
                                                usage: state.streamUsage,
                                                model: state.responseModel,
                                                mode,
                                                generationStartedAt:
                                                  fallbackStartTime,
                                                generationTimeMs:
                                                  Date.now() -
                                                  fallbackStartTime,
                                                finishReason:
                                                  state.streamFinishReason,
                                                userInitiatedAbort:
                                                  retryAborted &&
                                                  !(
                                                    preemptiveTimeout?.isPreemptive() ??
                                                    false
                                                  ) &&
                                                  !state.stoppedDueToBudgetExhaustion &&
                                                  !state.stoppedDueToAgentRunSpendCap &&
                                                  !state.stoppedDueToElapsedTimeout,
                                                abliterationRouting:
                                                  abliteratedTelemetry?.getRoutingMarker(
                                                    !retryAborted &&
                                                      state.streamFinishReason ===
                                                        "stop",
                                                  ),
                                              }),
                                            "provider_retry",
                                          );
                                        if (
                                          isFinalAssistantSaveReceipt(
                                            processed,
                                            retryMessageId,
                                            acknowledgement,
                                          )
                                        ) {
                                          finalAssistantSaved = true;
                                        }
                                      }
                                      return finalAssistantSaved;
                                    },
                                  });

                                  // Send file metadata via stream for resumable stream clients
                                  sendFileMetadataToStream(accumulatedFiles);
                                }

                                // Verify fallback produced valid content
                                const fallbackAssistantMessage = retryMessages
                                  .slice()
                                  .reverse()
                                  .find((m) => m.role === "assistant");
                                const fallbackHasContent =
                                  fallbackAssistantMessage?.parts?.some(
                                    (p) =>
                                      p.type === "text" ||
                                      p.type?.startsWith("tool-") ||
                                      p.type === "reasoning",
                                  ) ?? false;
                                const fallbackPartTypes =
                                  fallbackAssistantMessage?.parts?.map(
                                    (p) => p.type,
                                  ) ?? [];

                                phLogger.info("Fallback completed", {
                                  chatId,
                                  endpoint,
                                  mode,
                                  originalModel: selectedModel,
                                  originalAssistantMessageId:
                                    assistantMessageId,
                                  fallbackModel: retryModel,
                                  fallbackAssistantMessageId: retryMessageId,
                                  fallbackDurationMs:
                                    Date.now() - fallbackStartTime,
                                  fallbackSuccess:
                                    fallbackHasContent && !retryEmptyResponse,
                                  fallbackWasAborted: retryAborted,
                                  fallbackMessageCount: retryMessages.length,
                                  fallbackPartTypes,
                                  preFallbackCacheReadTokens:
                                    preFallbackCacheRead,
                                  preFallbackCacheWriteTokens:
                                    preFallbackCacheWrite,
                                  fallbackCacheReadTokens: fallbackCacheRead,
                                  fallbackCacheWriteTokens: fallbackCacheWrite,
                                  fallbackCacheHitRate:
                                    fallbackCacheTotal > 0
                                      ? fallbackCacheRead / fallbackCacheTotal
                                      : null,
                                  userId,
                                  subscription,
                                  retryReason,
                                  imageToolResultsOmitted:
                                    imageRecovery.omittedCount,
                                });

                                shutdownPostHog(posthog);
                              } finally {
                                await observeFinish(
                                  "release_run_lock",
                                  () => releaseFreeRunLockOnce(),
                                  "provider_retry",
                                );
                              }
                            },
                            sendReasoning: true,
                          }),
                        );

                        primaryProviderErrors.discard();
                        retryScheduled = true;
                        return; // Skip normal cleanup - retry handles it
                      }
                    }

                    // No recovery (success, declined or Stop): publish the
                    // held terminal chunks before any trailing writes.
                    primaryProviderErrors.release();

                    // A failed local safety read is the terminal error; a
                    // stale "stop" must not replace it with a provider empty answer.
                    if (
                      terminalEmptyResponse &&
                      !isAborted &&
                      !userStopSignal.signal.aborted &&
                      !isTrustedBrowserHandoffReadFailure(state.providerError)
                    ) {
                      state.streamFinishReason = "error";
                      state.providerError = new Error(
                        "Provider completed without a usable answer",
                      );
                      appendProviderEmptyResponseFailure(
                        messages,
                        assistantMessageId,
                        writer,
                      );
                    }

                    const isPreemptiveAbort =
                      preemptiveTimeout?.isPreemptive() ?? false;
                    const onFinishStartTime = Date.now();
                    const triggerTime = preemptiveTimeout?.getTriggerTime();
                    const logCleanupStage = ({
                      phase,
                      step,
                      stepStartTime,
                    }: {
                      phase: "started" | "completed";
                      step: string;
                      stepStartTime: number;
                    }) => {
                      if (!isPreemptiveAbort) return;

                      console.info(
                        JSON.stringify({
                          ...chatLogger?.getDiagnosticContext(),
                          timestamp: new Date().toISOString(),
                          level: "info",
                          event: "preemptive_timeout_cleanup_stage",
                          service: "chat-handler",
                          environment:
                            process.env.VERCEL_ENV ??
                            process.env.NODE_ENV ??
                            "unknown",
                          request_id: requestId,
                          user_id: userId,
                          chat_id: chatId,
                          endpoint,
                          phase,
                          stage: step,
                          stage_duration_ms:
                            phase === "completed"
                              ? Date.now() - stepStartTime
                              : undefined,
                          elapsed_since_timeout_ms: triggerTime
                            ? Date.now() - triggerTime
                            : null,
                        }),
                      );
                    };

                    const beginStep = (step: string): number => {
                      const stepStartTime = Date.now();
                      logCleanupStage({
                        phase: "started",
                        step,
                        stepStartTime,
                      });
                      return stepStartTime;
                    };

                    // Helper to log step timing during preemptive timeout
                    const logStep = (step: string, stepStartTime: number) => {
                      if (isPreemptiveAbort) {
                        logCleanupStage({
                          phase: "completed",
                          step,
                          stepStartTime,
                        });
                        const stepDuration = Date.now() - stepStartTime;
                        const totalElapsed =
                          Date.now() - (triggerTime || onFinishStartTime);
                        phLogger.info("Preemptive timeout cleanup step", {
                          ...chatLogger?.getDiagnosticContext(),
                          chatId,
                          step,
                          stepDurationMs: stepDuration,
                          totalElapsedSinceTriggerMs: totalElapsed,
                          endpoint,
                        });
                      }
                    };

                    if (isPreemptiveAbort) {
                      phLogger.info("Preemptive timeout onFinish started", {
                        ...chatLogger?.getDiagnosticContext(),
                        chatId,
                        endpoint,
                        timeSinceTriggerMs: triggerTime
                          ? onFinishStartTime - triggerTime
                          : null,
                        messageCount: messages.length,
                      });
                    }

                    // Clear pre-emptive timeout
                    let stepStart = beginStep("clear_timeout");
                    preemptiveTimeout?.clear();
                    logStep("clear_timeout", stepStart);

                    // Stop cancellation subscriber
                    stepStart = beginStep("stop_cancellation_subscriber");
                    await observeFinish(
                      "stop_cancellation_subscriber",
                      () => cancellationSubscriber.stop(),
                      "primary",
                    );
                    subscriberStopped = true;
                    logStep("stop_cancellation_subscriber", stepStart);

                    // Clear finish reason for user-initiated aborts (not pre-emptive timeouts)
                    // This prevents showing "going off course" message when user clicks stop
                    if (
                      isAborted &&
                      !isPreemptiveAbort &&
                      !state.stoppedDueToBudgetExhaustion &&
                      !state.stoppedDueToAgentRunSpendCap
                    ) {
                      state.streamFinishReason = undefined;
                    }

                    // Emit wide event
                    stepStart = beginStep("settle_usage_and_emit_success");
                    const sandboxInfo = sandboxManager.getSandboxInfo();
                    chatLogger!.setSandbox(sandboxInfo);
                    chatLogger!.setCacheMetrics({
                      cacheHitRate: usageTracker.cacheHitRate,
                      cacheReadTokens: usageTracker.cacheReadTokens,
                      cacheWriteTokens: usageTracker.cacheWriteTokens,
                    });
                    captureToolCalls({ posthog, chatLogger, userId, mode });
                    await observeFinish(
                      "drain_background_work",
                      () => drainBackgroundStreamWork(),
                      "primary",
                    );
                    // Final reconciliation can change the finish reason to
                    // budget-exhausted; do it before analytics and persistence
                    // consume state.
                    await deductAccumulatedUsage();
                    const finalProviderContentBlocked =
                      isProviderContentFilterFinishReason(
                        state.streamFinishReason,
                      );
                    // A failed local browser safety read is never recovered
                    // above, so its terminal error cannot be reported as success.
                    // A failed prepareStep never sets an "error" finish reason
                    // (it is unset or a completed step's), so the error decides.
                    const terminalTrustedLocalReadError =
                      !isAborted &&
                      isTrustedBrowserHandoffReadFailure(state.providerError);
                    const outcome = isAborted
                      ? "aborted"
                      : finalProviderContentBlocked ||
                          terminalTrustedLocalReadError ||
                          visionSummaryRecoveryFailure ||
                          (terminalEmptyResponse &&
                            state.streamFinishReason === "error")
                        ? "error"
                        : "success";
                    captureAgentCompletionAnalytics({
                      responseMessageId: assistantMessageId,
                      cacheHistoryTelemetry: state.cacheHistoryTelemetry,
                      usageMeasurement:
                        usageTracker.measurementProperties(selectedModel),
                      hasResponseContent:
                        outcome === "success" &&
                        hasCompletedAssistantText(messages, assistantMessageId),
                      abliteratedProviderSummary:
                        abliteratedTelemetry?.getSummary(),
                      posthog,
                      userId,
                      chatId,
                      endpoint,
                      mode,
                      subscription,
                      sandboxInfo,
                      outcome,
                      abortSource: resolveAgentAbortSource({
                        outcome,
                        stoppedDueToBudgetExhaustion:
                          state.stoppedDueToBudgetExhaustion,
                        stoppedDueToAgentRunSpendCap:
                          state.stoppedDueToAgentRunSpendCap,
                        stoppedDueToElapsedTimeout:
                          state.stoppedDueToElapsedTimeout,
                        userStopRequested: userStopSignal.signal.aborted,
                      }),
                      chatLogger,
                      selectedModel,
                      configuredModelId,
                      responseModel: state.responseModel,
                      fallbackServed:
                        state.responseModel && retryUsedFallbackModel
                          ? true
                          : state.fallbackServed,
                      finishReason: state.streamFinishReason,
                      budgetAbortDetails: state.budgetAbortDetails,
                      isAutoContinue: !!isAutoContinue,
                      experiment: routingExperimentContext,
                      stepLimitTelemetry: buildAgentStepLimitTelemetry({
                        configuredMaxSteps: state.configuredMaxSteps,
                        stepCount: state.agentStepCount,
                        stepLimitReached: state.stoppedDueToStepLimit,
                        finalStepHasText: state.lastStepHasText,
                        todoRunMetrics: getTodoManager().getRunMetrics(),
                      }),
                    });
                    if (visionSummaryRecoveryFailure) {
                      chatLogger!.emitUnexpectedError(
                        visionSummaryRecoveryFailure,
                      );
                    } else if (
                      finalProviderContentBlocked ||
                      terminalTrustedLocalReadError ||
                      (terminalEmptyResponse &&
                        state.streamFinishReason === "error")
                    ) {
                      chatLogger!.emitUnexpectedError(
                        state.providerError ??
                          createProviderContentBlockedFinishReasonError(),
                      );
                    } else {
                      chatLogger!.emitSuccess({
                        finishReason: state.streamFinishReason,
                        wasAborted: isAborted,
                        wasPreemptiveTimeout: isPreemptiveAbort,
                        hadSummarization: summarizationTracker.hasSummarized,
                      });
                    }
                    logStep("settle_usage_and_emit_success", stepStart);

                    // Sandbox cleanup is automatic with auto-pause
                    // The sandbox will auto-pause after inactivity timeout (7 minutes)
                    // No manual pause needed

                    // Always wait for title generation to complete
                    stepStart = beginStep("wait_title_generation");
                    const generatedTitle = await observeFinish(
                      "wait_title_generation",
                      () => titlePromise,
                      "primary",
                    );
                    logStep("wait_title_generation", stepStart);

                    {
                      stepStart = beginStep("merge_todos");
                      const mergedTodos = getTodoManager().mergeWith(
                        baseTodos,
                        assistantMessageId,
                      );
                      logStep("merge_todos", stepStart);

                      const shouldPersist = regenerate
                        ? true
                        : Boolean(
                            generatedTitle ||
                            state.streamFinishReason ||
                            mergedTodos.length > 0,
                          );

                      if (shouldPersist) {
                        // updateChat automatically clears stream state (active_stream_id and canceled_at)
                        stepStart = beginStep("update_chat");
                        await observeFinish(
                          "update_chat",
                          () =>
                            updateChat({
                              chatId,
                              title: generatedTitle,
                              finishReason: state.streamFinishReason,
                              todos: mergedTodos,
                              defaultModelSlug: mode,
                              sandboxType:
                                sandboxManager.getEffectivePreference(),
                              selectedModel: selectedModelOverride,
                            }),
                          "primary",
                        );
                        logStep("update_chat", stepStart);
                      } else {
                        // If not persisting, still need to clear stream state
                        stepStart = beginStep("prepare_for_new_stream");
                        await observeFinish(
                          "prepare_new_stream",
                          () => prepareForNewStream({ chatId }),
                          "primary",
                        );
                        logStep("prepare_for_new_stream", stepStart);
                      }

                      stepStart = beginStep("get_accumulated_files");
                      const accumulatedFiles = getFileAccumulator().getAll();
                      const newFileIds = accumulatedFiles.map((f) => f.fileId);
                      logStep("get_accumulated_files", stepStart);

                      // Check if any messages have incomplete tool calls that need completion
                      const hasIncompleteToolCalls = messages.some(
                        (msg) =>
                          msg.role === "assistant" &&
                          msg.parts?.some(
                            (p: {
                              type?: string;
                              state?: string;
                              toolCallId?: string;
                            }) =>
                              p.type?.startsWith("tool-") &&
                              p.state !== "output-available" &&
                              p.toolCallId,
                          ),
                      );
                      const incompleteToolSummaries = isAborted
                        ? summarizeIncompleteToolParts(messages)
                        : [];
                      if (incompleteToolSummaries.length > 0) {
                        console.info(
                          JSON.stringify({
                            level: "info",
                            event: "abort_incomplete_tool_calls_detected",
                            service: "chat-handler",
                            timestamp: new Date().toISOString(),
                            chat_id: chatId,
                            user_id: userId,
                            mode,
                            finish_reason: state.streamFinishReason,
                            is_preemptive_abort: isPreemptiveAbort,
                            incomplete_tool_count:
                              incompleteToolSummaries.length,
                            incomplete_tools: incompleteToolSummaries,
                          }),
                        );
                      }

                      // On abort, streamText.onFinish may not have fired yet, so state.streamUsage
                      // could be undefined. Await usage from result to ensure we capture it.
                      // This must happen BEFORE we decide whether to skip saving.
                      let resolvedUsage: Record<string, unknown> | undefined =
                        state.streamUsage;
                      if (!resolvedUsage && isAborted) {
                        stepStart = beginStep("resolve_stream_usage");
                        try {
                          resolvedUsage = (await observeFinish(
                            "resolve_usage",
                            () => result.usage,
                            "primary",
                          )) as Record<string, unknown>;
                        } catch {
                          // Usage unavailable on abort - continue without it
                        } finally {
                          logStep("resolve_stream_usage", stepStart);
                        }
                      }

                      const hasUsageToRecord = Boolean(resolvedUsage);
                      const shouldSkipSaveSignal =
                        cancellationSubscriber.shouldSkipSave();
                      const isUserInitiatedAbort =
                        isAborted &&
                        !isPreemptiveAbort &&
                        !state.stoppedDueToBudgetExhaustion &&
                        !state.stoppedDueToAgentRunSpendCap &&
                        !state.stoppedDueToElapsedTimeout;
                      const hasAssistantContentToSave =
                        hasVisibleAssistantContent(messages);

                      // If aborted, skip message save only when:
                      // 1. skipSave signal received via Redis (edit/regenerate/retry — message will be discarded)
                      // 2. No assistant content, files, tools, or usage need backend persistence
                      if (
                        !isPreemptiveAbort &&
                        shouldSkipAbortedMessageSave({
                          isAborted,
                          shouldSkipSaveSignal,
                          hasVisibleAssistantContent: hasAssistantContentToSave,
                          hasNewFiles: newFileIds.length > 0,
                          hasIncompleteToolCalls,
                          hasUsageToRecord,
                        })
                      ) {
                        console.info(
                          JSON.stringify({
                            level: "info",
                            event: "abort_message_save_skipped",
                            service: "chat-handler",
                            timestamp: new Date().toISOString(),
                            chat_id: chatId,
                            user_id: userId,
                            mode,
                            finish_reason: state.streamFinishReason,
                            skip_save_signal: shouldSkipSaveSignal,
                            new_file_count: newFileIds.length,
                            has_visible_assistant_content:
                              hasAssistantContentToSave,
                            has_incomplete_tool_calls: hasIncompleteToolCalls,
                            has_usage_to_record: hasUsageToRecord,
                          }),
                        );
                        await observeFinish(
                          "drain_background_work",
                          () => drainBackgroundStreamWork(),
                          "primary",
                        );
                        await deductAccumulatedUsage();
                        shutdownPostHog(posthog);
                        return;
                      }

                      // Save messages (either full save or just append extraFileIds)
                      stepStart = beginStep("save_messages");
                      await persistThenRecordFreeAgentAskResponse({
                        enrollment: freeAgentActivation,
                        mode,
                        succeeded:
                          outcome === "success" &&
                          state.streamFinishReason !== "error" &&
                          state.providerError == null,
                        messages,
                        responseId: assistantMessageId,
                        onPersistedSuccess: commitDeferredRegenerate?.(
                          assistantMessageId,
                          mergedTodos,
                        ),
                        persist: async () => {
                          let finalAssistantSaved = false;
                          for (const message of messages) {
                            let processedMessage =
                              summarizationTracker.processMessageForSave(
                                message,
                              );

                            // Skip saving messages with no parts or files
                            // This prevents saving empty messages on error that would accumulate on retry
                            if (
                              (!processedMessage.parts ||
                                processedMessage.parts.length === 0) &&
                              newFileIds.length === 0
                            ) {
                              continue;
                            }

                            // Use resolvedUsage which was already awaited above on abort
                            // Falls back to state.streamUsage for non-abort cases
                            // On explicit user stop, use updateOnly as safety net:
                            // only patch existing messages (add files/usage), don't create new ones.
                            // Budget/provider/system aborts must insert partial work if no row exists.
                            let acknowledgement: unknown;
                            try {
                              acknowledgement = await observeFinish(
                                "save_message",
                                () =>
                                  saveMessage({
                                    chatId,
                                    userId,
                                    message: processedMessage,
                                    extraFileIds: newFileIds,
                                    model:
                                      state.responseModel || configuredModelId,
                                    mode,
                                    generationStartedAt:
                                      processedMessage.role === "assistant"
                                        ? streamStartTime
                                        : undefined,
                                    generationTimeMs:
                                      Date.now() - streamStartTime,
                                    finishReason: state.streamFinishReason,
                                    usage: resolvedUsage ?? state.streamUsage,
                                    abliterationRouting:
                                      abliteratedTelemetry?.getRoutingMarker(
                                        !isAborted &&
                                          state.streamFinishReason === "stop",
                                      ),
                                    userInitiatedAbort: isUserInitiatedAbort,
                                    updateOnly:
                                      shouldUseUpdateOnlyForAbortedSave({
                                        isAborted,
                                        isUserInitiatedAbort,
                                      })
                                        ? true
                                        : undefined,
                                    isHidden:
                                      isAutoContinue &&
                                      processedMessage.role === "user"
                                        ? true
                                        : undefined,
                                    wasAborted: isAborted,
                                    wasPreemptiveTimeout: isPreemptiveAbort,
                                  }),
                                "primary",
                              );
                            } catch (error) {
                              if (isPreemptiveAbort) {
                                console.error(
                                  JSON.stringify({
                                    level: "error",
                                    event:
                                      "preemptive_timeout_message_save_failed",
                                    service: "chat-handler",
                                    timestamp: new Date().toISOString(),
                                    chat_id: chatId,
                                    user_id: userId,
                                    message_id: processedMessage.id,
                                    message_role: processedMessage.role,
                                    mode,
                                    model:
                                      state.responseModel || configuredModelId,
                                    finish_reason: state.streamFinishReason,
                                    time_since_timeout_trigger_ms: triggerTime
                                      ? Date.now() - triggerTime
                                      : null,
                                    stream_duration_ms:
                                      Date.now() - streamStartTime,
                                    error_name:
                                      error instanceof Error
                                        ? error.name
                                        : typeof error,
                                    error_message:
                                      error instanceof Error
                                        ? error.message
                                        : String(error),
                                    error_metadata:
                                      error &&
                                      typeof error === "object" &&
                                      "metadata" in error
                                        ? (error as { metadata?: unknown })
                                            .metadata
                                        : undefined,
                                  }),
                                );
                              }
                              throw error;
                            }
                            if (
                              isFinalAssistantSaveReceipt(
                                processedMessage,
                                assistantMessageId,
                                acknowledgement,
                              )
                            ) {
                              finalAssistantSaved = true;
                            }
                          }
                          return finalAssistantSaved;
                        },
                      });
                      logStep("save_messages", stepStart);

                      // Send file metadata via stream for resumable stream clients
                      // Uses accumulated metadata directly - no DB query needed!
                      stepStart = beginStep("send_file_metadata");
                      sendFileMetadataToStream(accumulatedFiles);
                      logStep("send_file_metadata", stepStart);
                    }

                    if (isPreemptiveAbort) {
                      const totalDuration = Date.now() - onFinishStartTime;
                      phLogger.info("Preemptive timeout onFinish completed", {
                        chatId,
                        endpoint,
                        totalOnFinishDurationMs: totalDuration,
                        totalSinceTriggerMs: triggerTime
                          ? Date.now() - triggerTime
                          : null,
                      });
                      stepStart = beginStep("flush_telemetry");
                      await observeFinish(
                        "flush_telemetry",
                        () => phLogger.flush(),
                        "primary",
                      );
                      logStep("flush_telemetry", stepStart);
                    }

                    const autoContinueStopSource =
                      getAgentAutoContinueStopSource({
                        stoppedDueToStepLimit: state.stoppedDueToStepLimit,
                        finishReason: state.streamFinishReason,
                        stoppedDueToTokenExhaustion:
                          state.stoppedDueToTokenExhaustion,
                        stoppedDueToPostSummarizationIncomplete:
                          state.stoppedDueToPostSummarizationIncomplete,
                      });
                    if (
                      autoContinueStopSource &&
                      isAgentMode(mode) &&
                      !isAutomaticContinuation
                    ) {
                      writeAutoContinue(writer);
                      phLogger.info("Agent auto-continue signaled", {
                        event: "agent_auto_continue_signaled",
                        chat_id: chatId,
                        assistant_id: assistantMessageId,
                        finish_reason: state.streamFinishReason,
                        stop_source: autoContinueStopSource,
                        last_step_input_tokens: state.lastStepInputTokens,
                        had_summarization: summarizationTracker.hasSummarized,
                      });
                    } else if (
                      autoContinueStopSource &&
                      isAgentMode(mode) &&
                      isAutomaticContinuation
                    ) {
                      phLogger.info("Agent auto-continue limit reached", {
                        event: "agent_auto_continue_suppressed",
                        chat_id: chatId,
                        assistant_id: assistantMessageId,
                        finish_reason: state.streamFinishReason,
                        stop_source: autoContinueStopSource,
                        reason: "continuation_run",
                      });
                    }
                    shutdownPostHog(posthog);
                  } finally {
                    if (!retryScheduled) {
                      await observeFinish(
                        "release_run_lock",
                        () => releaseFreeRunLockOnce(),
                        "primary",
                      );
                    }
                  }
                },
                sendReasoning: true,
              }),
            );
          } catch (error) {
            // execute errors are consumed by createUIMessageStream, so the
            // outer request catch and stream onFinish cannot clean them up.
            preemptiveTimeout?.clear();
            await reportIncompleteAskUsageCost?.("setup");
            if (!paidDailyFreeAllowanceUsageTracker?.hasUsage) {
              await releasePaidDailyFreeAllowanceReservation();
            }
            const cleanupOperations = [
              [
                "stop_subscriber",
                async () => {
                  if (!subscriberStopped) {
                    await cancellationSubscriber.stop();
                    subscriberStopped = true;
                  }
                },
              ],
              ["refund_usage", () => usageRefundTracker.refund()],
              ["close_pty_sessions", () => ptySessionManager.closeAll(chatId)],
              ["release_run_lock", () => releaseFreeRunLockOnce()],
            ] as const;
            const cleanupResults = await Promise.allSettled(
              cleanupOperations.map(async ([, cleanup]) => cleanup()),
            );
            const failedOperations = cleanupOperations
              .filter((_, index) => cleanupResults[index].status === "rejected")
              .map(([operation]) => operation);
            if (failedOperations.length > 0) {
              phLogger.warn("Chat stream setup cleanup failed", {
                event: "chat_stream_setup_cleanup_failed",
                chatId,
                endpoint,
                failed_operations: failedOperations,
              });
            }
            shutdownPostHog(posthog);
            if (
              userStopSignal.signal.aborted &&
              error === userStopSignal.signal.reason
            ) {
              writer.write({ type: "abort" });
              return;
            }
            throw error;
          }
        },
      });

      const sseStream = optimizeUiStreamForWire(stream).pipeThrough(
        new JsonToSseTransformStream(),
      );
      const streamContext = getStreamContext();
      let responseSseStream: ReadableStream<string> = sseStream;
      if (streamContext) {
        const [clientSseStream, resumptionSseStream] = sseStream.tee();
        responseSseStream = clientSseStream;
        void setupChatStreamResumption({
          chatId,
          stream: resumptionSseStream,
          getStreamContext: () => streamContext,
        }).finally(() => {
          if (!resumptionSseStream.locked) {
            void resumptionSseStream.cancel().catch(() => {});
          }
        });
      }

      return createSseStreamResponse({
        stream: responseSseStream,
        acceptEncoding: req.headers.get("accept-encoding"),
      });
    } catch (error) {
      // Clear timeout if error occurs before onFinish
      preemptiveTimeout?.clear();
      if (!paidDailyFreeAllowanceUsageTracker?.hasUsage) {
        await releasePaidDailyFreeAllowanceReservation();
      }
      await releaseFreeRunLockOnce();
      shutdownPostHog(posthog);

      // Best-effort PTY cleanup — the stream may never have reached onFinish.
      if (outerChatId) {
        await ptySessionManager
          .closeAll(outerChatId)
          .catch((err) =>
            console.error(
              "[chat-handler] PTY closeAll (outer catch) failed:",
              err,
            ),
          );
      }

      // Refund the upfront deduction when the request fails before any tokens
      // were consumed. refund() is idempotent and only fires if deductions were
      // recorded and nothing has been refunded yet.
      await usageRefundTracker.refund();

      // Handle ChatSDKErrors (including authentication errors)
      if (error instanceof ChatSDKError) {
        chatLogger?.emitChatError(error);
        return error.toResponse();
      }

      // Handle unexpected errors (provider failures, etc.)
      chatLogger?.emitUnexpectedError(error);

      const providerDetails = extractErrorDetails(error);
      const providerErrorCategory = getProviderErrorCategory(providerDetails);
      const providerStatusCode = getProviderStatusCode(providerDetails);
      const isContentBlocked = providerErrorCategory === "content_blocked";
      const unexpectedError = new ChatSDKError(
        isContentBlocked ? "forbidden:stream" : "bad_request:stream",
        getUserFriendlyProviderError(error),
        {
          providerErrorCategory,
          providerStatusCode,
          providerErrorRetriable:
            providerErrorCategory === "rate_limited" ||
            providerErrorCategory === "provider_5xx" ||
            providerErrorCategory === "stream_terminated" ||
            providerErrorCategory === "timeout",
        },
      );
      return unexpectedError.toResponse();
    }
  };
};
