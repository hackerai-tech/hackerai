"use client";

import { memo, type ReactNode } from "react";
import Link from "next/link";
import { CalendarClock } from "lucide-react";
import type { ChatStatus, SidebarToolError } from "@/types/chat";
import ToolBlock from "@/components/ui/tool-block";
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

/** Fixed copy per error code; tool messages and inputs are never shown. */
function failureContent(toolCallId: string, error: unknown): SidebarToolError {
  const summaries: Record<string, string> = {
    unavailable: "Schedules aren't available for this account.",
    not_found: "That schedule wasn't found. Nothing was changed.",
    invalid:
      "The schedule wasn't valid or a limit was reached. Nothing was changed.",
  };
  const reason = typeof error === "string" ? error : "";
  return {
    kind: "tool-error",
    errorKind:
      reason === "not_found"
        ? "not_found"
        : reason in summaries
          ? "validation"
          : "execution",
    isExecuting: false,
    toolName: "Schedules",
    toolCallId,
    action: "Schedule not changed",
    title: "The schedule wasn't changed",
    summary:
      summaries[reason] ?? "Schedules couldn't be reached because of an error.",
    nextStep: "Open Schedules to see and edit your saved schedules.",
  };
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
  )
    return (
      <ToolErrorHandler
        content={failureContent(
          toolCallId,
          state === "output-error" ? undefined : result?.error,
        )}
      />
    );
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
  return (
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
});
