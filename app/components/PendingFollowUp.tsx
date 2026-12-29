"use client";

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import TextareaAutosize from "react-textarea-autosize";
import { v4 as uuidv4 } from "uuid";
import { ArrowUp, Clock, Forward, Pencil, X } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { detectTextDirection } from "@/lib/chat/markdown-direction";
import { maskMarkdownCode } from "@/lib/chat/mask-markdown-code";

export type PendingFollowUpKind = "steer" | "queue";

export type PendingFollowUpItem = {
  kind: PendingFollowUpKind;
  id: string;
  text: string;
  /** The server pause of an edit in progress, from this tab or another. */
  editId?: string;
  /** A queued message that waits for the user to send it. */
  held?: boolean;
  fileCount?: number;
};

export type PendingFollowUpSendNow = {
  /** "Stop and send" when sending interrupts the running Agent. */
  label: "Send now" | "Stop and send";
  onSend: (id: string) => unknown;
};

type Action = "exposed" | "begin" | "save" | "cancel" | "remove";
type Outcome = "ok" | "unavailable" | "error";

// Only the action, the kind and the outcome: no text or IDs.
const track = (action: Action, kind: PendingFollowUpKind, outcome: Outcome) =>
  captureAuthenticatedEvent("agent_follow_up_edit", { action, kind, outcome });

const UNAVAILABLE =
  "This message was already sent, removed, or changed in another tab.";

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof ConvexError
    ? ((error.data as { message?: string } | undefined)?.message ?? fallback)
    : fallback;

type Busy = "begin" | "save" | "cancel" | "remove" | "send" | null;

// Only position the caret when the editor mounts. Refocusing must preserve a selection.
function placeCaretAtEnd(editor: HTMLTextAreaElement | null) {
  if (editor)
    editor.setSelectionRange(editor.value.length, editor.value.length);
}

/**
 * A follow-up the Agent has not read yet: an unread steer or a stored queued
 * message, shown in the conversation as a dashed bubble with direct actions.
 * Editing holds it on the server, so no run reads it and nothing sends it
 * until Save or Cancel. A hold without this tab's editor (a reload or another
 * tab) offers Resume and Remove only.
 */
