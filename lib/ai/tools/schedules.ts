import { tool } from "ai";
import { ConvexError } from "convex/values";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getCurrentAgentEntitlementContext } from "@/lib/db/actions";
import { getConvexClient } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import {
  canAgentUseSchedules,
  canUseScheduledAgentRuns,
} from "@/lib/schedules/access";
import {
  MAX_AGENT_PROMPT_LENGTH,
  SCHEDULED_RUN_CAP_DOLLARS,
  validateAgentPrompt,
  type ScheduledAgentRunTemplate,
} from "@/lib/schedules/agent-run";
import {
  describeTiming,
  MIN_INTERVAL_MINUTES,
  validateSchedule,
  type ScheduleTiming,
} from "@/lib/schedules/recurrence";
import {
  rejectionReasonForMessage,
  type ScheduleRejectionReason,
} from "@/lib/schedules/rejections";
import {
  SCHEDULE_EVENT,
  scheduleEventProperties,
  type ScheduleEvent,
} from "@/lib/schedules/telemetry";
import type { ToolContext } from "@/types";

// The schema lives here, not in the shared tool schemas module, so bundles
// that only need the shared schemas never import schedule runtime code.

export const SCHEDULE_ACTIONS = [
  "list",
  "create",
  "update",
  "pause",
  "resume",
] as const;
export type ScheduleToolAction = (typeof SCHEDULE_ACTIONS)[number];

const manageSchedulesInputSchema = z
  .object({
    action: z
      .enum(SCHEDULE_ACTIONS)
      .describe(
        "list: read the user's schedules and their ids. create: a new schedule. update: change the name or timing of schedule_id. pause / resume: stop or restart schedule_id.",
      ),
    schedule_id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("Required for update, pause and resume. Get it from list."),
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe("Short schedule name. Required for create."),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(MAX_AGENT_PROMPT_LENGTH)
      .optional()
      .describe(
        "Creates a paused Agent task for this chat. Write a self-contained request naming the exact targets. Only the user can activate it, from the card this shows in chat, or edit it in /schedules. Omit for a read-only Findings report.",
      ),
    cadence: z
      .enum(["once", "interval", "weekly"])
      .optional()
      .describe(
        "Required for create; on update, give it only to change the timing, with that cadence's fields. once: one run at run_at. interval: every interval_minutes. weekly: at time on weekdays in timezone.",
      ),
    run_at: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe(
        "For once: ISO 8601 date-time with an explicit UTC offset, e.g. 2026-12-03T09:00:00-06:00.",
      ),
    interval_minutes: z
      .number()
      .int()
      .optional()
      .describe(
        `For interval: minutes between runs, ${MIN_INTERVAL_MINUTES} to 43200 (30 days).`,
      ),
    time: z
      .string()
      .trim()
      .max(5)
      .optional()
      .describe("For weekly: 24-hour local time HH:mm, e.g. 09:00."),
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .max(7)
      .optional()
      .describe("For weekly: days to run, 0 = Sunday through 6 = Saturday."),
    timezone: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe(
        "For weekly: the user's IANA time zone, e.g. America/Chicago. Ask the user when you don't know it.",
      ),
  })
  .strict();
export type ManageSchedulesInput = z.infer<typeof manageSchedulesInputSchema>;

const manageSchedulesTool = {
  description: `Manage the user's schedules. Two kinds:
- Agent task (with prompt): each run sends the prompt to this chat and starts a full, unattended Agent run in the cloud sandbox with Full access. It costs usage like any run and stops at a $${SCHEDULED_RUN_CAP_DOLLARS} per-run cap. Repeats at most every 6 hours; at most 3 can be active. Before creating one, confirm with the user the exact targets, that they are authorized to test them on that schedule, and the timing.
- Findings report (no prompt): periodically posts a read-only summary of the user's saved Findings into its own chat. It runs no Agent work and never contacts targets.
Agent tasks are created paused. Only the user can activate them. Creating one shows the user a card in this chat with the task and an Activate button. Tell them to review it and press Activate; nothing runs until they do. Edits happen in /schedules.
Use it only when the user asks to see, create, change, pause or resume a schedule. Call list first to get schedule ids. The user can also manage schedules at /schedules.`,
  inputSchema: manageSchedulesInputSchema,
};

type Failure = {
  success: false;
  error: "unavailable" | "invalid" | "not_found" | "general";
  /** Set on refusals; absent when the change failed with an error. */
  reason?: ScheduleRejectionReason;
  message: string;
};

