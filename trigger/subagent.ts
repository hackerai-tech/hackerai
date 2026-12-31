import {
  AGENT_BROWSER_EXTENDED_GUIDANCE,
  getSandboxBrowserGuidance,
  messagesContainExtendedBrowserGuidance,
  messagesNeedExtendedBrowserGuidance,
} from "@/lib/ai/browser-guidance";
import { verifySubagentResultAfterHandoff } from "@/lib/ai/subagents/result-handoff";
import {
  createSubagentModelContext,
  SubagentContextBudgetError,
} from "@/lib/ai/subagents/context";
import { formatToolStreamError } from "@/lib/chat/tool-stream-error";
import {
  addPartialResultLimitations,
  buildPartialSubagentResult,
  formatDroppedEvidenceLimitations,
} from "@/lib/ai/subagents/partial-result";
import {
  verifyResultEvidence,
  evidenceWarningText,
  type CheckedSubagentResult,
} from "@/lib/ai/subagents/evidence-references";
import {
  logger as triggerLogger,
  metadata,
  runs,
  tags,
  task,
  usage as triggerUsage,
} from "@trigger.dev/sdk";
import {
  convertToModelMessages,
  createUIMessageStream,
  NoObjectGeneratedError,
  Output,
  hasToolCall,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type ModelMessage,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

import { agentUiStream } from "./streams";
import { SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS } from "@/lib/api/trigger-run-retrieve";
import { waitForAgentUiStream } from "@/lib/chat/consume-agent-ui-stream";
import { createTools } from "@/lib/ai/tools";
import type { LocalConnectionPin } from "@/lib/ai/tools/utils/hybrid-sandbox-manager";
import {
  AttachedIsolatedTaskSandboxManager,
  IsolatedTaskSandboxManager,
} from "@/lib/ai/tools/utils/isolated-task-sandbox";
import { shouldDisableServerWebToolsForTaskPolicy } from "@/lib/cloud-network/task-policy";
import {
  isTaskNetworkStoreConfigured,
  readIsolatedTaskRunSandbox,
} from "@/lib/cloud-network/task-store";
import { resolveServerRunTaskNetworkPayload } from "@/lib/cloud-network/task-inheritance";
import {
  createTrackedProvider,
  supportsMultimodalToolResults,
} from "@/lib/ai/providers";
import { addPromptCacheBreakpoints } from "@/lib/ai/prompt-cache";
import { buildSystemPrompt } from "@/lib/api/chat-stream-helpers";
import {
  createLoadSkillTool,
  createSearchSkillsTool,
} from "@/lib/ai/tools/subagent-skill-tools";
import type { ModelName } from "@/lib/ai/providers";
import {
  guardLanguageModelProviderResponse,
  MAX_PROVIDER_TOOL_CALLS_PER_RESPONSE,
} from "@/lib/ai/provider-response-guard";
import { namespaceLanguageModelToolCalls } from "@/lib/ai/tool-call-id-namespace";
import { withProviderModelHistory } from "@/lib/ai/provider-model-history";
import {
  AGENT_PROVIDER_IDLE_TIMEOUT_MS,
  AGENT_PROVIDER_TOTAL_TIMEOUT_MS,
  withProviderStreamTimeout,
} from "@/lib/ai/provider-stream-timeout";
import { createSubagentProviderHistory } from "@/lib/ai/subagents/provider-history";
import {
  createSubagentHardCapMarker,
  type SubagentGenerationWaitPhase,
  type SubagentHardCapState,
} from "@/lib/ai/subagents/hard-cap-diagnostics";
import { createSubagentMemoryCheckpoints } from "@/lib/ai/subagents/memory-checkpoints";
import {
  SUBAGENT_MAX_ACTIVE_SECONDS,
  SUBAGENT_MAX_DURATION_SECONDS,
  SUBAGENT_MAX_STEPS,
  SUBAGENT_RESULT_DEADLINE_SECONDS,
  SUBAGENT_TERMINAL_STATUSES,
  reportToParentInputSchema,
  updateWorkLedgerInputSchema,
  type SubagentStructuredResult,
} from "@/lib/ai/subagents/contracts";
import {
  buildMissingSubagentResultRecoveryMessage,
  buildSubagentResultRetryMessage,
  canRecoverMissingSubagentResult,
  canStartSubagentResultRecoveryGeneration,
  getSubagentExplorationStepLimit,
  getSubagentProviderRetryDecision,
  getSubagentRecoveryErrorDiagnostics,
  getSubagentResultRecoveryRetryDecision,
  isTransientProviderCategory,
  pipeSubagentUiMessageStream,
  shouldStartSubagentResultRecovery,
  shouldStopAfterResultSubmission,
  SubagentResultRejectedError,
  type SubagentRecoveryErrorDiagnostics,
} from "@/lib/ai/subagents/runtime-recovery";
import {
  getSubagentProfileDefinition,
  resolveSubagentAllowedToolNamesForPermissionMode,
} from "@/lib/ai/subagents/profiles";
import { isAgentPermissionMode, type AgentPermissionMode } from "@/types/chat";
import {
  buildSubagentProviderOptions,
  formatParentUpdateMessage,
  getSubagentDeadlineReminder,
  getSubagentStepReminder,
} from "@/lib/ai/subagents/request-options";
import {
  resolveSubagentModelForImageToolResults,
  resolveSubagentTextModel,
} from "@/lib/ai/subagents/model-routing";
import { assertSubagentSandboxIdentity } from "@/lib/ai/subagents/sandbox-identity";
import {
  assertSubagentRuntimeAuthorized,
  guardSubagentToolExecutions,
} from "@/lib/ai/subagents/runtime-authorization";
import {
  attachSubagentTriggerRun,
  consumePendingSubagentMessages,
  finishSubagent,
  getSubagent,
  getSubagentAuthSnapshot,
  getSubagentMessages,
  markSubagentFinalizing,
  recordSubagentRecovery,
  resolveSubagentContext,
  saveSubagentMessage,
  recordSubagentEvent,
  updateSubagentWorkLedger,
} from "@/lib/db/subagents";
import { setConvexUrl } from "@/lib/db/convex-client";
import { createSubagentFinalizationDiagnostics } from "@/lib/ai/subagents/finalization-diagnostics";
import { sanitizeForConvexValue } from "@/lib/db/convex-value-sanitizer";
import { compactMessageForStorage } from "@/lib/chat/compaction/prune-tool-outputs";
import { sanitizeAgentLongRealtimeChunk } from "@/lib/chat/agent-long-realtime-sanitizer";
import { optimizeUiStreamForWire } from "@/lib/chat/ui-stream-wire-optimizer";
import { toolResultsContainImageViewResult } from "@/lib/chat/multimodal-tool-result-recovery";
import { UsageTracker } from "@/lib/usage-tracker";
import type { UsageLogPersistence } from "@/lib/db/actions";
import {
  captureIncompleteUsageCost,
  captureUsageCost,
} from "@/lib/api/chat-logger";
import PostHogClient from "@/app/posthog";
import {
  resolveTriggerRunCost,
  type TriggerRunCostBreakdown,
} from "@/lib/billing/trigger-run-cost";
import {
  deductUsage,
  isHandledUserRateLimitError,
  recordFreeMonthlySubagentCost,
} from "@/lib/rate-limit";
import {
  describeFreeAllowanceUsage,
  parseFreeAllowancePolicy,
  type FreeAllowancePolicy,
} from "@/lib/rate-limit/free-allowance-period";
import {
  applySubagentBillingPolicy,
  checkSubagentBillingCapacity,
  subagentSettlementCosts,
} from "@/lib/ai/subagents/billing";
import {
  finalizeHandledSubagentRateLimit,
  type SubagentTerminalOutput as SubagentTaskOutput,
} from "@/lib/ai/subagents/rate-limit-finalization";
import {
  buildExtraUsageConfig,
  getContentFilterRetryModel,
} from "@/lib/api/chat-stream-helpers";
import { getPaidRecoveryBillingRateCap } from "@/lib/chat/paid-deepseek-recovery";
import {
  getChatById,
  getChatStatusForBackend,
  getCurrentAgentEntitlementContext,
  getUserCustomization,
  persistAgentApprovalGrant,
} from "@/lib/db/actions";
import { extractOpenRouterMetadata } from "@/lib/api/openrouter-metadata";
import {
  captureSubagentLifecycleEvent,
  captureSubagentTerminalOutcome,
  subagentModelPromotionEventUuid,
  subagentOutcomeEventUuid,
} from "@/lib/analytics/subagents";
import { phLogger } from "@/lib/posthog/server";
import { ptySessionManager } from "@/lib/ai/tools/utils/pty-session-manager";
import {
  extractErrorDetails,
  getUserFriendlyProviderError,
} from "@/lib/utils/error-utils";
import { ChatSDKError, serializeChatSDKErrorForStream } from "@/lib/errors";
import {
  DEFAULT_TRIGGER_RUN_REGION,
  type TriggerRunRegion,
} from "@/lib/api/trigger-region";
import { assertSubagentRunRegion } from "@/lib/ai/subagents/region-guard";
import {
  createActiveRuntimeBudget,
  type ActiveRuntimeBudget,
} from "@/lib/chat/active-runtime-budget";
import { createAgentApprovalSessionWaits } from "@/lib/chat/agent-approval-session-waits";
import { markExpiredApprovalTools } from "@/lib/chat/tool-abort-utils";
import {
  AgentAutoReviewEntitlementRevalidationUnavailableError,
  buildAgentApprovalRequesters,
} from "@/lib/chat/agent-tool-approval-requester";
import {
  AgentApprovalAuthorizationError,
  verifyAgentToolApprovalInputAuthorization,
} from "@/lib/chat/agent-approval-authorization";
import { getAgentApprovalSandboxIdentity } from "@/lib/ai/tools/utils/sandbox-fallback";
import {
  coerceSelectedModel,
  serializeSandboxScopedAgentApprovalTargetPrefix,
  type AnySandbox,
  type AgentToolApprovalInputRecord,
  type SelectedModel,
} from "@/types";
import type { PersistedAgentApprovalTargetGrant } from "@/lib/chat/agent-approval-grants";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";

const loadPersistedTerminalOutput = async (
  subagentId: string,
): Promise<SubagentTaskOutput | null> => {
  const persisted = await getSubagent(subagentId);
  if (!persisted || !SUBAGENT_TERMINAL_STATUSES.has(persisted.status)) {
    return null;
  }
  return {
    subagentId: persisted.subagent_id,
    status: persisted.status as SubagentTaskOutput["status"],
  };
};

type SubagentTaskPayload = {
  subagentId: string;
  convexUrl?: string;
  triggerRegion?: TriggerRunRegion;
  localConnectionPin?: LocalConnectionPin;
  /**
   * The parent's frozen Free experiment policy (capped refill, or a legacy
   * weekly window). Absent (old payloads): monthly. Workers deployed before
   * the capped refill reject its shape and charge the same month buckets.
   */
  freeAllowance?: FreeAllowancePolicy;
  /** Normalized tier selector forwarded from delegation/continuation. */
  selectedModelOverride?: SelectedModel;
};

type CancellationCleanup = {
  subagentId: string;
  userId: string;
  parentTriggerRunId: string;
  profile: "general" | "security_task" | "security_validation";
  flushProviderHistory: () => void;
  cleanupBrowserSessions: () => Promise<void>;
};

const cancellationCleanup = new Map<string, CancellationCleanup>();

const sanitizeStream = (
  stream: ReadableStream<UIMessageChunk>,
): ReadableStream<UIMessageChunk> =>
  optimizeUiStreamForWire(stream).pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        for (const sanitized of sanitizeAgentLongRealtimeChunk(chunk)) {
          controller.enqueue(sanitized as UIMessageChunk);
        }
      },
    }),
  );

const persistAssistantMessages = async (
  subagentId: string,
  userId: string,
  messages: UIMessage[],
  sequenceBase: number,
): Promise<void> => {
  let sequence = sequenceBase;
  for (const message of messages) {
    if (message.role !== "assistant" || message.parts.length === 0) continue;
    const convexSafe = sanitizeForConvexValue(
      message.parts,
    ) as UIMessage["parts"];
    const compacted = compactMessageForStorage(
      { ...message, parts: convexSafe },
      { softLimitBytes: 256 * 1024, toolOutputTokenBudget: 12_000 },
    ).message;
    await saveSubagentMessage({
      subagentId,
      userId,
      sequence,
      role: "assistant",
      parts: compacted.parts,
    });
    sequence += 1;
  }
};

