"use client";

import { createContext, useContext, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import { Button } from "@/components/ui/button";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import {
  RETEST_REMINDER_EVENTS,
  retestReminderEventProperties,
} from "@/lib/schedules/retest-reminder";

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
  isLatest,
  ready,
}: {
  request: string;
  isLatest: boolean;
  ready: boolean;
}) {
  const send = useContext(RetestReminderSendContext);
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);

  const onSend = async () => {
    if (!send) return;
    setSending(true);
    try {
      if (await send(request))
        captureQueuedAuthenticatedEvent({
          event: RETEST_REMINDER_EVENTS.sent,
          properties: retestReminderEventProperties(),
          dedupeKey: uuidv4(),
        });
    } finally {
      setSending(false);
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
          className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Show less" : "Show full request"}
        </button>
      </div>
      <p
        className={`px-4 pt-2 pb-3 text-[13px] leading-5 whitespace-pre-wrap text-muted-foreground ${expanded ? "" : "line-clamp-3"}`}
      >
        {request}
      </p>
      {send && isLatest ? (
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
