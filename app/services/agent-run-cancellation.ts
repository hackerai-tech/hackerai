import {
  recordCancellationDelivery,
  recordCancellationResponse,
  type CancellationDeliveryProgress,
  type CancellationDeliveryReceipt,
} from "@/lib/agent-cancellation-response";
import { AGENT_CANCEL_ENDPOINT } from "@/lib/api/agent-endpoints";
import { isSigningOut, onSignOut } from "@/lib/utils/sign-out-intent";

export type AgentRunCancellationResult =
  | { outcome: "canceled" }
  | {
      outcome: "stale_run";
      expectedTriggerRunId: string;
      activeTriggerRunId?: string | null;
    };

// A Stop intent belongs to the run, not the mounted chat. Coalesce duplicate
// clicks and keep retrying across client navigation for this WebView lifetime,
// bounded by MAX_RETRY_WINDOW_MS and aborted on sign-out.
const pending = new Map<
  string,
  {
    delivery: Promise<AgentRunCancellationResult>;
    progress: CancellationDeliveryProgress;
  }
>();
const activeCancellations = new Set<AbortController>();
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_WINDOW_MS = 15 * 60_000;
class CancellationRejected extends Error {}

onSignOut(async () => {
  for (const controller of [...activeCancellations]) {
    controller.abort();
  }
  activeCancellations.clear();
});

function waitToRetry(
  delay: number,
  wakeOnReconnect: boolean,
  deadline: number,
  signal: AbortSignal,
  progress: CancellationDeliveryProgress,
): Promise<"retry" | "aborted" | "expired"> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    const remainingToDeadline = deadline - Date.now();
    if (remainingToDeadline <= 0) {
      resolve("expired");
      return;
    }
    const offline =
      typeof navigator !== "undefined" && navigator.onLine === false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: "retry" | "aborted" | "expired") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(deadlineTimer);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
      }
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onOnline = () => {
      finish(Date.now() >= deadline ? "expired" : "retry");
    };
    const onAbort = () => finish("aborted");

    signal.addEventListener("abort", onAbort, { once: true });

    if (offline && typeof window !== "undefined") {
      progress.phase = "waiting_offline";
      // Wait event-driven for `"online"` instead of polling every 5s while offline.
      window.addEventListener("online", onOnline, { once: true });
      deadlineTimer = setTimeout(() => finish("expired"), remainingToDeadline);
      return;
    }

    progress.phase = "waiting_backoff";
    const waitMs = Math.min(delay, remainingToDeadline);
    timer = setTimeout(
      () => finish(Date.now() >= deadline ? "expired" : "retry"),
      waitMs,
    );
    if (wakeOnReconnect && typeof window !== "undefined") {
      window.addEventListener("online", onOnline, { once: true });
    }
  });
}

type DeliveryState = CancellationDeliveryProgress & {
  rejection?: {
    error: Error;
    end: CancellationDeliveryReceipt["cancellation_delivery_end"];
  };
};

