"use client";

import { useState } from "react";
import type { ActiveTask } from "@/app/hooks/useChats";
import ChatItem from "./ChatItem";
import { getSidebarChatStatus } from "./sidebar-chat-status";
import { useOptionalSidebarSelectedChatId } from "./SidebarSelectedChatContext";

const COLLAPSED_TASK_LIMIT = 5;

const countTasksNeedingUser = (tasks: readonly ActiveTask[]) =>
  tasks.filter((task) => getSidebarChatStatus(task).needsInputReason).length;

/** A model can think for a while before its first step. */
const getDetail = (task: ActiveTask) =>
  task.detail ??
  task.project_name ??
  (task.run_started_at === undefined ? "" : "Thinking");

/** What a closed Active section still says, such as "2 need you · 1 working". */
export function SidebarActiveTasksSummary({
  tasks,
}: {
  tasks: readonly ActiveTask[];
}) {
  const needUser = countTasksNeedingUser(tasks);
  const working = tasks.length - needUser;
  return (
    <span
      className="shrink-0 pe-2 text-xs text-muted-foreground"
      data-testid="sidebar-active-summary"
    >
      {needUser > 0 ? (
        <span className="text-amber-700 dark:text-amber-300">
          {needUser === 1 ? "1 needs you" : `${needUser} need you`}
        </span>
      ) : null}
      {needUser > 0 && working > 0 ? " · " : null}
      {working > 0 ? `${working} working` : null}
    </span>
  );
}

export function SidebarActiveTasks({
  tasks,
}: {
  tasks: readonly ActiveTask[];
}) {
  const [showAll, setShowAll] = useState(false);
  const selectedChatId = useOptionalSidebarSelectedChatId();
  // Tasks that need the user come first and are never folded away.
  const foldedCount = Math.max(
    COLLAPSED_TASK_LIMIT,
    countTasksNeedingUser(tasks),
  );
  const hiddenCount = Math.max(0, tasks.length - foldedCount);

  return (
    <div
      className="flex flex-col gap-px py-1"
      data-testid="sidebar-active-task-list"
    >
      {(showAll ? tasks : tasks.slice(0, foldedCount)).map((task) => {
        const status = getSidebarChatStatus(task);
        return (
          <ChatItem
            key={task._id}
            id={task.id}
            title={task.title}
            projectId={task.project_id}
            isActive={
              selectedChatId === undefined
                ? undefined
                : selectedChatId === task.id
            }
            shareId={task.share_id}
            isPinned={task.pinned_at != null}
            isStreaming={status.isStreaming}
            isAwaitingApproval={!!task.active_agent_approval_pending}
            needsInputReason={status.needsInputReason}
            updatedAt={task.update_time}
            lastRunFinishedAt={task.last_run_finished_at}
            findingCount={task.finding_count}
            activeDetail={getDetail(task)}
            runStartedAt={task.run_started_at}
          />
        );
      })}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="h-8 rounded-lg ps-9 text-start text-xs text-muted-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring"
          onClick={() => setShowAll((value) => !value)}
          aria-expanded={showAll}
        >
          {showAll ? "Show fewer" : `${hiddenCount} more working`}
        </button>
      ) : null}
    </div>
  );
}
