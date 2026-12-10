import { findingFollowupPrompt } from "../findings/followup";
import { escapeMarkdown } from "./report-chat";
import type { ScheduleTiming } from "./recurrence";

/**
 * "Retest this finding later": a schedule with a finding posts a prepared
 * retest request into the finding's source chat. Nothing runs, and nothing
 * reaches the target, until the user sends that request from the chat.
 */
export const RETEST_REMINDERS_FLAG = "finding_retest_reminders_v1";
/** The experiment arm that sees the reminder actions. */
export const RETEST_REMINDERS_TEST_VARIANT = "test";
/** The holdout arm: eligible, counted as exposed, sees no reminder actions. */
export const RETEST_REMINDERS_CONTROL_VARIANT = "control";
/** An eligible user's arm; ineligible users have none and emit nothing. */
export type RetestReminderArm =
  | typeof RETEST_REMINDERS_TEST_VARIANT
  | typeof RETEST_REMINDERS_CONTROL_VARIANT;

export const isRetestReminderArm = (
  variant: unknown,
): variant is RetestReminderArm =>
  variant === RETEST_REMINDERS_TEST_VARIANT ||
  variant === RETEST_REMINDERS_CONTROL_VARIANT;

export const RETEST_REMINDER_PART_TYPE = "data-finding-retest-reminder";

export type RetestReminderPart = {
  type: typeof RETEST_REMINDER_PART_TYPE;
  data: { findingId: string; request: string };
};

export function isRetestReminderPart(
  part: unknown,
): part is RetestReminderPart {
  const candidate = part as Partial<RetestReminderPart> | null;
  return (
    candidate?.type === RETEST_REMINDER_PART_TYPE &&
    typeof candidate.data?.findingId === "string" &&
    typeof candidate.data?.request === "string"
  );
}

/**
 * The reminder message: a note the reader and the model both see, and the
 * existing recorded retest request as a part only the chat UI renders. The
 * finding ID stays in that owner-only part: the note is message text, which
 * a shared link or fork of the chat copies.
 */
export function retestReminderMessage(finding: {
  finding_id: string;
  title: string;
  updated_at: number;
}): {
  text: string;
  parts: [{ type: "text"; text: string }, RetestReminderPart];
} {
  const text = [
    `**Scheduled retest.** It is time to retest ${escapeMarkdown(finding.title)}. Nothing has been sent to the target. Send the prepared request below and Agent retests it with the access you have now.`,
    "[Manage schedules](/schedules)",
  ].join("\n\n");
  return {
    text,
    parts: [
      { type: "text", text },
      {
        type: RETEST_REMINDER_PART_TYPE,
        data: {
          findingId: finding.finding_id,
          request: findingFollowupPrompt(finding, "retest", {
            recordRetest: true,
          }),
        },
      },
    ],
  };
}

export type RetestCadence = "once" | "weekly";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * "Retest in 7 days" is one reminder a week from now. "Retest weekly" repeats
 * on today's weekday at the current time in the viewer's zone, so its first
 * reminder is also a week away. Sending or ignoring a reminder does not move
 * the next one.
 */
export function retestTiming(
  cadence: RetestCadence,
  now: number,
  timezone: string,
): ScheduleTiming {
  if (cadence === "once") return { type: "once", at: now + WEEK_MS };
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return {
    type: "weekly",
    time: `${parts.hour}:${parts.minute}`,
    weekdays: [WEEKDAYS.indexOf(parts.weekday)],
    timezone,
  };
}

/** A schedule name within the 80-character limit, never ending on half an emoji. */
export function retestScheduleName(title: string): string {
  return `Retest: ${title.trim()}`
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trim();
}

/**
 * Deliberately content-free: never pass finding titles, targets, prompts or
 * evidence here. `reminder_posted_at` is the opaque key that joins a posted
 * reminder to the retest it led to.
 */
export const RETEST_REMINDER_EVENTS = {
  /**
   * Exposure, both arms: an eligible user opened a finding's Retests tab,
   * where the test arm gets the reminder actions and control does not.
   */
  exposed: "finding_retest_reminder_exposed",
  /** Test arm only: the reminder actions were actually rendered. */
  shown: "finding_retest_reminder_shown",
  scheduleCreated: "finding_retest_schedule_created",
  posted: "finding_retest_reminder_posted",
  /** Activation: the user sent the prepared request from the chat. */
  sent: "finding_retest_reminder_sent",
} as const;

export interface RetestReminderEvent {
  cadence?: RetestCadence;
  /** Whether the finding already had an active reminder when shown. */
  scheduled?: boolean;
  trigger?: "manual" | "scheduled";
  reminder_posted_at?: number;
}

/**
 * The arm is the user's evaluated variant, never assumed. It is null only
 * for a retest attributed to a reminder after the user left the experiment.
 */
export function retestReminderEventProperties(
  arm: RetestReminderArm | null,
  event: RetestReminderEvent = {},
) {
  // Explicit projection prevents accidental extra properties from crossing this boundary.
  return {
    retest_reminder_event_version: 1,
    ...(arm && { [`$feature/${RETEST_REMINDERS_FLAG}`]: arm }),
    ...(event.cadence && { cadence: event.cadence }),
    ...(event.scheduled !== undefined && { scheduled: event.scheduled }),
    ...(event.trigger && { trigger: event.trigger }),
    ...(event.reminder_posted_at !== undefined && {
      reminder_posted_at: event.reminder_posted_at,
    }),
  };
}

/** Hours from a posted reminder to the retest it led to, for the readout. */
export function hoursSinceReminder(postedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - postedAt) / 3_600_000));
}
