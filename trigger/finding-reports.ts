import { schedules, logger } from "@trigger.dev/sdk";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { getCurrentAgentEntitlementContext } from "@/lib/db/actions";
import { canUseSchedules } from "@/lib/schedules/access";
import { phLogger } from "@/lib/posthog/server";
import {
  SCHEDULE_EVENT,
  scheduleEventProperties,
  type ScheduleEvent,
} from "@/lib/schedules/telemetry";

const RUN_STATUS = {
  eligible: "completed",
  ineligible: "skipped",
  unavailable: "failed",
} as const;

function captureScheduledRun(
  userId: string,
  event: Pick<ScheduleEvent, "outcome" | "run_status">,
) {
  try {
    phLogger.event(SCHEDULE_EVENT, {
      ...scheduleEventProperties({
        operation: "run",
        trigger: "scheduled",
        ...event,
      }),
      userId,
    });
  } catch {
    /* best effort */
  }
}

export const dispatchFindingReports = schedules.task({
  id: "dispatch-finding-reports",
  cron: {
    pattern: "* * * * *",
    window: "0m",
    environments: ["DEVELOPMENT", "PREVIEW", "STAGING", "PRODUCTION"],
  },
  maxDuration: 60,
  run: async () => {
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;
    const db = getConvexClient();
    const due = await db.query(api.findingReports.due, { serviceKey });
    const batchSize = 5;
    let failed = 0;
    for (let i = 0; i < due.length; i += batchSize) {
      const outcomes = await Promise.allSettled(
        due.slice(i, i + batchSize).map(async (row) => {
          let access: "eligible" | "ineligible" | "unavailable";
          try {
            const { subscription } =
              await getCurrentAgentEntitlementContext(row);
            access = (await canUseSchedules(row.userId, subscription))
              ? "eligible"
              : "ineligible";
          } catch {
            access = "unavailable";
          }
          try {
            const at = await db.mutation(api.findingReports.generate, {
              serviceKey,
              id: row.id,
              userId: row.userId,
              tick: { dueAt: row.dueAt, revision: row.revision, access },
            });
            // A fenced (stale) tick returns null and generated nothing.
            if (at !== null)
              captureScheduledRun(row.userId, {
                outcome: "success",
                run_status: RUN_STATUS[access],
              });
          } catch (error) {
            captureScheduledRun(row.userId, { outcome: "failed" });
            // Back off this schedule so it cannot occupy a due slot every minute.
            await db.mutation(api.findingReports.deferDue, {
              serviceKey,
              id: row.id,
              dueAt: row.dueAt,
              revision: row.revision,
            });
            throw error;
          }
        }),
      );
      failed += outcomes.filter(
        (outcome) => outcome.status === "rejected",
      ).length;
    }
    if (failed)
      logger.warn("Could not generate all due findings reports", { failed });
    if (due.length) await phLogger.flush();
    return { due: due.length, failed };
  },
});
