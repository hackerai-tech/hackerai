import { Button } from "@/components/ui/button";
import {
  Trash,
  CornerDownRight,
  MoreHorizontal,
  Pencil,
  ListX,
} from "lucide-react";
import type { QueuedMessage, QueueBehavior } from "@/types/chat";
import { useEffect, useState, type KeyboardEvent } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import TextareaAutosize from "react-textarea-autosize";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/use-media-query";
import { detectTextDirection } from "@/lib/chat/markdown-direction";

interface QueuedMessagesPanelProps {
  messages: QueuedMessage[];
  agentSteeringEnabled?: boolean;
  onSendNow: (messageId: string) => void;
  onEdit: (messageId: string, text: string) => void;
  onEditingMessageChange: (messageId: string | null) => void;
  onDelete: (messageId: string) => void;
  isStreaming: boolean;
  queueBehavior?: QueueBehavior;
  onQueueBehaviorChange?: (behavior: QueueBehavior) => void;
}

interface QueuedMessageMenuProps {
  message: QueuedMessage;
  queueBehavior: QueueBehavior;
  agentSteeringEnabled: boolean;
  onEdit: () => void;
  onQueueBehaviorChange?: (behavior: QueueBehavior) => void;
}

interface QueuedMessageRowProps {
  message: QueuedMessage;
  isEditing: boolean;
  isStreaming: boolean;
  queueBehavior: QueueBehavior;
  agentSteeringEnabled: boolean;
  onSendNow: (messageId: string) => void;
  onEdit: (messageId: string, text: string) => void;
  onStartEditing: (messageId: string) => void;
  onFinishEditing: () => void;
  onDelete: (messageId: string) => void;
  onQueueBehaviorChange?: (behavior: QueueBehavior) => void;
}

