"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CalendarClock,
  ChevronDown,
  MoreHorizontal,
  PanelLeft,
  Plus,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useGlobalStateActions } from "@/app/contexts/GlobalState";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { v4 as uuidv4 } from "uuid";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { getSourceMessageHref } from "@/lib/findings/source-message";
import {
  SCHEDULE_EVENT,
  scheduleEventProperties,
} from "@/lib/schedules/telemetry";
import { describeTiming, formatNextRun } from "@/lib/schedules/recurrence";
import {
  useFindingReports,
  useFindingReportRun,
  updateFindingReport,
  type ReportSchedule,
  type ReportRun,
  type ScheduleDraft,
} from "@/app/hooks/useFindingReports";
import { ScheduleEditor } from "./ScheduleEditor";

function ReportContents({ id, run }: { id: string; run: ReportRun }) {
  const { data, error, mutate } = useFindingReportRun(id, run.at);
  if (error)
    return (
      <Button variant="ghost" onClick={() => void mutate()}>
        Retry loading report
      </Button>
    );
  if (!data)
    return (
      <p className="py-2 text-sm text-muted-foreground">Loading report…</p>
    );
  if (!data.entries.length)
    return (
      <p className="py-2 text-sm text-muted-foreground">
        {run.newCount + run.repeatCount > 0
          ? "These findings are no longer available."
          : "No saved findings in this report."}
      </p>
    );

  return (
    <div className="space-y-3 py-3">
      {[false, true].map((repeated) => {
        const entries = data.entries.filter(
          (entry) => entry.repeated === repeated,
        );
        if (entries.length === 0) return null;
        return (
          <section key={String(repeated)} className="space-y-1">
            <h4 className="text-xs font-medium text-muted-foreground">
              {repeated ? "Also in previous report" : "New to this report"}
            </h4>
            <ul className="divide-y divide-border">
              {entries.map((entry) => (
                <li
                  key={entry.findingId}
                  className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-sm"
                >
                  <Link
                    href={`/findings?finding=${encodeURIComponent(entry.findingId)}`}
                    className="min-w-0 break-words hover:underline"
                  >
                    {entry.title}
                  </Link>
                  <Link
                    href={getSourceMessageHref(entry.chatId, entry.messageId)}
                    className="shrink-0 text-xs text-muted-foreground hover:underline"
                    aria-label={`Source message for ${entry.title}`}
                  >
                    Source message
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {run.clipped && (
        <Link
          href="/findings"
          className="text-xs text-muted-foreground underline"
        >
          View all Findings
        </Link>
      )}
    </div>
  );
}

function ScheduleRow({
  schedule,
  enabled,
  pending,
  onEdit,
  onAction,
  onDelete,
  openRun,
  onToggleRun,
}: {
  schedule: ReportSchedule;
  enabled: boolean;
  pending: boolean;
  onEdit: (opener: HTMLButtonElement | null) => void;
  onAction: (action: "run" | "pause" | "resume" | "archive") => void;
  onDelete: (opener: HTMLButtonElement | null) => void;
  openRun?: number;
  onToggleRun: (at: number) => void;
}) {
  const actionsButton = useRef<HTMLButtonElement>(null);
  const archived = schedule.state === "archived";
  const active = schedule.state === "active";
  const timezone =
    schedule.timing.type === "weekly" ? schedule.timing.timezone : undefined;

  return (
    <article className="rounded-xl border border-border px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="break-words text-sm font-semibold">{schedule.name}</h2>
          {schedule.prompt !== undefined && (
            <p className="line-clamp-2 break-words text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Agent task</span> ·{" "}
              {schedule.prompt}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {archived
              ? "Archived"
              : active
                ? describeTiming(schedule.timing)
                : "Paused"}
            {active && schedule.nextAt !== null && (
              <>
                {" "}
                · Next {formatNextRun(schedule.nextAt, { timeZone: timezone })}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {schedule.chatId && (
            <Button asChild variant="ghost" size="sm">
              <Link href={`/c/${encodeURIComponent(schedule.chatId)}`}>
                Open chat
              </Link>
            </Button>
          )}
          {!archived && enabled && (
            <Button
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => onAction("run")}
            >
              Run now
            </Button>
          )}
          {!archived && (enabled || active) && (
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => onAction(active ? "pause" : "resume")}
            >
              {active ? "Pause" : "Resume"}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={actionsButton}
                size="icon-sm"
                variant="ghost"
                disabled={pending}
                aria-label={`Actions for ${schedule.name}`}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {!archived && enabled && (
                <DropdownMenuItem
                  onSelect={() => onEdit(actionsButton.current)}
                >
                  Edit
                </DropdownMenuItem>
              )}
              {archived ? (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => onDelete(actionsButton.current)}
                >
                  Delete schedule and history
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => onAction("archive")}>
                  Archive schedule
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {schedule.runs.length > 0 && (
        <div className="mt-3 divide-y divide-border border-t border-border">
          {schedule.runs.map((run) => (
            <div key={run.at}>
              {run.status === "completed" &&
              schedule.findingId === undefined &&
              schedule.prompt === undefined ? (
                <>
                  <button
                    className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 py-2 text-left text-xs"
                    type="button"
                    aria-expanded={openRun === run.at}
                    onClick={() => onToggleRun(run.at)}
                  >
                    <ChevronDown
                      className={`size-3.5 ${openRun === run.at ? "" : "-rotate-90"}`}
                    />
                    <span className="font-medium">
                      {formatNextRun(run.at, { timeZone: timezone })}
                    </span>
                    <span className="text-muted-foreground">
                      {run.newCount} new · {run.repeatCount} repeated
                    </span>
                  </button>
                  {openRun === run.at && (
                    <ReportContents id={schedule.id} run={run} />
                  )}
                </>
              ) : (
                <p className="py-2 text-xs text-muted-foreground">
                  {formatNextRun(run.at, { timeZone: timezone })} ·{" "}
                  {run.status === "completed"
                    ? schedule.prompt !== undefined
                      ? "Run started"
                      : "Reminder posted"
                    : run.status === "failed"
                      ? schedule.prompt !== undefined
                        ? "Could not start"
                        : "Could not generate"
                      : "Skipped"}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export function SchedulesPage() {
  const { data, error, mutate } = useFindingReports();
  const loading = !data && !error;
  const [editor, setEditor] = useState<ReportSchedule | "new">();
  const [pending, setPending] = useState<string>();
  const [openReport, setOpenReport] = useState<{ id: string; at: number }>();
  const [confirmDelete, setConfirmDelete] = useState<ReportSchedule>();
  const viewed = useRef(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const router = useRouter();
  const { setChatSidebarOpen } = useGlobalStateActions();

  // Exposure: the sidebar also loads this data, so count only this page.
  useEffect(() => {
    if (!data || viewed.current) return;
    viewed.current = true;
    // Queued so a view before PostHog finishes loading is not dropped.
    captureQueuedAuthenticatedEvent({
      event: SCHEDULE_EVENT,
      properties: scheduleEventProperties({
        operation: "view",
        outcome: "success",
        enabled: data.enabled,
        schedule_count: data.schedules.length,
        agent_enabled: data.agentEnabled === true,
      }),
      dedupeKey: uuidv4(),
    });
  }, [data]);

  useEffect(() => {
    if (!openReport) return;
    captureQueuedAuthenticatedEvent({
      event: SCHEDULE_EVENT,
      properties: scheduleEventProperties({
        operation: "open_report",
        outcome: "success",
      }),
      dedupeKey: uuidv4(),
    });
  }, [openReport]);

  async function action(
    schedule: ReportSchedule,
    kind: "run" | "pause" | "resume" | "archive" | "delete",
  ) {
    setPending(schedule.id);
    try {
      const result = await updateFindingReport(kind, schedule);
      await mutate();
      if (result.at) setOpenReport({ id: schedule.id, at: result.at });
      const chatId = result.chatId;
      if (chatId)
        toast.success("Run started", {
          action: {
            label: "Open chat",
            onClick: () => router.push(`/c/${encodeURIComponent(chatId)}`),
          },
        });
      if (result.posted === false)
        toast.info("This reminder's finding or task is no longer available.");
    } catch (issue) {
      toast.error(
        issue instanceof Error
          ? issue.message
          : "Could not update the schedule.",
      );
    } finally {
      setPending(undefined);
    }
  }

  async function save(definition: ScheduleDraft) {
    try {
      await updateFindingReport(
        "save",
        editor === "new" ? undefined : editor,
        definition,
      );
    } finally {
      // Also after a refused save, so reopening Edit shows the latest version.
      await mutate();
    }
  }

  // These dialogs open without a Radix trigger, which would return focus.
  function returnFocus(event: Event) {
    event.preventDefault();
    [opener.current, newButton.current]
      .find((button) => button?.isConnected && !button.disabled)
      ?.focus();
  }

  return (
    <main className="h-full overflow-y-auto">
      <div className="@container mx-auto max-w-4xl space-y-5 px-4 py-6 sm:px-6">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="-ml-2 shrink-0 md:hidden"
                onClick={() => setChatSidebarOpen(true)}
                aria-label="Open navigation"
              >
                <PanelLeft className="size-5" aria-hidden="true" />
              </Button>
              <h1 className="text-xl font-semibold">Schedules</h1>
            </div>
            {loading ? (
              <div
                aria-hidden="true"
                className="mt-1 flex h-10 w-[29rem] max-w-full flex-col justify-center gap-2.5 @min-[29rem]:h-5"
              >
                <div className="h-2.5 w-full rounded bg-muted" />
                <div className="h-2.5 w-1/3 rounded bg-muted @min-[29rem]:hidden" />
              </div>
            ) : (
              <p className="mt-1 text-sm text-muted-foreground">
                {data?.agentEnabled
                  ? "Agent tasks that run on their own, and reports from your saved "
                  : "Reports from your saved "}
                <Link href="/findings" className="underline underline-offset-2">
                  Findings
                </Link>
                .
              </p>
            )}
          </div>
          {loading && (
            <div aria-hidden="true" className="h-8 w-34 rounded-md bg-muted" />
          )}
          {data?.enabled && (
            <Button
              ref={newButton}
              size="sm"
              onClick={() => {
                opener.current = newButton.current;
                setEditor("new");
              }}
            >
              <Plus /> New schedule
            </Button>
          )}
        </header>
        {error && (
          <Button variant="outline" onClick={() => void mutate()}>
            Retry loading schedules
          </Button>
        )}
        {loading && (
          <div role="status" className="flex flex-col gap-5">
            {[0, 1].map((index) => (
              <div
                key={index}
                aria-hidden="true"
                className="flex flex-col items-start justify-between gap-3 rounded-xl border border-border px-4 py-3 @min-[32rem]:flex-row @min-[32rem]:items-center"
              >
                <div className="flex h-10 max-w-full flex-col justify-center gap-2">
                  <div className="h-3 w-48 max-w-full rounded bg-muted" />
                  <div className="h-2.5 w-16 rounded bg-muted" />
                </div>
                <div className="h-8 w-20 shrink-0 rounded-md bg-muted" />
              </div>
            ))}
            <p className="sr-only">Loading schedules…</p>
          </div>
        )}
        {data?.schedules.length === 0 && (
          <div className="flex min-h-40 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border p-5 text-center">
            <CalendarClock className="size-5 text-muted-foreground" />
            <p className="text-sm">
              {data.enabled
                ? "No schedules yet"
                : "Schedules are unavailable for this account."}
            </p>
            {data.agentEnabled && (
              <p className="max-w-md text-xs text-muted-foreground">
                Create one here, or ask the Agent in any chat: &ldquo;Every
                Monday at 9, re-run recon on example.com and tell me what&apos;s
                new.&rdquo;
              </p>
            )}
          </div>
        )}
        {data?.schedules.map((schedule) => (
          <ScheduleRow
            key={schedule.id}
            schedule={schedule}
            enabled={data.enabled}
            pending={pending === schedule.id}
            onEdit={(button) => {
              opener.current = button;
              setEditor(schedule);
            }}
            onAction={(kind) => void action(schedule, kind)}
            onDelete={(button) => {
              opener.current = button;
              setConfirmDelete(schedule);
            }}
            openRun={openReport?.id === schedule.id ? openReport.at : undefined}
            onToggleRun={(at) =>
              setOpenReport((previous) =>
                previous?.id === schedule.id && previous.at === at
                  ? undefined
                  : { id: schedule.id, at },
              )
            }
          />
        ))}
      </div>
      {editor && (
        <ScheduleEditor
          initial={editor === "new" ? undefined : editor}
          agentEnabled={data?.agentEnabled === true}
          onClose={() => setEditor(undefined)}
          onCloseAutoFocus={returnFocus}
          onSave={save}
        />
      )}
      <AlertDialog
        open={!!confirmDelete}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(undefined);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete this schedule and its report history?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Saved Findings remain available.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmDelete) void action(confirmDelete, "delete");
              }}
            >
              Delete schedule
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
