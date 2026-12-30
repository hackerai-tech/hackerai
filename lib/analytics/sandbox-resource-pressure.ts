import { phLogger } from "@/lib/posthog/server";
import {
  CLOUD_HEALTH_EVENT_VERSION,
  CLOUD_HEALTH_RECOVERY_WINDOW_MS,
  CLOUD_HEALTH_TEMP_STORAGE_STALE_MS,
  CLOUD_SANDBOX_HEALTH_FLAG,
  createUnavailableTempStorageSnapshot,
  evaluateCloudHealthMetricsAndWarnings,
  hasResourceRecovered,
  toExperimentArm,
  type CloudHealthExperimentArm,
  type CloudHealthResource,
  type CloudHealthSample,
  type CloudHealthSeverity,
  type CloudHealthUsageBucket,
  type TempStorageSnapshot,
} from "@/lib/sandbox/cloud-health";
import {
  opaqueCloudHealthId,
  readWorkspaceHealthCompanionState,
} from "@/lib/sandbox/cloud-health-telemetry";
import type {
  ChatMode,
  SandboxResourceMetrics,
  SandboxResourceMetricsObserver,
  SubscriptionTier,
} from "@/types";

export const E2B_CPU_SATURATION_THRESHOLD_PCT = 99;
export const E2B_MEMORY_PRESSURE_THRESHOLD_PCT = 90;
export const E2B_RESOURCE_PRESSURE_EVENT_VERSION = 4;
const E2B_FAILURE_RECOVERY_EVENT_VERSION = 1;

const roundPercentage = (value: number): number =>
  Math.round(value * 100) / 100;

type ResourcePressureType = "none" | "cpu" | "memory" | "both" | "unknown";

function classifyResourcePressure(
  metrics: SandboxResourceMetrics | null,
): ResourcePressureType {
  if (!metrics) return "unknown";

  const cpuIsPressured =
    Number.isFinite(metrics.cpuPct) &&
    metrics.cpuPct >= E2B_CPU_SATURATION_THRESHOLD_PCT;
  const memoryIsPressured =
    Number.isFinite(metrics.memPct) &&
    metrics.memPct >= E2B_MEMORY_PRESSURE_THRESHOLD_PCT;

  if (cpuIsPressured && memoryIsPressured) return "both";
  if (cpuIsPressured) return "cpu";
  if (memoryIsPressured) return "memory";
  return "none";
}

/** Emit bounded metrics and explicit age availability without treating missing or future samples as fresh. */
function metricProperties(metrics: SandboxResourceMetrics | null) {
  if (!metrics) {
    return {
      metrics_available: false,
      metrics_sample_age_available: false,
    };
  }

  return {
    metrics_available: true,
    metrics_sample_age_available: Number.isSafeInteger(metrics.sampleAgeMs),
    ...(Number.isSafeInteger(metrics.sampleAgeMs) && {
      metrics_sample_age_ms: metrics.sampleAgeMs,
    }),
    cpu_used_pct: roundPercentage(metrics.cpuPct),
    memory_used_pct: roundPercentage(metrics.memPct),
    disk_used_pct: roundPercentage(metrics.diskPct),
  };
}

/**
 * Tracks independent rising edges into CPU and memory pressure for one request.
 *
 * Sustained pressure for either resource emits once. Each resource rearms
 * independently after recovering below its threshold.
 */
