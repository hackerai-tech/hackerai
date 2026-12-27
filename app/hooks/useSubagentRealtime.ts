"use client";

import { useCallback, useEffect, useState } from "react";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";

import { readTriggerRunStream } from "@/lib/chat/trigger-browser-realtime";

type TokenResponse = {
  accessToken: string;
  runId: string;
  streamId: string;
};

type RealtimeState = "idle" | "connecting" | "live" | "complete" | "error";

const requestToken = async (
  subagentId: string,
  signal: AbortSignal,
): Promise<TokenResponse> => {
  const response = await fetch(
    `/api/subagents/${encodeURIComponent(subagentId)}/token`,
    { method: "POST", signal, cache: "no-store" },
  );
  if (!response.ok) throw new Error("Unable to authorize child stream");
  return (await response.json()) as TokenResponse;
};

const toReadableStream = (
  iterable: AsyncGenerator<unknown>,
): ReadableStream<UIMessageChunk> =>
  new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      const next = await iterable.next();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value as UIMessageChunk);
    },
    async cancel() {
      await iterable.return(undefined);
    },
  });

const SUBAGENT_REALTIME_THROTTLE_MS = 150;

export const useSubagentRealtime = ({
  subagentId,
  enabled,
}: {
  subagentId?: string;
  enabled: boolean;
}) => {
  const [message, setMessage] = useState<UIMessage | null>(null);
  const [state, setState] = useState<RealtimeState>("idle");
  const [retryKey, setRetryKey] = useState(0);
  const retry = useCallback(() => setRetryKey((value) => value + 1), []);

  useEffect(() => {
    setMessage(null);
    if (!subagentId || !enabled) {
      setState("idle");
      return;
    }

    const abort = new AbortController();
    let mounted = true;
    let lastCommitAt = 0;
    let pendingMessage: UIMessage | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    const flushPending = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (!mounted || pendingMessage === null) return;
      const next = pendingMessage;
      pendingMessage = null;
      lastCommitAt = Date.now();
      setMessage(next);
    };

    setState("connecting");

    void (async () => {
      try {
        const token = await requestToken(subagentId, abort.signal);
        const chunks = readTriggerRunStream<unknown>(
          token.runId,
          token.streamId,
          {
            accessToken: token.accessToken,
            refreshAccessToken: async () =>
              (await requestToken(subagentId, abort.signal)).accessToken,
            signal: abort.signal,
            timeoutInSeconds: 120,
          },
        );
        const messages = readUIMessageStream({
          stream: toReadableStream(chunks),
          terminateOnError: true,
        });
        for await (const nextMessage of messages) {
          if (!mounted) return;
          setState("live");
          const now = Date.now();
          const elapsed = now - lastCommitAt;
          if (
            flushTimer === undefined &&
            elapsed >= SUBAGENT_REALTIME_THROTTLE_MS
          ) {
            lastCommitAt = now;
            setMessage(nextMessage);
          } else {
            pendingMessage = nextMessage;
            if (flushTimer === undefined) {
              flushTimer = setTimeout(
                flushPending,
                Math.max(0, SUBAGENT_REALTIME_THROTTLE_MS - elapsed),
              );
            }
          }
        }
        flushPending();
        if (mounted) setState("complete");
      } catch {
        if (flushTimer !== undefined) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        if (mounted && !abort.signal.aborted) setState("error");
      }
    })();

    return () => {
      mounted = false;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      abort.abort();
    };
  }, [enabled, retryKey, subagentId]);

  return { message, state, retry };
};