export function PendingFollowUp({
  chatId,
  item,
  sendNow,
}: {
  chatId: string;
  item: PendingFollowUpItem;
  /** Queued messages only. An unread steer is already on its way. */
  sendNow?: PendingFollowUpSendNow;
}) {
  const changePending = useMutation(api.agentSteers.changePending);
  const [editId, setEditId] = useState<string | null>(null);
  const [replacedEditId, setReplacedEditId] = useState<string>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const exposed = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const { kind } = item;
  const noun = kind === "steer" ? "steer" : "queued message";

  useEffect(() => {
    mounted.current = true;
    if (!exposed.current) {
      exposed.current = true;
      track("exposed", kind, "ok");
    }
    return () => {
      mounted.current = false;
    };
  }, [kind]);

  const editing = editId !== null;
  // Another editor (a reload or another tab) holds it. Right after a resume,
  // the snapshot can still show the hold this editor replaced.
  const heldElsewhere =
    !!item.editId &&
    item.editId !== editId &&
    !(editing && item.editId === replacedEditId);
  const lostHold = editing && heldElsewhere;

  // One request at a time, so a double click never sends a second change.
  const run = async <T,>(
    next: Exclude<Busy, null>,
    task: () => Promise<T>,
  ): Promise<T | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy(next);
    setError(null);
    try {
      return await task();
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const change = async (
    action: Exclude<Action, "exposed">,
    args: { editId?: string; previousEditId?: string; text?: string },
    failure: string,
  ): Promise<Outcome> => {
    let outcome: Outcome;
    try {
      outcome = await changePending({
        chatId,
        id: item.id,
        kind,
        action,
        ...args,
      });
    } catch (caught) {
      outcome = "error";
      if (mounted.current) setError(errorMessage(caught, failure));
    }
    track(action, kind, outcome);
    if (outcome === "unavailable" && mounted.current) setError(UNAVAILABLE);
    return outcome;
  };

  const begin = () =>
    run("begin", async () => {
      const nextEditId = uuidv4();
      const startText = item.text;
      const previousEditId = item.editId;
      const outcome = await change(
        "begin",
        {
          editId: nextEditId,
          text: startText,
          ...(previousEditId ? { previousEditId } : {}),
        },
        "Couldn't start editing. Try again.",
      );
      if (outcome !== "ok" || !mounted.current) return;
      setDraft(startText);
      setReplacedEditId(previousEditId);
      setEditId(nextEditId);
    });

  const finish = () => {
    setEditId(null);
    setReplacedEditId(undefined);
    setDraft("");
    requestAnimationFrame(() => editButton.current?.focus());
  };

  const canSave = !!draft.trim() || (kind === "queue" && !!item.fileCount);

  const save = () => {
    if (!editId || lostHold || !canSave) return;
    return run("save", async () => {
      const outcome = await change(
        "save",
        { editId, text: draft },
        "Couldn't save. Your edit is still here.",
      );
      // Keep the draft on any failure.
      if (outcome === "ok" && mounted.current) finish();
    });
  };

  const cancel = () => {
    if (!editId) return;
    // The hold is no longer this editor's, so there is nothing to release.
    if (lostHold) {
      finish();
      return;
    }
    return run("cancel", async () => {
      const outcome = await change(
        "cancel",
        { editId },
        "Couldn't cancel. Try again.",
      );
      // Unavailable: this editor no longer holds it either way.
      if (outcome !== "error" && mounted.current) finish();
    });
  };

  const remove = () =>
    run("remove", async () => {
      const holder = editId ?? item.editId;
      await change(
        "remove",
        holder ? { editId: holder } : {},
        "Couldn't remove. Try again.",
      );
    });

  const send = () =>
    sendNow &&
    run("send", async () => {
      await sendNow.onSend(item.id);
    });

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return;
    if (event.key === "Escape") {
      // Cancels this edit only, never the running Agent.
      event.preventDefault();
      event.stopPropagation();
      void cancel();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void save();
    }
  };

  const dir = detectTextDirection(maskMarkdownCode(item.text)) ?? undefined;
  const status = heldElsewhere
    ? "Editing paused"
    : kind === "steer"
      ? "Steer · waiting to be read"
      : item.held
        ? "Waiting for you"
        : "Queued";
  const files = item.fileCount
    ? `${item.fileCount} file${item.fileCount > 1 ? "s" : ""}`
    : "";

  return (
    <div
      className="my-2 flex w-full flex-col items-end gap-0.5"
      data-testid={`pending-follow-up-${kind}`}
    >
      {editing ? (
        <div className="flex w-full flex-col items-end gap-1.5 md:max-w-[80%]">
          <div className="w-full rounded-[18px] rounded-se-lg border border-ring bg-input-chat px-4 py-2 ring-[3px] ring-ring/35">
            <TextareaAutosize
              ref={placeCaretAtEnd}
              autoFocus
              value={draft}
              readOnly={!!busy}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              minRows={1}
              maxRows={10}
              dir={detectTextDirection(maskMarkdownCode(draft)) ?? undefined}
              aria-label={`Edit ${noun}`}
              className="block w-full resize-none bg-transparent text-base text-foreground outline-none"
            />
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              className="h-10 px-3.5 md:h-8 md:px-3"
              disabled={busy === "cancel" || busy === "save"}
              onClick={() => void cancel()}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className="h-10 px-4 md:h-8 md:px-3.5"
              disabled={!!busy || lostHold || !canSave}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div
            dir={dir}
            className="max-h-[40dvh] overflow-y-auto max-w-[85%] whitespace-pre-wrap break-words rounded-[18px] rounded-se-lg border border-dashed border-ring px-4 py-1.5 text-primary-foreground [overflow-wrap:anywhere] md:max-w-[80%]"
          >
            {item.text || files}
          </div>
          <div className="-me-2 flex max-w-full flex-wrap items-center justify-end gap-0.5 md:me-0">
            <span className="flex items-center gap-1.5 pe-1.5 text-[13px] text-muted-foreground">
              {kind === "steer" ? (
                <Forward aria-hidden="true" className="size-3.5" />
              ) : (
                <Clock aria-hidden="true" className="size-3.5" />
              )}
              {status}
              {item.text && files && ` · ${files}`}
            </span>
            {sendNow && (
              <Button
                type="button"
                variant="ghost"
                className="h-10 gap-1.5 px-2.5 text-[13px] md:h-8"
                disabled={!!busy || heldElsewhere}
                onClick={() => void send()}
              >
                <ArrowUp aria-hidden="true" className="size-3.5" />
                {sendNow.label}
              </Button>
            )}
            <IconAction
              ref={editButton}
              label={heldElsewhere ? "Resume editing" : `Edit ${noun}`}
              disabled={!!busy}
              onClick={() => void begin()}
            >
              <Pencil />
            </IconAction>
            <IconAction
              label={`Remove ${noun}`}
              disabled={!!busy}
              onClick={() => void remove()}
            >
              <X />
            </IconAction>
          </div>
        </>
      )}
      {(lostHold || error) && (
        <p role="alert" className="pe-1 text-[13px] text-muted-foreground">
          {lostHold
            ? "This message is being edited in another tab. Copy your changes before closing."
            : error}
        </p>
      )}
    </div>
  );
}

function IconAction({
  ref,
  label,
  disabled,
  onClick,
  children,
}: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="size-10 text-muted-foreground md:size-8"
    >
      {children}
    </Button>
  );
}

/** Pending follow-ups in order: unread steers, then queued messages. */
export function PendingFollowUpList({
  chatId,
  items,
  sendNowLabel,
  onSendNow,
}: {
  chatId: string;
  items: PendingFollowUpItem[];
  /** Per queued message, since attachments cannot steer a run. */
  sendNowLabel: (item: PendingFollowUpItem) => PendingFollowUpSendNow["label"];
  onSendNow: (id: string) => unknown;
}) {
  if (!items.length) return null;
  return (
    <div className="w-full" data-testid="pending-follow-ups">
      {items.map((item) => (
        <PendingFollowUp
          key={`${item.kind}:${item.id}`}
          chatId={chatId}
          item={item}
          sendNow={
            item.kind === "queue"
              ? { label: sendNowLabel(item), onSend: onSendNow }
              : undefined
          }
        />
      ))}
    </div>
  );
}
