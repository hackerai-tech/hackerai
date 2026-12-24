import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { TriggerHealthConfig } from "./config";

export type ProbeResult = {
  status: "healthy" | "failing" | "unknown";
  checkedAt: string;
  error?: string;
};
const TASK_ID = "agent-health-probe";
export const PROBE_TIMEOUT_MS = 40_000;
const POLL_INTERVAL_MS = 2_000;
const runSchema = z.object({
  id: z.string(),
  taskIdentifier: z.literal(TASK_ID),
  status: z.enum([
    "PENDING_VERSION",
    "DELAYED",
    "QUEUED",
    "EXECUTING",
    "REATTEMPTING",
    "FROZEN",
    "COMPLETED",
    "CANCELED",
    "FAILED",
    "CRASHED",
    "INTERRUPTED",
    "SYSTEM_FAILURE",
    "EXPIRED",
    "TIMED_OUT",
  ]),
  output: z.unknown().optional(),
});
const terminalFailures = new Set([
  "CANCELED",
  "FAILED",
  "CRASHED",
  "INTERRUPTED",
  "SYSTEM_FAILURE",
  "EXPIRED",
  "TIMED_OUT",
]);

export type ProbeRequestFailure = {
  probe_request_stage_v1: "dispatch" | "status";
  probe_status_poll_v1?: "first" | "later";
  probe_status_4xx_v1?: "not_found" | "access_denied" | "other";
  probe_failure_kind_v1:
    "fetch" | "http_429" | "http_4xx" | "http_5xx" | "http_other" | "body";
};

function httpFailure(
  status: number,
): ProbeRequestFailure["probe_failure_kind_v1"] {
  if (status === 429) return "http_429";
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500 && status < 600) return "http_5xx";
  return "http_other";
}

export async function runProbe(
  config: TriggerHealthConfig,
  onUnavailable?: (failure: ProbeRequestFailure) => void,
  onFirstStatusNotFound?: () => void,
): Promise<ProbeResult> {
  const checkedAt = new Date().toISOString();
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const nonce = randomUUID();
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
  };
  if (config.branch) headers["x-trigger-branch"] = config.branch;
  let pending: ProbeRequestFailure | undefined;
  let statusPoll: "first" | "later" = "first";
  const request = async (path: string, body?: unknown): Promise<unknown> => {
    pending = {
      probe_request_stage_v1: body ? "dispatch" : "status",
      probe_failure_kind_v1: "fetch",
    };
    const response = await fetch(new URL(path, config.baseURL), {
      method: body ? "POST" : "GET",
      headers,
      signal,
      cache: "no-store",
      redirect: "error",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const { status } = response;
      pending.probe_failure_kind_v1 = httpFailure(status);
      if (
        pending.probe_request_stage_v1 === "status" &&
        pending.probe_failure_kind_v1 === "http_4xx"
      ) {
        pending.probe_status_poll_v1 = statusPoll;
        pending.probe_status_4xx_v1 =
          status === 404
            ? "not_found"
            : status === 401 || status === 403
              ? "access_denied"
              : "other";
        // A just-dispatched run may not be readable yet. Reread it once; every
        // later 404 is reported.
        if (status === 404 && statusPoll === "first") {
          pending = undefined;
          try {
            onFirstStatusNotFound?.();
          } catch {
            // Collector diagnostics cannot change the probe outcome.
          }
          statusPoll = "later";
          await sleep(POLL_INTERVAL_MS, undefined, { signal });
          return request(path);
        }
      }
      throw new Error("probe_api_unavailable");
    }
    pending.probe_failure_kind_v1 = "body";
    const data = await response.json();
    pending = undefined;
    return data;
  };
  try {
    const triggered = z
      .object({ id: z.string().regex(/^run_[a-zA-Z0-9]+$/) })
      .safeParse(
        await request(`/api/v1/tasks/${TASK_ID}/trigger`, {
          payload: { nonce },
          options: { ttl: "1m", idempotencyKey: nonce },
        }),
      );
    if (!triggered.success)
      return { status: "unknown", checkedAt, error: "trigger_probe_invalid" };
    while (!signal.aborted) {
      const parsed = runSchema.safeParse(
        await request(`/api/v3/runs/${triggered.data.id}`),
      );
      if (!parsed.success || parsed.data.id !== triggered.data.id) {
        return { status: "unknown", checkedAt, error: "trigger_probe_invalid" };
      }
      const run = parsed.data;
      if (run.status === "COMPLETED") {
        const output = z
          .object({ nonce: z.literal(nonce) })
          .safeParse(run.output);
        return output.success
          ? { status: "healthy", checkedAt }
          : {
              status: "unknown",
              checkedAt,
              error: "trigger_probe_invalid_output",
            };
      }
      if (terminalFailures.has(run.status)) {
        return { status: "failing", checkedAt, error: "trigger_probe_failed" };
      }
      statusPoll = "later";
      await sleep(POLL_INTERVAL_MS, undefined, { signal });
    }
  } catch {
    // Only request failures have a pending stage. Keep it out of public health data.
    if (!signal.aborted && pending) {
      try {
        onUnavailable?.(pending);
      } catch {
        // Diagnostics cannot change the probe outcome.
      }
    }
  }
  return {
    status: "unknown",
    checkedAt,
    error: signal.aborted
      ? "trigger_probe_timeout"
      : "trigger_probe_unavailable",
  };
}
