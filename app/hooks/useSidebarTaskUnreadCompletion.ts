"use client";

import { useMemo, useSyncExternalStore } from "react";
import {
  getServerSidebarTaskLastVisitedAt,
  readSidebarTaskLastVisitedAt,
  readSidebarTaskManualUnread,
  subscribeSidebarTaskLastVisitedAt,
} from "@/lib/utils/client-storage";
import { isReportChatId } from "@/lib/schedules/report-chat";

const getServerManualUnread = () => false;

export function useSidebarTaskUnreadCompletion({
  taskId,
  lastRunFinishedAt,
  isActive,
}: {
  taskId: string;
  lastRunFinishedAt?: number;
  isActive: boolean;
}): boolean {
  const store = useMemo(
    () => ({
      getSnapshot: () => readSidebarTaskLastVisitedAt(taskId),
      getManualUnread: () => readSidebarTaskManualUnread(taskId),
      subscribe: (onStoreChange: () => void) =>
        subscribeSidebarTaskLastVisitedAt(taskId, onStoreChange),
    }),
    [taskId],
  );
  const lastVisitedAt = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    getServerSidebarTaskLastVisitedAt,
  );
  const manualUnread = useSyncExternalStore(
    store.subscribe,
    store.getManualUnread,
    getServerManualUnread,
  );

  if (isActive) return false;
  // Marked unread by the user; cleared when the task is next opened.
  if (manualUnread) return true;
  if (lastRunFinishedAt === undefined) return false;
  // This browser never opened the chat. Only a server-created report chat is
  // news in that case; other chats may simply have been opened elsewhere.
  if (lastVisitedAt === undefined) return isReportChatId(taskId);
  return lastRunFinishedAt > lastVisitedAt;
}
