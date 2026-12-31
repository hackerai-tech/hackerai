import { parseGoalCommand, goalResumeMessage } from "@/lib/goals/commands";
import { goalRequestErrorMessage } from "@/lib/goals/request-error";
import {
  useCallback,
  useRef,
  RefObject,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useAuth } from "@workos-inc/authkit-nextjs/components";

import { useMutation } from "convex/react";
import { getConvexSize, type Value } from "convex/values";
import { api } from "@/convex/_generated/api";
import {
  useGlobalStateCoreCompat,
  useSidebarActionsCompat,
  useSidebarSnapshotGetterCompat,
} from "../contexts/sidebar-selectors";
import { useCommittedRef, useLatestRef } from "@/app/hooks/useLatestRef";
import { useMutationAuthDiagnostic } from "@/app/hooks/useMutationAuthDiagnostic";
import {
  AGENT_STEER_CREATE_AUTH_DIAGNOSTIC,
  QUEUED_MESSAGE_STEER_AUTH_DIAGNOSTIC,
} from "@/lib/analytics/agent-follow-up-auth-diagnostics";
import {
  STREAM_CANCEL_WITH_SNAPSHOT_AUTH_DIAGNOSTIC,
  STREAM_CANCEL_WITHOUT_SNAPSHOT_AUTH_DIAGNOSTIC,
  STREAM_STOP_MARKER_AUTH_DIAGNOSTIC,
} from "@/lib/analytics/stream-cancel-auth-diagnostics";
import { cancelDesktopRunLocally } from "@/app/services/desktop-command-cancellation";
import { cancelAgentRunWithRetry } from "@/app/services/agent-run-cancellation";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import { shouldUseAgentLongForAgent } from "@/lib/chat/agent-routing";
import { accountMayRequireTerms } from "@/lib/legal/terms-acceptance";
import {
  isUnavailableLocalAttachment,
  QUEUED_LOCAL_ATTACHMENT_UNAVAILABLE,
} from "@/lib/chat/queued-message";
import {
  AGENT_REPLY_ENDPOINT,
  AGENT_RESUME_ENDPOINT,
} from "@/lib/api/agent-endpoints";
import {
  AgentReplyConflictError,
  type ActiveAgentUserWait,
} from "@/lib/chat/agent-user-wait";

import { getPendingAgentLongRunStart } from "@/lib/chat/agent-long-transport";
import {
  GoalSubmissionUnconfirmedError,
  isGoalWorkspaceSelectionRefusal,
  RetestReminderRefusedError,
  type AdmissionWording,
} from "@/lib/chat/goal-submission";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import {
  normalizeSelectedModelForSubscription,
  type ChatMessage,
  type ChatStatus,
  type LimitRescueRequest,
  type SelectedModel,
} from "@/types";
import { Id } from "@/convex/_generated/dataModel";
import {
  getMaxFileTokens,
  getMaxTokensForSubscription,
} from "@/lib/token-limits";
import { getInputTokenLimitStatus } from "@/lib/utils/client-token-validation";
import { toast } from "sonner";
import {
  isTodoSnapshotForCancellation,
  removeTodosBySourceMessages,
} from "@/lib/utils/todo-utils";
import { useDataStreamDispatch } from "@/app/components/DataStreamProvider";
import { getOnlineStatusSnapshot } from "@/app/hooks/useOnlineStatus";
import { AUTO_CONTINUE_PROMPT } from "@/app/hooks/useAutoContinue";
import { normalizeMessages } from "@/lib/utils/message-processor";
import {
  getAutoContinueChainAssistantIds,
  getMessagesUpToLastRealUser,
  findLastUserMessageIndex,
} from "@/lib/utils/message-utils";
import {
  createFileMessagePartFromUploadedFile,
  getMaxFilesLimitForMode,
} from "@/lib/utils/file-utils";
import { selectMinimalClientMessagesForRegenerate } from "@/lib/utils/local-attachment-messages";
import { isPastedTextAttachmentAvailableInMode } from "@/lib/utils/pasted-text-attachments";
import { sanitizeForConvexValue } from "@/lib/db/convex-value-sanitizer";
import { reconcileSidebarContentAfterRegeneration } from "@/lib/utils/sidebar-utils";
import { v4 as uuidv4 } from "uuid";
import { AGENT_STEER_MAX_TEXT_LENGTH } from "@/lib/chat/agent-steer";
import {
  rememberSteerSentHere,
  rememberStoppedRun,
} from "@/app/hooks/useUnreadSteerRequeue";
import {
  isAlternateSubmit,
  resolveFollowUpBehavior,
} from "@/lib/chat/follow-up-behavior";
import {
  captureAuthenticatedEvent,
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
} from "@/lib/analytics/client";
import {
  readClosedConvexClientAuthState,
  type ConvexClientAuthState,
} from "@/lib/analytics/file-auth-diagnostics";
import {
  readClosedConvexAuthProviderState,
  readConvexAuthProviderState,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";
import {
  CHAT_EDIT_SAVE_REJECTED_EVENT,
  projectChatEditSaveRejected,
  readChatEditSaveRequestId,
} from "@/lib/analytics/chat-persistence-check";
import {
  prepareAgentCancellationTelemetry,
  type AgentCancellationAction,
} from "@/lib/analytics/agent-cancellation";

type StopCompactor =
  typeof import("@/lib/chat/compaction/storage-compaction").compactMessageForStorage;

// A prepared retest request is not a goal, so the admission-aware sender
// gets this wording for failures that carry no server reason.
const RETEST_ADMISSION_WORDING: AdmissionWording = {
  busy: "Another request is starting in this task. Try again in a moment.",
  failed: "Nothing was sent. Try again.",
};
const RETEST_SEND_UNCONFIRMED =
  "The request may have been sent. Check this task before sending again.";
const RETEST_SEND_UNAVAILABLE =
  "This task cannot confirm a send right now. Nothing was sent.";

type StopSnapshot = {
  parts: ChatMessage["parts"];
  preparation?: "not_needed" | "measurement_failed";
  diagnostics?: {
    preparation_outcome: "compacted" | "unchanged" | "unavailable";
    before_size_bytes: number;
    after_size_bytes: number;
    part_count: number;
    pruned_count: number;
  };
};

/** One Stop or edit save's dispatch-time auth, bound to its analytics scope. */
type SaveAuthDispatch = {
  scope: symbol;
  mount: symbol;
  convexAuth: ConvexClientAuthState;
  providerState: ConvexAuthProviderState;
};

interface UseChatHandlersProps {
  goalState?: string;
  goalGeneration?: number;
  persistedTriggerRunId?: string;
  sendDisabledReason?: string;
  /**
   * Why the selected computer cannot run an Agent turn, even while the chat is
   * in Ask, where `sendDisabledReason` leaves it out.
   */
  agentComputerSendDisabledReason?: string;
  pendingUserWait?: ActiveAgentUserWait | null;
  chatId: string;
  messages: ChatMessage[];
  sendMessage: (
    message?: any,
    options?: { body?: any },
  ) => void | Promise<void>;
  /**
   * Resolves at admission rather than stream end: durable run admission for
   * goals, HTTP OK for Ask. Rejects on an account gate refusal.
   */
  sendAdmittedMessage?: (
    message: any,
    options?: {
      body?: any;
      /** Runs synchronously at admission, before the reply is read. */
      onAdmitted?: () => void;
    },
    kind?: "goal" | "ask",
    wording?: AdmissionWording,
  ) => Promise<void>;
  /**
   * Free Ask keeps the stored answer until its replacement is saved.
   * Rejects on a Terms refusal.
   */
  regenerateAdmitted?: (options: {
    body: Record<string, unknown> & { agentRunRequestId: string };
    /** Runs synchronously at HTTP admission, before the reply is read. */
    onAdmitted?: () => void;
  }) => Promise<"admitted" | "refused" | "settled">;
  sendQueuedMessage?: (
    id: string,
    body: Record<string, unknown>,
  ) => Promise<void>;
  stop: () => void;
  regenerate: (options?: { body?: any }) => void | Promise<void>;
  setMessages: (
    messages: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[]),
  ) => void;
  isExistingChat: boolean;
  isUserMessagePersisted?: (messageId: string) => boolean | Promise<boolean>;
  status: ChatStatus;
  isSummarizing?: boolean;
  isSendingNowRef: RefObject<boolean>;
  hasManuallyStoppedRef: RefObject<boolean>;
  activeTriggerRunRef?: RefObject<string | undefined>;
  resumeActiveRun?: () => void | Promise<void>;
  prepareAgentRecovery?: () => Promise<boolean | void>;
  getAgentRunRequestGeneration?: () => number;
  onAgentRunAlreadyFinished?: (
    runId: string | undefined,
    requestGeneration: number | undefined,
  ) => void;
  onStopCallback?: () => void;
  resetAutoContinueCount?: () => void;
  /** Tabbed Computer stays open when its Activity entry is deleted. */
  computerTabsEnabled?: boolean;
  /**
   * The caller's existing `useConvexAuth()` result. Stop save diagnostics read
   * it as closed state and never gate cancellation. Interactive Retry and
   * Edit check committed loading state before touching saved history.
   */
  convexClientAuth?: { isLoading: boolean; isAuthenticated: boolean };
}

const AUTH_LOADING_MESSAGE =
  "Your session is still loading. Please try again in a moment.";

/** Server bound for `deferredRegenerateAssistantIds` (exact chain IDs). */
const MAX_DEFERRED_REGENERATE_ASSISTANT_IDS = 256;
const STOP_SAVE_WAIT_MS = 5_000;

export type RetryOptions = {
  /** The one-shot return from checkout already consumed its resume flag. */
  source?: "extra_usage_resume";
  limitRescue?: LimitRescueRequest;
  /** Override the model for this retry, e.g. Auto for the daily allowance. */
  selectedModel?: SelectedModel;
};

const getConvexErrorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== "object" || !("data" in error)) {
    return undefined;
  }

  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== "object" || !("code" in data)) {
    return undefined;
  }

  const code = (data as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
};

