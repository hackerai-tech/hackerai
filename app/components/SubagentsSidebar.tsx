"use client";

import {
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useMutation,
  usePaginatedQuery,
  useQueries,
  useQuery,
} from "convex/react";
import { ConvexError } from "convex/values";
import {
  ArrowLeft,
  Ban,
  Bot,
  CheckCircle2,
  CircleAlert,
  LoaderCircle,
  Minimize2,
  RefreshCw,
} from "lucide-react";
import type { UIMessage } from "ai";
import { toast } from "sonner";

import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type {
  ChatMessage,
  ChatStatus,
  SidebarSubagentOrigin,
  SidebarSubagents,
} from "@/types/chat";
import { ToolSidebarOriginProvider } from "@/app/contexts/ToolSidebarOriginContext";
import { AgentActivityRow } from "./AgentActivityRow";
import { AgentToolGroupRow } from "./AgentToolGroupRow";
import { FeedbackInput } from "./FeedbackInput";
import { MessageActions } from "./MessageActions";
import { MemoizedMarkdown } from "./MemoizedMarkdown";
import { SubagentSkillBadges } from "./SubagentSkillBadges";
import { useSubagentRealtime } from "@/app/hooks/useSubagentRealtime";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { hasOpenShortcutOverlay } from "@/lib/keyboard-shortcuts";
import {
  SUBAGENT_ACTIVE_STATUSES,
  type SubagentStatus,
} from "@/lib/ai/subagents/status-constants";
import type { SubagentProfile } from "@/lib/ai/subagents/contracts";
import { toSubagentHandle } from "@/lib/ai/subagents/agent-handle";
import { extractMessageText } from "@/lib/utils/message-utils";
import { extractSidebarContentFromMessage } from "@/lib/utils/sidebar-utils";
import { useVisibleSecondTick } from "@/lib/utils/visual-activity";
import {
  projectAgentWorkParts,
  projectAgentWorkTimelineItems,
} from "./worked-for-parts";

type ChildSummary = {
  subagent_id: string;
  parent_message_id: string;
  parent_trigger_run_id: string;
  parent_tool_call_id: string;
  trigger_run_id?: string;
  profile: SubagentProfile;
  status: SubagentStatus;
  name?: string;
  objective?: string;
  skills?: string[];
  title?: string;
  subtitle?: string;
  candidate?: { title: string; affected_asset: string };
  summary?: string;
  verdict?: "confirmed" | "rejected" | "inconclusive";
  confidence?: "low" | "medium" | "high";
  failure_code?: string;
  failure_reason?: string;
  cancel_reason?: string;
  cost_dollars?: number;
  step_count?: number;
  created_at: number;
  started_at?: number;
  completed_at?: number;
};

type TranscriptMessage = UIMessage & {
  persistedMessageId?: Id<"subagent_messages">;
  feedbackType?: "positive" | "negative";
  createdAt?: number;
  messageSource?: "parent_update";
  messageType?: "query" | "instruction" | "information";
  priority?: "low" | "normal" | "high" | "urgent";
  isEvidenceWarning?: boolean;
};

const isActive = (status: SubagentStatus) =>
  SUBAGENT_ACTIVE_STATUSES.has(status);

