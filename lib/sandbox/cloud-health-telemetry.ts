import { createHash } from "node:crypto";
import type { Sandbox } from "@e2b/code-interpreter";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { cloudWorkspaceSizeStateKey } from "@/lib/ai/tools/utils/cloud-workspace-sizing";
import {
  CLOUD_HEALTH_PROCESS_STALE_MS,
  CLOUD_HEALTH_TEMP_STORAGE_STALE_MS,
  createUnavailableTempStorageSnapshot,
  sanitizeProcessDisplayName,
  type ProcessInventoryScope,
  type ProcessInventorySnapshot,
  type SafeProcessEntry,
  type SafeProcessStatus,
  type TempStorageMountFsType,
  type TempStorageMountReading,
  type TempStorageSnapshot,
} from "./cloud-health";

/**
 * Companion Redis keys for Cloud sandbox health.
 *
 * IMPORTANT: Never add fields to `cloud_workspace_migration:v1:${userId}`:
 * recovery and selection validators reject unrecognized keys in that record.
 * Every piece of health metadata lives in its own bounded, per-sandbox key.
 */
export const cloudWorkspaceHealthMetaKey = (sandboxId: string) =>
  `cloud_workspace_health_meta:v1:${sandboxId}`;

export const cloudWorkspaceTempStorageStateKey = (sandboxId: string) =>
  `cloud_workspace_temp_storage_state:v1:${sandboxId}`;

export const cloudWorkspaceProcessSnapshotKey = (sandboxId: string) =>
  `cloud_workspace_process_snapshot:v1:${sandboxId}`;

export const cloudWorkspaceHealthCacheKey = (
  userId: string,
  sandboxId: string,
) => `cloud_workspace_health_cache:v1:${userId}:${sandboxId}`;

const HEALTH_META_TTL_SECONDS = 90 * 24 * 60 * 60;
const TEMP_STORAGE_TTL_SECONDS = 24 * 60 * 60;
const PROCESS_SNAPSHOT_TTL_SECONDS = 15 * 60;
const GUEST_PROBE_TIMEOUT_MS = 2_000;
const GUEST_PROBE_THROTTLE_MS = 10_000;
const MAX_STORED_PROCESSES = 12;

/**
 * Single bounded read-only probe executed ONLY on an already-connected sandbox
 * during active Agent work.
 *
 * Privacy guarantee:
 * - Reads ONLY `findmnt` / `df -k` for `/tmp` and `/dev/shm`
 * - Reads ONLY kernel metadata and `comm` (`ps -eo pid=,ppid=,vsz=,stat=,rss=,pcpu=,comm=`),
 *   NEVER command-line arguments, `/proc/PID/cmdline`, or environment variables.
 */
export const SANDBOX_HEALTH_GUEST_PROBE_SCRIPT = String.raw`
probe_mount() {
  m="$1"
  fs=$(findmnt -n -o FSTYPE -T "$m" 2>/dev/null)
  if [ -z "$fs" ]; then
    printf 'MOUNT\t%s\tunknown\t0\t0\n' "$m"
    return
  fi
  if [ "$fs" = "tmpfs" ]; then
    kind="tmpfs"
  else
    kind="disk"
  fi
  set -- $(df -k --output=size,used "$m" 2>/dev/null | tail -n 1)
  if [ -n "$1" ] && [ -n "$2" ]; then
    printf 'MOUNT\t%s\t%s\t%s\t%s\n' "$m" "$kind" "$1" "$2"
  else
    printf 'MOUNT\t%s\t%s\t0\t0\n' "$m" "$kind"
  fi
}
probe_mount /tmp
probe_mount /dev/shm
LC_ALL=C ps -eo pid=,ppid=,vsz=,stat=,rss=,pcpu=,comm= 2>/dev/null | LC_ALL=C awk '
  NF >= 7 {
    pid = $1; ppid = $2; vsz = $3; stat = $4; rss = $5; cpu = $6;
    comm = $7;
    for (i = 8; i <= NF; i++) comm = comm " " $i;
    printf "PROC\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", pid, ppid, vsz, stat, rss, cpu, comm;
  }
'
exit 0
`;