async function deliverCancellation(
  chatId: string,
  runId: string,
  progress: DeliveryState,
  onRetry?: () => void,
): Promise<AgentRunCancellationResult> {
  const signedOut = () => {
    const error = new CancellationRejected(
      "Agent cancellation aborted due to sign-out",
    );
    progress.rejection = { error, end: "sign_out" };
    return error;
  };
  const expired = () => {
    const error = new Error("Agent cancellation retry window exceeded");
    progress.rejection = { error, end: "retry_window_expired" };
    return error;
  };
  if (isSigningOut()) throw signedOut();
  const lifecycleController = new AbortController();
  activeCancellations.add(lifecycleController);
  const deadline = Date.now() + MAX_RETRY_WINDOW_MS;
  let attempt = 0;
  try {
    for (;;) {
      if (lifecycleController.signal.aborted) throw signedOut();
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        if (attempt === 0) onRetry?.();
        attempt += 1;
        const waited = await waitToRetry(
          0,
          true,
          deadline,
          lifecycleController.signal,
          progress,
        );
        if (waited === "aborted") throw signedOut();
        if (waited === "expired") throw expired();
        continue;
      }
      const controller = new AbortController();
      const onLifecycleAbort = () => controller.abort();
      lifecycleController.signal.addEventListener("abort", onLifecycleAbort, {
        once: true,
      });
      let onRaceAbort: (() => void) | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let retryAfter = 0;
      let rateLimited = false;
      let failure: CancellationDeliveryProgress["lastOutcome"] =
        "network_error";
      progress.phase = "in_flight";
      progress.requestCount += 1;
      try {
        // Bound hung requests as well as network rejections. The immutable body
        // and server-side expected-run check make uncertain delivery safe to retry.
        return await Promise.race([
          (async (): Promise<AgentRunCancellationResult> => {
            const response = await fetch(AGENT_CANCEL_ENDPOINT, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chatId, expectedTriggerRunId: runId }),
              signal: controller.signal,
            });
            if (response.status === 409) {
              const payload = await response.json().catch(() => null);
              if (payload?.reason === "stale_run") {
                return {
                  outcome: "stale_run",
                  expectedTriggerRunId: runId,
                  ...(Object.prototype.hasOwnProperty.call(
                    payload,
                    "activeTriggerRunId",
                  )
                    ? {
                        activeTriggerRunId:
                          typeof payload.activeTriggerRunId === "string"
                            ? payload.activeTriggerRunId
                            : null,
                      }
                    : {}),
                };
              }
            }
            if (response.ok) return { outcome: "canceled" };
            const message = `Agent cancellation failed with status ${response.status}`;
            if (
              response.status === 408 ||
              response.status === 429 ||
              response.status >= 500
            ) {
              rateLimited = response.status === 429;
              failure = rateLimited
                ? "http_429"
                : response.status === 408
                  ? "http_408"
                  : "http_5xx";
              const value = response.headers?.get("Retry-After");
              if (value) {
                const seconds = Number(value);
                const delay = Number.isFinite(seconds)
                  ? seconds * 1000
                  : Date.parse(value) - Date.now();
                if (Number.isFinite(delay))
                  retryAfter = Math.max(0, Math.min(delay, 300_000));
              }
              throw new Error(message);
            }
            // Authentication, ownership and malformed requests need user action;
            // never retry them or replace the captured ID with the current run.
            const rejection = new CancellationRejected(message);
            recordCancellationResponse(rejection, response);
            throw rejection;
          })(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              failure = "timeout";
              controller.abort();
              reject(new Error("Agent cancellation request timed out"));
            }, REQUEST_TIMEOUT_MS);
            onRaceAbort = () => reject(signedOut());
            lifecycleController.signal.addEventListener("abort", onRaceAbort, {
              once: true,
            });
          }),
        ]);
      } catch (error) {
        if (error instanceof CancellationRejected) throw error;
        // An aborted request's own failure is not an observed outcome.
        if (lifecycleController.signal.aborted) throw signedOut();
        progress.lastOutcome = failure;
      } finally {
        clearTimeout(timeout);
        lifecycleController.signal.removeEventListener(
          "abort",
          onLifecycleAbort,
        );
        if (onRaceAbort) {
          lifecycleController.signal.removeEventListener("abort", onRaceAbort);
        }
      }
      if (Date.now() >= deadline) throw expired();
      if (attempt === 0) onRetry?.();
      const delay = Math.max(
        retryAfter,
        Math.min(1_000 * 2 ** Math.min(attempt++, 3), 5_000),
      );
      const waited = await waitToRetry(
        delay,
        !rateLimited,
        deadline,
        lifecycleController.signal,
        progress,
      );
      if (waited === "aborted") throw signedOut();
      if (waited === "expired") throw expired();
    }
  } finally {
    activeCancellations.delete(lifecycleController);
  }
}

export function cancelAgentRunWithRetry(
  chatId: string,
  runId: string,
  onRetry?: () => void,
): Promise<AgentRunCancellationResult> {
  const key = JSON.stringify([chatId, runId]);
  const existing = pending.get(key);
  if (existing) {
    existing.progress.coalesced = true;
    return existing.delivery;
  }
  const progress: DeliveryState = {
    phase: "not_started",
    lastOutcome: "none",
    requestCount: 0,
    coalesced: false,
  };
  const delivery = deliverCancellation(
    chatId,
    runId,
    progress,
    onRetry,
  ).finally(() => {
    if (pending.get(key)?.delivery === delivery) pending.delete(key);
    // A caller can still join after rejection until this entry is removed.
    const { rejection } = progress;
    if (rejection)
      recordCancellationDelivery(rejection.error, rejection.end, progress);
  });
  pending.set(key, { delivery, progress });
  return delivery;
}
