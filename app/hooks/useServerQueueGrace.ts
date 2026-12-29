import { useEffect, useRef, useState } from "react";
import type { QueuedMessage } from "@/types/chat";

/** How long a tab waits for the server to send a stored queued message. */
const SERVER_QUEUE_DISPATCH_GRACE_MS = 10_000;

/** A request this tab sent. Each one is a new object. */
export type ChatRequestTurn = { chatId: string; mode: string };

type Turn = {
  active: boolean;
  chatId: string;
  kind: "ask" | "approval_run" | "other";
  request: ChatRequestTurn | null;
  run: string | undefined;
  graceOver?: boolean;
};

/**
 * Whether the queue's first message must still wait for the server.
 *
 * After an Agent run ends, the server gets the first chance to send a stored
 * queued message (trigger/agent-queue-dispatch.ts). This tab sends it only if
 * the server did not claim it in time, so the two never race on one message.
 *
 * Two kinds of turn are never followed by a server send, so nothing waits:
 * - an Ask response, which has no Agent run;
 * - a run with an approval session, which needs this browser. That is every
 *   run on the user's own computer, and the approval modes in Cloud. The
 *   start route and the server send share `agentRunNeedsApprovalSession`.
 *   The wait stays when the Agent continues by itself, which comes before the
 *   queue, or when the run did not end normally.
 */
export function useServerQueueGrace({
  chatId,
  enabled,
  head,
  turnActive,
  lastRequest,
  activeRunId,
  activeRunHasApprovalSession,
  finishReason,
  continuesByItself,
}: {
  chatId: string;
  enabled: boolean;
  head: QueuedMessage | undefined;
  /** A response is running, whoever started it. */
  turnActive: boolean;
  lastRequest: ChatRequestTurn | null;
  /** The saved chat's current run, with the session saved alongside it. */
  activeRunId: string | undefined;
  activeRunHasApprovalSession: boolean;
  finishReason: string | undefined;
  /** The response that just ended asked for an automatic continuation. */
  continuesByItself: boolean;
}): boolean {
  // The run and its session leave the saved chat together when it ends, so
  // keep what the latest turn was while it is visible.
  const run = activeRunId
    ? `${chatId}:${activeRunId}:${activeRunHasApprovalSession}`
    : undefined;
  const [turn, setTurn] = useState<Turn>({
    active: false,
    chatId,
    kind: "other",
    request: null,
    run: undefined,
  });
  let latest = turn;
  if (lastRequest && lastRequest !== latest.request)
    latest = {
      ...latest,
      chatId: lastRequest.chatId,
      kind: lastRequest.mode === "ask" ? "ask" : "other",
      request: lastRequest,
    };
  if (run !== latest.run)
    latest = {
      ...latest,
      run,
      ...(run && {
        chatId,
        kind: activeRunHasApprovalSession ? "approval_run" : "other",
      }),
    };
  if (turnActive !== latest.active)
    latest = { ...latest, active: turnActive, graceOver: false };
  if (latest !== turn) setTurn(latest);

  const idleSince = useRef(0);
  useEffect(() => {
    if (!turnActive) idleSince.current = Date.now();
  }, [turnActive]);

  const serverNeverSends =
    latest.chatId === chatId &&
    (latest.kind === "ask" ||
      (latest.kind === "approval_run" &&
        finishReason === "stop" &&
        !continuesByItself));
  const waits =
    enabled &&
    !!head?.onServer &&
    !head.files?.some((file) => file.storage === "local-desktop") &&
    !serverNeverSends &&
    !latest.graceOver;

  useEffect(() => {
    if (!waits || turnActive) return;
    const timer = setTimeout(
      () => setTurn((current) => ({ ...current, graceOver: true })),
      Math.max(
        0,
        idleSince.current + SERVER_QUEUE_DISPATCH_GRACE_MS - Date.now(),
      ),
    );
    return () => clearTimeout(timer);
  }, [turnActive, waits]);

  return waits;
}
