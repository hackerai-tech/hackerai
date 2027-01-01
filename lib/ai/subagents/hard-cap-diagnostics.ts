/**
 * One content-free snapshot shortly before Trigger's maxDuration kills a
 * subagent run. A run killed at the compute cap never reaches its catch or
 * finally, so without this marker it leaves no typed phase behind.
 *
 * Observation only: it owns one timer, never aborts, awaits, retries or
 * persists anything, and swallows every failure.
 */

import type {
  PtyCloseWaitPhase,
  PtyRecordDrainCounts,
  PtyRecordSaveOutcome,
} from "@/lib/ai/tools/utils/pty-session-manager";

/** Emit this long before the compute cap so the log can export before kill. */
export const SUBAGENT_HARD_CAP_MARKER_LEAD_MS = 60_000;
// Compute time can trail wall time across suspended waits. Re-check instead of
// emitting early; never more than this many times per run.
const MAX_RECHECKS = 32;
const MIN_RECHECK_MS = 1_000;

const RUNTIME_STAGES: ReadonlySet<string> = new Set([
  "authorization",
  "billing_setup",
  "context_resolution",
  "sandbox_acquisition",
  "sandbox_identity_validation",
  "generation",
  "result_validation",
  "evidence_verification",
  "result_finalization",
  "usage_settlement",
  "persistence",
]);

/**
 * Outer awaits of the generation loop in trigger/subagent.ts. Reported only
 * after the active budget fired during an eligible outer wait. Each label is
 * assigned right before its await.
 */
export const SUBAGENT_GENERATION_WAIT_PHASES = [
  "result_recovery",
  "preparing_stream",
  "structured_stream",
  "structured_output",
  "ui_stream",
  "response",
  "response_recovery",
  // execute returned; the UI stream and its remote copy are still closing.
  "stream_drain",
] as const;
export type SubagentGenerationWaitPhase =
  (typeof SUBAGENT_GENERATION_WAIT_PHASES)[number];
const GENERATION_WAIT_PHASES: ReadonlySet<string> = new Set(
  SUBAGENT_GENERATION_WAIT_PHASES,
);

const CLEANUP_STEPS: ReadonlySet<string> = new Set([
  "approval_waits",
  "provider_history",
  "pty_sessions",
  "browser_sessions",
  "analytics_flush",
]);

// A record, so that a wait added to closeAll cannot be forgotten here.
const PTY_CLOSE_WAIT_PHASES: ReadonlySet<string> = new Set(
  Object.keys({
    pending_creations: true,
    session_close: true,
    record_drain: true,
  } satisfies Record<PtyCloseWaitPhase, true>),
);

const PTY_RECORD_SAVE_OUTCOMES: ReadonlySet<string> = new Set(
  Object.keys({
    acknowledged: true,
    unacknowledged: true,
    thrown: true,
  } satisfies Record<PtyRecordSaveOutcome, true>),
);

// Closed label sets shared with the subagent memory checkpoints.
export {
  RUNTIME_STAGES as SUBAGENT_RUNTIME_STAGES,
  CLEANUP_STEPS as SUBAGENT_CLEANUP_STEPS,
};

export type SubagentHardCapState =
  | { lifecyclePhase: "setup" }
  | {
      lifecyclePhase: "runtime" | "cleanup";
      runtimeStage: string;
      generationWaitPhase?: SubagentGenerationWaitPhase;
      resultAccepted: boolean;
      cleanupStep?: string;
      /** Latest wait entered by the cleanup's own closeAll call. */
      ptyCloseWaitPhase?: PtyCloseWaitPhase;
      /** Read only when the snapshot reports that call's record drain. */
      readPtyRecordDrain?: () => PtyRecordDrainCounts;
      activeBudgetFiredAtMs?: number;
      activeBudgetFiredStage?: string;
      activeElapsedMs: number;
      activeBudgetPaused: boolean;
      providerCallInFlight: boolean;
      providerCallCount: number;
      stepCount: number;
      generationAttempt: number;
      triggerSignalAborted: boolean;
      activeAbortAborted: boolean;
    };

type Context = {
  subagent_id: string;
  parent_trigger_run_id: string;
  trigger_run_id: string;
  environment: string;
};