export const useChatHandlers = ({
  chatId,
  messages,
  sendMessage,
  sendAdmittedMessage,
  regenerateAdmitted,
  sendQueuedMessage,
  stop,
  regenerate,
  setMessages,
  isExistingChat,
  isUserMessagePersisted,
  status,
  isSummarizing = false,
  isSendingNowRef,
  hasManuallyStoppedRef,
  activeTriggerRunRef,
  resumeActiveRun,
  prepareAgentRecovery,
  getAgentRunRequestGeneration,
  onAgentRunAlreadyFinished,
  onStopCallback,
  resetAutoContinueCount,
  sendDisabledReason,
  agentComputerSendDisabledReason,
  pendingUserWait,
  goalState,
  goalGeneration,
  persistedTriggerRunId,
  computerTabsEnabled = false,
  convexClientAuth,
}: UseChatHandlersProps) => {
  const { user } = useAuth();
  const mayRequireTerms = accountMayRequireTerms(user?.createdAt);
  const isSubmittingReplyRef = useRef(false);
  const { setIsAutoResuming } = useDataStreamDispatch();
  const sendDisabledReasonRef = useCommittedRef(sendDisabledReason);
  const stopInProgressRef = useRef<Promise<unknown> | undefined>(undefined);
  /**
   * The composer unlocks before a Stop is saved. A message that overtakes it
   * would reach the model with the stopped request still looking unanswered.
   * Bounded, because a Stop keeps retrying while the connection is down.
   */
  const waitForStopInProgress = async () => {
    if (!stopInProgressRef.current) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      stopInProgressRef.current,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_SAVE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  };
  const agentComputerSendDisabledReasonRef = useCommittedRef(
    agentComputerSendDisabledReason,
  );
  const {
    getInput,
    getUploadedFiles,
    chatMode,
    setChatMode,
    clearInput,
    clearUploadedFiles,
    todos,
    setTodos,
    subscription,
    queueMessage,
    messageQueue,
    removeQueuedMessage,
    queueBehavior,
    agentSteeringEnabled,
    editingQueuedMessageId,
    sandboxPreference,
    desktopEnvironmentId,
    agentPermissionMode,
    selectedModel,
  } = useGlobalStateCoreCompat();
  const { setSidebarContent, closeSidebar } = useSidebarActionsCompat();
  const getSidebarSnapshot = useSidebarSnapshotGetterCompat();
  const requestSelectedModel = normalizeSelectedModelForSubscription(
    selectedModel,
    subscription,
  );
  // MessageItem intentionally ignores callback identity in its memo comparator,
  // so a rendered Regenerate button can retain an older handler closure.
  // Request settings come from refs rather than handler closures, and the refs
  // update during the commit that applies a settings change. An action started
  // by an older callback or right after that commit reads the latest committed
  // values.
  const requestSelectedModelRef = useCommittedRef(requestSelectedModel);
  const chatModeRef = useCommittedRef(chatMode);
  const chatModeGenerationRef = useRef(0);
  useLayoutEffect(() => {
    chatModeGenerationRef.current += 1;
  }, [chatMode]);
  const messageQueueRef = useLatestRef(messageQueue);
  const sandboxPreferenceRef = useCommittedRef(sandboxPreference);
  const desktopEnvironmentIdRef = useCommittedRef(desktopEnvironmentId);
  const agentPermissionModeRef = useCommittedRef(agentPermissionMode);
  const subscriptionRef = useLatestRef(subscription);
  const goalGenerationRef = useLatestRef(goalGeneration);
  const goalStateRef = useLatestRef(goalState);
  const recoveryPendingRef = useRef(false);
  const retryPendingRef = useRef(false);
  // A Free Ask rerun leaves the old answer saved until the new one is, so an
  // edit made while the new one streams has to replace both.
  const answersBeingReplacedRef = useRef<{
    questionId?: string;
    ids: string[];
  }>({ ids: [] });
  const currentChatIdRef = useLatestRef(chatId);
  // Ends with each chat visit, so returning to a chat cannot revive an action
  // that started during an earlier visit. Ownership changes during the commit,
  // before any awaited work or later layout callback can observe the old chat.
  const chatVisitRef = useRef(0);
  const stopGenerationRef = useRef(0);
  useLayoutEffect(() => {
    currentChatIdRef.current = chatId;
    return () => {
      // Pending reply requests may resolve after this chat unmounts.
      currentChatIdRef.current = "";
      chatVisitRef.current += 1;
      // Leaving the chat also fences pending Stop and edit work, before an
      // action in the next chat can record the generation.
      stopGenerationRef.current += 1;
    };
  }, [chatId, currentChatIdRef]);
  // Committed Convex client auth and this hook's mount, for Stop and edit save
  // diagnostics only (see useMutationAuthDiagnostic).
  const committedConvexClientAuthRef = useCommittedRef(
    readClosedConvexClientAuthState(() => convexClientAuth),
  );
  const saveAuthMountRef = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    saveAuthMountRef.current = Symbol();
    return () => {
      saveAuthMountRef.current = null;
    };
  }, []);
  const beginSaveAuth = (): SaveAuthDispatch | null => {
    try {
      const mount = saveAuthMountRef.current;
      const scope = getPermittedAnalyticsScope();
      if (!mount || !scope) return null;
      return {
        mount,
        scope,
        convexAuth: committedConvexClientAuthRef.current,
        providerState: readClosedConvexAuthProviderState(
          readConvexAuthProviderState,
        ),
      };
    } catch {
      return null;
    }
  };
  /**
   * The v1 group for a rejection observed while the dispatch's mount and
   * analytics scope (owner and consent lifetime) are still current; otherwise
   * nothing, so the baseline event is unchanged.
   */
  const settleSaveAuth = (
    dispatch: SaveAuthDispatch | null,
  ): Record<string, string> | undefined => {
    try {
      if (
        !dispatch ||
        saveAuthMountRef.current !== dispatch.mount ||
        getPermittedAnalyticsScope() !== dispatch.scope
      )
        return undefined;
      return {
        save_auth_v1_request_convex_auth_state: dispatch.convexAuth,
        save_auth_v1_convex_auth_state: committedConvexClientAuthRef.current,
        save_auth_v1_request_provider_state: dispatch.providerState,
        save_auth_v1_provider_state: readClosedConvexAuthProviderState(
          readConvexAuthProviderState,
        ),
      };
    } catch {
      return undefined;
    }
  };
  /**
   * One event for the SDK's exact edit-save rejection, observed while its
   * dispatch's mount and analytics scope are still current.
   */
  const recordEditSaveRejected = (
    error: unknown,
    dispatch: SaveAuthDispatch | null,
  ) => {
    try {
      const requestId = readChatEditSaveRequestId(error);
      const group = requestId ? settleSaveAuth(dispatch) : undefined;
      if (!group) return;
      const raw: Record<string, unknown> = {
        chat_edit_save_rejected_version: 1,
        convex_request_id: requestId,
        request_convex_auth_state: group.save_auth_v1_request_convex_auth_state,
        convex_auth_state: group.save_auth_v1_convex_auth_state,
        request_provider_state: group.save_auth_v1_request_provider_state,
        provider_state: group.save_auth_v1_provider_state,
      };
      const properties = projectChatEditSaveRejected((key) => raw[key]);
      if (!properties) return;
      captureQueuedAuthenticatedEvent({
        event: CHAT_EDIT_SAVE_REJECTED_EVENT,
        dedupeKey: uuidv4(),
        properties,
      });
    } catch {
      // Diagnostic delivery cannot change an edit's outcome.
    }
  };
  const todosRef = useLatestRef(todos);
  const statusRef = useLatestRef(status);
  const isSummarizingRef = useCommittedRef(isSummarizing);
  const stopCompactorRef = useRef<StopCompactor | undefined>(undefined);
  const stopCompactorLoadingRef = useRef(false);
  useEffect(() => {
    if (
      (status !== "submitted" && status !== "streaming") ||
      stopCompactorRef.current ||
      stopCompactorLoadingRef.current
    )
      return;
    // Start the optional chunk while generating. Stop must never wait for its
    // network load, including Ask where stream cancellation owns backend Stop.
    stopCompactorLoadingRef.current = true;
    void import("@/lib/chat/compaction/storage-compaction")
      .then(({ compactMessageForStorage }) => {
        stopCompactorRef.current = compactMessageForStorage;
      })
      .catch(() => {})
      .finally(() => {
        stopCompactorLoadingRef.current = false;
      });
  }, [status]);
  const [sendNowReleaseVersion, setSendNowReleaseVersion] = useState(0);
  const getSidebarSnapshotRef = useLatestRef(getSidebarSnapshot);
  const computerTabsEnabledRef = useLatestRef(computerTabsEnabled);
  const [summarySteer, setSummarySteer] = useState<{
    chatId: string;
    messageId: string;
    options?: RetryOptions;
    retryAction?: ReplacementAction;
  } | null>(null);
  // The composer can submit before the server lists the follow-up in the timeline.
  const [submittedFollowUp, setSubmittedFollowUp] = useState<{
    chatId: string;
    id: string;
  } | null>(null);

  useEffect(() => {
    setSummarySteer(null);
    setSubmittedFollowUp(null);
  }, [chatId]);

  const isSendableUploadedFile = (
    file: ReturnType<typeof getUploadedFiles>[number],
  ) =>
    file.uploaded &&
    !file.uploading &&
    !file.error &&
    (file.storage === "local-desktop"
      ? !!file.localAttachmentId && !!file.localPath
      : !!file.fileId);

  const runChatAction = async (
    description: string,
    action: () => void | Promise<void>,
  ): Promise<void> => {
    try {
      await action();
    } catch (error) {
      console.error(`Failed to ${description}:`, error);
    }
  };

  const deleteLastAssistantMessage = useMutation(
    api.messages.deleteLastAssistantMessage,
  );
  const saveAssistantMessage = useMutation(api.messages.saveAssistantMessage);
  const regenerateWithNewContent = useMutation(
    api.messages.regenerateWithNewContent,
  );
  const cancelStreamMutation = useMutation(
    api.chatStreams.cancelStreamFromClient,
  );
  // One write either way; only a missing-identity report differs.
  const cancelStreamWithSnapshot = useMutationAuthDiagnostic(
    cancelStreamMutation,
    STREAM_CANCEL_WITH_SNAPSHOT_AUTH_DIAGNOSTIC,
  );
  const cancelStreamWithoutSnapshot = useMutationAuthDiagnostic(
    cancelStreamMutation,
    STREAM_CANCEL_WITHOUT_SNAPSHOT_AUTH_DIAGNOSTIC,
  );
  const markMessageUserStopped = useMutationAuthDiagnostic(
    useMutation(api.chatStreams.markMessageUserStopped),
    STREAM_STOP_MARKER_AUTH_DIAGNOSTIC,
  );
  /** Prepare storage-only parts without awaiting code needed by backend Stop. */
  const getStopSnapshot = (message: ChatMessage): StopSnapshot => {
    const parts = sanitizeForConvexValue(message.parts) as ChatMessage["parts"];
    try {
      const beforeSizeBytes = getConvexSize(parts as Value);
      if (beforeSizeBytes <= 850 * 1024)
        return { parts, preparation: "not_needed" };
      const diagnostics = {
        before_size_bytes: beforeSizeBytes,
        part_count: parts.length,
      };
      const compactor = stopCompactorRef.current;
      if (compactor) {
        try {
          const compacted = compactor(
            { ...message, parts },
            { estimateSizeBytes: (value) => getConvexSize(value as Value) },
          );
          const savedParts = sanitizeForConvexValue(
            compacted.message.parts,
          ) as ChatMessage["parts"];
          return {
            parts: savedParts,
            diagnostics: {
              ...diagnostics,
              preparation_outcome: compacted.compacted
                ? "compacted"
                : "unchanged",
              after_size_bytes: getConvexSize(savedParts as Value),
              pruned_count: compacted.prunedCount,
            },
          };
        } catch {
          // Keep the existing guarded save if optional preparation fails.
        }
      }
      return {
        parts,
        diagnostics: {
          ...diagnostics,
          preparation_outcome: "unavailable",
          after_size_bytes: beforeSizeBytes,
          pruned_count: 0,
        },
      };
    } catch {
      // Preserve valid sanitized values and the server's document guard.
      return { parts, preparation: "measurement_failed" };
    }
  };

  // A persisted active run takes precedence over the current UI mode. This
  // matters while restoring an approval before mode initialization completes.
  const shouldCancelTriggerRun = () =>
    Boolean(activeTriggerRunRef?.current) ||
    shouldUseAgentLongForAgent({
      mode: chatModeRef.current,
      subscription: subscriptionRef.current,
      isTauri: isTauriEnvironment(),
    });

  type AgentCancellationResult =
    | { outcome: "not_applicable" | "canceled" }
    | {
        outcome: "stale_run";
        expectedTriggerRunId?: string;
        activeTriggerRunId?: string | null;
      };

  const cancelTriggerRun = async (
    action: AgentCancellationAction,
    beforeCancel?: Promise<unknown>,
  ): Promise<AgentCancellationResult> => {
    const startTelemetry = prepareAgentCancellationTelemetry(chatId, action);
    const pendingStart = getPendingAgentLongRunStart(chatId);
    if (!pendingStart && !shouldCancelTriggerRun()) {
      await beforeCancel;
      return { outcome: "not_applicable" };
    }
    // Capture the target before awaiting: a later run or navigation must not
    // change which task this Stop is allowed to cancel.
    const currentRunId = activeTriggerRunRef?.current;
    const stopLocalRun = (runId: string) => {
      void cancelDesktopRunLocally(chatId, runId).catch((error) => {
        console.error("Failed to stop local commands:", error);
        toast.error("Could not stop the local command. Please try Stop again.");
      });
    };
    // Do not wait for an HTTP request or stream teardown before local IPC.
    // A pending start owns a different run; never cancel the previous one.
    if (!pendingStart && currentRunId) stopLocalRun(currentRunId);
    let startFailure: unknown;
    const [startedRun] = await Promise.all([
      pendingStart?.then(
        (run) => {
          const runId = run?.runId ?? currentRunId;
          if (runId) stopLocalRun(runId);
          return run;
        },
        (error: unknown) => {
          startFailure = error;
          if (currentRunId) stopLocalRun(currentRunId);
          return undefined;
        },
      ),
      beforeCancel,
    ]);
    const expectedTriggerRunId = startedRun?.runId ?? currentRunId;
    // Cancel a captured existing run even if the new start failed. Without an
    // exact handle, never send a broad cancellation that could hit a later run.
    if (!expectedTriggerRunId) {
      if (startFailure) throw startFailure;
      return { outcome: "not_applicable" };
    }
    const settleTelemetry = startTelemetry(expectedTriggerRunId);
    let retryToast: string | number | undefined;
    const result = await cancelAgentRunWithRetry(
      chatId,
      expectedTriggerRunId,
      () => {
        retryToast = toast.info("Stop is waiting for a connection", {
          description:
            "Your cancellation will retry automatically. Keep the app open.",
          duration: Infinity,
        });
      },
    )
      .then(
        (result) => {
          settleTelemetry(
            result.outcome === "canceled" ? "accepted" : result.outcome,
          );
          return result;
        },
        (error: unknown) => {
          settleTelemetry("error", error);
          throw error;
        },
      )
      .finally(() => {
        if (retryToast !== undefined) toast.dismiss(retryToast);
      });
    if (result.outcome === "stale_run") return result;
    // A lost start response can still hide a newly created durable task. Keep
    // that uncertainty visible and prevent steering from starting another run.
    if (startFailure) throw startFailure;
    return { outcome: "canceled" };
  };

  const recoverStaleAgentRun = async (
    result: Extract<AgentCancellationResult, { outcome: "stale_run" }>,
    requestGeneration?: number,
  ): Promise<void> => {
    hasManuallyStoppedRef.current = false;
    if (activeTriggerRunRef && result.activeTriggerRunId !== undefined) {
      activeTriggerRunRef.current = result.activeTriggerRunId ?? undefined;
    }

    const hasNoActiveRun = result.activeTriggerRunId === null;

    captureAuthenticatedEvent("agent_cancel_stale_recovery_started", {
      chat_id: chatId,
      expected_trigger_run_id: result.expectedTriggerRunId,
      active_trigger_run_id: result.activeTriggerRunId,
      recovery_action: hasNoActiveRun
        ? "no_active_run"
        : resumeActiveRun
          ? "resume_stream"
          : "persisted_state",
      cancellation_applied: false,
    });

    if (hasNoActiveRun) {
      setIsAutoResuming(false);
      // The user's intent is already satisfied. Treat this completion race as
      // a silent, successful reconciliation instead of surfacing internal run
      // lifecycle state or asking them to repeat an action that cannot help.
      onAgentRunAlreadyFinished?.(
        result.expectedTriggerRunId,
        requestGeneration,
      );
      return;
    }

    toast.info("Agent run changed", {
      description: "Reconnecting to the current run instead of cancelling it.",
    });

    if (!resumeActiveRun) {
      setIsAutoResuming(false);
      return;
    }

    setIsAutoResuming(true);
    try {
      await resumeActiveRun();
    } catch (error) {
      setIsAutoResuming(false);
      console.error("Failed to resume the current Agent run:", error);
      toast.error("Could not reconnect to the current Agent run.");
    }
  };

  /**
   * Helper to stop an active stream, normalize messages, and persist state.
   * Returns the normalized messages array.
   * Should be called before any message management operation during streaming.
   */
  const stopActiveStream = async (options?: {
    skipSave?: boolean;
    requireCancelSuccess?: boolean;
    requireSaveSuccess?: boolean;
  }): Promise<boolean> => {
    // Stop the stream immediately (client-side abort)
    stop();

    // Early return if no messages to process
    if (messages.length === 0) return false;

    // Normalize messages to mark incomplete tools as interrupted/completed
    const { messages: normalizedMessages, hasChanges } = normalizeMessages(
      messages,
      { userInitiatedAbort: true },
    );

    const stopTime = Date.now();
    const normalizedLastMessage =
      normalizedMessages[normalizedMessages.length - 1];
    const generationStartedAt =
      typeof normalizedLastMessage?.metadata?.generationStartedAt === "number"
        ? normalizedLastMessage.metadata.generationStartedAt
        : undefined;
    const generationTimeMs =
      generationStartedAt !== undefined
        ? Math.max(0, stopTime - generationStartedAt)
        : undefined;
    const stoppedMessages =
      normalizedLastMessage?.role === "assistant" &&
      generationTimeMs !== undefined
        ? [
            ...normalizedMessages.slice(0, -1),
            {
              ...normalizedLastMessage,
              metadata: {
                ...normalizedLastMessage.metadata,
                mode:
                  normalizedLastMessage.metadata?.mode ?? chatModeRef.current,
                generationStartedAt,
                generationTimeMs,
              },
            },
          ]
        : normalizedMessages;

    // Update local state if changes were made
    if (hasChanges || stoppedMessages !== normalizedMessages) {
      setMessages(stoppedMessages);
    }

    const lastMessage = stoppedMessages[stoppedMessages.length - 1];
    const snapshot =
      !options?.skipSave && lastMessage?.role === "assistant"
        ? getStopSnapshot(lastMessage)
        : undefined;
    let snapshotDedupeKey: string | undefined;
    /** SDK acknowledgment can deduplicate; it does not prove these exact parts were inserted. */
    const recordSaveOutcome = (
      outcome: "acknowledged" | "rejected",
      error?: unknown,
      saveAuth: SaveAuthDispatch | null = null,
    ) => {
      if (!snapshot || (outcome === "acknowledged" && !snapshot.diagnostics))
        return;
      try {
        snapshotDedupeKey ??= uuidv4();
        const build = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
        const requestId =
          outcome === "rejected" && error instanceof Error
            ? error.message
                .slice(0, 512)
                .match(
                  /^\[CONVEX M\(messages:saveAssistantMessage\)\] \[Request ID: ([a-f0-9]{16})\]/,
                )?.[1]
            : undefined;
        const saveAuthGroup = requestId ? settleSaveAuth(saveAuth) : undefined;
        // One event per oversized or rejected Stop attempt. SDK acknowledgment may be an
        // idempotent no-op; it does not prove these exact parts were inserted.
        captureQueuedAuthenticatedEvent({
          event: "chat_stop_snapshot_save_outcome",
          dedupeKey: snapshotDedupeKey,
          properties: {
            diagnostic_version: 1,
            ...(snapshot.diagnostics ?? {
              preparation_outcome: snapshot.preparation,
            }),
            save_outcome: outcome,
            ...(outcome === "rejected" && {
              save_error_code:
                getConvexErrorCode(error) === "MESSAGE_TOO_LARGE"
                  ? "message_too_large"
                  : "other",
              ...(requestId && { convex_request_id: requestId }),
              ...saveAuthGroup,
            }),
            frontend_build_commit:
              build && /^[a-f0-9]{40}$/i.test(build)
                ? build.toLowerCase()
                : "unknown",
          },
        });
      } catch {
        // Diagnostic delivery cannot change a save or cancellation outcome.
      }
    };
    // Preserve insert-before-cancel ordering: the backend's abort save can be
    // update-only and needs the client snapshot to exist before it patches it.
    const saveAuth = snapshot ? beginSaveAuth() : null;
    const savePromise =
      snapshot !== undefined && lastMessage?.role === "assistant"
        ? saveAssistantMessage({
            id: lastMessage.id,
            chatId,
            role: lastMessage.role,
            parts: snapshot.parts,
            mode: lastMessage.metadata?.mode ?? chatModeRef.current,
            generationStartedAt,
            generationTimeMs,
          })
            .then((value) => {
              recordSaveOutcome("acknowledged");
              return value;
            })
            .catch((error) => {
              recordSaveOutcome("rejected", error, saveAuth);
              console.error("Failed to save message on stop:", error);
              if (options?.requireSaveSuccess) throw error;
            })
        : Promise.resolve();
    const cancelStream = snapshot
      ? cancelStreamWithSnapshot
      : cancelStreamWithoutSnapshot;
    const cancelPromise = cancelStream({
      chatId,
      skipSave: options?.skipSave || undefined,
      // Omit the entire malformed snapshot, preserving the stored plan. A
      // filtered subset or an invented empty list would overwrite progress.
      ...(isTodoSnapshotForCancellation(todos) ? { todos } : {}),
    });
    const [wasRunning] = await Promise.all([
      options?.requireCancelSuccess
        ? cancelPromise
        : cancelPromise.catch((error) => {
            console.error("Failed to cancel stream:", error);
          }),
      savePromise,
    ]);

    return wasRunning === true;
  };

  const stopActiveRunForReplacement = async (
    action: "regenerate" | "retry" | "edit",
    ownsChat: () => boolean,
  ): Promise<boolean> => {
    const requestGeneration = getAgentRunRequestGeneration?.();
    const [triggerCancelResult, streamStopResult] = await Promise.allSettled([
      cancelTriggerRun(action),
      stopActiveStream({ skipSave: true }),
    ]);

    if (triggerCancelResult.status === "rejected") {
      console.error(
        "Failed to cancel trigger.dev run before replacement:",
        triggerCancelResult.reason,
      );
      toast.error("Could not restart the Agent run. Please try again.");
      throw triggerCancelResult.reason;
    }
    if (streamStopResult.status === "rejected") {
      throw streamStopResult.reason;
    }
    if (triggerCancelResult.value.outcome === "stale_run") {
      // Reconnecting belongs to the chat visit that requested the replacement.
      if (ownsChat())
        await recoverStaleAgentRun(
          triggerCancelResult.value,
          requestGeneration,
        );
      return false;
    }
    return true;
  };

  // One write either way; only a missing-identity report differs by origin.
  const createAgentSteer = useMutation(api.agentSteers.create);
  const steerFromComposer = useMutationAuthDiagnostic(
    createAgentSteer,
    AGENT_STEER_CREATE_AUTH_DIAGNOSTIC,
  );
  const steerFromQueue = useMutationAuthDiagnostic(
    createAgentSteer,
    QUEUED_MESSAGE_STEER_AUTH_DIAGNOSTIC,
  );
  /**
   * Send text into the running Agent's next step. Returns the steer's ID, or
   * undefined when it could not steer (no Trigger run yet or any more, too
   * long, or the store refused it) and the caller should queue it instead.
   */
  const steerActiveRun = async (
    text: string,
    sentAt = Date.now(),
    /** A queued message leaving the queue with this steer. */
    queuedId?: string,
    requireQueued = false,
  ): Promise<string | undefined> => {
    const trimmed = text.trim();
    if (
      !agentSteeringEnabled ||
      chatModeRef.current !== "agent" ||
      !activeTriggerRunRef?.current ||
      !trimmed ||
      trimmed.length > AGENT_STEER_MAX_TEXT_LENGTH
    )
      return undefined;
    const id = uuidv4();
    // Before the write: the run can end and recovery start while it is pending.
    rememberSteerSentHere(id);
    try {
      const steer = queuedId ? steerFromQueue : steerFromComposer;
      const outcome = await steer({
        chatId,
        id,
        text: trimmed,
        sentAt,
        ...(queuedId ? { queuedId } : {}),
        ...(requireQueued ? { requireQueued: true } : {}),
        // Kept with the steer in case it returns to the queue unread.
        settings: {
          agentPermissionMode: agentPermissionModeRef.current,
          sandboxPreference: sandboxPreferenceRef.current,
          ...(requestSelectedModelRef.current
            ? { selectedModel: requestSelectedModelRef.current }
            : {}),
        },
      });
      return outcome === "pending" ? id : undefined;
    } catch (error) {
      console.warn("Could not steer the Agent run; queueing instead", error);
      return undefined;
    }
  };

  const stopActiveRunForSteer = async (
    action: "stop_and_send" | "send_now",
  ): Promise<boolean> => {
    const requestGeneration = getAgentRunRequestGeneration?.();
    if (activeTriggerRunRef?.current)
      rememberStoppedRun(activeTriggerRunRef.current);
    // Persist the latest message and todo snapshot before canceling the Trigger
    // run. The next run reads the persisted todo snapshot.
    // Capture a pending start now, before the todo save can outlive its response.
    const cancelResult = await cancelTriggerRun(
      action,
      stopActiveStream({ requireCancelSuccess: true }),
    );
    if (cancelResult.outcome === "stale_run") {
      await recoverStaleAgentRun(cancelResult, requestGeneration);
      return false;
    }
    return true;
  };

  const hasActiveRunToReplace = () =>
    status === "streaming" ||
    status === "submitted" ||
    Boolean(activeTriggerRunRef?.current);

  const controlSavedGoal = async (
    action: "pause" | "stop" | "clear",
  ): Promise<{
    state: string;
    stoppedRun: boolean;
    stopGeneration: number;
  }> => {
    let controlGeneration = stopGenerationRef.current;
    const savedResponse = await fetch(
      `/api/agent-goal?chatId=${encodeURIComponent(chatId)}`,
      { cache: "no-store" },
    );
    const saved = await savedResponse.json();
    if (
      !savedResponse.ok ||
      !saved.goal ||
      !Number.isInteger(saved.goal.generation)
    )
      throw new Error(saved.message ?? "No saved goal in this chat.");
    if (
      currentChatIdRef.current !== chatId ||
      stopGenerationRef.current !== controlGeneration
    )
      throw new Error("The task changed. Your draft is saved.");
    if (
      goalGenerationRef.current !== undefined &&
      saved.goal.generation !== goalGenerationRef.current
    )
      throw new Error("The goal changed. Reload before changing it.");
    const stoppedRun = Boolean(saved.goal.activeRunId);
    if (stoppedRun) {
      if (
        activeTriggerRunRef &&
        persistedTriggerRunId === saved.goal.activeRunId
      )
        activeTriggerRunRef.current = persistedTriggerRunId;
      if (activeTriggerRunRef?.current !== saved.goal.activeRunId)
        throw new Error(
          "The goal run changed. Reload before changing the goal.",
        );
      // Use the same normalization, persistence, and cancellation path as Stop.
      // A later explicit Stop or navigation must still defeat this control.
      const stopping = handleStop({
        requireSavedResponse: true,
        expectedTriggerRunId: saved.goal.activeRunId,
      });
      if (!(await stopping))
        throw new Error(
          "Could not stop and save the current run. Your draft is saved.",
        );
      controlGeneration = stopGenerationRef.current;
    }
    if (
      currentChatIdRef.current !== chatId ||
      stopGenerationRef.current !== controlGeneration
    )
      throw new Error("The task changed. Your draft is saved.");
    const response = await fetch("/api/agent-goal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chatId,
        action,
        generation: saved.goal.generation,
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message ?? "Goal control failed");
    if (
      currentChatIdRef.current !== chatId ||
      stopGenerationRef.current !== controlGeneration
    )
      throw new Error("The task changed. Your draft is saved.");
    return { state: data.state, stoppedRun, stopGeneration: controlGeneration };
  };

  const handleSubmit = async (
    e: React.FormEvent,
    inputOverride?: string,
    structuredReply = false,
    /**
     * A standalone Agent turn, such as a prepared retest request: the text is
     * never read as a goal command and never resumes a waiting goal.
     */
    standalone = false,
  ): Promise<boolean> => {
    e.preventDefault();
    // Completing a durable wait does not require this computer. Keep the
    // original guard for queued sends, edits, retries and every other action.
    if (sendDisabledReasonRef.current && !pendingUserWait) return false;
    let stopGeneration = stopGenerationRef.current;
    const submitVisit = chatVisitRef.current;
    // Steering or stopping a run can outlast this visit. The composer that
    // still holds the message is then gone, so nothing else shows it is unsent.
    const leftBeforeSending = () => {
      if (chatVisitRef.current === submitVisit) return false;
      toast.info("Your message was not sent", {
        description:
          "You left the task before it could be sent. Your draft is saved there.",
      });
      return true;
    };
    let stoppedGoalForMessage = false;
    const wasSummarizing = isSummarizingRef.current;

    // Read the prompt only when the user submits. Keeping the live composer
    // value out of this hook prevents each keystroke from rerendering Chat.
    const submittedInput = getInput();
    const uploadedFiles = getUploadedFiles();
    const input = inputOverride ?? submittedInput;
    let goalCommand;
    let resumeMessage: string | undefined;
    let goalSettings: Record<string, unknown> = {};
    if (!pendingUserWait && !structuredReply && !standalone) {
      try {
        goalCommand = parseGoalCommand(input);
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Invalid goal command",
        );
        return false;
      }
    }
    // A reply to a request for help continues that goal; an explicitly paused
    // goal remains paused. The saved state is checked again before admission.
    const resumeOnReply =
      !standalone &&
      !pendingUserWait &&
      !goalCommand &&
      isExistingChat &&
      shouldUseAgentLongForAgent({
        mode: chatModeRef.current,
        isTauri: isTauriEnvironment(),
      }) &&
      subscription !== "free" &&
      (goalState === "needs_input" || goalState === "blocked") &&
      (!!input.trim() || uploadedFiles.some(isSendableUploadedFile));
    if (resumeOnReply) goalCommand = { action: "resume" as const };
    if (goalCommand) {
      if (["status", "pause", "stop", "clear"].includes(goalCommand.action)) {
        // New chats have no persisted owner record to reconcile yet.
        if (!isExistingChat) {
          toast.info(
            "No goal in this chat. Use /goal followed by an objective.",
          );
          clearInput();
          return true;
        }
        try {
          const data =
            goalCommand.action === "status"
              ? await (async () => {
                  const response = await fetch(
                    `/api/agent-goal?chatId=${encodeURIComponent(chatId)}`,
                    { cache: "no-store" },
                  );
                  const result = await response.json();
                  if (!response.ok)
                    throw new Error(result.message ?? "Goal control failed");
                  return result;
                })()
              : await controlSavedGoal(
                  goalCommand.action as "pause" | "stop" | "clear",
                );
          toast.info(
            data.goal
              ? `Goal: ${data.goal.state.replaceAll("_", " ")}`
              : data.state
                ? `Goal ${data.state}`
                : "No goal in this chat. Use /goal followed by an objective.",
          );
          if (getInput() === submittedInput) clearInput();
          return true;
        } catch (error) {
          toast.error(
            goalRequestErrorMessage(
              error,
              "Goal control failed. Your draft is saved. Check your connection and try again.",
            ),
          );
          return false;
        }
      }
      if (chatModeRef.current !== "agent" || subscription === "free") {
        toast.error("Use Agent mode on a paid plan to start or resume a goal.");
        return false;
      }
      if (
        status !== "ready" ||
        activeTriggerRunRef?.current ||
        (resumeOnReply && persistedTriggerRunId) ||
        (messageQueue.length > 0 &&
          !resumeOnReply &&
          !(
            goalCommand.action === "resume" &&
            (goalState === "blocked" || goalState === "needs_input")
          ))
      ) {
        toast.info(
          "Wait for this chat’s current work and queued messages to settle before starting or resuming a goal.",
        );
        return false;
      }
      if (goalCommand.action === "resume") {
        try {
          const r = await fetch(
            `/api/agent-goal?chatId=${encodeURIComponent(chatId)}`,
            { cache: "no-store" },
          );
          const data = await r.json();
          if (!r.ok || !data.goal)
            throw new Error(data.message ?? "No saved goal in this chat.");
          if (resumeOnReply && data.enabled !== true) {
            // Turning off goal access must not prevent ordinary chat replies.
            goalCommand = null;
          } else {
            if (resumeOnReply) {
              if (
                data.goal.activeRunId ||
                data.goal.state !== goalState ||
                goalGeneration === undefined ||
                data.goal.generation !== goalGeneration
              )
                throw new Error(
                  "The goal changed. Your reply is saved. Review its status before sending again.",
                );
              if (
                data.goal.permissionMode !== agentPermissionModeRef.current ||
                data.goal.sandboxPreference !== sandboxPreferenceRef.current
              )
                throw new Error(
                  "Restore the goal's sandbox and permissions before replying to continue it, or clear the goal to start separate work.",
                );
              goalCommand = {
                action: "resume",
                expectedGeneration: data.goal.generation,
                resumeOnReply: true,
              };
              // The worker reloads the goal; the actual reply is not a blanket approval.
              resumeMessage = input.trim() || undefined;
            } else {
              resumeMessage = goalResumeMessage(data.goal, goalCommand.input);
              goalCommand = {
                ...goalCommand,
                expectedGeneration: data.goal.generation,
              };
            }
            goalSettings = {
              sandboxPreference: data.goal.sandboxPreference,
              agentPermissionMode: data.goal.permissionMode,
              selectedModel: data.goal.selectedModel,
            };
          }
        } catch (error) {
          toast.error(
            error instanceof Error ? error.message : "Goal could not resume",
          );
          return false;
        }
      }
    }
    const clearSubmittedDraft = () => {
      // Structured answers own a separate request-scoped draft in the panel.
      if (structuredReply) return;
      const currentFiles = getUploadedFiles();
      if (
        currentChatIdRef.current === chatId &&
        getInput() === submittedInput &&
        (currentFiles === uploadedFiles ||
          (currentFiles.length === 0 && uploadedFiles.length === 0))
      ) {
        clearInput();
        clearUploadedFiles();
      }
    };

    // The visible composer normally blocks this path while offline. Check the
    // browser snapshot again here so a connectivity race cannot clear a draft.
    if (!getOnlineStatusSnapshot()) {
      toast.info("You're offline", {
        description: "Your draft is saved. Reconnect before sending.",
      });
      return false;
    }

    setIsAutoResuming(false);

    if (!pendingUserWait && stopInProgressRef.current) {
      // Before the release below, so the queue cannot send first.
      await waitForStopInProgress();
      if (
        currentChatIdRef.current !== chatId ||
        stopGenerationRef.current !== stopGeneration
      )
        return false;
    }

    // A failed wait reply must not restart work held by an earlier Stop.
    if (!pendingUserWait) hasManuallyStoppedRef.current = false;
    resetAutoContinueCount?.();

    // Prevent submission if files are still uploading
    if (uploadedFiles.some((file) => file.uploading || file.error)) {
      return false;
    }
    const startingChatMode = chatModeRef.current;
    const currentChatMode = standalone ? "agent" : startingChatMode;
    const hasUnavailableLocalFiles = uploadedFiles.some(
      isUnavailableLocalAttachment,
    );
    if (hasUnavailableLocalFiles) {
      toast.error("Local attachment is unavailable", {
        description:
          "Open this draft on the Desktop device where the file was created, or remove the attachment before sending.",
      });
      return false;
    }
    const hasUnavailablePastedText = uploadedFiles.some(
      (file) => !isPastedTextAttachmentAvailableInMode(file, currentChatMode),
    );
    if (hasUnavailablePastedText) {
      toast.error("Pasted text is unavailable in Ask", {
        description:
          "Switch to Agent mode, show it in the text field, or remove the attachment.",
      });
      return false;
    }
    // Allow submission if there's text input or uploaded files
    const hasValidFiles = uploadedFiles.some(isSendableUploadedFile);
    if (!input.trim() && !hasValidFiles) {
      return false;
    }

    if (pendingUserWait) {
      if (isSubmittingReplyRef.current) return false;
      if (uploadedFiles.length > 0) {
        toast.info("Replies are text only for now", {
          description:
            "Remove attachments before replying to the paused Agent.",
        });
        return false;
      }
      const replyText = input.trim();
      if (!replyText) return false;
      isSubmittingReplyRef.current = true;
      try {
        const body = JSON.stringify({
          chatId,
          runId: pendingUserWait.runId,
          toolCallId: pendingUserWait.toolCallId,
          waitWasPublished: pendingUserWait.published,
          text: replyText,
        });
        let response: Response | undefined;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          response = await fetch(AGENT_REPLY_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          });
          if (response.status !== 425 || attempt === 3) break;
          await new Promise((resolve) =>
            setTimeout(resolve, 250 * (attempt + 1)),
          );
        }
        if (!response) return false;
        if (!response.ok) {
          let replyConflict = false;
          if (response.status === 409) {
            try {
              replyConflict =
                (await response.json()).error === "reply_conflict";
            } catch {
              // Older routes and ended waits return a plain-text error.
            }
          }
          toast.error("Could not send your reply", {
            description: replyConflict
              ? "An earlier answer is already being delivered. Retry that same answer, or stop the Agent before sending a different one."
              : response.status === 409
                ? "This wait has ended. Reconnect the chat before sending again."
                : response.status === 425
                  ? "The Agent is still preparing to wait. Your draft is saved; try again shortly."
                  : "Your draft is saved. Retry the same reply.",
          });
          if (replyConflict && structuredReply)
            throw new AgentReplyConflictError();
          return false;
        }
        if (
          currentChatIdRef.current === chatId &&
          stopGenerationRef.current === stopGeneration
        ) {
          hasManuallyStoppedRef.current = false;
        }
        clearSubmittedDraft();
        return true;
      } catch (error) {
        if (error instanceof AgentReplyConflictError) throw error;
        toast.error("Could not send your reply", {
          description: "Your draft is saved. Retry the same reply.",
        });
        return false;
      } finally {
        isSubmittingReplyRef.current = false;
      }
    }

    const maxFilesLimit = getMaxFilesLimitForMode(chatMode);
    if (uploadedFiles.length > maxFilesLimit) {
      toast.error("Cannot send files in this mode", {
        description: `Maximum ${maxFilesLimit} files allowed. Please remove some files or switch modes.`,
      });
      return false;
    }

    const hasLocalDesktopFiles = uploadedFiles.some(
      (file) => file.storage === "local-desktop",
    );
    if (
      hasLocalDesktopFiles &&
      (!isAgentMode(currentChatMode) ||
        !(
          sandboxPreferenceRef.current === "desktop" ||
          (desktopEnvironmentIdRef.current !== undefined &&
            sandboxPreferenceRef.current ===
              `desktop-environment:${desktopEnvironmentIdRef.current}`)
        ))
    ) {
      toast.error("Local attachments require desktop Agent mode", {
        description:
          "Switch back to Agent mode with the desktop sandbox or reattach the file for upload.",
      });
      return false;
    }

    // Check token limit before sending based on user plan
    const maxTokens = getMaxTokensForSubscription(subscription, {
      mode: currentChatMode,
    });

    // Additional validation for Ask mode: ensure files don't exceed Ask mode token limits
    // This prevents uploading files in Agent mode then switching to Ask mode to send them
    if (currentChatMode === "ask" && uploadedFiles.length > 0) {
      const fileTokens = uploadedFiles.reduce(
        (total, file) => total + (file.tokens || 0),
        0,
      );
      const maxFileTokens = getMaxFileTokens(subscription);
      if (fileTokens > maxFileTokens) {
        toast.error("Cannot send files in Ask mode", {
          description: `Files exceed Ask mode token limit (${fileTokens.toLocaleString()}/${maxFileTokens.toLocaleString()} tokens). Tip: Switch to Agent mode or remove large files.`,
        });
        return false;
      }
    }

    const outgoingText =
      goalCommand?.action === "start"
        ? goalCommand.objective
        : (resumeMessage ?? (input.trim() || undefined));
    const tokenLimitStatus = await getInputTokenLimitStatus(
      outgoingText ?? "",
      uploadedFiles,
      maxTokens,
    );
    if (tokenLimitStatus.exceedsLimit) {
      const hasFiles = uploadedFiles.length > 0;
      const planText = subscription !== "free" ? "" : " (Free plan limit)";
      toast.error("Message is too long", {
        description: `Your message is too large (${tokenLimitStatus.tokenCount.toLocaleString()} tokens). Please make it shorter${hasFiles ? " or remove some files" : ""}${planText}.`,
      });
      return false;
    }
    if (
      sendDisabledReasonRef.current ||
      currentChatIdRef.current !== chatId ||
      stopGenerationRef.current !== stopGeneration
    )
      return false;
    if (
      !goalCommand &&
      goalState &&
      ["queued", "running", "waiting", "needs_approval"].includes(goalState)
    ) {
      try {
        const control = await controlSavedGoal("pause");
        stopGeneration = control.stopGeneration;
        stoppedGoalForMessage = control.stoppedRun;
        // This user message deliberately replaces the stopped goal's work.
        if (stoppedGoalForMessage) hasManuallyStoppedRef.current = false;
        toast.info(
          "Goal paused for your message. Resume it from the goal panel when ready.",
        );
      } catch (error) {
        toast.error(
          goalRequestErrorMessage(
            error,
            "Could not pause the goal. Your draft is saved. Check your connection and try again.",
          ),
        );
        return false;
      }
    }

    // The server is starting a queued message as the next turn: a new
    // message waits behind it in the queue, so the queue keeps its order.
    // Read the latest queue: a claim can land while validation awaits above.
    const serverSendingQueued = messageQueueRef.current.some(
      (queued) => queued.dispatching,
    );
    // A reminder must reach the admission check as its own request. If work
    // started during validation, keep the card available to retry.
    if (
      standalone &&
      (statusRef.current !== "ready" || serverSendingQueued) &&
      !stoppedGoalForMessage
    ) {
      toast.info(RETEST_ADMISSION_WORDING.busy);
      return false;
    }
    // While an Agent run is starting or streaming, honor the queue behavior.
    if (
      !standalone &&
      !stoppedGoalForMessage &&
      (status === "streaming" || status === "submitted" || serverSendingQueued)
    ) {
      const validFiles = uploadedFiles
        .filter(isSendableUploadedFile)
        .map(createFileMessagePartFromUploadedFile)
        .filter((part): part is NonNullable<typeof part> => part !== null);

      let followUpBehavior = serverSendingQueued
        ? "queue"
        : resolveFollowUpBehavior(
            queueBehavior,
            agentSteeringEnabled && isAlternateSubmit(e),
          );
      // A steer that cannot join the run is only queued. It must never turn
      // into the stop-and-send that summarization applies to other follow-ups.
      let steerFellBackToQueue = false;
      if (followUpBehavior === "steer") {
        // Attachments cannot join a running step. Queue them rather than
        // cancelling work the user did not ask to stop.
        if (validFiles.length > 0) {
          followUpBehavior = "queue";
          steerFellBackToQueue = true;
        } else {
          const steerId = await steerActiveRun(input);
          if (steerId) {
            captureAuthenticatedEvent("chat_user_submission", {
              definition_version: 1,
              mode: currentChatMode,
              subscription_tier: subscription,
              steered: true,
              follow_up_id: steerId,
            });
            clearSubmittedDraft();
            setSubmittedFollowUp({ chatId, id: steerId });
            return true;
          }
          if (leftBeforeSending()) return false;
          followUpBehavior = "queue";
          steerFellBackToQueue = true;
        }
      }

      // Summarization defers a follow-up that will stop the run. With steering
      // available, a queue choice (including Cmd/Ctrl+Enter) only queues.
      const deferForSummary =
        !steerFellBackToQueue &&
        (wasSummarizing || isSummarizingRef.current) &&
        (!agentSteeringEnabled || followUpBehavior === "stop-and-send");
      if (deferForSummary || followUpBehavior === "queue") {
        // During compaction, accept the draft now and steer as soon as the
        // summary settles. Ordinary queue mode waits for the full response.
        const queuedId = queueMessage(input, validFiles);
        if (!queuedId) return false;
        if (deferForSummary) {
          setSummarySteer((current) =>
            current?.chatId === chatId
              ? current
              : { chatId, messageId: queuedId },
          );
        }

        captureAuthenticatedEvent("chat_user_submission", {
          definition_version: 1,
          mode: currentChatMode,
          subscription_tier: subscription,
          queued: true,
          follow_up_id: queuedId,
          ...(steerFellBackToQueue ? { steer_fell_back: true } : {}),
        });
        clearSubmittedDraft();
        setSubmittedFollowUp({ chatId, id: queuedId });

        return true;
      } else if (followUpBehavior === "stop-and-send") {
        try {
          const stopped = await stopActiveRunForSteer("stop_and_send");
          if (leftBeforeSending() || !stopped) return false;
        } catch (error) {
          console.error(
            "Failed to stop the active run before steering:",
            error,
          );
          if (!leftBeforeSending())
            toast.error("Could not steer the Agent run. Please try again.");
          return false;
        }
        // Continue to send the new message immediately below (don't return)
      }
    }
    if (
      sendDisabledReasonRef.current ||
      currentChatIdRef.current !== chatId ||
      stopGenerationRef.current !== stopGeneration
    )
      return false;
    // Admission can fail before a task exists. The transport finalizes the
    // saved-task route after admission; keep rejected submissions on the draft.

    const outgoingMetadata = {
      createdAt: Date.now(),
      ...(goalCommand?.action === "start" ? { goal: { sent: true } } : {}),
    };
    let validFiles: NonNullable<
      ReturnType<typeof createFileMessagePartFromUploadedFile>
    >[] = [];
    try {
      validFiles = uploadedFiles
        .filter(isSendableUploadedFile)
        .map(createFileMessagePartFromUploadedFile)
        .filter((part): part is NonNullable<typeof part> => part !== null);
    } catch (error) {
      console.error("Failed to process files:", error);
      if (goalCommand) {
        toast.error(
          "Could not prepare the goal attachments. Your draft is saved.",
        );
        return false;
      }
    }
    const outgoingMessage = {
      text: outgoingText,
      files: validFiles.length > 0 ? validFiles : undefined,
      metadata: outgoingMetadata,
    };
    const outgoingOptions = {
      body: {
        mode: currentChatMode,
        sandboxPreference,
        agentPermissionMode: agentPermissionModeRef.current,
        selectedModel: requestSelectedModel,
        ...(goalCommand ? { goal: goalCommand } : {}),
        ...(standalone ? { retestReminder: true } : {}),
        ...goalSettings,
      },
    };
    // The server can refuse Ask before saving the message.
    // Keep the draft until admission without waiting for the stream.
    const awaitAskAdmission =
      !goalCommand &&
      currentChatMode === "ask" &&
      (subscription === "free" || mayRequireTerms) &&
      !!sendAdmittedMessage;
    if (awaitAskAdmission) {
      try {
        await sendAdmittedMessage(outgoingMessage, outgoingOptions, "ask");
      } catch (error) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : "Your message was not sent. Your draft is saved.",
        );
        return false;
      }
    } else if (goalCommand) {
      try {
        // The dedicated sender resolves at durable admission, not stream end.
        await (sendAdmittedMessage ?? sendMessage)(
          outgoingMessage,
          outgoingOptions,
        );
      } catch (error) {
        // The composer owns recovery for these. A refused initial start keeps
        // its structured error so the composer can offer the workspace choice.
        if (
          error instanceof GoalSubmissionUnconfirmedError ||
          (goalCommand.action === "start" &&
            isGoalWorkspaceSelectionRefusal(error)) ||
          (error instanceof Error && error.name === "AbortError")
        )
          throw error;
        toast.error(
          error instanceof Error
            ? error.message
            : "Goal could not start. Your draft is saved.",
        );
        return false;
      }
    } else if (standalone) {
      // Fail closed: the plain sender cannot tell a refused request from a
      // sent one, so it is never used here.
      if (!sendAdmittedMessage) throw new Error(RETEST_SEND_UNAVAILABLE);
      // The transport reads the committed mode. Switch only after validation,
      // and preserve a mode the user selected while validation was pending.
      const modeSwitchVisit = chatVisitRef.current;
      let switchedModeGeneration: number | undefined;
      if (chatModeRef.current !== "agent") {
        if (chatModeRef.current !== startingChatMode) return false;
        flushSync(() => setChatMode("agent"));
        switchedModeGeneration = chatModeGenerationRef.current;
      }
      try {
        // Resolves at durable admission, so a refused request is never
        // reported, counted or cleared as sent. A server reason is rethrown
        // as it is; the sender's own fallbacks use the retest wording.
        await sendAdmittedMessage(
          outgoingMessage,
          outgoingOptions,
          "goal",
          RETEST_ADMISSION_WORDING,
        );
      } catch (error) {
        if (error instanceof RetestReminderRefusedError) {
          if (
            chatVisitRef.current === modeSwitchVisit &&
            switchedModeGeneration === chatModeGenerationRef.current
          ) {
            setChatMode(startingChatMode);
          }
          throw error.reason;
        }
        if (error instanceof GoalSubmissionUnconfirmedError)
          throw new Error(RETEST_SEND_UNCONFIRMED);
        throw error;
      }
    } else {
      void runChatAction("send message", () =>
        sendMessage(outgoingMessage, outgoingOptions),
      );
    }

    captureAuthenticatedEvent("chat_user_submission", {
      definition_version: 1,
      mode: currentChatMode,
      subscription_tier: subscription,
      queued: false,
    });
    clearSubmittedDraft();
    return true;
  };

  const handleSubmitRef = useCommittedRef(handleSubmit);
  /**
   * One-click Send for a prepared retest request a schedule posted. It is its
   * own Agent turn: it does not replace an unsent draft, answer a paused
   * Agent, or resume a goal. Resolves true once the request is admitted and
   * false when it was refused before sending; rejects when the send fails.
   */
  const handleSendRetestReminder = async (
    request: string,
  ): Promise<boolean> => {
    if (getInput().trim() || getUploadedFiles().length > 0) {
      toast.info("Send or clear your draft first", {
        description: "The retest request stays here until you send it.",
      });
      return false;
    }
    if (pendingUserWait) {
      toast.info("Answer the Agent first", {
        description:
          "This task is waiting for your reply. Send the retest request after it.",
      });
      return false;
    }
    // The request runs in Agent mode, so the computer must be ready for Agent
    // even when the chat is in Ask; checked before the mode switch.
    const disabledReason =
      sendDisabledReasonRef.current ||
      agentComputerSendDisabledReasonRef.current;
    if (disabledReason) {
      toast.info(disabledReason);
      return false;
    }
    // Refused before the mode switch, like the offline case below.
    if (!sendAdmittedMessage) throw new Error(RETEST_SEND_UNAVAILABLE);
    // Before the mode switch: an offline click must not change the composer.
    if (!getOnlineStatusSnapshot()) {
      toast.info("You're offline", {
        description: "Reconnect before sending the retest request.",
      });
      return false;
    }
    return handleSubmitRef.current(
      { preventDefault: () => {} } as React.FormEvent,
      request,
      false,
      true,
    );
  };

  type StopOptions = {
    requireSavedResponse?: boolean;
    expectedTriggerRunId?: string;
  };

  const stopCurrentTurn = async (options?: StopOptions) => {
    if (options?.expectedTriggerRunId) {
      const beforeStart = stopGenerationRef.current;
      const pendingStart = getPendingAgentLongRunStart(chatId);
      if (pendingStart) {
        try {
          const started = await pendingStart;
          if (started?.runId !== options.expectedTriggerRunId) return false;
        } catch {
          return false;
        }
      }
      if (
        currentChatIdRef.current !== chatId ||
        stopGenerationRef.current !== beforeStart ||
        activeTriggerRunRef?.current !== options.expectedTriggerRunId
      )
        return false;
    }
    stopGenerationRef.current += 1;
    const stoppedGeneration = stopGenerationRef.current;
    setSummarySteer(null);
    // Only the composer's explicit Stop records the transcript marker; goal
    // controls stop a run as a side effect of another action. Capture the
    // turn now: the partial reply, or the request when nothing has streamed.
    const lastMessage = messages[messages.length - 1];
    const stopAnchor =
      options === undefined &&
      lastMessage &&
      (lastMessage.role === "assistant" ||
        (lastMessage.role === "user" && !lastMessage.metadata?.isAutoContinue))
        ? { messageId: lastMessage.id, role: lastMessage.role }
        : undefined;
    const requestGeneration = getAgentRunRequestGeneration?.();
    captureAuthenticatedEvent("chat_response_stop_requested", {
      chat_id: chatId,
      message_id: messages
        .slice()
        .reverse()
        .find((message) => message.role === "assistant")?.id,
      mode: chatModeRef.current,
      selected_model: requestSelectedModelRef.current ?? "auto",
    });
    setIsAutoResuming(false);

    // Set manual stop flag to prevent auto-processing of queue
    hasManuallyStoppedRef.current = true;
    // Its unread steers must wait for the user, not ride this flag.
    if (activeTriggerRunRef?.current)
      rememberStoppedRun(activeTriggerRunRef.current);

    // Clear any active status indicators immediately
    onStopCallback?.();

    const [triggerCancelResult, streamStopResult] = await Promise.allSettled([
      cancelTriggerRun("stop"),
      stopActiveStream({ requireSaveSuccess: options?.requireSavedResponse }),
    ]);

    if (triggerCancelResult.status === "rejected") {
      console.error(
        "Failed to cancel trigger.dev run:",
        triggerCancelResult.reason,
      );
      toast.error("Could not stop the Agent run. Please try again.");
    }
    if (streamStopResult.status === "rejected") {
      console.error("Error in handleStop:", streamStopResult.reason);
    }

    if (
      triggerCancelResult.status === "fulfilled" &&
      triggerCancelResult.value.outcome === "stale_run"
    ) {
      await recoverStaleAgentRun(triggerCancelResult.value, requestGeneration);
      return false;
    }

    // Agent needs its exact run acknowledged as canceled; Ask needs Convex to
    // confirm this Stop ended a running stream. Anything else leaves no marker.
    const stopAcknowledged =
      triggerCancelResult.status === "fulfilled" &&
      (triggerCancelResult.value.outcome === "canceled" ||
        (triggerCancelResult.value.outcome === "not_applicable" &&
          streamStopResult.status === "fulfilled" &&
          streamStopResult.value));
    if (stopAnchor && stopAcknowledged) {
      try {
        const marked = await markMessageUserStopped({
          chatId,
          messageId: stopAnchor.messageId,
          role: stopAnchor.role,
        });
        if (
          marked === true &&
          currentChatIdRef.current === chatId &&
          stopGenerationRef.current === stoppedGeneration
        ) {
          setMessages((current) =>
            current.map((message) =>
              message.id === stopAnchor.messageId &&
              message.role === stopAnchor.role
                ? {
                    ...message,
                    metadata: { ...message.metadata, userStopped: true },
                  }
                : message,
            ),
          );
        }
      } catch (error) {
        // The run is already stopped; a missing marker must not undo that.
        console.error("Failed to record the stopped turn:", error);
      }
    }

    return (
      triggerCancelResult.status === "fulfilled" &&
      streamStopResult.status === "fulfilled" &&
      (!options?.expectedTriggerRunId ||
        (stopGenerationRef.current === stoppedGeneration &&
          currentChatIdRef.current === chatId))
    );
  };

  const handleStop = (options?: StopOptions): Promise<boolean> => {
    const stopping = stopCurrentTurn(options);
    const settled = stopping
      .catch(() => undefined)
      .finally(() => {
        if (stopInProgressRef.current === settled)
          stopInProgressRef.current = undefined;
      });
    stopInProgressRef.current = settled;
    return stopping;
  };

  // Response replacement is an explicit deletion, so reconcile immediately
  // instead of waiting for the sidebar's reconnect grace period.
  const reconcileSidebar = (remainingMessages: ChatMessage[]) => {
    const {
      sidebarOpen: currentSidebarOpen,
      sidebarContent: currentSidebarContent,
    } = getSidebarSnapshotRef.current();
    if (
      currentSidebarContent &&
      "kind" in currentSidebarContent &&
      currentSidebarContent.kind === "goal"
    )
      return;
    if (currentSidebarOpen && currentSidebarContent) {
      const nextSidebarContent = reconcileSidebarContentAfterRegeneration(
        remainingMessages,
        currentSidebarContent,
      );

      if (!nextSidebarContent) {
        // Tabbed Computer may be showing Files; only drop the deleted Activity entry.
        if (computerTabsEnabledRef.current) setSidebarContent(null);
        else closeSidebar();
      } else if (nextSidebarContent !== currentSidebarContent) {
        // Replace content without an open request so a selected Files tab stays.
        setSidebarContent(nextSidebarContent);
      }
    }
  };

  // Free Ask can still be refused (for example, after a Terms update).
  // Only the Free Ask endpoint accepts deferred replacement IDs.
  const isFreeAskReplacement = () =>
    chatModeRef.current === "ask" && subscriptionRef.current === "free";
  // Let the server replace the exact saved chain after persistence.
  const shouldDeferRegenerateDeletion = (chainAssistantIds: string[]) =>
    chainAssistantIds.length > 0 &&
    chainAssistantIds.length <= MAX_DEFERRED_REGENERATE_ASSISTANT_IDS &&
    isFreeAskReplacement() &&
    !!regenerateAdmitted;
  // Beyond the deferred protocol bound there is no safe rerun: refuse it
  // rather than deleting saved work before admission.
  const refuseUnboundedFreeAskRerun = (chainAssistantIds: string[]) => {
    if (
      chainAssistantIds.length <= MAX_DEFERRED_REGENERATE_ASSISTANT_IDS ||
      !isFreeAskReplacement()
    )
      return false;
    toast.error("This answer is too long to rerun. It is unchanged.", {
      description: "Send a new message to continue.",
    });
    return true;
  };

  /**
   * Nothing changes locally before admission. At HTTP OK the intended cleanup
   * removes only the old chain's exact IDs, so a new streamed response or a
   * later user edit is never overwritten. A definite refusal puts back only
   * the saved response the SDK removed optimistically.
   */
  const regenerateWithDeferredDeletion = async (
    body: Record<string, unknown> & { agentRunRequestId: string },
    {
      snapshot,
      trimmedMessages,
      cleanTodos,
      reviseKept,
    }: {
      snapshot: ChatMessage[];
      trimmedMessages: ChatMessage[];
      cleanTodos: (current: typeof todos) => typeof todos;
      /** Applies the admitted revision to the messages that remain. */
      reviseKept?: (remaining: ChatMessage[]) => ChatMessage[];
    },
  ): Promise<"admitted" | "refused" | "settled" | "failed"> => {
    // The trailing chain: old assistant replies and hidden continuations.
    const oldChainIds = new Set(
      snapshot.slice(trimmedMessages.length).map((message) => message.id),
    );
    // Compare saved content, not just IDs: a same-ID revision of text or
    // attachments must never be replaced by the old snapshot.
    const sameMessage = (a: ChatMessage, b: ChatMessage) =>
      a === b ||
      (a.id === b.id &&
        a.role === b.role &&
        JSON.stringify(a.parts) === JSON.stringify(b.parts) &&
        JSON.stringify(a.metadata) === JSON.stringify(b.metadata));
    const sameMessages = (a: ChatMessage[], b: ChatMessage[]) =>
      a.length === b.length &&
      a.every((message, i) => sameMessage(message, b[i]));
    const restoreSavedResponse = () => {
      if (currentChatIdRef.current !== chatId) return;
      setMessages((current) => {
        if (sameMessages(current, snapshot)) return current;
        // Only the SDK's own optimistic removal is undone.
        return sameMessages(current, snapshot.slice(0, -1))
          ? snapshot
          : current;
      });
    };
    try {
      const outcome = await regenerateAdmitted!({
        body,
        onAdmitted: () => {
          if (currentChatIdRef.current !== chatId) return;
          answersBeingReplacedRef.current = {
            questionId: trimmedMessages.at(-1)?.id,
            ids: getAutoContinueChainAssistantIds(snapshot),
          };
          const currentTodos = todosRef.current;
          const nextTodos = cleanTodos(currentTodos);
          if (nextTodos !== currentTodos) setTodos(nextTodos);
          reconcileSidebar(trimmedMessages);
          setMessages((current) => {
            const remaining = current.filter(
              (message) => !oldChainIds.has(message.id),
            );
            return reviseKept ? reviseKept(remaining) : remaining;
          });
        },
      });
      // A definite non-gate refusal deleted nothing; its error stays in-thread.
      if (outcome === "refused") restoreSavedResponse();
      return outcome;
    } catch (error) {
      restoreSavedResponse();
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : "Your saved answer is unchanged. Try again later.",
      );
      return "failed";
    }
  };

  /**
   * Captures a response replacement when the user acts. A rendered message can
   * hold an older handler, so read the latest settings now and keep them for
   * this request; changes made while the old response is stopped or deleted
   * belong to the next request. Navigation can reuse this hook for another
   * chat during those awaits, after which the action must not continue.
   */
  const captureReplacementAction = () => {
    const visit = chatVisitRef.current;
    return {
      mode: chatModeRef.current,
      selectedModel: requestSelectedModelRef.current,
      sandboxPreference: sandboxPreferenceRef.current,
      desktopEnvironmentId: desktopEnvironmentIdRef.current,
      agentPermissionMode: agentPermissionModeRef.current,
      ownsChat: () =>
        currentChatIdRef.current === chatId && chatVisitRef.current === visit,
    };
  };
  type ReplacementAction = ReturnType<typeof captureReplacementAction>;

  const handleRegenerateImpl = async () => {
    if (sendDisabledReasonRef.current) return;
    if (refuseUnboundedFreeAskRerun(getAutoContinueChainAssistantIds(messages)))
      return;
    const action = captureReplacementAction();
    setIsAutoResuming(false);
    resetAutoContinueCount?.();

    // Stop any active stream first to prevent message order issues and wasted tokens
    if (hasActiveRunToReplace()) {
      if (!(await stopActiveRunForReplacement("regenerate", action.ownsChat)))
        return;
    }
    if (sendDisabledReasonRef.current || !action.ownsChat()) return;
    const agentRunRequestId = uuidv4();

    // Remove todos from all assistant messages in the auto-continue chain.
    const chainAssistantIds = getAutoContinueChainAssistantIds(messages);
    const deferDeletion = shouldDeferRegenerateDeletion(chainAssistantIds);
    captureAuthenticatedEvent("chat_response_regeneration_requested", {
      chat_id: chatId,
      message_id: messages
        .slice()
        .reverse()
        .find((message) => message.role === "assistant")?.id,
      mode: action.mode,
      selected_model: action.selectedModel ?? "auto",
    });
    const cleanedTodos =
      chainAssistantIds.length > 0
        ? removeTodosBySourceMessages(todos, chainAssistantIds)
        : todos;

    // Trim client-side message state to the last real user message.
    // Without this, the SDK's regenerate() only removes the last assistant,
    // leaving old auto-continue chain messages visible in the UI.
    const trimmedMessages = getMessagesUpToLastRealUser(messages);

    // The deferred path cleans up only once the server admits the request.
    if (!deferDeletion) {
      if (cleanedTodos !== todos) setTodos(cleanedTodos);
      reconcileSidebar(trimmedMessages);
      setMessages(trimmedMessages);
    }

    const persistentRegenerateMessages =
      selectMinimalClientMessagesForRegenerate(trimmedMessages);
    const shouldSendClientMessagesForRegenerate =
      persistentRegenerateMessages.length > 0;

    const body = {
      mode: action.mode,
      messages: persistentRegenerateMessages,
      regenerate: true,
      agentRunRequestId,
      useClientMessagesForRegenerate: shouldSendClientMessagesForRegenerate,
      sandboxPreference: action.sandboxPreference,
      agentPermissionMode: action.agentPermissionMode,
      selectedModel: action.selectedModel,
    };
    if (deferDeletion) {
      if (sendDisabledReasonRef.current || !action.ownsChat()) return;
      await regenerateWithDeferredDeletion(
        {
          ...body,
          todos: cleanedTodos,
          deferredRegenerateAssistantIds: chainAssistantIds,
        },
        {
          snapshot: messages,
          trimmedMessages,
          cleanTodos: (current) =>
            removeTodosBySourceMessages(current, chainAssistantIds),
        },
      );
      return;
    }

    // Delete the trailing response chain and clear summaries that may include
    // that deleted work, so regeneration starts from the original request.
    if (chainAssistantIds.length > 0) {
      await deleteLastAssistantMessage({
        chatId,
        resetSummary: true,
        todos: cleanedTodos,
      });
    }
    if (sendDisabledReasonRef.current || !action.ownsChat()) return;
    runChatAction("regenerate response", () => regenerate({ body }));
  };

  const handleRetryImpl = async (options: RetryOptions = {}) => {
    if (sendDisabledReasonRef.current || retryPendingRef.current) return;
    retryPendingRef.current = true;
    const action = captureReplacementAction();
    try {
      const lastUserId = messages
        .slice()
        .reverse()
        .find((message) => message.role === "user")?.id;
      const queuedAttempt = messageQueue.find(
        (message) => message.id === lastUserId && message.deliveryStatus,
      );
      if (queuedAttempt && sendQueuedMessage) {
        await handleSendNow(queuedAttempt.id, options, action);
        return;
      }
      if (
        isAgentMode(chatModeRef.current) &&
        getAutoContinueChainAssistantIds(messages).length > 0
      ) {
        try {
          await continueSavedTask(options, action);
        } catch {
          toast.error(
            "Could not resume. Your saved progress is still available.",
          );
        }
        return;
      }
      if (
        refuseUnboundedFreeAskRerun(getAutoContinueChainAssistantIds(messages))
      )
        return;
      // Read authoritative state before mutating the transcript. A failed or
      // unavailable check must not turn a saved request into a new submission.
      let retryUnpersistedMessage = false;
      if (lastUserId) {
        // handleRetryRef supplies the latest committed auth state. An interactive
        // check can fail without identity during recovery. Keep the transcript
        // intact and leave the one-shot checkout return on its existing path.
        if (
          isUserMessagePersisted &&
          convexClientAuth?.isLoading === true &&
          options.source !== "extra_usage_resume"
        ) {
          toast.error(AUTH_LOADING_MESSAGE);
          return;
        }
        try {
          retryUnpersistedMessage = isUserMessagePersisted
            ? !(await isUserMessagePersisted(lastUserId))
            : !isExistingChat;
        } catch {
          toast.error("Could not check the saved request. Please retry.");
          return;
        }
      }
      if (sendDisabledReasonRef.current || !action.ownsChat()) return;
      setIsAutoResuming(false);
      resetAutoContinueCount?.();

      // Stop any active stream first to prevent message order issues and wasted tokens
      if (hasActiveRunToReplace()) {
        if (!(await stopActiveRunForReplacement("retry", action.ownsChat)))
          return;
      }
      if (sendDisabledReasonRef.current || !action.ownsChat()) return;
      const agentRunRequestId = uuidv4();

      const chainAssistantIds = getAutoContinueChainAssistantIds(messages);
      const deferDeletion = shouldDeferRegenerateDeletion(chainAssistantIds);
      if (deferDeletion && retryUnpersistedMessage) {
        // Saved progress follows a request this tab cannot confirm. Never
        // delete it or regenerate from a missing user turn; keep both.
        toast.error("Could not retry yet. Your saved answer is unchanged.", {
          description: "Reload this chat, then try again.",
        });
        return;
      }
      const removeSourcedTodos = (current: typeof todos) =>
        removeTodosBySourceMessages(
          current,
          current
            .filter((t) => t.sourceMessageId)
            .map((t) => t.sourceMessageId as string),
        );
      const cleanedTodos = removeSourcedTodos(todos);

      const messagesToLastUser = getMessagesUpToLastRealUser(messages);
      // The deferred path cleans up only once the server admits the request.
      if (!deferDeletion) {
        if (cleanedTodos !== todos) setTodos(cleanedTodos);
        reconcileSidebar(messagesToLastUser);
        setMessages(messagesToLastUser);
      }

      // Admission may fail before the user message is persisted. Retrying that
      // turn must save the same message ID instead of regenerating absent history.
      const persistentRegenerateMessages =
        selectMinimalClientMessagesForRegenerate(messagesToLastUser, {
          includeLastUserMessage: retryUnpersistedMessage,
        });
      const shouldSendClientMessagesForRegenerate =
        persistentRegenerateMessages.length > 0;

      const body = {
        mode: action.mode,
        messages: persistentRegenerateMessages,
        regenerate: !retryUnpersistedMessage,
        agentRunRequestId,
        useClientMessagesForRegenerate: shouldSendClientMessagesForRegenerate,
        sandboxPreference: action.sandboxPreference,
        agentPermissionMode: action.agentPermissionMode,
        selectedModel: options.selectedModel ?? action.selectedModel,
        ...(options.limitRescue && { limitRescue: options.limitRescue }),
      };
      if (deferDeletion) {
        if (sendDisabledReasonRef.current || !action.ownsChat()) return;
        await regenerateWithDeferredDeletion(
          {
            ...body,
            todos: cleanedTodos,
            deferredRegenerateAssistantIds: chainAssistantIds,
          },
          {
            snapshot: messages,
            trimmedMessages: messagesToLastUser,
            cleanTodos: removeSourcedTodos,
          },
        );
        return;
      }

      // Delete any persisted partial/error response before retrying. The backend
      // otherwise fetches that stale trailing chain when client messages are not
      // needed to restage local desktop attachments.
      if (chainAssistantIds.length > 0) {
        await deleteLastAssistantMessage({
          chatId,
          resetSummary: true,
          todos: cleanedTodos,
        });
      }

      if (sendDisabledReasonRef.current || !action.ownsChat()) return;
      await runChatAction("retry response", () => regenerate({ body }));
    } finally {
      retryPendingRef.current = false;
    }
  };

  // The editor closes on resolution. Reject before interrupting a run and
  // check again after waits, independently of the optional save diagnostics.
  const editAuthRef = useCommittedRef(convexClientAuth);
  const checkEditSession = () => {
    if (editAuthRef.current?.isLoading === true) {
      const error = new Error(AUTH_LOADING_MESSAGE);
      error.name = "EditSessionLoadingError";
      throw error;
    }
  };
  // The edit was not admitted and its notice is already shown, so the editor
  // keeps the draft without another toast.
  const editNotAdmitted = () => {
    const error = new Error("Your edit was not sent.");
    error.name = "EditNotAdmittedError";
    return error;
  };

  const checkSendDisabledForEdit = () => {
    const disabledReason = sendDisabledReasonRef.current;
    if (disabledReason) {
      const error = new Error(disabledReason);
      error.name = "SendDisabledEditError";
      throw error;
    }
  };

  const handleEditMessageImpl = async (
    messageId: string,
    newContent: string,
    remainingFileIds?: string[],
  ) => {
    checkSendDisabledForEdit();
    const action = captureReplacementAction();
    const lastUserMessageIndex = findLastUserMessageIndex(messages);
    if (
      lastUserMessageIndex === undefined ||
      messages[lastUserMessageIndex]?.id !== messageId
    ) {
      toast.error("Only the latest user message can be edited.");
      return;
    }

    const expectedGoalGeneration = goalGenerationRef.current;
    const editsGoal =
      messages[lastUserMessageIndex].metadata?.goal?.sent === true;
    if (
      editsGoal &&
      (!isAgentMode(chatModeRef.current) || subscriptionRef.current === "free")
    ) {
      toast.error("Use Agent mode on a paid plan to rerun a goal message.");
      return;
    }
    checkEditSession();
    // Free Ask keeps the saved question and answer until the server admits the
    // revision; it never falls back to the edit mutation, which deletes first.
    const deferEdit =
      action.mode === "ask" && subscriptionRef.current === "free";
    if (deferEdit) {
      if (!regenerateAdmitted)
        throw new Error("Free Ask edits need admission-aware delivery.");
      if (
        refuseUnboundedFreeAskRerun(getAutoContinueChainAssistantIds(messages))
      )
        throw editNotAdmitted();
    }
    let stoppedGoalRun = false;
    // Fence scheduled continuations as well as an already attached worker.
    if (
      editsGoal &&
      goalStateRef.current &&
      ["queued", "running", "waiting", "needs_approval"].includes(
        goalStateRef.current,
      )
    ) {
      stoppedGoalRun = (await controlSavedGoal("pause")).stoppedRun;
      if (!action.ownsChat()) return;
      checkSendDisabledForEdit();
      checkEditSession();
    }
    setIsAutoResuming(false);
    resetAutoContinueCount?.();

    // Stop any active stream first to prevent message order issues and wasted tokens
    if (!stoppedGoalRun && hasActiveRunToReplace()) {
      if (!(await stopActiveRunForReplacement("edit", action.ownsChat))) return;
    }
    if (!action.ownsChat()) return;
    checkSendDisabledForEdit();
    const agentRunRequestId = uuidv4();

    // Build updated parts: text + remaining file parts
    const buildUpdatedParts = (currentParts: any[]) => {
      const newParts: any[] = [];

      // Add text part if there's content
      if (newContent.trim()) {
        newParts.push({ type: "text", text: newContent });
      }

      // Keep file parts that are in remainingFileIds
      if (remainingFileIds && remainingFileIds.length > 0) {
        const remainingFileParts = currentParts.filter(
          (part) =>
            part.type === "file" &&
            part.fileId &&
            remainingFileIds.includes(part.fileId),
        );
        newParts.push(...remainingFileParts);
      }

      return newParts;
    };
    const reviseEditedMessage = (message: ChatMessage): ChatMessage => ({
      ...message,
      parts: buildUpdatedParts(message.parts),
      ...(message.metadata?.userStopped
        ? { metadata: { ...message.metadata, userStopped: undefined } }
        : {}),
    });

    if (deferEdit) {
      // The server applies the revision and replaces these answers only at
      // admission, so a refusal leaves the saved pair and the draft intact.
      const discardedIds = messages
        .slice(lastUserMessageIndex + 1)
        .map((message) => message.id);
      const cleanTodos = (current: typeof todos) =>
        removeTodosBySourceMessages(current, discardedIds);
      const beingReplaced = answersBeingReplacedRef.current;
      const outcome = await regenerateWithDeferredDeletion(
        {
          mode: action.mode,
          messages: [],
          regenerate: true,
          agentRunRequestId,
          sandboxPreference: action.sandboxPreference,
          agentPermissionMode: action.agentPermissionMode,
          selectedModel: action.selectedModel,
          todos: cleanTodos(todos),
          deferredAskEdit: {
            messageId,
            newContent,
            fileIds: remainingFileIds ?? [],
            expectedAssistantIds: [
              ...new Set([
                ...getAutoContinueChainAssistantIds(messages),
                ...(beingReplaced.questionId === messageId
                  ? beingReplaced.ids
                  : []),
              ]),
            ],
          },
        },
        {
          snapshot: messages,
          trimmedMessages: messages.slice(0, lastUserMessageIndex + 1),
          cleanTodos,
          reviseKept: (remaining) =>
            remaining.map((message) =>
              message.id === messageId ? reviseEditedMessage(message) : message,
            ),
        },
      );
      // Its notice is already shown (in-thread or as a toast). An unknown
      // outcome is not replayed; the draft stays for the user to decide.
      if (outcome !== "admitted") throw editNotAdmitted();
      return;
    }

    let savedGoal:
      | {
          generation: number;
          sandboxPreference: string;
          permissionMode: string;
          selectedModel: string;
        }
      | undefined;
    const editStopGeneration = stopGenerationRef.current;
    if (editsGoal) {
      const deadline = Date.now() + 10_000;
      while (!savedGoal) {
        const remaining = deadline - Date.now();
        if (remaining <= 0)
          throw new Error(
            "The previous run is still stopping. Try saving your edit again shortly.",
          );
        const response = await fetch(
          `/api/agent-goal?chatId=${encodeURIComponent(chatId)}`,
          { cache: "no-store", signal: AbortSignal.timeout(remaining) },
        );
        const data = await response.json();
        if (
          !response.ok ||
          !data.enabled ||
          !data.goal ||
          data.goal.deletedAt ||
          !Number.isInteger(data.goal.generation) ||
          expectedGoalGeneration === undefined ||
          data.goal.generation !== expectedGoalGeneration
        ) {
          throw new Error(
            "The goal changed or is unavailable. Reopen it before editing.",
          );
        }
        if (
          !action.ownsChat() ||
          stopGenerationRef.current !== editStopGeneration
        )
          throw new Error("The task changed. Your edit has not been sent.");
        if (data.goal.activeRunId) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        savedGoal = data.goal;
      }
    }
    let editedGoalGeneration: number | undefined;

    // Compute the todo snapshot before the edit mutation. Stopping a run
    // persists its latest todos, so the same mutation that removes the old
    // response must also replace that snapshot to avoid a reactive chat update
    // restoring todos from the discarded response.
    const editedMessageIndex = messages.findIndex((m) => m.id === messageId);
    const discardedMessageIds =
      editedMessageIndex === -1
        ? []
        : messages.slice(editedMessageIndex + 1).map((message) => message.id);
    const cleanedTodosForEdit = removeTodosBySourceMessages(
      todos,
      discardedMessageIds,
    );

    checkEditSession();
    const editSaveAuth = beginSaveAuth();
    try {
      const edited = await regenerateWithNewContent({
        messageId: messageId as Id<"messages">,
        newContent,
        ...(savedGoal ? { goalGeneration: savedGoal.generation } : {}),
        fileIds: remainingFileIds,
        todos: cleanedTodosForEdit,
      });
      editedGoalGeneration = edited?.goalGeneration;
      if (editsGoal && editedGoalGeneration === undefined) {
        throw new Error(
          "The goal message could not be updated. Reload before trying again.",
        );
      }
    } catch (error) {
      recordEditSaveRejected(error, editSaveAuth);
      if (getConvexErrorCode(error) === "MESSAGE_NOT_EDITABLE") {
        toast.error("Only the latest user message can be edited.");
        return;
      }

      throw error;
    }

    if (
      sendDisabledReasonRef.current ||
      !action.ownsChat() ||
      stopGenerationRef.current !== editStopGeneration
    )
      return;
    setTodos(cleanedTodosForEdit);
    reconcileSidebar(messages.slice(0, editedMessageIndex + 1));

    // Update local state to reflect the edit and remove subsequent messages
    setMessages((prevMessages) => {
      const editedMessageIndex = prevMessages.findIndex(
        (msg) => msg.id === messageId,
      );

      if (editedMessageIndex === -1) return prevMessages;

      const updatedMessages = prevMessages.slice(0, editedMessageIndex + 1);
      updatedMessages[editedMessageIndex] = reviseEditedMessage(
        updatedMessages[editedMessageIndex],
      );

      return updatedMessages;
    });

    runChatAction("regenerate edited message", () =>
      regenerate({
        body: {
          mode: action.mode,
          messages: [],
          regenerate: true,
          agentRunRequestId,
          sandboxPreference: action.sandboxPreference,
          agentPermissionMode: action.agentPermissionMode,
          selectedModel: action.selectedModel,
          ...(savedGoal && editedGoalGeneration !== undefined
            ? {
                sandboxPreference: savedGoal.sandboxPreference,
                agentPermissionMode: savedGoal.permissionMode,
                selectedModel: savedGoal.selectedModel,
                goal: {
                  action: "resume",
                  expectedGeneration: editedGoalGeneration,
                },
              }
            : {}),
        },
      }),
    );
  };

  /**
   * Resumes saved work. A Retry passes the action it captured so recovery
   * keeps that action's settings and chat visit; Continue uses the settings
   * current when the request is sent.
   */
  const continueSavedTask = async (
    options: RetryOptions = {},
    retryAction?: ReplacementAction,
  ) => {
    if (sendDisabledReasonRef.current || recoveryPendingRef.current) return;
    if (statusRef.current === "streaming" || statusRef.current === "submitted")
      return;
    recoveryPendingRef.current = true;
    const requestGeneration = getAgentRunRequestGeneration?.();
    const isCurrentRequest = () =>
      (retryAction
        ? retryAction.ownsChat()
        : currentChatIdRef.current === chatId) &&
      getAgentRunRequestGeneration?.() === requestGeneration;
    let partialSaveRejected = false;
    try {
      if (isAgentMode(retryAction?.mode ?? chatModeRef.current)) {
        // An interrupted browser connection does not mean the worker stopped.
        await getPendingAgentLongRunStart(chatId);
        if (!isCurrentRequest() || sendDisabledReasonRef.current) return;
        const response = await fetch(
          `${AGENT_RESUME_ENDPOINT}?chatId=${encodeURIComponent(chatId)}`,
          { cache: "no-store" },
        );
        if (!isCurrentRequest() || sendDisabledReasonRef.current) return;
        if (response.status === 200) {
          if (!resumeActiveRun)
            throw new Error("Could not reconnect to the active Agent run.");
          await resumeActiveRun();
          return;
        }
        if (response.status !== 204)
          throw new Error("Could not check the Agent run. Try again.");
        // The next run loads its context from Convex, so it must not race a
        // client fallback save that is still in flight (or previously failed).
        partialSaveRejected = (await prepareAgentRecovery?.()) === true;
        if (!isCurrentRequest() || sendDisabledReasonRef.current) return;
      }
      if (partialSaveRejected) {
        toast.warning(
          "Some recent output could not be saved. Resuming from the last saved progress.",
        );
      }
      hasManuallyStoppedRef.current = false;
      setIsAutoResuming(false);
      resetAutoContinueCount?.();
      const settings = retryAction ?? captureReplacementAction();
      await sendMessage(
        {
          text: partialSaveRejected
            ? `${AUTO_CONTINUE_PROMPT} Some recent streamed output could not be saved. Inspect the current state before repeating any action whose outcome is uncertain.`
            : AUTO_CONTINUE_PROMPT,
          metadata: { isAutoContinue: true },
        },
        {
          body: {
            mode: settings.mode,
            isAutoContinue: true,
            sandboxPreference: settings.sandboxPreference,
            desktopEnvironmentId: settings.desktopEnvironmentId,
            agentPermissionMode: settings.agentPermissionMode,
            selectedModel: options.selectedModel ?? settings.selectedModel,
            ...(options.limitRescue && { limitRescue: options.limitRescue }),
          },
        },
      );
    } finally {
      recoveryPendingRef.current = false;
    }
  };

  const handleContinueImpl = (
    selectedModelOverride?: SelectedModel,
    limitRescue?: LimitRescueRequest,
  ) => continueSavedTask({ selectedModel: selectedModelOverride, limitRescue });

  // Stabilize callbacks passed to Messages / MessageItem / LegendList across
  // 150ms streaming chunks while reading the latest committed closures on call.
  const handleRegenerateRef = useCommittedRef(handleRegenerateImpl);
  const handleRegenerate = useCallback(async () => {
    if (currentChatIdRef.current !== chatId) return;
    return handleRegenerateRef.current();
  }, [chatId, currentChatIdRef, handleRegenerateRef]);

  const handleRetryRef = useCommittedRef(handleRetryImpl);
  const handleRetry = useCallback(
    async (options: RetryOptions = {}) => {
      if (currentChatIdRef.current !== chatId) return;
      return handleRetryRef.current(options);
    },
    [chatId, currentChatIdRef, handleRetryRef],
  );

  const handleEditMessageRef = useCommittedRef(handleEditMessageImpl);
  const handleEditMessage = useCallback(
    async (
      messageId: string,
      newContent: string,
      remainingFileIds?: string[],
    ) => {
      if (currentChatIdRef.current !== chatId) return;
      return handleEditMessageRef.current(
        messageId,
        newContent,
        remainingFileIds,
      );
    },
    [chatId, currentChatIdRef, handleEditMessageRef],
  );

  const handleContinueRef = useCommittedRef(handleContinueImpl);
  const handleContinue = useCallback(
    async (
      selectedModelOverride?: SelectedModel,
      limitRescue?: LimitRescueRequest,
    ) => {
      if (currentChatIdRef.current !== chatId) return;
      return handleContinueRef.current(selectedModelOverride, limitRescue);
    },
    [chatId, currentChatIdRef, handleContinueRef],
  );

  /** A Retry passes its captured action so a queued resend keeps its settings. */
  const handleSendNow = async (
    messageId: string,
    options: RetryOptions = {},
    retryAction?: ReplacementAction,
    // A follow-up deferred by summarization already chose to stop the run.
    { allowSteer = true }: { allowSteer?: boolean } = {},
  ) => {
    if (sendDisabledReasonRef.current) return;
    const message = messageQueue.find((m) => m.id === messageId);
    if (!message || message.editId || message.deliveryStatus === "sending")
      return;
    // Retries of a previous send can still reconnect to an admitted run.
    if (
      !(message.deliveryStatus && sendQueuedMessage) &&
      message.files?.some(isUnavailableLocalAttachment)
    ) {
      toast.error(QUEUED_LOCAL_ATTACHMENT_UNAVAILABLE);
      return;
    }
    // The server is starting a queued message as the next turn. Nothing else
    // may start until its run is attached, or the queue would run out of order.
    if (messageQueue.some((queued) => queued.dispatching)) {
      toast.info("Sending your queued message first", {
        description: "Send this one after the Agent starts on it.",
      });
      return;
    }
    // Goal runs keep the existing pause-and-send path.
    const goalActive =
      !!goalStateRef.current &&
      ["queued", "running", "waiting", "needs_approval"].includes(
        goalStateRef.current,
      );
    if (
      allowSteer &&
      agentSteeringEnabled &&
      chatModeRef.current === "agent" &&
      !isSendingNowRef.current &&
      !retryAction &&
      !goalActive &&
      !message.deliveryStatus &&
      !message.files?.length &&
      hasActiveRunToReplace()
    ) {
      // Hold automatic queue delivery while this message moves into the run.
      isSendingNowRef.current = true;
      try {
        // Keep its queue position if the run never reads it.
        const steerId = await steerActiveRun(
          message.text,
          message.timestamp,
          messageId,
          message.onServer,
        );
        if (steerId) {
          captureAuthenticatedEvent("agent_follow_up", {
            telemetry_version: 1,
            action: "queued_row_steered",
            from_steer: !!message.fromSteer,
            // The steer gets a new ID; keep the queued row's for the join.
            follow_up_id: steerId,
            queued_follow_up_id: messageId,
          });
          // An edit made while the steer was pending stays queued.
          const latest = messageQueueRef.current.find(
            (item) => item.id === messageId,
          );
          if (!latest || latest.text === message.text)
            removeQueuedMessage(messageId);
        } else if (currentChatIdRef.current === chatId) {
          // Never fall back to stopping a run the user asked to steer.
          toast.error("Could not steer the Agent run", {
            description: "Your message is still queued.",
          });
        }
        return;
      } finally {
        isSendingNowRef.current = false;
        // The ref held automatic delivery; ask the queue to check again.
        setSendNowReleaseVersion((version) => version + 1);
      }
    }
    if (isSummarizingRef.current) {
      hasManuallyStoppedRef.current = false;
      setSummarySteer({ chatId, messageId, options, retryAction });
      return;
    }
    if (isSendingNowRef.current) return;
    const stopGeneration = stopGenerationRef.current;
    resetAutoContinueCount?.();

    // Set flag to prevent auto-processing from interfering
    isSendingNowRef.current = true;

    // Reset manual stop flag when using Send Now
    hasManuallyStoppedRef.current = false;
    if (agentSteeringEnabled)
      captureAuthenticatedEvent("agent_follow_up", {
        telemetry_version: 1,
        action: "queued_sent_now",
        follow_up_id: messageId,
        held: !!message.held,
        from_steer: !!message.fromSteer,
        run_active: hasActiveRunToReplace(),
      });

    try {
      setIsAutoResuming(false);
      if (!message.deliveryStatus && hasActiveRunToReplace()) {
        if (!(await stopActiveRunForSteer("send_now"))) return;
      }
      await waitForStopInProgress();

      // The row stays editable and removable during the waits above.
      const latest = messageQueueRef.current.find(
        (item) => item.id === messageId,
      );
      if (
        !latest ||
        latest.editId ||
        sendDisabledReasonRef.current ||
        currentChatIdRef.current !== chatId ||
        stopGenerationRef.current !== stopGeneration
      )
        return;
      if (
        sendQueuedMessage &&
        (chatModeRef.current === "agent" || message.deliveryStatus)
      ) {
        const settings = retryAction ?? {
          mode: chatModeRef.current,
          sandboxPreference,
          agentPermissionMode: agentPermissionModeRef.current,
          selectedModel: requestSelectedModelRef.current,
        };
        await sendQueuedMessage(messageId, {
          mode: settings.mode,
          sandboxPreference: settings.sandboxPreference,
          agentPermissionMode: settings.agentPermissionMode,
          selectedModel: options.selectedModel ?? settings.selectedModel,
          ...(options.limitRescue && { limitRescue: options.limitRescue }),
        });
        return;
      }

      // Send the queued message immediately
      const validFiles = latest.files || [];
      const messagePayload: any = {};

      // Only add text if it exists
      if (latest.text) {
        messagePayload.text = latest.text;
      }

      // Only add files if they exist
      if (validFiles.length > 0) {
        messagePayload.files = validFiles;
      }

      messagePayload.metadata = { createdAt: latest.timestamp };
      const body = {
        mode: chatModeRef.current,
        sandboxPreference,
        agentPermissionMode: agentPermissionModeRef.current,
        selectedModel: requestSelectedModel,
      };

      // The server can refuse a free Ask before it is saved. Retire the queued
      // item only once /api/chat admits it; otherwise keep it and hold
      // automatic delivery so it is not replayed.
      if (
        chatModeRef.current === "ask" &&
        subscriptionRef.current === "free" &&
        sendAdmittedMessage
      ) {
        let admitted = false;
        try {
          await sendAdmittedMessage(
            messagePayload,
            {
              body,
              onAdmitted: () => {
                admitted = true;
                removeQueuedMessage(messageId);
              },
            },
            "ask",
          );
        } catch (error) {
          toast.error(
            error instanceof Error && error.message
              ? error.message
              : "Your queued message was not sent. It is still queued.",
          );
        }
        if (!admitted) hasManuallyStoppedRef.current = true;
        return;
      }

      // Keep the queued message available if stopping fails.
      removeQueuedMessage(messageId);

      runChatAction("send queued message", () =>
        sendMessage(messagePayload, { body }),
      );
    } catch (error) {
      console.error("Failed to send queued message:", error);
      toast.error("Could not steer the Agent run. Please try again.");
    } finally {
      // Clear flag after a brief delay to allow status to change
      setTimeout(() => {
        isSendingNowRef.current = false;
        setSendNowReleaseVersion((version) => version + 1);
      }, 200);
    }
  };

  const handleSendNowRef = useCommittedRef(handleSendNow);
  useEffect(() => {
    if (!summarySteer || summarySteer.chatId !== chatId) return;
    const message = messageQueue.find(
      (item) => item.id === summarySteer.messageId,
    );
    if (!message) {
      setSummarySteer(null);
      return;
    }
    if (
      isSummarizing ||
      sendDisabledReason ||
      message.editId ||
      editingQueuedMessageId != null ||
      hasManuallyStoppedRef.current ||
      isSendingNowRef.current ||
      // Keep the deferred send until the server's queued message has a run.
      messageQueue.some((queued) => queued.dispatching)
    ) {
      return;
    }

    setSummarySteer(null);
    // A deferred Retry belongs to the chat visit that captured its settings.
    if (summarySteer.retryAction && !summarySteer.retryAction.ownsChat())
      return;
    // Use the latest handler/messages/todos after the completion event, rather
    // than the snapshot from when the user submitted during compaction. A
    // Retry keeps the settings it captured; Send Now uses the latest ones.
    void handleSendNowRef.current(
      message.id,
      summarySteer.options,
      summarySteer.retryAction,
      { allowSteer: false },
    );
  }, [
    summarySteer,
    chatId,
    isSummarizing,
    sendDisabledReason,
    editingQueuedMessageId,
    hasManuallyStoppedRef,
    messageQueue,
    handleSendNowRef,
    isSendingNowRef,
    sendNowReleaseVersion,
  ]);

  return {
    hasPendingSummarySteer: summarySteer?.chatId === chatId,
    /** Changes when Send Now releases the queue hold. */
    sendNowReleaseVersion,
    /** The follow-up this tab last submitted during an active run. */
    submittedFollowUp,
    handleSubmit,
    handleSendRetestReminder,
    handleStop,
    handleRegenerate,
    handleRetry,
    handleEditMessage,
    handleSendNow,
    handleContinue,
  };
};
