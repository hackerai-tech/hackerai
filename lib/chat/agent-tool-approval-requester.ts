import { randomUUID } from "node:crypto";
import { generateId, type UIMessageStreamWriter } from "ai";
import { createOpenRouterCacheSessionId } from "@/lib/ai/openrouter-cache-session";
import {
  logger as triggerLogger,
  metadata,
  sessions as triggerSessions,
  wait,
} from "@trigger.dev/sdk";

import { setActiveAgentApprovalPending } from "@/lib/db/actions";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import type { AgentAutoReviewAssignment } from "@/lib/experiments/agent-auto-review";
import {
  AGENT_TOOL_APPROVAL_PROTOCOL_VERSION,
  getAgentApprovalTargetPrefixForSandbox,
  getAgentToolApprovalPromptKind,
  type AgentApprovalSandboxIdentity,
  type AgentAutoReviewLifecycleStatus,
  type AgentAutoReviewSummary,
  type AgentPermissionMode,
  type AgentToolApprovalInputRecord,
  type AgentToolApprovalPendingRequest,
  type AgentToolApprovalRequest,
  type AgentToolApprovalRequester,
} from "@/types";
import {
  deriveApprovedAgentTargetGrant,
  matchesAgentApprovalTargetGrant as matchesApprovalTargetGrant,
  type AgentApprovalTargetGrant,
  type PersistedAgentApprovalTargetGrant,
} from "@/lib/chat/agent-approval-grants";
import type { ActiveRuntimeBudget } from "@/lib/chat/active-runtime-budget";
import {
  AGENT_APPROVAL_WAIT_TIMEOUT_MS,
  type AgentApprovalSessionWaitOutcome,
  type AgentApprovalSessionWaits,
} from "@/lib/chat/agent-approval-session-waits";
import { AgentApprovalAuthorizationError } from "@/lib/chat/agent-approval-authorization";
import { APPROVAL_EXPIRED_TOOL_ERROR_TEXT } from "@/lib/chat/tool-abort-utils";
import {
  AgentAutoReviewDenialTracker,
  reviewAgentToolAction,
  shouldAutoReviewAgentToolAction,
  type AgentAutoReviewAuthorizationContext,
  type AgentAutoReviewDecision,
} from "@/lib/chat/agent-auto-review";

type ApprovalUiStreamPart = Parameters<UIMessageStreamWriter["write"]>[0];

/**
 * The person's response, or why none arrived. Stop, a closed session, an
 * unreadable response and errors are "cancelled". An approval can still be
 * withheld afterwards, for example if the sandbox changed.
 */
type HostApprovalOutcome = "approved" | "denied" | "expired" | "cancelled";

export type AgentApprovalRequesterSource = {
  runId: string;
  agentId?: string;
  agentName?: string;
};

const isAgentToolApprovalInputRecord = (
  value: unknown,
): value is AgentToolApprovalInputRecord => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<AgentToolApprovalInputRecord>;
  return (
    record.type === "agent-tool-approval" &&
    record.protocolVersion === AGENT_TOOL_APPROVAL_PROTOCOL_VERSION &&
    typeof record.approvalId === "string" &&
    typeof record.toolCallId === "string" &&
    (record.decision === "approve" || record.decision === "deny") &&
    (record.grant === "full_access" || record.grant === "target_prefix") &&
    (record.targetPrefix === undefined ||
      typeof record.targetPrefix === "string") &&
    (record.targetKind === undefined ||
      record.targetKind === "terminal_command" ||
      record.targetKind === "terminal_interaction" ||
      record.targetKind === "file_change") &&
    (record.message === undefined || typeof record.message === "string") &&
    typeof record.authorization === "object" &&
    record.authorization !== null
  );
};

const isApprovalInputForRequest = (
  value: unknown,
  approvalId: string,
  toolCallId: string,
): boolean => {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === "agent-tool-approval" &&
    record.approvalId === approvalId &&
    record.toolCallId === toolCallId
  );
};

const APPROVAL_PROTOCOL_DENIED_REASON =
  "This approval response is incompatible with the current Agent worker. The operation was not run. Refresh HackerAI and start a new Agent request.";
const APPROVAL_SESSION_CLOSED_REASON =
  "The approval session closed before the tool could run.";
const APPROVAL_AUTHORIZATION_DENIED_REASON =
  "Your authorization or billing access changed while this approval was pending. The operation was not run. Start a new Agent request and try again.";
const APPROVAL_SLOT_RELEASE_FAILED_REASON =
  "HackerAI could not finish recording the previous approval, so this operation was not run and no approval was requested. Retry the action; if it fails again, stop and start a new Agent request.";

/** Delays between attempts to compare-clear one decided approval's slot. */
const APPROVAL_SLOT_RELEASE_RETRY_DELAYS_MS = [250, 1_000];

/** Busy-slot retries start short so a freed slot is claimed promptly. */
const APPROVAL_SLOT_CLAIM_INITIAL_DELAY_MS = 1_000;
/**
 * Trigger runs `wait.for` of 5s or less as an in-process timer that counts as
 * compute. Sustained contention uses duration waitpoints so the sleep
 * intervals stay outside the run's compute budget.
 */
const APPROVAL_SLOT_CLAIM_MAX_DELAY_MS = 6_000;

export class AgentAutoReviewEntitlementRevalidationUnavailableError extends Error {
  constructor() {
    super("The current entitlement context could not be verified.");
    this.name = "AgentAutoReviewEntitlementRevalidationUnavailableError";
  }
}

