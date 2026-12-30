export const SUBAGENT_STATUSES = [
  "queued",
  "running",
  "finalizing",
  "completed",
  "failed",
  "canceled",
  "timed_out",
] as const;

export type SubagentStatus = (typeof SUBAGENT_STATUSES)[number];

export const SUBAGENT_TERMINAL_STATUSES: ReadonlySet<SubagentStatus> = new Set([
  "completed",
  "failed",
  "canceled",
  "timed_out",
]);

export const SUBAGENT_ACTIVE_STATUSES: ReadonlySet<SubagentStatus> = new Set([
  "queued",
  "running",
  "finalizing",
]);
