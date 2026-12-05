"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Clock, Repeat } from "lucide-react";
import { toast } from "sonner";
import { v4 as uuidv4 } from "uuid";
import { Button } from "@/components/ui/button";
import {
  updateFindingReport,
  useFindingReports,
} from "@/app/hooks/useFindingReports";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { formatNextRun } from "@/lib/schedules/recurrence";
import {
  RETEST_REMINDER_EVENTS,
  retestReminderEventProperties,
  retestScheduleName,
  retestTiming,
  type RetestCadence,
} from "@/lib/schedules/retest-reminder";

// Mobile keeps 44px touch targets; wider panels use the compact toolbar.
const ACTION_CLASS = "h-11 flex-1 @min-[520px]:h-8 @min-[520px]:flex-none";

/**
 * "Retest later" in a finding's Retests tab. A reminder only posts a prepared
 * retest request into the finding's source task; it never runs the retest.
 */
export function FindingRetestReminder({
  finding,
  chatTitle,
}: {
  finding: { finding_id: string; title: string };
  chatTitle: string;
}) {
  const { data, mutate } = useFindingReports();
  const [pending, setPending] = useState(false);
  const shown = data?.enabled === true;
  const schedule = data?.schedules.find(
    (item) =>
      item.findingId === finding.finding_id &&
      item.state === "active" &&
      item.nextAt !== null,
  );

  // Exposure: once per finding, only when the actions are actually rendered.
  const exposed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!shown || exposed.current === finding.finding_id) return;
    exposed.current = finding.finding_id;
    captureQueuedAuthenticatedEvent({
      event: RETEST_REMINDER_EVENTS.shown,
      properties: retestReminderEventProperties({
        scheduled: schedule !== undefined,
      }),
      dedupeKey: uuidv4(),
    });
  }, [shown, finding.finding_id, schedule]);

  if (!shown) return null;

  const change = async (request: () => Promise<unknown>) => {
    setPending(true);
    try {
      await request();
      await mutate();
    } catch (issue) {
      toast.error(
        issue instanceof Error
          ? issue.message
          : "Could not update the reminder.",
      );
    } finally {
      setPending(false);
    }
  };
  const remind = (cadence: RetestCadence) =>
    change(() =>
      updateFindingReport(
        "save",
        undefined,
        {
          name: retestScheduleName(finding.title),
          timing: retestTiming(
            cadence,
            Date.now(),
            Intl.DateTimeFormat().resolvedOptions().timeZone,
          ),
        },
        finding.finding_id,
      ),
    );

  const next =
    schedule && schedule.nextAt !== null
      ? formatNextRun(schedule.nextAt, {
          weekday: true,
          ...(schedule.timing.type === "weekly" && {
            timeZone: schedule.timing.timezone,
          }),
        })
      : null;
  const chat = <span className="text-foreground">{chatTitle}</span>;

  return (
    <section
      aria-label="Retest later"
      className="mb-6 flex flex-col gap-3 border-b border-border pb-6 @min-[520px]:flex-row @min-[520px]:items-start @min-[520px]:justify-between @min-[520px]:gap-6"
    >
      <div className="min-w-0 space-y-1.5">
        <p className="text-[15px] font-medium text-foreground">
          {schedule
            ? schedule.timing.type === "once"
              ? `Retest on ${next}`
              : schedule.timing.type === "weekly"
                ? `Retest weekly · next ${next}`
                : `Retest reminder · next ${next}`
            : "Retest later"}
        </p>
        <p className="text-sm leading-6 text-muted-foreground">
          {schedule ? (
            <>A ready-to-send retest request will be posted in {chat}.</>
          ) : (
            <>
              A ready-to-send retest request is posted in {chat} when it is due.
            </>
          )}{" "}
          Nothing reaches the target until you send it.
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {schedule ? (
          <>
            <Button asChild variant="ghost" size="sm" className={ACTION_CLASS}>
              <Link href="/schedules">Manage</Link>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={ACTION_CLASS}
              disabled={pending}
              onClick={() =>
                change(() => updateFindingReport("pause", schedule.id))
              }
            >
              Cancel reminder
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="outline"
              size="sm"
              className={ACTION_CLASS}
              disabled={pending}
              onClick={() => remind("once")}
            >
              <Clock className="size-4" aria-hidden="true" />
              Retest in 7 days
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={ACTION_CLASS}
              disabled={pending}
              onClick={() => remind("weekly")}
            >
              <Repeat className="size-4" aria-hidden="true" />
              Retest weekly
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