const formatElapsed = (start: number, end: number): string => {
  const seconds = Math.max(0, Math.floor((end - start) / 1_000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes > 0 ? `${minutes}m ${remainder}s` : `${remainder}s`;
};

// Keep clock ticks in the label so they do not rerender the sidebar, rows,
// or the selected child's transcript and subscriptions.
const ElapsedTime = ({
  child,
  shown = true,
}: {
  child: ChildSummary;
  shown?: boolean;
}) => {
  const [fallbackNow] = useState(Date.now);
  const active = isActive(child.status);
  const completedAt = child.completed_at;
  const shouldTick = shown && active && completedAt === undefined;
  const now = useVisibleSecondTick(shouldTick);

  return formatElapsed(
    child.started_at ?? child.created_at,
    completedAt ?? (shouldTick ? now : fallbackNow),
  );
};

const statusLabel = (child: ChildSummary): string =>
  ({
    queued: "Queued",
    running: "Working",
    finalizing: "Finishing",
    completed: "Done",
    failed: "Failed",
    canceled: "Canceled",
    timed_out: "Timed out",
  })[child.status];

const outcomeLabel = (child: ChildSummary): string | null =>
  child.verdict
    ? child.verdict.charAt(0).toUpperCase() + child.verdict.slice(1)
    : null;

const childRowStatusLabel = (child: ChildSummary): string =>
  outcomeLabel(child) ?? statusLabel(child);

const childTitle = (child: ChildSummary): string =>
  child.name ?? child.title ?? child.candidate?.title ?? "Subagent";

const childSubtitle = (child: ChildSummary): string | undefined =>
  child.subtitle ?? child.candidate?.affected_asset;

const cancellationDescription = (child: ChildSummary): string | undefined => {
  switch (child.cancel_reason) {
    case "parent_requested":
      return "Canceled by the parent agent.";
    case "user_canceled_child":
      return "Canceled by you.";
    case "parent_run_ended":
    case "agent-run-ended":
      return "Canceled when the parent Agent run ended.";
    case "parent_canceled":
      return "Canceled when the parent Agent run was canceled.";
    case "parent_run_failed":
      return "Canceled when the parent Agent run failed.";
    case "chat_deleted":
      return "Canceled because the chat was deleted.";
    case "all_chats_deleted":
      return "Canceled because all chats were deleted.";
    case "account_deleted":
      return "Canceled during account deletion.";
    default:
      return child.status === "canceled" ? "Subagent was canceled." : undefined;
  }
};

const childDescription = (child: ChildSummary): string =>
  child.summary ??
  (child.status === "canceled"
    ? cancellationDescription(child)
    : child.failure_reason) ??
  childSubtitle(child) ??
  child.objective ??
  "No task summary yet";

const StatusIcon = ({
  child,
  shown = true,
}: {
  child: ChildSummary;
  shown?: boolean;
}) => {
  if (isActive(child.status)) {
    return (
      <LoaderCircle
        className={`h-5 w-5 text-foreground ${shown ? "animate-spin motion-reduce:animate-none" : ""}`}
        aria-hidden
      />
    );
  }
  if (child.status === "completed") {
    return <CheckCircle2 className="h-5 w-5 text-emerald-500" aria-hidden />;
  }
  if (child.status === "canceled") {
    return <Ban className="h-5 w-5 text-muted-foreground" aria-hidden />;
  }
  return <CircleAlert className="h-5 w-5 text-destructive" aria-hidden />;
};

const ChildRow = ({
  child,
  shown = true,
  onOpen,
}: {
  child: ChildSummary;
  shown?: boolean;
  onOpen: () => void;
}) => (
  <button
    type="button"
    onClick={onOpen}
    className="flex w-full items-center gap-3 rounded-lg px-1 py-3 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    aria-label={`Open ${childTitle(child)}, ${childRowStatusLabel(child)}`}
  >
    <div className="flex h-9 w-9 shrink-0 items-center justify-center">
      <StatusIcon child={child} shown={shown} />
    </div>
    <div className="min-w-0 flex-1">
      <div
        dir="auto"
        className="truncate text-[15px] font-medium text-foreground"
        title={childTitle(child)}
      >
        {childTitle(child)}
      </div>
      <p
        dir="auto"
        className="mt-1 truncate text-sm text-muted-foreground"
        title={childDescription(child)}
      >
        {childDescription(child)}
      </p>
    </div>
    <div className="ml-2 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
      <div>{childRowStatusLabel(child)}</div>
      <div className="mt-1">
        <ElapsedTime child={child} shown={shown} />
      </div>
    </div>
  </button>
);

const feedbackErrorMessage = (error: unknown): string => {
  if (error instanceof ConvexError) {
    return (
      (error.data as { message?: string })?.message ??
      error.message ??
      "Failed to save feedback"
    );
  }
  return error instanceof Error
    ? error.message
    : "Failed to save feedback. Please try again.";
};

const COMPLETION_ANNOUNCEMENT_PATTERN =
  /^(?:the )?(?:validation|task|work) is (?:complete|completed|finished)\.(?:\s+(?:the )?(?:finding|result|task) is (?:confirmed|rejected|inconclusive|complete|completed)(?: with (?:low|medium|high) confidence)?\.)?$/i;

const normalizeCompletionAnnouncement = (value: string): string =>
  value.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();

const getVisibleAssistantParts = (
  parts: UIMessage["parts"],
  completed: boolean,
): UIMessage["parts"] => {
  if (!completed) return parts;

  const visibleParts: UIMessage["parts"] = [];
  parts.forEach((part, index) => {
    if (part.type !== "text") {
      visibleParts.push(part);
      return;
    }

    const paragraphs = part.text.trim().split(/\n\s*\n/);
    if (
      paragraphs.length === 0 ||
      !COMPLETION_ANNOUNCEMENT_PATTERN.test(
        normalizeCompletionAnnouncement(paragraphs[0] ?? ""),
      )
    ) {
      visibleParts.push(part);
      return;
    }

    const remainingText = paragraphs.slice(1).join("\n\n").trim();
    if (remainingText) {
      visibleParts.push({ ...part, text: remainingText });
      return;
    }

    const hasLaterText = parts
      .slice(index + 1)
      .some((candidate) => candidate.type === "text" && candidate.text.trim());
    if (!hasLaterText) visibleParts.push(part);
  });
  return visibleParts;
};

const hasRenderableTranscriptParts = (parts: UIMessage["parts"]): boolean =>
  parts.some((part) => {
    if (part.type === "text" || part.type === "reasoning") {
      return part.text.trim().length > 0;
    }
    return part.type === "data-summarization" || part.type.startsWith("tool-");
  });

const emptyActivityDescription = (child: ChildSummary): string => {
  switch (child.status) {
    case "canceled":
      return "Canceled before any activity was recorded.";
    case "completed":
      return "Finished without recorded activity.";
    case "failed":
      return "Stopped before any activity was recorded.";
    case "timed_out":
      return "Timed out before any activity was recorded.";
    default:
      return "Waiting for activity…";
  }
};

const SubagentMessageActions = memo(function SubagentMessageActions({
  messageId,
  messageText,
  createdAt,
  existingFeedback,
  isHovered,
  isLastAssistantMessage,
}: {
  messageId: Id<"subagent_messages">;
  messageText: string;
  createdAt?: number;
  existingFeedback?: "positive" | "negative";
  isHovered: boolean;
  isLastAssistantMessage: boolean;
}) {
  const saveFeedback = useMutation(api.subagents.setMessageFeedback);
  const [feedback, setFeedback] = useState<"positive" | "negative" | null>(
    existingFeedback ?? null,
  );
  const [isAwaitingDetails, setIsAwaitingDetails] = useState(false);
  const saveInFlight = useRef(false);

  const handleFeedback = async (type: "positive" | "negative") => {
    if (saveInFlight.current) return;
    if (type === "positive" && feedback === "positive") return;
    if (type === "negative" && feedback === "negative") {
      setIsAwaitingDetails(true);
      return;
    }

    saveInFlight.current = true;
    try {
      const result = await saveFeedback({
        messageId,
        feedbackType: type,
      });
      if (result === "not_found") {
        toast.error("That subagent message is no longer available.");
        return;
      }
      setFeedback(type);
      if (type === "positive") {
        setIsAwaitingDetails(false);
        toast.success("Thank you for your feedback!");
      } else {
        setIsAwaitingDetails(true);
      }
    } catch (error) {
      console.error("Failed to save subagent feedback:", error);
      toast.error(feedbackErrorMessage(error));
    } finally {
      saveInFlight.current = false;
    }
  };

  const handleFeedbackSubmit = async (details: string) => {
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    try {
      const result = await saveFeedback({
        messageId,
        feedbackType: "negative",
        feedbackDetails: details,
      });
      if (result === "not_found") {
        toast.error("That subagent message is no longer available.");
        return;
      }
      setFeedback("negative");
      setIsAwaitingDetails(false);
      toast.success("Thank you for your feedback!");
    } catch (error) {
      console.error("Failed to save subagent feedback details:", error);
      toast.error(feedbackErrorMessage(error));
    } finally {
      saveInFlight.current = false;
    }
  };

  return (
    <div className="mt-2">
      <MessageActions
        messageText={messageText}
        isUser={false}
        isLastAssistantMessage={isLastAssistantMessage}
        canRegenerate={false}
        onRegenerate={() => undefined}
        onEdit={() => undefined}
        canEdit={false}
        isHovered={isHovered}
        isEditing={false}
        messageCreatedAt={createdAt}
        status="ready"
        onFeedback={(type) => void handleFeedback(type)}
        existingFeedback={feedback}
        isAwaitingFeedbackDetails={isAwaitingDetails}
      />
      {isAwaitingDetails && (
        <FeedbackInput
          onSend={handleFeedbackSubmit}
          onCancel={() => setIsAwaitingDetails(false)}
        />
      )}
    </div>
  );
});

const SubagentTranscriptParts = memo(function SubagentTranscriptParts({
  active,
  completed,
  isLastMessage,
  isParentUpdate,
  message,
}: {
  active: boolean;
  completed: boolean;
  isLastMessage: boolean;
  isParentUpdate: boolean;
  message: TranscriptMessage;
}) {
  const parts = useMemo(
    () =>
      isParentUpdate
        ? message.parts
        : getVisibleAssistantParts(message.parts, completed),
    [completed, isParentUpdate, message.parts],
  );
  const visibleMessage = useMemo(
    () => ({ ...message, parts }) as ChatMessage,
    [message, parts],
  );
  const partIndexes = useMemo(() => parts.map((_, index) => index), [parts]);
  const projection = useMemo(
    () => projectAgentWorkParts(visibleMessage.parts, partIndexes),
    [partIndexes, visibleMessage.parts],
  );
  const timelineItems = useMemo(
    () =>
      projectAgentWorkTimelineItems({
        activities: projection.activities,
        messageSettled: !active || !isLastMessage,
        parts: visibleMessage.parts,
        workPartIndexes: partIndexes,
      }),
    [
      active,
      isLastMessage,
      partIndexes,
      projection.activities,
      visibleMessage.parts,
    ],
  );
  const status: ChatStatus = active && isLastMessage ? "streaming" : "ready";

  return timelineItems.map((item) => {
    if (item.kind === "tool-group") {
      return (
        <AgentToolGroupRow
          key={item.id}
          activities={item.activities}
          isLastMessage={isLastMessage}
          message={visibleMessage}
          settled={item.settled}
          status={status}
          summary={item.summary}
          terminalChunksByToolCallId={projection.terminalChunksByToolCallId}
        />
      );
    }

    return (
      <AgentActivityRow
        key={item.id}
        deferReasoningCollapseUntilParent={false}
        isLastMessage={isLastMessage}
        keepLatestReasoningOpenDuringStreaming
        suppressReasoningAutoOpen={false}
        message={visibleMessage}
        part={item.part}
        partIndex={item.partIndex}
        status={status}
        terminalChunksByToolCallId={projection.terminalChunksByToolCallId}
      />
    );
  });
});

const SUBAGENT_TRANSCRIPT_PAGE_SIZE = 20;

const sameChildSummary = (a: ChildSummary, b: ChildSummary): boolean =>
  a === b ||
  (a.subagent_id === b.subagent_id &&
    a.status === b.status &&
    a.title === b.title &&
    a.name === b.name &&
    a.subtitle === b.subtitle &&
    a.summary === b.summary &&
    a.failure_reason === b.failure_reason &&
    a.cancel_reason === b.cancel_reason &&
    a.completed_at === b.completed_at &&
    a.step_count === b.step_count &&
    a.trigger_run_id === b.trigger_run_id &&
    a.parent_message_id === b.parent_message_id);

const samePersistedMessages = <
  T extends {
    message_id: Id<"subagent_messages">;
    sequence: number;
    updated_at: number;
    feedback_type?: "positive" | "negative";
    parts: unknown[];
  },
>(
  a: T[],
  b: T[],
): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every(
      (msg, index) =>
        msg.message_id === b[index].message_id &&
        msg.sequence === b[index].sequence &&
        msg.updated_at === b[index].updated_at &&
        msg.feedback_type === b[index].feedback_type &&
        msg.parts.length === b[index].parts.length,
    ));

const mergePersistedMessages = <
  T extends {
    message_id: Id<"subagent_messages">;
    sequence: number;
    created_at: number;
  },
>(
  retained: T[] | undefined,
  live: T[],
  isExhausted: boolean,
): T[] => {
  if (!retained?.length || isExhausted || live.length === 0) {
    return live;
  }
  const liveIds = new Set(live.map((message) => message.message_id));
  const oldestLive = live[0];
  const earlierRetained = retained.filter(
    (message) =>
      !liveIds.has(message.message_id) &&
      (message.created_at < oldestLive.created_at ||
        (message.created_at === oldestLive.created_at &&
          message.sequence < oldestLive.sequence)),
  );
  if (earlierRetained.length === 0) {
    return live;
  }
  return [...earlierRetained, ...live];
};

const Transcript = memo(function Transcript({
  child,
  sidebarContent,
  shown = true,
}: {
  child: ChildSummary;
  sidebarContent: SidebarSubagents;
  shown?: boolean;
}) {
  const transcriptOpenedAt = useRef(0);
  const resolvedTelemetrySent = useRef(false);
  const failureTelemetryCategories = useRef(new Set<string>());
  const persistedQuery = usePaginatedQuery(
    api.subagents.getMessagesOwnedPaginated,
    shown ? { subagentId: child.subagent_id } : "skip",
    { initialNumItems: SUBAGENT_TRANSCRIPT_PAGE_SIZE },
  );
  const livePersisted = useMemo(
    () =>
      !shown || persistedQuery.status === "LoadingFirstPage"
        ? undefined
        : [...persistedQuery.results].sort(
            (a, b) => a.created_at - b.created_at || a.sequence - b.sequence,
          ),
    [persistedQuery.results, persistedQuery.status, shown],
  );
  const [retainedPersisted, setRetainedPersisted] = useState<{
    subagentId: string;
    messages: NonNullable<typeof livePersisted>;
  } | null>(null);
  const cachedPersisted =
    retainedPersisted?.subagentId === child.subagent_id
      ? retainedPersisted.messages
      : undefined;
  const mergedLivePersisted = useMemo(
    () =>
      livePersisted === undefined
        ? undefined
        : mergePersistedMessages(
            cachedPersisted,
            livePersisted,
            persistedQuery.status === "Exhausted",
          ),
    [cachedPersisted, livePersisted, persistedQuery.status],
  );
  if (
    mergedLivePersisted !== undefined &&
    (retainedPersisted?.subagentId !== child.subagent_id ||
      !samePersistedMessages(retainedPersisted.messages, mergedLivePersisted))
  ) {
    setRetainedPersisted({
      subagentId: child.subagent_id,
      messages: mergedLivePersisted,
    });
  }
  // Retain the last loaded transcript (and earlier pages older than a reloaded
  // page 1) while hidden or re-subscribing so mounted feedback drafts survive
  // tab switches with zero active WS subscriptions while hidden.
  const persisted = mergedLivePersisted ?? cachedPersisted;
  const active = isActive(child.status);
  const hasPersistedAssistant = persisted?.some(
    (message) => message.role === "assistant",
  );
  const shouldReplayTerminalStream =
    child.status !== "canceled" &&
    livePersisted !== undefined &&
    !hasPersistedAssistant;
  const {
    message: liveMessage,
    state,
    retry,
  } = useSubagentRealtime({
    subagentId: child.subagent_id,
    enabled:
      shown && !!child.trigger_run_id && (active || shouldReplayTerminalStream),
  });

  const savedMessages = useMemo(
    () =>
      (persisted ?? []).map((message): TranscriptMessage => ({
        id: `${child.subagent_id}-${message.sequence}`,
        role: message.role,
        parts: message.parts as UIMessage["parts"],
        persistedMessageId: message.message_id,
        feedbackType: message.feedback_type,
        createdAt: message.created_at,
        messageSource: message.message_source,
        messageType: message.message_type,
        priority: message.priority,
        // The runtime reserves the final sequence of each continuation for its
        // evidence notice. Keep these persisted notices out of response feedback.
        isEvidenceWarning:
          message.role === "assistant" &&
          message.sequence % 10_000 === 9_999 &&
          (message.parts as UIMessage["parts"]).some(
            (part) =>
              part.type === "text" &&
              part.text.startsWith("Evidence verification warning:"),
          ),
      })),
    [child.subagent_id, persisted],
  );
  const messages = useMemo(
    () =>
      liveMessage && !hasPersistedAssistant
        ? [...savedMessages, liveMessage as TranscriptMessage]
        : savedMessages,
    [hasPersistedAssistant, liveMessage, savedMessages],
  );
  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (message) =>
          hasRenderableTranscriptParts(message.parts) &&
          (message.role === "assistant" ||
            (message.role === "user" &&
              message.messageSource === "parent_update")),
      ),
    [messages],
  );
  const liveToolCallId = useMemo(() => {
    if (!active) return undefined;
    for (let index = visibleMessages.length - 1; index >= 0; index--) {
      const items = extractSidebarContentFromMessage(visibleMessages[index]);
      if (items.length > 0) {
        return items[items.length - 1]?.toolCallId;
      }
    }
    return undefined;
  }, [active, visibleMessages]);
  const latestResponseId = useMemo(() => {
    for (let index = visibleMessages.length - 1; index >= 0; index--) {
      const candidate = visibleMessages[index];
      if (
        candidate.role === "assistant" &&
        !candidate.isEvidenceWarning &&
        extractMessageText(candidate.parts).trim().length > 0
      ) {
        return candidate.id;
      }
    }
    return undefined;
  }, [visibleMessages]);
  const toolSidebarOrigin = useMemo<SidebarSubagentOrigin>(
    () => ({
      kind: "subagent",
      subagentId: child.subagent_id,
      liveToolCallId,
      returnContent: {
        ...sidebarContent,
        selectedSubagentId: child.subagent_id,
      },
    }),
    [child.subagent_id, liveToolCallId, sidebarContent],
  );
  const [hoveredMessageId, setHoveredMessageId] = useState<string | null>(null);

  useEffect(() => {
    transcriptOpenedAt.current = Date.now();
    resolvedTelemetrySent.current = false;
    failureTelemetryCategories.current.clear();
  }, [child.subagent_id]);

  useEffect(() => {
    if (shown && !resolvedTelemetrySent.current) {
      transcriptOpenedAt.current = Date.now();
    }
  }, [shown]);

  useEffect(() => {
    if (!shown || persisted !== undefined) return;
    const timeout = window.setTimeout(() => {
      if (failureTelemetryCategories.current.has("persisted_load_timeout")) {
        return;
      }
      failureTelemetryCategories.current.add("persisted_load_timeout");
      captureAuthenticatedEvent("subagent_transcript_failed", {
        subagent_id: child.subagent_id,
        parent_trigger_run_id: child.parent_trigger_run_id,
        profile: child.profile,
        status: child.status,
        error_category: "persisted_load_timeout",
        active,
        load_latency_ms: Date.now() - transcriptOpenedAt.current,
      });
    }, 10_000);
    return () => window.clearTimeout(timeout);
  }, [
    active,
    child.parent_trigger_run_id,
    child.profile,
    child.status,
    child.subagent_id,
    persisted,
    shown,
  ]);

  useEffect(() => {
    if (state !== "error") return;
    const errorCategory = "realtime_disconnected";
    if (failureTelemetryCategories.current.has(errorCategory)) return;
    failureTelemetryCategories.current.add(errorCategory);
    captureAuthenticatedEvent("subagent_transcript_failed", {
      subagent_id: child.subagent_id,
      parent_trigger_run_id: child.parent_trigger_run_id,
      profile: child.profile,
      status: child.status,
      error_category: errorCategory,
      active,
      has_persisted_activity: visibleMessages.length > 0,
      activity_message_count: visibleMessages.length,
      load_latency_ms: Date.now() - transcriptOpenedAt.current,
    });
  }, [
    active,
    child.parent_trigger_run_id,
    child.profile,
    child.status,
    child.subagent_id,
    state,
    visibleMessages.length,
  ]);

  useEffect(() => {
    if (!shown || livePersisted === undefined || resolvedTelemetrySent.current)
      return;
    const hasActivity = visibleMessages.length > 0;
    const source = hasActivity
      ? hasPersistedAssistant
        ? "persisted"
        : liveMessage
          ? "live"
          : "persisted"
      : state === "error"
        ? "error_fallback"
        : active
          ? state === "live" || state === "complete"
            ? "live_empty"
            : null
          : "empty_terminal";
    if (!source) return;

    const reportResolved = () => {
      if (resolvedTelemetrySent.current) return;
      resolvedTelemetrySent.current = true;
      captureAuthenticatedEvent("subagent_transcript_resolved", {
        subagent_id: child.subagent_id,
        parent_trigger_run_id: child.parent_trigger_run_id,
        profile: child.profile,
        status: child.status,
        source,
        active,
        has_activity: hasActivity,
        activity_message_count: visibleMessages.length,
        realtime_state: state,
        load_latency_ms: Date.now() - transcriptOpenedAt.current,
      });
    };

    if (source === "empty_terminal") {
      const timeout = window.setTimeout(reportResolved, 1_500);
      return () => window.clearTimeout(timeout);
    }
    reportResolved();
  }, [
    active,
    child.parent_trigger_run_id,
    child.profile,
    child.status,
    child.subagent_id,
    hasPersistedAssistant,
    liveMessage,
    livePersisted,
    shown,
    state,
    visibleMessages.length,
  ]);

  if (persisted === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        Loading transcript…
      </div>
    );
  }

  return (
    <ToolSidebarOriginProvider origin={toolSidebarOrigin}>
      <div
        className="min-h-0 flex-1 overflow-y-auto px-3 py-4"
        aria-live={active ? "polite" : "off"}
        aria-label="Subagent transcript and tool activity"
      >
        <div className="space-y-5">
          <section className="min-w-0">
            <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Task
            </div>
            <div className="break-words text-sm text-foreground">
              <MemoizedMarkdown
                content={child.objective ?? childTitle(child)}
              />
            </div>
          </section>
          <SubagentSkillBadges skills={child.skills} />
          {visibleMessages.length === 0 && state !== "error" && (
            <section className="min-w-0">
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Activity
              </div>
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                {(active || state === "connecting") && (
                  <LoaderCircle
                    className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"
                    aria-hidden
                  />
                )}
                {state === "connecting"
                  ? "Connecting to activity…"
                  : emptyActivityDescription(child)}
              </p>
            </section>
          )}
          {state === "error" && active && (
            <section className="min-w-0 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <p className="text-destructive">Live activity disconnected.</p>
              <button
                type="button"
                onClick={retry}
                className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                Reconnect
              </button>
            </section>
          )}
          {state === "error" && !active && visibleMessages.length === 0 && (
            <section className="min-w-0">
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Activity
              </div>
              <p className="text-sm text-muted-foreground">
                Activity is unavailable. The final status above is still
                authoritative.
              </p>
            </section>
          )}
          {(persistedQuery.status === "CanLoadMore" ||
            persistedQuery.status === "LoadingMore") && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() =>
                  persistedQuery.loadMore(SUBAGENT_TRANSCRIPT_PAGE_SIZE)
                }
                disabled={persistedQuery.status === "LoadingMore"}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                {persistedQuery.status === "LoadingMore" ? (
                  <>
                    <LoaderCircle
                      className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                      aria-hidden
                    />
                    Loading earlier messages…
                  </>
                ) : (
                  "Load earlier messages"
                )}
              </button>
            </div>
          )}
          {visibleMessages.map((message) => {
            if (message.isEvidenceWarning) {
              return (
                <section
                  key={message.id}
                  role="note"
                  aria-label="Evidence verification warning"
                  className="min-w-0 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm"
                >
                  <div className="mb-1 flex items-center gap-2 font-medium">
                    <CircleAlert
                      className="h-4 w-4 shrink-0 text-amber-500"
                      aria-hidden
                    />
                    Evidence could not be verified
                  </div>
                  <div className="break-words text-muted-foreground">
                    <MemoizedMarkdown
                      content={extractMessageText(message.parts).replace(
                        /^Evidence verification warning:\s*/,
                        "",
                      )}
                    />
                  </div>
                </section>
              );
            }
            const isParentUpdate = message.messageSource === "parent_update";
            const isCompleted = child.status === "completed";
            const messageText =
              !isParentUpdate && message.persistedMessageId
                ? extractMessageText(
                    getVisibleAssistantParts(message.parts, isCompleted),
                  )
                : "";
            const isLastMessage =
              message === visibleMessages[visibleMessages.length - 1];
            return (
              <section
                key={message.id}
                className="min-w-0"
                onMouseEnter={() => setHoveredMessageId(message.id)}
                onMouseLeave={() =>
                  setHoveredMessageId((current) =>
                    current === message.id ? null : current,
                  )
                }
              >
                <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {isParentUpdate
                    ? `Parent update${message.priority && message.priority !== "normal" ? ` · ${message.priority}` : ""}`
                    : "Subagent"}
                </div>
                <div className="min-w-0 space-y-2 overflow-hidden text-sm text-foreground">
                  <SubagentTranscriptParts
                    active={active}
                    completed={isCompleted}
                    isLastMessage={isLastMessage}
                    isParentUpdate={isParentUpdate}
                    message={message}
                  />
                </div>
                {!isParentUpdate &&
                  message.persistedMessageId &&
                  messageText.trim().length > 0 && (
                    <SubagentMessageActions
                      messageId={message.persistedMessageId}
                      messageText={messageText}
                      createdAt={message.createdAt}
                      existingFeedback={message.feedbackType}
                      isHovered={hoveredMessageId === message.id}
                      isLastAssistantMessage={message.id === latestResponseId}
                    />
                  )}
              </section>
            );
          })}
        </div>
      </div>
    </ToolSidebarOriginProvider>
  );
});

