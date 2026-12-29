import { isAgentSteerPart } from "@/lib/chat/agent-steer";
import type { LimitRescueRequest } from "@/types/chat";
import { GoalTargetIcon } from "@/components/icons/goal-target";
import { memo, useMemo, useCallback, Fragment, useState } from "react";
import { MessageActions } from "./MessageActions";
import { MessagePartHandler } from "./MessagePartHandler";
import { SubagentToolGroup } from "./tools/SubagentToolHandler";
import { FilePartRenderer } from "./FilePartRenderer";
import { MessageEditor, EditableFile } from "./MessageEditor";
import { FeedbackInput } from "./FeedbackInput";
import { BranchIndicator } from "./BranchIndicator";
import { FinishReasonNotice } from "./FinishReasonNotice";
import {
  projectAgentWorkParts,
  splitWorkedForParts,
  type AgentWorkProjection,
} from "./worked-for-parts";
import { SummarizationStatusDivider } from "./SummarizationStatusDivider";
import {
  WorkedFor,
  WorkedForContent,
  WorkedForTrigger,
} from "@/components/ai-elements/worked-for";
import {
  ChevronDown,
  ChevronUp,
  FileSearch,
  CircleCheck,
  CircleStop,
} from "lucide-react";
import { requiresManualAgentResume } from "@/lib/chat/manual-agent-resume";
import { CLIENT_SAVED_FINISH_REASON } from "@/lib/chat/stop-conditions";
import {
  extractMessageText,
  hasTextContent,
  extractWebSourcesFromMessage,
} from "@/lib/utils/message-utils";
import { getAssistantCompletedAt } from "@/lib/utils/message-time";
import type { ChatStatus, ChatMessage, ChatMode, SelectedModel } from "@/types";
import type { RateLimitWarningData } from "./RateLimitWarning";
import type { FileDetails } from "@/types/file";

const USER_MESSAGE_PREVIEW_LINE_LIMIT = 20;
const USER_MESSAGE_PREVIEW_CHAR_LIMIT = 1_200;
const EMPTY_AGENT_WORK_PROJECTION: AgentWorkProjection = {
  activities: [],
  hasExpandableWork: false,
  terminalChunksByToolCallId: new Map(),
};

const splitMessageLines = (text: string) => text.split(/\r\n|\r|\n/);

const isLongUserMessageText = (text: string) =>
  text.length > USER_MESSAGE_PREVIEW_CHAR_LIMIT ||
  splitMessageLines(text).length > USER_MESSAGE_PREVIEW_LINE_LIMIT;

const getUserMessagePreview = (text: string) => {
  const lines = splitMessageLines(text);

  if (lines.length > USER_MESSAGE_PREVIEW_LINE_LIMIT) {
    return lines.slice(0, USER_MESSAGE_PREVIEW_LINE_LIMIT).join("\n");
  }

  // Drop a trailing high surrogate so the cut never leaves half an emoji.
  return text
    .slice(0, USER_MESSAGE_PREVIEW_CHAR_LIMIT)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
};

const EMPTY_TERMINAL_OUTPUT_MAP = new Map<string, string>();