const buildDeniedApprovalReason = (message: string | undefined): string => {
  const trimmed = message?.trim();
  if (!trimmed) return "The user denied approval for this operation.";
  return `The user denied approval for this operation and said: ${trimmed}`;
};

type AgentAutoReviewDecisionWithPhase = AgentAutoReviewDecision & {
  rolloutPhase: "shadow" | "enforce";
};

const buildAgentAutoReviewSummary = (
  autoReview: AgentAutoReviewDecisionWithPhase,
): AgentAutoReviewSummary => ({
  verdict: autoReview.verdict,
  riskCategory: autoReview.riskCategory,
  rationale: autoReview.rationale,
  rolloutPhase: autoReview.rolloutPhase,
  ...(autoReview.failureClass ? { failureClass: autoReview.failureClass } : {}),
});

const writeAgentAutoReviewLifecycle = ({
  writer,
  approvalId,
  toolCallId,
  status,
  startedAt,
}: {
  writer: UIMessageStreamWriter;
  approvalId: string;
  toolCallId: string;
  status: AgentAutoReviewLifecycleStatus;
  startedAt: number;
}): void => {
  writer.write({
    type: "data-agent-auto-review-lifecycle",
    data: {
      approvalId,
      toolCallId,
      status,
      startedAt,
      ...(status === "reviewing" ? {} : { completedAt: Date.now() }),
    },
  } as ApprovalUiStreamPart);
};

const buildPendingApprovalRequest = ({
  approvalId,
  request,
  autoReview,
  source,
  runPermissionMode,
}: {
  approvalId: string;
  request: AgentToolApprovalRequest;
  autoReview?: AgentAutoReviewDecisionWithPhase;
  source: AgentApprovalRequesterSource;
  runPermissionMode: AgentPermissionMode;
}): AgentToolApprovalPendingRequest => {
  const autoReviewSummary: AgentAutoReviewSummary | undefined =
    autoReview?.rolloutPhase === "enforce"
      ? buildAgentAutoReviewSummary(autoReview)
      : undefined;

  return {
    approvalId,
    toolCallId: request.toolCallId,
    sourceRunId: source.runId,
    ...(source.agentId ? { sourceAgentId: source.agentId } : {}),
    ...(source.agentName ? { sourceAgentName: source.agentName } : {}),
    operation: request.operation,
    target: request.target,
    ...(request.hostCommandGuard
      ? {
          justification: request.justification
            ? `${request.hostCommandGuard}\n\nAgent's stated purpose: ${request.justification}`
            : request.hostCommandGuard,
        }
      : request.justification
        ? { justification: request.justification }
        : {}),
    ...(request.prefixRule ? { prefixRule: request.prefixRule } : {}),
    ...(autoReviewSummary ? { autoReview: autoReviewSummary } : {}),
    runPermissionMode,
    ...(request.hostCommandGuard ? { isHostSafetyCheck: true } : {}),
    createdAt: Date.now(),
  };
};

type SandboxScopedAgentApprovalTargetGrant = {
  sandboxIdentity: AgentApprovalSandboxIdentity;
  workingDirectory?: string;
  grant: AgentApprovalTargetGrant;
};

const restoreSandboxScopedAgentApprovalTargetGrant = (
  grant: PersistedAgentApprovalTargetGrant,
  sandboxIdentity: AgentApprovalSandboxIdentity,
  workingDirectory?: string,
): AgentApprovalTargetGrant | null => {
  const targetPrefix = getAgentApprovalTargetPrefixForSandbox({
    persistedTargetPrefix: grant.targetPrefix,
    sandboxIdentity,
    workingDirectory,
  });
  return targetPrefix === null ? null : { ...grant, targetPrefix };
};