const SYSTEM_DAEMON_NAMES = new Set([
  "systemd",
  "systemd-journal",
  "systemd-udevd",
  "systemd-logind",
  "systemd-resolve",
  "systemd-resolved",
  "systemd-network",
  "systemd-timesyn",
  "chronyd",
  "init",
  "envd",
  "envd.next",
  "sshd",
  "dbus-daemon",
  "dbus-broker",
  "cron",
  "crond",
  "rsyslogd",
  "udevd",
  "agetty",
  "kthreadd",
  "kworker",
  "ksoftirqd",
  "migration",
  "rcu_sched",
  "rcu_gp",
  "ps",
  "awk",
  "findmnt",
  "df",
  "tail",
  "sh",
]);

type StoredTempMount = {
  fstype: TempStorageMountFsType;
  sizeKb: number | null;
  usedKb: number | null;
};

export type StoredTempStorageState = {
  observedAtMs: number;
  tmp: StoredTempMount;
  shm: StoredTempMount;
};

export type StoredProcessSnapshot = {
  observedAtMs: number;
  scope: "sandbox_processes" | "background_tasks";
  items: Array<SafeProcessEntry & { observedAtMs?: number }>;
  totalCount: number;
};

export type WorkspaceHealthCompanionState = {
  workspaceCreatedAtMs: number | null;
  oomKills: number | null;
  tempStorage: TempStorageSnapshot;
  processSnapshot: StoredProcessSnapshot | null;
};

const lastGuestProbeAt = new WeakMap<object, number>();
type GuestProbeObserver = (observed: {
  tempStorage: TempStorageSnapshot;
  observedAtMs: number;
}) => void;
const guestProbeInFlight = new WeakMap<
  object,
  {
    promise: Promise<void>;
    observers: Set<GuestProbeObserver>;
  }
>();