/** Matches an exact child id first, then a unique model-facing short handle. */
const matchRun = (
  runs: ChildSummary[] | undefined,
  id: string,
): ChildSummary | null => {
  if (!runs) return null;
  const exact = runs.find((child) => child.subagent_id === id);
  if (exact) return exact;
  const handleMatches = runs.filter(
    (child) => toSubagentHandle(child.subagent_id) === id,
  );
  return handleMatches.length === 1 ? handleMatches[0] : null;
};

/**
 * Records first opens and abandonment of the child shown in a detail view.
 * A view lasts while the child is shown. Closing its host (unmounting, or
 * closing Computer) during a view records abandonment once; switching to
 * another view ends it silently, like returning to the list.
 */
const useSubagentDetailTelemetry = (
  selected: ChildSummary | null,
  shown = true,
  hostOpen = true,
) => {
  const openedChildren = useRef(new Set<string>());
  const selectedForCleanup = useRef<ChildSummary | null>(null);
  const selectedOpenedAt = useRef<{ id: string; at: number } | null>(null);
  const viewEnded = useRef(!shown);
  const wasShown = useRef(shown);

  useEffect(() => {
    if (shown) {
      selectedForCleanup.current = selected;
    }
  }, [selected, shown]);

  const recordAbandonment = useRef(() => {
    if (viewEnded.current) return;
    // The view ends even when the child is still loading, so it cannot be recorded later.
    viewEnded.current = true;
    const child = selectedForCleanup.current;
    if (!child || !isActive(child.status)) return;
    const openedAt = selectedOpenedAt.current;
    captureAuthenticatedEvent("subagent_abandoned", {
      subagent_id: child.subagent_id,
      parent_trigger_run_id: child.parent_trigger_run_id,
      profile: child.profile,
      status: child.status,
      open_duration_ms:
        Date.now() -
        (openedAt?.id === child.subagent_id ? openedAt.at : child.created_at),
    });
  });

  useEffect(() => {
    const record = recordAbandonment.current;
    return () => record();
  }, []);

  useEffect(() => {
    if (wasShown.current === shown) return;
    wasShown.current = shown;
    if (!shown) {
      if (hostOpen) viewEnded.current = true;
      else recordAbandonment.current();
      return;
    }
    // Showing the child again starts a new view.
    viewEnded.current = false;
    if (selectedOpenedAt.current) selectedOpenedAt.current.at = Date.now();
  }, [hostOpen, shown]);

  useEffect(() => {
    if (!selected) return;
    if (selectedOpenedAt.current?.id !== selected.subagent_id) {
      selectedOpenedAt.current = { id: selected.subagent_id, at: Date.now() };
    }
    if (openedChildren.current.has(selected.subagent_id)) return;
    openedChildren.current.add(selected.subagent_id);
    captureAuthenticatedEvent("subagent_opened", {
      subagent_id: selected.subagent_id,
      parent_trigger_run_id: selected.parent_trigger_run_id,
      profile: selected.profile,
      status: selected.status,
      open_latency_ms: Date.now() - selected.created_at,
    });
  }, [selected]);
};

