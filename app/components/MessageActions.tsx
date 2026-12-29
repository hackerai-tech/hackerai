import { SourceIcon } from "./SourceIcon";
import {
  Copy,
  Check,
  RotateCcw,
  Pencil,
  ThumbsUp,
  ThumbsDown,
  Split,
} from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ChatStatus } from "@/types";
import { WithTooltip } from "@/components/ui/with-tooltip";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  formatMessageActionTimestamp,
  type MessageActionTimestamp,
} from "@/lib/utils/message-time";
import { recordMessageTimestampFailure } from "@/lib/posthog/message-time-diagnostics";
import { SourcesDialog } from "./SourcesDialog";

interface MessageActionsProps {
  messageText: string;
  isUser: boolean;
  isLastAssistantMessage: boolean;
  canRegenerate: boolean;
  onRegenerate: () => void | Promise<void>;
  onEdit: () => void;
  canEdit: boolean;
  onBranch?: () => void;
  isHovered: boolean;
  isEditing: boolean;
  isMobile?: boolean;
  messageCreatedAt?: number;
  status: ChatStatus;
  onFeedback?: (type: "positive" | "negative") => void;
  existingFeedback?: "positive" | "negative" | null;
  isAwaitingFeedbackDetails?: boolean;
  sources?: Array<{
    title?: string;
    url: string;
    text?: string;
    publishedDate?: string;
  }>;
}

interface MessageActionVisibility {
  shouldRenderActions: boolean;
  actionsAreVisible: boolean;
  shouldReserveTimestamp: boolean;
  timestampIsVisible: boolean;
}

const timestampClassName =
  "flex h-7 items-center px-1.5 text-xs leading-none text-muted-foreground tabular-nums whitespace-nowrap transition-opacity duration-200 ease-in-out";

const hiddenTimestampClassName =
  "pointer-events-none opacity-0 group-focus-within/message-actions:pointer-events-auto group-focus-within/message-actions:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100";

export function getMessageActionVisibility({
  isUser,
  isLastAssistantMessage,
  isMobile,
  isHovered,
  isEditing,
  isLastAssistantLoading,
  hasTimestamp,
}: {
  isUser: boolean;
  isLastAssistantMessage: boolean;
  isMobile: boolean;
  isHovered: boolean;
  isEditing: boolean;
  isLastAssistantLoading: boolean;
  hasTimestamp: boolean;
}): MessageActionVisibility {
  const shouldRenderActions = !isLastAssistantLoading && !isEditing;
  const isHistoricalAssistant = !isUser && !isLastAssistantMessage;
  const requiresDesktopHover = isUser || isHistoricalAssistant;
  const actionsAreVisible =
    shouldRenderActions && (!requiresDesktopHover || isMobile || isHovered);
  const shouldReserveTimestamp = shouldRenderActions && hasTimestamp;
  // Desktop times wait for hover or focus, even beside visible latest controls.
  const timestampIsVisible = shouldReserveTimestamp && (isMobile || isHovered);

  return {
    shouldRenderActions,
    actionsAreVisible,
    shouldReserveTimestamp,
    timestampIsVisible,
  };
}

function MessageTimestamp({
  dateTime,
  timestamp,
  isVisible,
}: {
  dateTime: string;
  timestamp: MessageActionTimestamp;
  isVisible: boolean;
}) {
  return (
    <WithTooltip
      display={timestamp.tooltip}
      trigger={
        // Focusable so keyboard users can reveal the row and read the full date.
        <time
          dateTime={dateTime}
          tabIndex={0}
          className={cn(
            timestampClassName,
            !isVisible && hiddenTimestampClassName,
          )}
        >
          {timestamp.label}
        </time>
      }
      side="bottom"
      delayDuration={300}
    />
  );
}

