/**
 * Deliberately content-free: never pass schedule names, times, time zones,
 * report entries, Finding titles or error text here.
 */
export const SCHEDULE_EVENT = "schedule_operation";

export type ScheduleOperation =
  | "view"
  | "open_report"
  | "save"
  | "pause"
  | "resume"
  | "archive"
  | "delete"
  | "run";

export interface ScheduleEvent {
  operation: ScheduleOperation;
  outcome: "success" | "rejected" | "failed";
  trigger?: "manual" | "scheduled";
  /** Set for changes the Agent made from chat; page actions omit it. */
  source?: "agent";
  created?: boolean;
  cadence?: "once" | "interval" | "weekly";
  run_status?: "completed" | "skipped" | "failed";
  enabled?: boolean;
  schedule_count?: number;
}

export function scheduleEventProperties(event: ScheduleEvent) {
  // Explicit projection prevents accidental extra properties from crossing this boundary.
  return {
    schedule_event_version: 1,
    operation: event.operation,
    outcome: event.outcome,
    ...(event.trigger && { trigger: event.trigger }),
    ...(event.source && { source: event.source }),
    ...(event.created !== undefined && { created: event.created }),
    ...(event.cadence && { cadence: event.cadence }),
    ...(event.run_status && { run_status: event.run_status }),
    ...(event.enabled !== undefined && { enabled: event.enabled }),
    ...(event.schedule_count !== undefined && {
      schedule_count: event.schedule_count,
    }),
  };
}

/** Maps a schedules API response status to an event outcome. */
export function scheduleOutcome(status: number): ScheduleEvent["outcome"] {
  return status < 400 ? "success" : status < 500 ? "rejected" : "failed";
}