const useListOpenedTelemetry = (parentMessageId: string, resolved = true) => {
  const recordedParentIds = useRef(new Set<string>());
  useEffect(() => {
    if (!resolved || recordedParentIds.current.has(parentMessageId)) return;
    recordedParentIds.current.add(parentMessageId);
    captureAuthenticatedEvent("subagent_sidebar_opened", {
      parent_message_id: parentMessageId,
      view: "list",
    });
  }, [parentMessageId, resolved]);
};

const RunSections = ({
  runs,
  shown = true,
  onOpen,
}: {
  runs: ChildSummary[] | undefined;
  shown?: boolean;
  onOpen: (child: ChildSummary) => void;
}) => {
  if (runs === undefined) {
    return (
      <div className="flex h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle
          className={`h-4 w-4 ${shown ? "animate-spin motion-reduce:animate-none" : ""}`}
          aria-hidden
        />
        Loading subagents…
      </div>
    );
  }
  const active = runs.filter((child) => isActive(child.status));
  const done = runs.filter((child) => !isActive(child.status));
  return (
    <div className="space-y-9">
      <section aria-labelledby="active-subagents-heading">
        <h3
          id="active-subagents-heading"
          aria-label={`Active · ${active.length}`}
          className="text-sm font-medium text-muted-foreground"
        >
          Active <span aria-hidden>·</span>{" "}
          <span className="tabular-nums">{active.length}</span>
        </h3>
        <div className="mt-4 space-y-1">
          {active.length > 0 ? (
            active.map((child) => (
              <ChildRow
                key={child.subagent_id}
                child={child}
                shown={shown}
                onOpen={() => onOpen(child)}
              />
            ))
          ) : (
            <p className="px-1 text-sm text-muted-foreground">
              No active subagents
            </p>
          )}
        </div>
      </section>
      <section aria-labelledby="done-subagents-heading">
        <h3
          id="done-subagents-heading"
          aria-label={`Done · ${done.length}`}
          className="text-sm font-medium text-muted-foreground"
        >
          Done <span aria-hidden>·</span>{" "}
          <span className="tabular-nums">{done.length}</span>
        </h3>
        <div className="mt-4 space-y-1">
          {done.length > 0 ? (
            done.map((child) => (
              <ChildRow
                key={child.subagent_id}
                child={child}
                shown={shown}
                onOpen={() => onOpen(child)}
              />
            ))
          ) : (
            <p className="px-1 text-sm text-muted-foreground">
              Completed subagents will appear here
            </p>
          )}
        </div>
      </section>
    </div>
  );
};

