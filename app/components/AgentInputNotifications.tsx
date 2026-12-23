"use client";

import { useEffect, useCallback, useState, useSyncExternalStore } from "react";
import { useDesktopWorkflow } from "../contexts/DesktopWorkflow";
import { api } from "@/convex/_generated/api";
import { useQuery, useConvexAuth } from "convex/react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import {
  useAgentInputNotifications,
  useDesktopNotificationOpen,
  useScheduleReportNotifications,
} from "@/app/hooks/useAgentInputNotifications";
import {
  detectAgentInputTransport,
  readAgentInputNotificationsEnabled,
  subscribeAgentInputNotificationsEnabled,
  type AgentInputTransport,
} from "@/lib/chat/agent-input-notifications";

export function useAgentInputNotificationsEnabled(
  userId: string | undefined,
): boolean {
  const subscribe = useCallback(
    (onChange: () => void) =>
      userId
        ? subscribeAgentInputNotificationsEnabled(userId, onChange)
        : () => undefined,
    [userId],
  );
  return useSyncExternalStore(
    subscribe,
    () => (userId ? readAgentInputNotificationsEnabled(userId) : false),
    () => false,
  );
}

function AgentInputNotificationSubscriber({
  userId,
  transport,
}: {
  userId: string;
  transport: AgentInputTransport;
}) {
  useAgentInputNotifications(userId, transport);
  return null;
}

function ScheduleReportNotificationSubscriber({ userId }: { userId: string }) {
  useScheduleReportNotifications(userId);
  return null;
}

// Badge and alerts share the same scoped subscription. A question and an
// approval on the same task represent one waiting conversation.
function DesktopDockBadge() {
  const pending = useQuery(api.chats.getPendingAgentInputNotifications, {});
  const count = new Set(pending?.map((item) => item.chatId)).size;
  useEffect(() => {
    let disposed = false;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => {
        if (!disposed) return invoke("set_task_badge", { count });
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [count]);
  useEffect(
    () => () => {
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("set_task_badge", { count: 0 }))
        .catch(() => {});
    },
    [],
  );
  return null;
}

function DesktopNotificationOpener() {
  useDesktopNotificationOpen();
  return null;
}

/**
 * Delivers alerts for an opted-in account on a supported surface. Permission
 * is checked when sending, so regranting it takes effect without a remount.
 */
export function AgentInputNotifications() {
  const { user } = useAuth();
  const userId = user?.id;
  const { dockBadge } = useDesktopWorkflow();
  const enabled = useAgentInputNotificationsEnabled(userId);
  // While Convex auth loads, the query answers as signed out; a baseline
  // taken then would make every existing wait look new once auth resolves.
  const { isAuthenticated } = useConvexAuth();
  const [transport] = useState(() =>
    detectAgentInputTransport(isTauriEnvironment()),
  );
  if (
    !userId ||
    !transport ||
    (typeof window !== "undefined" && window.__HACKERAI_TASK_WINDOW__)
  )
    return null;

  return (
    <>
      {dockBadge && enabled && isAuthenticated && transport === "desktop" && (
        <DesktopDockBadge key={`dock:${userId}`} />
      )}
      {transport === "desktop" && <DesktopNotificationOpener key={userId} />}
      {enabled && isAuthenticated && (
        <AgentInputNotificationSubscriber
          key={`${userId}:${transport}`}
          userId={userId}
          transport={transport}
        />
      )}
      {enabled && isAuthenticated && transport === "browser" && (
        <ScheduleReportNotificationSubscriber key={userId} userId={userId} />
      )}
    </>
  );
}
