import {
  differenceInCalendarDays,
  format,
  isSameDay,
  isSameYear,
} from "date-fns";

export const MESSAGE_TIMESTAMP_PHASES = [
  "day_compare",
  "format_time",
  "days_diff",
  "format_yesterday",
  "year_compare",
  "format_date",
] as const;
export type MessageTimestampPhase = (typeof MESSAGE_TIMESTAMP_PHASES)[number];

/** Format local message time while preserving the original error if diagnostics fail. */
export function formatMessageActionTimestamp(
  timestamp: number | undefined,
  now: Date = new Date(),
  onFailure?: (phase: MessageTimestampPhase) => void,
): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return null;
  }

  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  let phase: MessageTimestampPhase = "day_compare";
  try {
    if (isSameDay(date, now)) {
      phase = "format_time";
      return format(date, "h:mm a");
    }

    phase = "days_diff";
    // Calendar-day difference keeps Dec 31 as "Yesterday" on Jan 1.
    if (differenceInCalendarDays(now, date) === 1) {
      phase = "format_yesterday";
      return format(date, "'Yesterday at' h:mm a");
    }

    phase = "year_compare";
    const sameYear = isSameYear(date, now);
    phase = "format_date";
    return format(date, sameYear ? "MMM d, h:mm a" : "MMM d, yyyy, h:mm a");
  } catch (error) {
    try {
      onFailure?.(phase);
    } catch {
      // Optional attribution cannot replace or suppress the original exception.
    }
    throw error;
  }
}
