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

const CHECK_INTERVAL_MS = 5 * 60_000;
const CONFIRMED_OFF_INTERVAL_MS = 60 * 60_000;

type DesktopWorkflowCapabilities = {
  taskWindows: boolean;
  dockBadge: boolean;
};

// Native build capabilities are static per runtime instance; key by the
// Tauri internals object so isolated test fixtures do not share cache entries.
const capabilitiesCache = new WeakMap<object, DesktopWorkflowCapabilities>();

async function readDesktopCapabilities(): Promise<
  DesktopWorkflowCapabilities | undefined
> {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: object })
    .__TAURI_INTERNALS__;
  if (internals) {
    const cached = capabilitiesCache.get(internals);
    if (cached) return cached;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const result = await invoke<DesktopWorkflowCapabilities>(
      "desktop_workflow_capabilities",
    );
    const normalized: DesktopWorkflowCapabilities = {
      taskWindows: result.taskWindows === true,
      dockBadge: result.dockBadge === true,
    };
    if (internals) capabilitiesCache.set(internals, normalized);
    return normalized;
  } catch {
    // These commands ship separately in the native update.
    return undefined;
  }
}

/** Undefined when nobody answered, so the last confirmed value stands. */
async function getWorkflow(signal: AbortSignal) {
  const response = await fetch("/api/desktop/workflow", {
    signal,
    cache: "no-store",
  });
  if (!response.ok) return undefined;
  const { enabled, status } = await response.json();
  if (status === "error") return undefined;
  // Only an explicit "off" slows the checks down. An older route sends no
  // status and cannot tell a failure from "off".
  if (enabled !== true)
    return { value: disabled, confirmedOff: status === "off" };
  // Older Desktop builds and secondary windows can still use the UI shortcuts.
  if (isTauriEnvironment()) {
    const capabilities = await readDesktopCapabilities();
    if (capabilities) {
      return {
        value: {
          enabled: true,
          taskWindows: capabilities.taskWindows,
          dockBadge: capabilities.dockBadge,
        },
        confirmedOff: false,
      };
    }
  }
  return { value: { ...disabled, enabled: true }, confirmedOff: false };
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
    // Set only while the latest check ended in a confirmed "off". A pending or
    // failed check clears it, which resumes the five-minute checks.
    let confirmedOffAt: number | undefined;
    const refresh = async () => {
      const request = ++latestRequest;
      confirmedOffAt = undefined;
      const answer = await getWorkflow(controller.signal).catch(
        () => undefined,
      );
      if (!answer || controller.signal.aborted || request !== latestRequest)
        return;
      if (answer.confirmedOff) confirmedOffAt = Date.now();
      setAssignment((prev) =>
        prev &&
        prev.owner === owner &&
        prev.value.enabled === answer.value.enabled &&
        prev.value.taskWindows === answer.value.taskWindows &&
        prev.value.dockBadge === answer.value.dockBadge
          ? prev
          : { owner, value: answer.value },
      );
    };
    void refresh();
    const timer = window.setInterval(() => {
      if (confirmedOffAt === undefined) void refresh();
    }, CHECK_INTERVAL_MS);
    const refreshOnReturn = () => {
      if (
        document.visibilityState === "visible" &&
        confirmedOffAt !== undefined &&
        Date.now() - confirmedOffAt >= CONFIRMED_OFF_INTERVAL_MS
      )
        void refresh();
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    // Restoring a minimized window on Windows may not change page visibility.
    window.addEventListener("focus", refreshOnReturn);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshOnReturn);
      window.removeEventListener("focus", refreshOnReturn);
    };
  }, [owner]);
  const value =
    owner && assignment?.owner === owner ? assignment.value : disabled;
  // PostHog can load and identify after the assignment arrives; an exposure
  // is captured only for the identified owner and retried when that readiness
  // changes. captureAuthenticatedEvent does not check ownership itself.
  const [analyticsRevision, setAnalyticsRevision] = useState(0);
  useEffect(() => {
    if (!value.enabled) return;
    return subscribeAuthenticatedAnalytics(() =>
      setAnalyticsRevision((n) => n + 1),
    );
  }, [value.enabled]);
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