export function createE2BResourcePressureObserver(args: {
  userId: string;
  chatId: string;
  ptyScopeId?: string;
  mode: ChatMode;
  subscription?: SubscriptionTier;
  triggerRunId?: string;
}): SandboxResourceMetricsObserver {
  let cpuWasPressured = false;
  let memoryWasPressured = false;

  const commonProperties = {
    userId: args.userId,
    chat_id: args.chatId,
    mode: args.mode,
    subscription_tier: args.subscription ?? "unknown",
    sandbox_type: "cloud",
    sandbox_provider: "e2b",
    ...(args.triggerRunId && { trigger_run_id: args.triggerRunId }),
    ...(args.ptyScopeId && { pty_scope_id: args.ptyScopeId }),
    cpu_saturation_threshold_pct: E2B_CPU_SATURATION_THRESHOLD_PCT,
    memory_pressure_threshold_pct: E2B_MEMORY_PRESSURE_THRESHOLD_PCT,
    resource_pressure_event_version: E2B_RESOURCE_PRESSURE_EVENT_VERSION,
  };

  return (observation) => {
    if (observation.kind === "recovery") {
      phLogger.event("e2b_sandbox_recovery_observed", {
        ...commonProperties,
        recovery_source: observation.source,
        recovery_outcome: observation.outcome,
        initial_failure_reason: observation.initialFailureReason,
        recovery_event_version: E2B_FAILURE_RECOVERY_EVENT_VERSION,
        ...(observation.finalFailureReason && {
          final_failure_reason: observation.finalFailureReason,
        }),
      });
      return;
    }

    if (observation.kind === "timeout_recovery") {
      phLogger.event("e2b_terminal_timeout_recovery_observed", {
        ...commonProperties,
        recovery_source: observation.source,
        recovery_outcome: observation.outcome,
        recovery_event_version: E2B_FAILURE_RECOVERY_EVENT_VERSION,
      });
      return;
    }

    const pressureType = classifyResourcePressure(observation.metrics);

    if (observation.kind === "failure") {
      phLogger.event("e2b_sandbox_resource_failure_observed", {
        ...commonProperties,
        ...metricProperties(observation.metrics),
        pressure_type: pressureType,
        failure_type: observation.failureType,
        observation_source: observation.source,
        ...(observation.failureReason && {
          failure_reason: observation.failureReason,
        }),
        ...(observation.readinessStage && {
          readiness_stage: observation.readinessStage,
        }),
        ...(observation.lifecycleState && {
          sandbox_lifecycle_state: observation.lifecycleState,
        }),
        ...(observation.timeoutSeconds !== undefined && {
          timeout_seconds: observation.timeoutSeconds,
        }),
        ...(observation.terminalTimeoutOutcome && {
          terminal_timeout_outcome: observation.terminalTimeoutOutcome,
        }),
        ...(observation.terminationAttempted !== undefined && {
          termination_attempted: observation.terminationAttempted,
        }),
        ...(observation.terminationSucceeded !== undefined && {
          termination_succeeded: observation.terminationSucceeded,
        }),
        ...(observation.sessionReturned !== undefined && {
          session_returned: observation.sessionReturned,
        }),
        ...(observation.isBackground !== undefined && {
          is_background: observation.isBackground,
        }),
      });
      return;
    }

    const { metrics } = observation;
    const cpuIsPressured =
      Number.isFinite(metrics.cpuPct) &&
      metrics.cpuPct >= E2B_CPU_SATURATION_THRESHOLD_PCT;
    const memoryIsPressured =
      Number.isFinite(metrics.memPct) &&
      metrics.memPct >= E2B_MEMORY_PRESSURE_THRESHOLD_PCT;
    const cpuEnteredPressure = cpuIsPressured && !cpuWasPressured;
    const memoryEnteredPressure = memoryIsPressured && !memoryWasPressured;

    cpuWasPressured = cpuIsPressured;
    memoryWasPressured = memoryIsPressured;

    if (!cpuEnteredPressure && !memoryEnteredPressure) return;

    const newlyPressuredResource =
      cpuEnteredPressure && memoryEnteredPressure
        ? "both"
        : cpuEnteredPressure
          ? "cpu"
          : "memory";

    phLogger.event("e2b_sandbox_resource_pressure_observed", {
      ...commonProperties,
      ...metricProperties(metrics),
      pressure_type: pressureType,
      newly_pressured_resource: newlyPressuredResource,
      observation_source: observation.source,
    });
  };
}

export type CloudHealthTaskOutcome =
  "completed" | "failed" | "canceled" | "budget_exhausted" | "timeout";

