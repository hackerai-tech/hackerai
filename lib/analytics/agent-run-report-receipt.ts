import { createRedisClient } from "@/lib/rate-limit/redis";

/**
 * Which Agent run reports a canceled run's own worker sent, so a fallback after
 * cancellation fills only what is missing. Fields hold "run" (sent by the
 * worker) or "fallback" (claimed by the canceled-run report). Never billing.
 */
export type AgentRunReportField = "terminal" | "cost";

const RECEIPT_TTL_SECONDS = 7 * 24 * 60 * 60;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const key = (runId: string) => `agent_run_report_receipt:v1:${runId}`;

function validRunId(runId: string) {
  if (!RUN_ID.test(runId)) throw new Error("Invalid Agent run ID");
  return runId;
}

/** Record reports after successful delivery. A worker send always wins. */
export async function recordAgentRunReportsSent(
  runId: string,
  fields: readonly AgentRunReportField[],
): Promise<void> {
  if (!fields.length) return;
  const redis = createRedisClient();
  if (!redis) return;
  const receiptKey = key(validRunId(runId));
  await redis.hset(
    receiptKey,
    Object.fromEntries(fields.map((field) => [field, "run"])),
  );
  await redis.expire(receiptKey, RECEIPT_TTL_SECONDS);
}

const RECORD_DEADLINE_MS = 500;

/** Bounded and never throws: worker cleanup must not wait on this receipt. */
export async function recordAgentRunReportsSentBestEffort(
  runId: string,
  fields: readonly AgentRunReportField[],
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      recordAgentRunReportsSent(runId, fields),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RECORD_DEADLINE_MS);
      }),
    ]);
  } catch {
    // A missing receipt lets the fallback resend the same event UUIDs.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claim one missing report for the fallback. A retried fallback reclaims its
 * own field; a report the worker sent is never claimed. Undefined means Redis
 * is not configured, so nothing can be proven missing.
 */
export async function claimAgentRunReportFallback(
  runId: string,
  field: AgentRunReportField,
): Promise<boolean | undefined> {
  const redis = createRedisClient();
  if (!redis) return undefined;
  const receiptKey = key(validRunId(runId));
  if (await redis.hsetnx(receiptKey, field, "fallback")) {
    await redis.expire(receiptKey, RECEIPT_TTL_SECONDS);
    return true;
  }
  return (await redis.hget<string>(receiptKey, field)) === "fallback";
}
