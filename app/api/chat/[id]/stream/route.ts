import type { NextRequest } from "next/server";
import { createUIMessageStream, JsonToSseTransformStream } from "ai";
import { ChatSDKError } from "@/lib/errors";
import type { ChatMessage } from "@/types/chat";
import { getStreamContext } from "@/lib/api/chat-handler";
import { getChatStatusForBackend } from "@/lib/db/actions";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import {
  createCancellationSubscriber,
  createPreemptiveTimeout,
} from "@/lib/utils/stream-cancellation";
import { phLogger } from "@/lib/posthog/server";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";

export const maxDuration = 800;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: chatId } = await params;

  if (!chatId) {
    return new ChatSDKError("bad_request:api").toResponse();
  }

  // Authenticate user
  let userId: string;
  try {
    const { getUserID } = await import("@/lib/auth/get-user-id");
    userId = await getUserID(req);
  } catch {
    return new ChatSDKError("unauthorized:chat").toResponse();
  }
  try {
    await assertUserCanAccessChatHistory(userId);
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    throw error;
  }
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;

  // Load projected chat status and enforce ownership
  let chat: Awaited<ReturnType<typeof getChatStatusForBackend>> = null;
  try {
    chat = await getChatStatusForBackend({ id: chatId });
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    throw error;
  }

  if (!chat) {
    return new ChatSDKError("not_found:chat").toResponse();
  }

  if (chat.user_id !== userId) {
    return new ChatSDKError("forbidden:chat").toResponse();
  }

  const streamContext = getStreamContext();

  if (!streamContext) {
    return new Response(null, { status: 204 });
  }

  const recentStreamId: string | undefined = chat.active_stream_id;

  const emptyDataStream = createUIMessageStream<ChatMessage>({
    execute: () => {},
  });

  // Best-effort cleanup of a stale `active_stream_id`. Called whenever we
  // detect the producer is dead so subsequent reconnects skip straight to
  // replay instead of hitting the ack-timeout (~5s) again.
  const clearStaleActiveStream = async () => {
    try {
      await getConvexClient().mutation(api.chatStreams.prepareForNewStream, {
        serviceKey,
        chatId,
      });
    } catch {
      // Best-effort — the next reconnect will re-attempt cleanup.
    }
  };

  if (recentStreamId) {
    let stream: ReadableStream | null = null;
    let resumableThrew = false;
    try {
      stream = await streamContext.resumableStream(recentStreamId, () =>
        emptyDataStream.pipeThrough(new JsonToSseTransformStream()),
      );
    } catch {
      // Producer is gone (ack timeout) — fall through to replay fallback
      resumableThrew = true;
    }

    if (resumableThrew) {
      await clearStaleActiveStream();
    }

    if (stream) {
      const reader = stream.getReader();

      // Peek the first chunk. When `active_stream_id` is still set in DB but
      // the resumable buffer is empty (producer finished and the buffer
      // expired), `resumableStream` invokes the no-op fallback, which emits
      // only the SSE `[DONE]` terminator. Returning that to the client renders
      // an empty assistant message — fall through to the replay branch instead.
      const first = await reader.read();
      const firstText = first.done
        ? ""
        : typeof first.value === "string"
          ? first.value
          : new TextDecoder().decode(first.value as Uint8Array);
      const isNoopStream =
        first.done || /^\s*data:\s*\[DONE\]\s*$/m.test(firstText.trim());

      if (isNoopStream) {
        reader.releaseLock();
        try {
          await stream.cancel();
        } catch {
          // ignore — falling through to replay
        }
        await clearStaleActiveStream();
      } else {
        const abortController = new AbortController();

        // Set up pre-emptive timeout before Vercel's hard 800s limit
        const preemptiveTimeout = createPreemptiveTimeout({
          chatId,
          endpoint: "/api/chat/[id]/stream",
          abortController,
          requestId: req.headers.get("x-vercel-id") ?? undefined,
          userId,
        });

        // Abort on client disconnect (tab close, network error, etc.)
        const onRequestAbort = () => abortController.abort();
        if (req.signal?.aborted) {
          preemptiveTimeout.clear();
          // Do not await reader.cancel(): resumable-stream cancel waits on Redis unsubscribe.
          void reader.cancel().catch(() => undefined);
          try {
            reader.releaseLock();
          } catch {
            // Ignore already-released lock.
          }
          return new Response(null, { status: 204 });
        }
        req.signal?.addEventListener("abort", onRequestAbort, {
          once: true,
        });

        // Abort on explicit stop button click (via Redis pub/sub or polling)
        let cancellationSubscriber: Awaited<
          ReturnType<typeof createCancellationSubscriber>
        >;
        try {
          cancellationSubscriber = await createCancellationSubscriber({
            chatId,
            abortController,
            onStop: () => {},
          });
        } catch (error) {
          preemptiveTimeout.clear();
          req.signal?.removeEventListener("abort", onRequestAbort);
          // Do not await reader.cancel(): resumable-stream cancel waits on Redis unsubscribe.
          void reader.cancel().catch(() => undefined);
          try {
            reader.releaseLock();
          } catch {
            // Ignore already-released lock.
          }
          throw error;
        }

        let cleanupPromise: Promise<void> | undefined;
        const cleanup = ({ cancelReader }: { cancelReader: boolean }) => {
          if (cleanupPromise) return cleanupPromise;
          cleanupPromise = (async () => {
            preemptiveTimeout.clear();
            req.signal?.removeEventListener("abort", onRequestAbort);
            if (cancelReader) {
              // Do not await reader.cancel(): resumable-stream cancel can block on
              // Redis unsubscribe during an outage; stop subscriber immediately.
              void reader.cancel().catch(() => undefined);
            }
            try {
              reader.releaseLock();
            } catch {
              // Lock may already be released.
            }
            try {
              await cancellationSubscriber.stop();
            } catch {
              // Best-effort cleanup of pub/sub or polling timer.
            }
          })();
          return cleanupPromise;
        };

        let pendingFirstDelivered = false;

        const abortableStream = new ReadableStream({
          async pull(controller) {
            try {
              if (abortController.signal.aborted) {
                throw new DOMException("Aborted", "AbortError");
              }

              if (!pendingFirstDelivered) {
                pendingFirstDelivered = true;
                controller.enqueue(first.value);
                return;
              }

              // Race between read and abort, detaching the per-chunk abort
              // listener as soon as the race settles so long streams do not
              // retain O(chunks) listeners on abortController.signal.
              let onAbort: (() => void) | undefined;
              const abortPromise = new Promise<never>((_, reject) => {
                if (abortController.signal.aborted) {
                  reject(new DOMException("Aborted", "AbortError"));
                  return;
                }
                onAbort = () =>
                  reject(new DOMException("Aborted", "AbortError"));
                abortController.signal.addEventListener("abort", onAbort, {
                  once: true,
                });
              });

              const readPromise = reader.read();
              void readPromise.catch(() => undefined);

              let readResult: ReadableStreamReadResult<unknown>;
              try {
                readResult = await Promise.race([readPromise, abortPromise]);
              } finally {
                if (onAbort) {
                  abortController.signal.removeEventListener("abort", onAbort);
                }
              }

              if (readResult.done) {
                await cleanup({ cancelReader: false });
                try {
                  controller.close();
                } catch {
                  // Stream may have been canceled concurrently during cleanup.
                }
              } else {
                controller.enqueue(readResult.value);
              }
            } catch (error) {
              const isPreemptive = preemptiveTimeout.isPreemptive();
              const triggerTime = preemptiveTimeout.getTriggerTime();
              const cleanupStart = Date.now();

              if (isPreemptive) {
                phLogger.info("Stream route preemptive abort caught", {
                  userId,
                  chatId,
                  timeSinceTriggerMs: triggerTime
                    ? cleanupStart - triggerTime
                    : null,
                });
              }

              await cleanup({ cancelReader: true });

              if (
                error instanceof DOMException &&
                error.name === "AbortError"
              ) {
                if (isPreemptive) {
                  phLogger.info("Stream route closing controller after abort", {
                    userId,
                    chatId,
                    cleanupDurationMs: Date.now() - cleanupStart,
                  });
                  await phLogger.flush();
                }
                try {
                  controller.close();
                } catch {
                  // Stream may have been canceled concurrently during cleanup.
                }
              } else {
                try {
                  controller.error(error);
                } catch {
                  // Stream may have been canceled concurrently during cleanup.
                }
              }
            }
          },
          async cancel() {
            const isPreemptive = preemptiveTimeout.isPreemptive();
            if (isPreemptive) {
              phLogger.info("Stream route cancel called", { userId, chatId });
            }
            await cleanup({ cancelReader: true });
            if (isPreemptive) {
              // Await so the serverless runtime doesn't tear down before flush.
              await phLogger.flush();
            }
          },
        });

        return new Response(abortableStream, { status: 200 });
      }
    }
  }

  // Fallback: if no resumable stream, attempt to replay the most recent assistant message
  try {
    const mostRecentMessage = await getConvexClient().query(
      api.messages.getLastAssistantMessage,
      {
        serviceKey,
        chatId,
        userId,
      },
    );

    if (!mostRecentMessage) {
      // Producer is dead and there's nothing to replay — clear the stale
      // active_stream_id so the chat isn't stuck in a "resuming" state on
      // every page load.
      if (recentStreamId) {
        await clearStaleActiveStream();
      }
      return new Response(
        emptyDataStream.pipeThrough(new JsonToSseTransformStream()),
        { status: 200 },
      );
    }

    const restoredStream = createUIMessageStream<ChatMessage>({
      execute: ({ writer }) => {
        writer.write({
          type: "data-appendMessage",
          data: JSON.stringify(mostRecentMessage),
          transient: true,
        });
      },
    });

    return new Response(
      restoredStream.pipeThrough(new JsonToSseTransformStream()),
      { status: 200 },
    );
  } catch {
    return new Response(
      emptyDataStream.pipeThrough(new JsonToSseTransformStream()),
      { status: 200 },
    );
  }
}