export type CloudHealthExperimentTracker = {
  readonly arm: CloudHealthExperimentArm;
  readonly taskCorrelationId: string;
  observeSamples: (
    samples: readonly CloudHealthSample[],
    options?: {
      tempStorage?: TempStorageSnapshot;
      sandboxId?: string;
      nowMs?: number;
    },
  ) => void;
  observeTempStorage: (
    tempStorage: TempStorageSnapshot,
    nowMs?: number,
  ) => void;
  recordResourceInterruption: (reason: string) => void;
  complete: (outcome: CloudHealthTaskOutcome, nowMs?: number) => Promise<void>;
};

type CloudHealthWindowListener = (
  samples: readonly CloudHealthSample[],
  sandboxId?: string,
) => void;

type CloudHealthTempStorageListener = (
  tempStorage: TempStorageSnapshot,
  observedAtMs?: number,
) => void;

const windowListeners = new WeakMap<
  SandboxResourceMetricsObserver,
  CloudHealthWindowListener
>();

const tempStorageListeners = new WeakMap<
  SandboxResourceMetricsObserver,
  CloudHealthTempStorageListener
>();

/** Attach a sustained-window listener to an observer without altering its observation shape. */
export function registerCloudHealthWindowObserver(
  observer: SandboxResourceMetricsObserver,
  listener: CloudHealthWindowListener,
): void {
  windowListeners.set(observer, listener);
}

export function notifyCloudHealthWindowObserver(
  observer: SandboxResourceMetricsObserver | undefined,
  samples: readonly CloudHealthSample[],
  sandboxId?: string,
): void {
  if (!observer || samples.length === 0) return;
  const listener = windowListeners.get(observer);
  if (!listener) return;
  try {
    listener(samples, sandboxId);
  } catch {
    // Analytics must never disrupt sandbox health checks.
  }
}

/** Attach a live temp-storage listener so mid-command and post-command `/tmp` & `/dev/shm` pressure is tracked symmetrically. */
export function registerCloudHealthTempStorageObserver(
  observer: SandboxResourceMetricsObserver,
  listener: CloudHealthTempStorageListener,
): void {
  tempStorageListeners.set(observer, listener);
}

export function notifyCloudHealthTempStorageObserver(
  observer: SandboxResourceMetricsObserver | undefined,
  tempStorage: TempStorageSnapshot,
  observedAtMs?: number,
): void {
  if (!observer) return;
  const listener = tempStorageListeners.get(observer);
  if (!listener) return;
  try {
    listener(tempStorage, observedAtMs);
  } catch {
    // Analytics must never disrupt sandbox health checks.
  }
}

/**
 * Symmetric treatment + control experiment tracker for Cloud sandbox health.
 *
 * Records eligibility, the first qualifying pressure episode (using the exact
 * same thresholds and sustained-sample rule as the Computer panel UI),
 * resource recoveries, and task completion independently of panel visibility.
 */
