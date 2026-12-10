"use client";

import { useEffect, useRef } from "react";
import type { ChatMessage } from "@/types";
import { ChatPerformanceTracker } from "@/lib/analytics/chat-performance";
import { subscribeAuthenticatedAnalytics } from "@/lib/analytics/client";

const STREAMING_MEASURE_THROTTLE_MS = 200;

const isDocumentHidden = () =>
  typeof document !== "undefined" &&
  (document.visibilityState !== "visible" ||
    document.documentElement?.dataset?.appHidden === "true");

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
  useEffect(() => {
    const unsubscribe = subscribeAuthenticatedAnalytics(() =>
      tracker.reconcileIdentity(),
    );
    const onVisibility = () => {
      if (document.visibilityState !== "visible") tracker.background();
    };
    const onPageHide = () => tracker.finish("navigated");
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      tracker.finish("navigated");
    };
  }, [tracker, chatId]);

  useEffect(() => {
    tracker.setRunId(runId);
    const sampleId = tracker.id;
    if (!sampleId) return;
    const message = messages.findLast(
      (item) => item.role === "assistant" && tracker.accepts(item.id),
    );
    const terminal = status === "ready" || status === "error";
    if (isDocumentHidden()) {
      if (terminal) tracker.finish(status === "error" ? "error" : undefined);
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
          if (message && !isDocumentHidden()) {
            lastMeasuredRef.current = {
              sampleId,
              at: performance.now(),
            };
            const nodes = document.querySelectorAll<HTMLElement>(
              `[data-performance-message-id="${CSS.escape(message.id)}"]`,
            );
            let length = 0;
            if (nodes.length > 0) {
              const viewport = nodes[0]
                .closest('[data-testid="messages-container"]')
                ?.getBoundingClientRect();
              const viewportTop = Math.max(0, viewport?.top ?? 0);
              const viewportBottom = Math.min(
                window.innerHeight,
                viewport?.bottom ?? window.innerHeight,
              );
              const viewportWidth = window.innerWidth;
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
            }
            if (
              length > 0 &&
              (observed.current?.sampleId !== sampleId ||
                observed.current.messageId !== message.id ||
                observed.current.length !== length)
            ) {
              tracker.textPainted(sampleId);
              observed.current = { sampleId, messageId: message.id, length };
            }
          }
          if (terminal)
            tracker.finish(status === "error" ? "error" : undefined);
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
        if (tracker.id !== sampleId || isDocumentHidden()) return;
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
