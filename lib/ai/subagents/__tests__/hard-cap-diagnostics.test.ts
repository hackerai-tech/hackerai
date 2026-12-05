import { createActiveRuntimeBudget } from "@/lib/chat/active-runtime-budget";
import type { ProviderModelHistoryEntry } from "@/lib/ai/provider-model-history";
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
    enterCleanup: () => {
      lifecycle = "cleanup";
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