const RunStatus = ({
  child,
  shown = true,
}: {
  child: ChildSummary;
  shown?: boolean;
}) => {
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const cancel = async () => {
    if (!isActive(child.status)) return;
    setCanceling(true);
    setCancelError(null);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(
        `/api/subagents/${encodeURIComponent(child.subagent_id)}/cancel`,
        { method: "POST", signal: controller.signal },
      );
      if (!response.ok) throw new Error("Cancel failed");
    } catch {
      setCancelError("Could not cancel this subagent. Try again.");
    } finally {
      window.clearTimeout(timeout);
      setCanceling(false);
    }
  };

  return (
    <div className="border-b border-border/30 px-1 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <StatusIcon child={child} shown={shown} />
          <span className="font-medium">{statusLabel(child)}</span>
          <span className="text-muted-foreground">·</span>
          <span className="tabular-nums text-muted-foreground">
            <ElapsedTime key={child.subagent_id} child={child} shown={shown} />
          </span>
          {outcomeLabel(child) && (
            <>
              <span className="text-muted-foreground">·</span>
              <span className="text-muted-foreground">
                {outcomeLabel(child)}
              </span>
            </>
          )}
        </div>
        {isActive(child.status) && (
          <button
            type="button"
            onClick={cancel}
            disabled={canceling}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Ban className="h-3.5 w-3.5" aria-hidden />
            {canceling ? "Canceling…" : "Cancel"}
          </button>
        )}
      </div>
      {child.status === "canceled" ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {cancellationDescription(child)}
        </p>
      ) : child.failure_reason ? (
        <p className="mt-2 text-xs text-destructive">{child.failure_reason}</p>
      ) : null}
      {cancelError && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {cancelError}
        </p>
      )}
    </div>
  );
};

