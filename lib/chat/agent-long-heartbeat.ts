export const AGENT_LONG_HEARTBEAT_PART_TYPE = "data-agent-heartbeat" as const;

// Trigger.dev realtime stream subscriptions can go quiet while long terminal
// commands run. Keep a small, hidden UI-stream pulse comfortably below common
// idle cutoffs so later command output is still delivered to the frontend.
export const AGENT_LONG_HEARTBEAT_INTERVAL_MS = 25_000;

type MessageWithParts = {
  parts?: unknown[];
};

const isAgentLongHeartbeatPart = (part: unknown): boolean =>
  typeof part === "object" &&
  part !== null &&
  "type" in part &&
  (part as { type?: unknown }).type === AGENT_LONG_HEARTBEAT_PART_TYPE;

export const stripAgentLongHeartbeatParts = <T extends MessageWithParts>(
  message: T,
): T => {
  if (!Array.isArray(message.parts)) return message;

  const parts = message.parts.filter((part) => !isAgentLongHeartbeatPart(part));
  if (parts.length === message.parts.length) return message;

  return { ...message, parts } as T;
};

export const stripAgentLongHeartbeatPartsFromMessages = <
  T extends MessageWithParts,
>(
  messages: T[],
): T[] => {
  let changed = false;
  const stripped = messages.map((message) => {
    const next = stripAgentLongHeartbeatParts(message);
    if (next !== message) changed = true;
    return next;
  });

  return changed ? stripped : messages;
};

type AgentLongHeartbeatStreamOptions<TInput, TOutput> = {
  source: ReadableStream<TInput>;
  signal: AbortSignal;
  createHeartbeat: () => TOutput;
  transformChunk: (chunk: TInput) => readonly TOutput[];
  intervalMs?: number;
};

/**
 * Wrap a model UI stream with periodic hidden heartbeats using Web Streams
 * pull-based reading. Pulling on demand and suppressing interval heartbeats
 * whenever downstream is full (`desiredSize <= 0`) prevents eager wrapper-side
 * buffering before a consumer reads. Note that `createUIMessageStream`'s
 * `writer.merge` and Trigger's `StreamsWriterV2.tee()` intentionally do not
 * propagate remote S2 stalls back into `streamText`, so slow realtime writes
 * cannot stall model token consumption or tool execution.
 */
export const createAgentLongHeartbeatStream = <TInput, TOutput>({
  source,
  signal,
  createHeartbeat,
  transformChunk,
  intervalMs = AGENT_LONG_HEARTBEAT_INTERVAL_MS,
}: AgentLongHeartbeatStreamOptions<
  TInput,
  TOutput
>): ReadableStream<TOutput> => {
  let reader: ReadableStreamDefaultReader<TInput> | undefined;
  let stopHeartbeat: (() => void) | undefined;
  let canceled = false;
  let lockReleased = false;
  const pendingParts: TOutput[] = [];
  let pendingIndex = 0;

  const releaseReaderLock = () => {
    if (lockReleased || !reader) return;
    lockReleased = true;
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released or mid-cancel.
    }
  };

  return new ReadableStream<TOutput>({
    start(controller) {
      reader = source.getReader();
      let stopped = false;

      const safeEnqueue = (part: TOutput) => {
        try {
          controller.enqueue(part);
        } catch {
          stop();
        }
      };

      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(intervalId);
        signal.removeEventListener("abort", stop);
      };
      stopHeartbeat = stop;

      const intervalId = setInterval(() => {
        if (signal.aborted) {
          stop();
          return;
        }
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          return;
        }
        safeEnqueue(createHeartbeat());
      }, intervalMs);
      intervalId.unref?.();

      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) {
        stop();
      } else {
        safeEnqueue(createHeartbeat());
      }
    },
    async pull(controller) {
      if (pendingIndex < pendingParts.length) {
        const nextPart = pendingParts[pendingIndex];
        pendingParts[pendingIndex] = undefined as unknown as TOutput;
        pendingIndex++;
        if (pendingIndex >= pendingParts.length) {
          pendingParts.length = 0;
          pendingIndex = 0;
        }
        controller.enqueue(nextPart);
        return;
      }

      if (!reader || canceled) return;

      try {
        while (!canceled) {
          const { done, value } = await reader.read();
          if (done || canceled) {
            stopHeartbeat?.();
            if (!canceled) {
              try {
                controller.close();
              } catch {
                // Consumer may have canceled concurrently.
              }
              releaseReaderLock();
            }
            return;
          }

          const parts = transformChunk(value);
          if (parts.length === 0) {
            continue;
          }

          controller.enqueue(parts[0]);
          if (parts.length > 1) {
            for (let i = 1; i < parts.length; i++) {
              pendingParts.push(parts[i]);
            }
          }
          return;
        }
      } catch (error) {
        stopHeartbeat?.();
        if (!canceled) {
          void reader.cancel(error).catch(() => undefined);
          try {
            controller.error(error);
          } catch {
            // Consumer may have canceled concurrently.
          }
          releaseReaderLock();
        }
      }
    },
    async cancel(reason) {
      canceled = true;
      pendingParts.length = 0;
      pendingIndex = 0;
      stopHeartbeat?.();
      try {
        await reader?.cancel(reason);
      } finally {
        releaseReaderLock();
      }
    },
  });
};