/** Opaque SHA-256 correlation ID for PostHog analytics (never raw IDs). */
export function opaqueCloudHealthId(
  namespace: string,
  rawId: string | null | undefined,
): string | null {
  if (typeof rawId !== "string" || !rawId.trim()) return null;
  try {
    return createHash("sha256")
      .update(`${namespace}:${rawId.trim()}`)
      .digest("hex");
  } catch {
    return null;
  }
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseSafeJson<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object") return raw as T;
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function toMountReading(
  mount: "/tmp" | "/dev/shm",
  stored: StoredTempMount | undefined,
): TempStorageMountReading {
  if (
    !stored ||
    (stored.fstype !== "tmpfs" &&
      stored.fstype !== "disk" &&
      stored.fstype !== "unknown")
  ) {
    return {
      mount,
      fstype: "unknown",
      sizeBytes: null,
      usedBytes: null,
      availableBytes: null,
      usedPct: null,
    };
  }
  const sizeKb = parsePositiveInt(stored.sizeKb);
  const usedKb = parsePositiveInt(stored.usedKb);
  const sizeBytes = sizeKb !== null && sizeKb > 0 ? sizeKb * 1024 : null;
  const usedBytes =
    usedKb !== null && sizeBytes !== null ? usedKb * 1024 : null;
  const availableBytes =
    sizeBytes !== null && usedBytes !== null
      ? Math.max(0, sizeBytes - usedBytes)
      : null;
  const usedPct =
    sizeBytes !== null && usedBytes !== null && sizeBytes > 0
      ? Math.round(
          Math.min(100, Math.max(0, (usedBytes / sizeBytes) * 100)) * 10,
        ) / 10
      : null;

  return {
    mount,
    fstype: stored.fstype,
    sizeBytes,
    usedBytes,
    availableBytes,
    usedPct,
  };
}

export function hydrateTempStorageSnapshot(
  stored: StoredTempStorageState | null,
  nowMs: number,
): TempStorageSnapshot {
  if (!stored || typeof stored.observedAtMs !== "number") {
    return createUnavailableTempStorageSnapshot();
  }
  const ageMs = Math.max(0, nowMs - stored.observedAtMs);
  const tmp = toMountReading("/tmp", stored.tmp);
  const shm = toMountReading("/dev/shm", stored.shm);
  const hasKnownMount = tmp.fstype !== "unknown" || shm.fstype !== "unknown";
  if (!hasKnownMount) {
    return createUnavailableTempStorageSnapshot();
  }
  const status =
    ageMs > CLOUD_HEALTH_TEMP_STORAGE_STALE_MS ? "stale" : "available";
  return {
    status,
    observedAtMs: stored.observedAtMs,
    ageMs,
    tmp,
    shm,
  };
}

/**
 * Record immutable workspace creation timestamp in a companion Redis key when
 * a new Cloud workspace is created. Never modifies workspace identity records.
 */
export async function recordWorkspaceCreatedAt(
  sandboxId: string,
  createdAtMs: number = Date.now(),
): Promise<void> {
  if (!sandboxId) return;
  try {
    const redis = createRedisClient();
    if (!redis) return;
    const key = cloudWorkspaceHealthMetaKey(sandboxId);
    await redis.set(key, JSON.stringify({ createdAtMs }), {
      nx: true,
      ex: HEALTH_META_TTL_SECONDS,
    });
  } catch {
    // Companion telemetry must never disrupt workspace creation.
  }
}

/**
 * Persist sanitized background-task process rows whenever the Agent starts or
 * lists Cloud background processes. Raw shell command labels and log paths are
 * never stored here; only sanitized executable display names and stats.
 */
export async function recordBackgroundProcessesSnapshot(
  sandboxId: string,
  processes: ReadonlyArray<{
    id: string;
    pid: number;
    startedAt: number;
    label: string;
    rssKb?: number;
    cpuPct?: number;
  }>,
  nowMs: number = Date.now(),
  options: { merge?: boolean } = {},
): Promise<void> {
  if (!sandboxId) return;
  try {
    const redis = createRedisClient();
    if (!redis) return;
    const incoming: Array<SafeProcessEntry & { observedAtMs?: number }> =
      processes.slice(0, MAX_STORED_PROCESSES).map((proc) => ({
        id: `bg:${proc.pid}`,
        displayName: sanitizeProcessDisplayName(proc.label),
        status: "running" as const,
        pid: proc.pid,
        observedAtMs: nowMs,
        ...(typeof proc.cpuPct === "number" && Number.isFinite(proc.cpuPct)
          ? { cpuPct: Math.round(proc.cpuPct * 10) / 10 }
          : {}),
        ...(typeof proc.rssKb === "number" &&
        Number.isSafeInteger(proc.rssKb) &&
        proc.rssKb >= 0
          ? { rssBytes: proc.rssKb * 1024 }
          : {}),
        ...(Number.isSafeInteger(proc.startedAt) && proc.startedAt > 0
          ? { startedAtMs: proc.startedAt }
          : {}),
      }));

    let mergedItems = incoming;
    let totalCount = processes.length;
    if (options.merge) {
      const existingRaw = await redis
        .get<unknown>(cloudWorkspaceProcessSnapshotKey(sandboxId))
        .catch(() => null);
      const existing = parseSafeJson<StoredProcessSnapshot>(existingRaw);
      if (
        existing &&
        existing.scope === "background_tasks" &&
        Array.isArray(existing.items) &&
        nowMs - existing.observedAtMs <= CLOUD_HEALTH_PROCESS_STALE_MS
      ) {
        const byId = new Map<
          string,
          SafeProcessEntry & { observedAtMs?: number }
        >();
        for (const item of existing.items) {
          if (!item || typeof item.id !== "string") continue;
          const itemObservedAt =
            typeof item.observedAtMs === "number"
              ? item.observedAtMs
              : existing.observedAtMs;
          // Preserve each retained entry's original observation age so stale
          // entries are dropped instead of silently renewed.
          if (nowMs - itemObservedAt <= CLOUD_HEALTH_PROCESS_STALE_MS) {
            byId.set(item.id, { ...item, observedAtMs: itemObservedAt });
          }
        }
        for (const item of incoming) {
          byId.set(item.id, item);
        }
        mergedItems = Array.from(byId.values()).slice(0, MAX_STORED_PROCESSES);
        totalCount = byId.size;
      }
    }

    const payload: StoredProcessSnapshot = {
      observedAtMs: nowMs,
      scope: "background_tasks",
      items: mergedItems,
      totalCount,
    };

    await redis.set(
      cloudWorkspaceProcessSnapshotKey(sandboxId),
      JSON.stringify(payload),
      { ex: PROCESS_SNAPSHOT_TTL_SECONDS },
    );
  } catch {
    // Best-effort companion telemetry only.
  }
}

function mapProcStat(stat: string): SafeProcessStatus {
  const first = stat.charAt(0).toUpperCase();
  if (first === "R" || first === "D") return "running";
  if (first === "T" || first === "t") return "paused";
  return "sleeping";
}

/** Parse bounded guest probe stdout into validated mount and sanitized process records. */
export function parseSandboxHealthGuestProbe(
  stdout: string,
  nowMs: number = Date.now(),
): {
  tempStorage: StoredTempStorageState;
  processes: StoredProcessSnapshot;
} {
  let tmp: StoredTempMount = { fstype: "unknown", sizeKb: null, usedKb: null };
  let shm: StoredTempMount = { fstype: "unknown", sizeKb: null, usedKb: null };
  const procs: Array<SafeProcessEntry & { sortScore: number }> = [];

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts[0] === "MOUNT" && parts.length >= 5) {
      const [, mountPath, kind, sizeStr, usedStr] = parts;
      const fstype: TempStorageMountFsType =
        kind === "tmpfs" ? "tmpfs" : kind === "disk" ? "disk" : "unknown";
      const sizeKb = parsePositiveInt(sizeStr);
      const usedKb = parsePositiveInt(usedStr);
      const record: StoredTempMount = {
        fstype,
        sizeKb: sizeKb && sizeKb > 0 ? sizeKb : null,
        usedKb: sizeKb && sizeKb > 0 ? usedKb : null,
      };
      if (mountPath === "/tmp") tmp = record;
      if (mountPath === "/dev/shm") shm = record;
      continue;
    }

    if (parts[0] === "PROC" && parts.length >= 6) {
      let pidStr: string;
      let ppid: number | null = null;
      let vsz: number | null = null;
      let statStr: string;
      let rssStr: string;
      let cpuStr: string;
      let commRaw: string;

      if (parts.length >= 8) {
        [, pidStr, , , statStr, rssStr, cpuStr, commRaw] = parts;
        ppid = parsePositiveInt(parts[2]);
        vsz = parsePositiveInt(parts[3]);
      } else {
        [, pidStr, statStr, rssStr, cpuStr, commRaw] = parts;
      }

      const pid = parsePositiveInt(pidStr);
      if (pid === null || pid <= 2) continue;
      // Exclude Linux kernel threads (kthreadd children have ppid === 2 and
      // kernel threads have vsz === 0, whereas `ps -o comm=` omits brackets),
      // bracketed names, and zombie processes.
      if (
        ppid === 2 ||
        vsz === 0 ||
        commRaw.startsWith("[") ||
        statStr.startsWith("Z")
      ) {
        continue;
      }
      const displayName = sanitizeProcessDisplayName(commRaw);
      if (SYSTEM_DAEMON_NAMES.has(displayName.toLowerCase())) continue;

      const rssKb = parsePositiveInt(rssStr);
      const cpuParsed = /^\d+(?:\.\d+)?$/.test(cpuStr) ? Number(cpuStr) : NaN;
      const cpuPct =
        Number.isFinite(cpuParsed) && cpuParsed >= 0 && cpuParsed <= 10_000
          ? Math.round(cpuParsed * 10) / 10
          : undefined;
      const rssBytes =
        rssKb !== null && rssKb <= 1_000_000_000 ? rssKb * 1024 : undefined;
      const status = mapProcStat(statStr);

      procs.push({
        id: `pid:${pid}`,
        displayName,
        status,
        pid,
        ...(cpuPct !== undefined ? { cpuPct } : {}),
        ...(rssBytes !== undefined ? { rssBytes } : {}),
        sortScore:
          (status === "running" ? 1_000_000 : 0) +
          (cpuPct ?? 0) * 1_000 +
          (rssKb ?? 0) / 1024,
      });
    }
  }

  procs.sort(
    (a, b) => b.sortScore - a.sortScore || (a.pid ?? 0) - (b.pid ?? 0),
  );
  const totalCount = procs.length;
  const items: SafeProcessEntry[] = procs
    .slice(0, MAX_STORED_PROCESSES)
    .map(({ sortScore: _score, ...entry }) => entry);

  return {
    tempStorage: { observedAtMs: nowMs, tmp, shm },
    processes: {
      observedAtMs: nowMs,
      scope: "sandbox_processes",
      items,
      totalCount,
    },
  };
}

