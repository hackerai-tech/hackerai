import { differenceInCalendarDays, format, isSameYear } from "date-fns";

export const MESSAGE_TIMESTAMP_PHASES = [
  "days_diff",
  "format_time",
  "format_tooltip",
  "year_compare",
  "format_date",
] as const;
export type MessageTimestampPhase = (typeof MESSAGE_TIMESTAMP_PHASES)[number];

export interface MessageActionTimestamp {
  label: string;
  tooltip: string;
}

const FORMAT_OPTIONS = {
  time: { hour: "numeric", minute: "2-digit" },
  monthDay: { month: "numeric", day: "numeric" },
  monthDayYear: { year: "numeric", month: "numeric", day: "numeric" },
} satisfies Record<string, Intl.DateTimeFormatOptions>;

// UTC lets cached formatters follow system time zone changes. Pass the local
// wall time using the offset at the message date, including daylight saving.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatWith(
  kind: keyof typeof FORMAT_OPTIONS,
  date: Date,
  locale: string | undefined,
) {
  const key = `${locale ?? ""}|${kind}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      ...FORMAT_OPTIONS[kind],
      timeZone: "UTC",
    });
    formatters.set(key, formatter);
  }
  return formatter.format(date.getTime() - date.getTimezoneOffset() * 60_000);
}

/** Valid assistant completion time from generation timing, or undefined. */
export function getAssistantCompletedAt(
  generationStartedAt: number | undefined,
  generationTimeMs: number | undefined,
): number | undefined {
  if (
    typeof generationStartedAt !== "number" ||
    typeof generationTimeMs !== "number" ||
    !Number.isFinite(generationStartedAt) ||
    !Number.isFinite(generationTimeMs) ||
    generationStartedAt <= 0 ||
    generationTimeMs < 0
  ) {
    return undefined;
  }
  const completedAt = generationStartedAt + generationTimeMs;
  return Number.isNaN(new Date(completedAt).getTime())
    ? undefined
    : completedAt;
}

/**
 * Local-calendar label in the browser locale ("2:34 PM", "yesterday at 2:34 PM",
 * "12/4 2:34 PM", "12/4/2025 2:34 PM" in en-US) plus an English detailed
 * tooltip. An optional phase observer never changes the original thrown value.
 */
export function formatMessageActionTimestamp(
  timestamp: number | undefined,
  now: Date = new Date(),
  onFailure?: (phase: MessageTimestampPhase) => void,
  locale?: string,
): MessageActionTimestamp | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return null;
  }

  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  let phase: MessageTimestampPhase = "days_diff";
  try {
    const daysAgo = differenceInCalendarDays(now, date);
    phase = "format_time";
    const time = formatWith("time", date, locale);
    phase = "format_tooltip";
    const tooltip = `${time}, ${format(date, "do MMMM yyyy")}`;

    if (daysAgo <= 0) return { label: time, tooltip };
    if (daysAgo === 1) return { label: `yesterday at ${time}`, tooltip };

    phase = "year_compare";
    const sameYear = isSameYear(date, now);
    phase = "format_date";
    const day = formatWith(
      sameYear ? "monthDay" : "monthDayYear",
      date,
      locale,
    );
    return { label: `${day} ${time}`, tooltip };
  } catch (error) {
    try {
      onFailure?.(phase);
    } catch {
      // Optional attribution cannot replace or suppress the original exception.
    }
    throw error;
  }
}
