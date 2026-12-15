import { AGENT_INTERVAL_MESSAGE, AGENT_CAPACITY_MESSAGE } from "./agent-run";

/**
 * Why a schedule change was refused, as a bounded, content-free code. The
 * Agent tool returns it so its card can show fixed recovery copy, and both
 * the tool and the schedules API record it on rejected `schedule_operation`
 * events. Never derive it from user input.
 */
export const SCHEDULE_REJECTION_REASONS = [
  /** The plan or account has no Schedules. */
  "account_unavailable",
  "plan_check_failed",
  /** Scheduled Agent tasks aren't enabled for this user. */
  "agent_tasks_unavailable",
  /** Retest reminders aren't enabled for this user. */
  "reminders_unavailable",
  /**
   * The chat's run needs approvals or uses the user's own computer, so it
   * can't save an unattended Agent task.
   */
  "requires_cloud_full_access",
  "requires_user_confirmation",
  "agent_interval",
  "agent_capacity",
  "schedule_limit",
  "archived",
  "not_found",
  /** A run is in progress or was started moments ago. */
  "busy",
  /** Input or timing the schedule rules refused. */
  "invalid",
  "other",
] as const;
export type ScheduleRejectionReason =
  (typeof SCHEDULE_REJECTION_REASONS)[number];

const REASONS = new Set<string>(SCHEDULE_REJECTION_REASONS);
export const isScheduleRejectionReason = (
  value: unknown,
): value is ScheduleRejectionReason =>
  typeof value === "string" && REASONS.has(value);

// Convex rejects with these fixed strings (convex/findingReports.ts).
const KNOWN: Record<string, ScheduleRejectionReason> = {
  "Schedule not found.": "not_found",
  "This schedule is archived.": "archived",
  "Edit Agent tasks in Schedules.": "requires_user_confirmation",
  "Review the latest task in Schedules before resuming.":
    "requires_user_confirmation",
  "Schedules are unavailable for this account.": "account_unavailable",
  "Delete an archived schedule to make room for a new one.": "schedule_limit",
  [AGENT_CAPACITY_MESSAGE]: "agent_capacity",
  [AGENT_INTERVAL_MESSAGE]: "agent_interval",
};

/**
 * The reason for a Convex rejection's fixed message. Any other rule the
 * server enforces is input it refused.
 */
export function rejectionReasonForMessage(
  message: string,
): ScheduleRejectionReason {
  if (Object.hasOwn(KNOWN, message)) return KNOWN[message];
  return message.startsWith("Wait ") ? "busy" : "invalid";
}
