"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { CalendarClock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  updateFindingReport,
  useFindingReports,
} from "@/app/hooks/useFindingReports";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import {
  describeTiming,
  formatNextRun,
  nextScheduledTime,
  type ScheduleTiming,
} from "@/lib/schedules/recurrence";
import {
  SCHEDULE_EVENT,
  scheduleEventProperties,
} from "@/lib/schedules/telemetry";

/** The task as the Agent saved it, shown until its current state loads. */
export type ScheduleTaskPreview = {
  name: string;
  prompt: string;
  timing: ScheduleTiming;
};

const BUTTON = "h-11 flex-1 sm:h-8 sm:flex-none";

function describeWithZone(timing: ScheduleTiming) {
  const cadence = describeTiming(timing);
  return timing.type === "weekly"
    ? `${cadence} (${timing.timezone.replaceAll("_", " ")})`
    : cadence;
}

/**
 * An Agent task saved from this chat, with the user's own controls. The Agent
 * can only save it paused: Activate sends the revision shown here, and the
 * server refuses it if the task has changed since.
 */
export function ScheduleTaskCard({
  scheduleId,
  preview,
  fallback,
}: {
  scheduleId: string;
  preview?: ScheduleTaskPreview;
  /** Shown when the task is gone, archived or can't be described yet. */
  fallback: ReactNode;
}) {
  const { data, error, isValidating, mutate } = useFindingReports();
  const saved = data?.schedules.find((row) => row.id === scheduleId);
  // A list cached before this task was saved doesn't have it yet.
  const refreshed = useRef<string | undefined>(undefined);
  const [confirmedMissing, setConfirmedMissing] = useState<string>();
  const missing = data !== undefined && saved === undefined;
  useEffect(() => {
    if (!missing || refreshed.current === scheduleId) return;
    refreshed.current = scheduleId;
    void mutate()
      .catch(() => undefined)
      .finally(() => setConfirmedMissing(scheduleId));
  }, [missing, mutate, scheduleId]);

  // State disables the buttons on the next render; the ref closes the gap
  // before it, so a double click sends once.
  const busy = useRef(false);
  const [pending, setPending] = useState(false);

  const active = saved?.state === "active";
  const agentEnabled = data?.agentEnabled === true;
  const task = saved ?? preview;
  const past =
    task?.timing.type === "once" &&
    nextScheduledTime(task.timing, Date.now()) === null;
  const canActivate =
    saved?.state === "paused" &&
    saved.prompt !== undefined &&
    agentEnabled &&
    !past;

  // How many people see an Activate button, to compare with how many use it.
  useEffect(() => {
    if (!canActivate) return;
    captureQueuedAuthenticatedEvent({
      event: SCHEDULE_EVENT,
      properties: scheduleEventProperties({
        operation: "view_task_card",
        outcome: "success",
        kind: "agent",
        surface: "chat",
      }),
      dedupeKey: `view_task_card:${scheduleId}`,
    });
  }, [canActivate, scheduleId]);

  if (
    !task ||
    task.prompt === undefined ||
    saved?.state === "archived" ||
    (missing && confirmedMissing === scheduleId)
  )
    return fallback;

  const change = async (action: "resume" | "pause") => {
    if (!saved || busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      await updateFindingReport(action, saved, undefined, undefined, "chat");
    } catch (issue) {
      toast.error(
        issue instanceof Error ? issue.message : "Could not update the task.",
      );
    } finally {
      // After a refusal too: the task may have changed in another tab.
      await mutate().catch(() => undefined);
      busy.current = false;
      setPending(false);
    }
  };

  const note = active
    ? undefined
    : data && !agentEnabled
      ? "Agent tasks aren't available for this account right now."
      : past
        ? saved?.runs.length
          ? "This one-time task already ran."
          : "This time has passed. Edit the task to choose a new one."
        : "Runs on its own in the cloud with Full access. Each run uses your plan's usage.";

  return (
    <section
      aria-label={`Scheduled task: ${task.name}`}
      className="not-prose rounded-xl border border-border"
    >
      <div className="flex items-start gap-3 px-4 pt-3">
        <CalendarClock
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium text-foreground">
            {task.name}
          </p>
          <p
            role="status"
            className="mt-0.5 text-xs leading-5 text-muted-foreground"
          >
            {saved && (
              <span className="font-medium text-foreground">
                {active ? "Active" : "Paused"} ·{" "}
              </span>
            )}
            {describeWithZone(task.timing)}
            {active && saved.nextAt !== null && (
              <>
                {" "}
                · Next{" "}
                {formatNextRun(saved.nextAt, {
                  timeZone:
                    saved.timing.type === "weekly"
                      ? saved.timing.timezone
                      : undefined,
                })}
              </>
            )}
          </p>
        </div>
      </div>
      {/* All of it: this is what the user is agreeing to run unattended. */}
      <div
        tabIndex={0}
        role="group"
        aria-label="Task"
        className="mx-4 mt-2 mb-3 max-h-60 overflow-y-auto rounded-sm text-[13px] leading-5 break-words whitespace-pre-wrap text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {task.prompt}
      </div>
      <div className="flex flex-col gap-3 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        {note && (
          <p className="text-xs leading-5 text-muted-foreground">{note}</p>
        )}
        <div className="flex shrink-0 gap-2 sm:ml-auto">
          <Button asChild variant="ghost" size="sm" className={BUTTON}>
            <Link
              href="/schedules"
              aria-label={`Edit ${task.name} in Schedules`}
            >
              Edit
            </Link>
          </Button>
          {error && !data ? (
            <Button
              variant="outline"
              size="sm"
              className={BUTTON}
              disabled={isValidating}
              onClick={() => void mutate()}
            >
              Retry
            </Button>
          ) : active ? (
            <Button
              variant="outline"
              size="sm"
              className={BUTTON}
              disabled={pending}
              onClick={() => void change("pause")}
            >
              Pause
            </Button>
          ) : canActivate || !saved ? (
            <Button
              size="sm"
              className={BUTTON}
              disabled={!canActivate || pending}
              onClick={() => void change("resume")}
            >
              Activate
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
