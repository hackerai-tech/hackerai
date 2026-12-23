"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import {
  captureAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
  subscribeAuthenticatedAnalytics,
} from "@/lib/analytics/client";
import { isTauriEnvironment } from "@/app/hooks/useTauri";

type DesktopAction =
  | "task_menu"
  | "project_menu"
  | "file_menu"
  | "tab_menu"
  | "rename"
  | "copy_link"
  | "mark_unread"
  | "middle_close"
  | "sidebar_resize"
  | "new_window"
  | "settings"
  | "history"
  | "search_result"
  | "find";

export function recordDesktopAction(action: DesktopAction) {
  captureAuthenticatedEvent("desktop_workflow_action", { action });
}

export async function openTaskWindow(chatId: string) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_task_window", { chatId });
    recordDesktopAction("new_window");
  } catch {
    toast.error("Couldn’t open this task in a new window.");
  }
}

const disabled = { enabled: false, taskWindows: false, dockBadge: false };
const DesktopWorkflow = createContext(disabled);
export const useDesktopWorkflow = () => useContext(DesktopWorkflow);

async function getWorkflow(signal: AbortSignal) {
  const response = await fetch("/api/desktop/workflow", {
    signal,
    cache: "no-store",
  });
  if (!response.ok || (await response.json()).enabled !== true) return disabled;
  // Older Desktop builds and secondary windows can still use the UI shortcuts.
  if (isTauriEnvironment()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const result = await invoke<{ taskWindows: boolean; dockBadge: boolean }>(
        "desktop_workflow_capabilities",
      );
      return {
        enabled: true,
        taskWindows: result.taskWindows === true,
        dockBadge: result.dockBadge === true,
      };
    } catch {
      // These commands ship separately in the native update.
    }
  }
  return { ...disabled, enabled: true };
}

export function DesktopWorkflowProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const { user } = useAuth();
  const owner = user?.id;
  const [assignment, setAssignment] = useState<{
    owner: string;
    value: typeof disabled;
  }>();
  const exposed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!owner || (!isTauriEnvironment() && !window.__HACKERAI_TASK_WINDOW__))
      return;
    const controller = new AbortController();
    let latestRequest = 0;
    const refresh = async () => {
      const request = ++latestRequest;
      const value = await getWorkflow(controller.signal).catch(() => disabled);
      if (!controller.signal.aborted && request === latestRequest)
        setAssignment({ owner, value });
    };
    void refresh();
    const timer = window.setInterval(refresh, 5 * 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [owner]);
  const value =
    owner && assignment?.owner === owner ? assignment.value : disabled;
  // PostHog can load and identify after the assignment arrives; an exposure
  // is captured only for the identified owner and retried when that readiness
  // changes. captureAuthenticatedEvent does not check ownership itself.
  const [analyticsRevision, setAnalyticsRevision] = useState(0);
  useEffect(
    () =>
      subscribeAuthenticatedAnalytics(() => setAnalyticsRevision((n) => n + 1)),
    [],
  );
  useEffect(() => {
    if (!value.enabled) {
      exposed.current = undefined;
    } else if (
      exposed.current !== owner &&
      getIdentifiedAnalyticsUserId() === owner &&
      captureAuthenticatedEvent("desktop_workflow_exposed")
    ) {
      exposed.current = owner;
    }
  }, [owner, value.enabled, analyticsRevision]);
  return (
    <DesktopWorkflow.Provider value={value}>
      {children}
    </DesktopWorkflow.Provider>
  );
}
