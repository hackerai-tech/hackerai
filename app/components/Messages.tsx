import type { LimitRescueRequest } from "@/types/chat";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";
import { requiresManualAgentResume } from "@/lib/chat/manual-agent-resume";
import { FinishReasonNotice } from "./FinishReasonNotice";
import { observeScheduledResult } from "@/lib/schedules/result-visibility";
import { TaskOutcomeFeedback } from "./TaskOutcomeFeedback";
import {
  memo,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  useRef,
  useSyncExternalStore,
  Dispatch,
  MutableRefObject,
  ReactNode,
  RefCallback,
  SetStateAction,
} from "react";
import dynamic from "next/dynamic";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { BrainIcon } from "lucide-react";
import { SteerMessageBubble } from "./SteerMessageBubble";
import { MessageItem } from "./MessageItem";
import { AgentActivityRow } from "./AgentActivityRow";
import { AgentToolGroupRow } from "./AgentToolGroupRow";
import { AgentWorkHeader } from "./AgentWorkHeader";
import { MessageErrorState } from "./MessageErrorState";
import { SummarizationStatusDivider } from "./SummarizationStatusDivider";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { useScrollPreservation } from "@/components/ai-elements/worked-for";
import Loading from "@/components/ui/loading";
import { useFeedback } from "../hooks/useFeedback";
import { useFileUrlCache } from "../hooks/useFileUrlCache";
import { FileUrlCacheProvider } from "../contexts/FileUrlCacheContext";
import {
  findLastAssistantMessageIndex,
  findLastUserMessageIndex,
} from "@/lib/utils/message-utils";
import type { ChatStatus, ChatMessage } from "@/types";
import type { FileDetails } from "@/types/file";
import type { RetryOptions } from "../hooks/useChatHandlers";
import { toast } from "sonner";
import { getBranchErrorMessage } from "@/lib/chat/branch-error";
import DotsSpinner from "@/components/ui/dots-spinner";
import { hasTextContent } from "@/lib/utils/message-utils";
import { useDataStreamStatus } from "./DataStreamProvider";
import type { RateLimitWarningData } from "./RateLimitWarning";
import type { SelectedModel } from "@/types";
import { cn } from "@/lib/utils";
import { getChatMessageElementId } from "@/lib/findings/source-message";
import { useDesktopWorkflow } from "../contexts/DesktopWorkflow";
import { TaskFind } from "./TaskFind";
import { useSourceMessageNavigation } from "../hooks/useSourceMessageNavigation";
import { STICKY_BOTTOM_ESCAPE_EVENT } from "@/lib/utils/scroll-events";
import { MessageNavigator } from "./MessageNavigator";
import {
  deriveMessageNavigatorItems,
  type MessageNavigatorItem,
} from "./message-navigator";
import {
  createStableChatTimelineRowsState,
  deriveChatTimelineRows,
  findMessageTimelineAnchorIndex,
  getChatTimelineRowType,
  getMessageTimelineRowId,
  stabilizeChatTimelineRows,
  type ChatTimelineRow,
  type StableChatTimelineRowsState,
} from "./message-timeline-rows";
import { CHAT_TIMELINE_ANCHOR_OFFSET } from "../hooks/useMessageScroll";

const AllFilesDialog = dynamic(
  () => import("./AllFilesDialog").then((module) => module.AllFilesDialog),
  {
    ssr: false,
    loading: () => (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
        role="status"
        aria-label="Loading files"
      >
        <div className="rounded-xl border bg-background p-6 shadow-lg">
          <Loading size={6} />
        </div>
      </div>
    ),
  },
);

type StickyElementRef =
  | MutableRefObject<HTMLElement | null>
  | (RefCallback<HTMLElement> & {
      current?: HTMLElement | null;
    });

const PendingAgentReasoning = () => (
  <div
    aria-label="Thinking"
    className="flex w-full max-w-full items-center gap-2 text-muted-foreground text-sm"
    data-testid="pending-agent-reasoning"
    role="status"
  >
    <BrainIcon className="size-4 shrink-0" />
    <Shimmer as="span" className="min-w-0 truncate text-left text-sm leading-5">
      Thinking...
    </Shimmer>
  </div>
);

type RestoredAgentMessageSnapshot = {
  awaitingRestoredAgentMessage: boolean;
  chatId: string;
  isRestoringStream: boolean;
  restoredAgentMessageIds: ReadonlySet<string>;
};

type RestoredAgentMessageStore = {
  commit: (
    chatId: string,
    rows: readonly ChatTimelineRow[],
    isRestoringStream: boolean,
  ) => void;
  getSnapshot: () => RestoredAgentMessageSnapshot;
  subscribe: (listener: () => void) => () => void;
};

/**
 * Remembers which Agent messages were restored by a stream reconnect so their
 * replayed reasoning stays collapsed and replayed tool runs fold without the
 * live delay.
 */