export const buildAgentToolApprovalRequester = ({
  agentPermissionMode,
  runPermissionMode = agentPermissionMode,
  approvalSessionId,
  approvalSessionWaits,
  writer,
  chatId,
  userId,
  runId,
  source = { runId },
  signal,
  activeRuntimeBudget,
  initialTargetGrants = [],
  persistTargetGrant,
  resolveSandboxIdentity,
  workingDirectory,
  beforeSuspend,
  onWaitSuspend,
  onWaitResume,
  revalidateAfterSuspend,
  revalidateAfterAutoReview,
  autoReviewAssignment,
  readAutoReviewAuthorizationContext,
  autoReviewConversationContext,
  onAutoReviewCost,
  onAutoReviewCircuitBreaker,
  onPostWaitAuthorizationDenied,
  onApprovalExpired,
  onApprovalWait,
}: {
  agentPermissionMode: AgentPermissionMode;
  /**
   * The mode the run started with, shown on its pending approvals. Differs
   * from `agentPermissionMode` only for Full access's host-guard requester,
   * which asks like Ask for approval. Display only; it changes no decision.
   */
  runPermissionMode?: AgentPermissionMode;
  approvalSessionId?: string;
  /** Task-owned waits; the task awaits `finish()` before it returns. */
  approvalSessionWaits: AgentApprovalSessionWaits;
  writer: UIMessageStreamWriter;
  chatId: string;
  userId: string;
  runId: string;
  source?: AgentApprovalRequesterSource;
  signal: AbortSignal;
  activeRuntimeBudget: Pick<ActiveRuntimeBudget, "pause" | "resume">;
  initialTargetGrants?: PersistedAgentApprovalTargetGrant[];
  persistTargetGrant?: (
    grant: PersistedAgentApprovalTargetGrant,
    sandboxIdentity: AgentApprovalSandboxIdentity,
  ) => Promise<void>;
  resolveSandboxIdentity: () => Promise<AgentApprovalSandboxIdentity>;
  workingDirectory?: string;
  beforeSuspend?: () => Promise<void>;
  /** Best-effort hook run right before entering durable approval wait. */
  onWaitSuspend?: () => Promise<void>;
  /** Paired hook run once the durable approval wait exits. */
  onWaitResume?: () => void;
  revalidateAfterSuspend: (
    input: AgentToolApprovalInputRecord,
  ) => Promise<void>;
  revalidateAfterAutoReview: (input: {
    approvalId: string;
    toolCallId: string;
  }) => Promise<void>;
  autoReviewAssignment?: AgentAutoReviewAssignment;
  /**
   * The user's words as of now. Read for each review and again before its
   * approval counts. Incomplete, never a throw, when they cannot be read.
   */
  readAutoReviewAuthorizationContext: () => Promise<AgentAutoReviewAuthorizationContext>;
  autoReviewConversationContext: { text: string; complete: boolean };
  onAutoReviewCost?: (costDollars: number) => void;
  onAutoReviewCircuitBreaker: () => void;
  onPostWaitAuthorizationDenied: () => void;
  /**
   * Stops the run after an unanswered approval expires, so the model cannot
   * retry the denied operation.
   */
  onApprovalExpired: (toolCallId: string) => void;
  onApprovalWait?: (durationMs: number, incrementCount: boolean) => void;
}): AgentToolApprovalRequester | undefined => {
  if (
    agentPermissionMode !== "ask_approval" &&
    agentPermissionMode !== "auto_review"
  ) {
    return undefined;
  }
  const { waitForApprovalInput } = approvalSessionWaits;
  let approvalQueue: Promise<void> = Promise.resolve();
  const denialTracker = new AgentAutoReviewDenialTracker();
  const autoReviewPrefixBoundaryNonce = randomUUID();
  const autoReviewCacheSessionId = createOpenRouterCacheSessionId({
    chatId: `${chatId}:${runId}`,
    mode: "auto_review",
    requestedModelSlug: "model-glm-5.3-flash-agent",
  });
  const approvedTargetGrants: SandboxScopedAgentApprovalTargetGrant[] = [];
  const claimApprovalSlot = async (
    request: AgentToolApprovalPendingRequest,
    deadline: number,
  ): Promise<"acquired" | "unavailable" | "expired"> => {
    if (!approvalSessionId) return "unavailable";
    // The parent and its children share one durable Session inbox. Convex owns
    // the compare-and-set slot so only the action shown in the composer can
    // consume the next approval response.
    let retryDelayMs = APPROVAL_SLOT_CLAIM_INITIAL_DELAY_MS;
    while (!signal.aborted && !approvalSessionWaits.isFinished()) {
      // Waiting behind another approval counts toward this request's deadline.
      if (Date.now() >= deadline) return "expired";
      try {
        const outcome = await setActiveAgentApprovalPending({
          chatId,
          pending: true,
          request,
          expectedRunId: runId,
          expectedApprovalSessionId: approvalSessionId,
        });
        if (outcome === "acquired") return "acquired";
        if (outcome !== "busy") return "unavailable";
      } catch (error) {
        triggerLogger.error("[agent-approval] failed to claim approval slot", {
          chat_id: chatId,
          run_id: runId,
          source_run_id: source.runId,
          error_name: error instanceof Error ? error.name : "UnknownError",
        });
        return "unavailable";
      }

      // The busy response can arrive at or after the deadline. Never start a
      // wait then, and never wait past it; Stop still takes precedence.
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return signal.aborted || approvalSessionWaits.isFinished()
          ? "unavailable"
          : "expired";
      }
      const delayMs = Math.min(retryDelayMs, remainingMs);

      activeRuntimeBudget.pause();
      let delayed: boolean;
      try {
        // The busy response can arrive after Stop or task cleanup began.
        delayed = await approvalSessionWaits.waitForApprovalSlot(
          () => wait.for({ seconds: delayMs / 1_000 }),
          signal,
        );
      } finally {
        activeRuntimeBudget.resume();
      }
      if (!delayed) return "unavailable";
      retryDelayMs = Math.min(
        APPROVAL_SLOT_CLAIM_MAX_DELAY_MS,
        retryDelayMs * 2,
      );
    }
    return "unavailable";
  };
  // A decided approval whose slot release failed every attempt. Until a later
  // identical release succeeds, this requester claims no new slot: the stale
  // slot would only report "busy" until the approval deadline.
  let unreleasedApprovalId: string | undefined;
  /**
   * Compare-clears this approval's slot. The write is guarded by run, Session
   * and approval ID, so repeating the identical write after a lost response
   * cannot clear a successor's slot; it returns "stale" instead. Any returned
   * outcome means the slot no longer holds this approval.
   */
  const releaseApprovalSlot = async (approvalId: string): Promise<boolean> => {
    if (!approvalSessionId) return true;
    for (
      let attempt = 1;
      attempt <= APPROVAL_SLOT_RELEASE_RETRY_DELAYS_MS.length + 1;
      attempt++
    ) {
      try {
        const outcome = await setActiveAgentApprovalPending({
          chatId,
          pending: false,
          expectedRunId: runId,
          expectedApprovalSessionId: approvalSessionId,
          expectedApprovalId: approvalId,
        });
        if (attempt > 1) {
          triggerLogger.info(
            "[agent-approval] approval slot release recovered",
            {
              chat_id: chatId,
              run_id: runId,
              source_run_id: source.runId,
              approval_id: approvalId,
              attempt,
              outcome,
            },
          );
        }
        return true;
      } catch (error) {
        const errorMetadata =
          error instanceof ChatSDKError ? error.metadata : undefined;
        const retryDelayMs = APPROVAL_SLOT_RELEASE_RETRY_DELAYS_MS[attempt - 1];
        triggerLogger.error(
          "[agent-approval] failed to release approval slot",
          {
            chat_id: chatId,
            run_id: runId,
            source_run_id: source.runId,
            approval_id: approvalId,
            attempt,
            will_retry: retryDelayMs !== undefined,
            error_name: error instanceof Error ? error.name : "UnknownError",
            cause_error_name: errorMetadata?.db_error_name,
            outcome_unknown: errorMetadata?.db_outcome_unknown === true,
          },
        );
        if (retryDelayMs === undefined) return false;
        // Short in-process delay, not a durable wait: it also runs after Stop,
        // when the slot must still be cleared.
        await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
    return false;
  };

  const inactiveDecision = (
    approvalId: string | undefined,
    stoppedReason: string,
  ) => {
    if (signal.aborted || approvalSessionWaits.isFinished()) {
      metadata.set("approvalStatus", "aborted");
      return { approved: false as const, approvalId, reason: stoppedReason };
    }
    if (approvalSessionWaits.isSessionClosed()) {
      metadata.set("approvalStatus", "session_closed");
      return {
        approved: false as const,
        approvalId,
        reason: APPROVAL_SESSION_CLOSED_REASON,
      };
    }
  };

  const decide: AgentToolApprovalRequester = async (
    request: AgentToolApprovalRequest,
  ) => {
    const previousApproval = approvalQueue.catch(() => {});
    let releaseApproval!: () => void;
    approvalQueue = previousApproval.then(
      () =>
        new Promise<void>((resolve) => {
          releaseApproval = resolve;
        }),
    );

    await previousApproval;
    let approvalPendingMarked = false;
    let autoReviewDecision:
      | (AgentAutoReviewDecision & { rolloutPhase: "shadow" | "enforce" })
      | undefined;
    const approvalId = generateId();
    let autoReviewStartedAt: number | undefined;
    let autoReviewLifecycleCompleted = false;
    const completeAutoReviewLifecycle = (
      status: Exclude<AgentAutoReviewLifecycleStatus, "reviewing">,
    ) => {
      if (autoReviewStartedAt === undefined || autoReviewLifecycleCompleted) {
        return;
      }
      autoReviewLifecycleCompleted = true;
      writeAgentAutoReviewLifecycle({
        writer,
        approvalId,
        toolCallId: request.toolCallId,
        status,
        startedAt: autoReviewStartedAt,
      });
    };
    // Parent and child runs share this boundary. Track the human decision,
    // independently of whether the subsequent execution is still authorized.
    let hostApprovalRequestedAt: number | undefined;
    const observeHostApproval = (outcome?: HostApprovalOutcome) => {
      if (!request.hostCommandGuard) return;
      const started = hostApprovalRequestedAt;
      if (outcome && started === undefined) return;
      const now = Date.now();
      hostApprovalRequestedAt = outcome ? undefined : now;
      try {
        phLogger.event(
          outcome
            ? "agent_host_approval_resolved"
            : "agent_host_approval_requested",
          {
            userId,
            trigger_run_id: runId,
            operation: request.operation,
            run_permission_mode: runPermissionMode,
            host_risk_category: request.hostRiskCategory ?? "unknown",
            // Emit only this literal, never the request's own string.
            ...(request.hostRiskReason === "recursive_delete" && {
              host_risk_reason: "recursive_delete",
            }),
            ...(outcome &&
              started !== undefined && {
                outcome,
                wait_ms: Math.max(0, now - started),
              }),
            $process_person_profile: false,
          },
        );
      } catch {
        // Measurement must never change an approval decision.
      }
    };
    const expireApproval = () => {
      observeHostApproval("expired");
      completeAutoReviewLifecycle("dismissed");
      metadata.set("approvalStatus", "expired");
      triggerLogger.warn("[agent-long] tool approval expired", {
        event: "agent_tool_approval_expired",
        service: "agent-long",
        runId,
        source_run_id: source.runId,
        source_agent_id: source.agentId,
        approvalId,
        tool_call_id: request.toolCallId,
        tool_name: request.toolName,
        operation: request.operation,
        slot_acquired: approvalPendingMarked,
      });
      // Stopping the run also drops this tool's result, so the open chat needs
      // the outcome first. Otherwise its card keeps asking for approval.
      writer.write({
        type: "tool-output-error",
        toolCallId: request.toolCallId,
        errorText: APPROVAL_EXPIRED_TOOL_ERROR_TEXT,
      });
      onApprovalExpired(request.toolCallId);
      return {
        approved: false as const,
        approvalId,
        reason: APPROVAL_EXPIRED_TOOL_ERROR_TEXT,
      };
    };
    let waitLeaseSuspended = false;
    try {
      const sandboxIdentity = await resolveSandboxIdentity();
      // A grant reflects an earlier choice; flagged host commands need a fresh
      // decision from the user each time.
      const existingGrant = request.hostCommandGuard
        ? undefined
        : (approvedTargetGrants.find(
            (scopedGrant) =>
              scopedGrant.sandboxIdentity === sandboxIdentity &&
              scopedGrant.workingDirectory === workingDirectory &&
              matchesApprovalTargetGrant(request, scopedGrant.grant),
          )?.grant ??
          initialTargetGrants
            .map((grant) =>
              restoreSandboxScopedAgentApprovalTargetGrant(
                grant,
                sandboxIdentity,
                workingDirectory,
              ),
            )
            .find(
              (grant): grant is AgentApprovalTargetGrant =>
                grant !== null && matchesApprovalTargetGrant(request, grant),
            ));
      if (existingGrant) {
        metadata
          .set("approvalStatus", "auto_approved")
          .set("approvalToolName", request.toolName)
          .set("approvalOperation", request.operation);
        triggerLogger.info("[agent-long] tool approval reused", {
          event: "agent_tool_approval_reused",
          service: "agent-long",
          runId,
          source_run_id: source.runId,
          source_agent_id: source.agentId,
          approvalId,
          tool_call_id: request.toolCallId,
          tool_name: request.toolName,
          operation: request.operation,
          target_kind: existingGrant.kind,
        });
        return { approved: true, approvalId, sandboxIdentity };
      }

      const autoReviewRolloutPhase = autoReviewAssignment?.phase;
      if (
        autoReviewRolloutPhase &&
        !request.hostCommandGuard &&
        shouldAutoReviewAgentToolAction({
          permissionMode: agentPermissionMode,
          rolloutPhase: autoReviewRolloutPhase,
          operation: request.operation,
        })
      ) {
        autoReviewStartedAt = Date.now();
        writeAgentAutoReviewLifecycle({
          writer,
          approvalId,
          toolCallId: request.toolCallId,
          status: "reviewing",
          startedAt: autoReviewStartedAt,
        });
        activeRuntimeBudget.pause();
        let decision: AgentAutoReviewDecision;
        let authorizationContext: AgentAutoReviewAuthorizationContext;
        try {
          authorizationContext = await readAutoReviewAuthorizationContext();
          decision = await reviewAgentToolAction({
            request,
            authorizationContext,
            conversationContext: autoReviewConversationContext,
            signal,
            prefixBoundaryNonce: autoReviewPrefixBoundaryNonce,
            cacheSessionId: autoReviewCacheSessionId,
          });
        } finally {
          activeRuntimeBudget.resume();
        }
        autoReviewDecision = {
          ...decision,
          rolloutPhase: autoReviewRolloutPhase,
        };
        if (decision.modelCostDollars) {
          onAutoReviewCost?.(decision.modelCostDollars);
        }
        const reviewSurface =
          getAgentToolApprovalPromptKind(request.operation) ?? "file";
        phLogger.event("agent_auto_review_decision", {
          userId,
          rollout_phase: autoReviewRolloutPhase,
          verdict: decision.verdict,
          risk_category: decision.riskCategory,
          latency_ms: decision.latencyMs,
          failure_class: decision.failureClass ?? "none",
          provider_status_code: decision.providerStatusCode,
          approval_withheld: decision.approvalWithheld,
          outcome:
            autoReviewRolloutPhase === "shadow"
              ? "human_authoritative"
              : decision.verdict,
          surface: reviewSurface,
        });

        if (autoReviewRolloutPhase === "enforce") {
          if (decision.verdict === "approve") {
            try {
              await revalidateAfterAutoReview({
                approvalId,
                toolCallId: request.toolCallId,
              });
            } catch (error) {
              if (
                error instanceof
                AgentAutoReviewEntitlementRevalidationUnavailableError
              ) {
                autoReviewDecision = {
                  ...decision,
                  verdict: "ask_user",
                  riskCategory: "unknown",
                  rationale:
                    "HackerAI could not verify the current authorization context automatically.",
                  source: "failure",
                  failureClass: "provider_error",
                  rolloutPhase: autoReviewRolloutPhase,
                };
                metadata.set(
                  "approvalStatus",
                  "auto_review_revalidation_unavailable",
                );
                phLogger.event("agent_auto_review_revalidation", {
                  userId,
                  rollout_phase: autoReviewRolloutPhase,
                  verdict: "ask_user",
                  risk_category: "unknown",
                  failure_class: "provider_error",
                  outcome: "require_user",
                  surface: reviewSurface,
                });
                triggerLogger.warn(
                  "[agent-long] Auto review authorization revalidation unavailable; requesting human approval",
                  {
                    event: "agent_auto_review_revalidation_unavailable",
                    service: "agent-long",
                    chat_id: chatId,
                    user_id: userId,
                    run_id: runId,
                    approval_id: approvalId,
                    error_name:
                      error instanceof Error ? error.name : "UnknownError",
                  },
                );
              } else {
                const authorizationError =
                  error instanceof AgentApprovalAuthorizationError
                    ? error
                    : null;
                metadata
                  .set("approvalStatus", "authorization_denied")
                  .set(
                    "approvalAuthorizationFailure",
                    authorizationError?.code ?? "revalidation_failed",
                  );
                triggerLogger.warn(
                  "[agent-long] post-review approval authorization denied",
                  {
                    chatId,
                    userId,
                    runId,
                    approvalId,
                    failure: authorizationError?.code ?? "revalidation_failed",
                    error_name:
                      error instanceof Error ? error.name : "UnknownError",
                  },
                );
                return {
                  approved: false,
                  approvalId,
                  reason: APPROVAL_AUTHORIZATION_DENIED_REASON,
                };
              }
            }
            if (autoReviewDecision?.verdict === "approve") {
              const currentSandboxIdentity = await resolveSandboxIdentity();
              if (currentSandboxIdentity !== sandboxIdentity) {
                metadata.set("approvalStatus", "sandbox_changed");
                return {
                  approved: false,
                  approvalId,
                  reason:
                    "The selected sandbox changed during automatic review. The operation was not run. Retry it in the current sandbox.",
                };
              }
              const currentContext = await readAutoReviewAuthorizationContext();
              if (
                currentContext.complete &&
                currentContext.text === authorizationContext.text
              ) {
                metadata
                  .set("approvalStatus", "auto_review_approved")
                  .set("approvalToolName", request.toolName)
                  .set("approvalOperation", request.operation);
                denialTracker.record("approve");
                completeAutoReviewLifecycle("approved");
                return {
                  approved: true,
                  approvalId,
                  sandboxIdentity,
                  approvalSource: "auto_review",
                };
              }
              const failureClass = currentContext.complete
                ? "missing_context"
                : "context_truncated";
              autoReviewDecision = {
                ...decision,
                verdict: "ask_user",
                riskCategory: "unknown",
                rationale: currentContext.complete
                  ? "A new message arrived during the review, so the user must decide."
                  : "HackerAI could not check for new messages, so the user must decide.",
                source: "failure",
                failureClass,
                rolloutPhase: autoReviewRolloutPhase,
              };
              phLogger.event("agent_auto_review_revalidation", {
                userId,
                rollout_phase: autoReviewRolloutPhase,
                verdict: "ask_user",
                risk_category: "unknown",
                failure_class: failureClass,
                outcome: "require_user",
                surface: reviewSurface,
              });
            }
          }
          // A reviewer denial means the action is not safe to approve
          // automatically. It never substitutes for the user's decision;
          // continue into the durable human approval flow below.
        }
      }

      if (!approvalSessionId) {
        completeAutoReviewLifecycle("dismissed");
        return {
          approved: false,
          approvalId,
          reason:
            "Approval session is unavailable. Please retry the Agent run.",
        };
      }

      const stoppedBeforeRequest =
        "The Agent run was stopped before approval was requested.";
      const inactive = inactiveDecision(approvalId, stoppedBeforeRequest);
      if (inactive) return inactive;

      if (!triggerSessions) {
        completeAutoReviewLifecycle("dismissed");
        metadata.set("approvalStatus", "sessions_unavailable");
        return {
          approved: false,
          approvalId,
          reason:
            "Approval sessions are unavailable. Please retry the Agent run.",
        };
      }

      // Retry the previous decided approval's identical guarded release before
      // claiming. If the slot still cannot be cleared, deny now: polling a slot
      // that only this requester can clear would wait out the whole deadline.
      if (unreleasedApprovalId !== undefined) {
        const staleApprovalId = unreleasedApprovalId;
        const released = await releaseApprovalSlot(staleApprovalId);
        if (released) unreleasedApprovalId = undefined;
        const stopped = inactiveDecision(approvalId, stoppedBeforeRequest);
        if (stopped) return stopped;
        if (!released) {
          completeAutoReviewLifecycle("dismissed");
          metadata.set("approvalStatus", "approval_slot_release_failed");
          triggerLogger.warn(
            "[agent-long] approval denied after slot release failed",
            {
              event: "agent_tool_approval_slot_release_failed",
              service: "agent-long",
              runId,
              source_run_id: source.runId,
              source_agent_id: source.agentId,
              approvalId,
              unreleased_approval_id: staleApprovalId,
              tool_call_id: request.toolCallId,
              tool_name: request.toolName,
              operation: request.operation,
            },
          );
          return {
            approved: false,
            approvalId,
            reason: APPROVAL_SLOT_RELEASE_FAILED_REASON,
          };
        }
      }

      // Claiming the shared approval slot may checkpoint for longer than the
      // free-run lease. Settle and release before that wait, not only before
      // waiting for the user's response.
      if (beforeSuspend) {
        try {
          await beforeSuspend();
        } catch (error) {
          metadata.set("approvalStatus", "pre_suspend_check_failed");
          triggerLogger.warn(
            "[agent-long] approval suspension preparation failed",
            {
              chatId,
              userId,
              runId,
              approvalId,
              error_name: error instanceof Error ? error.name : "UnknownError",
            },
          );
          onPostWaitAuthorizationDenied();
          return {
            approved: false,
            approvalId,
            reason: APPROVAL_AUTHORIZATION_DENIED_REASON,
          };
        }
      }

      if (!signal.aborted && onWaitSuspend) {
        waitLeaseSuspended = true;
        try {
          await onWaitSuspend();
        } catch {
          // Best-effort lease shortening must never abort an approval wait.
        }
      }

      // One absolute deadline per request; durable waits never restart it.
      const approvalDeadline = Date.now() + AGENT_APPROVAL_WAIT_TIMEOUT_MS;
      const slotClaim = await claimApprovalSlot(
        buildPendingApprovalRequest({
          approvalId,
          request,
          autoReview: autoReviewDecision,
          source,
          runPermissionMode,
        }),
        approvalDeadline,
      );
      approvalPendingMarked = slotClaim === "acquired";
      if (slotClaim === "expired") return expireApproval();
      if (!approvalPendingMarked) {
        completeAutoReviewLifecycle("dismissed");
        metadata.set("approvalStatus", "approval_slot_unavailable");
        return {
          approved: false,
          approvalId,
          reason:
            "The Agent approval request is no longer active. Retry the action if the run is still open.",
        };
      }
      // The claim can succeed after Stop or task cleanup began. The finally
      // block below compare-clears the slot.
      if (signal.aborted || approvalSessionWaits.isFinished()) {
        completeAutoReviewLifecycle("dismissed");
        metadata.set("approvalStatus", "aborted");
        return {
          approved: false,
          approvalId,
          reason: "The Agent run was stopped before approval was requested.",
        };
      }

      metadata
        .set("approvalStatus", "pending")
        .set("approvalId", approvalId)
        .set("approvalToolCallId", request.toolCallId)
        .set("approvalToolName", request.toolName)
        .set("approvalOperation", request.operation);
      await metadata.flush();

      completeAutoReviewLifecycle("needs_approval");

      if (autoReviewDecision?.rolloutPhase === "enforce") {
        const autoReview = buildAgentAutoReviewSummary(autoReviewDecision);
        writer.write({
          type: "data-agent-auto-review",
          data: {
            approvalId,
            toolCallId: request.toolCallId,
            autoReview,
          },
        } as ApprovalUiStreamPart);
      }

      writer.write({
        type: "tool-approval-request",
        toolCallId: request.toolCallId,
        approvalId,
      } as ApprovalUiStreamPart);
      observeHostApproval();

      triggerLogger.info("[agent-long] waiting for tool approval", {
        event: "agent_tool_approval_waiting",
        service: "agent-long",
        runId,
        source_run_id: source.runId,
        source_agent_id: source.agentId,
        approvalId,
        tool_call_id: request.toolCallId,
        tool_name: request.toolName,
        operation: request.operation,
      });

      const sessionInput = triggerSessions.open(approvalSessionId).in;
      const approvalInput = {
        wait: (options: { timeout: string }) =>
          sessionInput.wait<AgentToolApprovalInputRecord>(options),
        send: (record: unknown) => sessionInput.send(record),
      };
      let approvalWaitCounted = false;
      while (!signal.aborted) {
        const approvalWaitStartedAt = Date.now();
        activeRuntimeBudget.pause();
        let waitOutcome: AgentApprovalSessionWaitOutcome<AgentToolApprovalInputRecord>;
        try {
          waitOutcome = await waitForApprovalInput(
            approvalInput,
            signal,
            approvalDeadline,
          );
        } finally {
          activeRuntimeBudget.resume();
          onApprovalWait?.(
            Date.now() - approvalWaitStartedAt,
            !approvalWaitCounted,
          );
          approvalWaitCounted = true;
        }
        if (waitOutcome.status === "aborted") break;
        if (waitOutcome.status === "expired") return expireApproval();

        if (waitOutcome.status === "closed") {
          metadata.set("approvalStatus", "session_closed");
          return {
            approved: false,
            approvalId,
            reason: APPROVAL_SESSION_CLOSED_REASON,
          };
        }
        const next = waitOutcome;

        if (!isAgentToolApprovalInputRecord(next.output)) {
          if (
            isApprovalInputForRequest(
              next.output,
              approvalId,
              request.toolCallId,
            )
          ) {
            metadata.set("approvalStatus", "unsupported_protocol");
            onPostWaitAuthorizationDenied();
            return {
              approved: false,
              approvalId,
              reason: APPROVAL_PROTOCOL_DENIED_REASON,
            };
          }
          continue;
        }
        if (
          next.output.approvalId !== approvalId ||
          next.output.toolCallId !== request.toolCallId
        ) {
          continue;
        }

        metadata
          .set("approvalStatus", next.output.decision)
          .set("approvalResolvedAt", Date.now());
        observeHostApproval(
          next.output.decision === "approve" ? "approved" : "denied",
        );

        if (next.output.decision === "approve") {
          try {
            await revalidateAfterSuspend(next.output);
          } catch (error) {
            const authorizationError =
              error instanceof AgentApprovalAuthorizationError ? error : null;
            metadata
              .set("approvalStatus", "authorization_denied")
              .set(
                "approvalAuthorizationFailure",
                authorizationError?.code ?? "revalidation_failed",
              );
            triggerLogger.warn(
              "[agent-long] post-wait approval authorization denied",
              {
                chatId,
                userId,
                runId,
                approvalId,
                failure: authorizationError?.code ?? "revalidation_failed",
                error_name:
                  error instanceof Error ? error.name : "UnknownError",
              },
            );
            onPostWaitAuthorizationDenied();
            return {
              approved: false,
              approvalId,
              reason:
                authorizationError?.code === "unsupported_protocol"
                  ? APPROVAL_PROTOCOL_DENIED_REASON
                  : APPROVAL_AUTHORIZATION_DENIED_REASON,
            };
          }

          const currentSandboxIdentity = await resolveSandboxIdentity();
          if (currentSandboxIdentity !== sandboxIdentity) {
            metadata.set("approvalStatus", "sandbox_changed");
            triggerLogger.warn(
              "[agent-long] sandbox changed while approval was pending",
              {
                chatId,
                userId,
                runId,
                approvalId,
                requested_sandbox_identity: sandboxIdentity,
                current_sandbox_identity: currentSandboxIdentity,
              },
            );
            return {
              approved: false,
              approvalId,
              reason:
                "The selected sandbox changed while this approval was pending. The operation was not run. Retry it to approve in the current sandbox.",
            };
          }

          // Older clients can request reuse even for a mandatory host check.
          // The signed decision still authorizes only this action in that case.
          const approvedTargetGrant =
            !request.hostCommandGuard && next.output.grant === "target_prefix"
              ? deriveApprovedAgentTargetGrant(request, next.output)
              : null;
          if (approvedTargetGrant) {
            approvedTargetGrants.push({
              sandboxIdentity,
              workingDirectory,
              grant: approvedTargetGrant,
            });
            if (
              persistTargetGrant &&
              approvedTargetGrant.kind !== "terminal_interaction"
            ) {
              try {
                await persistTargetGrant(approvedTargetGrant, sandboxIdentity);
              } catch (error) {
                triggerLogger.warn(
                  "[agent-long] failed to persist approval grant",
                  {
                    chatId,
                    userId,
                    runId,
                    approvalId,
                    target_kind: approvedTargetGrant.kind,
                    error_name:
                      error instanceof Error ? error.name : "UnknownError",
                  },
                );
              }
            }
            metadata
              .set("approvalGrant", "target_prefix")
              .set("approvalTargetKind", approvedTargetGrant.kind);
          }
          triggerLogger.info("[agent-long] tool approval granted", {
            event: "agent_tool_approval_granted",
            service: "agent-long",
            runId,
            source_run_id: source.runId,
            source_agent_id: source.agentId,
            approvalId,
            tool_call_id: request.toolCallId,
            tool_name: request.toolName,
            operation: request.operation,
            requested_grant: next.output.grant,
            grant: approvedTargetGrant ? "target_prefix" : "full_access",
            target_kind: approvedTargetGrant?.kind,
          });
          if (autoReviewDecision) {
            phLogger.event("agent_auto_review_human_outcome", {
              userId,
              rollout_phase: autoReviewDecision.rolloutPhase,
              verdict: autoReviewDecision.verdict,
              risk_category: autoReviewDecision.riskCategory,
              failure_class: autoReviewDecision.failureClass ?? "none",
              outcome: "approve",
              override: autoReviewDecision.verdict === "deny",
              surface:
                getAgentToolApprovalPromptKind(request.operation) ?? "file",
            });
          }
          if (autoReviewDecision?.rolloutPhase === "enforce") {
            denialTracker.record("approve");
          }
          return { approved: true, approvalId, sandboxIdentity };
        }

        triggerLogger.info("[agent-long] tool approval denied", {
          event: "agent_tool_approval_denied",
          service: "agent-long",
          runId,
          source_run_id: source.runId,
          source_agent_id: source.agentId,
          approvalId,
          tool_call_id: request.toolCallId,
          tool_name: request.toolName,
          operation: request.operation,
        });
        if (autoReviewDecision) {
          phLogger.event("agent_auto_review_human_outcome", {
            userId,
            rollout_phase: autoReviewDecision.rolloutPhase,
            verdict: autoReviewDecision.verdict,
            risk_category: autoReviewDecision.riskCategory,
            failure_class: autoReviewDecision.failureClass ?? "none",
            outcome: "deny",
            override: autoReviewDecision.verdict === "approve",
            surface:
              getAgentToolApprovalPromptKind(request.operation) ?? "file",
          });
        }
        const humanDenialTrippedCircuitBreaker =
          autoReviewDecision?.rolloutPhase === "enforce" &&
          denialTracker.record("deny").tripped;
        if (humanDenialTrippedCircuitBreaker && autoReviewDecision) {
          metadata.set("approvalStatus", "auto_review_circuit_breaker");
          phLogger.event("agent_auto_review_circuit_breaker", {
            userId,
            rollout_phase: autoReviewDecision.rolloutPhase,
            verdict: autoReviewDecision.verdict,
            risk_category: autoReviewDecision.riskCategory,
            outcome: "require_user",
            surface:
              getAgentToolApprovalPromptKind(request.operation) ?? "file",
          });
          onAutoReviewCircuitBreaker();
        }
        return {
          approved: false,
          approvalId,
          reason: humanDenialTrippedCircuitBreaker
            ? `${buildDeniedApprovalReason(next.output.message)} The denial circuit breaker stopped further approval attempts in this run.`
            : buildDeniedApprovalReason(next.output.message),
        };
      }

      metadata.set("approvalStatus", "aborted");
      return {
        approved: false,
        approvalId,
        reason: "The Agent run was stopped before approval was received.",
      };
    } finally {
      // Stop, session close, an unreadable response or an error.
      observeHostApproval("cancelled");
      if (waitLeaseSuspended) {
        waitLeaseSuspended = false;
        onWaitResume?.();
      }
      completeAutoReviewLifecycle("dismissed");
      // The queued request starts only after these bounded release attempts.
      if (approvalPendingMarked) {
        const released = await releaseApprovalSlot(approvalId);
        if (!released) unreleasedApprovalId = approvalId;
      }
      releaseApproval();
    }
  };

  return async (request) => {
    const decision = await decide(request);
    // Stop or session closure during release must take effect before a tool
    // receives permission to start, including tools without their own signal.
    if (decision.approved) {
      return (
        inactiveDecision(
          decision.approvalId,
          "The Agent run was stopped before the operation could start.",
        ) ?? decision
      );
    }
    return decision;
  };
};

/**
 * Builds the run's tool approval requester and the requester for host commands
 * the guard flags. With Ask for approval or Approve for me they are the same
 * requester. With Full access only flagged host commands use the second one,
 * so other tools keep running without approval. It needs the run's approval
 * session; without one, flagged host commands are refused.
 */
export const buildAgentApprovalRequesters = (
  options: Parameters<typeof buildAgentToolApprovalRequester>[0],
): {
  requestToolApproval: AgentToolApprovalRequester | undefined;
  requestHostCommandApproval: AgentToolApprovalRequester | undefined;
} => {
  const requestToolApproval = buildAgentToolApprovalRequester(options);
  return {
    requestToolApproval,
    requestHostCommandApproval:
      requestToolApproval ??
      (options.approvalSessionId
        ? buildAgentToolApprovalRequester({
            ...options,
            agentPermissionMode: "ask_approval",
            runPermissionMode: options.agentPermissionMode,
          })
        : undefined),
  };
};