const waitForRetryDelay = async (
  delayMs: number,
  signal: AbortSignal,
): Promise<void> => {
  if (signal.aborted || delayMs <= 0) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(finish, delayMs);
    function finish() {
      clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
};

const captureCompletion = (
  row: NonNullable<Awaited<ReturnType<typeof getSubagent>>>,
  result: SubagentStructuredResult,
  costDollars: number,
  stepCount: number,
  durationMs: number,
  resultRecoveryCount: number,
  resultSubmissionCount: number,
  partialResult: boolean,
) => {
  const base = {
    userId: row.user_id,
    subagentId: row.subagent_id,
    parentTriggerRunId: row.parent_trigger_run_id,
    profile: row.profile,
    status: "completed" as const,
    ...(row.profile === "security_validation" && "verdict" in result
      ? { verdict: result.verdict }
      : {}),
    ...(row.profile !== "security_validation" && "task_status" in result
      ? { taskStatus: result.task_status }
      : {}),
    durationMs,
    stepCount,
    costDollars,
    resultRecoveryCount,
    resultSubmissionCount,
    ...(partialResult ? { outcome: "partial_result" } : {}),
  };
  captureSubagentLifecycleEvent("subagent_completed", {
    ...base,
    eventUuid: subagentOutcomeEventUuid(row.subagent_id),
  });
  if (row.profile === "security_validation" && "verdict" in result) {
    captureSubagentLifecycleEvent(
      result.verdict === "confirmed"
        ? "subagent_validation_confirmed"
        : result.verdict === "rejected"
          ? "subagent_validation_rejected"
          : "subagent_validation_inconclusive",
      { ...base, verdict: result.verdict },
    );
  }
};

const persistedDurationMs = (
  row: NonNullable<Awaited<ReturnType<typeof getSubagent>>>,
): number | undefined => {
  if (!row.completed_at) return undefined;
  return Math.max(0, row.completed_at - (row.started_at ?? row.created_at));
};

const reusePersistedTerminalState = async (
  row: NonNullable<Awaited<ReturnType<typeof getSubagent>>>,
  triggerRunId: string,
  reuseStage: "pre_attach" | "attach_terminal",
): Promise<SubagentTaskOutput> => {
  const durationMs = persistedDurationMs(row);
  if (row.status === "completed") {
    const structuredResult = row.structured_result;
    captureSubagentLifecycleEvent("subagent_completed", {
      userId: row.user_id,
      eventUuid: subagentOutcomeEventUuid(row.subagent_id),
      subagentId: row.subagent_id,
      parentTriggerRunId: row.parent_trigger_run_id,
      profile: row.profile,
      status: "completed",
      durationMs,
      stepCount: row.step_count,
      costDollars: row.cost_dollars,
      ...(row.profile === "security_validation" && row.verdict
        ? { verdict: row.verdict }
        : {}),
      ...(row.profile === "security_task" &&
      structuredResult &&
      "task_status" in structuredResult
        ? { taskStatus: structuredResult.task_status }
        : {}),
    });
  } else {
    captureSubagentTerminalOutcome({
      userId: row.user_id,
      subagentId: row.subagent_id,
      parentTriggerRunId: row.parent_trigger_run_id,
      profile: row.profile,
      status: row.status as "failed" | "canceled" | "timed_out",
      durationMs,
      stepCount: row.step_count,
      costDollars: row.cost_dollars,
      errorCategory:
        row.failure_code ?? row.cancel_reason ?? "persisted_terminal_state",
      failureStage: reuseStage,
    });
  }
  triggerLogger.info("[subagent] persisted terminal state reused", {
    event: "subagent_terminal_state_reused",
    service: "hackerai-subagent",
    environment: process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
    subagent_id: row.subagent_id,
    parent_trigger_run_id: row.parent_trigger_run_id,
    trigger_run_id: triggerRunId,
    terminal_status: row.status,
    reuse_stage: reuseStage,
  });
  metadata.set("status", row.status).set("terminalStateReused", true);
  await phLogger.flush().catch(() => undefined);
  return {
    subagentId: row.subagent_id,
    status: row.status as SubagentTaskOutput["status"],
  };
};

export const subagentTask = task({
  id: "hackerai-subagent",
  maxDuration: SUBAGENT_MAX_DURATION_SECONDS,
  retry: { maxAttempts: 1 },
  machine: { preset: "small-1x" },
  queue: { name: "hackerai-subagents", concurrencyLimit: 20 },

  onCancel: async ({
    ctx,
    runPromise,
  }: {
    ctx: { run: { id: string } };
    runPromise: Promise<unknown>;
  }) => {
    const cleanup = cancellationCleanup.get(ctx.run.id);
    if (!cleanup) return;
    await Promise.race([
      runPromise.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
    // A stalled provider may never reach the run's finally before the worker
    // is killed. Preserve the bounded snapshot even when the timeout wins;
    // the cancellation_hook reason distinguishes it from a normal exit.
    cleanup.flushProviderHistory();
    const finishOutcome = await finishSubagent({
      subagentId: cleanup.subagentId,
      triggerRunId: ctx.run.id,
      status: "canceled",
      summary: "Subagent was canceled with its parent run.",
      failureCode: "parent_or_user_canceled",
      cancelReason: "parent_or_user_canceled",
    }).catch(() => null);
    await ptySessionManager.closeAll(cleanup.subagentId).catch(() => undefined);
    await cleanup.cleanupBrowserSessions();
    if (finishOutcome === "updated") {
      captureSubagentTerminalOutcome({
        userId: cleanup.userId,
        subagentId: cleanup.subagentId,
        parentTriggerRunId: cleanup.parentTriggerRunId,
        profile: cleanup.profile,
        status: "canceled",
        errorCategory: "parent_or_user_canceled",
      });
    }
    await phLogger.flush().catch(() => undefined);
    cancellationCleanup.delete(ctx.run.id);
  },

  run: async (
    payload: SubagentTaskPayload,
    { ctx, signal: triggerSignal },
  ): Promise<SubagentTaskOutput> => {
    const startedAt = Date.now();
    const triggerRegion = payload.triggerRegion ?? DEFAULT_TRIGGER_RUN_REGION;
    await assertSubagentRunRegion(
      {
        requestedRegion: triggerRegion,
        actualRegion: ctx.run.region,
        environmentType: ctx.environment.type,
      },
      async (failure) => {
        if (payload.convexUrl) setConvexUrl(payload.convexUrl);
        await finishSubagent({
          subagentId: payload.subagentId,
          triggerRunId: ctx.run.id,
          ...failure,
        });
      },
    );

    // The parent Agent run may be using a branch-specific Convex deployment.
    // Trigger preview workers otherwise inherit the dashboard's main URL and
    // cannot see the reservation that the parent just created.
    if (payload.convexUrl) {
      setConvexUrl(payload.convexUrl);
    }
    const row = await getSubagent(payload.subagentId);
    if (!row) throw new Error("Subagent reservation not found");
    const freeAllowance =
      row.subscription === "free"
        ? parseFreeAllowancePolicy(payload.freeAllowance)
        : undefined;
    if (SUBAGENT_TERMINAL_STATUSES.has(row.status)) {
      return await reusePersistedTerminalState(row, ctx.run.id, "pre_attach");
    }
    const costLimitDollars = row.cost_limit_dollars;
    let profile!: ReturnType<typeof getSubagentProfileDefinition>;
    let permissionMode!: AgentPermissionMode;

    const providerHistory = createSubagentProviderHistory(
      {
        subagent_id: row.subagent_id,
        parent_trigger_run_id: row.parent_trigger_run_id,
        trigger_run_id: ctx.run.id,
        user_id: row.user_id,
        environment: ctx.environment.type,
      },
      (event) => triggerLogger.info("[subagent] provider call history", event),
    );

    let cleanupBrowserSessions = async () => {};
    let releaseSubagentIsolatedTaskSandbox = async () => {};
    cancellationCleanup.set(ctx.run.id, {
      subagentId: row.subagent_id,
      userId: row.user_id,
      parentTriggerRunId: row.parent_trigger_run_id,
      profile: row.profile,
      cleanupBrowserSessions: () => cleanupBrowserSessions(),
      flushProviderHistory: () =>
        providerHistory.flush(true, "cancellation_hook"),
    });
    // A run killed at maxDuration skips catch and finally. Leave one typed,
    // content-free phase snapshot shortly before that cap.
    let readHardCapState: () => SubagentHardCapState = () => ({
      lifecyclePhase: "setup",
    });
    const hardCapMarker = createSubagentHardCapMarker({
      context: {
        subagent_id: row.subagent_id,
        parent_trigger_run_id: row.parent_trigger_run_id,
        trigger_run_id: ctx.run.id,
        environment: ctx.environment.type,
      },
      hardCapMs: SUBAGENT_MAX_DURATION_SECONDS * 1_000,
      activeBudgetMs: SUBAGENT_MAX_ACTIVE_SECONDS * 1_000,
      startedAtMs: startedAt,
      readComputeMs: () => triggerUsage.getCurrent().compute.attempt.durationMs,
      readState: () => readHardCapState(),
      emit: (fields) =>
        triggerLogger.warn("[subagent] pre hard cap snapshot", fields),
    });
    try {
      // Keep authorization failures inside setup finalization so an unattached
      // reservation cannot remain queued. Terminal persisted results are reused
      // above without starting new work.
      await assertUserCanMakeCostIncurringRequest(row.user_id);
      const attachOutcome = await attachSubagentTriggerRun(
        row.subagent_id,
        ctx.run.id,
      );
      if (attachOutcome === "terminal") {
        const terminalRow = await getSubagent(row.subagent_id);
        if (
          !terminalRow ||
          !SUBAGENT_TERMINAL_STATUSES.has(terminalRow.status)
        ) {
          throw new Error("Subagent became unavailable during attachment");
        }
        cancellationCleanup.delete(ctx.run.id);
        hardCapMarker.dispose();
        return await reusePersistedTerminalState(
          terminalRow,
          ctx.run.id,
          "attach_terminal",
        );
      }
      if (attachOutcome !== "updated") {
        throw new Error(`Subagent attachment failed: ${attachOutcome}`);
      }
      const persistedPermissionMode = row.permission_mode;
      if (
        row.depth !== 1 ||
        (row.status !== "queued" && row.status !== "running") ||
        !isAgentPermissionMode(persistedPermissionMode)
      ) {
        throw new Error("Unsupported subagent profile or depth");
      }
      permissionMode = persistedPermissionMode;
      profile = getSubagentProfileDefinition(row.profile);
      await tags.add([
        `subagent_${row.subagent_id}`,
        `parent_${row.parent_trigger_run_id}`,
        `user_${row.user_id}`,
        `profile_${row.profile}`,
      ]);
      metadata
        .set("status", "running")
        .set("subagentId", row.subagent_id)
        .set("parentTriggerRunId", row.parent_trigger_run_id)
        .set("parentToolCallId", row.parent_tool_call_id)
        .set("profile", row.profile);
    } catch (error) {
      const setupError = extractErrorDetails(error);
      const restricted =
        error instanceof ChatSDKError &&
        error.type === "forbidden" &&
        error.surface === "chat" &&
        typeof error.metadata?.suspensionCategory === "string";
      const status = restricted ? "canceled" : "failed";
      const failureCode = restricted ? "account_restricted" : "setup_failed";
      const finishOutcome = await finishSubagent({
        subagentId: row.subagent_id,
        triggerRunId: ctx.run.id,
        status,
        summary: restricted
          ? "Subagent was canceled because the account is restricted."
          : "Subagent failed during setup.",
        failureCode,
        ...(restricted ? { cancelReason: failureCode } : {}),
        failureReason:
          typeof setupError.errorMessage === "string"
            ? setupError.errorMessage
            : undefined,
      }).catch(() => null);
      if (finishOutcome === "updated") {
        captureSubagentTerminalOutcome({
          userId: row.user_id,
          subagentId: row.subagent_id,
          parentTriggerRunId: row.parent_trigger_run_id,
          profile: row.profile,
          status,
          durationMs: Date.now() - startedAt,
          errorCategory: failureCode,
          failureStage: "setup",
        });
      }
      cancellationCleanup.delete(ctx.run.id);
      hardCapMarker.dispose();
      metadata
        .set("status", status)
        .set("failureCode", failureCode)
        .set("failureStage", "setup");
      await phLogger.flush().catch(() => undefined);
      throw error;
    }

    const activeAbort = new AbortController();
    const approvalSessionWaits = createAgentApprovalSessionWaits();
    const expiredApprovalToolCallIds = new Set<string>();
    let activeTimedOut = false;
    let spendCapExceeded = false;
    let freeMonthlyCostLimitExceeded = false;
    let freeMonthlyAccountingFailed = false;
    let runtimeAuthorizationRevoked = false;
    let activeBudgetFiredAtMs: number | undefined;
    let activeBudgetFiredStage: string | undefined;
    const abortFromParent = () => activeAbort.abort();
    triggerSignal.addEventListener("abort", abortFromParent, { once: true });
    if (triggerSignal.aborted) abortFromParent();
    const activeRuntimeBudget: ActiveRuntimeBudget = createActiveRuntimeBudget({
      maxDurationMs: SUBAGENT_MAX_ACTIVE_SECONDS * 1_000,
      onExceeded: () => {
        activeTimedOut = true;
        activeBudgetFiredAtMs = Date.now();
        activeBudgetFiredStage = runtimeStage;
        activeAbort.abort();
      },
    });

    const usageTracker = new UsageTracker();
    const posthog = PostHogClient();
    let usageCostReported = false;
    let resultValue: CheckedSubagentResult | undefined;
    const observeFinalization = createSubagentFinalizationDiagnostics(
      {
        subagent_id: row.subagent_id,
        parent_trigger_run_id: row.parent_trigger_run_id,
        trigger_run_id: ctx.run.id,
        environment: ctx.environment.type,
      },
      (fields) =>
        triggerLogger.error("[subagent] finalization write failed", fields),
    );
    let stepCount = 0;
    let responseModel: string | undefined;
    let runtimeFailure: unknown;
    let runtimeFailureCode: string | undefined;
    let runtimeFailureStage: string | undefined;
    let runtimeStage = "authorization";
    let deadlineReminderSent = false;
    let stepReminderSent = false;
    let providerRetriesUsed = 0;
    let resultRecoveriesUsed = 0;
    let resultRecoveryGenerationAttempts = 0;
    let resultRecoveryRetriesUsed = 0;
    let resultSubmissionAttempts = 0;
    let partialResultReturned = false;
    let partialResultLog:
      | {
          recoveredFailureCode: string;
          droppedEvidenceRefCount: number;
        }
      | undefined;
    // Final submissions and concluding text, kept in case none is accepted.
    const finalAnswers: unknown[] = [];
    let generationAttempt = 0;
    let lastRecoveryErrorDiagnostics:
      SubagentRecoveryErrorDiagnostics | undefined;
    let deferredForParentUpdate = false;
    let submissionsRefused = false;
    let extraUsageConfig:
      Awaited<ReturnType<typeof buildExtraUsageConfig>> | undefined;
    let rateLimitInfo: Awaited<ReturnType<typeof checkSubagentBillingCapacity>>;
    let usageSettled = false;
    let triggerRunCostRecorded = false;
    const selectedModel =
      row.selected_model ?? resolveSubagentTextModel(row.subscription);
    const selectedModelOverride =
      row.subscription === "free"
        ? undefined
        : (coerceSelectedModel(
            row.selected_model_override ??
              payload.selectedModelOverride ??
              null,
          ) ?? undefined);
    let activeModelName = selectedModel;
    // A recovery model the user did not pick bills at no more than
    // The canonical DeepSeek Flash rate card.
    usageTracker.setModelBillingRateCap(
      getPaidRecoveryBillingRateCap({
        routeModel: selectedModel,
        subscription: row.subscription,
        selectedModelOverride,
      }),
    );
    metadata
      .set("selectedModel", selectedModel)
      .set("activeModel", activeModelName);
    let hardCapLifecyclePhase: "runtime" | "cleanup" = "runtime";
    let hardCapCleanupStep: string | undefined;
    // Labels the generation loop's pending outer await for the cap snapshot.
    let generationWaitPhase: SubagentGenerationWaitPhase | undefined;
    readHardCapState = () => {
      const provider = providerHistory.inFlightSnapshot();
      return {
        lifecyclePhase: hardCapLifecyclePhase,
        runtimeStage,
        generationWaitPhase,
        resultAccepted: resultValue !== undefined,
        cleanupStep: hardCapCleanupStep,
        activeBudgetFiredAtMs,
        activeBudgetFiredStage,
        activeElapsedMs: activeRuntimeBudget.getElapsedTimeMs(),
        activeBudgetPaused: activeRuntimeBudget.isPaused(),
        providerCallInFlight: provider.lastCallPending,
        providerCallCount: provider.callCount,
        stepCount,
        generationAttempt,
        triggerSignalAborted: triggerSignal.aborted,
        activeAbortAborted: activeAbort.signal.aborted,
      };
    };

    const assertRuntimeAuthorized = async (): Promise<void> => {
      try {
        await assertSubagentRuntimeAuthorized({
          subagentId: row.subagent_id,
          childTriggerRunId: ctx.run.id,
          parentTriggerRunId: row.parent_trigger_run_id,
          loadChild: getSubagentAuthSnapshot,
          retrieveParent: async (parentTriggerRunId) =>
            await runs.retrieve(
              parentTriggerRunId,
              SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
            ),
        });
      } catch (error) {
        runtimeAuthorizationRevoked = true;
        activeAbort.abort();
        throw error;
      }
    };

    // One cost event per child execution, keyed by the child run. The parent
    // never adds these costs to its own tracker.
    const costEventContext = {
      posthog,
      userId: row.user_id,
      subscription: row.subscription,
      organizationId: row.organization_id,
      chatId: row.chat_id,
      endpoint: "/api/agent-long" as const,
      mode: "agent" as const,
      triggerRunId: ctx.run.id,
      subagent: {
        id: row.subagent_id,
        parentTriggerRunId: row.parent_trigger_run_id,
      },
    };
    const reportRecordedUsageCost = (
      usage: ReturnType<UsageTracker["createUsageCostRecord"]>,
      usageLog: UsageLogPersistence | "not_applicable",
      triggerRunUsage: TriggerRunCostBreakdown,
    ) => {
      if (usageCostReported) return;
      try {
        captureUsageCost({
          ...costEventContext,
          usage,
          usageLog,
          triggerRunUsage,
          usageSettlementId: usageTracker.usageSettlementId,
          usageMeasurement: usageTracker.measurementProperties(selectedModel),
          responseModel,
        });
        usageCostReported = true;
      } catch {
        // Reporting must not change settlement; the fallback may still report.
      }
    };
    const reportIncompleteUsageCost = () => {
      if (usageCostReported) return;
      usageCostReported = true;
      try {
        let latestTriggerCostDollars: number | undefined;
        try {
          latestTriggerCostDollars = resolveTriggerRunCost(
            triggerUsage.getCurrent(),
          ).totalCostDollars;
        } catch {
          /* Trigger usage unavailable. */
        }
        captureIncompleteUsageCost({
          ...costEventContext,
          usageSettlementId: usageTracker.usageSettlementId,
          usageMeasurement: usageTracker.measurementProperties(selectedModel),
          latestTriggerCostDollars,
          failureStage: "settlement",
          canceled: triggerSignal.aborted,
        });
      } catch {
        /* Analytics must not interrupt subagent finalization. */
      }
    };

    const settleUsage = async (): Promise<{
      costDollars: number;
      budgetCostDollars: number;
      billingFailure: boolean;
    }> => {
      const triggerRunUsage = resolveTriggerRunCost(triggerUsage.getCurrent());
      if (!triggerRunCostRecorded && triggerRunUsage.totalCostDollars > 0) {
        usageTracker.addTriggerRunCost(triggerRunUsage.totalCostDollars);
        triggerRunCostRecorded = true;
        metadata
          .set("triggerRunCostDollars", triggerRunUsage.totalCostDollars)
          .set("triggerUsageDurationMs", triggerRunUsage.durationMs);
      }
      const costs = subagentSettlementCosts(
        usageTracker,
        selectedModel,
        responseModel,
      );
      if (usageSettled) {
        return { ...costs, billingFailure: false };
      }
      if (!usageTracker.hasUsage && costs.budgetCostDollars === 0) {
        if (usageTracker.hasReaderMeasurement) reportIncompleteUsageCost();
        return { ...costs, billingFailure: false };
      }
      if (row.subscription === "free") {
        try {
          await recordFreeMonthlySubagentCost(
            row.free_quota_subject ?? row.user_id,
            ctx.run.id,
            costs.budgetCostDollars,
            undefined,
            freeAllowance,
          );
        } catch (error) {
          freeMonthlyAccountingFailed = true;
          throw error;
        }
        usageSettled = true;
        const usageRecord = usageTracker.createUsageCostRecord({
          selectedModel,
          selectedModelOverride: selectedModelOverride ?? selectedModel,
          responseModel,
          configuredModelId: selectedModel,
          accountingModel: responseModel ?? selectedModel,
          // Free monthly cost has no point deductions.
          rateLimitInfo: { remaining: 0, resetTime: new Date(0), limit: 0 },
        });
        reportRecordedUsageCost(usageRecord, "not_applicable", triggerRunUsage);
        return { ...costs, billingFailure: false };
      }
      if (!rateLimitInfo) {
        reportIncompleteUsageCost();
        return { ...costs, billingFailure: true };
      }

      const deduction = await deductUsage(
        row.user_id,
        row.subscription,
        0,
        usageTracker.inputTokens,
        usageTracker.outputTokens,
        extraUsageConfig,
        costs.budgetCostDollars,
        selectedModel,
        usageTracker.nonModelCost,
        row.organization_id,
        { pointsDeducted: 0, extraUsagePointsDeducted: 0 },
        responseModel ?? selectedModel,
        usageTracker.usageSettlementId,
      );
      usageSettled = true;
      const usageLogArgs = {
        userId: row.user_id,
        organizationId: row.organization_id,
        chatId: row.chat_id,
        assistantMessageId: row.subagent_id,
        endpoint: "/api/agent-long" as const,
        mode: "agent" as const,
        subscription: row.subscription,
        selectedModel,
        selectedModelOverride: selectedModelOverride ?? selectedModel,
        responseModel,
        configuredModelId: selectedModel,
        accountingModel: responseModel ?? selectedModel,
        rateLimitInfo,
        billingBreakdown: deduction,
      };
      const usageLog = await usageTracker.log(usageLogArgs);
      const usageRecord = usageTracker.createUsageCostRecord(usageLogArgs);
      reportRecordedUsageCost(usageRecord, usageLog, triggerRunUsage);
      return {
        ...costs,
        billingFailure:
          deduction.uncoveredPoints > 0 || deduction.usageDeductionFailed,
      };
    };

    // Record current model, summary and Trigger cost against the free monthly
    // and per-child caps. Callers decide whether an in-flight step may finish.
    const enforceRunCostCaps = async ({
      abortOnLimit,
    }: {
      abortOnLimit: boolean;
    }): Promise<void> => {
      const currentCostDollars =
        usageTracker.computeCostDollars(selectedModel, responseModel) +
        resolveTriggerRunCost(triggerUsage.getCurrent()).totalCostDollars;
      if (row.subscription === "free") {
        let monthly: Awaited<ReturnType<typeof recordFreeMonthlySubagentCost>>;
        try {
          monthly = await recordFreeMonthlySubagentCost(
            row.free_quota_subject ?? row.user_id,
            ctx.run.id,
            currentCostDollars,
            undefined,
            freeAllowance,
          );
        } catch (error) {
          freeMonthlyAccountingFailed = true;
          activeAbort.abort();
          throw error;
        }
        if (monthly.usedPoints >= monthly.limitPoints && !resultValue) {
          freeMonthlyCostLimitExceeded = true;
          if (abortOnLimit) activeAbort.abort();
        }
      }
      if (currentCostDollars >= costLimitDollars && !resultValue) {
        spendCapExceeded = true;
        if (abortOnLimit) activeAbort.abort();
      }
    };

    // An OOM kill skips catch and finally, and the hard cap marker only fires
    // near maxDuration. Leave a bounded memory trail from runtime start; the
    // finally below stops it.
    const memoryCheckpoints = createSubagentMemoryCheckpoints({
      context: {
        trigger_run_id: ctx.run.id,
        environment: ctx.environment.type,
        deployment_version: ctx.deployment?.version,
      },
      startedAtMs: startedAt,
      readState: () => readHardCapState(),
      emit: (fields) =>
        triggerLogger.info("[subagent] memory checkpoint", fields),
    });
    try {
      runtimeStage = "authorization";
      await assertRuntimeAuthorized();
      runtimeStage = "billing_setup";
      const billingPolicy = row.billing_policy;
      if (!billingPolicy) {
        throw new Error(
          "The delegated task has no trusted billing classification.",
        );
      }
      const customization = await getUserCustomization({ userId: row.user_id });
      extraUsageConfig = applySubagentBillingPolicy(
        billingPolicy,
        await buildExtraUsageConfig({
          userId: row.user_id,
          subscription: row.subscription,
          userCustomization: customization,
          organizationId: row.organization_id,
          failClosedOnLookupError: true,
        }),
      );
      rateLimitInfo = await checkSubagentBillingCapacity({
        userId: row.user_id,
        organizationId: row.organization_id,
        subscription: row.subscription,
        freeQuotaSubject: row.free_quota_subject,
        freeAllowance,
        extraUsageConfig,
        modelName: selectedModel,
      });

      runtimeStage = "context_resolution";
      const resolvedContext = await resolveSubagentContext(row.subagent_id);
      const persistedMessages = row.continuation_count
        ? await getSubagentMessages({
            subagentId: row.subagent_id,
            userId: row.user_id,
          })
        : [];
      const systemPrompt = profile.buildSystemPrompt(row);
      const prompt = profile.buildPrompt(row, resolvedContext);
      await saveSubagentMessage({
        subagentId: row.subagent_id,
        userId: row.user_id,
        sequence: (row.continuation_count ?? 0) * 10_000,
        role: "user",
        parts: [{ type: "text", text: prompt }],
      });

      const uiStream = createUIMessageStream({
        onError: (error) => {
          if (error instanceof ChatSDKError) {
            return serializeChatSDKErrorForStream(error);
          }
          return getUserFriendlyProviderError(error);
        },
        execute: async ({ writer }) => {
          try {
            let modelHandoffNoteIds: string[] = [];
            const acceptResult = async (input: unknown) => {
              runtimeStage = "result_validation";
              resultSubmissionAttempts += 1;
              const parsed = profile.finalResultTool.schema.parse(input);
              if (
                Buffer.byteLength(JSON.stringify(parsed), "utf8") >
                profile.finalResultTool.maxBytes
              ) {
                return {
                  accepted: false,
                  error: `Result exceeds ${profile.finalResultTool.maxBytes} bytes; shorten it and submit again.`,
                };
              }
              if (resultValue) {
                return {
                  accepted: false,
                  error: "A structured result was already accepted.",
                };
              }
              runtimeStage = "evidence_verification";
              const evidence = await verifySubagentResultAfterHandoff({
                verify: () =>
                  verifyResultEvidence({
                    result: parsed,
                    sandbox,
                    expectedSandboxIdentity: row.sandbox_identity,
                    signal: activeAbort.signal,
                    authorize: assertRuntimeAuthorized,
                  }),
                getNotes: getBrowserHandoffNotes,
                waitForControl: waitForBrowserHandoff,
                signal: activeAbort.signal,
                modelNoteIds: modelHandoffNoteIds,
              });
              if (!evidence.accepted) return evidence;
              runtimeStage = "result_finalization";
              const finalizing = await observeFinalization(
                "result_submission",
                Boolean(resultValue),
                () =>
                  markSubagentFinalizing(
                    row.subagent_id,
                    ctx.run.id,
                    modelHandoffNoteIds,
                  ),
              );
              if (finalizing === "pending_messages") {
                deferredForParentUpdate = true;
                return {
                  accepted: false,
                  error:
                    "A parent update arrived before completion. Read it, account for it, and then submit the final result again.",
                };
              }
              if (finalizing === "pending_browser_handoff") {
                return {
                  accepted: false,
                  error:
                    "Browser takeover began before completion. Wait for the user to continue, then read the handoff context and take a fresh snapshot before submitting the result again.",
                };
              }
              if (finalizing !== "updated") {
                submissionsRefused = true;
                return {
                  accepted: false,
                  error: "This subagent is no longer accepting results.",
                };
              }
              resultValue = evidence.result;
              return {
                accepted: true,
                ...(evidence.result.evidence_verification
                  ? {
                      evidence_verification:
                        evidence.result.evidence_verification,
                    }
                  : {}),
                ...(row.profile === "security_validation" && "verdict" in parsed
                  ? { verdict: parsed.verdict }
                  : "task_status" in parsed
                    ? { task_status: parsed.task_status }
                    : {}),
              };
            };
            // Last resort once recovery is spent: hand over the unaccepted
            // answer, marked partial, without another model request.
            const acceptPartialResult = async () => {
              const partial = await buildPartialSubagentResult({
                profile: row.profile,
                answers: finalAnswers,
                maxBytes: profile.finalResultTool.maxBytes,
              });
              if (!partial) return;
              runtimeStage = "evidence_verification";
              const evidence = await verifySubagentResultAfterHandoff({
                verify: () =>
                  verifyResultEvidence({
                    result: partial,
                    sandbox,
                    expectedSandboxIdentity: row.sandbox_identity,
                    signal: activeAbort.signal,
                    authorize: assertRuntimeAuthorized,
                    dropRejected: true,
                  }),
                getNotes: getBrowserHandoffNotes,
                waitForControl: waitForBrowserHandoff,
                signal: activeAbort.signal,
                modelNoteIds: modelHandoffNoteIds,
              });
              if (!evidence.accepted) return;
              const gaps: string[] = [];
              if (evidence.dropped_refs) {
                gaps.push(
                  ...formatDroppedEvidenceLimitations(evidence.dropped_refs),
                );
              }
              runtimeStage = "result_finalization";
              const finalizing = await observeFinalization(
                "result_submission",
                false,
                () =>
                  markSubagentFinalizing(
                    row.subagent_id,
                    ctx.run.id,
                    modelHandoffNoteIds,
                  ),
              );
              if (finalizing === "pending_messages") {
                gaps.push("A late parent update was not taken into account.");
              } else if (finalizing !== "updated") {
                return;
              }
              resultValue = addPartialResultLimitations(
                evidence.result,
                gaps,
                profile.finalResultTool.maxBytes,
              );
              partialResultReturned = true;
              partialResultLog = {
                recoveredFailureCode:
                  runtimeFailureCode ?? "structured_result_missing",
                droppedEvidenceRefCount: evidence.dropped_refs?.length ?? 0,
              };
              runtimeFailure = undefined;
              runtimeFailureCode = undefined;
              runtimeFailureStage = undefined;
            };
            const submitResult = tool({
              description: profile.finalResultTool.description,
              inputSchema: profile.finalResultTool.schema,
              execute: acceptResult,
            });
            const reportToParent = tool({
              description:
                "Report a bounded material progress update, question, blocker, artifact, or result signal to the parent. Do not use for routine narration.",
              inputSchema: reportToParentInputSchema,
              execute: async (input) => {
                const parsed = reportToParentInputSchema.parse(input);
                const recorded = await recordSubagentEvent({
                  subagentId: row.subagent_id,
                  triggerRunId: ctx.run.id,
                  eventType: parsed.event_type,
                  message: parsed.message,
                  refs: parsed.refs,
                });
                return { recorded };
              },
            });
            const updateWorkLedger = tool({
              description:
                "Replace this child's durable work-ledger entry with current status, dependencies, evidence refs, provenance-backed claims, assessed and unassessed scope, and artifacts.",
              inputSchema: updateWorkLedgerInputSchema,
              execute: async (input) => {
                const parsed = updateWorkLedgerInputSchema.parse(input);
                const updated = await updateSubagentWorkLedger({
                  subagentId: row.subagent_id,
                  triggerRunId: ctx.run.id,
                  status: parsed.status,
                  dependencies: parsed.dependencies,
                  refs: parsed.refs,
                  claims: parsed.claims,
                  assessedScope: parsed.assessed_scope,
                  unassessedScope: parsed.unassessed_scope,
                  artifacts: parsed.artifacts,
                });
                return { updated };
              },
            });
            const approvalSessionId = row.approval_session_id;
            const approvalChat = approvalSessionId
              ? await getChatById({ id: row.chat_id })
              : null;
            const initialTargetGrants =
              (approvalChat?.agent_approval_grants as PersistedAgentApprovalTargetGrant[]) ??
              [];
            let approvalEnsureSandbox: (() => Promise<AnySandbox>) | undefined;
            const revalidateCurrentAuthorization = async ({
              autoReview,
              approvalId,
              toolCallId,
            }: {
              autoReview: boolean;
              approvalId?: string;
              toolCallId?: string;
            }) => {
              await assertSubagentRuntimeAuthorized({
                subagentId: row.subagent_id,
                childTriggerRunId: ctx.run.id,
                parentTriggerRunId: row.parent_trigger_run_id,
                loadChild: getSubagentAuthSnapshot,
                retrieveParent: async (parentTriggerRunId) =>
                  await runs.retrieve(
                    parentTriggerRunId,
                    SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
                  ),
              });
              await assertUserCanMakeCostIncurringRequest(row.user_id);

              let currentEntitlement;
              try {
                currentEntitlement = await getCurrentAgentEntitlementContext({
                  userId: row.user_id,
                  organizationId: row.organization_id,
                });
              } catch (error) {
                if (autoReview) {
                  throw new AgentAutoReviewEntitlementRevalidationUnavailableError();
                }
                throw error;
              }
              if (
                currentEntitlement.subscription !== row.subscription ||
                currentEntitlement.organizationId !== row.organization_id
              ) {
                throw new AgentApprovalAuthorizationError(
                  "authorization_mismatch",
                  "The current entitlement context differs from the subagent start.",
                );
              }

              const currentChat = await getChatStatusForBackend({
                id: row.chat_id,
              });
              const pendingRequest = currentChat?.active_agent_approval_request;
              if (
                !currentChat ||
                currentChat.user_id !== row.user_id ||
                currentChat.active_trigger_run_id !==
                  row.parent_trigger_run_id ||
                currentChat.active_agent_approval_session_id !==
                  approvalSessionId ||
                (!autoReview &&
                  (pendingRequest?.approvalId !== approvalId ||
                    pendingRequest?.toolCallId !== toolCallId ||
                    pendingRequest?.sourceRunId !== ctx.run.id ||
                    pendingRequest?.sourceAgentId !== row.subagent_id))
              ) {
                throw new AgentApprovalAuthorizationError(
                  "authorization_mismatch",
                  "The chat is no longer waiting for this subagent approval.",
                );
              }

              const currentCustomization = await getUserCustomization({
                userId: row.user_id,
              });
              const currentExtraUsageConfig = applySubagentBillingPolicy(
                billingPolicy,
                await buildExtraUsageConfig({
                  userId: row.user_id,
                  subscription: currentEntitlement.subscription,
                  userCustomization: currentCustomization,
                  organizationId: currentEntitlement.organizationId,
                  failClosedOnLookupError: true,
                }),
              );
              await checkSubagentBillingCapacity({
                userId: row.user_id,
                organizationId: currentEntitlement.organizationId,
                subscription: currentEntitlement.subscription,
                freeQuotaSubject: row.free_quota_subject,
                freeAllowance,
                extraUsageConfig: currentExtraUsageConfig,
                modelName: selectedModel,
              });
            };
            const approvalRequesters = buildAgentApprovalRequesters({
              agentPermissionMode: permissionMode,
              approvalSessionId,
              approvalSessionWaits,
              writer,
              chatId: row.chat_id,
              userId: row.user_id,
              runId: row.parent_trigger_run_id,
              source: {
                runId: ctx.run.id,
                agentId: row.subagent_id,
                agentName: row.name ?? "Subagent",
              },
              signal: activeAbort.signal,
              activeRuntimeBudget,
              initialTargetGrants,
              persistTargetGrant: (grant, sandboxIdentity) =>
                persistAgentApprovalGrant({
                  chatId: row.chat_id,
                  userId: row.user_id,
                  grant: {
                    ...grant,
                    targetPrefix:
                      serializeSandboxScopedAgentApprovalTargetPrefix({
                        sandboxIdentity,
                        targetPrefix: grant.targetPrefix,
                      }),
                  },
                }),
              resolveSandboxIdentity: async () => {
                if (!approvalEnsureSandbox) {
                  throw new Error(
                    "Sandbox is unavailable for subagent approval",
                  );
                }
                return getAgentApprovalSandboxIdentity(
                  await approvalEnsureSandbox(),
                );
              },
              onWaitSuspend: () =>
                ptySessionManager.finishRecordsBeforeSuspend(
                  row.subagent_id,
                  activeAbort.signal,
                ),
              revalidateAfterSuspend: async (
                input: AgentToolApprovalInputRecord,
              ) => {
                const authorization = verifyAgentToolApprovalInputAuthorization(
                  {
                    input,
                    expected: {
                      userId: row.user_id,
                      chatId: row.chat_id,
                      runId: row.parent_trigger_run_id,
                      approvalSessionId: approvalSessionId!,
                      approvalId: input.approvalId,
                      toolCallId: input.toolCallId,
                    },
                  },
                );
                if (
                  authorization.subscription !== row.subscription ||
                  authorization.organizationId !== row.organization_id
                ) {
                  throw new AgentApprovalAuthorizationError(
                    "authorization_mismatch",
                    "The approval entitlement differs from the subagent start.",
                  );
                }
                await revalidateCurrentAuthorization({
                  autoReview: false,
                  approvalId: input.approvalId,
                  toolCallId: input.toolCallId,
                });
              },
              revalidateAfterAutoReview: async ({ approvalId, toolCallId }) =>
                await revalidateCurrentAuthorization({
                  autoReview: true,
                  approvalId,
                  toolCallId,
                }),
              autoReviewAssignment: row.auto_review_rollout_phase
                ? { phase: row.auto_review_rollout_phase }
                : undefined,
              autoReviewAuthorizationContext:
                row.auto_review_authorization_context ?? {
                  text: "",
                  complete: false,
                },
              autoReviewConversationContext:
                row.auto_review_conversation_context ?? {
                  text: "",
                  complete: false,
                },
              onAutoReviewCost: (costDollars) => {
                usageTracker.providerCost += costDollars;
                usageTracker.nonModelCost += costDollars;
              },
              onAutoReviewCircuitBreaker: () => activeAbort.abort(),
              onPostWaitAuthorizationDenied: () => activeAbort.abort(),
              onApprovalExpired: (toolCallId) => {
                expiredApprovalToolCallIds.add(toolCallId);
                activeAbort.abort();
              },
            });
            const { requestToolApproval, requestHostCommandApproval } =
              approvalRequesters;
            const allowedToolNames =
              resolveSubagentAllowedToolNamesForPermissionMode(
                row.profile,
                row.capability_bundles ?? [],
                permissionMode,
              );
            const isPaidCloudSubagent =
              row.subscription !== "free" &&
              ((row.sandbox_preference ?? "e2b") === "e2b" ||
                row.sandbox_preference === "cloud");
            const parentIsolatedTaskSandbox = row.parent_trigger_run_id
              ? await readIsolatedTaskRunSandbox(row.parent_trigger_run_id)
              : null;
            const validParentRunSandbox =
              parentIsolatedTaskSandbox &&
              parentIsolatedTaskSandbox.userId === row.user_id &&
              parentIsolatedTaskSandbox.chatId === row.chat_id
                ? parentIsolatedTaskSandbox
                : null;
            let chatIsolatedTaskNetwork: Awaited<
              ReturnType<typeof resolveServerRunTaskNetworkPayload>
            > | null = null;
            if (isPaidCloudSubagent && isTaskNetworkStoreConfigured()) {
              chatIsolatedTaskNetwork =
                await resolveServerRunTaskNetworkPayload({
                  chatId: row.chat_id,
                  userId: row.user_id,
                });
            }
            let subagentIsolatedController:
              IsolatedTaskSandboxManager | undefined;
            // Attach read-only only when the parent run itself already owns a
            // verified live sandbox. When the parent has not acquired one yet
            // (first action is a subagent, or returning after the 7-day paused
            // retention expired), use IsolatedTaskSandboxManager seeded with
            // any persisted chat sandbox ID so it reconnects if alive or
            // provisions and persists a fresh isolated VM if expired.
            const attachedIsolatedManager = validParentRunSandbox
              ? new AttachedIsolatedTaskSandboxManager({
                  sandboxId: validParentRunSandbox.sandboxId,
                  userId: row.user_id,
                  taskKey: validParentRunSandbox.taskKey,
                  mode: validParentRunSandbox.mode,
                  region: validParentRunSandbox.region ?? triggerRegion,
                  signal: activeAbort.signal,
                })
              : chatIsolatedTaskNetwork &&
                  chatIsolatedTaskNetwork.policy.mode !== "workspace_default"
                ? (() => {
                    subagentIsolatedController = new IsolatedTaskSandboxManager(
                      {
                        userId: row.user_id,
                        chatId: row.chat_id,
                        runId: ctx.run.id,
                        taskKey: chatIsolatedTaskNetwork.taskKey,
                        policy: {
                          mode: chatIsolatedTaskNetwork.policy.mode,
                          allow: chatIsolatedTaskNetwork.policy.allow,
                        },
                        workspacePolicy:
                          chatIsolatedTaskNetwork.workspacePolicySnapshot,
                        initialApprovedDestinations:
                          chatIsolatedTaskNetwork.approvedDestinations,
                        initialDeniedDestinations:
                          chatIsolatedTaskNetwork.deniedDestinations,
                        initialSandboxId:
                          chatIsolatedTaskNetwork.activeSandboxId,
                        initialSandboxCluster:
                          chatIsolatedTaskNetwork.activeSandboxCluster,
                        initialSandboxRegion:
                          chatIsolatedTaskNetwork.activeSandboxRegion,
                        triggerRegion,
                        subscription: row.subscription,
                        signal: activeAbort.signal,
                      },
                    );
                    releaseSubagentIsolatedTaskSandbox = () =>
                      subagentIsolatedController!
                        .releaseIdle({ skipIdleLeaseShorten: true })
                        .catch(() => undefined);
                    return subagentIsolatedController.sandboxManager;
                  })()
                : undefined;
            const disableSubagentWebTools = chatIsolatedTaskNetwork
              ? shouldDisableServerWebToolsForTaskPolicy(
                  chatIsolatedTaskNetwork.policy,
                )
              : validParentRunSandbox
                ? shouldDisableServerWebToolsForTaskPolicy({
                    mode: validParentRunSandbox.mode,
                    allow: [],
                  })
                : false;
            const {
              cloudNetworkPrompt,
              sandboxManager,
              tools: unguardedTools,
              cleanupBrowserSessions: cleanupToolBrowsers,
              getBrowserHandoffNotes,
              waitForBrowserHandoff,
              ensureSandbox,
              setCurrentModelName,
              getTodoManager,
            } = createTools(
              row.user_id,
              row.chat_id,
              writer,
              "agent",
              (row.user_location ?? {}) as Parameters<typeof createTools>[4],
              [],
              false,
              row.subagent_id,
              row.sandbox_preference,
              process.env.CONVEX_SERVICE_ROLE_KEY,
              undefined,
              (costDollars) => {
                usageTracker.providerCost += costDollars;
                usageTracker.nonModelCost += costDollars;
              },
              row.subscription,
              undefined,
              selectedModel,
              undefined,
              requestToolApproval,
              permissionMode === "auto_review" &&
                row.auto_review_rollout_phase !== undefined,
              undefined,
              undefined,
              ctx.run.id,
              undefined,
              {
                allowedToolNames: [
                  ...allowedToolNames,
                  profile.finalResultTool.name,
                ],
                ...(attachedIsolatedManager && {
                  attachedSandboxManager: attachedIsolatedManager,
                  disableServerWebTools: disableSubagentWebTools,
                }),
                browserAgentId: row.subagent_id,
                localConnectionPin: payload.localConnectionPin,
                signal: activeAbort.signal,
                requestHostCommandApproval,
                additionalTools: () => ({
                  search_skills: createSearchSkillsTool(),
                  load_skill: createLoadSkillTool(),
                  report_to_parent: reportToParent,
                  update_work_ledger: updateWorkLedger,
                  [profile.finalResultTool.name]: submitResult,
                }),
                ptyScopeId: row.subagent_id,
                chargeSandboxRuntime: false,
                triggerRegion,
                environment: ctx.environment.type,
                onReaderUsage: (usage) => usageTracker.recordReaderUsage(usage),
              },
            );
            cleanupBrowserSessions = cleanupToolBrowsers;
            approvalEnsureSandbox = ensureSandbox;
            const authorizedTools = guardSubagentToolExecutions(
              unguardedTools,
              assertRuntimeAuthorized,
            );
            runtimeStage = "sandbox_acquisition";
            await assertRuntimeAuthorized();
            const sandbox = await ensureSandbox();
            runtimeStage = "sandbox_identity_validation";
            assertSubagentSandboxIdentity(sandbox, row.sandbox_identity);
            const tools = authorizedTools;

            const provider = createTrackedProvider();
            const getProviderOptions = (modelName: string) =>
              buildSubagentProviderOptions({
                userId: row.user_id,
                subagentId: row.subagent_id,
                modelName,
                requestedModelSlug: provider.languageModel(modelName).modelId,
                subscription: row.subscription,
                selectedModelOverride,
              });
            const getGuardedLanguageModel = (
              modelName: string,
              generationAttempt: number,
              stepIndex: number,
            ): LanguageModel => {
              const languageModel = withProviderModelHistory(
                provider.languageModel(modelName),
                {
                  configured: modelName,
                  generationStep: stepIndex + 1,
                  onStart: (entry) =>
                    providerHistory.record(entry, generationAttempt),
                },
              );
              const boundedModel = withProviderStreamTimeout(languageModel, {
                timeoutMs: AGENT_PROVIDER_IDLE_TIMEOUT_MS,
                totalTimeoutMs: AGENT_PROVIDER_TOTAL_TIMEOUT_MS,
                onTimeout: ({ phase, timeoutMs, modelId }) => {
                  triggerLogger.warn("[subagent] provider timed out", {
                    event: "subagent_provider_timeout",
                    service: "hackerai-subagent",
                    subagent_id: row.subagent_id,
                    parent_trigger_run_id: row.parent_trigger_run_id,
                    trigger_run_id: ctx.run.id,
                    generation_attempt: generationAttempt,
                    step: stepIndex + 1,
                    phase,
                    timeout_ms: timeoutMs,
                    model: modelId,
                  });
                },
              });
              return namespaceLanguageModelToolCalls(
                guardLanguageModelProviderResponse(boundedModel, {
                  maxToolCalls: MAX_PROVIDER_TOOL_CALLS_PER_RESPONSE,
                  perToolCallLimits: {
                    [profile.finalResultTool.name]: 1,
                  },
                  onToolCallsDropped: ({
                    droppedToolCallCount,
                    maxToolCalls,
                  }) => {
                    triggerLogger.warn(
                      "[subagent] provider tool calls bounded",
                      {
                        event: "provider_tool_call_guard_applied",
                        service: "hackerai-subagent",
                        subagent_id: row.subagent_id,
                        parent_trigger_run_id: row.parent_trigger_run_id,
                        trigger_run_id: ctx.run.id,
                        model: modelName,
                        generation_attempt: generationAttempt,
                        step: stepIndex + 1,
                        dropped_tool_call_count: droppedToolCallCount,
                        max_tool_calls: maxToolCalls,
                      },
                    );
                  },
                }),
                `sa${row.subagent_id}a${generationAttempt}s${stepIndex}`,
              );
            };
            const resumedConversation = row.continuation_count
              ? await convertToModelMessages(
                  persistedMessages.flatMap((message) =>
                    message.role === "system"
                      ? []
                      : [
                          {
                            id: String(message._id),
                            role: message.role,
                            parts: message.parts as UIMessage["parts"],
                          },
                        ],
                  ) as UIMessage[],
                  { tools, ignoreIncompleteToolCalls: true },
                ).catch((error) => {
                  triggerLogger.warn("[subagent] resumed transcript dropped", {
                    event: "subagent_resumed_transcript_conversion_failed",
                    service: "hackerai-subagent",
                    environment:
                      process.env.TRIGGER_ENV ??
                      process.env.NODE_ENV ??
                      "unknown",
                    subagent_id: row.subagent_id,
                    trigger_run_id: ctx.run.id,
                    parent_trigger_run_id: row.parent_trigger_run_id,
                    user_id: row.user_id,
                    persisted_message_count: persistedMessages.length,
                    error_name:
                      error instanceof Error ? error.name : "UnknownError",
                  });
                  return [];
                })
              : [];
            const promptMessage: ModelMessage = {
              role: "user",
              content: prompt,
            };
            // Keep the original persisted objective and this run's prompt
            // verbatim; parent references in them are not user-authored quotes.
            const persistedObjective = resumedConversation.find(
              (message) => message.role === "user",
            );
            const modelContext = createSubagentModelContext({
              history: [...resumedConversation, promptMessage],
              pinnedMessages: persistedObjective
                ? [persistedObjective, promptMessage]
                : [promptMessage],
              finalResultToolName: profile.finalResultTool.name,
              userId: row.user_id,
              chatId: row.chat_id,
              triggerRunId: ctx.run.id,
              subscription: row.subscription,
              baselineModel: selectedModel,
              selectedModel: selectedModelOverride,
              systemPrompt,
              writer,
              abortSignal: activeAbort.signal,
              ensureSandbox,
              getTodos: () => getTodoManager().getAllTodos(),
              usageTracker,
            });
            const getSystemPrompt = async () =>
              systemPrompt + (await cloudNetworkPrompt());
            let lastSandboxBrowserGuidance = "";
            let extendedBrowserGuidanceInjected = systemPrompt.includes(
              "<agent_browser_details>",
            );
            // Runs before every provider request, including after a summary.
            const fenceProviderRequest = async () => {
              if (
                !resultValue &&
                (freeMonthlyCostLimitExceeded || spendCapExceeded)
              ) {
                activeAbort.abort();
                throw new Error("Subagent usage limit reached");
              }
              await waitForBrowserHandoff(activeAbort.signal);
              runtimeStage = "authorization";
              await assertRuntimeAuthorized();
              if (row.subscription === "free") {
                try {
                  await checkSubagentBillingCapacity({
                    userId: row.user_id,
                    subscription: "free",
                    freeQuotaSubject: row.free_quota_subject,
                    freeAllowance,
                    modelName: selectedModel,
                  });
                } catch (error) {
                  if (
                    isHandledUserRateLimitError(error) &&
                    error.metadata?.capReason === "free_monthly_exhausted"
                  ) {
                    freeMonthlyCostLimitExceeded = true;
                  } else {
                    freeMonthlyAccountingFailed = true;
                  }
                  activeAbort.abort();
                  throw error;
                }
              }
              runtimeStage = "generation";
            };
            const beginStructuredResultRecovery = async (
              reason: "missing_result" | "reserved_step_budget",
            ): Promise<boolean> => {
              const remainingSteps = SUBAGENT_MAX_STEPS - stepCount;
              const canRecover = canRecoverMissingSubagentResult(
                resultRecoveriesUsed,
                {
                  aborted: activeAbort.signal.aborted,
                  spendCapExceeded,
                  hasStepsRemaining: remainingSteps > 0,
                },
              );
              if (!canRecover) return false;

              resultRecoveriesUsed += 1;
              modelContext.appendInstruction({
                role: "user",
                content: buildMissingSubagentResultRecoveryMessage(
                  profile.finalResultTool.name,
                ),
              });
              await recordSubagentRecovery({
                subagentId: row.subagent_id,
                triggerRunId: ctx.run.id,
                kind: "result_recovery",
              }).catch(() => false);
              metadata.set("resultRecoveryCount", resultRecoveriesUsed);
              triggerLogger.warn(
                "[subagent] structured result recovery started",
                {
                  event: "subagent_structured_result_recovery_started",
                  service: "hackerai-subagent",
                  environment:
                    process.env.TRIGGER_ENV ??
                    process.env.NODE_ENV ??
                    "unknown",
                  user_id: row.user_id,
                  subagent_id: row.subagent_id,
                  parent_trigger_run_id: row.parent_trigger_run_id,
                  trigger_run_id: ctx.run.id,
                  recovery_reason: reason,
                  result_recovery_count: resultRecoveriesUsed,
                  step_count: stepCount,
                  remaining_step_count: remainingSteps,
                },
              );
              return true;
            };

            while (
              !resultValue &&
              stepCount < SUBAGENT_MAX_STEPS &&
              !activeAbort.signal.aborted
            ) {
              runtimeStage = "generation";
              let remainingSteps = SUBAGENT_MAX_STEPS - stepCount;
              if (
                shouldStartSubagentResultRecovery(resultRecoveriesUsed, {
                  aborted: activeAbort.signal.aborted,
                  spendCapExceeded,
                  remainingSteps,
                })
              ) {
                generationWaitPhase = "result_recovery";
                await beginStructuredResultRecovery("reserved_step_budget");
                remainingSteps = SUBAGENT_MAX_STEPS - stepCount;
              }
              const structuredResultRecovery = resultRecoveriesUsed > 0;
              if (structuredResultRecovery) {
                if (
                  !canStartSubagentResultRecoveryGeneration(
                    resultRecoveryGenerationAttempts,
                  )
                ) {
                  triggerLogger.error(
                    "[subagent] structured result generation budget exhausted",
                    {
                      event:
                        "subagent_structured_result_generation_budget_exhausted",
                      service: "hackerai-subagent",
                      environment:
                        process.env.TRIGGER_ENV ??
                        process.env.NODE_ENV ??
                        "unknown",
                      subagent_id: row.subagent_id,
                      parent_trigger_run_id: row.parent_trigger_run_id,
                      trigger_run_id: ctx.run.id,
                      result_recovery_generation_count:
                        resultRecoveryGenerationAttempts,
                      result_recovery_retry_count: resultRecoveryRetriesUsed,
                      result_submission_count: resultSubmissionAttempts,
                      deferred_for_parent_update: deferredForParentUpdate,
                      step_count: stepCount,
                    },
                  );
                  break;
                }
                resultRecoveryGenerationAttempts += 1;
                metadata.set(
                  "resultRecoveryGenerationCount",
                  resultRecoveryGenerationAttempts,
                );
              }
              const attemptStepLimit = structuredResultRecovery
                ? remainingSteps
                : getSubagentExplorationStepLimit(remainingSteps);
              generationAttempt += 1;
              let attemptError: unknown;
              let attemptResponseModel: string | undefined;
              let attemptUiMessages: UIMessage[] = [];
              const initialRequestedModel =
                provider.languageModel(activeModelName);
              generationWaitPhase = "preparing_stream";
              const generation = streamText({
                // Keep tool-loop step results without retaining every serialized prompt.
                experimental_include: { requestBody: false },
                model: getGuardedLanguageModel(
                  activeModelName,
                  generationAttempt,
                  0,
                ),
                system: buildSystemPrompt(
                  await getSystemPrompt(),
                  activeModelName,
                  initialRequestedModel.modelId,
                ),
                providerOptions: getProviderOptions(activeModelName),
                messages: modelContext.beginAttempt(),
                tools: structuredResultRecovery ? undefined : tools,
                output: structuredResultRecovery
                  ? Output.object({
                      schema: profile.finalResultTool.schema,
                      description: profile.finalResultTool.description,
                    })
                  : undefined,
                stopWhen: [
                  structuredResultRecovery
                    ? hasToolCall(profile.finalResultTool.name)
                    : ({ steps }) =>
                        shouldStopAfterResultSubmission(
                          steps,
                          profile.finalResultTool.name,
                          Boolean(resultValue) ||
                            deferredForParentUpdate ||
                            submissionsRefused,
                        ),
                  stepCountIs(attemptStepLimit),
                ],
                maxOutputTokens: profile.maxOutputTokens,
                abortSignal: activeAbort.signal,
                prepareStep: async ({ messages, steps }) => {
                  await fenceProviderRequest();
                  const activeElapsedMs =
                    activeRuntimeBudget.getElapsedTimeMs();
                  const deadlineReminder = getSubagentDeadlineReminder({
                    profile: row.profile,
                    activeElapsedMs,
                    deadlineReminderSent,
                    deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS,
                  });
                  if (deadlineReminder) {
                    deadlineReminderSent = true;
                    modelContext.inject({
                      role: "user",
                      content: deadlineReminder,
                    });
                    metadata
                      .set("deadlineReminderSent", true)
                      .set("deadlineReminderStep", stepCount);
                    captureSubagentLifecycleEvent(
                      "subagent_deadline_reminder_sent",
                      {
                        userId: row.user_id,
                        subagentId: row.subagent_id,
                        parentTriggerRunId: row.parent_trigger_run_id,
                        profile: row.profile,
                        durationMs: activeElapsedMs,
                        stepCount,
                      },
                    );
                    triggerLogger.warn(
                      "[subagent] result deadline reminder sent",
                      {
                        event: "subagent_deadline_reminder_sent",
                        service: "hackerai-subagent",
                        environment:
                          process.env.TRIGGER_ENV ??
                          process.env.NODE_ENV ??
                          "unknown",
                        subagent_id: row.subagent_id,
                        parent_trigger_run_id: row.parent_trigger_run_id,
                        trigger_run_id: ctx.run.id,
                        elapsed_ms: activeElapsedMs,
                        step_count: stepCount,
                      },
                    );
                  }
                  const stepReminder = structuredResultRecovery
                    ? undefined
                    : getSubagentStepReminder({
                        profile: row.profile,
                        remainingSteps: attemptStepLimit - steps.length,
                        stepReminderSent,
                      });
                  if (stepReminder) {
                    stepReminderSent = true;
                    modelContext.inject({
                      role: "user",
                      content: stepReminder,
                    });
                    metadata.set("stepReminderSent", true);
                  }
                  const pendingUpdates = await consumePendingSubagentMessages({
                    subagentId: row.subagent_id,
                    triggerRunId: ctx.run.id,
                  }).catch(() => []);
                  for (const update of pendingUpdates) {
                    modelContext.inject({
                      role: "user",
                      content: formatParentUpdateMessage(update),
                    });
                  }
                  const lastStep = Array.isArray(steps)
                    ? steps.at(-1)
                    : undefined;
                  const toolResults =
                    (lastStep as { toolResults?: unknown[] } | undefined)
                      ?.toolResults ?? [];
                  const nextModelName = resolveSubagentModelForImageToolResults(
                    activeModelName,
                    toolResultsContainImageViewResult(toolResults),
                  );
                  if (nextModelName !== activeModelName) {
                    const previousModelName = activeModelName;
                    activeModelName = nextModelName;
                    setCurrentModelName(activeModelName);
                    metadata
                      .set("activeModel", activeModelName)
                      .set("visionPromoted", true);
                    captureSubagentLifecycleEvent("subagent_model_promoted", {
                      userId: row.user_id,
                      eventUuid: subagentModelPromotionEventUuid(
                        row.subagent_id,
                      ),
                      subagentId: row.subagent_id,
                      parentTriggerRunId: row.parent_trigger_run_id,
                      profile: row.profile,
                      modelFrom: previousModelName,
                      modelTo: activeModelName,
                      modelPromotionReason: "image_tool_result",
                    });
                    triggerLogger.info(
                      "Subagent model promoted for image tool result",
                      {
                        event: "subagent_model_promoted",
                        service: "hackerai-subagent",
                        user_id: row.user_id,
                        subagent_id: row.subagent_id,
                        parent_trigger_run_id: row.parent_trigger_run_id,
                        trigger_run_id: ctx.run.id,
                        model_from: previousModelName,
                        model_to: activeModelName,
                      },
                    );
                  }
                  if (
                    !extendedBrowserGuidanceInjected &&
                    messagesNeedExtendedBrowserGuidance(
                      messages as ModelMessage[],
                    ) &&
                    !messagesContainExtendedBrowserGuidance(
                      messages as ModelMessage[],
                    )
                  ) {
                    extendedBrowserGuidanceInjected = true;
                    modelContext.inject({
                      role: "user",
                      content: AGENT_BROWSER_EXTENDED_GUIDANCE,
                    });
                  }
                  const sandboxBrowserGuidance = getSandboxBrowserGuidance(
                    sandboxManager.getSandboxInfo(),
                  ).trim();
                  if (
                    sandboxBrowserGuidance &&
                    sandboxBrowserGuidance !== lastSandboxBrowserGuidance
                  ) {
                    lastSandboxBrowserGuidance = sandboxBrowserGuidance;
                    modelContext.inject({
                      role: "user",
                      content: sandboxBrowserGuidance,
                    });
                  }
                  const system = await getSystemPrompt();
                  const requestedModel =
                    provider.languageModel(activeModelName);
                  const preparedMessages = await modelContext.prepareStep({
                    rawMessages: messages as ModelMessage[],
                    languageModel: requestedModel,
                    modelId: requestedModel.modelId,
                    system,
                    tools: structuredResultRecovery ? undefined : tools,
                    getHandoffNotes: async () => {
                      const notes = await getBrowserHandoffNotes();
                      modelHandoffNoteIds = notes.map(({ id }) => id);
                      return notes;
                    },
                    // The summary request may outlast cost, authorization or
                    // takeover state; check them again before this request.
                    afterCompaction: async () => {
                      await enforceRunCostCaps({ abortOnLimit: true });
                      await fenceProviderRequest();
                    },
                  });
                  return {
                    model: getGuardedLanguageModel(
                      activeModelName,
                      generationAttempt,
                      steps.length,
                    ),
                    system: buildSystemPrompt(
                      system,
                      activeModelName,
                      requestedModel.modelId,
                    ),
                    messages: addPromptCacheBreakpoints(
                      preparedMessages,
                      requestedModel.modelId,
                      activeModelName,
                    ),
                    providerOptions: getProviderOptions(activeModelName),
                  };
                },
                onError: ({ error }) => {
                  attemptError = error;
                },
                onFinish: async () => {
                  // Accepted results already waited before ending ownership.
                  if (!resultValue && !activeAbort.signal.aborted)
                    await waitForBrowserHandoff(activeAbort.signal);
                },
                onStepFinish: async ({
                  usage,
                  response,
                  providerMetadata,
                  text,
                  toolCalls,
                }) => {
                  stepCount += 1;
                  const submission = toolCalls.find(
                    ({ toolName }) => toolName === profile.finalResultTool.name,
                  );
                  if (submission) finalAnswers.push(submission.input);
                  else if (toolCalls.length === 0) finalAnswers.push(text);
                  attemptResponseModel = response?.modelId ?? activeModelName;
                  responseModel = attemptResponseModel;
                  const index = usage
                    ? usageTracker.accumulateStep(
                        usage,
                        response?.modelId ?? activeModelName,
                      )
                    : undefined;
                  const openRouter = extractOpenRouterMetadata({
                    response,
                    providerMetadata,
                  });
                  usageTracker.setAuthoritativeModelCostForStep(
                    index,
                    openRouter.openrouter_upstream_inference_cost,
                    {
                      isByok: openRouter.openrouter_is_byok,
                      chargedCost: openRouter.openrouter_charged_cost,
                    },
                  );
                  modelContext.recordStep({
                    inputTokens: usage?.inputTokens,
                    responseMessages: response?.messages as
                      ModelMessage[] | undefined,
                    thresholdTokens: modelContext.resolveBudget(
                      provider.languageModel(activeModelName).modelId,
                    ).thresholdTokens,
                  });
                  await enforceRunCostCaps({
                    abortOnLimit: !structuredResultRecovery,
                  });
                },
              });

              if (structuredResultRecovery) {
                try {
                  generationWaitPhase = "structured_stream";
                  await generation.consumeStream();
                  // The history is full of tool calls, so a model may still
                  // answer through the submission tool it is not offered.
                  const submission = (await generation.toolCalls).find(
                    ({ toolName }) => toolName === profile.finalResultTool.name,
                  );
                  generationWaitPhase = "structured_output";
                  const recoveredResult = submission
                    ? profile.finalResultTool.schema.parse(submission.input)
                    : await generation.output;
                  if (recoveredResult) {
                    const acceptance = await acceptResult(recoveredResult);
                    // Spend the one retry on a refusal the child can correct.
                    if (
                      "error" in acceptance &&
                      !deferredForParentUpdate &&
                      !submissionsRefused
                    ) {
                      throw new SubagentResultRejectedError(acceptance.error);
                    }
                  }
                  if (resultValue) {
                    freeMonthlyCostLimitExceeded = false;
                    spendCapExceeded = false;
                  }
                } catch (error) {
                  attemptError ??= error;
                  // A step that also called a tool was not kept as an answer.
                  if (
                    NoObjectGeneratedError.isInstance(error) &&
                    error.text &&
                    !finalAnswers.includes(error.text)
                  ) {
                    finalAnswers.push(error.text);
                  }
                }
              } else {
                const attemptStream = generation.toUIMessageStream({
                  onError: formatToolStreamError,
                  generateMessageId: () =>
                    `${row.subagent_id}-attempt-${generationAttempt}`,
                  sendReasoning: true,
                  onFinish: async ({ messages }) => {
                    attemptUiMessages = messages;
                    await persistAssistantMessages(
                      row.subagent_id,
                      row.user_id,
                      messages.map((message) =>
                        markExpiredApprovalTools(
                          message,
                          expiredApprovalToolCallIds,
                        ),
                      ),
                      (row.continuation_count ?? 0) * 10_000 +
                        generationAttempt * 100,
                    );
                  },
                });
                generationWaitPhase = "ui_stream";
                try {
                  await pipeSubagentUiMessageStream(attemptStream, (chunk) =>
                    writer.write(chunk),
                  );
                } catch (error) {
                  attemptError ??= error;
                }
              }

              generationWaitPhase = "response";
              try {
                const response = await generation.response;
                modelContext.finishAttempt({
                  responseMessages: response.messages as ModelMessage[],
                });
              } catch (error) {
                attemptError ??= error;
                generationWaitPhase = "response_recovery";
                const partialMessages = await convertToModelMessages(
                  attemptUiMessages,
                  {
                    tools,
                    ignoreIncompleteToolCalls: true,
                  },
                ).catch(() => []);
                modelContext.finishAttempt({ partialMessages });
              }
              generationWaitPhase = undefined;

              if (isHandledUserRateLimitError(attemptError)) throw attemptError;
              if (resultValue) break;
              if (freeMonthlyCostLimitExceeded || spendCapExceeded) break;
              if (attemptError instanceof SubagentContextBudgetError) {
                // Compaction could not bring the request under the model
                // budget. Retrying the same history cannot succeed.
                runtimeFailure = attemptError;
                runtimeFailureStage = runtimeStage;
                runtimeFailureCode = "context_budget_exceeded";
                break;
              }
              if (attemptError) {
                if (structuredResultRecovery) {
                  const recoveryRetry = getSubagentResultRecoveryRetryDecision(
                    attemptError,
                    resultRecoveryRetriesUsed,
                    {
                      aborted: activeAbort.signal.aborted,
                      spendCapExceeded,
                      hasStepsRemaining: stepCount < SUBAGENT_MAX_STEPS,
                    },
                  );
                  lastRecoveryErrorDiagnostics = recoveryRetry;
                  metadata.set(
                    "resultRecoveryErrorCategory",
                    recoveryRetry.category,
                  );
                  if (recoveryRetry.errorName) {
                    metadata.set(
                      "resultRecoveryErrorName",
                      recoveryRetry.errorName,
                    );
                  }
                  if (recoveryRetry.errorCode) {
                    metadata.set(
                      "resultRecoveryErrorCode",
                      recoveryRetry.errorCode,
                    );
                  }
                  if (recoveryRetry.statusCode) {
                    metadata.set(
                      "resultRecoveryStatusCode",
                      recoveryRetry.statusCode,
                    );
                  }
                  if (recoveryRetry.shouldRetry) {
                    resultRecoveryRetriesUsed += 1;
                    const retryMessage =
                      buildSubagentResultRetryMessage(attemptError);
                    if (retryMessage) {
                      modelContext.appendInstruction({
                        role: "user",
                        content: retryMessage,
                      });
                    }
                    metadata.set(
                      "resultRecoveryRetryCount",
                      resultRecoveryRetriesUsed,
                    );
                    triggerLogger.warn(
                      "[subagent] retrying structured result recovery",
                      {
                        event: "subagent_result_recovery_retried",
                        service: "hackerai-subagent",
                        environment:
                          process.env.TRIGGER_ENV ??
                          process.env.NODE_ENV ??
                          "unknown",
                        subagent_id: row.subagent_id,
                        parent_trigger_run_id: row.parent_trigger_run_id,
                        trigger_run_id: ctx.run.id,
                        attempt: resultRecoveryRetriesUsed,
                        error_category: recoveryRetry.category,
                        error_name: recoveryRetry.errorName,
                        error_code: recoveryRetry.errorCode,
                        status_code: recoveryRetry.statusCode,
                        delay_ms: recoveryRetry.delayMs,
                      },
                    );
                    await waitForRetryDelay(
                      recoveryRetry.delayMs,
                      activeAbort.signal,
                    );
                    continue;
                  }
                  runtimeFailure = attemptError;
                  runtimeFailureStage = runtimeStage;
                  runtimeFailureCode = "structured_result_recovery_exhausted";
                  break;
                }
                const retry = getSubagentProviderRetryDecision(
                  attemptError,
                  providerRetriesUsed,
                  {
                    aborted: activeAbort.signal.aborted,
                    spendCapExceeded,
                    hasStepsRemaining: stepCount < SUBAGENT_MAX_STEPS,
                  },
                );
                if (retry.shouldRetry) {
                  const previousModelName = activeModelName;
                  if (retry.category === "content_blocked") {
                    activeModelName = getContentFilterRetryModel(
                      activeModelName as ModelName,
                      "agent",
                      attemptResponseModel,
                      undefined,
                      {
                        subscription: row.subscription,
                        // A vision route keeps a vision-capable switch.
                        hasImageInputs:
                          supportsMultimodalToolResults(activeModelName),
                      },
                    );
                    setCurrentModelName(activeModelName);
                    metadata
                      .set("activeModel", activeModelName)
                      .set("contentFilterRetryModel", activeModelName);
                  }
                  providerRetriesUsed += 1;
                  await recordSubagentRecovery({
                    subagentId: row.subagent_id,
                    triggerRunId: ctx.run.id,
                    kind: "provider_retry",
                  }).catch(() => false);
                  metadata.set("providerRetryCount", providerRetriesUsed);
                  triggerLogger.warn(
                    "[subagent] retrying recoverable provider failure",
                    {
                      subagentId: row.subagent_id,
                      parentTriggerRunId: row.parent_trigger_run_id,
                      triggerRunId: ctx.run.id,
                      attempt: providerRetriesUsed,
                      errorCategory: retry.category,
                      modelFrom: previousModelName,
                      modelTo: activeModelName,
                      delayMs: retry.delayMs,
                    },
                  );
                  await waitForRetryDelay(retry.delayMs, activeAbort.signal);
                  continue;
                }
                runtimeFailure = attemptError;
                runtimeFailureStage = runtimeStage;
                runtimeFailureCode =
                  retry.category === "content_blocked"
                    ? "content_filter_retry_exhausted"
                    : isTransientProviderCategory(retry.category)
                      ? "provider_retry_exhausted"
                      : retry.category === "unknown"
                        ? "runtime_error"
                        : "provider_error";
                break;
              }

              if (deferredForParentUpdate) {
                deferredForParentUpdate = false;
                continue;
              }

              generationWaitPhase = "result_recovery";
              if (!(await beginStructuredResultRecovery("missing_result"))) {
                break;
              }
            }
            if (
              !resultValue &&
              !activeAbort.signal.aborted &&
              !spendCapExceeded &&
              !freeMonthlyCostLimitExceeded &&
              !freeMonthlyAccountingFailed &&
              !submissionsRefused &&
              (!runtimeFailure ||
                runtimeFailureCode === "structured_result_recovery_exhausted")
            ) {
              // A failed handover keeps the original failure.
              await acceptPartialResult().catch((error) => {
                const diagnostics = getSubagentRecoveryErrorDiagnostics(error);
                triggerLogger.warn("[subagent] partial result failed", {
                  event: "subagent_partial_result_failed",
                  service: "hackerai-subagent",
                  subagent_id: row.subagent_id,
                  parent_trigger_run_id: row.parent_trigger_run_id,
                  trigger_run_id: ctx.run.id,
                  failure_stage: runtimeStage,
                  error_category: diagnostics.category,
                  error_name: diagnostics.errorName,
                });
              });
            }
            const warningText = resultValue && evidenceWarningText(resultValue);
            if (warningText) {
              const warningId = `${row.subagent_id}-evidence-warning-${row.continuation_count ?? 0}`;
              await saveSubagentMessage({
                subagentId: row.subagent_id,
                userId: row.user_id,
                sequence: (row.continuation_count ?? 0) * 10_000 + 9_999,
                role: "assistant",
                parts: [{ type: "text", text: warningText }],
              });
              writer.write({ type: "text-start", id: warningId });
              writer.write({
                type: "text-delta",
                id: warningId,
                delta: warningText,
              });
              writer.write({ type: "text-end", id: warningId });
            }
            generationWaitPhase = "stream_drain";
          } catch (error) {
            generationWaitPhase = "stream_drain";
            runtimeFailure = error;
            runtimeFailureStage = runtimeStage;
            runtimeFailureCode ??=
              runtimeStage === "sandbox_acquisition"
                ? "sandbox_acquisition_failed"
                : runtimeStage === "sandbox_identity_validation"
                  ? "sandbox_identity_changed"
                  : "runtime_error";
            throw error;
          }
        },
      });

      await waitForAgentUiStream(agentUiStream.pipe(sanitizeStream(uiStream)));
      generationWaitPhase = undefined;
      runtimeStage = "result_finalization";
      const streamFinalizing = await observeFinalization(
        "stream_completion",
        Boolean(resultValue),
        () => markSubagentFinalizing(row.subagent_id, ctx.run.id),
      );
      if (
        partialResultReturned &&
        streamFinalizing === "pending_browser_handoff"
      ) {
        resultValue = undefined;
        partialResultReturned = false;
        partialResultLog = undefined;
      }

      runtimeStage = "usage_settlement";
      const { costDollars, budgetCostDollars, billingFailure } =
        await settleUsage();

      const terminalFailure = activeTimedOut
        ? {
            status: "timed_out" as const,
            code: "active_time_limit",
            summary: "Subagent reached its 15-minute active limit.",
          }
        : triggerSignal.aborted || runtimeAuthorizationRevoked
          ? {
              status: "canceled" as const,
              code: "parent_or_user_canceled",
              summary: "Subagent was canceled.",
            }
          : spendCapExceeded
            ? {
                status: "failed" as const,
                code: "spend_cap",
                summary: `Subagent reached its $${costLimitDollars.toFixed(2)} spend limit.`,
              }
            : freeMonthlyCostLimitExceeded
              ? {
                  status: "failed" as const,
                  code: "free_monthly_cost_cap",
                  summary: `Subagent reached the shared ${describeFreeAllowanceUsage(freeAllowance?.period)} usage limit.`,
                }
              : freeMonthlyAccountingFailed
                ? {
                    status: "failed" as const,
                    code: "billing_unavailable",
                    summary:
                      "Subagent stopped because usage accounting is unavailable.",
                  }
                : billingFailure
                  ? {
                      status: "failed" as const,
                      code: "billing_limit",
                      summary:
                        "Subagent could not settle within the available usage budget.",
                    }
                  : runtimeFailure
                    ? {
                        status: "failed" as const,
                        code: runtimeFailureCode ?? "runtime_error",
                        summary:
                          runtimeFailureCode === "provider_retry_exhausted"
                            ? "Subagent could not recover from a temporary model provider error."
                            : runtimeFailureCode ===
                                "structured_result_recovery_exhausted"
                              ? "Subagent could not produce a structured result after retrying result recovery."
                              : runtimeFailureCode ===
                                  "content_filter_retry_exhausted"
                                ? "Subagent could not complete because the available model providers blocked the validation content."
                                : runtimeFailureCode === "provider_error"
                                  ? "Subagent stopped because the model provider rejected the request."
                                  : runtimeFailureCode ===
                                      "context_budget_exceeded"
                                    ? "Subagent stopped because its context could not be compacted to fit the model."
                                    : "Subagent failed before returning a result.",
                      }
                    : !resultValue
                      ? {
                          status: "failed" as const,
                          code: "structured_result_missing",
                          summary:
                            "Subagent ended without a structured result.",
                        }
                      : null;
      const runtimeDiagnostics = runtimeFailure
        ? (lastRecoveryErrorDiagnostics ??
          getSubagentRecoveryErrorDiagnostics(runtimeFailure))
        : undefined;
      const terminalFailureStage = activeTimedOut
        ? "generation"
        : runtimeAuthorizationRevoked
          ? "authorization"
          : (runtimeFailureStage ?? runtimeStage);

      if (terminalFailure) {
        const finishOutcome = await finishSubagent({
          subagentId: row.subagent_id,
          triggerRunId: ctx.run.id,
          status: terminalFailure.status,
          summary: terminalFailure.summary,
          failureCode: terminalFailure.code,
          ...(terminalFailure.status === "canceled"
            ? { cancelReason: terminalFailure.code }
            : {}),
          costDollars,
          budgetCostDollars,
          stepCount,
        });
        if (finishOutcome !== "updated") {
          const persistedOutput = await loadPersistedTerminalOutput(
            row.subagent_id,
          );
          if (persistedOutput) {
            metadata.set("status", persistedOutput.status);
            return persistedOutput;
          }
          throw new Error(`Subagent finalization failed: ${finishOutcome}`);
        }
        captureSubagentTerminalOutcome({
          userId: row.user_id,
          subagentId: row.subagent_id,
          parentTriggerRunId: row.parent_trigger_run_id,
          profile: row.profile,
          status: terminalFailure.status,
          durationMs: Date.now() - startedAt,
          stepCount,
          costDollars,
          errorCategory: terminalFailure.code,
          runtimeErrorCategory:
            runtimeDiagnostics?.category === "unknown"
              ? undefined
              : runtimeDiagnostics?.category,
          failureStage: terminalFailureStage,
          resultRecoveryCount: resultRecoveriesUsed,
          resultSubmissionCount: resultSubmissionAttempts,
        });
        if (runtimeDiagnostics) {
          triggerLogger.error("[subagent] bounded recovery exhausted", {
            event: "subagent_recovery_exhausted",
            service: "hackerai-subagent",
            environment:
              process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
            subagent_id: row.subagent_id,
            parent_trigger_run_id: row.parent_trigger_run_id,
            trigger_run_id: ctx.run.id,
            failure_code: terminalFailure.code,
            failure_stage: terminalFailureStage,
            error_category: runtimeDiagnostics.category,
            error_name: runtimeDiagnostics.errorName,
            error_code: runtimeDiagnostics.errorCode,
            status_code: runtimeDiagnostics.statusCode,
            provider_retry_count: providerRetriesUsed,
            result_recovery_count: resultRecoveriesUsed,
            result_recovery_generation_count: resultRecoveryGenerationAttempts,
            result_recovery_retry_count: resultRecoveryRetriesUsed,
            result_submission_count: resultSubmissionAttempts,
          });
        }
        if (terminalFailure.code === "structured_result_missing") {
          triggerLogger.error("[subagent] structured result missing", {
            event: "subagent_structured_result_missing",
            service: "hackerai-subagent",
            environment:
              process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
            user_id: row.user_id,
            subagent_id: row.subagent_id,
            parent_trigger_run_id: row.parent_trigger_run_id,
            trigger_run_id: ctx.run.id,
            model: activeModelName,
            step_count: stepCount,
            generation_attempt_count: generationAttempt,
            result_recovery_count: resultRecoveriesUsed,
            result_recovery_generation_count: resultRecoveryGenerationAttempts,
            result_recovery_retry_count: resultRecoveryRetriesUsed,
            result_submission_count: resultSubmissionAttempts,
            deadline_reminder_sent: deadlineReminderSent,
            step_reminder_sent: stepReminderSent,
          });
        }
        metadata
          .set("status", terminalFailure.status)
          .set("failureCode", terminalFailure.code)
          .set("failureStage", terminalFailureStage);
        if (runtimeDiagnostics?.category) {
          metadata.set("runtimeErrorCategory", runtimeDiagnostics.category);
        }
        return { subagentId: row.subagent_id, status: terminalFailure.status };
      }

      const completedResult = resultValue as SubagentStructuredResult;
      runtimeStage = "persistence";
      const finishOutcome = await finishSubagent({
        subagentId: row.subagent_id,
        triggerRunId: ctx.run.id,
        status: "completed",
        summary: completedResult.summary,
        ...(row.profile === "security_validation" &&
        "verdict" in completedResult
          ? {
              verdict: completedResult.verdict,
              confidence: completedResult.confidence,
            }
          : {}),
        structuredResult: completedResult,
        costDollars,
        budgetCostDollars,
        stepCount,
      });
      if (finishOutcome !== "updated") {
        const persistedOutput = await loadPersistedTerminalOutput(
          row.subagent_id,
        );
        if (persistedOutput) {
          metadata
            .set("status", persistedOutput.status)
            .set("stepCount", stepCount)
            .set("costDollars", costDollars);
          return persistedOutput;
        }
        throw new Error(`Subagent finalization failed: ${finishOutcome}`);
      }
      if (partialResultReturned && partialResultLog) {
        triggerLogger.warn("[subagent] partial result returned", {
          event: "subagent_partial_result_returned",
          service: "hackerai-subagent",
          environment:
            process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
          subagent_id: row.subagent_id,
          parent_trigger_run_id: row.parent_trigger_run_id,
          trigger_run_id: ctx.run.id,
          recovered_failure_code: partialResultLog.recoveredFailureCode,
          model: activeModelName,
          step_count: stepCount,
          result_submission_count: resultSubmissionAttempts,
          dropped_evidence_ref_count: partialResultLog.droppedEvidenceRefCount,
        });
      }
      metadata
        .set("status", "completed")
        .set("stepCount", stepCount)
        .set("costDollars", costDollars);
      captureCompletion(
        row,
        completedResult,
        costDollars,
        stepCount,
        Date.now() - startedAt,
        resultRecoveriesUsed,
        resultSubmissionAttempts,
        partialResultReturned,
      );
      return { subagentId: row.subagent_id, status: "completed" };
    } catch (error) {
      generationWaitPhase = undefined;
      const handledRateLimitError = isHandledUserRateLimitError(error)
        ? error
        : null;
      const rateLimitCapReason =
        typeof handledRateLimitError?.metadata?.capReason === "string"
          ? handledRateLimitError.metadata.capReason
          : undefined;
      const handledRateLimitFailureReason = handledRateLimitError
        ? typeof handledRateLimitError.cause === "string"
          ? handledRateLimitError.cause
          : handledRateLimitError.message
        : undefined;
      const outerRuntimeDiagnostics =
        getSubagentRecoveryErrorDiagnostics(error);
      const terminalFailure = activeTimedOut
        ? {
            status: "timed_out" as const,
            code: "active_time_limit",
            summary: "Subagent reached its 15-minute active limit.",
          }
        : triggerSignal.aborted || runtimeAuthorizationRevoked
          ? {
              status: "canceled" as const,
              code: "parent_or_user_canceled",
              summary: "Subagent was canceled.",
            }
          : spendCapExceeded
            ? {
                status: "failed" as const,
                code: "spend_cap",
                summary: `Subagent reached its $${costLimitDollars.toFixed(2)} spend limit.`,
              }
            : freeMonthlyCostLimitExceeded ||
                rateLimitCapReason === "free_monthly_exhausted"
              ? {
                  status: "failed" as const,
                  code: "free_monthly_cost_cap",
                  summary: `Subagent reached the shared ${describeFreeAllowanceUsage(freeAllowance?.period)} usage limit.`,
                }
              : freeMonthlyAccountingFailed
                ? {
                    status: "failed" as const,
                    code: "billing_unavailable",
                    summary:
                      "Subagent stopped because usage accounting is unavailable.",
                  }
                : handledRateLimitError
                  ? {
                      status: "failed" as const,
                      code: "rate_limit",
                      summary:
                        "Subagent could not start because the current usage limit was reached.",
                    }
                  : {
                      status: "failed" as const,
                      code: "runtime_error",
                      summary:
                        "Subagent failed before producing a structured result.",
                    };
      const fallbackCosts = subagentSettlementCosts(
        usageTracker,
        selectedModel,
        responseModel,
        triggerRunCostRecorded
          ? 0
          : resolveTriggerRunCost(triggerUsage.getCurrent()).totalCostDollars,
      );
      const settlement = await settleUsage().catch(() => {
        reportIncompleteUsageCost();
        return {
          ...fallbackCosts,
          billingFailure: true,
        };
      });
      const captureTerminalOutcome = () => {
        captureSubagentTerminalOutcome({
          userId: row.user_id,
          subagentId: row.subagent_id,
          parentTriggerRunId: row.parent_trigger_run_id,
          profile: row.profile,
          status: terminalFailure.status,
          durationMs: Date.now() - startedAt,
          stepCount,
          costDollars: settlement.costDollars,
          errorCategory: terminalFailure.code,
          runtimeErrorCategory:
            outerRuntimeDiagnostics.category === "unknown"
              ? undefined
              : outerRuntimeDiagnostics.category,
          failureStage: runtimeStage,
          resultRecoveryCount: resultRecoveriesUsed,
          resultSubmissionCount: resultSubmissionAttempts,
        });
      };
      if (handledRateLimitError) {
        const finalization = await finalizeHandledSubagentRateLimit(
          {
            subagentId: row.subagent_id,
            triggerRunId: ctx.run.id,
            status: "failed",
            summary: terminalFailure.summary,
            failureCode: terminalFailure.code,
            ...(handledRateLimitFailureReason && {
              failureReason: handledRateLimitFailureReason,
            }),
            costDollars: settlement.costDollars,
            budgetCostDollars: settlement.budgetCostDollars,
            stepCount,
          },
          {
            environment:
              process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
            userId: row.user_id,
            subagentId: row.subagent_id,
            parentTriggerRunId: row.parent_trigger_run_id,
            triggerRunId: ctx.run.id,
          },
          {
            finishSubagent,
            loadPersistedTerminalOutput,
            captureTerminalOutcome,
            logError: (message, fields) => triggerLogger.error(message, fields),
            recordFinalizationFailureMetadata: () => {
              metadata
                .set("status", "failed")
                .set("failureCode", "rate_limit_finalization_failed")
                .set("failureStage", "finalization");
            },
          },
        );
        if (!finalization.updated) {
          metadata.set("status", finalization.output.status);
          return finalization.output;
        }
        await tags.add("rate_limited").catch(() => undefined);
        triggerLogger.info("[subagent] run rate limited", {
          event: "subagent_run_rate_limited",
          service: "hackerai-subagent",
          environment:
            process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
          user_id: row.user_id,
          subagent_id: row.subagent_id,
          parent_trigger_run_id: row.parent_trigger_run_id,
          trigger_run_id: ctx.run.id,
          failure_code: terminalFailure.code,
          failure_stage: runtimeStage,
          ...(rateLimitCapReason && { cap_reason: rateLimitCapReason }),
        });
        metadata
          .set("status", "rate_limited")
          .set("failureCode", terminalFailure.code)
          .set("failureStage", runtimeStage)
          .set("blockedCategory", "rate_limit")
          .set("blockedCode", "rate_limit:chat")
          .set("blockedAt", new Date().toISOString());
        if (rateLimitCapReason) {
          metadata.set("capReason", rateLimitCapReason);
        }
        return finalization.output;
      }
      const finishOutcome = await finishSubagent({
        subagentId: row.subagent_id,
        triggerRunId: ctx.run.id,
        status: terminalFailure.status,
        summary: terminalFailure.summary,
        failureCode: terminalFailure.code,
        ...(terminalFailure.status === "canceled"
          ? { cancelReason: terminalFailure.code }
          : {}),
        costDollars: settlement.costDollars,
        budgetCostDollars: settlement.budgetCostDollars,
        stepCount,
      }).catch(() => null);
      if (finishOutcome === "updated") {
        captureTerminalOutcome();
      } else {
        const persistedOutput = await loadPersistedTerminalOutput(
          row.subagent_id,
        ).catch(() => null);
        if (persistedOutput) {
          metadata.set("status", persistedOutput.status);
          return persistedOutput;
        }
      }
      triggerLogger.error("[subagent] run failed", {
        event: "subagent_run_failed",
        service: "hackerai-subagent",
        environment:
          process.env.TRIGGER_ENV ?? process.env.NODE_ENV ?? "unknown",
        subagent_id: row.subagent_id,
        parent_trigger_run_id: row.parent_trigger_run_id,
        trigger_run_id: ctx.run.id,
        failure_code: terminalFailure.code,
        failure_stage: runtimeStage,
        error_category: outerRuntimeDiagnostics.category,
        error_name: outerRuntimeDiagnostics.errorName,
        error_code: outerRuntimeDiagnostics.errorCode,
        status_code: outerRuntimeDiagnostics.statusCode,
        result_recovery_count: resultRecoveriesUsed,
        result_recovery_generation_count: resultRecoveryGenerationAttempts,
        result_recovery_retry_count: resultRecoveryRetriesUsed,
        result_submission_count: resultSubmissionAttempts,
      });
      metadata
        .set("status", terminalFailure.status)
        .set("failureCode", terminalFailure.code)
        .set("failureStage", runtimeStage)
        .set("runtimeErrorCategory", outerRuntimeDiagnostics.category);
      throw error;
    } finally {
      hardCapLifecyclePhase = "cleanup";
      try {
        // A stopped stream can stop awaiting a tool callback that still holds a
        // Session waitpoint. Settle it before the task returns.
        hardCapCleanupStep = "approval_waits";
        await approvalSessionWaits.finish();
        hardCapCleanupStep = "provider_history";
        providerHistory.flush(activeAbort.signal.aborted);
        activeRuntimeBudget.dispose();
        triggerSignal.removeEventListener("abort", abortFromParent);
        cancellationCleanup.delete(ctx.run.id);
        hardCapCleanupStep = "pty_sessions";
        await ptySessionManager
          .closeAll(row.subagent_id)
          .catch(() => undefined);
        hardCapCleanupStep = "browser_sessions";
        await cleanupBrowserSessions();
        await releaseSubagentIsolatedTaskSandbox();
        hardCapCleanupStep = "analytics_flush";
        await phLogger.flush().catch(() => undefined);
        await posthog?.shutdown().catch(() => undefined);
      } finally {
        hardCapMarker.dispose();
        memoryCheckpoints.dispose();
      }
    }
  },
});
