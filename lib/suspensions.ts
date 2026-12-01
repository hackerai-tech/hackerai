import "server-only";
import { setTimeout as delay } from "node:timers/promises";

import { api } from "@/convex/_generated/api";
import { ChatSDKError } from "@/lib/errors";
import { getConvexClient } from "@/lib/db/convex-client";
import { getSuspensionMessage } from "@/lib/suspensionMessage";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";

const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;

/** A supplied signal cancels only this read, without altering the shared client. */
export async function getActiveSuspensionForUser(
  userId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  return await getConvexClient(signal).query(
    api.userSuspensions.getActiveByUser,
    {
      serviceKey,
      userId,
    },
  );
}

export async function hasActiveSuspensionForUser(userId: string) {
  const suspension = await getActiveSuspensionForUser(userId);
  return suspension?.status === "active";
}

/** A supplied signal cancels only this read, without altering the shared client. */
export async function getActiveChatAccessBlockForUser(
  userId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  return await getConvexClient(signal).query(
    api.userSuspensions.getActiveChatAccessBlockByUser,
    {
      serviceKey,
      userId,
    },
  );
}

/** Raised only by a history read's own opt-in attempt deadline. */
class HistoryAccessReadDeadlineError extends Error {
  override name = "TimeoutError";
  constructor() {
    super("History access read deadline exceeded");
  }
}

/**
 * One history read on a scoped client whose transport aborts at the caller's
 * signal or this attempt's deadline. The await is bounded even if a stalled
 * transport ignores its signal.
 */
async function readChatAccessBlockWithinDeadline(
  userId: string,
  timeoutMs: number,
  callerSignal?: AbortSignal,
) {
  const deadline = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, deadline.signal])
    : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => deadline.abort(new HistoryAccessReadDeadlineError()),
        timeoutMs,
      );
    });
    return await Promise.race([
      getActiveChatAccessBlockForUser(userId, signal),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Fails closed unless the suspension read succeeds and permits access.
 * Web preflight may retry one native fetch failure before any writes; repeated
 * worker checks retain their single-read budget. Honors a supplied abort signal
 * when the runtime delivers it, without changing platform cancellation settings.
 */
export async function assertUserCanMakeCostIncurringRequest(
  userId: string,
  options?: { retryNetworkFailure?: boolean; signal?: AbortSignal },
) {
  let suspension;
  try {
    suspension = await getActiveSuspensionForUser(userId, options?.signal);
    options?.signal?.throwIfAborted();
  } catch (error) {
    // Only web preflight opts in, once before any writes or task creation.
    // Workers recheck this gate after waits/tools; they must not replenish a
    // retry budget on every check. Never retry an application/auth rejection.
    if (
      !options?.retryNetworkFailure ||
      !(error instanceof TypeError) ||
      error.message !== "fetch failed"
    ) {
      throw error;
    }
    options.signal?.throwIfAborted();
    const fields = {
      user_id: userId,
      reason: "network_fetch_failed",
      retry_limit: 1,
    };
    console.warn(
      JSON.stringify({ event: "suspension_gate_read_retry", ...fields }),
    );
    try {
      await delay(250, undefined, { signal: options.signal });
      options.signal?.throwIfAborted();
      suspension = await getActiveSuspensionForUser(userId, options.signal);
      options.signal?.throwIfAborted();
      console.info(
        JSON.stringify({
          event: "suspension_gate_read_retry_result",
          ...fields,
          outcome: "read_succeeded",
          access: suspension ? "blocked" : "allowed",
        }),
      );
    } catch (retryError) {
      console.warn(
        JSON.stringify({
          event: "suspension_gate_read_retry_result",
          ...fields,
          outcome: options.signal?.aborted ? "canceled" : "exhausted",
        }),
      );
      throw retryError;
    }
  }
  if (!suspension) return;

  throw new ChatSDKError(
    "forbidden:chat",
    getSuspensionMessage(`${suspension.category}:${suspension.source_id}`),
    {
      suspensionCategory: suspension.category,
      suspensionSource: suspension.source,
    },
  );
}

export async function assertUserCanStartBillingTransaction(userId: string) {
  if (!(await hasActiveSuspensionForUser(userId))) return;

  throw new Error(BILLING_ERRORS.accountSuspended);
}

/**
 * Partial-save preflight may retry one failed transport read before any writes.
 * With `attemptTimeoutMs`, each read is bounded and one expired first read uses
 * that same retry; two expired reads fail closed as temporarily unavailable.
 * Callers without it keep the shared client and their existing timing.
 */
export async function assertUserCanAccessChatHistory(
  userId: string,
  options?: {
    retryNetworkFailure?: boolean;
    signal?: AbortSignal;
    attemptTimeoutMs?: number;
  },
) {
  options?.signal?.throwIfAborted();
  const timeoutMs = options?.attemptTimeoutMs;
  const read = () =>
    timeoutMs === undefined
      ? getActiveChatAccessBlockForUser(userId)
      : readChatAccessBlockWithinDeadline(userId, timeoutMs, options?.signal);
  // Only this gate's own deadline, never caller cancellation.
  const isOwnDeadline = (error: unknown) =>
    error instanceof HistoryAccessReadDeadlineError &&
    !options?.signal?.aborted;
  const unavailable = () =>
    new ChatSDKError(
      "offline:database",
      "History access read deadline exceeded",
    );
  let suspension;
  try {
    suspension = await read();
    options?.signal?.throwIfAborted();
  } catch (error) {
    const deadlineExceeded = isOwnDeadline(error);
    if (
      !options?.retryNetworkFailure ||
      !(
        deadlineExceeded ||
        (error instanceof TypeError && error.message === "fetch failed")
      )
    ) {
      throw deadlineExceeded ? unavailable() : error;
    }
    options.signal?.throwIfAborted();
    const fields = {
      user_id: userId,
      reason: deadlineExceeded ? "deadline_exceeded" : "network_fetch_failed",
      retry_limit: 1,
      ...(timeoutMs !== undefined ? { attempt_timeout_ms: timeoutMs } : {}),
    };
    console.warn(
      JSON.stringify({ event: "history_access_gate_read_retry", ...fields }),
    );
    try {
      await delay(250, undefined, { signal: options.signal });
      options.signal?.throwIfAborted();
      suspension = await read();
      options.signal?.throwIfAborted();
      console.info(
        JSON.stringify({
          event: "history_access_gate_read_retry_result",
          ...fields,
          outcome: "read_succeeded",
          access: suspension ? "blocked" : "allowed",
        }),
      );
    } catch (retryError) {
      const retryDeadlineExceeded = isOwnDeadline(retryError);
      console.warn(
        JSON.stringify({
          event: "history_access_gate_read_retry_result",
          ...fields,
          outcome: options.signal?.aborted ? "canceled" : "exhausted",
          ...(retryDeadlineExceeded
            ? { retry_failure: "deadline_exceeded" }
            : {}),
        }),
      );
      throw retryDeadlineExceeded ? unavailable() : retryError;
    }
  }
  if (!suspension) return;

  throw new ChatSDKError(
    "forbidden:chat",
    getSuspensionMessage(`${suspension.category}:${suspension.source_id}`),
    {
      suspensionCategory: suspension.category,
      suspensionSource: suspension.source,
    },
  );
}
