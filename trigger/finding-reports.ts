import { schedules, logger } from "@trigger.dev/sdk";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { getCurrentAgentEntitlementContext } from "@/lib/db/actions";
import {
  canUseRetestReminders,
  canUseScheduledAgentRuns,
  canUseSchedules,
} from "@/lib/schedules/access";
import { enqueueScheduledAgentRun } from "@/lib/schedules/agent-run-dispatch";
import {
  RETEST_REMINDER_EVENTS,
  RETEST_REMINDERS_TEST_VARIANT,
  retestReminderEventProperties,
} from "@/lib/schedules/retest-reminder";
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
  event: Pick<ScheduleEvent, "outcome" | "run_status" | "kind">,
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

/** A reminder posts only after `canUseRetestReminders`: the test arm. */
function captureReminderPosted(userId: string, postedAt: number) {
  try {
    phLogger.event(RETEST_REMINDER_EVENTS.posted, {
      ...retestReminderEventProperties(RETEST_REMINDERS_TEST_VARIANT, {
        trigger: "scheduled",
        reminder_posted_at: postedAt,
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
    // To test the clock on Preview, add "PREVIEW" on that branch and set its NEXT_PUBLIC_CONVEX_URL in Trigger.
    environments: ["DEVELOPMENT", "STAGING", "PRODUCTION"],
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
            const eligible = row.agent
              ? await canUseScheduledAgentRuns(row.userId, subscription)
              : row.findingId === undefined
                ? canUseSchedules(subscription)
                : await canUseRetestReminders(row.userId, subscription);
            access = eligible ? "eligible" : "ineligible";
          } catch {
            access = "unavailable";
          }
          try {
            const result = await db.mutation(api.findingReports.generate, {
              serviceKey,
              id: row.id,
              userId: row.userId,
              tick: { dueAt: row.dueAt, revision: row.revision, access },
            });
            // A fenced (stale) tick, or a reminder or Agent task deferred
            // because its chat is running, returns null and recorded nothing.
            if (result === null) return;
            if (typeof result === "object" && "agentChatId" in result) {
              // A failed hand-off marks the entry failed and is reported below.
              if (result.agentChatId !== null)
                await enqueueScheduledAgentRun({
                  scheduleId: row.id,
                  userId: row.userId,
                  at: result.at,
                  trigger: "scheduled",
                });
              captureScheduledRun(row.userId, {
                outcome: "success",
                kind: "agent",
                run_status: RUN_STATUS[access],
              });
              return;
            }
            const reminder = typeof result === "object" ? result : null;
            captureScheduledRun(row.userId, {
              kind: reminder ? "retest" : "report",
              outcome: "success",
              // An eligible reminder that did not post lost its finding.
              run_status:
                reminder && !reminder.posted && access === "eligible"
                  ? "skipped"
                  : RUN_STATUS[access],
            });
            if (reminder?.posted)
              captureReminderPosted(row.userId, reminder.at);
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
