/**
 * @jest-environment node
 */
import type { AgentCgroupMemoryFields } from "@/lib/chat/agent-cgroup-memory";
import type { SubagentHardCapState } from "../hard-cap-diagnostics";
import {
  createSubagentMemoryCheckpoints,
  SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS,
  SUBAGENT_MEMORY_MAX_CHECKPOINTS,
  SUBAGENT_MEMORY_RSS_GROWTH_BYTES,
  SUBAGENT_MEMORY_SAMPLE_INTERVAL_MS,
} from "../memory-checkpoints";

const MiB = 1024 * 1024;
const SAMPLE = SUBAGENT_MEMORY_SAMPLE_INTERVAL_MS;

type RuntimeState = Extract<SubagentHardCapState, { runtimeStage: string }>;

const runtimeState = (overrides: Partial<RuntimeState> = {}): RuntimeState => ({
  lifecyclePhase: "runtime",
  runtimeStage: "generation",
  generationWaitPhase: "ui_stream",
  resultAccepted: false,
  activeElapsedMs: 1_000,
  activeBudgetPaused: false,
  providerCallInFlight: true,
  providerCallCount: 3,
  stepCount: 2,
  generationAttempt: 1,
  triggerSignalAborted: false,
  activeAbortAborted: false,
  ...overrides,
});

function start(
  options: {
    readState?: () => SubagentHardCapState;
    readCgroupMemory?: () => AgentCgroupMemoryFields;
    emit?: jest.Mock;
    context?: Partial<{
      trigger_run_id: string;
      environment: string;
      deployment_version: string;
    }>;
  } = {},
) {
  let rss = 300 * MiB;
  let memoryFailure: Error | undefined;
  const emit = options.emit ?? jest.fn();
  const readMemory = jest.fn(() => {
    if (memoryFailure) throw memoryFailure;
    return {
      rss,
      heapTotal: 120 * MiB,
      heapUsed: 90 * MiB,
      external: 20 * MiB,
      arrayBuffers: 8 * MiB,
    };
  });
  const startedAtMs = Date.now() - 5_000;
  const checkpoints = createSubagentMemoryCheckpoints({
    context: {
      trigger_run_id: "run_cmabc123def456ghi789jk",
      environment: "PRODUCTION",
      deployment_version: "20261201.4",
      ...options.context,
    },
    startedAtMs,
    readState: options.readState ?? (() => runtimeState()),
    emit,
    readMemory,
    readCgroupMemory: options.readCgroupMemory ?? (() => ({})),
  });
  return {
    emit,
    checkpoints,
    readMemory,
    reasons: () =>
      emit.mock.calls.map(([fields]) => fields.checkpoint_reason as string),
    last: () => emit.mock.calls.at(-1)?.[0] as Record<string, unknown>,
    setRss: (value: number) => {
      rss = value;
    },
    failMemory: (error: Error | undefined) => {
      memoryFailure = error;
    },
  };
}