const QueuedMessageMenu = ({
  message,
  queueBehavior,
  agentSteeringEnabled,
  onEdit,
  onQueueBehaviorChange,
}: QueuedMessageMenuProps) => {
  const toggleQueueBehavior = () => {
    const nextBehavior =
      queueBehavior !== "queue"
        ? "queue"
        : agentSteeringEnabled
          ? "steer"
          : "stop-and-send";
    onQueueBehaviorChange?.(nextBehavior);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-7 p-0"
          aria-label={`More options for queued message: ${message.text}`}
        >
          <MoreHorizontal className="w-4 h-4 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem
          disabled={!!message.deliveryStatus}
          className="cursor-pointer"
          onSelect={onEdit}
        >
          <Pencil />
          Edit message
        </DropdownMenuItem>
        <DropdownMenuItem
          className="cursor-pointer"
          onSelect={toggleQueueBehavior}
        >
          <ListX />
          {queueBehavior === "queue" ? "Turn off queueing" : "Turn on queueing"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

const QueuedMessageRow = ({
  message,
  isEditing,
  isStreaming,
  queueBehavior,
  agentSteeringEnabled,
  onSendNow,
  onEdit,
  onStartEditing,
  onFinishEditing,
  onDelete,
  onQueueBehaviorChange,
}: QueuedMessageRowProps) => {
  const [editText, setEditText] = useState(message.text);
  const canHover = useMediaQuery("(hover: hover) and (pointer: fine)");
  // Lay out an Arabic or Hebrew prompt right to left, so truncation clips its
  // end and punctuation stays on the correct side. Code always reads left to
  // right, so, as in replies, it does not count toward the direction.
  const dir =
    detectTextDirection(
      // A fence closes only on its own marker, so a shorter fence line
      // inside a longer fence stays code.
      message.text.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g, " "),
    ) ?? undefined;

  const startEditing = () => {
    setEditText(message.text);
    onStartEditing(message.id);
  };

  const cancelEditing = () => {
    setEditText(message.text);
    onFinishEditing();
  };

  const saveEditing = () => {
    const trimmedText = editText.trim();
    if (!trimmedText && !message.files?.length) return;

    onEdit(message.id, trimmedText);
    onFinishEditing();
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelEditing();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      saveEditing();
    }
  };

  const content = (
    <>
      <div className="flex-1 min-w-0">
        {isEditing ? (
          <div className="space-y-2">
            <TextareaAutosize
              autoFocus
              value={editText}
              onChange={(event) => setEditText(event.target.value)}
              onKeyDown={handleEditKeyDown}
              minRows={1}
              maxRows={6}
              aria-label="Edit queued message"
              className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7"
                onClick={cancelEditing}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7"
                onClick={saveEditing}
                disabled={!editText.trim() && !message.files?.length}
              >
                Save
              </Button>
            </div>
          </div>
        ) : (
          <>
            {canHover && message.text ? (
              <Tooltip delayDuration={500}>
                <TooltipTrigger asChild>
                  <div
                    tabIndex={0}
                    dir={dir}
                    className="text-sm truncate text-foreground rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {message.text}
                  </div>
                </TooltipTrigger>
                <TooltipContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  collisionPadding={16}
                  dir={dir}
                  className="max-w-[min(36rem,calc(100vw-2rem))] max-h-[min(50vh,var(--radix-tooltip-content-available-height))] overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere text-sm text-start text-pretty leading-relaxed p-4"
                >
                  {message.text}
                </TooltipContent>
              </Tooltip>
            ) : (
              <div dir={dir} className="text-sm truncate text-foreground">
                {message.text}
              </div>
            )}
            {message.dispatching && !message.deliveryStatus && (
              <div
                className="text-xs text-muted-foreground mt-0.5"
                role="status"
              >
                Sending…
              </div>
            )}
            {/* While a run works, the server sends queued messages after it. */}
            {message.held &&
              !isStreaming &&
              !message.dispatching &&
              !message.deliveryStatus && (
                <div
                  className="text-xs text-muted-foreground mt-0.5"
                  role="status"
                >
                  {message.fromSteer
                    ? "Unread by the Agent. Send it when you are ready."
                    : "Queued earlier. Send it when you are ready."}
                </div>
              )}
            {message.deliveryStatus && (
              <div
                className="text-xs text-muted-foreground mt-0.5"
                role="status"
              >
                {message.deliveryStatus === "sending"
                  ? "Checking delivery…"
                  : message.deliveryStatus === "active"
                    ? "Active run found. Check delivery after it finishes."
                    : "Delivery not confirmed. Retry checks for an active run first."}
              </div>
            )}
            {message.files && message.files.length > 0 && (
              <div className="text-xs text-muted-foreground mt-0.5">
                {message.files.length} file
                {message.files.length > 1 ? "s" : ""}
              </div>
            )}
          </>
        )}
      </div>

      {/* The server is sending it: it can no longer be changed here. */}
      {!isEditing && !message.dispatching && (
        <div className="flex items-center gap-1 flex-shrink-0">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={message.deliveryStatus === "sending"}
            onClick={() => onSendNow(message.id)}
            className="h-7 px-2 text-xs"
            title={
              message.deliveryStatus && message.deliveryStatus !== "sending"
                ? "Check for an active run before retrying this message"
                : isStreaming
                  ? agentSteeringEnabled && !message.files?.length
                    ? "Send this message to the Agent before its next step"
                    : "Stop the current response and steer with this message"
                  : "Send this queued message now"
            }
          >
            <CornerDownRight className="w-3 h-3 mr-1" />
            {message.deliveryStatus === "active"
              ? "Check delivery"
              : message.deliveryStatus === "failed"
                ? "Retry"
                : "Steer"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => onDelete(message.id)}
            className="h-7 w-7 p-0"
            aria-label={`Remove queued message: ${message.text}`}
            title="Remove from queue"
          >
            <Trash className="w-4 h-4" />
          </Button>
          <QueuedMessageMenu
            message={message}
            queueBehavior={queueBehavior}
            agentSteeringEnabled={agentSteeringEnabled}
            onEdit={startEditing}
            onQueueBehaviorChange={onQueueBehaviorChange}
          />
        </div>
      )}
    </>
  );

  const rowClassName = "flex items-start gap-2 py-0.5 min-w-0";

  return (
    <div className={rowClassName} data-testid={`queued-message-${message.id}`}>
      {content}
    </div>
  );
};

export const QueuedMessagesPanel = ({
  messages,
  agentSteeringEnabled = false,
  onSendNow,
  onEdit,
  onEditingMessageChange,
  onDelete,
  isStreaming,
  queueBehavior = "queue",
  onQueueBehaviorChange,
}: QueuedMessagesPanelProps) => {
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  useEffect(() => () => onEditingMessageChange(null), [onEditingMessageChange]);

  if (messages.length === 0) {
    return null;
  }

  const setEditingMessage = (messageId: string | null) => {
    setEditingMessageId(messageId);
    onEditingMessageChange(messageId);
  };

  const renderMessage = (message: QueuedMessage) => (
    <QueuedMessageRow
      key={message.id}
      message={message}
      isEditing={editingMessageId === message.id}
      isStreaming={isStreaming}
      queueBehavior={queueBehavior}
      agentSteeringEnabled={agentSteeringEnabled}
      onSendNow={onSendNow}
      onEdit={onEdit}
      onStartEditing={setEditingMessage}
      onFinishEditing={() => setEditingMessage(null)}
      onDelete={onDelete}
      onQueueBehaviorChange={onQueueBehaviorChange}
    />
  );

  return (
    <div className="mx-0 rounded-[22px_22px_0px_0px] border border-black/8 dark:border-border border-b-0 bg-input-chat md:mx-4">
      <div className="px-4 pt-3 pb-1 space-y-1 max-h-[240px] overflow-y-auto">
        {messages.map(renderMessage)}
      </div>
    </div>
  );
};