const closed = (value: string | undefined, allowed: ReadonlySet<string>) =>
  value === undefined ? null : allowed.has(value) ? value : "other";

const boundedMs = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;

const boundedCount = (value: number) =>
  Number.isFinite(value)
    ? Math.min(10_000, Math.max(0, Math.trunc(value)))
    : null;

const optionalField = <T extends number | string>(
  name: string,
  value: T | undefined,
  bound: (value: T) => number | string | null,
) => (value === undefined ? {} : { [name]: bound(value) });

/** What the record drain waits for now. A failed read only omits the fields. */
const recordDrainFields = (read: (() => PtyRecordDrainCounts) | undefined) => {
  if (!read) return {};
  try {
    const counts = read();
    return {
      pty_record_checkpoints_pending: boundedCount(counts.pendingCheckpoints),
      pty_record_prunes_pending: boundedCount(counts.pendingPrunes),
      ...optionalField("pty_record_saves_open", counts.openSaves, boundedCount),
      ...optionalField(
        "pty_record_saves_open_with_queued_checkpoint",
        counts.openSavesWithQueuedCheckpoint,
        boundedCount,
      ),
      ...optionalField(
        "pty_record_oldest_open_save_age_ms",
        counts.oldestOpenSaveAgeMs,
        boundedMs,
      ),
      ...optionalField(
        "pty_record_drain_elapsed_ms",
        counts.drainElapsedMs,
        boundedMs,
      ),
      ...optionalField(
        "pty_record_preceding_save_drain_overlap_ms",
        counts.precedingSaveDrainOverlapMs,
        boundedMs,
      ),
      ...optionalField(
        "pty_record_preceding_save_outcome",
        counts.precedingSaveOutcome,
        (outcome) => closed(outcome, PTY_RECORD_SAVE_OUTCOMES),
      ),
    };
  } catch {
    return {};
  }
};

/** Run totals and the latest provider call's pending state at sample time. */
export const subagentGenerationProgress = (
  state: Exclude<SubagentHardCapState, { lifecyclePhase: "setup" }>,
) => ({
  provider_call_in_flight: state.providerCallInFlight === true,
  provider_call_count: boundedCount(state.providerCallCount),
  step_count: boundedCount(state.stepCount),
  generation_attempt: boundedCount(state.generationAttempt),
});