const ERROR_FOR: Partial<
  Record<ScheduleRejectionReason, Exclude<Failure["error"], "general">>
> = {
  account_unavailable: "unavailable",
  plan_check_failed: "unavailable",
  agent_tasks_unavailable: "unavailable",
  requires_user_confirmation: "unavailable",
  requires_cloud_full_access: "unavailable",
  not_found: "not_found",
};

/**
 * The timing described by the input, or undefined when no cadence was given.
 * Shape and range checks are left to validateSchedule, which the schedules
 * page uses too, so both surfaces accept exactly the same schedules.
 */
export function timingFromInput(
  input: ManageSchedulesInput,
): ScheduleTiming | undefined {
  switch (input.cadence) {
    case undefined:
      return undefined;
    case "once": {
      // Without an explicit offset the server's zone would silently decide.
      if (!input.run_at || !/(Z|[+-]\d\d:\d\d)$/i.test(input.run_at))
        throw new Error(
          "Give run_at as an ISO 8601 date-time with a UTC offset.",
        );
      return { type: "once", at: Date.parse(input.run_at) };
    }
    case "interval":
      return { type: "interval", minutes: input.interval_minutes ?? NaN };
    case "weekly":
      if (!input.timezone)
        throw new Error("Ask the user for their time zone, then try again.");
      return {
        type: "weekly",
        time: input.time ?? "",
        weekdays: input.weekdays ?? [],
        timezone: input.timezone,
      };
  }
}

type ListedSchedule = {
  id: string;
  name: string;
  prompt?: string;
  timing: ScheduleTiming;
  nextAt: number | null;
  state: "active" | "paused" | "archived";
  runs: { at: number; status: string; newCount: number }[];
};

const iso = (at: number | null | undefined) =>
  typeof at === "number" ? new Date(at).toISOString() : null;

/** Model-facing view of one schedule; timing stays machine-readable. */
const describeSchedule = (row: ListedSchedule) => ({
  schedule_id: row.id,
  name: row.name,
  kind: row.prompt !== undefined ? "agent_task" : "findings_report",
  ...(row.prompt !== undefined && { prompt: row.prompt }),
  state: row.state,
  cadence: describeTiming(row.timing),
  timing: row.timing,
  next_run: iso(row.nextAt),
  last_run: row.runs[0]
    ? {
        at: iso(row.runs[0].at),
        status: row.runs[0].status,
        new_findings: row.runs[0].newCount,
      }
    : null,
});

const OPERATION: Record<
  Exclude<ScheduleToolAction, "list">,
  ScheduleEvent["operation"]
> = { create: "save", update: "save", pause: "pause", resume: "resume" };