export type SubagentTabSummary = {
  title: string;
  status?: SubagentStatus;
};

type TabSummaryRow = {
  subagent_id: string;
  title: string;
  status: SubagentStatus;
};

/** Live labels for Computer tabs: reuse the active turn list and fetch lightweight tab summaries only for other turns. */
export const useSubagentTabSummaries = (
  listParentMessageId: string | undefined,
  subagentIds: string[],
  enabled = true,
): { activeCount: number; summaries: Map<string, SubagentTabSummary> } => {
  const runs = useQuery(
    api.subagents.listForParentMessage,
    enabled && listParentMessageId
      ? { parentMessageId: listParentMessageId }
      : "skip",
  ) as ChildSummary[] | undefined;
  const fallbackIds = useMemo(() => {
    if (!enabled) return [];
    if (listParentMessageId && runs === undefined) return [];
    return subagentIds.filter((subagentId) => !matchRun(runs, subagentId));
  }, [enabled, listParentMessageId, runs, subagentIds]);
  const requests = useMemo(
    () =>
      Object.fromEntries(
        fallbackIds.map((subagentId) => [
          subagentId,
          { query: api.subagents.getTabSummaryOwned, args: { subagentId } },
        ]),
      ),
    [fallbackIds],
  );
  const owned = useQueries(requests) as Record<
    string,
    TabSummaryRow | null | undefined | Error
  >;
  return useMemo(() => {
    const summaries = new Map<string, SubagentTabSummary>();
    for (const id of subagentIds) {
      const fromRuns = matchRun(runs, id);
      if (fromRuns) {
        summaries.set(id, {
          title: childTitle(fromRuns),
          status: fromRuns.status,
        });
        continue;
      }
      const persisted = owned[id];
      const summary =
        persisted && !(persisted instanceof Error) ? persisted : null;
      summaries.set(
        id,
        summary
          ? { title: summary.title, status: summary.status }
          : { title: "Subagent" },
      );
    }
    return {
      activeCount: runs?.filter((child) => isActive(child.status)).length ?? 0,
      summaries,
    };
  }, [owned, runs, subagentIds]);
};