interface MessageItemProps {
  message: ChatMessage;
  index: number;
  messagesLength: number;
  lastAssistantMessageIndex: number | undefined;
  lastUserMessageIndex?: number;
  status: ChatStatus;
  canEdit: boolean;
  isEditing: boolean;
  isMobile?: boolean;
  feedbackInputMessageId: string | null;
  tempChatFileDetails?: Map<string, FileDetails[]>;
  /** Saved file cards to show instead of every stored file; links unaffected. */
  fileCards?: FileDetails[];
  finishReason?: string;
  continueDisabledReason?: string;
  /** The stopped run's own computer is connected again. */
  stoppedComputerReconnected?: boolean;
  /** The stopped run continues by itself once its computer is back. */
  stoppedRunAutoContinues?: boolean;
  mode?: ChatMode;
  branchedFromChatId?: string;
  branchedFromChatTitle?: string;
  branchBoundaryIndex: number | undefined;
  showingLoadingIndicator?: boolean;
  workPresentation?: "inline" | "timeline-shell";
  // Inline status for mid-conversation summarization (when message already has content)
  summarizationStatus?: {
    status: "started" | "completed";
    message: string;
    startedAt?: number;
  } | null;
  // Callbacks
  onStartEdit: (messageId: string) => void;
  onSaveEdit: (newContent: string, remainingFileIds: string[]) => Promise<void>;
  onCancelEdit: () => void;
  onRegenerate: () => void | Promise<void>;
  agentRunSpendCapWarning?: Extract<
    RateLimitWarningData,
    { warningType: "agent-run-spend-cap" }
  >;
  onContinue?: (
    selectedModelOverride?: SelectedModel,
    limitRescue?: LimitRescueRequest,
  ) => void | Promise<void>;
  onBranchMessage?: (messageId: string) => void;
  onFeedback: (messageId: string, type: "positive" | "negative") => void;
  onFeedbackSubmit: (details: string) => Promise<void>;
  onFeedbackCancel: () => void;
  onShowAllFiles: (message: ChatMessage, fileDetails: FileDetails[]) => void;
  getCachedUrl: (fileId: string) => string | null | undefined;
}

// Custom comparison to minimize re-renders
function areMessageItemPropsEqual(
  prev: MessageItemProps,
  next: MessageItemProps,
): boolean {
  // Always re-render if these change
  if (prev.status !== next.status) return false;
  if (prev.canEdit !== next.canEdit) return false;
  if (prev.isEditing !== next.isEditing) return false;
  if (prev.isMobile !== next.isMobile) return false;
  if (prev.feedbackInputMessageId !== next.feedbackInputMessageId) return false;
  if (prev.index !== next.index) return false;
  if (prev.messagesLength !== next.messagesLength) return false;
  if (prev.lastAssistantMessageIndex !== next.lastAssistantMessageIndex)
    return false;
  if (prev.lastUserMessageIndex !== next.lastUserMessageIndex) return false;
  if (prev.finishReason !== next.finishReason) return false;
  if (prev.continueDisabledReason !== next.continueDisabledReason) return false;
  if (prev.stoppedComputerReconnected !== next.stoppedComputerReconnected)
    return false;
  if (prev.stoppedRunAutoContinues !== next.stoppedRunAutoContinues)
    return false;
  if (prev.onContinue !== next.onContinue) return false;
  if (prev.mode !== next.mode) return false;
  if (prev.agentRunSpendCapWarning !== next.agentRunSpendCapWarning)
    return false;
  if (prev.showingLoadingIndicator !== next.showingLoadingIndicator)
    return false;
  if (prev.workPresentation !== next.workPresentation) return false;
  if (prev.summarizationStatus?.status !== next.summarizationStatus?.status)
    return false;
  if (prev.summarizationStatus?.message !== next.summarizationStatus?.message)
    return false;
  if (
    prev.summarizationStatus?.startedAt !== next.summarizationStatus?.startedAt
  )
    return false;
  if (prev.tempChatFileDetails !== next.tempChatFileDetails) return false;
  if (prev.fileCards !== next.fileCards) return false;

  // Compare message by reference first, then by parts length for streaming
  if (prev.message !== next.message) {
    // During streaming, parts array changes
    if (prev.message.id !== next.message.id) return false;
    if (prev.message.parts.length !== next.message.parts.length) return false;
    // Check if last part changed (most likely during streaming)
    const prevLastPart = prev.message.parts[prev.message.parts.length - 1];
    const nextLastPart = next.message.parts[next.message.parts.length - 1];
    if (prevLastPart !== nextLastPart) return false;
    // Persisted file metadata can arrive with unchanged parts; file cards and
    // inline sandbox download links both depend on it.
    if (prev.message.fileDetails !== next.message.fileDetails) return false;
    // generationTimeMs arrives in message-metadata after the last text-delta;
    // parts may be unchanged but metadata needs to trigger a re-render so the
    // "Worked for X" pill shows the duration.
    if (prev.message.metadata?.mode !== next.message.metadata?.mode)
      return false;
    if (
      prev.message.metadata?.generationStartedAt !==
      next.message.metadata?.generationStartedAt
    )
      return false;
    if (
      prev.message.metadata?.generationTimeMs !==
      next.message.metadata?.generationTimeMs
    )
      return false;
    if (
      prev.message.metadata?.feedbackType !==
      next.message.metadata?.feedbackType
    )
      return false;
    if (
      prev.message.metadata?.userStopped !== next.message.metadata?.userStopped
    )
      return false;
    if (
      prev.message.metadata?.goal?.sent !== next.message.metadata?.goal?.sent ||
      prev.message.metadata?.goal?.achievedElapsedMs !==
        next.message.metadata?.goal?.achievedElapsedMs
    )
      return false;
    if (prev.message.createdAt !== next.message.createdAt) return false;
    if (prev.message.metadata?.createdAt !== next.message.metadata?.createdAt)
      return false;
  }

  return true;
}