export const createManageSchedules = (
  context: ToolContext,
  organizationId?: string,
  /**
   * This run's settings, present only when the run needs nobody's approval
   * (cloud sandbox, Full access): only such a run can create Agent tasks.
   */
  agentRun?: ScheduledAgentRunTemplate,
) =>
  tool({
    ...manageSchedulesTool,
    execute: async (input: ManageSchedulesInput, { abortSignal }) => {
      const { action } = input;
      const owner = {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId: context.userID,
      };
      let outcome: ScheduleEvent["outcome"] = "failed";
      let cadence: ScheduleEvent["cadence"];
      let rejection: ScheduleRejectionReason | undefined;
      const reject = (
        reason: ScheduleRejectionReason,
        message: string,
      ): Failure => {
        outcome = "rejected";
        rejection = reason;
        return {
          success: false,
          error: ERROR_FOR[reason] ?? "invalid",
          reason,
          message,
        };
      };
      try {
        // Re-checked on every call against the current plan, not the tier
        // the run started with, so a downgrade during a long run can't
        // change schedules. Pausing stays available, as on the schedules
        // page.
        const currentPlan = getCurrentAgentEntitlementContext({
          userId: context.userID,
          organizationId,
        }).then(({ subscription }) => subscription);
        const enabled = await canAgentUseSchedules(currentPlan);
        if (!enabled && action !== "pause") {
          if (enabled === null)
            return reject(
              "plan_check_failed",
              "Couldn't verify your plan. Nothing was changed. Try again in a moment.",
            );
          return reject(
            "account_unavailable",
            "Schedules aren't available for this account.",
          );
        }
        abortSignal?.throwIfAborted();
        const db = getConvexClient(abortSignal);
        const list = () =>
          db.query(api.findingReports.list, owner) as Promise<ListedSchedule[]>;
        if (action === "list") {
          const rows = await list();
          outcome = "success";
          return {
            success: true as const,
            action,
            schedules: rows
              .filter((row) => row.state !== "archived")
              .map(describeSchedule),
          };
        }
        if (!input.schedule_id && action !== "create")
          return reject("invalid", "Give the schedule_id from list.");
        // Resolving the id from the owner's list first turns a stale or
        // invented id into not_found instead of a malformed-id error.
        const existing = input.schedule_id
          ? (await list()).find((row) => row.id === input.schedule_id)
          : undefined;
        if (action !== "create" && !existing)
          return reject("not_found", "Schedule not found.");
        let id = existing?.id as Id<"finding_report_schedules"> | undefined;
        const isAgent =
          action === "create"
            ? input.prompt !== undefined
            : existing?.prompt !== undefined;
        if (isAgent && action !== "pause") {
          if (action !== "create")
            return reject(
              "requires_user_confirmation",
              "Only the user can change an Agent task. This chat now shows them its card: they can press Activate there, or edit the task in /schedules.",
            );
          // The run passes no template unless it uses the cloud sandbox with
          // Full access; which setting differs is not known here.
          if (!agentRun)
            return reject(
              "requires_cloud_full_access",
              "Agent tasks run unattended, so they need Agent mode with the cloud sandbox and Full access. Ask the user to switch, then try again.",
            );
          if (
            !(await canUseScheduledAgentRuns(context.userID, await currentPlan))
          )
            return reject(
              "agent_tasks_unavailable",
              "Scheduled Agent tasks are unavailable right now. Try again later or schedule a Findings report (no prompt).",
            );
        }
        if (action === "pause" || action === "resume") {
          await db.mutation(api.findingReports.setState, {
            ...owner,
            id: id!,
            state: action === "pause" ? "paused" : "active",
          });
        } else {
          let definition;
          try {
            const timing = timingFromInput(input) ?? existing?.timing;
            cadence = timing?.type;
            definition = validateSchedule({
              name: input.name ?? existing?.name,
              timing,
            });
            if (input.prompt !== undefined && !isAgent)
              throw new Error(
                "This schedule is a Findings report. Create a new schedule with a prompt instead.",
              );
            if (isAgent) validateAgentPrompt(input.prompt ?? existing?.prompt);
          } catch (error) {
            return reject(
              "invalid",
              error instanceof Error ? error.message : "Check the schedule.",
            );
          }
          id = await db.mutation(api.findingReports.save, {
            ...owner,
            ...definition,
            ...(action === "update" && id && { id }),
            ...(organizationId && { organizationId }),
            ...(isAgent && {
              ...(input.prompt !== undefined && { prompt: input.prompt }),
              agentRun,
              // A new task continues this chat.
              ...(action === "create" && { chatId: context.chatId }),
            }),
          });
        }
        outcome = "success";
        // The change is committed; failing to read it back must not report
        // it as failed and invite a duplicate create. Cancellation still
        // propagates.
        const saved = await list().then(
          (rows) => rows.find((row) => row.id === id),
          (error) => {
            if (abortSignal?.aborted) throw error;
            return undefined;
          },
        );
        return {
          success: true as const,
          action,
          schedule_id: id,
          ...(saved && { schedule: describeSchedule(saved) }),
          ...(isAgent &&
            action === "create" && {
              note: "Saved paused. This chat now shows the user a card with the task. They must review it and press Activate before it can run. Each run posts here and uses their plan's usage.",
            }),
          manage_url: "/schedules",
        };
      } catch (error) {
        if (abortSignal?.aborted) throw error;
        // Convex rejects with fixed, user-facing strings (limits, archived,
        // not found); anything else stays generic.
        if (error instanceof ConvexError && typeof error.data === "string")
          return reject(rejectionReasonForMessage(error.data), error.data);
        return {
          success: false,
          error: "general",
          message: "Schedules could not be updated. Try again later.",
        } satisfies Failure;
      } finally {
        try {
          phLogger.event(SCHEDULE_EVENT, {
            ...scheduleEventProperties({
              operation: action === "list" ? "view" : OPERATION[action],
              outcome,
              source: "agent",
              ...(action === "create" && { created: true }),
              ...(input.prompt !== undefined && { kind: "agent" as const }),
              ...(action === "update" && { created: false }),
              ...(cadence && { cadence }),
              rejection_reason: rejection,
            }),
            userId: context.userID,
          });
        } catch {
          // Observability must never change the tool result.
        }
      }
    },
    toModelOutput: ({ output }: { output: unknown }) => ({
      type: "text" as const,
      value: JSON.stringify(output),
    }),
  });