/** Compact status for a Computer tab; spins while the child is working. */
export const SubagentTabIcon = ({ status }: { status?: SubagentStatus }) => {
  const className = "h-[15px] w-[15px] shrink-0";
  if (!status || SUBAGENT_ACTIVE_STATUSES.has(status)) {
    return (
      <LoaderCircle
        className={`${className} animate-spin motion-reduce:animate-none`}
        aria-hidden
      />
    );
  }
  if (status === "completed") {
    return (
      <CheckCircle2 className={`${className} text-emerald-500`} aria-hidden />
    );
  }
  if (status === "canceled") return <Ban className={className} aria-hidden />;
  return (
    <CircleAlert className={`${className} text-destructive`} aria-hidden />
  );
};

/** The Subagents tab in Computer: active and finished children of one turn. */
export const SubagentListPanel = ({
  content,
  shown = true,
  onOpen,
}: {
  content: SidebarSubagents;
  shown?: boolean;
  onOpen: (subagentId: string) => void;
}) => {
  const runs = useQuery(
    api.subagents.listForParentMessage,
    shown ? { parentMessageId: content.parentMessageId } : "skip",
  ) as ChildSummary[] | undefined;
  useListOpenedTelemetry(content.parentMessageId, shown);
  if (!shown) return null;
  return (
    <div
      className="h-full min-h-0 overflow-y-auto px-1 py-2"
      aria-live="polite"
    >
      <RunSections
        runs={runs}
        shown={shown}
        onOpen={(child) => onOpen(child.subagent_id)}
      />
    </div>
  );
};

/** One subagent's status and transcript, shown in its own Computer tab. */
export type ResolvedSubagent = {
  subagentId: string;
  parentMessageId: string;
};

