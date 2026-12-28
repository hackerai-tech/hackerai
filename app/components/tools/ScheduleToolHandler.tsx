"use client";

import { memo, type ReactNode } from "react";
import Link from "next/link";
import { CalendarClock } from "lucide-react";
import type { ChatStatus, SidebarToolError } from "@/types/chat";
import ToolBlock from "@/components/ui/tool-block";
import { MAX_ACTIVE_AGENT_SCHEDULES } from "@/lib/schedules/agent-run";
import {
  isScheduleRejectionReason,
  type ScheduleRejectionReason,
} from "@/lib/schedules/rejections";
import { validateSchedule } from "@/lib/schedules/recurrence";
import { scheduleTaskCardTarget } from "@/lib/schedules/task-card";
import { ScheduleTaskCard, type ScheduleTaskPreview } from "./ScheduleTaskCard";
import { ToolErrorHandler } from "./ToolErrorHandler";

const WORKING: Record<string, string> = {
  list: "Reading schedules",
  create: "Creating schedule",
  update: "Updating schedule",
  pause: "Pausing schedule",
  resume: "Resuming schedule",
};

const DONE: Record<string, string> = {
  create: "Schedule created",
  update: "Schedule updated",
  pause: "Schedule paused",
  resume: "Schedule resumed",
};

type FailureCopy = Pick<SidebarToolError, "title" | "summary"> &
  Partial<Pick<SidebarToolError, "action" | "nextStep" | "errorKind">>;

const OPEN_SCHEDULES = "Open Schedules to see and edit your saved schedules.";

/**
 * Fixed copy per rejection reason. Tool messages and inputs are never shown.
 * Unlisted reasons, and older results without one, fall back by error code.
 */
const REJECTION_COPY: Partial<
  Record<ScheduleRejectionReason, (action: string) => FailureCopy>
> = {
  requires_cloud_full_access: (action) => ({
    action: "Needs Cloud with Full access",
    title: "Agent tasks need Cloud with Full access",
    summary:
      "Scheduled Agent tasks run unattended, so they need the Cloud sandbox with Full access. This chat uses other settings, so nothing was saved. Schedules are included in your plan.",
    nextStep: `Switch the sandbox to Cloud, then choose Full access and ask again. Or ${action === "update" ? "edit" : "create"} the task on Schedules.`,
  }),
  agent_tasks_unavailable: () => ({
    title: "Scheduled Agent tasks are unavailable",
    summary:
      "Scheduled Agent tasks aren't available right now. Nothing was changed.",
    nextStep:
      "Try again later or schedule a Findings report without Agent work.",
  }),
  plan_check_failed: () => ({
    title: "Couldn't verify your plan",
    summary: "The plan check didn't finish. Nothing was changed.",
    nextStep: "Ask again in a moment.",
  }),
  account_unavailable: () => ({
    title: "Schedules aren't available",
    summary:
      "Schedules aren't available for this account. Nothing was changed.",
  }),
  agent_interval: () => ({
    title: "Agent tasks repeat at most every 6 hours",
    summary:
      "Each run is full Agent work, so an Agent task can't repeat more often than every 6 hours. Nothing was changed.",
    nextStep: "Ask again with a longer interval or a weekly time.",
    errorKind: "validation",
  }),
  agent_capacity: () => ({
    title: `${MAX_ACTIVE_AGENT_SCHEDULES} Agent tasks are already active`,
    summary: `You can have ${MAX_ACTIVE_AGENT_SCHEDULES} active Agent tasks at once. Nothing was changed.`,
    nextStep: "Pause or archive one on Schedules, then ask again.",
  }),
  schedule_limit: () => ({
    title: "Schedule limit reached",
    summary:
      "You've reached the limit on saved schedules. Nothing was created.",
    nextStep: "Delete an archived schedule on Schedules, then ask again.",
  }),
  archived: () => ({
    title: "That schedule is archived",
    summary: "Archived schedules can't be changed. Nothing was changed.",
    nextStep: "Ask for a new schedule instead, or create one on Schedules.",
  }),
  not_found: () => ({
    title: "The schedule wasn't changed",
    summary: "That schedule wasn't found. Nothing was changed.",
    errorKind: "not_found",
  }),
  invalid: () => ({
    title: "The schedule wasn't changed",
    summary: "The schedule's details weren't valid. Nothing was changed.",
    errorKind: "validation",
  }),
};

