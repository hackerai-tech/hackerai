import { createActiveRuntimeBudget } from "@/lib/chat/active-runtime-budget";
import type { ProviderModelHistoryEntry } from "@/lib/ai/provider-model-history";
import { createCommandSessionHandle } from "@/lib/ai/tools/utils/command-session-handle";
import {
  PtySessionManager,
  type PtyCloseWaitPhase,
  type PtyRecordDrainCounts,
} from "@/lib/ai/tools/utils/pty-session-manager";
import {
  createSubagentHardCapMarker,
  SUBAGENT_HARD_CAP_MARKER_LEAD_MS,
  type SubagentGenerationWaitPhase,
  type SubagentHardCapState,
} from "../hard-cap-diagnostics";
import { createSubagentProviderHistory } from "../provider-history";

const HARD_CAP_MS = 17 * 60 * 1_000;
const ACTIVE_BUDGET_MS = 15 * 60 * 1_000;
const MARKER_AT_MS = HARD_CAP_MS - SUBAGENT_HARD_CAP_MARKER_LEAD_MS;
const context = {
  subagent_id: "child-1",
  parent_trigger_run_id: "parent-1",
  trigger_run_id: "run-1",
  environment: "PRODUCTION",
};

/**
 * Mirrors trigger/subagent.ts: the real budget records when it fired and the
 * stage it interrupted; the real provider history reports an in-flight call.
 * Trigger compute is modeled as wall time unless a test overrides it.
 */
function startSyntheticRun(options: { computeMs?: () => number } = {}) {
  const startedAt = Date.now();
  const emit = jest.fn();
  const abort = new AbortController();
  let runtimeStage = "generation";
  let firedAt: number | undefined;
  let firedStage: string | undefined;
  let lifecycle: "runtime" | "cleanup" = "runtime";
  let waitPhase: SubagentGenerationWaitPhase | undefined;
  let resultAccepted = false;
  let cleanupStep: string | undefined;
  let ptyCloseWaitPhase: PtyCloseWaitPhase | undefined;
  let readPtyRecordDrain: (() => PtyRecordDrainCounts) | undefined;
  const budget = createActiveRuntimeBudget({
    maxDurationMs: ACTIVE_BUDGET_MS,
    onExceeded: () => {
      firedAt = Date.now();
      firedStage = runtimeStage;
      abort.abort();
    },
  });
  const providerHistory = createSubagentProviderHistory(
    { ...context, user_id: "user-1" },
    () => undefined,
  );
  let readState: () => SubagentHardCapState = () => ({
    lifecyclePhase: "setup",
  });
  const marker = createSubagentHardCapMarker({
    context,
    hardCapMs: HARD_CAP_MS,
    activeBudgetMs: ACTIVE_BUDGET_MS,
    startedAtMs: startedAt,
    readComputeMs: options.computeMs ?? (() => Date.now() - startedAt),
    readState: () => readState(),
    emit,
  });
  const enterRuntime = () => {
    readState = () => {
      const provider = providerHistory.inFlightSnapshot();
      return {
        lifecyclePhase: lifecycle,
        runtimeStage,
        generationWaitPhase: waitPhase,
        resultAccepted,
        cleanupStep,
        ptyCloseWaitPhase,
        readPtyRecordDrain,
        activeBudgetFiredAtMs: firedAt,
        activeBudgetFiredStage: firedStage,
        activeElapsedMs: budget.getElapsedTimeMs(),
        activeBudgetPaused: budget.isPaused(),
        providerCallInFlight: provider.lastCallPending,
        providerCallCount: provider.callCount,
        stepCount: 3,
        generationAttempt: 1,
        triggerSignalAborted: false,
        activeAbortAborted: abort.signal.aborted,
      };
    };
  };
  const startProviderCall = () => {
    const entry: ProviderModelHistoryEntry = {
      timestamp: new Date().toISOString(),
      generation_step: 4,
      configured: "configured-model",
      outcome: "pending",
    };
    providerHistory.record(entry, 1);
    return entry;
  };
  return {
    emit,
    budget,
    marker,
    enterRuntime,
    startProviderCall,
    setStage: (stage: string) => {
      runtimeStage = stage;
    },
    setWaitPhase: (phase: SubagentGenerationWaitPhase | undefined) => {
      waitPhase = phase;
    },
    acceptResult: () => {
      resultAccepted = true;
      runtimeStage = "result_finalization";
    },
    enterCleanup: (step?: string) => {
      lifecycle = "cleanup";
      cleanupStep = step;
    },
    setCleanupStep: (step: string) => {
      cleanupStep = step;
    },
    setPtyCloseWaitPhase: (
      phase: PtyCloseWaitPhase,
      readRecordDrain?: () => PtyRecordDrainCounts,
    ) => {
      ptyCloseWaitPhase = phase;
      readPtyRecordDrain = readRecordDrain;
    },
  };
}