export const SubagentTabPanel = ({
  subagentId,
  content,
  shown = true,
  computerOpen = true,
  onResolve,
  onClose,
}: {
  subagentId: string;
  content: SidebarSubagents;
  /** Whether this tab is the one on screen; telemetry views follow it. */
  shown?: boolean;
  /** Closing Computer while this tab is shown abandons the current view. */
  computerOpen?: boolean;
  /** Reports the persisted id and parent, e.g. after opening a short handle. */
  onResolve?: (child: ResolvedSubagent) => void;
  /** Phones hide child tabs from the strip, so the panel offers the close action. */
  onClose?: () => void;
}) => {
  const owned = useQuery(
    api.subagents.getOwned,
    shown ? { subagentId } : "skip",
  ) as ChildSummary | null | undefined;
  // Avoid subscribing every tab panel to the full parent turn list; only fall
  // back when `getOwned` misses (e.g., a short handle before `onResolve`).
  const runs = useQuery(
    api.subagents.listForParentMessage,
    shown && owned === null
      ? { parentMessageId: content.parentMessageId }
      : "skip",
  ) as ChildSummary[] | undefined;
  const liveSelected = owned ?? matchRun(runs, subagentId) ?? null;
  const [retainedChild, setRetainedChild] = useState<{
    subagentId: string;
    child: ChildSummary;
  } | null>(null);
  if (
    liveSelected &&
    (retainedChild?.subagentId !== subagentId ||
      !sameChildSummary(retainedChild.child, liveSelected))
  ) {
    setRetainedChild({ subagentId, child: liveSelected });
  }
  const cachedSelected =
    retainedChild?.subagentId === subagentId ? retainedChild.child : null;
  // Keep an already-viewed tab mounted while hidden or re-subscribing so
  // unsent FeedbackInput drafts survive tab switches with zero WS traffic.
  const selected =
    liveSelected ?? (owned === undefined ? cachedSelected : null);
  useSubagentDetailTelemetry(selected, shown, computerOpen);
  const resolvedId = selected?.subagent_id;
  const resolvedParentId = selected?.parent_message_id;
  const reportResolved = useEffectEvent((child: ResolvedSubagent) =>
    onResolve?.(child),
  );
  useEffect(() => {
    if (resolvedId && resolvedParentId)
      reportResolved({
        subagentId: resolvedId,
        parentMessageId: resolvedParentId,
      });
  }, [resolvedId, resolvedParentId]);
  const transcriptContent = useMemo<SidebarSubagents>(
    () => ({
      kind: "subagents",
      parentMessageId: selected?.parent_message_id ?? content.parentMessageId,
      toolCallId: content.toolCallId,
    }),
    [content.parentMessageId, content.toolCallId, selected?.parent_message_id],
  );

  const closeButton = onClose && (
    <button
      type="button"
      onClick={onClose}
      className="min-h-11 shrink-0 rounded-md border border-border px-3 text-xs text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      Close tab
    </button>
  );
  if (!shown && !cachedSelected) {
    return null;
  }
  if (!selected) {
    return (
      <div className="flex items-start gap-2 p-1">
        <p role="status" className="flex-1 p-3 text-sm text-muted-foreground">
          {owned === undefined || (owned === null && runs === undefined)
            ? "Loading subagent…"
            : "This subagent is no longer available."}
        </p>
        {closeButton}
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden px-1">
      <div className="flex items-start gap-2 px-1 pt-1">
        <div className="min-w-0 flex-1">
          <h2 dir="auto" className="truncate text-lg font-semibold">
            {childTitle(selected)}
          </h2>
          {childSubtitle(selected) && (
            <p className="truncate text-xs text-muted-foreground">
              {childSubtitle(selected)}
            </p>
          )}
        </div>
        {closeButton}
      </div>
      <RunStatus key={selected.subagent_id} child={selected} shown={shown} />
      <Transcript
        child={selected}
        sidebarContent={transcriptContent}
        shown={shown}
      />
    </div>
  );
};

/** Standalone panel used when Computer tabs are unavailable for the chat. */
export const SubagentsSidebar = ({
  content,
  closeSidebar,
}: {
  content: SidebarSubagents;
  closeSidebar: () => void;
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(
    content.selectedSubagentId ?? null,
  );
  const [resolvedParentMessageId, setResolvedParentMessageId] = useState(
    content.parentMessageId,
  );
  const selectedById = useQuery(
    api.subagents.getOwned,
    selectedId ? { subagentId: selectedId } : "skip",
  ) as ChildSummary | null | undefined;
  const persistedSelected = selectedId ? selectedById : null;
  const effectiveParentMessageId =
    persistedSelected?.parent_message_id ?? resolvedParentMessageId;
  const selectedOriginResolved = !selectedId || selectedById !== undefined;
  const runs = useQuery(api.subagents.listForParentMessage, {
    parentMessageId: effectiveParentMessageId,
  }) as ChildSummary[] | undefined;

  // Follow the persisted child's parent so later turns keep their list.
  const ownedParentMessageId = selectedById?.parent_message_id;
  const [seenParentMessageId, setSeenParentMessageId] = useState<string>();
  if (ownedParentMessageId !== seenParentMessageId) {
    setSeenParentMessageId(ownedParentMessageId);
    if (ownedParentMessageId) setResolvedParentMessageId(ownedParentMessageId);
  }

  const selectedFromRuns = useMemo(
    () => (selectedId ? matchRun(runs, selectedId) : null),
    [runs, selectedId],
  );
  const selected = selectedFromRuns ?? persistedSelected ?? null;

  useListOpenedTelemetry(effectiveParentMessageId, selectedOriginResolved);
  useSubagentDetailTelemetry(selected);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        // Escape that dismisses an IME candidate must not close the panel.
        event.isComposing ||
        event.keyCode === 229 ||
        hasOpenShortcutOverlay() ||
        document.querySelector('[data-shortcuts-scope="navigation"]')
      )
        return;
      event.preventDefault();
      if (selectedId) {
        if (selected?.parent_message_id) {
          setResolvedParentMessageId(selected.parent_message_id);
        }
        setSelectedId(null);
      } else {
        closeSidebar();
      }
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [closeSidebar, selected, selectedId]);

  return (
    <aside
      className="fixed left-0 top-0 z-50 h-full w-full shrink-0 desktop:relative desktop:left-auto desktop:top-auto desktop:mr-4 desktop:h-full"
      aria-label="Subagents"
    >
      <div className="h-full w-full">
        <div className="flex h-full w-full rounded-[22px] border border-border/20 bg-background shadow-[0px_0px_8px_0px_rgba(0,0,0,0.02)] dark:border-border">
          <div className="flex h-full min-w-0 flex-1 flex-col p-4">
            <header className="flex items-center gap-2 border-b border-border/30 pb-3">
              {selected && (
                <button
                  type="button"
                  onClick={() => {
                    if (selected.parent_message_id) {
                      setResolvedParentMessageId(selected.parent_message_id);
                    }
                    setSelectedId(null);
                  }}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label="Back to subagent list"
                >
                  <ArrowLeft className="h-5 w-5" aria-hidden />
                </button>
              )}
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {!selected && (
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted/50">
                    <Bot className="h-5 w-5" aria-hidden />
                  </div>
                )}
                <div className="min-w-0">
                  <h2
                    dir={selected ? "auto" : undefined}
                    className="truncate text-lg font-semibold"
                  >
                    {selected ? childTitle(selected) : "Subagents"}
                  </h2>
                  {(selected ? childSubtitle(selected) : "Delegated tasks") && (
                    <p className="truncate text-xs text-muted-foreground">
                      {selected ? childSubtitle(selected) : "Delegated tasks"}
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={closeSidebar}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Minimize subagents sidebar"
              >
                <Minimize2 className="h-5 w-5" aria-hidden />
              </button>
            </header>

            {!selected ? (
              <div
                className="mt-5 min-h-0 flex-1 overflow-y-auto"
                aria-live="polite"
              >
                <RunSections
                  runs={runs}
                  onOpen={(child) => setSelectedId(child.subagent_id)}
                />
              </div>
            ) : (
              <div className="mt-2 flex min-h-0 flex-1 flex-col overflow-hidden">
                <RunStatus key={selected.subagent_id} child={selected} />
                <Transcript child={selected} sidebarContent={content} />
              </div>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
};