export function createSubagentHardCapMarker({
  context,
  hardCapMs,
  activeBudgetMs,
  startedAtMs,
  readComputeMs,
  readState,
  emit,
}: {
  context: Context;
  hardCapMs: number;
  activeBudgetMs: number;
  startedAtMs: number;
  /** Compute duration for this Trigger attempt, as sampled for maxDuration. */
  readComputeMs: () => number;
  readState: () => SubagentHardCapState;
  emit: (fields: Record<string, unknown>) => void;
}): { dispose: () => void } {
  const markerAtMs = hardCapMs - SUBAGENT_HARD_CAP_MARKER_LEAD_MS;
  let disposed = false;
  let emitted = false;
  let rechecks = 0;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const elapsed = (): { ms: number; source: "trigger_compute" | "wall" } => {
    try {
      const computeMs = readComputeMs();
      if (Number.isFinite(computeMs) && computeMs > 0) {
        return { ms: computeMs, source: "trigger_compute" };
      }
    } catch {
      // Fall back to wall time when the worker cannot provide a sample.
    }
    return { ms: Math.max(0, Date.now() - startedAtMs), source: "wall" };
  };

  const schedule = (delayMs: number) => {
    timeoutId = setTimeout(check, delayMs);
    timeoutId.unref?.();
  };

  const snapshot = (
    elapsedNow: ReturnType<typeof elapsed>,
  ): Record<string, unknown> => {
    const wallElapsedMs = Math.max(0, Date.now() - startedAtMs);
    const base = {
      subagent_id: context.subagent_id,
      parent_trigger_run_id: context.parent_trigger_run_id,
      trigger_run_id: context.trigger_run_id,
      environment: context.environment,
      timestamp: new Date(Date.now()).toISOString(),
      level: "warn",
      event: "subagent_pre_hard_cap_snapshot",
      service: "hackerai-subagent",
      request_id: context.trigger_run_id,
      hard_cap_ms: hardCapMs,
      active_budget_ms: activeBudgetMs,
      lead_ms: SUBAGENT_HARD_CAP_MARKER_LEAD_MS,
      elapsed_source: elapsedNow.source,
      elapsed_ms: boundedMs(elapsedNow.ms),
      wall_elapsed_ms: boundedMs(wallElapsedMs),
      recheck_count: rechecks,
    };
    let state: SubagentHardCapState;
    try {
      state = readState();
    } catch {
      return { ...base, hard_cap_phase: "unknown" };
    }
    if (state.lifecyclePhase === "setup") {
      return {
        ...base,
        hard_cap_phase: "setup_before_budget",
        lifecycle_phase: "setup",
        active_budget_fired: false,
      };
    }
    const firedAtMs = state.activeBudgetFiredAtMs;
    const fired = firedAtMs !== undefined;
    const waitPhase = state.generationWaitPhase;
    // Accepting a result changes failure attribution before the enclosing
    // stream and response finish. Keep both observations for those waits.
    const acceptedResultWait =
      state.runtimeStage === "result_finalization" &&
      state.resultAccepted &&
      (waitPhase === "ui_stream" ||
        waitPhase === "response" ||
        waitPhase === "response_recovery" ||
        waitPhase === "stream_drain");
    const reportWaitPhase =
      fired &&
      state.lifecyclePhase === "runtime" &&
      (state.runtimeStage === "generation" || acceptedResultWait) &&
      typeof waitPhase === "string" &&
      GENERATION_WAIT_PHASES.has(waitPhase);
    // The label outlives its closeAll call, so later steps must not report it.
    const ptyWaitPhase = state.ptyCloseWaitPhase;
    const reportPtyWaitPhase =
      state.lifecyclePhase === "cleanup" &&
      state.cleanupStep === "pty_sessions" &&
      typeof ptyWaitPhase === "string" &&
      PTY_CLOSE_WAIT_PHASES.has(ptyWaitPhase);
    return {
      ...base,
      hard_cap_phase:
        state.lifecyclePhase === "cleanup"
          ? "cleanup"
          : fired
            ? "active_budget_fired"
            : "active_budget_not_fired",
      lifecycle_phase: state.lifecyclePhase,
      runtime_stage: closed(state.runtimeStage, RUNTIME_STAGES),
      ...(reportWaitPhase ? { generation_wait_phase: waitPhase } : {}),
      cleanup_step: closed(state.cleanupStep, CLEANUP_STEPS),
      ...(reportPtyWaitPhase ? { pty_close_wait_phase: ptyWaitPhase } : {}),
      ...(reportPtyWaitPhase && ptyWaitPhase === "record_drain"
        ? recordDrainFields(state.readPtyRecordDrain)
        : {}),
      active_budget_fired: fired,
      active_budget_fired_stage: closed(
        state.activeBudgetFiredStage,
        RUNTIME_STAGES,
      ),
      ms_since_active_budget_fired: fired
        ? boundedMs(Date.now() - firedAtMs)
        : null,
      active_elapsed_ms: boundedMs(state.activeElapsedMs),
      // Approval, slot and auto-review waits pause the active budget.
      active_budget_paused: state.activeBudgetPaused === true,
      ...subagentGenerationProgress(state),
      trigger_signal_aborted: state.triggerSignalAborted === true,
      active_abort_aborted: state.activeAbortAborted === true,
    };
  };

  function check() {
    timeoutId = undefined;
    if (disposed || emitted) return;
    try {
      const elapsedNow = elapsed();
      const remainingMs = markerAtMs - elapsedNow.ms;
      if (remainingMs > 0) {
        // Not near the cap yet. Stop silently rather than emit early.
        if (rechecks >= MAX_RECHECKS) return;
        rechecks += 1;
        schedule(Math.max(MIN_RECHECK_MS, remainingMs));
        return;
      }
      emitted = true;
      emit(snapshot(elapsedNow));
    } catch {
      // Diagnostics must never change task execution or settlement.
    }
  }

  try {
    schedule(Math.max(0, markerAtMs - elapsed().ms));
  } catch {
    // Diagnostics must never change task execution or settlement.
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    },
  };
}
