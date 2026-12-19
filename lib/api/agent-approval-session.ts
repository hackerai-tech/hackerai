import { waitUntil } from "@vercel/functions";
import { ApiError, runs, sessions } from "@trigger.dev/sdk";
import { AGENT_TOOL_APPROVAL_PROTOCOL_VERSION } from "@/types";
import { scheduleCanceledAgentRunReport } from "@/lib/api/agent-canceled-run-report-schedule";

const DEFAULT_AGENT_APPROVAL_TOKEN_EXPIRATION = "15m";
const IDEMPOTENT_TRIGGER_CLEANUP_STATUSES = new Set([400, 404, 409, 410, 422]);

export const AGENT_APPROVAL_PROTOCOL_VERSION =
  AGENT_TOOL_APPROVAL_PROTOCOL_VERSION;

const normalizeTokenExpiration = (value: string | undefined): string => {
  if (!value) return DEFAULT_AGENT_APPROVAL_TOKEN_EXPIRATION;
  return /^\d+[smhd]$/.test(value)
    ? value
    : DEFAULT_AGENT_APPROVAL_TOKEN_EXPIRATION;
};

export const AGENT_APPROVAL_TOKEN_EXPIRATION = normalizeTokenExpiration(
  process.env.AGENT_APPROVAL_TOKEN_EXPIRATION,
);

const isIdempotentTriggerCleanupError = (error: unknown): boolean =>
  error instanceof ApiError &&
  error.status !== undefined &&
  IDEMPOTENT_TRIGGER_CLEANUP_STATUSES.has(error.status);

/**
 * `onCancelResponse` runs only when Trigger answered the cancel request
 * successfully, not for tolerated errors. It says nothing about the run's
 * state, and a throwing callback cannot change the result.
 *
 * An accepted cancellation also schedules a delayed, best-effort analytics
 * report: a run canceled while suspended never runs onCancel or finally.
 */
export const cancelAgentTriggerRun = async (
  triggerRunId: string | undefined,
  onCancelResponse?: () => void,
): Promise<boolean> => {
  if (!triggerRunId) return false;
  try {
    await runs.cancel(triggerRunId);
  } catch (error) {
    if (!isIdempotentTriggerCleanupError(error)) throw error;
    return true;
  }
  try {
    onCancelResponse?.();
  } catch {
    // Optional diagnostics must not change the cleanup result.
  }
  // Begin immediately. Vercel can keep the enqueue alive after Stop returns.
  // Outside a request (including Trigger workers), drain the bounded enqueue.
  const scheduled = scheduleCanceledAgentRunReport(triggerRunId);
  if (process.env.VERCEL === "1") {
    try {
      waitUntil(scheduled);
      return true;
    } catch {
      // Fall through if no request lifetime is available.
    }
  }
  await scheduled;
  return true;
};

export const closeAgentApprovalSession = async (
  approvalSessionId: string | undefined,
  reason: string,
): Promise<boolean> => {
  if (!approvalSessionId) return false;
  try {
    await sessions.close(approvalSessionId, { reason });
  } catch (error) {
    if (!isIdempotentTriggerCleanupError(error)) throw error;
  }
  return true;
};
