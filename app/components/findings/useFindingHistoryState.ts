import { useEffect, useState } from "react";

/** Cadence while an Agent run is recorded running. */
export const RUNNING_POLL_MS = 5_000;
/** Minimum interval between idle focus/visibility refreshes. */
export const IDLE_FOCUS_THROTTLE_MS = 60_000;
/** Retry cadence when the initial read keeps failing before any good snapshot. */
export const INITIAL_RETRY_BACKOFF_MS = 30_000;
/** A failed first read retries once quickly, then backs off. */
export const FIRST_RETRY_MS = 2_000;

type Disabled = { enabled: false };
const DISABLED: Disabled = { enabled: false };

export type FindingHistorySource<T extends { enabled: true }> = {
  /** Resolves `null` when the read fails. */
  load: (findingId: string) => Promise<T | Disabled | null>;
  isRunning: (state: T) => boolean;
  /** Same-tab change signal. One arriving during a read queues a follow-up. */
  subscribe?: (listener: (findingId: string) => void) => () => void;
};

/**
 * Agent check history (retests, hunts) for one finding. `undefined` while
 * loading; a failed first read resolves to disabled, so no rollout-gated
 * action is offered, and retries until a read succeeds. A failed refresh keeps
 * the last good state.
 *
 * Reads never overlap, and the next poll is scheduled only after a read
 * settles: every 5s while an Agent check is running, with no periodic timer
 * when idle. Returning to a visible idle view refreshes on focus/visibility
 * return at most once per minute (immediately while running or on reconnect),
 * so a check started in another tab or device appears without hammering idle
 * endpoints. Hidden tabs and disabled rollouts don't poll. Responses for a
 * previously viewed finding or after unmount are discarded.
 */
export function useFindingHistoryState<T extends { enabled: true }>(
  source: FindingHistorySource<T>,
  findingId: string | undefined,
): T | Disabled | undefined {
  const [loaded, setLoaded] = useState<{
    findingId: string;
    state: T | Disabled;
  } | null>(null);

  useEffect(() => {
    if (!findingId) return;
    let active = true;
    let inFlight = false;
    let readAgain = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let good: T | Disabled | undefined;
    let failures = 0;
    let lastReadAt = 0;

    const hidden = () =>
      document.hidden === true || document.visibilityState === "hidden";
    const isRunning = () =>
      Boolean(good && good.enabled && source.isRunning(good));
    const stopTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };

    const read = async () => {
      inFlight = true;
      stopTimer();
      const next = await source.load(findingId);
      inFlight = false;
      if (!active) return;
      lastReadAt = Date.now();
      if (next) {
        good = next;
        failures = 0;
      } else {
        failures += 1;
      }
      const shown = good ?? DISABLED;
      setLoaded((prev) =>
        prev?.findingId === findingId && prev.state === shown
          ? prev
          : { findingId, state: shown },
      );
      if (readAgain) {
        readAgain = false;
        void read();
      } else {
        schedule();
      }
    };

    // Polls, focus, visibility and reconnects join a read already in flight.
    const refresh = (options?: { throttleIdle?: boolean }) => {
      if (inFlight || hidden() || good?.enabled === false) return;
      if (
        options?.throttleIdle &&
        good?.enabled === true &&
        !source.isRunning(good)
      ) {
        const remaining = IDLE_FOCUS_THROTTLE_MS - (Date.now() - lastReadAt);
        if (remaining > 0) {
          // Defer a throttled visibility/focus return once for the remaining
          // window instead of discarding it, cancelled on hide or cleanup.
          if (!timer) {
            timer = setTimeout(() => {
              timer = undefined;
              refresh();
            }, remaining);
          }
          return;
        }
      }
      void read();
    };

    const schedule = () => {
      if (hidden() || good?.enabled === false) return;
      if (isRunning()) {
        timer = setTimeout(() => refresh(), RUNNING_POLL_MS);
        return;
      }
      if (!good || failures > 0) {
        const delay =
          failures === 1 ? FIRST_RETRY_MS : INITIAL_RETRY_BACKOFF_MS;
        timer = setTimeout(() => refresh(), delay);
      }
    };

    const onFocusOrVisible = () => refresh({ throttleIdle: true });
    const onOnline = () => refresh();
    const onVisibilityChange = () => {
      if (hidden()) stopTimer();
      else onFocusOrVisible();
    };

    void read();
    window.addEventListener("focus", onFocusOrVisible);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unsubscribe = source.subscribe?.((changed) => {
      if (changed !== findingId) return;
      // The in-flight response may predate the change.
      if (inFlight) readAgain = true;
      else void read();
    });
    return () => {
      active = false;
      stopTimer();
      window.removeEventListener("focus", onFocusOrVisible);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribe?.();
    };
  }, [findingId, source]);

  return loaded && loaded.findingId === findingId ? loaded.state : undefined;
}