function createRestoredAgentMessageStore(
  initialChatId: string,
): RestoredAgentMessageStore {
  let snapshot: RestoredAgentMessageSnapshot = {
    awaitingRestoredAgentMessage: false,
    chatId: initialChatId,
    isRestoringStream: false,
    restoredAgentMessageIds: new Set(),
  };
  const listeners = new Set<() => void>();

  return {
    commit(chatId, rows, isRestoringStream) {
      const isCurrentChat = snapshot.chatId === chatId;
      let awaitingRestoredAgentMessage = isCurrentChat
        ? snapshot.awaitingRestoredAgentMessage
        : false;
      const restoredAgentMessageIds = isCurrentChat
        ? new Set(snapshot.restoredAgentMessageIds)
        : new Set<string>();
      let changed = !isCurrentChat;

      if (
        isRestoringStream &&
        (!isCurrentChat || !snapshot.isRestoringStream)
      ) {
        awaitingRestoredAgentMessage = true;
        changed = true;
      }
      if (!isCurrentChat || snapshot.isRestoringStream !== isRestoringStream) {
        changed = true;
      }

      const latestMessage = rows.at(-1)?.message;
      const latestIsAgentMessage =
        latestMessage?.role === "assistant" &&
        latestMessage.metadata?.mode === "agent";
      if (awaitingRestoredAgentMessage && latestIsAgentMessage) {
        if (!restoredAgentMessageIds.has(latestMessage.id)) {
          restoredAgentMessageIds.add(latestMessage.id);
          changed = true;
        }
        awaitingRestoredAgentMessage = false;
      }
      if (
        awaitingRestoredAgentMessage !== snapshot.awaitingRestoredAgentMessage
      ) {
        changed = true;
      }
      if (!changed) return;

      snapshot = {
        awaitingRestoredAgentMessage,
        chatId,
        isRestoringStream,
        restoredAgentMessageIds,
      };
      listeners.forEach((listener) => listener());
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const setElementRef = (ref: StickyElementRef, element: HTMLElement | null) => {
  if (typeof ref === "function") {
    ref(element);
  } else {
    ref.current = element;
  }
};

interface MessagesProps {
  chatId: string;
  messages: ChatMessage[];
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  onRegenerate: () => void | Promise<void>;
  onRetry: (options?: RetryOptions) => void | Promise<void>;
  onContinue?: (
    selectedModelOverride?: SelectedModel,
    limitRescue?: LimitRescueRequest,
  ) => void | Promise<void>;
  onReconnect?: () => void;
  onEditMessage: (
    messageId: string,
    newContent: string,
    remainingFileIds?: string[],
  ) => Promise<void>;
  onBranchMessage?: (messageId: string) => Promise<void>;
  status: ChatStatus;
  error: Error | null;
  scrollRef: StickyElementRef;
  contentRef: StickyElementRef;
  paginationStatus?:
    "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";
  loadMore?: (numItems: number) => void;
  isMobile?: boolean;
  tempChatFileDetails?: Map<string, FileDetails[]>;
  finishReason?: string;
  continueDisabledReason?: string;
  /** The stopped run's own computer is connected again. */
  stoppedComputerReconnected?: boolean;
  /** The stopped run continues by itself once its computer is back. */
  stoppedRunAutoContinues?: boolean;
  uploadStatus?: { message: string; isUploading: boolean } | null;
  summarizationStatus?: {
    status: "started" | "completed";
    message: string;
    startedAt?: number;
  } | null;
  mode?: import("@/types").ChatMode;
  agentRunSpendCapWarning?: Extract<
    RateLimitWarningData,
    { warningType: "agent-run-spend-cap" }
  >;
  chatTitle?: string | null;
  branchedFromChatId?: string;
  branchedFromChatTitle?: string;
  anchorMessageId?: string | null;
  contentInsetEndAdjustment?: number;
  /** Steers sent to the running Agent that it has not read yet. */
  pendingSteers?: Array<{ id: string; text: string }>;
  /** Unread steers and queued messages with direct edit controls. */
  pendingFollowUps?: ReactNode;
}

const EMPTY_PENDING_STEERS: Array<{ id: string; text: string }> = [];
const EMPTY_STABLE_TIMELINE_ROWS_STATE = createStableChatTimelineRowsState();
const TIMELINE_MAINTAIN_VISIBLE_CONTENT_POSITION = { data: true, size: true };
// While a message has reserved space, LegendList draws every row below it, so a
// long Agent answer gets slower with each step.
const MAX_ROWS_BELOW_RESERVED_SPACE = 100;
// A longer answer that fills the screen gets these list settings instead.
const LONG_ANSWER_ROWS = {
  // A row that changes from a tall text to a tool call must be measured before
  // it shows or the view jumps. An approval prompt is cleared when its row
  // leaves the page.
  alwaysRender: { bottom: 40 },
  // Safari scrolls a frame ahead of the list, so the default 250px leaves blank
  // rows during a fast fling.
  drawDistance: 1500,
};
const TIMELINE_STYLE = { height: "100%", minHeight: 0 };
const TIMELINE_CONTENT_CONTAINER_STYLE = {
  paddingTop: 16,
  paddingRight: 16,
  paddingBottom: 0,
  paddingLeft: 16,
};

function createRowStabilizer() {
  let committed = EMPTY_STABLE_TIMELINE_ROWS_STATE;
  return {
    stabilize(rows: ChatTimelineRow[]): StableChatTimelineRowsState {
      return stabilizeChatTimelineRows(rows, committed);
    },
    commit(state: StableChatTimelineRowsState) {
      committed = state;
    },
  };
}

function createNavigatorItemsStabilizer() {
  let committed: ReadonlyArray<MessageNavigatorItem> | undefined;
  return {
    derive(
      messages: ReadonlyArray<ChatMessage>,
      rows: ReadonlyArray<ChatTimelineRow>,
    ): MessageNavigatorItem[] {
      return deriveMessageNavigatorItems(messages, rows, committed);
    },
    commit(items: ReadonlyArray<MessageNavigatorItem>) {
      committed = items;
    },
  };
}

export const Messages = memo(function Messages({
  chatId,
  messages,
  setMessages,
  onRegenerate,
  onRetry,
  onContinue,
  onReconnect,
  onEditMessage,
  onBranchMessage,
  status,
  error,
  scrollRef,
  contentRef,
  paginationStatus,
  loadMore,
  isMobile,
  tempChatFileDetails,
  finishReason,
  continueDisabledReason,
  stoppedComputerReconnected,
  stoppedRunAutoContinues,
  uploadStatus,
  summarizationStatus,
  mode,
  agentRunSpendCapWarning,
  chatTitle,
  branchedFromChatId,
  branchedFromChatTitle,
  anchorMessageId = null,
  contentInsetEndAdjustment = 0,
  pendingSteers = EMPTY_PENDING_STEERS,
  pendingFollowUps = null,
}: MessagesProps) {
  const { isAutoResuming } = useDataStreamStatus();
  // Prefetch and cache image URLs for better performance
  const { getCachedUrl, setCachedUrl, loadImageUrl } =
    useFileUrlCache(messages);

  // Filter out auto-continue messages for rendering
  const visibleMessages = useMemo(
    () => messages.filter((msg) => !msg.metadata?.isAutoContinue),
    [messages],
  );

  // Memoize expensive calculations
  const lastAssistantMessageIndex = useMemo(() => {
    return findLastAssistantMessageIndex(visibleMessages);
  }, [visibleMessages]);

  const lastUserMessageIndex = useMemo(() => {
    return findLastUserMessageIndex(visibleMessages);
  }, [visibleMessages]);
  const lastUserMessage =
    lastUserMessageIndex === undefined
      ? undefined
      : visibleMessages[lastUserMessageIndex];
  // Goal objectives are updated in their sidebar, never by replaying a message.
  const editableMessageId = lastUserMessage?.metadata?.goal?.sent
    ? undefined
    : lastUserMessage?.id;

  // Check if last assistant message has any content (text or files)
  const lastAssistantHasContent = useMemo(() => {
    if (lastAssistantMessageIndex === undefined) return false;
    const lastAssistantMsg = visibleMessages[lastAssistantMessageIndex];
    if (!lastAssistantMsg) return false;
    const hasText = hasTextContent(lastAssistantMsg.parts);
    const hasFiles = lastAssistantMsg.parts.some(
      (part) => part.type === "file",
    );
    return hasText || hasFiles;
  }, [lastAssistantMessageIndex, visibleMessages]);

  // Check if we should show loading dots (streaming with no content yet)
  const shouldShowLoadingDots = useMemo(() => {
    // Show dots while resuming an interrupted stream until the first chunk arrives
    if (isAutoResuming) return true;
    if (status !== "streaming" && status !== "submitted") return false;
    if (summarizationStatus?.status === "started") return false;
    if (uploadStatus?.isUploading) return false;

    // Check if last assistant message has text content
    const lastAssistantMsg =
      lastAssistantMessageIndex !== undefined
        ? visibleMessages[lastAssistantMessageIndex]
        : undefined;
    if (!lastAssistantMsg) return true; // No message yet, show dots
    return !hasTextContent(lastAssistantMsg.parts);
  }, [
    isAutoResuming,
    status,
    summarizationStatus,
    uploadStatus,
    lastAssistantMessageIndex,
    visibleMessages,
  ]);

  // Determine if summarization status should be shown as a separate element vs inline
  // Upload status and loading dots ALWAYS show separately (they only appear when no content yet)
  // Summarization status shows separately only when last assistant has no content
  const showSummarizationSeparately = useMemo(() => {
    return (
      summarizationStatus?.status === "started" && !lastAssistantHasContent
    );
  }, [summarizationStatus, lastAssistantHasContent]);

  // Compute the branch boundary: last message that originated from another chat
  const branchBoundaryIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].sourceMessageId) return i;
    }
    return -1;
  }, [messages]);

  const [expandedAgentMessageIds, setExpandedAgentMessageIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [restoredAgentMessageStore] = useState(() =>
    createRestoredAgentMessageStore(chatId),
  );
  const restoredAgentMessageState = useSyncExternalStore(
    restoredAgentMessageStore.subscribe,
    restoredAgentMessageStore.getSnapshot,
    restoredAgentMessageStore.getSnapshot,
  );
  const rawTimelineRows = useMemo(() => {
    const isCurrentChat = restoredAgentMessageState.chatId === chatId;
    const restoredAgentMessageIds = isCurrentChat
      ? new Set(restoredAgentMessageState.restoredAgentMessageIds)
      : new Set<string>();
    if (
      isCurrentChat &&
      (isAutoResuming || restoredAgentMessageState.awaitingRestoredAgentMessage)
    ) {
      const latestMessage = visibleMessages.at(-1);
      if (
        latestMessage?.role === "assistant" &&
        latestMessage.metadata?.mode === "agent"
      ) {
        restoredAgentMessageIds.add(latestMessage.id);
      }
    }

    return deriveChatTimelineRows({
      messages: visibleMessages,
      status,
      lastAssistantMessageIndex,
      expandedAgentMessageIds,
      restoredAgentMessageIds,
    });
  }, [
    chatId,
    expandedAgentMessageIds,
    isAutoResuming,
    lastAssistantMessageIndex,
    restoredAgentMessageState,
    status,
    visibleMessages,
  ]);
  const [rowStabilizer] = useState(createRowStabilizer);
  const stableTimelineRowsState = useMemo(
    () => rowStabilizer.stabilize(rawTimelineRows),
    [rawTimelineRows, rowStabilizer],
  );
  const timelineRows = stableTimelineRowsState.result;
  const [navigatorItemsStabilizer] = useState(createNavigatorItemsStabilizer);
  const navigatorItems = useMemo(
    () => navigatorItemsStabilizer.derive(visibleMessages, timelineRows),
    [navigatorItemsStabilizer, timelineRows, visibleMessages],
  );
  useLayoutEffect(() => {
    rowStabilizer.commit(stableTimelineRowsState);
    navigatorItemsStabilizer.commit(navigatorItems);
    restoredAgentMessageStore.commit(
      chatId,
      stableTimelineRowsState.result,
      isAutoResuming,
    );
  }, [
    chatId,
    isAutoResuming,
    navigatorItems,
    navigatorItemsStabilizer,
    restoredAgentMessageStore,
    rowStabilizer,
    stableTimelineRowsState,
  ]);
  // Track edit state for messages
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  // Cancel can leave a stalled save running. It must not close, or be sent
  // alongside, an edit opened after it.
  const editSessionRef = useRef(0);
  const isEditSavePendingRef = useRef(false);

  // Track all files dialog state
  const [showAllFilesDialog, setShowAllFilesDialog] = useState(false);
  const [hasOpenedAllFilesDialog, setHasOpenedAllFilesDialog] = useState(false);
  const [dialogFiles, setDialogFiles] = useState<
    Array<{
      part: any;
      partIndex: number;
      messageId: string;
    }>
  >([]);

  // Handle feedback logic
  const {
    feedbackInputMessageId,
    handleFeedback,
    handleFeedbackSubmit,
    handleFeedbackCancel,
  } = useFeedback({ messages, setMessages });

  // Sidebar auto-open removed - sidebar only opens via manual clicks

  // Memoized edit handlers to prevent unnecessary re-renders
  const handleStartEdit = useCallback(
    (messageId: string) => {
      if (messageId === editableMessageId) {
        editSessionRef.current += 1;
        setEditingMessageId(messageId);
      }
    },
    [editableMessageId],
  );

  const handleSaveEdit = useCallback(
    async (newContent: string, remainingFileIds: string[]) => {
      if (editingMessageId && editingMessageId === editableMessageId) {
        if (isEditSavePendingRef.current) {
          toast.info(
            "Your previous edit is still saving. Your draft is kept; please try again shortly.",
          );
          return;
        }
        const session = editSessionRef.current;
        isEditSavePendingRef.current = true;
        try {
          await onEditMessage(editingMessageId, newContent, remainingFileIds);
          isEditSavePendingRef.current = false;
          if (editSessionRef.current === session) setEditingMessageId(null);
        } catch (error) {
          isEditSavePendingRef.current = false;
          // The user already left this edit, so there is no draft to report on.
          if (editSessionRef.current !== session) return;
          // A local edit guard keeps the draft open and supplies the next step.
          if (
            error instanceof Error &&
            (error.name === "EditSessionLoadingError" ||
              error.name === "SendDisabledEditError")
          ) {
            toast.info(error.message);
            return;
          }
          // A refused edit already reported why; keep the draft quietly.
          if (error instanceof Error && error.name === "EditNotAdmittedError")
            return;
          console.error("Failed to edit message:", error);
          toast.error(
            "Could not save your edit. Your draft is kept; please try again.",
          );
        }
      }
    },
    [editingMessageId, editableMessageId, onEditMessage],
  );

  const handleCancelEdit = useCallback(() => {
    editSessionRef.current += 1;
    setEditingMessageId(null);
  }, []);

  // Handler to show all files for a specific message
  const handleShowAllFiles = useCallback(
    (message: ChatMessage, fileDetails: FileDetails[]) => {
      if (!fileDetails || fileDetails.length === 0) return;

      const files = fileDetails
        .filter((file) => file.url || file.fileId || file.s3Key)
        .map((file, fileIndex) => ({
          part: {
            url: file.url ?? undefined,
            fileId: file.fileId,
            s3Key: file.s3Key,
            name: file.name,
            filename: file.name,
            mediaType: file.mediaType,
            size: file.sizeBytes,
            sizeBytes: file.sizeBytes,
          },
          partIndex: fileIndex,
          messageId: message.id,
        }));

      setDialogFiles(files);
      setHasOpenedAllFilesDialog(true);
      setShowAllFilesDialog(true);
    },
    [],
  );

  // Handler for branching a message
  const handleBranchMessage = useCallback(
    async (messageId: string) => {
      if (onBranchMessage) {
        try {
          await onBranchMessage(messageId);
        } catch (error) {
          console.error("Failed to branch message:", error);
          toast.error(getBranchErrorMessage(error));
        }
      }
    },
    [onBranchMessage],
  );

  // LegendList keys its item-size cache by keyExtractor. A per-mount function
  // lets that cache, and the rows it holds, be collected after the chat closes.
  const [getTimelineRowKey] = useState(() => (row: ChatTimelineRow) => row.id);
  const [timelineInstance, setTimelineInstance] =
    useState<LegendListRef | null>(null);
  const timelineInstanceRef = useRef<LegendListRef | null>(null);
  const positionedAnchorMessageIdRef = useRef<string | null>(null);
  const anchorPositionFrameRef = useRef<number | null>(null);
  // The message whose answer fills the screen, so its reserved space is 0.
  const [filledAnchorMessageId, setFilledAnchorMessageId] = useState<
    string | null
  >(null);
  const handleTimelineRef = useCallback((instance: LegendListRef | null) => {
    timelineInstanceRef.current = instance;
    setTimelineInstance(instance);
  }, []);
  const [timelineElements, setTimelineElements] = useState<{
    content: HTMLElement | null;
    scroll: HTMLElement | null;
  }>({ content: null, scroll: null });
  const { captureScrollPosition, preserveScrollPosition } =
    useScrollPreservation();
  const handleToggleAgentWork = useCallback(
    (messageId: string, nextExpanded: boolean) => {
      preserveScrollPosition(() => {
        setExpandedAgentMessageIds((current) => {
          const next = new Set(current);
          if (nextExpanded) {
            next.add(messageId);
          } else {
            next.delete(messageId);
          }
          return next;
        });
      }, nextExpanded);
    },
    [preserveScrollPosition],
  );

  // Keep the established bottom-follow hook connected to LegendList's actual
  // scroll and content elements. LegendList owns row virtualization and
  // measurement; use-stick-to-bottom continues to own the existing composer
  // follow/escape behavior.
  useLayoutEffect(() => {
    const scrollElement = timelineInstance?.getScrollableNode() ?? null;
    const contentElement =
      scrollElement?.querySelector<HTMLElement>(
        ":scope > .legend-list-content-container",
      ) ?? null;

    // These DOM nodes exist only after LegendList commits; connect bottom-follow before paint.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTimelineElements((current) =>
      current.scroll === scrollElement && current.content === contentElement
        ? current
        : { content: contentElement, scroll: scrollElement },
    );
  }, [timelineInstance]);

  useLayoutEffect(() => {
    setElementRef(scrollRef, timelineElements.scroll);
    setElementRef(contentRef, timelineElements.content);

    return () => {
      setElementRef(contentRef, null);
      setElementRef(scrollRef, null);
    };
  }, [contentRef, scrollRef, timelineElements]);

  // Handle scroll to load more messages when scrolling to top
  const handleScroll = useCallback(() => {
    const scrollElement = timelineElements.scroll;
    if (!scrollElement || !loadMore || paginationStatus !== "CanLoadMore") {
      return;
    }

    const { scrollTop } = scrollElement;

    // Check if we're near the top (within 100px)
    if (scrollTop < 100) {
      loadMore(28); // Load 28 more messages
    }
  }, [loadMore, paginationStatus, timelineElements.scroll]);

  // Add scroll event listener
  useEffect(() => {
    const scrollElement = timelineElements.scroll;
    if (!scrollElement) return;

    scrollElement.addEventListener("scroll", handleScroll, { passive: true });
    return () => scrollElement.removeEventListener("scroll", handleScroll);
  }, [handleScroll, timelineElements.scroll]);

  useEffect(() => {
    if (!anchorMessageId) {
      const scrollElement = timelineInstanceRef.current?.getScrollableNode();
      if (scrollElement) {
        scrollElement.dataset.timelineAnchoredEndSpace = "false";
      }
      positionedAnchorMessageIdRef.current = null;
    }

    return () => {
      if (anchorPositionFrameRef.current !== null) {
        cancelAnimationFrame(anchorPositionFrameRef.current);
        anchorPositionFrameRef.current = null;
      }
    };
  }, [anchorMessageId]);

  const handleAnchorSizeChanged = useCallback((size: number) => {
    const scrollElement = timelineInstanceRef.current?.getScrollableNode();
    if (scrollElement) {
      scrollElement.dataset.timelineAnchoredEndSpace = String(size > 0);
    }
  }, []);

  const handleAnchorReady = useCallback(
    ({
      anchorIndex,
      size,
    }: {
      anchorIndex: number | undefined;
      size: number;
    }) => {
      const scrollElement = timelineInstanceRef.current?.getScrollableNode();
      if (scrollElement) {
        scrollElement.dataset.timelineAnchoredEndSpace = String(size > 0);
      }
      setFilledAnchorMessageId(size === 0 ? anchorMessageId : null);

      if (
        !anchorMessageId ||
        anchorIndex === undefined ||
        positionedAnchorMessageIdRef.current === anchorMessageId
      ) {
        return;
      }

      positionedAnchorMessageIdRef.current = anchorMessageId;
      anchorPositionFrameRef.current = requestAnimationFrame(() => {
        anchorPositionFrameRef.current = null;
        void timelineInstanceRef.current?.scrollToIndex({
          index: anchorIndex,
          animated: true,
          viewPosition: 0,
          viewOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
        });
      });
    },
    [anchorMessageId],
  );

  const timelineRowsDrawn = useMemo(() => {
    // An unsent edit or feedback note lives in its row. Keep that row mounted,
    // or scrolling it out of view would discard what was typed.
    const keys = [editingMessageId, feedbackInputMessageId].flatMap(
      (messageId) => (messageId ? [getMessageTimelineRowId(messageId)] : []),
    );
    const alwaysRender = keys.length > 0 ? { keys } : undefined;
    const anchorIndex = findMessageTimelineAnchorIndex(
      timelineRows,
      anchorMessageId,
    );
    if (anchorIndex === undefined) return { alwaysRender };
    if (
      filledAnchorMessageId === anchorMessageId &&
      timelineRows.length - 1 - anchorIndex > MAX_ROWS_BELOW_RESERVED_SPACE
    ) {
      return {
        ...LONG_ANSWER_ROWS,
        alwaysRender: { ...LONG_ANSWER_ROWS.alwaysRender, ...alwaysRender },
      };
    }
    return {
      alwaysRender,
      anchoredEndSpace: {
        anchorIndex,
        anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
        onReady: handleAnchorReady,
        onSizeChanged: handleAnchorSizeChanged,
      },
    };
  }, [
    anchorMessageId,
    editingMessageId,
    feedbackInputMessageId,
    filledAnchorMessageId,
    handleAnchorReady,
    handleAnchorSizeChanged,
    timelineRows,
  ]);

  const { enabled: desktopWorkflow } = useDesktopWorkflow();
  const [foundId, setFoundId] = useState<string | null>(null);
  const timelineRowsRef = useRef(timelineRows);
  useLayoutEffect(() => {
    timelineRowsRef.current = timelineRows;
  }, [timelineRows]);
  const revealSourceMessage = useCallback(
    (messageId: string) => {
      setFoundId(null);
      const index = findMessageTimelineAnchorIndex(
        timelineRowsRef.current,
        messageId,
      );
      if (index === undefined || !timelineInstance) return false;
      window.dispatchEvent(new Event(STICKY_BOTTOM_ESCAPE_EVENT));
      void timelineInstance.scrollToIndex({
        index,
        animated: false,
        viewOffset: 24,
      });
      return true;
    },
    [timelineInstance],
  );
  const sourceMessageId = useSourceMessageNavigation({
    chatId,
    loadedMessageCount: messages.length,
    paginationStatus,
    loadMore,
    revealMessage: revealSourceMessage,
  });

  const handleNavigatorSelect = useCallback(
    (item: (typeof navigatorItems)[number]) => {
      window.dispatchEvent(new Event(STICKY_BOTTOM_ESCAPE_EVENT));
      void timelineInstance?.scrollToIndex({
        index: item.rowIndex,
        animated: false,
        viewOffset: 24,
      });
    },
    [timelineInstance],
  );

  const showingLoadingIndicator =
    summarizationStatus?.status === "started" ||
    uploadStatus?.isUploading ||
    shouldShowLoadingDots;
  const showPendingAgentReasoning =
    shouldShowLoadingDots && mode === "agent" && !isAutoResuming;
  const timelineExtraData = useMemo(
    () => ({
      foundId,
      sourceMessageId,
      isMobile,
      editingMessageId,
      feedbackInputMessageId,
      status,
      finishReason,
      continueDisabledReason,
      stoppedComputerReconnected,
      stoppedRunAutoContinues,
      onContinue,
    }),
    [
      foundId,
      sourceMessageId,
      isMobile,
      editingMessageId,
      feedbackInputMessageId,
      status,
      finishReason,
      continueDisabledReason,
      stoppedComputerReconnected,
      stoppedRunAutoContinues,
      onContinue,
    ],
  );
  const renderTimelineRow = useCallback(
    ({ item: row }: { item: ChatTimelineRow }) => {
      const rowClassName =
        row.kind === "agent-work-header"
          ? "pb-2"
          : row.kind === "agent-activity" || row.kind === "agent-tool-group"
            ? "pb-3"
            : "pb-4";

      let content;
      if (row.kind === "agent-work-header") {
        content = (
          <AgentWorkHeader
            canToggle={row.canToggle}
            durationMs={row.durationMs}
            expanded={row.expanded}
            isTiming={row.isTiming}
            messageId={row.message.id}
            onCaptureScroll={captureScrollPosition}
            onToggle={handleToggleAgentWork}
            startedAt={row.startedAt}
          />
        );
      } else if (
        row.kind === "agent-activity" ||
        row.kind === "agent-tool-group"
      ) {
        const effectiveStatus: ChatStatus =
          status === "streaming" &&
          row.messageIndex !== lastAssistantMessageIndex
            ? "ready"
            : status;
        const sharedFileDetails =
          row.message.fileDetails ||
          tempChatFileDetails?.get(row.message.id) ||
          undefined;

        content =
          row.kind === "agent-activity" ? (
            <AgentActivityRow
              deferReasoningCollapseUntilParent={
                row.deferReasoningCollapseUntilParent
              }
              isLastMessage={row.isLastMessage}
              keepLatestReasoningOpenDuringStreaming={
                row.keepLatestReasoningOpenDuringStreaming
              }
              suppressReasoningAutoOpen={row.suppressReasoningAutoOpen}
              message={row.message}
              part={row.part}
              partIndex={row.partIndex}
              groupedParts={row.groupedParts}
              sharedFileDetails={sharedFileDetails}
              status={effectiveStatus}
              terminalChunksByToolCallId={row.terminalChunksByToolCallId}
            />
          ) : (
            <AgentToolGroupRow
              activities={row.activities}
              isLastMessage={row.isLastMessage}
              message={row.message}
              restored={row.restored}
              settled={row.settled}
              sharedFileDetails={sharedFileDetails}
              status={effectiveStatus}
              summary={row.summary}
              terminalChunksByToolCallId={row.terminalChunksByToolCallId}
            />
          );
      } else {
        content = (
          <>
            <MessageItem
              message={row.message}
              index={row.messageIndex}
              messagesLength={visibleMessages.length}
              lastAssistantMessageIndex={lastAssistantMessageIndex}
              lastUserMessageIndex={lastUserMessageIndex}
              status={status}
              canEdit={row.message.id === editableMessageId}
              isEditing={
                editingMessageId === editableMessageId &&
                editingMessageId === row.message.id
              }
              isMobile={isMobile}
              feedbackInputMessageId={feedbackInputMessageId}
              tempChatFileDetails={tempChatFileDetails}
              fileCards={row.fileCards}
              finishReason={finishReason}
              continueDisabledReason={continueDisabledReason}
              stoppedComputerReconnected={stoppedComputerReconnected}
              stoppedRunAutoContinues={stoppedRunAutoContinues}
              mode={mode}
              agentRunSpendCapWarning={agentRunSpendCapWarning}
              branchedFromChatId={branchedFromChatId}
              branchedFromChatTitle={branchedFromChatTitle}
              branchBoundaryIndex={branchBoundaryIndex}
              onStartEdit={handleStartEdit}
              onSaveEdit={handleSaveEdit}
              onCancelEdit={handleCancelEdit}
              onRegenerate={onRegenerate}
              onContinue={onContinue}
              onBranchMessage={
                onBranchMessage ? handleBranchMessage : undefined
              }
              onFeedback={handleFeedback}
              onFeedbackSubmit={handleFeedbackSubmit}
              onFeedbackCancel={handleFeedbackCancel}
              onShowAllFiles={handleShowAllFiles}
              getCachedUrl={getCachedUrl}
              showingLoadingIndicator={showingLoadingIndicator}
              summarizationStatus={summarizationStatus}
              workPresentation={row.workPresentation}
            />
            {row.message.role === "assistant" &&
              row.messageIndex === lastAssistantMessageIndex &&
              row.messageIndex > (lastUserMessageIndex ?? -1) &&
              !isAutoResuming &&
              (status === "ready" || status === "error") && (
                <TaskOutcomeFeedback
                  key={row.message.id}
                  chatId={chatId}
                  messageId={row.message.id}
                />
              )}
          </>
        );
      }

      const resultRunId = row.kind === "message" && row.scheduledResultRunId;
      return (
        <div
          ref={
            resultRunId
              ? (node) =>
                  node ? observeScheduledResult(node, resultRunId) : undefined
              : undefined
          }
          id={
            row.kind === "message"
              ? getChatMessageElementId(row.message.id)
              : undefined
          }
          tabIndex={
            row.kind === "message" && row.message.id === sourceMessageId
              ? -1
              : undefined
          }
          className={cn(
            `mx-auto w-full max-w-full sm:max-w-[768px] ${rowClassName}`,
            row.kind === "message" &&
              !foundId &&
              row.message.id === sourceMessageId &&
              "source-message-highlight",
            row.kind === "message" &&
              row.message.id === foundId &&
              "rounded-xl bg-accent/60 ring-2 ring-ring/60",
          )}
          data-message-id={row.kind === "message" ? row.message.id : undefined}
          data-message-role={
            row.kind === "message" ? row.message.role : undefined
          }
          data-timeline-row-kind={row.kind}
          data-timeline-message-id={
            row.kind === "message" ? row.message.id : undefined
          }
        >
          {content}
        </div>
      );
    },
    [
      foundId,
      sourceMessageId,
      agentRunSpendCapWarning,
      branchBoundaryIndex,
      branchedFromChatId,
      branchedFromChatTitle,
      editingMessageId,
      feedbackInputMessageId,
      finishReason,
      continueDisabledReason,
      stoppedComputerReconnected,
      stoppedRunAutoContinues,
      captureScrollPosition,
      getCachedUrl,
      handleBranchMessage,
      handleCancelEdit,
      handleFeedback,
      handleFeedbackCancel,
      handleFeedbackSubmit,
      handleSaveEdit,
      handleShowAllFiles,
      handleStartEdit,
      handleToggleAgentWork,
      isMobile,
      isAutoResuming,
      chatId,
      lastAssistantMessageIndex,
      editableMessageId,
      lastUserMessageIndex,
      mode,
      onBranchMessage,
      onContinue,
      onRegenerate,
      showingLoadingIndicator,
      status,
      summarizationStatus,
      tempChatFileDetails,
      visibleMessages.length,
    ],
  );

  const timelineHeader = useMemo(
    () =>
      paginationStatus === "LoadingMore" ? (
        <div className="mx-auto flex w-full max-w-[768px] justify-center pb-4">
          <Loading size={6} />
        </div>
      ) : null,
    [paginationStatus],
  );

  // A manual-resume stop before the turn saved an assistant message has no
  // last-message notice to attach to, so its Resume notice renders here.
  const showManualResumeWithoutAssistant =
    requiresManualAgentResume(finishReason) &&
    status !== "streaming" &&
    (lastAssistantMessageIndex ?? -1) <= (lastUserMessageIndex ?? -1);
  const timelineFooter =
    pendingSteers.length > 0 ||
    !!pendingFollowUps ||
    showManualResumeWithoutAssistant ||
    showSummarizationSeparately ||
    uploadStatus?.isUploading ||
    shouldShowLoadingDots ||
    (error && finishReason !== "timeout") ? (
      <div
        className="mx-auto flex min-h-20 w-full max-w-full flex-col items-start sm:max-w-[768px]"
        data-testid="messages-timeline-footer"
      >
        {showManualResumeWithoutAssistant && (
          <FinishReasonNotice
            finishReason={finishReason}
            lastSavedStep="request"
            mode={mode}
            status={status}
            continueDisabledReason={continueDisabledReason}
            stoppedComputerReconnected={stoppedComputerReconnected}
            stoppedRunAutoContinues={stoppedRunAutoContinues}
            onContinue={onContinue}
          />
        )}
        {showSummarizationSeparately && (
          <SummarizationStatusDivider
            status={summarizationStatus?.status}
            message={summarizationStatus?.message}
            startedAt={summarizationStatus?.startedAt}
            className="mb-1 mt-0"
          />
        )}
        {uploadStatus?.isUploading && (
          <Shimmer className="text-sm">{`${uploadStatus.message}...`}</Shimmer>
        )}
        {pendingSteers.map((steer) => (
          <SteerMessageBubble key={steer.id} text={steer.text} pending />
        ))}
        {pendingFollowUps}
        {shouldShowLoadingDots ? (
          showPendingAgentReasoning ? (
            <PendingAgentReasoning />
          ) : (
            <div className="inline-flex items-center rounded-lg bg-muted px-3 py-2 text-muted-foreground">
              <DotsSpinner size="sm" variant="primary" />
            </div>
          )
        ) : null}
        {error && finishReason !== "timeout" && (
          <MessageErrorState
            error={error}
            onRetry={
              finishReason === LOCAL_CONNECTION_LOST_FINISH_REASON
                ? async (options) => {
                    if (continueDisabledReason) {
                      toast.error(continueDisabledReason);
                      return;
                    }
                    try {
                      await onContinue?.(
                        options?.selectedModel,
                        options?.limitRescue,
                      );
                    } catch {
                      toast.error(
                        "Could not resume. Your saved progress is still available.",
                      );
                    }
                  }
                : onRetry
            }
            onReconnect={onReconnect}
            mode={mode}
          />
        )}
      </div>
    ) : (
      <div className="min-h-20" data-testid="messages-timeline-footer" />
    );

  return (
    <FileUrlCacheProvider
      getCachedUrl={getCachedUrl}
      setCachedUrl={setCachedUrl}
      loadImageUrl={loadImageUrl}
    >
      <div className="relative flex-1 min-h-0 chat-view-enter">
        {desktopWorkflow && (
          <TaskFind
            key={chatId}
            messages={visibleMessages}
            reveal={revealSourceMessage}
            highlight={setFoundId}
            paginationStatus={paginationStatus}
            loadMore={loadMore}
          />
        )}
        <LegendList<ChatTimelineRow>
          ref={handleTimelineRef}
          data={timelineRows}
          dataKey={chatId}
          extraData={timelineExtraData}
          keyExtractor={getTimelineRowKey}
          getItemType={getChatTimelineRowType}
          renderItem={renderTimelineRow}
          estimatedItemSize={48}
          recycleItems={false}
          initialScrollAtEnd
          {...timelineRowsDrawn}
          contentInsetEndAdjustment={contentInsetEndAdjustment}
          maintainVisibleContentPosition={
            TIMELINE_MAINTAIN_VISIBLE_CONTENT_POSITION
          }
          style={TIMELINE_STYLE}
          className="h-full min-h-0 overflow-x-hidden"
          contentContainerStyle={TIMELINE_CONTENT_CONTAINER_STYLE}
          ListHeaderComponent={timelineHeader}
          ListFooterComponent={timelineFooter}
          data-testid="messages-container"
        />

        {!isMobile ? (
          <MessageNavigator
            items={navigatorItems}
            scrollElement={timelineElements.scroll}
            onSelect={handleNavigatorSelect}
          />
        ) : null}

        {/* All Files Dialog */}
        {hasOpenedAllFilesDialog && (
          <AllFilesDialog
            open={showAllFilesDialog}
            onOpenChange={setShowAllFilesDialog}
            files={dialogFiles}
            chatTitle={chatTitle}
          />
        )}
      </div>
    </FileUrlCacheProvider>
  );
});