describe("createSubagentHardCapMarker", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("emits one closed snapshot when the active budget fired but the run stalls", () => {
    const run = startSyntheticRun();
    run.enterRuntime();
    run.startProviderCall();

    run.setWaitPhase("response");
    jest.advanceTimersByTime(ACTIVE_BUDGET_MS);
    // A wait label left over from generation must not describe finalization.
    run.setStage("result_finalization");
    jest.advanceTimersByTime(MARKER_AT_MS - ACTIVE_BUDGET_MS - 1);
    expect(run.emit).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(run.emit).toHaveBeenCalledTimes(1);
    const fields = run.emit.mock.calls[0][0];
    expect(fields).toEqual({
      ...context,
      timestamp: "2026-12-01T12:16:00.000Z",
      level: "warn",
      event: "subagent_pre_hard_cap_snapshot",
      service: "hackerai-subagent",
      request_id: "run-1",
      hard_cap_ms: HARD_CAP_MS,
      active_budget_ms: ACTIVE_BUDGET_MS,
      lead_ms: SUBAGENT_HARD_CAP_MARKER_LEAD_MS,
      elapsed_source: "trigger_compute",
      elapsed_ms: MARKER_AT_MS,
      wall_elapsed_ms: MARKER_AT_MS,
      recheck_count: 0,
      hard_cap_phase: "active_budget_fired",
      lifecycle_phase: "runtime",
      runtime_stage: "result_finalization",
      cleanup_step: null,
      active_budget_fired: true,
      active_budget_fired_stage: "generation",
      ms_since_active_budget_fired: MARKER_AT_MS - ACTIVE_BUDGET_MS,
      active_elapsed_ms: ACTIVE_BUDGET_MS,
      active_budget_paused: false,
      provider_call_in_flight: true,
      provider_call_count: 1,
      step_count: 3,
      generation_attempt: 1,
      trigger_signal_aborted: false,
      active_abort_aborted: true,
    });
    expect(JSON.stringify(fields)).not.toMatch(/user|configured-model/);

    jest.advanceTimersByTime(HARD_CAP_MS);
    expect(run.emit).toHaveBeenCalledTimes(1);
  });

  it("names the outer generation wait a run is stuck in after its budget fired", () => {
    // Shape of the first #2633 snapshot: local abort, no provider call pending.
    const run = startSyntheticRun();
    run.enterRuntime();
    run.setWaitPhase("ui_stream");

    jest.advanceTimersByTime(MARKER_AT_MS);
    expect(run.emit).toHaveBeenCalledTimes(1);
    expect(run.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "active_budget_fired",
      lifecycle_phase: "runtime",
      runtime_stage: "generation",
      generation_wait_phase: "ui_stream",
      active_abort_aborted: true,
      provider_call_in_flight: false,
    });
  });

  it.each([
    "ui_stream",
    "response",
    "response_recovery",
    "stream_drain",
  ] as const)("reports a pending %s wait after accepting a result", (phase) => {
    const run = startSyntheticRun();
    run.enterRuntime();
    run.setWaitPhase(phase);
    run.acceptResult();

    jest.advanceTimersByTime(MARKER_AT_MS);
    expect(run.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "active_budget_fired",
      active_budget_fired_stage: "result_finalization",
      runtime_stage: "result_finalization",
      generation_wait_phase: phase,
    });
  });

  it.each([undefined, "structured_output"] as const)(
    "omits the wait during finalization with an accepted result and label %s",
    (phase) => {
      const run = startSyntheticRun();
      run.enterRuntime();
      run.acceptResult();
      run.setWaitPhase(phase);

      jest.advanceTimersByTime(MARKER_AT_MS);
      expect(run.emit.mock.calls[0][0]).toMatchObject({
        runtime_stage: "result_finalization",
      });
      expect(run.emit.mock.calls[0][0]).not.toHaveProperty(
        "generation_wait_phase",
      );
    },
  );

  it("omits the generation wait outside a fired generation stage or when unrecognized", () => {
    const notFired = startSyntheticRun();
    notFired.enterRuntime();
    notFired.setWaitPhase("ui_stream");
    jest.advanceTimersByTime(60_000);
    notFired.budget.pause();
    jest.advanceTimersByTime(MARKER_AT_MS - 60_000);
    expect(notFired.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "active_budget_not_fired",
      runtime_stage: "generation",
    });
    expect(notFired.emit.mock.calls[0][0]).not.toHaveProperty(
      "generation_wait_phase",
    );

    const cleanup = startSyntheticRun();
    cleanup.enterRuntime();
    cleanup.setWaitPhase("stream_drain");
    jest.advanceTimersByTime(ACTIVE_BUDGET_MS);
    cleanup.enterCleanup();
    jest.advanceTimersByTime(MARKER_AT_MS - ACTIVE_BUDGET_MS);
    expect(cleanup.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "cleanup",
      runtime_stage: "generation",
    });
    expect(cleanup.emit.mock.calls[0][0]).not.toHaveProperty(
      "generation_wait_phase",
    );

    const unrecognized = startSyntheticRun();
    unrecognized.enterRuntime();
    unrecognized.setWaitPhase(
      "private-operation-label" as SubagentGenerationWaitPhase,
    );
    jest.advanceTimersByTime(MARKER_AT_MS);
    const fields = unrecognized.emit.mock.calls[0][0];
    expect(fields).toMatchObject({
      hard_cap_phase: "active_budget_fired",
      runtime_stage: "generation",
    });
    expect(fields).not.toHaveProperty("generation_wait_phase");
    expect(JSON.stringify(fields)).not.toContain("private-operation-label");
  });

  it("reports the closeAll wait that a real blocked terminal shutdown is in", async () => {
    const run = startSyntheticRun();
    run.enterRuntime();
    await jest.advanceTimersByTimeAsync(ACTIVE_BUDGET_MS);

    const manager = new PtySessionManager();
    let releaseKill!: () => void;
    const handle = createCommandSessionHandle({
      kill: async () => {
        await new Promise<void>((resolve) => {
          releaseKill = resolve;
        });
        handle.resolveExit(130);
        return true;
      },
    });
    await manager.create("child-1", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "private-command",
    });
    run.enterCleanup("pty_sessions");
    const shutdown = manager.closeAll("child-1", {
      onWait: run.setPtyCloseWaitPhase,
    });
    await jest.advanceTimersByTimeAsync(MARKER_AT_MS - ACTIVE_BUDGET_MS);

    expect(run.emit).toHaveBeenCalledTimes(1);
    const fields = run.emit.mock.calls[0][0];
    expect(fields).toMatchObject({
      hard_cap_phase: "cleanup",
      cleanup_step: "pty_sessions",
      pty_close_wait_phase: "session_close",
    });
    expect(JSON.stringify(fields)).not.toContain("private-command");

    releaseKill();
    await jest.advanceTimersByTimeAsync(0);
    await shutdown;
  });

  it("reports the record work still open at the snapshot, not at the start of the drain", async () => {
    const run = startSyntheticRun();
    run.enterRuntime();
    await jest.advanceTimersByTimeAsync(ACTIVE_BUDGET_MS);

    const manager = new PtySessionManager();
    const releaseSaves: Array<() => void> = [];
    const releasePrunes: Array<() => void> = [];
    for (let i = 0; i < 2; i++) {
      const handle = createCommandSessionHandle({ kill: async () => true });
      const session = await manager.create("child-1", {
        createHandle: async () => handle,
        cols: 120,
        rows: 30,
        kind: "command",
        sandboxIdentity: "e2b",
        originalCommand: "private-command",
        executionRecord: {
          sandboxInstance: "private-sandbox",
          artifactPaths: [],
          save: async () => {
            await new Promise<void>((resolve) => releaseSaves.push(resolve));
            return "/private/record.json";
          },
          prune: () =>
            new Promise<void>((resolve) => releasePrunes.push(resolve)),
        },
      });
      handle.resolveExit(0);
      await manager.forget("child-1", session.sessionId, {
        waitForRecord: false,
      });
    }
    run.enterCleanup("pty_sessions");
    let closed = false;
    const shutdown = manager
      .closeAll("child-1", { onWait: run.setPtyCloseWaitPhase })
      .then(() => {
        closed = true;
      });
    await jest.advanceTimersByTimeAsync(30_000);
    for (const release of releaseSaves) release();
    releasePrunes[0]();
    await jest.advanceTimersByTimeAsync(
      MARKER_AT_MS - ACTIVE_BUDGET_MS - 30_000,
    );

    expect(closed).toBe(false);
    expect(run.emit).toHaveBeenCalledTimes(1);
    const fields = run.emit.mock.calls[0][0];
    expect(fields).toMatchObject({
      hard_cap_phase: "cleanup",
      cleanup_step: "pty_sessions",
      pty_close_wait_phase: "record_drain",
      pty_record_checkpoints_pending: 0,
      pty_record_prunes_pending: 1,
      pty_record_saves_open: 0,
      pty_record_saves_open_with_queued_checkpoint: 0,
      pty_record_drain_elapsed_ms: MARKER_AT_MS - ACTIVE_BUDGET_MS,
    });
    expect(fields).not.toHaveProperty("pty_record_oldest_open_save_age_ms");
    // Both saves settled during this drain, but none is open behind them.
    expect(JSON.stringify(fields)).not.toContain("pty_record_preceding_save");
    expect(JSON.stringify(fields)).not.toContain("private");

    releasePrunes[1]();
    await shutdown;
  });

  it("reports a final save that opened during the drain, after the save it was queued behind", async () => {
    const run = startSyntheticRun();
    run.enterRuntime();
    await jest.advanceTimersByTimeAsync(ACTIVE_BUDGET_MS);

    const manager = new PtySessionManager();
    const releaseSaves: Array<() => void> = [];
    const handle = createCommandSessionHandle({
      kill: async () => {
        handle.resolveExit(130);
        return true;
      },
    });
    const session = await manager.create("child-1", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "private-command",
      executionRecord: {
        sandboxInstance: "private-sandbox",
        artifactPaths: [],
        save: async () => {
          await new Promise<void>((resolve) => releaseSaves.push(resolve));
          return "/private/record.json";
        },
        prune: async () => {},
        checkpointOnStart: false,
      },
    });
    void manager.checkpoint(session);
    run.enterCleanup("pty_sessions");
    const shutdown = manager.closeAll("child-1", {
      onWait: run.setPtyCloseWaitPhase,
    });
    await jest.advanceTimersByTimeAsync(40_000);
    releaseSaves[0]();
    await jest.advanceTimersByTimeAsync(
      MARKER_AT_MS - ACTIVE_BUDGET_MS - 40_000,
    );

    expect(run.emit).toHaveBeenCalledTimes(1);
    const fields = run.emit.mock.calls[0][0];
    expect(fields).toMatchObject({
      pty_close_wait_phase: "record_drain",
      pty_record_checkpoints_pending: 1,
      pty_record_prunes_pending: 0,
      pty_record_saves_open: 1,
      pty_record_saves_open_with_queued_checkpoint: 0,
      pty_record_oldest_open_save_age_ms: 20_000,
      // The drain began after the 2 s that closing the session waits.
      pty_record_drain_elapsed_ms: 58_000,
      pty_record_preceding_save_drain_overlap_ms: 38_000,
      pty_record_preceding_save_outcome: "acknowledged",
    });
    expect(JSON.stringify(fields)).not.toContain("private");

    releaseSaves[1]();
    await shutdown;
  });

  it("bounds the record work counts and keeps the snapshot when they cannot be read", () => {
    const snapshotWith = (read: () => PtyRecordDrainCounts) => {
      const run = startSyntheticRun();
      run.enterRuntime();
      run.enterCleanup("pty_sessions");
      run.setPtyCloseWaitPhase("record_drain", read);
      jest.advanceTimersByTime(MARKER_AT_MS);
      expect(run.emit).toHaveBeenCalledTimes(1);
      return run.emit.mock.calls[0][0];
    };

    const bounded = snapshotWith(() => ({
      pendingCheckpoints: 1e9,
      pendingPrunes: -1,
      openSaves: 1e9,
      openSavesWithQueuedCheckpoint: -1,
      oldestOpenSaveAgeMs: 1_234.6,
      drainElapsedMs: Infinity,
      precedingSaveDrainOverlapMs: -0.6,
      precedingSaveOutcome:
        "private detail" as PtyRecordDrainCounts["precedingSaveOutcome"],
    }));
    expect(bounded).toMatchObject({
      pty_record_checkpoints_pending: 10_000,
      pty_record_prunes_pending: 0,
      pty_record_saves_open: 10_000,
      pty_record_saves_open_with_queued_checkpoint: 0,
      pty_record_oldest_open_save_age_ms: 1_235,
      pty_record_drain_elapsed_ms: null,
      pty_record_preceding_save_drain_overlap_ms: 0,
      pty_record_preceding_save_outcome: "other",
    });
    expect(JSON.stringify(bounded)).not.toContain("private");

    const unreadable = snapshotWith(() => {
      throw new Error("private detail");
    });
    expect(unreadable).toMatchObject({
      hard_cap_phase: "cleanup",
      cleanup_step: "pty_sessions",
      pty_close_wait_phase: "record_drain",
      active_budget_fired: true,
    });
    expect(JSON.stringify(unreadable)).not.toContain("pty_record_");
    expect(JSON.stringify(unreadable)).not.toContain("private");
  });

  it.each([
    ["cleanup", "pty_sessions", "session_close"],
    ["cleanup", "browser_sessions", "record_drain"],
    ["runtime", "pty_sessions", "record_drain"],
  ] as const)(
    "does not read record work during %s / %s / %s",
    (lifecycle, step, phase) => {
      const run = startSyntheticRun();
      run.enterRuntime();
      if (lifecycle === "cleanup") run.enterCleanup(step);
      else run.setCleanupStep(step);
      const read = jest.fn(() => ({ pendingCheckpoints: 1, pendingPrunes: 1 }));
      run.setPtyCloseWaitPhase(phase, read);

      jest.advanceTimersByTime(MARKER_AT_MS);
      const fields = run.emit.mock.calls[0][0];
      expect(fields).toMatchObject({ cleanup_step: step });
      expect(JSON.stringify(fields)).not.toContain("pty_record_");
      expect(read).not.toHaveBeenCalled();
    },
  );

  it.each([
    // The label stays set after closeAll returns; it must not look current.
    ["a later cleanup step", "cleanup", "browser_sessions", "record_drain"],
    ["the runtime phase", "runtime", "pty_sessions", "record_drain"],
    ["an unrecognized value", "cleanup", "pty_sessions", "private-label"],
    ["a close that named no wait", "cleanup", "pty_sessions", undefined],
  ] as const)(
    "omits the terminal close wait for %s",
    (_when, lifecycle, step, phase) => {
      const run = startSyntheticRun();
      run.enterRuntime();
      if (lifecycle === "cleanup") run.enterCleanup(step);
      else run.setCleanupStep(step);
      if (phase) run.setPtyCloseWaitPhase(phase as PtyCloseWaitPhase);

      jest.advanceTimersByTime(MARKER_AT_MS);
      const fields = run.emit.mock.calls[0][0];
      expect(fields).toMatchObject({
        lifecycle_phase: lifecycle,
        cleanup_step: step,
      });
      expect(fields).not.toHaveProperty("pty_close_wait_phase");
      expect(JSON.stringify(fields)).not.toContain("private-label");
    },
  );

  it("does not emit for a run that settles normally after its budget fires", () => {
    const run = startSyntheticRun();
    run.enterRuntime();
    jest.advanceTimersByTime(ACTIVE_BUDGET_MS + 30_000);
    run.enterCleanup();
    run.marker.dispose();

    jest.advanceTimersByTime(HARD_CAP_MS);
    expect(run.emit).not.toHaveBeenCalled();
  });

  it("separates a paused, never-fired budget from setup and cleanup", () => {
    const paused = startSyntheticRun();
    paused.enterRuntime();
    const entry = paused.startProviderCall();
    entry.outcome = "completed";
    jest.advanceTimersByTime(60_000);
    paused.budget.pause();
    jest.advanceTimersByTime(MARKER_AT_MS - 60_000);
    expect(paused.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "active_budget_not_fired",
      active_budget_fired: false,
      active_budget_fired_stage: null,
      ms_since_active_budget_fired: null,
      active_elapsed_ms: 60_000,
      active_budget_paused: true,
      provider_call_in_flight: false,
    });

    const setup = startSyntheticRun();
    jest.advanceTimersByTime(MARKER_AT_MS);
    expect(setup.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "setup_before_budget",
      lifecycle_phase: "setup",
      active_budget_fired: false,
    });
    expect(setup.emit.mock.calls[0][0]).not.toHaveProperty("runtime_stage");

    const cleanup = startSyntheticRun();
    cleanup.enterRuntime();
    jest.advanceTimersByTime(ACTIVE_BUDGET_MS);
    cleanup.enterCleanup();
    cleanup.setStage("an unexpected free-form value");
    jest.advanceTimersByTime(MARKER_AT_MS - ACTIVE_BUDGET_MS);
    expect(cleanup.emit.mock.calls[0][0]).toMatchObject({
      hard_cap_phase: "cleanup",
      lifecycle_phase: "cleanup",
      active_budget_fired: true,
      runtime_stage: "other",
    });
  });

  it("re-checks Trigger compute instead of emitting early when it trails wall time", () => {
    let computeMs = 0;
    const run = startSyntheticRun({ computeMs: () => computeMs });
    run.enterRuntime();

    computeMs = 10 * 60 * 1_000;
    jest.advanceTimersByTime(MARKER_AT_MS);
    expect(run.emit).not.toHaveBeenCalled();

    computeMs = MARKER_AT_MS - 1;
    jest.advanceTimersByTime(MARKER_AT_MS - 10 * 60 * 1_000);
    expect(run.emit).not.toHaveBeenCalled();

    computeMs = MARKER_AT_MS;
    jest.advanceTimersByTime(1_000);
    expect(run.emit).toHaveBeenCalledTimes(1);
    expect(run.emit.mock.calls[0][0]).toMatchObject({
      elapsed_source: "trigger_compute",
      elapsed_ms: MARKER_AT_MS,
      recheck_count: 2,
    });
  });

  it("falls back to wall time and swallows state and emit failures", () => {
    const startedAt = Date.now();
    const readState = jest.fn((): SubagentHardCapState => {
      throw new Error("secret detail");
    });
    const emit = jest.fn(() => {
      throw new Error("logger down");
    });
    createSubagentHardCapMarker({
      context,
      hardCapMs: HARD_CAP_MS,
      activeBudgetMs: ACTIVE_BUDGET_MS,
      startedAtMs: startedAt,
      readComputeMs: () => {
        throw new Error("usage unavailable");
      },
      readState,
      emit,
    });

    expect(() => jest.advanceTimersByTime(HARD_CAP_MS)).not.toThrow();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]).toEqual([
      expect.objectContaining({
        elapsed_source: "wall",
        hard_cap_phase: "unknown",
      }),
    ]);
    expect(JSON.stringify(emit.mock.calls[0])).not.toContain("secret");
  });
});
