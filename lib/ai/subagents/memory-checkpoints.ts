/**
 * Bounded, content-free memory checkpoints for one subagent run.
 *
 * TASK_PROCESS_OOM_KILLED skips the run's catch and finally, and the pre hard
 * cap marker only fires near maxDuration. Without this trail an OOM earlier in
 * the run leaves no in-process memory reading behind. Each value is a sample
 * taken in this process. It is not a kill-time peak, and its labels do not show
 * where memory was allocated.
 *
 * Observation only: it owns one unref'd interval, never awaits, aborts,
 * retries or persists anything, and swallows every read, timer and sink
 * failure.
 */
import {
  readAgentCgroupMemory,
  type AgentCgroupMemoryFields,
} from "@/lib/chat/agent-cgroup-memory";
import {
  SUBAGENT_CLEANUP_STEPS,
  SUBAGENT_GENERATION_WAIT_PHASES,
  SUBAGENT_RUNTIME_STAGES,
  subagentGenerationProgress,
  type SubagentHardCapState,
} from "./hard-cap-diagnostics";

export const SUBAGENT_MEMORY_SAMPLE_INTERVAL_MS = 10_000;
/** Quiet runs emit at most once per interval; growth can emit sooner. */
export const SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS = 60_000;
export const SUBAGENT_MEMORY_RSS_GROWTH_BYTES = 64 * 1024 * 1024;
/** Includes the initial checkpoint. The sampler stops once it is reached. */
export const SUBAGENT_MEMORY_MAX_CHECKPOINTS = 12;

const GENERATION_WAIT_PHASES: ReadonlySet<string> = new Set(
  SUBAGENT_GENERATION_WAIT_PHASES,
);
const ENVIRONMENTS: ReadonlySet<string> = new Set([
  "PRODUCTION",
  "STAGING",
  "PREVIEW",
  "DEVELOPMENT",
]);
const RUN_ID_PATTERN = /^run_[a-z0-9]{20,40}$/;
const DEPLOYMENT_VERSION_PATTERN = /^20\d{6}\.\d{1,6}$/;
const CGROUP_STATUSES: ReadonlySet<unknown> = new Set([
  "available",
  "unavailable",
  "self_unverified",
]);
const CGROUP_NUMBERS = [
  "cgroup_memory_current_bytes",
  "cgroup_memory_peak_bytes",
  "cgroup_memory_limit_bytes",
  "cgroup_lifetime_high_events",
  "cgroup_lifetime_max_events",
  "cgroup_lifetime_oom_events",
  "cgroup_lifetime_oom_kill_events",
] as const;

type MemorySnapshot = Pick<
  NodeJS.MemoryUsage,
  "rss" | "heapTotal" | "heapUsed" | "external" | "arrayBuffers"
>;

type Context = {
  trigger_run_id: string;
  environment: string;
  deployment_version?: string;
};

const nonNegative = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

const isByteCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const closed = (value: unknown, allowed: ReadonlySet<string>) =>
  typeof value !== "string" ? undefined : allowed.has(value) ? value : "other";

/** Copy only known numeric and enum fields from the cgroup reader. */
const projectCgroupMemory = (
  fields: AgentCgroupMemoryFields,
): AgentCgroupMemoryFields => {
  const projected: AgentCgroupMemoryFields = {};
  if (fields.cgroup_memory_version === 1) projected.cgroup_memory_version = 1;
  if (CGROUP_STATUSES.has(fields.cgroup_memory_status))
    projected.cgroup_memory_status = fields.cgroup_memory_status;
  if (fields.cgroup_memory_scope === "self_membership")
    projected.cgroup_memory_scope = "self_membership";
  if (
    fields.cgroup_memory_limit_kind === "bounded" ||
    fields.cgroup_memory_limit_kind === "unlimited"
  )
    projected.cgroup_memory_limit_kind = fields.cgroup_memory_limit_kind;
  for (const key of CGROUP_NUMBERS) {
    const value = fields[key];
    if (isByteCount(value)) projected[key] = value;
  }
  return projected;
};

/**
 * Last assigned lifecycle labels, in the hard cap marker's closed sets. A
 * generation wait label names the outer await pending at capture time, not the
 * code that allocated memory.
 */
const readLifecycle = (readState: () => SubagentHardCapState) => {
  let state: SubagentHardCapState;
  try {
    state = readState();
  } catch {
    return { lifecycle_phase: "unknown" };
  }
  if (state?.lifecyclePhase === "setup") return { lifecycle_phase: "setup" };
  if (
    state?.lifecyclePhase !== "runtime" &&
    state?.lifecyclePhase !== "cleanup"
  )
    return { lifecycle_phase: "unknown" };
  const labels: Record<string, string> = {
    lifecycle_phase: state.lifecyclePhase,
  };
  const runtimeStage = closed(state.runtimeStage, SUBAGENT_RUNTIME_STAGES);
  if (runtimeStage) labels.runtime_stage = runtimeStage;
  if (state.lifecyclePhase === "runtime") {
    const waitPhase = closed(state.generationWaitPhase, GENERATION_WAIT_PHASES);
    if (waitPhase) labels.generation_wait_phase = waitPhase;
    if (runtimeStage === "generation") {
      return { ...labels, ...subagentGenerationProgress(state) };
    }
  } else {
    const cleanupStep = closed(state.cleanupStep, SUBAGENT_CLEANUP_STEPS);
    if (cleanupStep) labels.cleanup_step = cleanupStep;
  }
  return labels;
};

