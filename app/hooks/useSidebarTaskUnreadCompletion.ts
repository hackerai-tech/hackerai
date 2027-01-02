"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
  readSidebarTaskLastVisitedAt,
  readSidebarTaskManualUnread,
  subscribeSidebarTaskLastVisitedAt,
} from "@/lib/utils/client-storage";
import { isReportChatId } from "@/lib/schedules/report-chat";

export interface SidebarTaskRun {
  id: string;
  last_run_finished_at?: number;
}

const getServerUnread = () => false;

function isTaskUnread({ id, last_run_finished_at }: SidebarTaskRun): boolean {
  // Marked unread by the user; cleared when the task is next opened.
  if (readSidebarTaskManualUnread(id)) return true;
  if (last_run_finished_at === undefined) return false;
  const lastVisitedAt = readSidebarTaskLastVisitedAt(id);
  // This browser never opened the chat. Only a server-created report chat is
  // news in that case; other chats may simply have been opened elsewhere.
  if (lastVisitedAt === undefined) return isReportChatId(id);
  return last_run_finished_at > lastVisitedAt;
}

/** Whether any of a closed project's tasks would show the unread dot. */
export function useHasUnreadSidebarTask(
  tasks: readonly SidebarTaskRun[] | undefined,
  activeTaskId: string | null | undefined,
): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const unsubscribes = (tasks ?? []).map((task) =>
        subscribeSidebarTaskLastVisitedAt(task.id, onStoreChange),
      );
      return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
    },
    [tasks],
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      (tasks ?? []).some(
        (task) => task.id !== activeTaskId && isTaskUnread(task),
      ),
    getServerUnread,
  );
}

export function useSidebarTaskUnreadCompletion({
  taskId,
  lastRunFinishedAt,
  isActive,
}: {
  taskId: string;
  lastRunFinishedAt?: number;
  isActive: boolean;
}): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeSidebarTaskLastVisitedAt(taskId, onStoreChange),
    [taskId],
  );
  const isUnread = useSyncExternalStore(
    subscribe,
    () => isTaskUnread({ id: taskId, last_run_finished_at: lastRunFinishedAt }),
    getServerUnread,
  );
  return !isActive && isUnread;
}