describe("createSubagentMemoryCheckpoints", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("emits a runtime-start checkpoint, then only on the quiet interval", () => {
    const run = start();
    expect(run.reasons()).toEqual(["initial"]);
    expect(run.last()).toMatchObject({
      checkpoint_index: 1,
      elapsed_ms: 5_000,
      process_rss_bytes: 300 * MiB,
    });
    expect(run.last()).not.toHaveProperty("sample_gap_ms");

    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS - SAMPLE);
    expect(run.reasons()).toEqual(["initial"]);
    jest.advanceTimersByTime(SAMPLE);
    expect(run.reasons()).toEqual(["initial", "interval"]);
    expect(run.last()).toMatchObject({
      checkpoint_index: 2,
      elapsed_ms: 65_000,
      sample_gap_ms: SAMPLE,
      sample_gap_high_water_ms: SAMPLE,
    });
    run.checkpoints.dispose();
  });

  it("keeps the sampling cadence when the wall clock moves backward", () => {
    const run = start();
    jest.advanceTimersByTime(SAMPLE);
    jest.setSystemTime(Date.now() - 3_600_000);
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS - SAMPLE);

    expect(run.reasons()).toEqual(["initial", "interval"]);
    expect(run.last()).toMatchObject({
      elapsed_ms: 65_000,
      sample_gap_ms: SAMPLE,
    });
    run.checkpoints.dispose();
  });

  it("skips invalid process memory samples without logging a zero reading", () => {
    const run = start();
    run.setRss(Number.NaN);
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.reasons()).toEqual(["initial"]);

    run.setRss(300 * MiB);
    jest.advanceTimersByTime(SAMPLE);
    expect(run.last()).toMatchObject({
      checkpoint_index: 2,
      sample_gap_ms: SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS + SAMPLE,
      process_rss_bytes: 300 * MiB,
    });
    run.checkpoints.dispose();
  });

  it("emits early on RSS growth measured from the last emitted checkpoint", () => {
    const run = start();
    // Two sub-threshold steps add up to the threshold since the last emit.
    run.setRss(300 * MiB + 40 * MiB);
    jest.advanceTimersByTime(SAMPLE);
    expect(run.reasons()).toEqual(["initial"]);
    run.setRss(300 * MiB + SUBAGENT_MEMORY_RSS_GROWTH_BYTES - 1);
    jest.advanceTimersByTime(SAMPLE);
    expect(run.reasons()).toEqual(["initial"]);
    run.setRss(300 * MiB + SUBAGENT_MEMORY_RSS_GROWTH_BYTES);
    jest.advanceTimersByTime(SAMPLE);
    expect(run.reasons()).toEqual(["initial", "rss_growth"]);
    expect(run.last()).toMatchObject({
      elapsed_ms: 35_000,
      process_rss_bytes: 364 * MiB,
    });

    // A drop is not growth, and the sampled high water keeps the peak.
    run.setRss(200 * MiB);
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.reasons()).toEqual(["initial", "rss_growth", "interval"]);
    expect(run.last()).toMatchObject({
      process_rss_bytes: 200 * MiB,
      process_rss_sampled_high_water_bytes: 364 * MiB,
    });
    run.checkpoints.dispose();
  });

  it("stops sampling at the checkpoint cap even while RSS keeps growing", () => {
    const run = start();
    let rss = 300 * MiB;
    for (let tick = 0; tick < SUBAGENT_MEMORY_MAX_CHECKPOINTS + 5; tick++) {
      rss += SUBAGENT_MEMORY_RSS_GROWTH_BYTES;
      run.setRss(rss);
      jest.advanceTimersByTime(SAMPLE);
    }
    expect(run.emit).toHaveBeenCalledTimes(SUBAGENT_MEMORY_MAX_CHECKPOINTS);
    expect(run.last()).toMatchObject({
      checkpoint_index: SUBAGENT_MEMORY_MAX_CHECKPOINTS,
      checkpoint_limit: SUBAGENT_MEMORY_MAX_CHECKPOINTS,
    });
    expect(jest.getTimerCount()).toBe(0);
    const samples = run.readMemory.mock.calls.length;
    jest.advanceTimersByTime(10 * SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.readMemory).toHaveBeenCalledTimes(samples);
  });

  it("stops on dispose and does not sample afterwards", () => {
    const run = start();
    expect(jest.getTimerCount()).toBe(1);
    run.checkpoints.dispose();
    run.checkpoints.dispose();
    expect(jest.getTimerCount()).toBe(0);
    run.setRss(4_000 * MiB);
    jest.advanceTimersByTime(10 * SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.reasons()).toEqual(["initial"]);
    expect(run.readMemory).toHaveBeenCalledTimes(1);
  });

  it("uses an unref'd sampler so diagnostics cannot keep the worker alive", () => {
    jest.useRealTimers();
    const setIntervalSpy = jest.spyOn(global, "setInterval");
    const run = start();
    try {
      const handle = setIntervalSpy.mock.results[0]?.value as NodeJS.Timeout;
      expect(handle.hasRef()).toBe(false);
    } finally {
      run.checkpoints.dispose();
      setIntervalSpy.mockRestore();
    }
  });

  it("clears a sampler if its timer cannot be unref'd", () => {
    const schedule = setInterval;
    const setIntervalSpy = jest
      .spyOn(global, "setInterval")
      .mockImplementationOnce((callback, delay) => {
        const timer = schedule(callback, delay);
        Object.defineProperty(timer, "unref", {
          value: () => {
            throw new Error("unref unavailable");
          },
        });
        return timer;
      });
    try {
      const run = start();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
      expect(run.reasons()).toEqual(["initial"]);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("samples progress only while generation is running", () => {
    let state = runtimeState();
    const run = start({ readState: () => state });
    expect(run.last()).toMatchObject({
      generation_attempt: 1,
      step_count: 2,
      provider_call_count: 3,
      provider_call_in_flight: true,
    });

    state = runtimeState({
      generationAttempt: 2,
      stepCount: 4,
      providerCallCount: 5,
      providerCallInFlight: false,
    });
    run.setRss(400 * MiB);
    jest.advanceTimersByTime(SAMPLE);
    expect(run.last()).toMatchObject({
      checkpoint_reason: "rss_growth",
      generation_attempt: 2,
      step_count: 4,
      provider_call_count: 5,
      provider_call_in_flight: false,
    });

    for (state of [
      runtimeState({ runtimeStage: "persistence" }),
      runtimeState({ lifecyclePhase: "cleanup" }),
    ]) {
      jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
      expect(run.last()).not.toHaveProperty("generation_attempt");
      expect(run.last()).not.toHaveProperty("step_count");
      expect(run.last()).not.toHaveProperty("provider_call_count");
      expect(run.last()).not.toHaveProperty("provider_call_in_flight");
    }
    run.checkpoints.dispose();
  });

  it("bounds generation counters without serializing invalid state", () => {
    const run = start({
      readState: () =>
        runtimeState({
          generationAttempt: -1,
          stepCount: 12_345,
          providerCallCount: "PRIVATE" as never,
          providerCallInFlight: "PRIVATE" as never,
        }),
    });
    expect(run.last()).toMatchObject({
      generation_attempt: 0,
      step_count: 10_000,
      provider_call_count: null,
      provider_call_in_flight: false,
    });
    expect(JSON.stringify(run.last())).not.toContain("PRIVATE");
    run.checkpoints.dispose();
  });

  it("reports only closed lifecycle labels and safe numeric fields", () => {
    let state: SubagentHardCapState = runtimeState({
      runtimeStage: "generation",
      generationWaitPhase: "response",
    });
    const run = start({
      readState: () => state,
      context: {
        trigger_run_id: "run_not/a valid id",
        environment: "customer-env",
        deployment_version: "latest",
      },
    });
    expect(Object.keys(run.last()).sort()).toEqual(
      [
        "checkpoint_index",
        "checkpoint_limit",
        "checkpoint_reason",
        "checkpoint_version",
        "elapsed_ms",
        "environment",
        "event",
        "generation_attempt",
        "generation_wait_phase",
        "provider_call_count",
        "provider_call_in_flight",
        "step_count",
        "level",
        "lifecycle_phase",
        "process_array_buffers_bytes",
        "process_external_bytes",
        "process_heap_total_bytes",
        "process_heap_used_bytes",
        "process_rss_bytes",
        "process_rss_sampled_high_water_bytes",
        "runtime_stage",
        "sample_gap_high_water_ms",
        "service",
        "timestamp",
      ].sort(),
    );
    expect(run.last()).toMatchObject({
      event: "subagent_memory_checkpoint",
      service: "hackerai-subagent",
      environment: "other",
      lifecycle_phase: "runtime",
      runtime_stage: "generation",
      generation_wait_phase: "response",
    });

    state = runtimeState({
      runtimeStage: "customer supplied stage",
      generationWaitPhase: "secret" as never,
    });
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.last()).toMatchObject({
      runtime_stage: "other",
      generation_wait_phase: "other",
    });

    // A stale generation wait label is not reported during cleanup.
    state = {
      ...runtimeState({ runtimeStage: "usage_settlement" }),
      lifecyclePhase: "cleanup",
      cleanupStep: "browser_sessions",
    };
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.last()).toMatchObject({
      lifecycle_phase: "cleanup",
      runtime_stage: "usage_settlement",
      cleanup_step: "browser_sessions",
    });
    expect(run.last()).not.toHaveProperty("generation_wait_phase");

    state = { lifecyclePhase: "setup" };
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(run.last()).toMatchObject({ lifecycle_phase: "setup" });
    expect(run.last()).not.toHaveProperty("runtime_stage");
    run.checkpoints.dispose();
  });

  it("keeps the run identity fields when they match the expected formats", () => {
    const run = start();
    expect(run.last()).toMatchObject({
      environment: "PRODUCTION",
      trigger_run_id: "run_cmabc123def456ghi789jk",
      trigger_deployment_version: "20261201.4",
    });
    run.checkpoints.dispose();
  });

  it("projects only known cgroup fields and reads the kernel only on emission", () => {
    let cgroup: AgentCgroupMemoryFields = {
      cgroup_memory_version: 1,
      cgroup_memory_status: "unavailable",
    };
    const readCgroupMemory = jest.fn(() => cgroup);
    const run = start({ readCgroupMemory });
    expect(run.last()).toMatchObject({
      cgroup_memory_version: 1,
      cgroup_memory_status: "unavailable",
    });
    expect(run.last()).not.toHaveProperty("cgroup_memory_current_bytes");

    cgroup = {
      cgroup_memory_version: 1,
      cgroup_memory_status: "available",
      cgroup_memory_scope: "self_membership",
      cgroup_memory_current_bytes: 500 * MiB,
      cgroup_memory_limit_kind: "bounded",
      cgroup_memory_limit_bytes: 512 * MiB,
      cgroup_lifetime_oom_kill_events: 0,
      cgroup_memory_peak_bytes: Number.NaN,
      // A future reader field must not leak a kernel path through this event.
      ...({ cgroup_path: "/sys/fs/cgroup/customer" } as object),
    };
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS);
    expect(readCgroupMemory).toHaveBeenCalledTimes(run.emit.mock.calls.length);
    expect(run.readMemory.mock.calls.length).toBeGreaterThan(
      readCgroupMemory.mock.calls.length,
    );
    expect(run.last()).toMatchObject({
      cgroup_memory_status: "available",
      cgroup_memory_current_bytes: 500 * MiB,
      cgroup_memory_limit_bytes: 512 * MiB,
      cgroup_lifetime_oom_kill_events: 0,
      // Process and cgroup readings stay separate fields.
      process_rss_bytes: 300 * MiB,
    });
    expect(run.last()).not.toHaveProperty("cgroup_path");
    expect(run.last()).not.toHaveProperty("cgroup_memory_peak_bytes");
    run.checkpoints.dispose();
  });

  it("isolates reader, kernel and sink failures from the run", () => {
    const emit = jest.fn((_fields: Record<string, unknown>) => {
      throw new Error("sink unavailable");
    });
    const readCgroupMemory = jest.fn(() => {
      throw new Error("EACCES /sys/fs/cgroup");
    });
    let run!: ReturnType<typeof start>;
    expect(() => {
      run = start({ emit, readCgroupMemory });
    }).not.toThrow();
    // A failing sink still counts toward the cap rather than retrying each tick.
    expect(emit).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS - SAMPLE);
    expect(emit).toHaveBeenCalledTimes(1);

    // A failed memory read skips that sample but keeps the sampler running;
    // the next successful sample reports the widened gap.
    run.failMemory(new Error("memoryUsage failed"));
    expect(() => jest.advanceTimersByTime(SAMPLE)).not.toThrow();
    expect(emit).toHaveBeenCalledTimes(1);
    run.failMemory(undefined);
    jest.advanceTimersByTime(SAMPLE);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[1]).toEqual([
      expect.objectContaining({
        checkpoint_reason: "interval",
        sample_gap_ms: 2 * SAMPLE,
      }),
    ]);
    expect(emit.mock.calls[1][0]).not.toHaveProperty("cgroup_memory_status");
    run.checkpoints.dispose();
  });

  it("emits a checkpoint without labels when the state reader throws", () => {
    const run = start({
      readState: () => {
        throw new Error("state unavailable");
      },
    });
    expect(run.last()).toMatchObject({
      checkpoint_reason: "initial",
      lifecycle_phase: "unknown",
    });
    expect(run.last()).not.toHaveProperty("runtime_stage");
    run.checkpoints.dispose();
  });

  it("treats a failed initial read as no checkpoint yet", () => {
    const emit = jest.fn();
    const failing = jest.fn(() => {
      throw new Error("memoryUsage failed");
    });
    const checkpoints = createSubagentMemoryCheckpoints({
      context: { trigger_run_id: "run_1", environment: "PRODUCTION" },
      startedAtMs: Date.now(),
      readState: () => runtimeState(),
      emit,
      readMemory: failing,
      readCgroupMemory: () => ({}),
    });
    expect(emit).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);
    checkpoints.dispose();
  });
});
