import { Sandbox, type SandboxInfo } from "@e2b/code-interpreter";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { listActiveSubagentsForUser } from "@/lib/db/subagents";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  cloudWorkspaceStateKey,
  readCloudWorkspaceState,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";
import { fingerprintE2BTarget } from "@/lib/ai/tools/utils/e2b-target-fingerprint";
import { NotFoundError, TimeoutError } from "@/lib/ai/tools/utils/e2b-errors";
import {
  CLOUD_HEALTH_PROCESS_STALE_MS,
  CLOUD_HEALTH_STALE_SAMPLE_MS,
  CLOUD_HEALTH_TEMP_STORAGE_STALE_MS,
  CLOUD_HEALTH_THRESHOLDS,
  createUnavailableTempStorageSnapshot,
  evaluateCloudHealthMetricsAndWarnings,
  type CloudHealthSample,
  type CloudHealthSnapshot,
  type CloudHealthWorkspaceState,
} from "./cloud-health";
import {
  buildProcessInventoryView,
  cloudWorkspaceHealthCacheKey,
  readWorkspaceHealthCompanionState,
} from "./cloud-health-telemetry";

const E2B_READ_TIMEOUT_MS = 4_000;
const ACTIVE_TASKS_TIMEOUT_MS = 2_000;
const METRICS_LOOKBACK_MS = 5 * 60_000;
const SHARED_CACHE_TTL_SECONDS = 5;

export type CloudHealthAcquisitionFailureReason =
  | "none"
  | "redis_unavailable"
  | "ownership_mismatch"
  | "provider_timeout"
  | "provider_error"
  | "region_unavailable"
  | "aborted";

export type CloudHealthReadOutcome =
  | {
      ok: true;
      snapshot: CloudHealthSnapshot;
      cacheHit: boolean;
      e2bApiCalls: number;
      acquisitionFailureReason: "none";
    }
  | {
      ok: false;
      error: "timeout" | "unavailable";
      cacheHit: false;
      e2bApiCalls: number;
      acquisitionFailureReason: Exclude<
        CloudHealthAcquisitionFailureReason,
        "none"
      >;
    };

const inFlightReads = new Map<string, Promise<CloudHealthReadOutcome>>();

function parseDateMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isTimeoutOrAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof TimeoutError) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error) {
    return (
      error.name === "AbortError" ||
      error.name === "TimeoutError" ||
      /\btimeout\b|\btimed out\b/i.test(error.message)
    );
  }
  return false;
}

function isNotFoundError(error: unknown): boolean {
  if (error instanceof NotFoundError) return true;
  const statusCode = (error as { statusCode?: unknown })?.statusCode;
  return statusCode === 404;
}