/**
 * Capture mount and sanitized process telemetry from an ALREADY-CONNECTED E2B
 * sandbox without ever waking paused workspaces or blocking Agent commands.
 */
export function observeConnectedSandboxHealthSnapshot(
  sandbox: Pick<Sandbox, "sandboxId" | "commands">,
  options?: {
    force?: boolean;
    afterSettled?: boolean;
    signal?: AbortSignal;
    onObserved?: GuestProbeObserver;
  },
): Promise<void> {
  if (process.env.CLOUD_SANDBOX_HEALTH_PROBE_DISABLED === "true") {
    return Promise.resolve();
  }
  if (!sandbox?.sandboxId || typeof sandbox.commands?.run !== "function") {
    return Promise.resolve();
  }
  if (options?.signal?.aborted) {
    return Promise.resolve();
  }
  const now = Date.now();
  const existing = guestProbeInFlight.get(sandbox);
  if (existing) {
    if (options?.afterSettled) {
      return existing.promise.then(() => {
        if (options.signal?.aborted) return;
        return observeConnectedSandboxHealthSnapshot(sandbox, {
          force: true,
          signal: options.signal,
          onObserved: options.onObserved,
        });
      });
    }
    if (options?.onObserved) {
      existing.observers.add(options.onObserved);
    }
    return existing.promise;
  }
  if (
    !options?.force &&
    now - (lastGuestProbeAt.get(sandbox) ?? -Infinity) < GUEST_PROBE_THROTTLE_MS
  ) {
    return Promise.resolve();
  }
  lastGuestProbeAt.set(sandbox, now);

  const observers = new Set<GuestProbeObserver>();
  if (options?.onObserved) {
    observers.add(options.onObserved);
  }

  let entry!: {
    promise: Promise<void>;
    observers: Set<GuestProbeObserver>;
  };

  const task = (async () => {
    const result = await sandbox.commands.run(
      SANDBOX_HEALTH_GUEST_PROBE_SCRIPT,
      {
        timeoutMs: GUEST_PROBE_TIMEOUT_MS,
        requestTimeoutMs: GUEST_PROBE_TIMEOUT_MS,
      },
    );
    const observedAtMs = Date.now();
    const parsed = parseSandboxHealthGuestProbe(
      result.stdout ?? "",
      observedAtMs,
    );
    const hydratedTempStorage = hydrateTempStorageSnapshot(
      parsed.tempStorage,
      observedAtMs,
    );
    for (const observer of observers) {
      try {
        observer({
          tempStorage: hydratedTempStorage,
          observedAtMs,
        });
      } catch {
        // Observer callbacks must never disrupt telemetry persistence.
      }
    }
    const redis = createRedisClient();
    if (!redis) return;
    const pipeline = redis.pipeline();
    pipeline.set(
      cloudWorkspaceTempStorageStateKey(sandbox.sandboxId),
      JSON.stringify(parsed.tempStorage),
      { ex: TEMP_STORAGE_TTL_SECONDS },
    );
    pipeline.set(
      cloudWorkspaceProcessSnapshotKey(sandbox.sandboxId),
      JSON.stringify(parsed.processes),
      { ex: PROCESS_SNAPSHOT_TTL_SECONDS },
    );
    await pipeline.exec();
  })()
    .catch(() => {
      // Guest telemetry is strictly best-effort and must never disrupt Agent work.
    })
    .finally(() => {
      if (guestProbeInFlight.get(sandbox) === entry) {
        guestProbeInFlight.delete(sandbox);
      }
    });

  entry = { promise: task, observers };
  guestProbeInFlight.set(sandbox, entry);
  return task;
}

