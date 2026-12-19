import { logger, runs, task } from "@trigger.dev/sdk";
import PostHogClient from "@/app/posthog";
import { reportCanceledAgentRun } from "@/lib/analytics/agent-canceled-run-report";
import { claimAgentRunReportFallback } from "@/lib/analytics/agent-run-report-receipt";
import { readAgentUsageCheckpoint } from "@/lib/analytics/agent-usage-checkpoint";
import { CANCELED_AGENT_RUN_REPORT_TASK_ID } from "@/lib/api/agent-canceled-run-report-schedule";
import { SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS } from "@/lib/api/trigger-run-retrieve";

const RUN_ID = /^run_[A-Za-z0-9]{1,64}$/;

// Reports a canceled Agent run whose worker could not, such as one canceled
// while suspended in a durable wait. Analytics only; never touches usage.
export const canceledAgentRunReportTask = task({
  id: CANCELED_AGENT_RUN_REPORT_TASK_ID,
  queue: { name: CANCELED_AGENT_RUN_REPORT_TASK_ID, concurrencyLimit: 4 },
  machine: { preset: "micro" },
  maxDuration: 30,
  // Retries cover transient Trigger, Redis or PostHog failures. Claims and
  // event UUIDs make a repeated attempt resend the same records.
  retry: {
    maxAttempts: 3,
    minTimeoutInMs: 10_000,
    maxTimeoutInMs: 30_000,
    factor: 2,
  },
  run: async (payload: { runId: string }) => {
    const { runId } = payload;
    if (typeof runId !== "string" || !RUN_ID.test(runId)) return;
    const run = await runs.retrieve(
      runId,
      SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
    );
    const posthog = PostHogClient();
    try {
      const result = await reportCanceledAgentRun({
        runId,
        run,
        posthog,
        readCheckpoint: readAgentUsageCheckpoint,
        claimReport: claimAgentRunReportFallback,
      });
      logger.info("Canceled Agent run report", {
        event: "agent_canceled_run_report",
        trigger_run_id: runId,
        outcome: result.outcome,
        reports: result.reports,
      });
      // Delivery failure throws, so a retry can resend the claimed records.
      if (result.reports.length) await posthog?.flush();
    } finally {
      await posthog?.shutdown().catch(() => undefined);
    }
  },
});
