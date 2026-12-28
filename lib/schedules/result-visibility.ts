import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
  subscribeAuthenticatedAnalytics,
} from "@/lib/analytics/client";
import { SCHEDULE_EVENT, scheduleEventProperties } from "./telemetry";

/**
 * The dispatcher and terminal Agent events establish origin and success in the
 * readout.
 */
export const observeScheduledResult = (element: HTMLElement, runId: string) =>
  observeExposure(
    element,
    scheduleEventProperties({
      operation: "open_agent_result",
      kind: "agent",
      outcome: "success",
      trigger_run_id: runId,
    }),
    // Stable UUID across remounts, tabs and reloads for this user and run.
    `open_agent_result:${runId}`,
  );

/** How many people see an Activate button, to compare with how many use it. */
export const observeTaskCard = (element: HTMLElement, scheduleId: string) =>
  observeExposure(
    element,
    scheduleEventProperties({
      operation: "view_task_card",
      kind: "agent",
      outcome: "success",
      surface: "chat",
    }),
    `view_task_card:${scheduleId}`,
  );

/**
 * A mounted timeline row may just be virtual-list overscan. Count an exposure
 * only when the element is on screen in a visible tab.
 */
function observeExposure(
  element: HTMLElement,
  properties: ReturnType<typeof scheduleEventProperties>,
  dedupeKey: string,
) {
  if (typeof IntersectionObserver === "undefined") return;
  let visible = false;
  let disposed = false;
  const initialScope = getPermittedAnalyticsScope();

  const capture = () => {
    if (disposed || !visible || document.visibilityState !== "visible") return;
    const scope = getPermittedAnalyticsScope();
    if (!scope || (initialScope && initialScope !== scope)) return;
    const captured = captureQueuedAuthenticatedEvent({
      event: SCHEDULE_EVENT,
      properties,
      dedupeKey,
    });
    if (captured) dispose();
  };

  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries.at(-1);
      visible = !!entry?.isIntersecting && entry.intersectionRatio > 0;
      capture();
    },
    { threshold: [0, 0.001] },
  );
  const unsubscribe = subscribeAuthenticatedAnalytics(capture);
  function dispose() {
    disposed = true;
    observer.disconnect();
    document.removeEventListener("visibilitychange", capture);
    unsubscribe();
  }
  document.addEventListener("visibilitychange", capture);
  observer.observe(element);
  return dispose;
}
