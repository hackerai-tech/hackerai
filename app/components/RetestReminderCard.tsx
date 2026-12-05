"use client";

import { createContext, useContext, useRef, useState } from "react";
import { toast } from "sonner";
import { v4 as uuidv4 } from "uuid";
import { Button } from "@/components/ui/button";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import {
  RETEST_REMINDER_EVENTS,
  RETEST_REMINDERS_TEST_VARIANT,
  retestReminderEventProperties,
} from "@/lib/schedules/retest-reminder";
import { useFindingRetestState } from "./findings/FindingAgentRetests";

/**
 * Sends a prepared retest request as the user's next message in this task, in
 * Agent mode. Resolves false when nothing was sent. Absent outside a live
 * task, where a reminder is read-only.
 */
export const RetestReminderSendContext = createContext<
  ((request: string) => Promise<boolean>) | null
>(null);

/**
 * The prepared retest request a schedule posted. Nothing runs until the user
 * sends it, and only the task's latest message can be sent, so an old
 * reminder cannot start a retest out of context.
 */
export function RetestReminderCard({
  request,
  findingId,
  isLatest,
  ready,
}: {
  request: string;
  findingId: string;
  isLatest: boolean;
  ready: boolean;
}) {
  const send = useContext(RetestReminderSendContext);
  const [expanded, setExpanded] = useState(false);
  // State disables the button on the next render; the ref closes the gap
  // before it, so a double click sends once.
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  // The experiment can be turned off after a card was posted. Only a user it
  // is on for may send, so the read is skipped for cards that cannot send.
  const sendable = send !== null && isLatest;
  const retests = useFindingRetestState(sendable ? findingId : undefined);
  const canSend =
    sendable &&
    retests?.enabled === true &&
    retests.reminder_arm === RETEST_REMINDERS_TEST_VARIANT;

  const onSend = async () => {
    if (!send || busy.current) return;
    busy.current = true;
    setSending(true);
    let sent = false;
    try {
      sent = await send(request);
      if (sent)
        captureQueuedAuthenticatedEvent({
          event: RETEST_REMINDER_EVENTS.sent,
          properties: retestReminderEventProperties(
            RETEST_REMINDERS_TEST_VARIANT,
          ),
          dedupeKey: uuidv4(),
        });
    } catch (error) {
      // A deliberate stop is not a failure.
      if (!(error instanceof Error && error.name === "AbortError"))
        toast.error("Could not send the retest request", {
          description:
            error instanceof Error && error.message
              ? error.message
              : "Nothing was sent. Try again.",
        });
    } finally {
      // A sent request stays sent: the card stops being the latest message.
      if (!sent) {
        busy.current = false;
        setSending(false);
      }
    }
  };

  return (
    <div className="not-prose rounded-xl border border-border">
      <div className="flex items-center justify-between gap-3 px-4 pt-3">
        <p className="text-sm font-medium text-foreground">
          Prepared retest request
        </p>
        <button
          type="button"
          // Mobile keeps a 44px touch target, like Send below.
          className="inline-flex min-h-11 shrink-0 items-center text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline sm:min-h-0"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Show less" : "Show full request"}
        </button>
      </div>
      {/* The padding stays off the clamped text: there it would show part of
          the first hidden line. */}
      <div className="px-4 pt-2 pb-3">
        <p
          className={`text-[13px] leading-5 whitespace-pre-wrap text-muted-foreground ${expanded ? "" : "line-clamp-3"}`}
        >
          {request}
        </p>
      </div>
      {canSend ? (
        <div className="flex flex-col gap-3 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs leading-5 text-muted-foreground">
            Runs in Agent mode on your usual plan usage, only after you send.
          </p>
          <Button
            size="sm"
            className="h-11 w-full shrink-0 sm:h-8 sm:w-auto"
            disabled={!ready || sending}
            onClick={onSend}
          >
            Send retest request
          </Button>
        </div>
      ) : null}
    </div>
  );
}
