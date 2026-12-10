"use client";

import { useEffect, useRef, type MutableRefObject } from "react";
import type { ChatMessage } from "@/types";
import { ChatPerformanceTracker } from "@/lib/analytics/chat-performance";
import { subscribeAuthenticatedAnalytics } from "@/lib/analytics/client";

const STREAMING_MEASURE_THROTTLE_MS = 200;

const isDocumentHidden = () =>
  typeof document !== "undefined" &&
  (document.visibilityState !== "visible" ||
    document.documentElement?.dataset?.appHidden === "true");

function measureVisibleMessageText(messageId: string): number {
  const nodes = document.querySelectorAll<HTMLElement>(
    `[data-performance-message-id="${CSS.escape(messageId)}"]`,
  );
  if (nodes.length === 0) return 0;

  const viewport = nodes[0]
    .closest('[data-testid="messages-container"]')
    ?.getBoundingClientRect();
  const viewportTop = Math.max(0, viewport?.top ?? 0);
  const viewportBottom = Math.min(
    window.innerHeight,
    viewport?.bottom ?? window.innerHeight,
  );
  const viewportWidth = window.innerWidth;
  let length = 0;

  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    const visible =
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > viewportTop &&
      rect.top < viewportBottom &&
      rect.right > 0 &&
      rect.left < viewportWidth;
    if (visible) {
      length += Number(node.dataset.performanceTextLength) || 0;
    }
  }
  return length;
}

function recordVisibleTextIfChanged(
  tracker: ChatPerformanceTracker,
  sampleId: string,
  messageId: string,
  observed: MutableRefObject<{
    sampleId: string;
    messageId: string;
    length: number;
  } | null>,
  lastMeasuredRef: MutableRefObject<{
    sampleId: string;
    at: number;
  } | null>,
) {
  lastMeasuredRef.current = {
    sampleId,
    at: performance.now(),
  };
  const length = measureVisibleMessageText(messageId);
  if (
    length > 0 &&
    (observed.current?.sampleId !== sampleId ||
      observed.current.messageId !== messageId ||
      observed.current.length !== length)
  ) {
    tracker.textPainted(sampleId);
    observed.current = { sampleId, messageId, length };
  }
}

// This is a rendered-text proxy, not token arrival or guaranteed display pixels.
// Two animation frames allow the committed text a paint opportunity. Checking
// bounds avoids counting virtualized/offscreen history as visible output.
export function useChatPerformance({
  tracker,
  chatId,
  messages,
  status,
  runId,
}: {
  tracker: ChatPerformanceTracker;
  chatId: string;
  messages: ChatMessage[];
  status: string;
  runId?: string | null;
}) {
  const observed = useRef<{
    sampleId: string;
    messageId: string;
    length: number;
  } | null>(null);
  const lastMeasuredRef = useRef<{
    sampleId: string;
    at: number;
  } | null>(null);
  const pendingHiddenMeasureRef = useRef<{
    sampleId: string;
    messageId: string;
  } | null>(null);
  const resumeFramesRef = useRef<{ first: number; second: number }>({
    first: 0,
    second: 0,
  });

  useEffect(() => {
    const cancelResumeFrames = () => {
      cancelAnimationFrame(resumeFramesRef.current.first);
      cancelAnimationFrame(resumeFramesRef.current.second);
      resumeFramesRef.current = { first: 0, second: 0 };
    };
    const unsubscribe = subscribeAuthenticatedAnalytics(() =>
      tracker.reconcileIdentity(),
    );
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        tracker.background();
        return;
      }
      if (isDocumentHidden()) return;
      const pending = pendingHiddenMeasureRef.current;
      if (!pending || tracker.id !== pending.sampleId) return;
      pendingHiddenMeasureRef.current = null;
      cancelResumeFrames();
      resumeFramesRef.current.first = requestAnimationFrame(() => {
        resumeFramesRef.current.second = requestAnimationFrame(() => {
          resumeFramesRef.current = { first: 0, second: 0 };
          if (tracker.id !== pending.sampleId) return;
          if (isDocumentHidden()) {
            pendingHiddenMeasureRef.current = pending;
            return;
          }
          recordVisibleTextIfChanged(
            tracker,
            pending.sampleId,
            pending.messageId,
            observed,
            lastMeasuredRef,
          );
        });
      });
    };
    const onPageHide = () => tracker.finish("navigated");
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      cancelResumeFrames();
      pendingHiddenMeasureRef.current = null;
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      tracker.finish("navigated");
    };
  }, [tracker, chatId]);

  useEffect(() => {
    cancelAnimationFrame(resumeFramesRef.current.first);
    cancelAnimationFrame(resumeFramesRef.current.second);
    resumeFramesRef.current = { first: 0, second: 0 };

    tracker.setRunId(runId);
    const sampleId = tracker.id;
    if (!sampleId) {
      pendingHiddenMeasureRef.current = null;
      return;
    }
    const message = messages.findLast(
      (item) => item.role === "assistant" && tracker.accepts(item.id),
    );
    const terminal = status === "ready" || status === "error";
    if (isDocumentHidden()) {
      if (terminal) {
        pendingHiddenMeasureRef.current = null;
        tracker.finish(status === "error" ? "error" : undefined);
      } else if (message) {
        pendingHiddenMeasureRef.current = { sampleId, messageId: message.id };
      }
      return;
    }
    if (!message && !terminal) return;

    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let firstFrame = 0;
    let secondFrame = 0;

    const scheduleDoubleFrame = () => {
      firstFrame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => {
          if (tracker.id !== sampleId) return;
          if (message) {
            if (isDocumentHidden()) {
              if (!terminal) {
                pendingHiddenMeasureRef.current = {
                  sampleId,
                  messageId: message.id,
                };
              }
            } else {
              pendingHiddenMeasureRef.current = null;
              recordVisibleTextIfChanged(
                tracker,
                sampleId,
                message.id,
                observed,
                lastMeasuredRef,
              );
            }
          }
          if (terminal) {
            pendingHiddenMeasureRef.current = null;
            tracker.finish(status === "error" ? "error" : undefined);
          }
        });
      });
    };

    const hasObservedFirstText = observed.current?.sampleId === sampleId;
    const elapsedSinceLastMeasure =
      lastMeasuredRef.current?.sampleId === sampleId
        ? performance.now() - lastMeasuredRef.current.at
        : Number.POSITIVE_INFINITY;

    if (
      terminal ||
      !hasObservedFirstText ||
      elapsedSinceLastMeasure >= STREAMING_MEASURE_THROTTLE_MS
    ) {
      scheduleDoubleFrame();
    } else {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (tracker.id !== sampleId) return;
        if (isDocumentHidden()) {
          if (message) {
            pendingHiddenMeasureRef.current = {
              sampleId,
              messageId: message.id,
            };
          }
          return;
        }
        scheduleDoubleFrame();
      }, STREAMING_MEASURE_THROTTLE_MS - elapsedSinceLastMeasure);
    }

    return () => {
      if (throttleTimer !== null) clearTimeout(throttleTimer);
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
    };
  }, [tracker, chatId, messages, status, runId]);
}