export const MessageItem = memo(function MessageItem({
  message,
  index,
  messagesLength,
  lastAssistantMessageIndex,
  lastUserMessageIndex,
  status,
  canEdit,
  isEditing,
  isMobile,
  feedbackInputMessageId,
  tempChatFileDetails,
  fileCards,
  finishReason,
  continueDisabledReason,
  stoppedComputerReconnected,
  stoppedRunAutoContinues,
  mode,
  branchedFromChatId,
  branchedFromChatTitle,
  branchBoundaryIndex,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onRegenerate,
  onContinue,
  onBranchMessage,
  onFeedback,
  onFeedbackSubmit,
  onFeedbackCancel,
  onShowAllFiles,
  getCachedUrl,
  showingLoadingIndicator,
  workPresentation = "inline",
  summarizationStatus,
  agentRunSpendCapWarning,
}: MessageItemProps) {
  const [isHovered, setIsHovered] = useState(false);
  const [isUserMessageExpanded, setIsUserMessageExpanded] = useState(false);
  const isUser = message.role === "user";
  const isLastAssistantMessage =
    message.role === "assistant" &&
    lastAssistantMessageIndex !== undefined &&
    index === lastAssistantMessageIndex;
  const canRegenerate =
    message.metadata?.mode !== "agent" &&
    (status === "ready" || status === "error");
  const isLastMessage = index === messagesLength - 1;

  // Only the last assistant message should propagate "streaming" status to its
  // tool handlers. Old messages may have tools stuck in input-available /
  // input-streaming state (e.g. from a broken stream) — passing the global
  // "streaming" status to them would incorrectly show shimmer animations.
  const effectiveStatus: ChatStatus =
    status === "streaming" && !isLastAssistantMessage ? "ready" : status;

  // Memoize expensive computations
  const messageText = useMemo(
    () => extractMessageText(message.parts),
    [message.parts],
  );

  const messageHasTextContent = useMemo(
    () => hasTextContent(message.parts),
    [message.parts],
  );

  // Memoize part filtering - only recompute when parts change
  const {
    fileParts,
    nonFileParts,
    workParts,
    workPartIndexes,
    trailingTextParts,
    trailingTextOffset,
    savedResults,
  } = useMemo(() => splitWorkedForParts(message.parts), [message.parts]);
  const workProjection = useMemo(
    () =>
      workPresentation === "timeline-shell"
        ? EMPTY_AGENT_WORK_PROJECTION
        : projectAgentWorkParts(message.parts, workPartIndexes),
    [message.parts, workPartIndexes, workPresentation],
  );
  const renderedNonFileParts =
    workPresentation === "timeline-shell" ? trailingTextParts : nonFileParts;
  const shouldRenderWorkedFor =
    message.metadata?.mode === "agent" && workPresentation === "inline";
  // Saved hunt results and read reports are kept out of the work and shown
  // once below the answer, so they stay visible when Worked for is collapsed.
  // Other views render them in place with the rest of the message.
  const showsSavedResults =
    shouldRenderWorkedFor || workPresentation === "timeline-shell";

  const shouldCollapseUserMessage =
    isUser &&
    nonFileParts.length > 0 &&
    nonFileParts.every((part) => part.type === "text") &&
    isLongUserMessageText(messageText);

  const collapsedUserMessageText = useMemo(
    () => (shouldCollapseUserMessage ? getUserMessagePreview(messageText) : ""),
    [messageText, shouldCollapseUserMessage],
  );

  const handleShowFullUserMessage = useCallback(() => {
    setIsUserMessageExpanded(true);
  }, []);

  const handleShowLessUserMessage = useCallback(() => {
    setIsUserMessageExpanded(false);
  }, []);

  const isStreamingThisMessage =
    message.role === "assistant" &&
    isLastAssistantMessage &&
    effectiveStatus === "streaming";

  const generationTimeMs =
    typeof message.metadata?.generationTimeMs === "number"
      ? message.metadata.generationTimeMs
      : undefined;
  const generationStartedAt =
    typeof message.metadata?.generationStartedAt === "number"
      ? message.metadata.generationStartedAt
      : undefined;
  const shouldShowWorkingTimer = isStreamingThisMessage;
  const shouldUseWorkedFor = message.metadata?.mode === "agent";
  const deferReasoningCollapseUntilWorkedFor =
    shouldRenderWorkedFor &&
    workParts.length > 0 &&
    trailingTextParts.length > 0;
  const terminalOutputByToolCallId = useMemo(() => {
    if (workProjection.terminalChunksByToolCallId.size === 0) {
      return EMPTY_TERMINAL_OUTPUT_MAP;
    }
    const outputByToolCallId = new Map<string, string>();
    for (const [
      toolCallId,
      chunks,
    ] of workProjection.terminalChunksByToolCallId) {
      outputByToolCallId.set(toolCallId, chunks.join(""));
    }
    return outputByToolCallId;
  }, [workProjection.terminalChunksByToolCallId]);

  const hasFileContent = fileParts.length > 0;
  const hasAnyContent = messageHasTextContent || hasFileContent;

  // Memoize file details
  const effectiveFileDetails = useMemo(() => {
    if (isUser) return undefined;
    return (
      message.fileDetails || tempChatFileDetails?.get(message.id) || undefined
    );
  }, [isUser, message.fileDetails, message.id, tempChatFileDetails]);

  // Inline sandbox links resolve against this message's effectiveFileDetails;
  // a turn-level card projection may show fewer cards than it authorizes.
  const cardFileDetails = isUser
    ? undefined
    : (fileCards ?? effectiveFileDetails);
  const savedFiles = useMemo(() => {
    if (!cardFileDetails) return [];
    return cardFileDetails.filter((f) => f.url || f.fileId || f.s3Key);
  }, [cardFileDetails]);
  const showsFileParts = !isUser && hasFileContent && nonFileParts.length === 0;
  const showsSavedFiles =
    !isUser &&
    savedFiles.length > 0 &&
    !(status === "streaming" && isLastAssistantMessage);

  const renderAssistantPart = (
    part: ChatMessage["parts"][number],
    partIndex: number,
  ) => (
    <MessagePartHandler
      key={`${message.id}-${partIndex}`}
      message={message}
      part={part}
      partIndex={partIndex}
      status={effectiveStatus}
      isLastMessage={isLastMessage}
      keepLatestReasoningOpenDuringStreaming={shouldUseWorkedFor}
      deferReasoningCollapseUntilParent={deferReasoningCollapseUntilWorkedFor}
      terminalOutputByToolCallId={terminalOutputByToolCallId}
      sharedFileDetails={effectiveFileDetails}
    />
  );

  // Steers stay visible once a finished run collapses its work: they show
  // between Worked for and the answer instead of inside the collapsed work.
  const steerActivities = workProjection.activities.filter(({ part }) =>
    isAgentSteerPart(part),
  );
  // Only steers would be left inside Worked for: show them without it.
  const hasCollapsibleWork =
    steerActivities.length === 0 ||
    workProjection.activities.length > steerActivities.length;
  const renderSteers = () =>
    steerActivities.length > 0 ? (
      <div key="steers">
        {steerActivities.map(({ part, partIndex }) =>
          renderAssistantPart(part, partIndex),
        )}
      </div>
    ) : null;

  const renderWorkParts = (omitSteers = false) => (
    <>
      {(omitSteers
        ? workProjection.activities.filter(
            ({ part }) => !isAgentSteerPart(part),
          )
        : workProjection.activities
      ).map(({ id, part, partIndex, groupedParts }) =>
        groupedParts ? (
          <SubagentToolGroup
            key={id}
            message={message}
            parts={groupedParts.map(({ part: groupedPart }) => groupedPart)}
            status={effectiveStatus}
          />
        ) : (
          renderAssistantPart(part, partIndex)
        ),
      )}
    </>
  );

  const renderSavedResults = () =>
    showsSavedResults && savedResults.length > 0 ? (
      <div key="saved-results" className="space-y-3">
        {savedResults.map(({ part, partIndex }) =>
          renderAssistantPart(part, partIndex),
        )}
      </div>
    ) : null;

  const shouldShowBranchIndicator = Boolean(
    branchedFromChatId &&
    branchedFromChatTitle &&
    branchBoundaryIndex !== undefined &&
    branchBoundaryIndex >= 0 &&
    index === branchBoundaryIndex,
  );

  // Memoize web sources extraction
  const webSources = useMemo(() => {
    if (isUser) return [];
    if (isLastAssistantMessage && status === "streaming") return [];
    return extractWebSourcesFromMessage(message as any);
  }, [isUser, isLastAssistantMessage, status, message]);

  // Stable event handlers
  const handleMouseEnter = useCallback(() => {
    if (!isMobile) setIsHovered(true);
  }, [isMobile]);

  const handleMouseLeave = useCallback(() => {
    if (!isMobile) setIsHovered(false);
  }, [isMobile]);

  const handleEdit = useCallback(() => {
    onStartEdit(message.id);
  }, [onStartEdit, message.id]);

  const handleBranch = useCallback(() => {
    onBranchMessage?.(message.id);
  }, [onBranchMessage, message.id]);

  const handleFeedbackClick = useCallback(
    (type: "positive" | "negative") => {
      onFeedback(message.id, type);
    },
    [onFeedback, message.id],
  );

  // Memoize editable files for MessageEditor
  const editableFiles = useMemo(() => {
    return fileParts
      .filter((part) => part.fileId)
      .map((part) => {
        return {
          fileId: part.fileId as string,
          name: part.name || part.filename || "File",
          mediaType: part.mediaType,
          url: part.url || getCachedUrl(part.fileId as string),
        } as EditableFile;
      });
  }, [fileParts, getCachedUrl]);

  // Skip rendering empty assistant message when loading indicator is shown
  // (the loading indicator is shown separately in Messages.tsx)
  if (isLastAssistantMessage && !hasAnyContent && showingLoadingIndicator) {
    return null;
  }

  const showsUserStop =
    message.metadata?.userStopped === true &&
    !(isLastMessage && (status === "streaming" || status === "submitted"));
  // The divider explains a manual Stop; keep notices that need recovery.
  const userStopOwnsFinishNotice =
    showsUserStop &&
    !requiresManualAgentResume(finishReason) &&
    finishReason !== CLIENT_SAVED_FINISH_REASON;

  return (
    <Fragment>
      <div
        data-testid={isUser ? "user-message" : "assistant-message"}
        className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        {isEditing && isUser ? (
          <div className="w-full">
            <MessageEditor
              initialContent={messageText}
              initialFiles={editableFiles}
              onSave={onSaveEdit}
              onCancel={onCancelEdit}
            />
          </div>
        ) : (
          <div
            className={`${
              isUser
                ? "w-full flex flex-col gap-1 items-end"
                : "flow-root w-full text-foreground"
            } overflow-clip`}
          >
            {/* Render file parts first for user messages */}
            {isUser && fileParts.length > 0 && (
              <div className="flex flex-wrap items-center justify-end gap-2 w-full">
                {fileParts.map((part, partIndex) => (
                  <FilePartRenderer
                    key={`${message.id}-file-${partIndex}`}
                    part={part}
                    partIndex={partIndex}
                    messageId={message.id}
                    totalFileParts={fileParts.length}
                  />
                ))}
              </div>
            )}

            {/* Render text and other parts */}
            {(renderedNonFileParts.length > 0 ||
              (showsSavedResults && savedResults.length > 0)) && (
              <div
                data-testid="message-content"
                className={`${
                  isUser
                    ? "max-w-[80%] bg-secondary rounded-[18px] px-4 py-1.5 data-[multiline]:py-3 rounded-se-lg text-primary-foreground border border-border"
                    : "flow-root w-full prose space-y-3 max-w-none dark:prose-invert min-w-0"
                } overflow-clip`}
              >
                {isUser ? (
                  <div className="whitespace-pre-wrap break-words">
                    {shouldCollapseUserMessage && !isUserMessageExpanded ? (
                      <>
                        <div>{collapsedUserMessageText}</div>
                        <div aria-hidden="true">...</div>
                        <button
                          type="button"
                          onClick={handleShowFullUserMessage}
                          aria-expanded={false}
                          className="mt-2 flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
                        >
                          <span>Show fulll message</span>
                          <ChevronDown className="size-4 shrink-0" />
                        </button>
                      </>
                    ) : (
                      <>
                        {renderedNonFileParts.map((part, partIndex) => (
                          <MessagePartHandler
                            key={`${message.id}-${partIndex}`}
                            message={message}
                            part={part}
                            partIndex={partIndex}
                            status={effectiveStatus}
                            terminalOutputByToolCallId={
                              terminalOutputByToolCallId
                            }
                          />
                        ))}
                        {shouldCollapseUserMessage && isUserMessageExpanded && (
                          <button
                            type="button"
                            onClick={handleShowLessUserMessage}
                            aria-expanded={true}
                            className="mt-2 flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
                          >
                            <span>Show less</span>
                            <ChevronUp className="size-4 shrink-0" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                ) : !shouldRenderWorkedFor ? (
                  <>
                    {renderedNonFileParts.map((part, partIndex) => (
                      <MessagePartHandler
                        key={`${message.id}-${partIndex}`}
                        message={message}
                        part={part}
                        partIndex={partIndex}
                        status={effectiveStatus}
                        isLastMessage={isLastMessage}
                        terminalOutputByToolCallId={terminalOutputByToolCallId}
                        sharedFileDetails={effectiveFileDetails}
                      />
                    ))}
                    {renderSavedResults()}
                  </>
                ) : shouldShowWorkingTimer ? (
                  <>
                    {workParts.length > 0 && (
                      <WorkedFor
                        key="work"
                        hasWork={workProjection.hasExpandableWork}
                        defaultOpen
                        isTiming={shouldShowWorkingTimer}
                      >
                        <WorkedForTrigger
                          isTiming
                          startedAt={generationStartedAt}
                        />
                        <WorkedForContent>{renderWorkParts()}</WorkedForContent>
                      </WorkedFor>
                    )}
                    {trailingTextParts.length > 0 && (
                      <div
                        className={
                          workParts.length > 0 ? "mt-4 space-y-3" : "space-y-3"
                        }
                      >
                        {trailingTextParts.map((part, partIndex) =>
                          renderAssistantPart(
                            part,
                            trailingTextOffset + partIndex,
                          ),
                        )}
                      </div>
                    )}
                    {renderSavedResults()}
                  </>
                ) : trailingTextParts.length === 0 ? (
                  // If a run stops before producing final text, keep the work
                  // visible inline instead of leaving only a collapsed header.
                  <>
                    {renderWorkParts()}
                    {renderSavedResults()}
                  </>
                ) : (
                  <>
                    {workParts.length > 0 && hasCollapsibleWork && (
                      <WorkedFor
                        key="work"
                        hasWork={workProjection.hasExpandableWork}
                        isTiming={shouldShowWorkingTimer}
                      >
                        <WorkedForTrigger durationMs={generationTimeMs} />
                        <WorkedForContent lazy>
                          {() => renderWorkParts(true)}
                        </WorkedForContent>
                      </WorkedFor>
                    )}
                    {renderSteers()}
                    {trailingTextParts.length > 0 && (
                      <div
                        className={
                          workParts.length > 0 ? "mt-4 space-y-3" : "space-y-3"
                        }
                      >
                        {trailingTextParts.map((part, partIndex) =>
                          renderAssistantPart(
                            part,
                            trailingTextOffset + partIndex,
                          ),
                        )}
                      </div>
                    )}
                    {renderSavedResults()}
                  </>
                )}
              </div>
            )}

            {/* For assistant messages without the user-specific styling, render files mixed with content */}
            {showsFileParts && (
              <div className="flow-root prose space-y-3 max-w-none dark:prose-invert min-w-0 overflow-clip">
                {message.parts.map((part, partIndex) => (
                  <MessagePartHandler
                    key={`${message.id}-${partIndex}`}
                    message={message}
                    part={part}
                    partIndex={partIndex}
                    status={effectiveStatus}
                    terminalOutputByToolCallId={terminalOutputByToolCallId}
                    sharedFileDetails={effectiveFileDetails}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* Saved files from tools (hidden only on the actively streaming message - previous messages always show files) */}
        {showsSavedFiles && (
          <div className="mt-2 flex flex-wrap items-center gap-2 w-full animate-in fade-in-0 duration-200">
            {savedFiles.length > 2 ? (
              <>
                {/* Show only last file when more than 2 */}
                <FilePartRenderer
                  key={`${message.id}-saved-file-${savedFiles.length - 1}`}
                  part={{
                    url: savedFiles[savedFiles.length - 1].url ?? undefined,
                    fileId: savedFiles[savedFiles.length - 1].fileId,
                    s3Key: savedFiles[savedFiles.length - 1].s3Key,
                    name: savedFiles[savedFiles.length - 1].name,
                    filename: savedFiles[savedFiles.length - 1].name,
                    mediaType: savedFiles[savedFiles.length - 1].mediaType,
                    sizeBytes: savedFiles[savedFiles.length - 1].sizeBytes,
                  }}
                  partIndex={savedFiles.length - 1}
                  messageId={message.id}
                  totalFileParts={savedFiles.length}
                />
                {/* View all files button */}
                <button
                  onClick={() => onShowAllFiles(message, cardFileDetails || [])}
                  className="h-[55px] ps-4 pe-1.5 w-full max-w-80 min-w-64 flex items-center gap-1.5 rounded-[12px] border-[0.5px] border-border bg-background hover:bg-secondary transition-colors"
                  type="button"
                  aria-label="View all files"
                >
                  <FileSearch
                    className="w-4 h-4 text-muted-foreground"
                    strokeWidth={2}
                  />
                  <span className="text-sm text-muted-foreground">
                    View all files in this task
                  </span>
                </button>
              </>
            ) : (
              /* Show all files when 2 or less */
              savedFiles.map((file, fileIndex) => (
                <FilePartRenderer
                  key={`${message.id}-saved-file-${fileIndex}`}
                  part={{
                    url: file.url ?? undefined,
                    fileId: file.fileId,
                    s3Key: file.s3Key,
                    name: file.name,
                    filename: file.name,
                    mediaType: file.mediaType,
                    sizeBytes: file.sizeBytes,
                  }}
                  partIndex={fileIndex}
                  messageId={message.id}
                  totalFileParts={savedFiles.length}
                />
              ))
            )}
          </div>
        )}

        {/* Inline summarization status - only shown when last assistant message has content */}
        {isLastAssistantMessage &&
          hasAnyContent &&
          summarizationStatus?.status === "started" && (
            <SummarizationStatusDivider
              status={summarizationStatus.status}
              message={summarizationStatus.message}
              startedAt={summarizationStatus.startedAt}
              className="mb-1 mt-3"
            />
          )}

        {/* Finish reason notice under last assistant message */}
        {isLastAssistantMessage &&
          index > (lastUserMessageIndex ?? -1) &&
          status !== "streaming" &&
          !userStopOwnsFinishNotice && (
            <FinishReasonNotice
              finishReason={finishReason}
              lastSavedStep={
                messageText.trim() ||
                showsFileParts ||
                showsSavedFiles ||
                workProjection.activities.length > 0 ||
                message.parts.some((part) => part.type.startsWith("tool-"))
                  ? "agent-progress"
                  : "conversation"
              }
              continueDisabledReason={continueDisabledReason}
              stoppedComputerReconnected={stoppedComputerReconnected}
              stoppedRunAutoContinues={stoppedRunAutoContinues}
              status={status}
              mode={mode}
              agentRunSpendCapPremiumContinuationAllowed={
                agentRunSpendCapWarning?.premiumContinuationAllowed
              }
              onContinue={onContinue}
            />
          )}

        {message.metadata?.goal && (
          <div
            className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
            aria-label="Goal message status"
          >
            {isUser && message.metadata.goal.sent ? (
              <>
                <GoalTargetIcon className="size-3.5" aria-hidden="true" />
                <span>Sent as goal</span>
              </>
            ) : !isUser &&
              typeof message.metadata.goal.achievedElapsedMs === "number" ? (
              <>
                <CircleCheck className="size-3.5" aria-hidden="true" />
                <span title="Time spent pursuing the goal">
                  Goal achieved in{" "}
                  {formatGoalDuration(message.metadata.goal.achievedElapsedMs)}
                </span>
              </>
            ) : null}
          </div>
        )}
        <MessageActions
          messageText={messageText}
          isUser={isUser}
          isLastAssistantMessage={isLastAssistantMessage}
          canRegenerate={canRegenerate}
          onRegenerate={onRegenerate}
          onEdit={handleEdit}
          canEdit={canEdit}
          onBranch={!isUser && onBranchMessage ? handleBranch : undefined}
          isHovered={isHovered}
          isEditing={isEditing}
          isMobile={isMobile}
          messageCreatedAt={
            (isUser
              ? undefined
              : getAssistantCompletedAt(
                  generationStartedAt,
                  generationTimeMs,
                )) ??
            message.createdAt ??
            message.metadata?.createdAt
          }
          status={status}
          onFeedback={handleFeedbackClick}
          existingFeedback={message.metadata?.feedbackType || null}
          isAwaitingFeedbackDetails={feedbackInputMessageId === message.id}
          sources={webSources}
        />

        {/* Show feedback input for negative feedback */}
        {feedbackInputMessageId === message.id && (
          <div className="w-full">
            <FeedbackInput
              onSend={onFeedbackSubmit}
              onCancel={onFeedbackCancel}
            />
          </div>
        )}
      </div>

      {showsUserStop && (
        <div
          data-testid="user-stop-divider"
          className="mt-2 flex items-center gap-2 py-3 text-sm sm:gap-4"
        >
          <div
            aria-hidden
            className="h-px min-w-2 flex-1 bg-border sm:min-w-4"
          />
          <div className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-medium text-foreground/80">
              <CircleStop
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
              Run interrupted
            </span>{" "}
            <span className="whitespace-nowrap text-muted-foreground">
              <span aria-hidden>· </span>Stopped by user
            </span>
          </div>
          <div
            aria-hidden
            className="h-px min-w-2 flex-1 bg-border sm:min-w-4"
          />
        </div>
      )}

      {/* Branch indicator - show after the branched message */}
      {shouldShowBranchIndicator && (
        <BranchIndicator
          branchedFromChatId={branchedFromChatId!}
          branchedFromChatTitle={branchedFromChatTitle!}
        />
      )}
    </Fragment>
  );
}, areMessageItemPropsEqual);

function formatGoalDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