export function createCloudHealthExperimentTracker(args: {
  userId: string;
  taskId: string;
  flagDecision: boolean | null | undefined;
  subscription?: SubscriptionTier;
}): CloudHealthExperimentTracker {
  const arm = toExperimentArm(args.flagDecision);
  const taskCorrelationId =
    opaqueCloudHealthId("cloud-health-task:v1", args.taskId) ?? "unknown";
  const baseProps = {
    userId: args.userId,
    flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
    experiment_arm: arm,
    task_correlation_id: taskCorrelationId,
    subscription_tier: args.subscription ?? "unknown",
    event_version: CLOUD_HEALTH_EVENT_VERSION,
    $process_person_profile: false,
  };

  let firstEpisodeAtMs: number | null = null;
  let primaryPressureResource: CloudHealthResource | null = null;
  let primaryPressureSeverity: CloudHealthSeverity | null = null;
  let primaryPressureBucket: CloudHealthUsageBucket | null = null;
  let hadResourceInterruption = false;
  let completed = false;
  let acceptingObservations = true;
  let pendingAsyncCount = 0;
  let observationChain: Promise<void> = Promise.resolve();
  let latestSamples: CloudHealthSample[] = [];
  let latestTempStorage: TempStorageSnapshot | null = null;
  const activePressuredSince = new Map<
    CloudHealthResource,
    { startedAtMs: number; affectedMounts: Set<"/tmp" | "/dev/shm"> }
  >();

  phLogger.event("cloud_sandbox_health_task_eligible", baseProps);

  const selectNewestTempStorage = (
    incoming: TempStorageSnapshot,
    nowMs: number,
  ): TempStorageSnapshot => {
    const incomingObs =
      incoming.status !== "unavailable" ? incoming.observedAtMs : null;
    const latestObs =
      latestTempStorage && latestTempStorage.status !== "unavailable"
        ? latestTempStorage.observedAtMs
        : null;
    let chosen: TempStorageSnapshot;
    if (incomingObs !== null && latestObs !== null) {
      chosen = incomingObs >= latestObs ? incoming : latestTempStorage!;
    } else if (incomingObs !== null) {
      chosen = incoming;
    } else if (latestObs !== null) {
      chosen = latestTempStorage!;
    } else {
      return incoming;
    }
    if (chosen.status === "unavailable" || chosen.observedAtMs === null) {
      return chosen;
    }
    const ageMs = Math.max(0, nowMs - chosen.observedAtMs);
    return {
      ...chosen,
      ageMs,
      status:
        ageMs > CLOUD_HEALTH_TEMP_STORAGE_STALE_MS ? "stale" : "available",
    };
  };

  const evaluateAndRecord = (
    samples: readonly CloudHealthSample[],
    tempStorage: TempStorageSnapshot,
    nowMs: number,
  ) => {
    if (completed) return;
    if (samples.length > 0) {
      latestSamples = samples.slice();
    }
    const effectiveTempStorage = selectNewestTempStorage(tempStorage, nowMs);
    if (
      effectiveTempStorage.status !== "unavailable" &&
      effectiveTempStorage.observedAtMs !== null &&
      (latestTempStorage?.observedAtMs === null ||
        latestTempStorage?.observedAtMs === undefined ||
        effectiveTempStorage.observedAtMs >= latestTempStorage.observedAtMs)
    ) {
      latestTempStorage = effectiveTempStorage;
    }
    const { metrics, warnings } = evaluateCloudHealthMetricsAndWarnings({
      state: "running",
      samples,
      tempStorage: effectiveTempStorage,
      nowMs,
    });

    const activeResources = new Set<CloudHealthResource>();
    for (const warning of warnings) {
      activeResources.add(warning.resource);
      const existing = activePressuredSince.get(warning.resource);
      if (!existing) {
        const affectedMounts = new Set<"/tmp" | "/dev/shm">();
        if (warning.affectedMount) affectedMounts.add(warning.affectedMount);
        activePressuredSince.set(warning.resource, {
          startedAtMs: nowMs,
          affectedMounts,
        });
      } else if (warning.affectedMount) {
        existing.affectedMounts.add(warning.affectedMount);
      }
    }

    if (warnings.length > 0 && firstEpisodeAtMs === null) {
      const primary = warnings[0];
      firstEpisodeAtMs = nowMs;
      primaryPressureResource = primary.resource;
      primaryPressureSeverity = primary.severity;
      primaryPressureBucket = primary.usageBucket;
      phLogger.event("cloud_sandbox_health_pressure_episode_started", {
        ...baseProps,
        primary_resource: primary.resource,
        affected_resources: warnings.map((w) => w.resource),
        severity: primary.severity,
        usage_bucket: primary.usageBucket,
        episode_started_at_ms: nowMs,
      });
    }

    for (const [resource, active] of activePressuredSince.entries()) {
      if (activeResources.has(resource)) continue;
      const recovered =
        resource === "temp_storage" && active.affectedMounts.size > 0
          ? Array.from(active.affectedMounts).every((mount) =>
              hasResourceRecovered(
                resource,
                metrics,
                effectiveTempStorage,
                mount,
              ),
            )
          : hasResourceRecovered(resource, metrics, effectiveTempStorage);
      if (recovered) {
        activePressuredSince.delete(resource);
        phLogger.event("cloud_sandbox_health_pressure_recovered", {
          ...baseProps,
          resource,
          time_to_recovery_ms: Math.max(0, nowMs - active.startedAtMs),
        });
      }
    }
  };

  return {
    arm,
    taskCorrelationId,
    observeSamples: (samples, options) => {
      if (!acceptingObservations || completed) return;
      const nowMs = options?.nowMs ?? Date.now();
      const snapshotSamples = samples.slice();
      if (options?.tempStorage) {
        const providedTemp = options.tempStorage;
        if (pendingAsyncCount === 0) {
          evaluateAndRecord(snapshotSamples, providedTemp, nowMs);
          return;
        }
        // Preserve strict submission order behind any pending companion read.
        pendingAsyncCount += 1;
        observationChain = observationChain.then(() => {
          try {
            evaluateAndRecord(snapshotSamples, providedTemp, nowMs);
          } finally {
            pendingAsyncCount -= 1;
          }
        });
        return;
      }
      if (options?.sandboxId) {
        // Start the companion read immediately (non-blocking), then serialize
        // evaluation in strict submission order through `observationChain`.
        pendingAsyncCount += 1;
        const companionRead = readWorkspaceHealthCompanionState(
          options.sandboxId,
          nowMs,
        )
          .then((companion) => companion.tempStorage)
          .catch(() => createUnavailableTempStorageSnapshot());
        observationChain = observationChain.then(async () => {
          try {
            const companionTemp = await companionRead;
            evaluateAndRecord(snapshotSamples, companionTemp, nowMs);
          } finally {
            pendingAsyncCount -= 1;
          }
        });
        return;
      }
      const fallbackTemp =
        latestTempStorage ?? createUnavailableTempStorageSnapshot();
      if (pendingAsyncCount === 0) {
        evaluateAndRecord(snapshotSamples, fallbackTemp, nowMs);
        return;
      }
      pendingAsyncCount += 1;
      observationChain = observationChain.then(() => {
        try {
          evaluateAndRecord(snapshotSamples, fallbackTemp, nowMs);
        } finally {
          pendingAsyncCount -= 1;
        }
      });
    },
    observeTempStorage: (tempStorage, nowMs = Date.now()) => {
      if (!acceptingObservations || completed) return;
      if (pendingAsyncCount === 0) {
        evaluateAndRecord(latestSamples, tempStorage, nowMs);
        return;
      }
      pendingAsyncCount += 1;
      observationChain = observationChain.then(() => {
        try {
          evaluateAndRecord(latestSamples, tempStorage, nowMs);
        } finally {
          pendingAsyncCount -= 1;
        }
      });
    },
    recordResourceInterruption: () => {
      hadResourceInterruption = true;
    },
    complete: async (outcome, nowMs = Date.now()) => {
      if (!acceptingObservations || completed) return;
      acceptingObservations = false;
      // Drain already-accepted observations with a bounded wait so deferred
      // companion reads finish before emitting the final task outcome.
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          observationChain.catch(() => undefined),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 500);
          }),
        ]);
      } finally {
        if (drainTimer) clearTimeout(drainTimer);
      }
      if (completed) return;
      completed = true;
      const hadPressureEpisode = firstEpisodeAtMs !== null;
      const msSincePressure =
        firstEpisodeAtMs !== null
          ? Math.max(0, nowMs - firstEpisodeAtMs)
          : undefined;
      const completedWithin30m =
        hadPressureEpisode && msSincePressure !== undefined
          ? outcome === "completed" &&
            msSincePressure <= CLOUD_HEALTH_RECOVERY_WINDOW_MS
          : undefined;

      phLogger.event("cloud_sandbox_health_task_completed", {
        ...baseProps,
        outcome,
        had_pressure_episode: hadPressureEpisode,
        had_resource_interruption: hadResourceInterruption,
        ...(primaryPressureResource
          ? { primary_pressure_resource: primaryPressureResource }
          : {}),
        ...(primaryPressureSeverity
          ? { primary_pressure_severity: primaryPressureSeverity }
          : {}),
        ...(primaryPressureBucket
          ? { primary_pressure_usage_bucket: primaryPressureBucket }
          : {}),
        ...(msSincePressure !== undefined
          ? { ms_since_first_pressure_episode: msSincePressure }
          : {}),
        ...(completedWithin30m !== undefined
          ? { completed_within_30m_of_pressure: completedWithin30m }
          : {}),
      });
    },
  };
}
