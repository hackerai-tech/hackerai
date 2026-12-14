import type { ScheduleTiming } from "./recurrence";

/**
 * Scheduled Agent runs: a schedule with a prompt starts a normal Agent run in
 * its chat on every occurrence, as if the user had sent the prompt there.
 * Runs are unattended, so they use the cloud sandbox with Full access and
 * carry a per-run spending cap.
 */
export const SCHEDULED_AGENT_RUNS_FLAG = "scheduled_agent_runs_v1";

/** Each run is real Agent work; anything more often than this is a monitor. */
export const MIN_AGENT_INTERVAL_MINUTES = 360;
export const MAX_ACTIVE_AGENT_SCHEDULES = 3;
export const AGENT_CAPACITY_MESSAGE = `You can have ${MAX_ACTIVE_AGENT_SCHEDULES} active Agent tasks. Pause or archive one first.`;
export const MAX_AGENT_PROMPT_LENGTH = 4000;
/** A scheduled run stops at this cost and waits for the user to continue it. */
export const SCHEDULED_RUN_CAP_DOLLARS = 3;

/**
 * Run settings captured when the schedule is saved: the request's placement
 * and the model the user chose. Plan, organization and workspace are read
 * again on every run.
 */
export type ScheduledAgentRunTemplate = {
  model?: string;
  region?: string;
  region_class?: string;
  country?: string;
};

/** Convex rejects undefined fields, so unknown settings are left out. */
export function scheduledRunTemplate(
  fields: Record<keyof ScheduledAgentRunTemplate, string | undefined>,
): ScheduledAgentRunTemplate {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}

export function validateAgentPrompt(prompt: unknown): string {
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (!text) throw new Error("Describe the task for each run.");
  if (text.length > MAX_AGENT_PROMPT_LENGTH)
    throw new Error(
      `Keep the task under ${MAX_AGENT_PROMPT_LENGTH} characters.`,
    );
  return text;
}

export const AGENT_INTERVAL_MESSAGE =
  "An Agent task can repeat at most every 6 hours.";

export function validateAgentTiming(timing: ScheduleTiming): void {
  if (timing.type === "interval" && timing.minutes < MIN_AGENT_INTERVAL_MINUTES)
    throw new Error(AGENT_INTERVAL_MESSAGE);
}

/** Max is the premium model; a scheduled run always uses the plan default. */
export function scheduledRunModel(
  model: string | null | undefined,
): string | undefined {
  return model && model !== "hackerai-max" ? model : undefined;
}

/**
 * The user message a run sends. The note is part of the message so the user
 * sees what the Agent was told, and so the Agent knows nobody is watching.
 */
export function scheduledRunMessage(name: string, prompt: string): string {
  return [
    `Scheduled task: ${name}`,
    prompt,
    "This run was started by a schedule, so nobody may be watching. Work only on the targets and scope already authorized in this conversation or named above, and don't expand to new targets. If the scope is unclear or the work needs my input, stop and say what you need. End with a short summary of what changed since the last run.",
  ].join("\n\n");
}

/** Deterministic, so a retried start saves the same message once. */
export const scheduledRunMessageId = (scheduleId: string, at: number) =>
  `schedule-${scheduleId}-${at}`;

/** The Trigger task that starts a recorded run; see `scheduledAgentRun`. */
export const SCHEDULED_AGENT_RUN_TASK_ID = "scheduled-agent-run";

export type ScheduledAgentRunPayload = {
  scheduleId: string;
  userId: string;
  /** The recorded run this start belongs to. */
  at: number;
  trigger: "manual" | "scheduled";
  /**
   * The starting app's Convex deployment. A Preview branch's worker may
   * default to another one; the clock dispatcher omits it and uses its own.
   */
  convexUrl?: string;
};
