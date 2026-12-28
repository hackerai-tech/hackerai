import {
  isScheduleRejectionReason,
  type ScheduleRejectionReason,
} from "./rejections";

/**
 * Deliberately content-free: never pass schedule names, times, time zones,
 * report entries, Finding titles or error text here.
 */
export const SCHEDULE_EVENT = "schedule_operation";

export type ScheduleOperation =
  | "view"
  | "open_report"
  | "open_agent_result"
  /** A chat showed an Agent task the user can activate. */
  | "view_task_card"
  | "save"
  | "pause"
  | "resume"
  | "archive"
  | "delete"
  | "run"
  /** The server tried to start an Agent task's run after recording it. */
  | "agent_start";

/** Why an Agent task's run did not start. Content-free by construction. */
export type AgentStartSkipReason =
  | "not_found"
  | "ineligible"
  /** Available usage cannot cover the estimated input. */
  | "budget_exhausted"
  | "chat_unavailable"
  | "workspace_unavailable";

export interface ScheduleEvent {
  operation: ScheduleOperation;
  outcome: "success" | "rejected" | "failed";
  trigger?: "manual" | "scheduled";
  /** Set for changes the Agent made from chat; page actions omit it. */
  source?: "agent";
  /** Set for the user's own actions on a task card in chat. */
  surface?: "chat";
  created?: boolean;
  cadence?: "once" | "interval" | "weekly";
  run_status?: "completed" | "skipped" | "failed";
  enabled?: boolean;
  schedule_count?: number;
  /** Which kind of schedule; absent on page-level events. */
  kind?: "report" | "retest" | "agent";
  skip_reason?: AgentStartSkipReason;
  /**
   * On a started `agent_start`: the run's id, which its `hackerai-agent_run`
   * and cost events also carry, so scheduled runs' cost and stops can be read.
   */
  trigger_run_id?: string;
  /** On `view`: whether this user can create Agent tasks. */
  agent_enabled?: boolean;
  /** Why the change was refused; recorded only on rejected outcomes. */
  rejection_reason?: ScheduleRejectionReason;
}

export function scheduleEventProperties(event: ScheduleEvent) {
  // Explicit projection prevents accidental extra properties from crossing this boundary.
  return {
    schedule_event_version: 1,
    operation: event.operation,
    outcome: event.outcome,
    ...(event.trigger && { trigger: event.trigger }),
    ...(event.source && { source: event.source }),
    ...(event.surface && { surface: event.surface }),
    ...(event.created !== undefined && { created: event.created }),
    ...(event.cadence && { cadence: event.cadence }),
    ...(event.run_status && { run_status: event.run_status }),
    ...(event.enabled !== undefined && { enabled: event.enabled }),
    ...(event.schedule_count !== undefined && {
      schedule_count: event.schedule_count,
    }),
    ...(event.kind && { kind: event.kind }),
    ...(event.skip_reason && { skip_reason: event.skip_reason }),
    ...(event.trigger_run_id && { trigger_run_id: event.trigger_run_id }),
    ...(event.agent_enabled !== undefined && {
      agent_enabled: event.agent_enabled,
    }),
    // Checked against the fixed list so error text can never pass as a reason.
    ...(event.outcome === "rejected" &&
      isScheduleRejectionReason(event.rejection_reason) && {
        rejection_reason: event.rejection_reason,
      }),
  };
}

/** Maps a schedules API response status to an event outcome. */
export function scheduleOutcome(status: number): ScheduleEvent["outcome"] {
  return status < 400 ? "success" : status < 500 ? "rejected" : "failed";
}
