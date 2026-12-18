import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { canceledAgentRunReportTask } from "@/trigger/agent-canceled-run-report";

export const CANCELED_AGENT_RUN_REPORT_TASK_ID = "agent-canceled-run-report";
// A live worker reports from onCancel and finally within seconds. Start later,
// so the fallback reads the receipts it left instead of racing it.
const REPORT_DELAY = "2m";
const SCHEDULE_DEADLINE_MS = 2_000;

/**
 * After Trigger accepted a cancellation, schedule one fallback report for the
 * run. The task checks that it is a canceled, started Agent run and fills only
 * reports its worker did not send. Never blocks or fails the cancellation.
 */
export async function scheduleCanceledAgentRunReport(
  runId: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        const idempotencyKey = await idempotencyKeys.create(
          ["agent-canceled-run-report", runId],
          { scope: "global" },
        );
        await tasks.trigger<typeof canceledAgentRunReportTask>(
          CANCELED_AGENT_RUN_REPORT_TASK_ID,
          { runId },
          {
            delay: REPORT_DELAY,
            ttl: "30m",
            idempotencyKey,
            idempotencyKeyTTL: "1d",
          },
        );
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("deadline")),
          SCHEDULE_DEADLINE_MS,
        );
      }),
    ]);
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "agent_canceled_run_report_schedule_failed",
        trigger_run_id: runId,
        error_name:
          error instanceof Error && error.message === "deadline"
            ? "deadline_exceeded"
            : error instanceof Error
              ? error.name
              : "UnknownError",
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}