/** Results saved before reasons existed carry only an error code. */
const LEGACY_COPY: Record<string, FailureCopy> = {
  // Covered setup, plan and feature refusals alike, so it names none.
  unavailable: {
    title: "The schedule wasn't changed",
    summary: "That schedule change isn't available here. Nothing was changed.",
  },
  not_found: REJECTION_COPY.not_found!(""),
  invalid: {
    title: "The schedule wasn't changed",
    summary:
      "The schedule wasn't valid or a limit was reached. Nothing was changed.",
    errorKind: "validation",
  },
};

const FAILED_COPY: FailureCopy = {
  title: "The schedule wasn't changed",
  summary: "Schedules couldn't be reached because of an error.",
};

function failureContent(
  toolCallId: string,
  action: string,
  result: { error?: unknown; reason?: unknown } | undefined,
): SidebarToolError {
  const reason = result?.reason;
  const byReason = isScheduleRejectionReason(reason)
    ? REJECTION_COPY[reason]?.(action)
    : undefined;
  const copy =
    byReason ??
    (typeof result?.error === "string" &&
    Object.hasOwn(LEGACY_COPY, result.error)
      ? LEGACY_COPY[result.error]
      : undefined) ??
    FAILED_COPY;
  return {
    kind: "tool-error",
    errorKind: copy.errorKind ?? "execution",
    isExecuting: false,
    toolName: "Schedules",
    toolCallId,
    action: copy.action ?? "Schedule not changed",
    title: copy.title,
    summary: copy.summary,
    nextStep: copy.nextStep ?? OPEN_SCHEDULES,
  };
}

/** The saved task as the tool reported it; stored output is unchecked. */
function taskPreview(schedule: any): ScheduleTaskPreview | undefined {
  if (typeof schedule?.prompt !== "string") return undefined;
  try {
    return { ...validateSchedule(schedule), prompt: schedule.prompt };
  } catch {
    return undefined;
  }
}

/** A real link, so Schedules can open in a new tab or be copied. */
function SchedulesLink({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <Link
      href="/schedules"
      aria-label={label}
      className="flex max-w-full rounded-[15px] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </Link>
  );
}

export const ScheduleToolHandler = memo(function ScheduleToolHandler({
  part,
  status,
}: {
  part: any;
  status: ChatStatus;
}) {
  const { toolCallId = "", state, input, output } = part;
  const result = output?.result ?? output;
  const icon = <CalendarClock aria-hidden="true" />;
  const action = typeof input?.action === "string" ? input.action : "";
  const card = scheduleTaskCardTarget(part);

  if (state === "input-streaming" || state === "input-available")
    return status === "streaming" ? (
      <ToolBlock
        icon={icon}
        action={WORKING[action] ?? "Managing schedules"}
        isShimmer
      />
    ) : null;
  if (
    state === "output-error" ||
    (state === "output-available" && result?.success !== true)
  ) {
    const failure = (
      <ToolErrorHandler
        content={failureContent(
          toolCallId,
          action,
          state === "output-error" ? undefined : result,
        )}
      />
    );
    return card ? (
      <ScheduleTaskCard scheduleId={card.scheduleId} fallback={failure} />
    ) : (
      failure
    );
  }
  if (state !== "output-available") return null;

  if (action === "list") {
    const count = Array.isArray(result.schedules) ? result.schedules.length : 0;
    return (
      <SchedulesLink label="Read schedules. Open Schedules">
        <ToolBlock
          icon={icon}
          action="Read schedules"
          target={`${count} ${count === 1 ? "schedule" : "schedules"}`}
        />
      </SchedulesLink>
    );
  }

  const name =
    typeof result.schedule?.name === "string" ? result.schedule.name : "";
  const receipt = (
    <SchedulesLink
      label={`${DONE[action] ?? "Schedule saved"}. Open Schedules`}
    >
      <ToolBlock
        icon={icon}
        action={DONE[action] ?? "Schedule saved"}
        target={name || undefined}
      />
    </SchedulesLink>
  );
  return card ? (
    <ScheduleTaskCard
      scheduleId={card.scheduleId}
      preview={taskPreview(result.schedule)}
      fallback={receipt}
    />
  ) : (
    receipt
  );
});
