"use client";

import { useEffect } from "react";
import { markSidebarTaskVisited } from "@/lib/utils/client-storage";

/**
 * Marks the open task as read, but only while its page is visible. A run that
 * finishes in a background tab stays unread until the user returns to it, so
 * other tabs keep showing the unread-completion dot.
 */
export function useMarkSidebarTaskVisited({
  taskId,
  enabled,
  lastRunFinishedAt,
}: {
  taskId: string;
  enabled: boolean;
  lastRunFinishedAt?: number;
}): void {
  useEffect(() => {
    if (!enabled) return;
    const markVisited = () => {
      if (document.visibilityState !== "visible") return;
      markSidebarTaskVisited(
        taskId,
        Math.max(Date.now(), lastRunFinishedAt ?? 0),
      );
    };
    markVisited();
    document.addEventListener("visibilitychange", markVisited);
    return () => document.removeEventListener("visibilitychange", markVisited);
  }, [enabled, lastRunFinishedAt, taskId]);
}
