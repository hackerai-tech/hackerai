import { tasks } from "@trigger.dev/sdk";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getConvexClient } from "@/lib/db/convex-client";
import type { scheduledAgentRun } from "@/trigger/scheduled-agent-run";
import {
  SCHEDULED_AGENT_RUN_TASK_ID,
  type ScheduledAgentRunPayload,
} from "./agent-run";

/**
 * Hands a recorded Agent task run to the task that starts it. One task per
 * occurrence: the idempotency key turns a repeated hand-off into a no-op. If
 * the hand-off fails, the entry is marked failed so history doesn't show a
 * run that never started.
 */
export async function enqueueScheduledAgentRun(
  payload: ScheduledAgentRunPayload,
): Promise<void> {
  try {
    await tasks.trigger<typeof scheduledAgentRun>(
      SCHEDULED_AGENT_RUN_TASK_ID,
      payload,
      {
        idempotencyKey: `scheduled-agent-run:${payload.scheduleId}:${payload.at}`,
        idempotencyKeyTTL: "1d",
      },
    );
  } catch (error) {
    await getConvexClient()
      .mutation(api.findingReports.settleAgentRun, {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId: payload.userId,
        id: payload.scheduleId as Id<"finding_report_schedules">,
        at: payload.at,
        status: "failed",
      })
      .catch(() => undefined);
    throw error;
  }
}
