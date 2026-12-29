"use client";

import { useEffect, useRef, useCallback } from "react";
import { requiresManualAgentResume } from "@/lib/chat/manual-agent-resume";
import type { ChatStatus, MessageMetadata, Todo } from "@/types";
import {
  useDataStreamParts,
  useDataStreamDispatch,
  type ScopedDataUIPart,
} from "@/app/components/DataStreamProvider";
import { useLatestRef } from "./useLatestRef";
import {
  AUTO_CONTINUE_PROMPT,
  MAX_AUTO_CONTINUES,
} from "@/lib/chat/agent-auto-continue-policy";

export { AUTO_CONTINUE_PROMPT, MAX_AUTO_CONTINUES };
const AUTO_CONTINUE_SETTLE_DELAY_MS = 250;

export interface UseAutoContinueParams {
  sendDisabledReason?: string;
  finishReason?: string;
  chatId: string;
  status: ChatStatus;
  chatMode: string;
  sendMessage: (
    message: { text: string; metadata?: MessageMetadata },
    options?: { body?: Record<string, unknown> },
  ) => void;
  hasManuallyStoppedRef: React.RefObject<boolean>;
  todos: Todo[];
  sandboxPreference: string;
  agentPermissionMode: string;
  selectedModel: string;
}

export function useAutoContinue({
  chatId,
  status,
  chatMode,
  sendMessage,
  hasManuallyStoppedRef,
  sandboxPreference,
  agentPermissionMode,
  selectedModel,
  sendDisabledReason,
  finishReason,
}: UseAutoContinueParams) {
  const { dataStream } = useDataStreamParts();
  const { setIsAutoResuming, setIsAutoContinuing, setAutoContinueCount } =
    useDataStreamDispatch();
  const autoContinueCountRef = useRef(0);
  const pendingAutoContinueRef = useRef(false);
  const autoContinueRunScheduledRef = useRef(false);
  const autoContinueRunStartedRef = useRef(false);
  const autoContinueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastProcessedIndexRef = useRef(0);
  const lastProcessedPartRef = useRef<ScopedDataUIPart | null>(null);

  const sendMessageRef = useLatestRef(sendMessage);
  const sandboxPreferenceRef = useLatestRef(sandboxPreference);
  const agentPermissionModeRef = useLatestRef(agentPermissionMode);
  const selectedModelRef = useLatestRef(selectedModel);
  const isPartForCurrentChat = (part: ScopedDataUIPart) =>
    part.__chatId === undefined || part.__chatId === chatId;

  const clearScheduledAutoContinue = useCallback(() => {
    if (autoContinueTimerRef.current !== null) {
      clearTimeout(autoContinueTimerRef.current);
      autoContinueTimerRef.current = null;
    }
  }, []);

  const clearAutoContinueLifecycle = useCallback(() => {
    clearScheduledAutoContinue();
    pendingAutoContinueRef.current = false;
    autoContinueRunScheduledRef.current = false;
    autoContinueRunStartedRef.current = false;
    setIsAutoContinuing(false);
  }, [clearScheduledAutoContinue, setIsAutoContinuing]);

  useEffect(() => {
    autoContinueCountRef.current = 0;
    pendingAutoContinueRef.current = false;
    lastProcessedIndexRef.current = 0;
    lastProcessedPartRef.current = null;
    clearAutoContinueLifecycle();
    setIsAutoResuming(false);
    setAutoContinueCount(0);
  }, [
    chatId,
    clearAutoContinueLifecycle,
    setAutoContinueCount,
    setIsAutoResuming,
  ]);

  // Detect data-auto-continue signal and immediately mark pending
  useEffect(() => {
    if (!dataStream?.length) {
      lastProcessedIndexRef.current = 0;
      lastProcessedPartRef.current = null;
      return;
    }
    const prevIndex = lastProcessedIndexRef.current;
    const startIndex =
      prevIndex > 0 &&
      prevIndex <= dataStream.length &&
      dataStream[prevIndex - 1] === lastProcessedPartRef.current
        ? prevIndex
        : 0;
    for (let i = startIndex; i < dataStream.length; i++) {
      const part = dataStream[i];
      if (isPartForCurrentChat(part) && part.type === "data-auto-continue") {
        pendingAutoContinueRef.current = true;
        setIsAutoResuming(true);
        setIsAutoContinuing(true);
        break;
      }
    }
    lastProcessedIndexRef.current = dataStream.length;
    lastProcessedPartRef.current = dataStream[dataStream.length - 1] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataStream, setIsAutoContinuing, setIsAutoResuming]);

  // Fire auto-continue when status is ready and signal was detected.
  // Depends on both `status` and `dataStream` so it re-evaluates when
  // the signal arrives after the stream has already ended (status already "ready").
  useEffect(() => {
    if (
      requiresManualAgentResume(finishReason) ||
      (sendDisabledReason && sandboxPreference !== "e2b")
    ) {
      // Never retain a pending automatic continuation across a local disconnect
      // or an abandoned browser handoff. Only the user's Resume continues it.
      if (
        autoContinueRunScheduledRef.current &&
        !autoContinueRunStartedRef.current
      ) {
        autoContinueCountRef.current = Math.max(
          0,
          autoContinueCountRef.current - 1,
        );
        setAutoContinueCount(autoContinueCountRef.current);
      }
      clearAutoContinueLifecycle();
      setIsAutoResuming(false);
      return;
    }
    if (sendDisabledReason) {
      const keepPending =
        pendingAutoContinueRef.current || autoContinueRunScheduledRef.current;
      if (
        autoContinueRunScheduledRef.current &&
        !autoContinueRunStartedRef.current
      ) {
        pendingAutoContinueRef.current = true;
        autoContinueCountRef.current = Math.max(
          0,
          autoContinueCountRef.current - 1,
        );
        setAutoContinueCount(autoContinueCountRef.current);
      }
      clearAutoContinueLifecycle();
      pendingAutoContinueRef.current = keepPending;
      setIsAutoResuming(false);
      return;
    }
    if (hasManuallyStoppedRef.current || chatMode !== "agent") {
      if (
        autoContinueRunScheduledRef.current &&
        !autoContinueRunStartedRef.current
      ) {
        autoContinueCountRef.current = Math.max(
          0,
          autoContinueCountRef.current - 1,
        );
        setAutoContinueCount(autoContinueCountRef.current);
      }
      pendingAutoContinueRef.current = false;
      clearAutoContinueLifecycle();
      setIsAutoResuming(false);
      return;
    }
    if (status !== "ready") {
      if (autoContinueTimerRef.current !== null) {
        if (
          autoContinueRunScheduledRef.current &&
          !autoContinueRunStartedRef.current
        ) {
          autoContinueCountRef.current = Math.max(
            0,
            autoContinueCountRef.current - 1,
          );
          setAutoContinueCount(autoContinueCountRef.current);
        }
        clearAutoContinueLifecycle();
        setIsAutoResuming(false);
      }
      return;
    }
    if (!pendingAutoContinueRef.current) return;
    if (autoContinueCountRef.current >= MAX_AUTO_CONTINUES) {
      pendingAutoContinueRef.current = false;
      clearAutoContinueLifecycle();
      setIsAutoResuming(false);
      return;
    }

    pendingAutoContinueRef.current = false;
    autoContinueRunScheduledRef.current = true;
    autoContinueRunStartedRef.current = false;
    setIsAutoContinuing(true);
    autoContinueCountRef.current += 1;
    setAutoContinueCount(autoContinueCountRef.current);

    clearScheduledAutoContinue();
    autoContinueTimerRef.current = setTimeout(() => {
      autoContinueTimerRef.current = null;
      if (!autoContinueRunScheduledRef.current) return;
      if (hasManuallyStoppedRef.current) {
        if (!autoContinueRunStartedRef.current) {
          autoContinueCountRef.current = Math.max(
            0,
            autoContinueCountRef.current - 1,
          );
          setAutoContinueCount(autoContinueCountRef.current);
        }
        clearAutoContinueLifecycle();
        setIsAutoResuming(false);
        return;
      }
      void Promise.resolve(
        sendMessageRef.current(
          {
            text: AUTO_CONTINUE_PROMPT,
            metadata: { isAutoContinue: true },
          },
          {
            body: {
              mode: chatMode,
              isAutoContinue: true,
              isAutomaticContinuation: true,
              sandboxPreference: sandboxPreferenceRef.current,
              agentPermissionMode: agentPermissionModeRef.current,
              selectedModel: selectedModelRef.current,
            },
          },
        ),
      ).catch(() => {
        clearAutoContinueLifecycle();
        setIsAutoResuming(false);
      });
    }, 500);
  }, [
    status,
    sendDisabledReason,
    finishReason,
    sandboxPreference,
    dataStream,
    chatMode,
    hasManuallyStoppedRef,
    clearAutoContinueLifecycle,
    setAutoContinueCount,
    setIsAutoContinuing,
    setIsAutoResuming,
    sendMessageRef,
    sandboxPreferenceRef,
    agentPermissionModeRef,
    selectedModelRef,
    clearScheduledAutoContinue,
  ]);

  // Clear any pending auto-continue timer only on unmount; benign dependency
  // updates during the 500ms window must not cancel an already-scheduled run.
  useEffect(() => clearScheduledAutoContinue, [clearScheduledAutoContinue]);

  useEffect(() => {
    if (status === "error") {
      clearAutoContinueLifecycle();
      setIsAutoResuming(false);
      return;
    }

    if (status === "submitted" || status === "streaming") {
      if (autoContinueRunScheduledRef.current) {
        autoContinueRunStartedRef.current = true;
      }
    }
    if (status === "streaming") {
      setIsAutoResuming(false);
    }
  }, [status, clearAutoContinueLifecycle, setIsAutoResuming]);

  useEffect(() => {
    if (
      status !== "ready" ||
      pendingAutoContinueRef.current ||
      !autoContinueRunScheduledRef.current ||
      !autoContinueRunStartedRef.current
    ) {
      return;
    }

    const timeout = setTimeout(() => {
      if (!pendingAutoContinueRef.current) {
        clearAutoContinueLifecycle();
      }
    }, AUTO_CONTINUE_SETTLE_DELAY_MS);

    return () => clearTimeout(timeout);
  }, [status, dataStream, clearAutoContinueLifecycle]);

  const resetAutoContinueCount = useCallback(() => {
    autoContinueCountRef.current = 0;
    pendingAutoContinueRef.current = false;
    lastProcessedIndexRef.current = 0;
    lastProcessedPartRef.current = null;
    clearAutoContinueLifecycle();
    setIsAutoResuming(false);
    setAutoContinueCount(0);
  }, [clearAutoContinueLifecycle, setAutoContinueCount, setIsAutoResuming]);

  return { resetAutoContinueCount };
}
