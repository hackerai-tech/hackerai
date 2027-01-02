import type { ReactNode } from "react";
import {
  AppWindow,
  Hand,
  LoaderCircle,
  MessageCircleQuestionMark,
  Target,
  type LucideIcon,
} from "lucide-react";
import { SidebarWorkingTime } from "./SidebarTaskAge";
import type { SidebarInputReason } from "./sidebar-chat-status";

const NEEDS_USER_CLASS = "text-amber-700 dark:text-amber-300";

const INPUT_REASON_ICONS: Record<SidebarInputReason, LucideIcon> = {
  approval: Hand,
  reply: MessageCircleQuestionMark,
  goal: Target,
  browser: AppWindow,
};

export function SidebarActiveTaskIcon({
  reason,
}: {
  reason?: SidebarInputReason;
}) {
  const Icon = reason ? INPUT_REASON_ICONS[reason] : LoaderCircle;
  return (
    <span
      className="me-2 flex size-5 shrink-0 items-center justify-center self-start"
      data-testid="active-task-icon"
      data-reason={reason ?? "working"}
      aria-hidden="true"
    >
      <Icon
        className={`size-4 ${
          reason
            ? NEEDS_USER_CLASS
            : "animate-spin text-muted-foreground motion-reduce:animate-none"
        }`}
      />
    </span>
  );
}

/**
 * Title first, then what the task needs or is doing with its status at the
 * end. With nothing to say, the status moves up and the row is one line.
 */
export function SidebarActiveTaskLines({
  title,
  findingCount,
  detail,
  reason,
  runStartedAt,
  showStatus,
}: {
  title: ReactNode;
  findingCount: ReactNode;
  detail?: string;
  reason?: SidebarInputReason;
  runStartedAt?: number;
  /** False while the task menu takes the status's place. */
  showStatus: boolean;
}) {
  const status = showStatus ? (
    <span
      className={`shrink-0 whitespace-nowrap text-xs font-normal tabular-nums ${
        reason ? NEEDS_USER_CLASS : "text-muted-foreground"
      }`}
      data-testid="active-task-status"
      aria-hidden="true"
    >
      {reason === "approval" ? (
        "Approval"
      ) : reason ? (
        "Input"
      ) : (
        <SidebarWorkingTime startedAt={runStartedAt} />
      )}
    </span>
  ) : null;

  return (
    <>
      <span className="flex min-w-0 items-center gap-2">
        {title}
        {findingCount}
        {detail ? null : status}
      </span>
      {detail ? (
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground"
            data-testid="active-task-detail"
            dir="auto"
          >
            {detail}
          </span>
          {status}
        </span>
      ) : null}
    </>
  );
}