/**
 * Passive, zero-wake read of companion Redis telemetry for one workspace.
 */
export async function readWorkspaceHealthCompanionState(
  sandboxId: string,
  nowMs: number = Date.now(),
): Promise<WorkspaceHealthCompanionState> {
  const fallback: WorkspaceHealthCompanionState = {
    workspaceCreatedAtMs: null,
    oomKills: null,
    tempStorage: createUnavailableTempStorageSnapshot(),
    processSnapshot: null,
  };
  const redis = createRedisClient();
  if (!redis || !sandboxId) return fallback;

  try {
    const [metaRaw, tempRaw, procRaw, sizeHash] = await Promise.all([
      redis.get<unknown>(cloudWorkspaceHealthMetaKey(sandboxId)),
      redis.get<unknown>(cloudWorkspaceTempStorageStateKey(sandboxId)),
      redis.get<unknown>(cloudWorkspaceProcessSnapshotKey(sandboxId)),
      redis.hgetall<Record<string, unknown>>(
        cloudWorkspaceSizeStateKey(sandboxId),
      ),
    ]);

    const meta = parseSafeJson<{ createdAtMs?: unknown }>(metaRaw);
    const tempStored = parseSafeJson<StoredTempStorageState>(tempRaw);
    const procStored = parseSafeJson<StoredProcessSnapshot>(procRaw);

    const workspaceCreatedAtMs = parsePositiveInt(meta?.createdAtMs);
    const oomKills = parsePositiveInt(sizeHash?.oom_kills);
    const tempStorage = hydrateTempStorageSnapshot(tempStored, nowMs);

    let processSnapshot: StoredProcessSnapshot | null = null;
    if (
      procStored &&
      typeof procStored.observedAtMs === "number" &&
      (procStored.scope === "sandbox_processes" ||
        procStored.scope === "background_tasks") &&
      Array.isArray(procStored.items)
    ) {
      const freshItems = procStored.items.filter((item) => {
        const itemObs =
          typeof item.observedAtMs === "number"
            ? item.observedAtMs
            : procStored.observedAtMs;
        return nowMs - itemObs <= CLOUD_HEALTH_PROCESS_STALE_MS;
      });
      const sourceItems = freshItems.length > 0 ? freshItems : procStored.items;
      const effectiveObservedAtMs =
        freshItems.length > 0
          ? Math.min(
              ...freshItems.map((i) =>
                typeof i.observedAtMs === "number"
                  ? i.observedAtMs
                  : procStored.observedAtMs,
              ),
            )
          : procStored.observedAtMs;
      const droppedCount = Math.max(
        0,
        procStored.items.length - freshItems.length,
      );
      const rawTotal =
        parsePositiveInt(procStored.totalCount) ?? procStored.items.length;
      const adjustedTotal =
        freshItems.length > 0
          ? Math.max(freshItems.length, rawTotal - droppedCount)
          : rawTotal;
      processSnapshot = {
        observedAtMs: effectiveObservedAtMs,
        scope: procStored.scope,
        items: sourceItems.slice(0, MAX_STORED_PROCESSES).map((item) => ({
          id: String(item.id ?? "proc"),
          displayName: sanitizeProcessDisplayName(item.displayName),
          status:
            item.status === "running" ||
            item.status === "sleeping" ||
            item.status === "paused"
              ? item.status
              : "running",
          ...(parsePositiveInt(item.pid) !== null
            ? { pid: parsePositiveInt(item.pid)! }
            : {}),
          ...(typeof item.cpuPct === "number" && Number.isFinite(item.cpuPct)
            ? { cpuPct: item.cpuPct }
            : {}),
          ...(parsePositiveInt(item.rssBytes) !== null
            ? { rssBytes: parsePositiveInt(item.rssBytes)! }
            : {}),
          ...(parsePositiveInt(item.startedAtMs) !== null
            ? { startedAtMs: parsePositiveInt(item.startedAtMs)! }
            : {}),
        })),
        totalCount: adjustedTotal,
      };
    }

    return {
      workspaceCreatedAtMs,
      oomKills,
      tempStorage,
      processSnapshot,
    };
  } catch {
    return fallback;
  }
}

