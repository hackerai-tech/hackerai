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
  return await readChatAccessBlock(userId, signal);
}

/**
 * Set only by one opt-in history read's own transport. The SDK reports HTTP
 * 503 as a generic Error, so the status is taken from the raw response.
 */
type ServiceUnavailableMark = { state?: "plain" | "retry_after" };

async function readChatAccessBlock(
  userId: string,
  signal?: AbortSignal,
  mark?: ServiceUnavailableMark,
) {
  signal?.throwIfAborted();
  // With a mark, a caller-scoped client observes this one signed query.
  const client = mark
    ? getConvexClient(signal, ({ status, hasRetryAfter }) => {
        // A server-paced 503 (Retry-After) keeps its existing outcome.
        if (status === 503)
          mark.state = hasRetryAfter ? "retry_after" : "plain";
      })
    : getConvexClient(signal);
  return await client.query(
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
  mark?: ServiceUnavailableMark,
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
      readChatAccessBlock(userId, signal, mark),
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
 * With `retryServiceUnavailable`, a plain HTTP 503 from this read's own
 * transport also uses that one retry. Callers without either option keep the
 * shared client and their existing timing.
 */
export async function assertUserCanAccessChatHistory(
  userId: string,
  options?: {
    retryNetworkFailure?: boolean;
    /** Read-only preflights only; requires `retryNetworkFailure`. */
    retryServiceUnavailable?: boolean;
    signal?: AbortSignal;
    attemptTimeoutMs?: number;
  },
) {
  options?.signal?.throwIfAborted();
  const timeoutMs = options?.attemptTimeoutMs;
  let mark: ServiceUnavailableMark | undefined;
  const read = () => {
    // A fresh mark per attempt: a late first response cannot mark the retry.
    mark =
      options?.retryNetworkFailure && options.retryServiceUnavailable
        ? {}
        : undefined;
    return timeoutMs === undefined
      ? readChatAccessBlock(userId, undefined, mark)
      : readChatAccessBlockWithinDeadline(
          userId,
          timeoutMs,
          options?.signal,
          mark,
        );
  };
  // Only this gate's own deadline, never caller cancellation.
  const isOwnDeadline = (error: unknown) =>
    error instanceof HistoryAccessReadDeadlineError &&
    !options?.signal?.aborted;
  // The SDK's plain Error for the marked 503, not a transport, abort,
  // deadline or typed application error.
  const isServiceUnavailable = (error: unknown) =>
    mark?.state === "plain" &&
    error instanceof Error &&
    error.constructor === Error;
  const serverRequestedBackoff = () => mark?.state === "retry_after";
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
    const serviceUnavailable = !deadlineExceeded && isServiceUnavailable(error);
    if (
      !options?.retryNetworkFailure ||
      serverRequestedBackoff() ||
      !(
        deadlineExceeded ||
        serviceUnavailable ||
        (error instanceof TypeError && error.message === "fetch failed")
      )
    ) {
      throw deadlineExceeded ? unavailable() : error;
    }
    options.signal?.throwIfAborted();
    const fields = {
      user_id: userId,
      reason: deadlineExceeded
        ? "deadline_exceeded"
        : serviceUnavailable
          ? "service_unavailable"
          : "network_fetch_failed",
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
      const retryFailure = retryDeadlineExceeded
        ? "deadline_exceeded"
        : isServiceUnavailable(retryError)
          ? "service_unavailable"
          : undefined;
      console.warn(
        JSON.stringify({
          event: "history_access_gate_read_retry_result",
          ...fields,
          outcome: options.signal?.aborted ? "canceled" : "exhausted",
          ...(retryFailure ? { retry_failure: retryFailure } : {}),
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
