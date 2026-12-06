"use client";

import { useMemo, useSyncExternalStore } from "react";
import {
  getServerSidebarTaskLastVisitedAt,
  readSidebarTaskLastVisitedAt,
  subscribeSidebarTaskLastVisitedAt,
} from "@/lib/utils/client-storage";
import { isReportChatId } from "@/lib/schedules/report-chat";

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

  if (isActive || lastRunFinishedAt === undefined) return false;
  // This browser never opened the chat. Only a server-created report chat is
  // news in that case; other chats may simply have been opened elsewhere.
  if (lastVisitedAt === undefined) return isReportChatId(taskId);
  return lastRunFinishedAt > lastVisitedAt;
}