export function createSubagentMemoryCheckpoints({
  context,
  startedAtMs,
  readState,
  emit,
  readMemory = () => process.memoryUsage(),
  readCgroupMemory = readAgentCgroupMemory,
}: {
  context: Context;
  /** Run start, so elapsed_ms is comparable to the task's kill time. */
  startedAtMs: number;
  readState: () => SubagentHardCapState;
  emit: (fields: Record<string, unknown>) => void;
  readMemory?: () => MemorySnapshot;
  readCgroupMemory?: () => AgentCgroupMemoryFields;
}): { dispose: () => void } {
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let emitted = 0;
  let lastEmittedAt: number | undefined;
  let lastEmittedRss = 0;
  let firstSampleAt: number | undefined;
  let elapsedAtFirstSample = 0;
  let lastSampleAt: number | undefined;
  let sampleGapHighWater = 0;
  let rssHighWater = 0;
  let identity: Record<string, string> | undefined;

  const stop = () => {
    disposed = true;
    if (timer === undefined) return;
    try {
      clearInterval(timer);
    } catch {
      // Diagnostics must never change task execution or settlement.
    }
    timer = undefined;
  };

  const readIdentity = () => {
    if (identity) return identity;
    identity = {
      service: "hackerai-subagent",
      environment: closed(context.environment, ENVIRONMENTS) ?? "other",
    };
    if (
      typeof context.trigger_run_id === "string" &&
      RUN_ID_PATTERN.test(context.trigger_run_id)
    )
      identity.trigger_run_id = context.trigger_run_id;
    if (
      typeof context.deployment_version === "string" &&
      DEPLOYMENT_VERSION_PATTERN.test(context.deployment_version)
    )
      identity.trigger_deployment_version = context.deployment_version;
    return identity;
  };

  const sample = () => {
    if (disposed) return;
    try {
      const now = performance.now();
      const { rss, heapTotal, heapUsed, external, arrayBuffers } = readMemory();
      if (
        ![rss, heapTotal, heapUsed, external, arrayBuffers].every(isByteCount)
      )
        return;
      if (firstSampleAt === undefined) {
        firstSampleAt = now;
        elapsedAtFirstSample = nonNegative(Date.now() - startedAtMs);
      }
      // Time between successful samples; a failed read widens the next gap.
      const sampleGap =
        lastSampleAt === undefined
          ? undefined
          : nonNegative(now - lastSampleAt);
      lastSampleAt = now;
      sampleGapHighWater = Math.max(sampleGapHighWater, sampleGap ?? 0);
      rssHighWater = Math.max(rssHighWater, rss);

      const reason =
        lastEmittedAt === undefined
          ? "initial"
          : rss - lastEmittedRss >= SUBAGENT_MEMORY_RSS_GROWTH_BYTES
            ? "rss_growth"
            : now - lastEmittedAt >= SUBAGENT_MEMORY_CHECKPOINT_INTERVAL_MS
              ? "interval"
              : undefined;
      if (!reason) return;

      // Count before the sink so a failing sink cannot retry every sample.
      emitted += 1;
      lastEmittedAt = now;
      lastEmittedRss = rss;
      const checkpointIndex = emitted;
      if (emitted >= SUBAGENT_MEMORY_MAX_CHECKPOINTS) stop();

      let cgroup: AgentCgroupMemoryFields = {};
      try {
        // Process fields come from memoryUsage(); cgroup_* fields describe the
        // whole self-membership group, including descendants and earlier runs.
        cgroup = projectCgroupMemory(readCgroupMemory());
      } catch {
        // Optional kernel attribution must not drop the process checkpoint.
      }
      emit({
        level: "info",
        event: "subagent_memory_checkpoint",
        checkpoint_version: 1,
        ...readIdentity(),
        timestamp: new Date().toISOString(),
        checkpoint_reason: reason,
        checkpoint_index: checkpointIndex,
        checkpoint_limit: SUBAGENT_MEMORY_MAX_CHECKPOINTS,
        elapsed_ms: elapsedAtFirstSample + nonNegative(now - firstSampleAt),
        ...(sampleGap === undefined ? {} : { sample_gap_ms: sampleGap }),
        sample_gap_high_water_ms: sampleGapHighWater,
        ...readLifecycle(readState),
        process_rss_bytes: rss,
        process_rss_sampled_high_water_bytes: rssHighWater,
        process_heap_total_bytes: heapTotal,
        process_heap_used_bytes: heapUsed,
        process_external_bytes: external,
        process_array_buffers_bytes: arrayBuffers,
        ...cgroup,
      });
    } catch {
      // Diagnostics must never change task execution or settlement.
    }
  };

  sample();
  if (!disposed) {
    try {
      timer = setInterval(sample, SUBAGENT_MEMORY_SAMPLE_INTERVAL_MS);
      timer.unref();
    } catch {
      // If the handle could not be unref'd, keep only the initial checkpoint.
      stop();
    }
  }

  return { dispose: stop };
}