function parseObjectRecord(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

/**
 * Match `cloud-workspace-guard.ts` `assertCloudWorkspaceAvailable` admission
 * semantics so retained completed recovery results (`verified_ready`),
 * non-blocking consent states (`offered`, `declined`, `failed`), and leftover
 * `cloud_resume_failures` markers (which only gate destructive reset, not
 * normal Agent execution) never stick health in `recovering`.
 */
function isActiveRecoveryState(
  recoveryConsent: unknown,
  recoveryResult: unknown,
): boolean {
  if (recoveryConsent === null || recoveryConsent === undefined) {
    return false;
  }
  const consent = parseObjectRecord(recoveryConsent);
  if (!consent) return true;
  const status = consent.status;
  if (status === "confirmed") return true;
  if (status === "executing") {
    const result = parseObjectRecord(recoveryResult);
    const target = parseObjectRecord(consent.target);
    const validCompletedResult =
      result !== null &&
      target !== null &&
      typeof consent.token === "string" &&
      consent.token.length > 0 &&
      typeof target.sandboxId === "string" &&
      target.sandboxId.length > 0 &&
      (target.region === "us-east-1" ||
        target.region === "us-west-2" ||
        target.region === "eu-central-1") &&
      result.token === consent.token &&
      result.status === "verified_ready" &&
      result.sandboxId === target.sandboxId &&
      result.region === target.region;
    return !validCompletedResult;
  }
  if (status === "offered" || status === "declined" || status === "failed") {
    return false;
  }
  return true;
}

function defaultThresholdsMeta() {
  return {
    memoryWarningPct: CLOUD_HEALTH_THRESHOLDS.memory.warningPct,
    diskWarningPct: CLOUD_HEALTH_THRESHOLDS.disk.warningPct,
    tempStorageWarningPct: CLOUD_HEALTH_THRESHOLDS.tempStorage.warningPct,
    sustainedMinSamples: CLOUD_HEALTH_THRESHOLDS.memory.minSustainedSamples,
    staleSampleMs: CLOUD_HEALTH_STALE_SAMPLE_MS,
  };
}

function buildNonRunningSnapshot(args: {
  state: Exclude<CloudHealthWorkspaceState, "running" | "paused">;
  workspaceKey: string | null;
  nowMs: number;
  activeAgentRunCount?: number;
  activeSubagentCount?: number;
}): CloudHealthSnapshot {
  const { metrics, warnings } = evaluateCloudHealthMetricsAndWarnings({
    state: args.state,
    samples: [],
    tempStorage: createUnavailableTempStorageSnapshot(),
    nowMs: args.nowMs,
  });

  return {
    enabled: true,
    workspaceKey: args.workspaceKey,
    state: args.state,
    observedAtMs: args.nowMs,
    metrics,
    tempStorage: createUnavailableTempStorageSnapshot(),
    uptime: {
      activeSessionStartedAtMs: null,
      workspaceCreatedAtMs: null,
      leaseEndsAtMs: null,
      pausedExpiresAtMs: null,
    },
    processes: buildProcessInventoryView({
      sandboxState: "other",
      processSnapshot: null,
      activeAgentRunCount: args.activeAgentRunCount ?? 0,
      activeSubagentCount: args.activeSubagentCount ?? 0,
      nowMs: args.nowMs,
    }),
    warnings,
    thresholds: defaultThresholdsMeta(),
  };
}

async function readActiveTasksCountBestEffort(
  userId: string,
): Promise<{ activeAgentRunCount: number; activeSubagentCount: number }> {
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    return { activeAgentRunCount: 0, activeSubagentCount: 0 };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.all([
        getConvexClient()
          .query(api.chats.getActiveTriggerRunsForUser, {
            serviceKey,
            userId,
            limit: 20,
          })
          .then((res) => res.runs.length)
          .catch(() => 0),
        listActiveSubagentsForUser(userId, 20)
          .then((res) => res.runs.length)
          .catch(() => 0),
      ]),
      new Promise<[number, number]>((resolve) => {
        timer = setTimeout(() => resolve([0, 0]), ACTIVE_TASKS_TIMEOUT_MS);
      }),
    ]);
    return { activeAgentRunCount: result[0], activeSubagentCount: result[1] };
  } catch {
    return { activeAgentRunCount: 0, activeSubagentCount: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readSharedCache(
  userId: string,
  sandboxId: string,
): Promise<CloudHealthSnapshot | null> {
  try {
    const redis = createRedisClient();
    if (!redis) return null;
    const raw = await redis.get<unknown>(
      cloudWorkspaceHealthCacheKey(userId, sandboxId),
    );
    if (!raw) return null;
    const parsed =
      typeof raw === "string"
        ? (JSON.parse(raw) as CloudHealthSnapshot)
        : (raw as CloudHealthSnapshot);
    return parsed && parsed.enabled === true ? parsed : null;
  } catch {
    return null;
  }
}

async function writeSharedCache(
  userId: string,
  sandboxId: string,
  snapshot: CloudHealthSnapshot,
): Promise<void> {
  try {
    const redis = createRedisClient();
    if (!redis) return;
    await redis.set(
      cloudWorkspaceHealthCacheKey(userId, sandboxId),
      JSON.stringify(snapshot),
      { ex: SHARED_CACHE_TTL_SECONDS },
    );
  } catch {
    // Cache writes are best-effort only.
  }
}

/**
 * Passive, owner-scoped, strictly read-only Cloud sandbox health fetch.
 *
 * Hard invariants:
 * - NEVER calls `Sandbox.connect`, `sandbox.commands.*`, `Sandbox.setTimeout`,
 *   or `assertCloudWorkspaceAvailable`.
 * - NEVER wakes a paused sandbox or extends its lease.
 * - Shares refresh work via in-flight coalescing + 5-second Redis cache.
 * - Verifies `info.metadata?.userID === userId` before returning any data.
 */
async function fetchCloudSandboxHealthUncoalesced(
  userId: string,
  options: { bypassCache?: boolean; signal?: AbortSignal; nowMs?: number },
): Promise<CloudHealthReadOutcome> {
  const nowMs = options.nowMs ?? Date.now();
  const redis = createRedisClient();
  if (!redis) {
    return {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "redis_unavailable",
    };
  }

  let existingRaw: unknown;
  let recoveryConsent: unknown;
  let recoveryResult: unknown;
  try {
    [existingRaw, recoveryConsent, recoveryResult] = await redis.mget<
      unknown[]
    >(
      cloudWorkspaceStateKey(userId),
      `cloud_recovery_consent:v1:${userId}`,
      `cloud_workspace_recovery_result:v1:${userId}`,
    );
  } catch (error) {
    if (isTimeoutOrAbort(error, options.signal)) {
      return {
        ok: false,
        error: "timeout",
        cacheHit: false,
        e2bApiCalls: 0,
        acquisitionFailureReason: options.signal?.aborted
          ? "aborted"
          : "provider_timeout",
      };
    }
    return {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "redis_unavailable",
    };
  }

  if (isActiveRecoveryState(recoveryConsent, recoveryResult)) {
    return {
      ok: true,
      snapshot: buildNonRunningSnapshot({
        state: "recovering",
        workspaceKey: null,
        nowMs,
      }),
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "none",
    };
  }

  if (existingRaw === null) {
    const activeTasks = await readActiveTasksCountBestEffort(userId);
    return {
      ok: true,
      snapshot: buildNonRunningSnapshot({
        state: "unprovisioned",
        workspaceKey: null,
        nowMs,
        ...activeTasks,
      }),
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "none",
    };
  }

  let binding: Awaited<ReturnType<typeof readCloudWorkspaceState>>;
  try {
    binding = await readCloudWorkspaceState(userId);
  } catch (error) {
    if (isTimeoutOrAbort(error, options.signal)) {
      return {
        ok: false,
        error: "timeout",
        cacheHit: false,
        e2bApiCalls: 0,
        acquisitionFailureReason: options.signal?.aborted
          ? "aborted"
          : "provider_timeout",
      };
    }
    return {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "redis_unavailable",
    };
  }
  if (!binding) {
    return {
      ok: true,
      snapshot: buildNonRunningSnapshot({
        state: "unavailable",
        workspaceKey: null,
        nowMs,
      }),
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "none",
    };
  }

  if (binding.phase === "provisioning") {
    const activeTasks = await readActiveTasksCountBestEffort(userId);
    return {
      ok: true,
      snapshot: buildNonRunningSnapshot({
        state: "provisioning",
        workspaceKey: null,
        nowMs,
        ...activeTasks,
      }),
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "none",
    };
  }

  // An `e2b` binding can also carry `recoveryPending`: files held from a retired
  // provider. The Agent runs normally on that workspace, so its health counts.
  if (binding.phase === "recovery") {
    return {
      ok: true,
      snapshot: buildNonRunningSnapshot({
        state: "recovering",
        workspaceKey: null,
        nowMs,
      }),
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "none",
    };
  }

  if (binding.phase !== "e2b") {
    return {
      ok: true,
      snapshot: buildNonRunningSnapshot({
        state: "unavailable",
        workspaceKey: null,
        nowMs,
      }),
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "none",
    };
  }

  const sandboxId = binding.destinationId;
  let cluster;
  try {
    cluster = getE2BClusterRouting(binding.region).createCluster;
  } catch {
    return {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "region_unavailable",
    };
  }

  const workspaceKey = fingerprintE2BTarget(cluster.cluster, sandboxId);

  if (!options.bypassCache) {
    const cached = await readSharedCache(userId, sandboxId);
    if (cached) {
      const sampleAgeMs =
        cached.metrics.sampledAtMs !== null
          ? Math.max(0, nowMs - cached.metrics.sampledAtMs)
          : null;
      const stale =
        cached.state === "running" &&
        (sampleAgeMs === null || sampleAgeMs > CLOUD_HEALTH_STALE_SAMPLE_MS);

      const tempAgeMs =
        cached.tempStorage.observedAtMs !== null
          ? Math.max(0, nowMs - cached.tempStorage.observedAtMs)
          : cached.tempStorage.ageMs;
      const tempStale =
        cached.tempStorage.status === "stale" ||
        (cached.tempStorage.status === "available" &&
          tempAgeMs !== null &&
          tempAgeMs > CLOUD_HEALTH_TEMP_STORAGE_STALE_MS);
      const refreshedTempStorage =
        cached.tempStorage.status === "unavailable"
          ? cached.tempStorage
          : {
              ...cached.tempStorage,
              ageMs: tempAgeMs,
              status: tempStale ? ("stale" as const) : ("available" as const),
            };
      const processStale =
        cached.state === "running" &&
        cached.processes.observedAtMs !== null &&
        nowMs - cached.processes.observedAtMs > CLOUD_HEALTH_PROCESS_STALE_MS;

      const refreshedSnapshot: CloudHealthSnapshot = {
        ...cached,
        observedAtMs: nowMs,
        metrics: {
          ...cached.metrics,
          sampleAgeMs,
          stale,
        },
        tempStorage: refreshedTempStorage,
        processes: {
          ...cached.processes,
          stale: cached.processes.stale || processStale,
        },
        // Drop expired metric warnings when metrics crossed 90s, and drop
        // expired temp_storage warnings when tempStorage crossed 90s.
        warnings: cached.warnings.filter((w) =>
          w.resource === "temp_storage" ? !tempStale : !stale,
        ),
      };
      return {
        ok: true,
        snapshot: refreshedSnapshot,
        cacheHit: true,
        e2bApiCalls: 0,
        acquisitionFailureReason: "none",
      };
    }
  }

  const end = new Date(nowMs);
  const start = new Date(nowMs - METRICS_LOOKBACK_MS);
  const apiOpts = {
    ...cluster.connectionOptions,
    retries: 0,
    requestTimeoutMs: E2B_READ_TIMEOUT_MS,
  };

  let e2bApiCalls = 0;
  let info: SandboxInfo;
  let rawMetrics: Awaited<ReturnType<typeof Sandbox.getMetrics>> = [];

  const companionPromise = readWorkspaceHealthCompanionState(sandboxId, nowMs);
  const activeTasksPromise = readActiveTasksCountBestEffort(userId);

  const infoPromise = (() => {
    e2bApiCalls += 1;
    return Sandbox.getInfo(sandboxId, apiOpts);
  })();

  try {
    info = await infoPromise;
  } catch (error) {
    // Ensure parallel promises settle cleanly without unhandled rejections.
    void companionPromise.catch(() => null);
    void activeTasksPromise.catch(() => null);

    if (isNotFoundError(error)) {
      return {
        ok: true,
        snapshot: buildNonRunningSnapshot({
          state: "unprovisioned",
          workspaceKey,
          nowMs,
        }),
        cacheHit: false,
        e2bApiCalls,
        acquisitionFailureReason: "none",
      };
    }
    if (isTimeoutOrAbort(error, options.signal)) {
      return {
        ok: false,
        error: "timeout",
        cacheHit: false,
        e2bApiCalls,
        acquisitionFailureReason: options.signal?.aborted
          ? "aborted"
          : "provider_timeout",
      };
    }
    return {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls,
      acquisitionFailureReason: "provider_error",
    };
  }

  // Strictly scope reads to the authenticated owner before querying metrics.
  if (info.metadata?.userID !== userId) {
    void companionPromise.catch(() => null);
    void activeTasksPromise.catch(() => null);
    return {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls,
      acquisitionFailureReason: "ownership_mismatch",
    };
  }

  const state: CloudHealthWorkspaceState =
    info.state === "running"
      ? "running"
      : info.state === "paused"
        ? "paused"
        : "unavailable";

  // Only query E2B metrics when the workspace is actively running; never touch
  // or wake a paused sandbox just to inspect health.
  const metricsPromise =
    state === "running"
      ? (() => {
          e2bApiCalls += 1;
          return Sandbox.getMetrics(sandboxId, {
            ...apiOpts,
            start,
            end,
          }).catch(() => []);
        })()
      : Promise.resolve([]);

  const [metricsResult, companion, activeTasks] = await Promise.all([
    metricsPromise,
    companionPromise,
    activeTasksPromise,
  ]);
  rawMetrics = metricsResult;

  const samples: CloudHealthSample[] = rawMetrics
    .map((m) => ({
      timestampMs: parseDateMs(m.timestamp) ?? NaN,
      cpuUsedPct: m.cpuUsedPct,
      cpuCount: Number.isFinite(m.cpuCount) ? m.cpuCount : null,
      memUsedBytes: m.memUsed,
      memTotalBytes: m.memTotal,
      diskUsedBytes: m.diskUsed,
      diskTotalBytes: m.diskTotal,
    }))
    .filter((sample) => Number.isFinite(sample.timestampMs));

  const fallbackMemoryBytes =
    typeof info.memoryMB === "number" &&
    Number.isFinite(info.memoryMB) &&
    info.memoryMB > 0
      ? info.memoryMB * 1024 * 1024
      : null;

  const { metrics, warnings } = evaluateCloudHealthMetricsAndWarnings({
    state,
    samples,
    tempStorage: companion.tempStorage,
    oomKills: companion.oomKills,
    nowMs,
    fallbackCpuCount: info.cpuCount,
    fallbackMemoryBytes,
  });

  const snapshot: CloudHealthSnapshot = {
    enabled: true,
    workspaceKey,
    state,
    observedAtMs: nowMs,
    metrics,
    tempStorage: companion.tempStorage,
    uptime: {
      activeSessionStartedAtMs: parseDateMs(info.startedAt),
      workspaceCreatedAtMs: companion.workspaceCreatedAtMs,
      leaseEndsAtMs: state === "running" ? parseDateMs(info.endAt) : null,
      pausedExpiresAtMs:
        state === "paused" ? parseDateMs(info.pausedExpiresAt) : null,
    },
    processes: buildProcessInventoryView({
      sandboxState:
        state === "running"
          ? "running"
          : state === "paused"
            ? "paused"
            : "other",
      processSnapshot: companion.processSnapshot,
      activeAgentRunCount: activeTasks.activeAgentRunCount,
      activeSubagentCount: activeTasks.activeSubagentCount,
      nowMs,
    }),
    warnings,
    thresholds: defaultThresholdsMeta(),
  };

  await writeSharedCache(userId, sandboxId, snapshot);

  return {
    ok: true,
    snapshot,
    cacheHit: false,
    e2bApiCalls,
    acquisitionFailureReason: "none",
  };
}

function raceWithAbortSignal(
  promise: Promise<CloudHealthReadOutcome>,
  signal?: AbortSignal,
): Promise<CloudHealthReadOutcome> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.resolve({
      ok: false,
      error: "timeout",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "aborted",
    });
  }
  return new Promise<CloudHealthReadOutcome>((resolve, reject) => {
    const onAbort = () => {
      resolve({
        ok: false,
        error: "timeout",
        cacheHit: false,
        e2bApiCalls: 0,
        acquisitionFailureReason: "aborted",
      });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Coalesces concurrent refreshes for the same user on the same server instance,
 * paired with the 5-second shared Redis cache across instances.
 * Each caller races against its own AbortSignal so one canceled tab never
 * aborts another caller sharing the same in-flight fetch.
 */
export async function getCloudSandboxHealth(
  userId: string,
  options: { bypassCache?: boolean; signal?: AbortSignal; nowMs?: number } = {},
): Promise<CloudHealthReadOutcome> {
  if (options.signal?.aborted) {
    return {
      ok: false,
      error: "timeout",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "aborted",
    };
  }

  if (options.nowMs !== undefined) {
    return raceWithAbortSignal(
      fetchCloudSandboxHealthUncoalesced(userId, options),
      options.signal,
    );
  }

  const coalesceKey = `${userId}:${options.bypassCache ? "fresh" : "cached"}`;
  let sharedPromise = inFlightReads.get(coalesceKey);
  if (!sharedPromise) {
    sharedPromise = fetchCloudSandboxHealthUncoalesced(userId, {
      bypassCache: options.bypassCache,
    }).finally(() => {
      if (inFlightReads.get(coalesceKey) === sharedPromise) {
        inFlightReads.delete(coalesceKey);
      }
    });
    inFlightReads.set(coalesceKey, sharedPromise);
  }

  return raceWithAbortSignal(sharedPromise, options.signal);
}