const MessageActionsComponent = ({
  messageText,
  isUser,
  isLastAssistantMessage,
  canRegenerate,
  onRegenerate,
  onEdit,
  canEdit,
  onBranch,
  isHovered,
  isEditing,
  isMobile = false,
  messageCreatedAt,
  status,
  onFeedback,
  existingFeedback,
  isAwaitingFeedbackDetails = false,
  sources = [],
}: MessageActionsProps) => {
  const [copied, setCopied] = useState(false);
  const [isSourcesOpen, setIsSourcesOpen] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const regenerateInFlightRef = useRef(false);
  const copyResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const mountedRef = useRef(true);
  const copyFailureShownRef = useRef(false);
  // Per-message so one message's success cannot dismiss another's retry.
  const copyFailedToastId = `message-copy-failed-${useId()}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyResetTimeoutRef.current) {
        clearTimeout(copyResetTimeoutRef.current);
        copyResetTimeoutRef.current = null;
      }
    };
  }, []);

  const clearCopyResetTimeout = () => {
    if (copyResetTimeoutRef.current) {
      clearTimeout(copyResetTimeoutRef.current);
      copyResetTimeoutRef.current = null;
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(messageText);
    } catch (error) {
      console.error("Failed to copy message:", error);
      if (mountedRef.current) {
        clearCopyResetTimeout();
        setCopied(false);
      }
      // The toast can outlive this message; retry still copies the same text.
      copyFailureShownRef.current = true;
      toast.error("Could not copy message", {
        id: copyFailedToastId,
        action: {
          label: "Try again",
          onClick: (event) => {
            // Keep the notice until the retry settles; success dismisses it.
            event.preventDefault();
            void handleCopy();
          },
        },
      });
      return;
    }

    if (copyFailureShownRef.current) {
      copyFailureShownRef.current = false;
      toast.dismiss(copyFailedToastId);
    }
    if (!mountedRef.current) return;
    setCopied(true);
    clearCopyResetTimeout();
    copyResetTimeoutRef.current = setTimeout(() => {
      copyResetTimeoutRef.current = null;
      if (mountedRef.current) setCopied(false);
    }, 2000);
  };

  const handleFeedback = (type: "positive" | "negative") => {
    if (onFeedback) {
      onFeedback(type);
    }
  };

  const handleRegenerate = () => {
    if (!canRegenerate || regenerateInFlightRef.current) return;
    regenerateInFlightRef.current = true;
    setIsRegenerating(true);

    const resetRegenerateGuard = () => {
      regenerateInFlightRef.current = false;
      if (mountedRef.current) {
        setIsRegenerating(false);
      }
    };

    void Promise.resolve()
      .then(onRegenerate)
      .catch((error) => {
        console.error("Failed to regenerate response:", error);
      })
      .finally(resetRegenerateGuard);
  };

  // Don't show actions for last assistant message when it's loading/streaming
  const isLastAssistantLoading =
    isLastAssistantMessage &&
    (status === "submitted" || status === "streaming");
  const shouldComputeTimestamp =
    typeof messageCreatedAt === "number" &&
    !isLastAssistantLoading &&
    !isEditing;
  const currentDayKey = shouldComputeTimestamp
    ? (() => {
        const now = new Date();
        return `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      })()
    : "";
  const formattedCreatedAt = useMemo(() => {
    if (!shouldComputeTimestamp || !currentDayKey) return null;
    return formatMessageActionTimestamp(
      messageCreatedAt,
      undefined,
      recordMessageTimestampFailure,
    );
  }, [shouldComputeTimestamp, messageCreatedAt, currentDayKey]);
  const timestampDateTime = useMemo(
    () =>
      formattedCreatedAt !== null && typeof messageCreatedAt === "number"
        ? new Date(messageCreatedAt).toISOString()
        : null,
    [formattedCreatedAt, messageCreatedAt],
  );
  const {
    shouldRenderActions,
    actionsAreVisible,
    shouldReserveTimestamp,
    timestampIsVisible,
  } = getMessageActionVisibility({
    isUser,
    isLastAssistantMessage,
    isMobile,
    isHovered,
    isEditing,
    isLastAssistantLoading,
    hasTimestamp: formattedCreatedAt !== null && timestampDateTime !== null,
  });

  return (
    <div
      className={cn(
        "group/message-actions mt-1 flex flex-wrap items-center gap-2 transition-opacity duration-200 ease-in-out",
        isUser ? "justify-end" : "justify-start",
        actionsAreVisible
          ? "opacity-100"
          : "pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
      )}
    >
      {shouldRenderActions ? (
        <>
          {isUser && shouldReserveTimestamp && (
            <MessageTimestamp
              dateTime={timestampDateTime!}
              timestamp={formattedCreatedAt!}
              isVisible={timestampIsVisible}
            />
          )}

          <div className="flex items-center space-x-2">
            <WithTooltip
              display={copied ? "Copied!" : "Copy message"}
              trigger={
                <button
                  onClick={handleCopy}
                  className="p-1.5 opacity-70 hover:opacity-100 transition-opacity rounded hover:bg-secondary text-muted-foreground"
                  aria-label={copied ? "Copied!" : "Copy message"}
                >
                  {copied ? <Check size={16} /> : <Copy size={16} />}
                </button>
              }
              side="bottom"
              delayDuration={300}
            />

            {/* Only the latest user-authored message can be edited. */}
            {isUser && canEdit && (
              <WithTooltip
                display={"Edit message"}
                trigger={
                  <button
                    onClick={onEdit}
                    className="p-1.5 opacity-70 hover:opacity-100 transition-opacity rounded hover:bg-secondary text-muted-foreground"
                    aria-label="Edit message"
                  >
                    <Pencil size={16} />
                  </button>
                }
                side="bottom"
                delayDuration={300}
              />
            )}

            {/* Show feedback buttons only for assistant messages. */}
            {!isUser && onFeedback && (
              <>
                {/* Hide positive feedback button when awaiting negative feedback details */}
                {!isAwaitingFeedbackDetails && (
                  <WithTooltip
                    display={"Good response"}
                    trigger={
                      <button
                        type="button"
                        onClick={() => handleFeedback("positive")}
                        className={`p-1.5 transition-opacity rounded hover:bg-secondary ${
                          existingFeedback === "positive"
                            ? "opacity-100 text-primary-foreground"
                            : "opacity-70 hover:opacity-100 text-muted-foreground"
                        }`}
                        aria-label="Good response"
                      >
                        <ThumbsUp
                          size={16}
                          fill={
                            existingFeedback === "positive"
                              ? "currentColor"
                              : "none"
                          }
                        />
                      </button>
                    }
                    side="bottom"
                    delayDuration={300}
                  />
                )}
                <WithTooltip
                  display={"Poor response"}
                  trigger={
                    <button
                      type="button"
                      onClick={() => handleFeedback("negative")}
                      className={`p-1.5 transition-opacity rounded hover:bg-secondary ${
                        existingFeedback === "negative" ||
                        isAwaitingFeedbackDetails
                          ? "opacity-100 text-primary-foreground"
                          : "opacity-70 hover:opacity-100 text-muted-foreground"
                      }`}
                      aria-label="Poor response"
                    >
                      <ThumbsDown
                        size={16}
                        fill={
                          existingFeedback === "negative" ||
                          isAwaitingFeedbackDetails
                            ? "currentColor"
                            : "none"
                        }
                      />
                    </button>
                  }
                  side="bottom"
                  delayDuration={300}
                />
              </>
            )}

            {/* Show regenerate only for eligible last assistant messages. */}
            {!isUser && isLastAssistantMessage && canRegenerate && (
              <WithTooltip
                display={"Regenerate response"}
                trigger={
                  <button
                    type="button"
                    onClick={handleRegenerate}
                    disabled={!canRegenerate || isRegenerating}
                    className="p-1.5 opacity-70 hover:opacity-100 disabled:opacity-50 transition-opacity rounded hover:bg-secondary text-muted-foreground"
                    aria-label="Regenerate response"
                  >
                    <RotateCcw size={16} />
                  </button>
                }
                side="bottom"
                delayDuration={300}
              />
            )}

            {/* Show branch only for assistant messages. */}
            {!isUser && onBranch && (
              <WithTooltip
                display={"Branch in new task"}
                trigger={
                  <button
                    type="button"
                    onClick={onBranch}
                    className="p-1.5 opacity-70 hover:opacity-100 transition-opacity rounded hover:bg-secondary text-muted-foreground"
                    aria-label="Branch in new task"
                  >
                    <Split className="rotate-90" size={16} />
                  </button>
                }
                side="bottom"
                delayDuration={300}
              />
            )}
          </div>

          {/* Sources (only for assistant messages with web results) - positioned at the end */}
          {!isUser && sources.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setIsSourcesOpen(true)}
              className="group/footnote bg-background hover:bg-muted flex w-fit items-center gap-1.5 rounded-3xl px-3 py-1.5 h-auto"
              aria-label="View sources"
            >
              <div className="flex flex-row-reverse">
                {sources.slice(0, 3).map((src, idx) => (
                  <div
                    key={`src-${idx}`}
                    className="border-background bg-background flex items-center overflow-clip rounded-full -ms-1.5 first:me-0 border-2 group-hover/footnote:border-muted relative"
                  >
                    <SourceIcon
                      url={src.url}
                      size={20}
                      className="shrink-0 rounded-full text-muted-foreground"
                    />
                  </div>
                ))}
              </div>
              <div className="text-muted-foreground mt-[-1px] text-[13px] font-medium">
                Sources
              </div>
            </Button>
          )}

          {!isUser && shouldReserveTimestamp && (
            <MessageTimestamp
              dateTime={timestampDateTime!}
              timestamp={formattedCreatedAt!}
              isVisible={timestampIsVisible}
            />
          )}
        </>
      ) : (
        <>
          {/* Invisible spacer buttons to maintain layout */}
          <div className="p-1.5 w-7 h-7" />
        </>
      )}

      {/* Sources Dialog */}
      {!isUser && sources.length > 0 && (
        <SourcesDialog
          open={isSourcesOpen}
          onOpenChange={setIsSourcesOpen}
          sources={sources}
        />
      )}
    </div>
  );
};

export const MessageActions = memo(MessageActionsComponent);
