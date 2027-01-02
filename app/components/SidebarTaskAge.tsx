"use client";

import { useSyncExternalStore } from "react";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CLOCK_INTERVAL_MS = 30_000;

/** Short enough for a sidebar row: "now", "4m", "2h", "3d", "2w", "5mo", "1y". */
export function formatTaskAge(elapsedMs: number): string {
  if (elapsedMs < MINUTE_MS) return "now";
  if (elapsedMs < HOUR_MS) return `${Math.floor(elapsedMs / MINUTE_MS)}m`;
  if (elapsedMs < DAY_MS) return `${Math.floor(elapsedMs / HOUR_MS)}h`;
  const days = Math.floor(elapsedMs / DAY_MS);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

// One timer for every row; a row re-renders only when its own label changes.
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | undefined;

function subscribeToClock(onTick: () => void) {
  clockListeners.add(onTick);
  clockTimer ??= setInterval(
    () => clockListeners.forEach((listener) => listener()),
    CLOCK_INTERVAL_MS,
  );
  return () => {
    clockListeners.delete(onTick);
    if (clockListeners.size > 0) return;
    clearInterval(clockTimer);
    clockTimer = undefined;
  };
}

const getServerLabel = () => "";

/** "Working", then "Working 6m" once the run is a minute old. */
export function SidebarWorkingTime({ startedAt }: { startedAt?: number }) {
  const label = useSyncExternalStore(
    subscribeToClock,
    () => {
      const elapsedMs = startedAt === undefined ? 0 : Date.now() - startedAt;
      return elapsedMs < MINUTE_MS
        ? "Working"
        : `Working ${formatTaskAge(elapsedMs)}`;
    },
    () => "Working",
  );
  return <span>{label}</span>;
}

export function SidebarTaskAge({ timestamp }: { timestamp: number }) {
  const label = useSyncExternalStore(
    subscribeToClock,
    () => formatTaskAge(Date.now() - timestamp),
    getServerLabel,
  );
  return <time dateTime={new Date(timestamp).toISOString()}>{label}</time>;
}
