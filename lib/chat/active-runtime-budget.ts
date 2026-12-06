export type ActiveRuntimeBudget = {
  getElapsedTimeMs: () => number;
  /** Read-only; true only while an explicit pause is in effect. */
  isPaused: () => boolean;
  pause: () => void;
  resume: () => void;
  dispose: () => void;
};

export type RuntimeSettlementWatchdog = {
  arm: (runtimeBudgetExceededAt?: number) => void;
  dispose: () => void;
};

export function createRuntimeSettlementWatchdog({
  delayMs,
  onStalled,
}: {
  delayMs: number;
  onStalled: (details: {
    runtimeBudgetExceededAt: number;
    stalledForMs: number;
  }) => void | Promise<void>;
}): RuntimeSettlementWatchdog {
  let armed = false;
  let disposed = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const arm = (runtimeBudgetExceededAt = Date.now()) => {
    if (armed || disposed) return;
    armed = true;
    // The event timestamp stays wall-clock, but the reported duration uses a
    // monotonic clock so host clock adjustments cannot distort it.
    const stalledBeforeArmMs = Math.max(
      0,
      Date.now() - runtimeBudgetExceededAt,
    );
    const armedAt = performance.now();
    timeoutId = setTimeout(() => {
      timeoutId = undefined;
      if (disposed) return;
      try {
        void Promise.resolve(
          onStalled({
            runtimeBudgetExceededAt,
            stalledForMs:
              stalledBeforeArmMs + Math.max(0, performance.now() - armedAt),
          }),
        ).catch(() => {
          // Diagnostic emission must never change task settlement behavior.
        });
      } catch {
        // Diagnostic emission must never change task settlement behavior.
      }
    }, delayMs);
    timeoutId.unref?.();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
  };

  return { arm, dispose };
}

export function createActiveRuntimeBudget({
  maxDurationMs,
  initialElapsedMs = 0,
  onExceeded,
}: {
  maxDurationMs: number;
  initialElapsedMs?: number;
  onExceeded: () => void;
}): ActiveRuntimeBudget {
  let elapsedBeforeSegmentMs = Math.max(0, initialElapsedMs);
  let segmentStartedAt = performance.now();
  let paused = false;
  let disposed = false;
  let exceeded = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const getElapsedTimeMs = () =>
    elapsedBeforeSegmentMs +
    (paused || disposed || exceeded ? 0 : performance.now() - segmentStartedAt);

  const clearTimer = () => {
    if (timeoutId === undefined) return;
    clearTimeout(timeoutId);
    timeoutId = undefined;
  };

  const fire = () => {
    timeoutId = undefined;
    if (disposed || paused || exceeded) return;
    elapsedBeforeSegmentMs = getElapsedTimeMs();
    exceeded = true;
    onExceeded();
  };

  const schedule = () => {
    clearTimer();
    const remainingMs = Math.max(0, maxDurationMs - getElapsedTimeMs());
    timeoutId = setTimeout(fire, remainingMs);
  };

  const pause = () => {
    if (disposed || paused || exceeded) return;
    elapsedBeforeSegmentMs = getElapsedTimeMs();
    paused = true;
    clearTimer();
  };

  const resume = () => {
    if (disposed || !paused || exceeded) return;
    segmentStartedAt = performance.now();
    paused = false;
    schedule();
  };

  const dispose = () => {
    if (disposed) return;
    elapsedBeforeSegmentMs = getElapsedTimeMs();
    disposed = true;
    clearTimer();
  };

  schedule();

  const isPaused = () => paused && !disposed && !exceeded;

  return { getElapsedTimeMs, isPaused, pause, resume, dispose };
}