export function buildProcessInventoryView(args: {
  sandboxState: "running" | "paused" | "other";
  processSnapshot: StoredProcessSnapshot | null;
  activeAgentRunCount: number;
  activeSubagentCount: number;
  nowMs: number;
}): ProcessInventorySnapshot {
  const activeTaskItems: SafeProcessEntry[] = [];
  if (args.activeAgentRunCount > 0) {
    activeTaskItems.push({
      id: "task:agent",
      displayName:
        args.activeAgentRunCount === 1
          ? "Agent task"
          : `${args.activeAgentRunCount} Agent tasks`,
      status: args.sandboxState === "paused" ? "paused" : "running",
    });
  }
  if (args.activeSubagentCount > 0) {
    activeTaskItems.push({
      id: "task:subagents",
      displayName:
        args.activeSubagentCount === 1
          ? "Subagent task"
          : `${args.activeSubagentCount} Subagent tasks`,
      status: args.sandboxState === "paused" ? "paused" : "running",
    });
  }

  if (args.sandboxState === "paused") {
    const frozenItems = (args.processSnapshot?.items ?? []).map((item) => ({
      ...item,
      status: "paused" as const,
    }));
    const scope: ProcessInventoryScope =
      args.processSnapshot?.scope === "sandbox_processes"
        ? "sandbox_processes"
        : args.processSnapshot?.scope === "background_tasks"
          ? "background_tasks"
          : "unavailable";
    return {
      scope,
      label:
        scope === "background_tasks"
          ? "Background tasks (paused)"
          : "Paused workspace processes",
      observedAtMs: args.processSnapshot?.observedAtMs ?? null,
      stale: false,
      items: frozenItems,
      totalCount: args.processSnapshot?.totalCount ?? frozenItems.length,
    };
  }

  if (args.sandboxState !== "running") {
    return {
      scope: activeTaskItems.length > 0 ? "active_tasks" : "unavailable",
      label: activeTaskItems.length > 0 ? "Active tasks" : "Processes",
      observedAtMs: null,
      stale: false,
      items: activeTaskItems,
      totalCount: activeTaskItems.length,
    };
  }

  const snap = args.processSnapshot;
  const snapAgeMs = snap ? Math.max(0, args.nowMs - snap.observedAtMs) : null;
  const snapFresh =
    snap !== null &&
    snapAgeMs !== null &&
    snapAgeMs <= CLOUD_HEALTH_PROCESS_STALE_MS;

  if (snap && snapFresh) {
    const label =
      snap.scope === "sandbox_processes"
        ? "Running processes"
        : "Background tasks";
    return {
      scope: snap.scope,
      label,
      observedAtMs: snap.observedAtMs,
      stale: false,
      items: snap.items,
      totalCount: snap.totalCount,
    };
  }

  if (activeTaskItems.length > 0) {
    return {
      scope: "active_tasks",
      label: "Active tasks",
      observedAtMs: args.nowMs,
      stale: false,
      items: activeTaskItems,
      totalCount: args.activeAgentRunCount + args.activeSubagentCount,
    };
  }

  if (snap) {
    return {
      scope: snap.scope,
      label:
        snap.scope === "sandbox_processes"
          ? "Running processes"
          : "Background tasks",
      observedAtMs: snap.observedAtMs,
      stale: true,
      items: snap.items,
      totalCount: snap.totalCount,
    };
  }

  return {
    scope: "unavailable",
    label: "Background tasks",
    observedAtMs: null,
    stale: false,
    items: [],
    totalCount: 0,
  };
}
