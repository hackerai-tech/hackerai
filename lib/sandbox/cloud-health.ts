import { CLOUD_WORKSPACE_SIZES } from "@/lib/ai/tools/utils/e2b-workspace-size";

/**
 * Shared pure domain model, thresholds, freshness rules, warning evaluation,
 * and privacy-safe formatting for Cloud sandbox health in the app and symmetric backend pressure-episode analytics.
 */

export const CLOUD_SANDBOX_HEALTH_FLAG = "cloud-sandbox-health-panel-v1";

export const CLOUD_HEALTH_EVENT_VERSION = 1;

/** E2B emits timestamped resource samples roughly every 5 seconds. */
export const CLOUD_HEALTH_SAMPLE_CADENCE_MS = 5_000;

/**
 * Number of consecutive recent samples required before raising a sustained
 * memory pressure warning (~15 seconds at E2B's 5s cadence). Single or
 * two-sample spikes do not alert.
 */
export const CLOUD_HEALTH_SUSTAINED_MIN_SAMPLES = 3;

/** Samples older than 90s on a running sandbox are marked stale, never current. */
export const CLOUD_HEALTH_STALE_SAMPLE_MS = 90_000;

/** Cached mount telemetry older than 90s is marked stale (matches sample freshness limit). */
export const CLOUD_HEALTH_TEMP_STORAGE_STALE_MS = 90_000;

/** Cached process snapshots older than 90s are marked stale (matches sample freshness limit). */
export const CLOUD_HEALTH_PROCESS_STALE_MS = 90_000;

/** Primary experiment evaluation window after first qualifying pressure episode. */
export const CLOUD_HEALTH_RECOVERY_WINDOW_MS = 30 * 60_000;

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/**
 * Documented warning and recovery thresholds shared verbatim between the app and
 * backend treatment/control pressure-episode tracking. CPU has none: a scan is
 * meant to keep it busy, and counting it would let a normal scan take a task's
 * single pressure episode before the memory or storage problem people see.
 */
export const CLOUD_HEALTH_THRESHOLDS = {
  memory: {
    warningPct: 85,
    criticalPct: 92,
    recoveryPct: 78,
    minSustainedSamples: CLOUD_HEALTH_SUSTAINED_MIN_SAMPLES,
  },
  disk: {
    warningPct: 85,
    criticalPct: 93,
    recoveryPct: 80,
    warningAvailableBytes: 1 * GIB,
    criticalAvailableBytes: 512 * MIB,
    recoveryAvailableBytes: Math.round(1.5 * GIB),
  },
  tempStorage: {
    warningPct: 80,
    criticalPct: 90,
    recoveryPct: 75,
    warningAvailableBytes: 128 * MIB,
    criticalAvailableBytes: 64 * MIB,
    recoveryAvailableBytes: 160 * MIB,
  },
} as const;

/** Resources that can raise a warning. */
export type CloudHealthResource = "memory" | "disk" | "temp_storage";

export type CloudHealthSeverity = "warning" | "critical";

export type CloudHealthUsageBucket =
  "lt_50" | "50_74" | "75_84" | "85_89" | "90_94" | "95_plus" | "unknown";

export type CloudHealthWorkspaceState =
  | "running"
  | "paused"
  | "provisioning"
  | "recovering"
  | "unprovisioned"
  | "unavailable";

export type CloudHealthExperimentArm = "treatment" | "control" | "unknown";

export type CloudHealthSample = {
  timestampMs: number;
  cpuUsedPct: number;
  cpuCount: number | null;
  memUsedBytes: number;
  memTotalBytes: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
};

export type TempStorageMountFsType = "tmpfs" | "disk" | "unknown";

export type TempStorageMountReading = {
  mount: "/tmp" | "/dev/shm";
  fstype: TempStorageMountFsType;
  sizeBytes: number | null;
  usedBytes: number | null;
  availableBytes: number | null;
  usedPct: number | null;
};

export type TempStorageStatus = "available" | "stale" | "unavailable";

export type TempStorageSnapshot = {
  status: TempStorageStatus;
  observedAtMs: number | null;
  ageMs: number | null;
  tmp: TempStorageMountReading;
  shm: TempStorageMountReading;
};

export type ProcessInventoryScope =
  "sandbox_processes" | "background_tasks" | "active_tasks" | "unavailable";

export type SafeProcessStatus = "running" | "sleeping" | "paused";

export type SafeProcessEntry = {
  id: string;
  /** Strictly sanitized display name (executable basename or task label, never args/env). */
  displayName: string;
  status: SafeProcessStatus;
  pid?: number;
  cpuPct?: number;
  rssBytes?: number;
  startedAtMs?: number;
};

export type ProcessInventorySnapshot = {
  scope: ProcessInventoryScope;
  label: string;
  observedAtMs: number | null;
  stale: boolean;
  items: SafeProcessEntry[];
  totalCount: number;
};

export type CloudHealthAction = "ask_agent" | "workspace_size";

export type CloudHealthWarning = {
  resource: CloudHealthResource;
  severity: CloudHealthSeverity;
  /** Stable identifier for the current resource alert, used to dedupe refreshes. */
  dedupeId: string;
  title: string;
  detail: string;
  usagePct: number | null;
  usageBucket: CloudHealthUsageBucket;
  affectedMount?: "/tmp" | "/dev/shm";
  /** The one fix offered beside the warning. */
  action: CloudHealthAction;
};

export type CloudHealthUptime = {
  /** Start of the current or most recent active session (from E2B startedAt). */
  activeSessionStartedAtMs: number | null;
  /** Immutable workspace creation timestamp when known (separate from active session). */
  workspaceCreatedAtMs: number | null;
  /** Current lease expiration when running (informational only). */
  leaseEndsAtMs: number | null;
  /** Retention expiration when paused, if provided by E2B. */
  pausedExpiresAtMs: number | null;
};

export type CloudHealthMetricsView = {
  sampledAtMs: number | null;
  sampleAgeMs: number | null;
  stale: boolean;
  sampleCount: number;
  cpuUsedPct: number | null;
  cpuCount: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  memoryUsedPct: number | null;
  oomKills: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  diskAvailableBytes: number | null;
  diskUsedPct: number | null;
};

export type CloudHealthSnapshot = {
  enabled: true;
  /** Opaque workspace identifier for reset-on-switch and analytics correlation. */
  workspaceKey: string | null;
  state: CloudHealthWorkspaceState;
  observedAtMs: number;
  metrics: CloudHealthMetricsView;
  tempStorage: TempStorageSnapshot;
  uptime: CloudHealthUptime;
  processes: ProcessInventorySnapshot;
  warnings: CloudHealthWarning[];
  thresholds: {
    memoryWarningPct: number;
    diskWarningPct: number;
    tempStorageWarningPct: number;
    sustainedMinSamples: number;
    staleSampleMs: number;
  };
};

export type CloudHealthApiResponse =
  | { enabled: false }
  | CloudHealthSnapshot
  | {
      enabled: true;
      error: "unavailable" | "timeout" | "rate_limited" | "denied";
      retryAfterSeconds?: number;
    };

export function toExperimentArm(
  decision: boolean | null | undefined,
): CloudHealthExperimentArm {
  if (decision === true) return "treatment";
  if (decision === false) return "control";
  return "unknown";
}

export function toUsageBucket(
  pct: number | null | undefined,
): CloudHealthUsageBucket {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) {
    return "unknown";
  }
  if (pct < 50) return "lt_50";
  if (pct < 75) return "50_74";
  if (pct < 85) return "75_84";
  if (pct < 90) return "85_89";
  if (pct < 95) return "90_94";
  return "95_plus";
}

const SAFE_PROCESS_NAME_CHARS = /[^a-zA-Z0-9._+-]/g;
const ENV_ASSIGNMENT_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPER_NAMES = new Set([
  "env",
  "nohup",
  "setsid",
  "timeout",
  "stdbuf",
  "nice",
  "ionice",
  "sudo",
  "exec",
  "time",
]);

const SHELL_CONTROL_TOKENS = new Set([
  "(",
  ")",
  "{",
  "}",
  ";",
  "&&",
  "||",
  "&",
  "|",
  "!",
]);

/**
 * Quote-aware shell word splitter that separates unquoted grouping and control
 * operators while keeping quoted values intact as a single token. Returns
 * `null` on unclosed quotes or trailing escapes.
 */
function tokenizeShellWordsSafely(input: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  const flush = () => {
    if (current.length > 0) {
      words.push(current);
      current = "";
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      escaping = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === "(" || ch === ")" || ch === ";" || ch === "&" || ch === "|") {
      flush();
      if ((ch === "&" || ch === "|") && input[i + 1] === ch) {
        words.push(ch + ch);
        i += 1;
      } else {
        words.push(ch);
      }
      continue;
    }
    current += ch;
  }

  if (quote !== null || escaping) return null;
  flush();
  return words;
}

/**
 * Extract a strictly bounded, privacy-safe executable display name.
 * Strips env var assignments (including quoted values), command arguments,
 * flags, URLs, and directory prefixes so secrets and command parameters never
 * reach the UI or telemetry.
 */
export function sanitizeProcessDisplayName(raw: string): string {
  if (typeof raw !== "string") return "process";
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!trimmed) return "process";
  // Substitutions embed command text that the word splitter cannot separate safely.
  if (/[`]|\$\(|<\(|>\(/.test(trimmed)) return "process";

  const tokens = tokenizeShellWordsSafely(trimmed);
  if (!tokens) return "process";

  let candidate = "";
  let sawFlagAfterWrapper = false;
  for (const token of tokens) {
    if (!token) continue;
    if (SHELL_CONTROL_TOKENS.has(token)) {
      if (candidate) return candidate;
      sawFlagAfterWrapper = false;
      continue;
    }
    if (ENV_ASSIGNMENT_TOKEN.test(token)) {
      continue;
    }
    if (token.startsWith("-")) {
      if (candidate) {
        // Wrapper flags can take a separate value argument (e.g. `sudo -p secret`,
        // `env -S 'cmd ...'`, `timeout -s KILL 30`). Return the wrapper safely
        // instead of guessing whether the next token is a flag value or binary.
        sawFlagAfterWrapper = true;
      }
      continue;
    }
    if (token.includes("://")) {
      continue;
    }
    if (/\s/.test(token)) {
      return candidate || "process";
    }
    // Wrapper option values (such as `timeout 30 python3` or `sudo -p secret`)
    // must never be returned as executable display names.
    if (
      sawFlagAfterWrapper ||
      (candidate.toLowerCase() === "timeout" &&
        /^\d+(?:\.\d+)?[smhd]?$/i.test(token))
    ) {
      if (candidate.toLowerCase() === "timeout" && !sawFlagAfterWrapper) {
        continue;
      }
      return candidate || "process";
    }
    const base = token.split(/[\\/]/).pop() ?? "";
    const cleaned = base
      .replace(/^['"`(]+|['"`),;]+$/g, "")
      .replace(SAFE_PROCESS_NAME_CHARS, "")
      .slice(0, 32);
    if (!cleaned) continue;
    if (SHELL_WRAPPER_NAMES.has(cleaned.toLowerCase())) {
      candidate = cleaned;
      continue;
    }
    return cleaned;
  }
  return candidate || "process";
}

const trimZero = (value: number): string =>
  value.toFixed(1).replace(/\.0$/, "");

/** Sizes in the units Workspace size uses, where 4 GB is 4 x 1024 MB. */
export function formatBytes(bytes: number): string {
  // Round first so 1023.9 MB reads as 1 GB, not 1024 MB.
  if (Math.round(bytes / MIB) < 1024) return `${Math.round(bytes / MIB)} MB`;
  return `${trimZero(bytes / GIB)} GB`;
}

/** "3.1" and "4 GB" for "3.1 of 4 GB"; both keep a unit when they differ. */
export function formatUsage(
  usedBytes: number,
  totalBytes: number,
): { used: string; total: string } {
  const used = formatBytes(usedBytes);
  const total = formatBytes(totalBytes);
  const unit = total.slice(-3);
  return { used: used.endsWith(unit) ? used.slice(0, -3) : used, total };
}

/** The size a workspace is sold as: a 4 GB one reports 3.8 GB to its programs. */
export function nominalMemoryBytes(totalBytes: number | null): number | null {
  return totalBytes === null
    ? null
    : Math.max(1, Math.round(totalBytes / GIB)) * GIB;
}

export function formatUptime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "Just started";
  if (minutes < 60) return `On for ${minutes} min`;
  const rest = minutes % 60;
  return `On for ${Math.floor(minutes / 60)} hr${rest ? ` ${rest} min` : ""}`;
}

export function createUnavailableTempStorageSnapshot(): TempStorageSnapshot {
  return {
    status: "unavailable",
    observedAtMs: null,
    ageMs: null,
    tmp: {
      mount: "/tmp",
      fstype: "unknown",
      sizeBytes: null,
      usedBytes: null,
      availableBytes: null,
      usedPct: null,
    },
    shm: {
      mount: "/dev/shm",
      fstype: "unknown",
      sizeBytes: null,
      usedBytes: null,
      availableBytes: null,
      usedPct: null,
    },
  };
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function computePct(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null;
  return roundOneDecimal(Math.min(100, Math.max(0, (used / total) * 100)));
}

/**
 * Count trailing consecutive samples (newest first) meeting `predicate`.
 * Samples are sorted chronologically before scanning from the latest reading.
 */
function countTrailingConsecutive(
  sortedSamples: readonly CloudHealthSample[],
  predicate: (sample: CloudHealthSample) => boolean,
): number {
  let count = 0;
  for (let i = sortedSamples.length - 1; i >= 0; i--) {
    if (predicate(sortedSamples[i])) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

export type EvaluateCloudHealthInput = {
  state: CloudHealthWorkspaceState;
  samples: readonly CloudHealthSample[];
  tempStorage: TempStorageSnapshot;
  oomKills?: number | null;
  nowMs: number;
  fallbackCpuCount?: number | null;
  fallbackMemoryBytes?: number | null;
};

export function evaluateCloudHealthMetricsAndWarnings(
  input: EvaluateCloudHealthInput,
): {
  metrics: CloudHealthMetricsView;
  warnings: CloudHealthWarning[];
} {
  const validSamples = input.samples
    .filter((sample) => Number.isFinite(sample.timestampMs))
    .slice()
    .sort((a, b) => a.timestampMs - b.timestampMs);

  const latest = validSamples.at(-1) ?? null;
  const sampledAtMs = latest ? latest.timestampMs : null;
  const rawAgeMs = sampledAtMs !== null ? input.nowMs - sampledAtMs : null;
  const sampleAgeMs =
    rawAgeMs !== null && Number.isFinite(rawAgeMs) && rawAgeMs >= 0
      ? rawAgeMs
      : null;

  const isRunning = input.state === "running";
  const stale =
    isRunning &&
    (sampleAgeMs === null || sampleAgeMs > CLOUD_HEALTH_STALE_SAMPLE_MS);

  const cpuUsedPct =
    latest && finiteNonNegative(latest.cpuUsedPct) !== null
      ? roundOneDecimal(Math.min(100, latest.cpuUsedPct))
      : null;
  const cpuCount =
    finiteNonNegative(latest?.cpuCount) ??
    finiteNonNegative(input.fallbackCpuCount);

  const memoryUsedBytes = finiteNonNegative(latest?.memUsedBytes);
  const memoryTotalBytes =
    finiteNonNegative(latest?.memTotalBytes) ??
    finiteNonNegative(input.fallbackMemoryBytes);
  const memoryUsedPct = computePct(memoryUsedBytes, memoryTotalBytes);

  const diskUsedBytes = finiteNonNegative(latest?.diskUsedBytes);
  const diskTotalBytes = finiteNonNegative(latest?.diskTotalBytes);
  const diskAvailableBytes =
    diskUsedBytes !== null && diskTotalBytes !== null
      ? Math.max(0, diskTotalBytes - diskUsedBytes)
      : null;
  const diskUsedPct = computePct(diskUsedBytes, diskTotalBytes);
  const oomKills = finiteNonNegative(input.oomKills);

  const metrics: CloudHealthMetricsView = {
    sampledAtMs,
    sampleAgeMs,
    stale,
    sampleCount: validSamples.length,
    cpuUsedPct,
    cpuCount,
    memoryUsedBytes,
    memoryTotalBytes,
    memoryUsedPct,
    oomKills,
    diskUsedBytes,
    diskTotalBytes,
    diskAvailableBytes,
    diskUsedPct,
  };

  // Never raise active resource pressure alerts from stale readings or when the
  // workspace is paused/unprovisioned/recovering.
  if (!isRunning) {
    return { metrics, warnings: [] };
  }

  const warnings: CloudHealthWarning[] = [];

  if (!stale && latest) {
    // 1. Sustained memory pressure
    const memWarnStreak = countTrailingConsecutive(validSamples, (s) => {
      const pct = computePct(
        finiteNonNegative(s.memUsedBytes),
        finiteNonNegative(s.memTotalBytes),
      );
      return pct !== null && pct >= CLOUD_HEALTH_THRESHOLDS.memory.warningPct;
    });
    const memCritStreak = countTrailingConsecutive(validSamples, (s) => {
      const pct = computePct(
        finiteNonNegative(s.memUsedBytes),
        finiteNonNegative(s.memTotalBytes),
      );
      return pct !== null && pct >= CLOUD_HEALTH_THRESHOLDS.memory.criticalPct;
    });
    if (
      memWarnStreak >= CLOUD_HEALTH_THRESHOLDS.memory.minSustainedSamples &&
      memoryUsedPct !== null
    ) {
      const severity: CloudHealthSeverity =
        memCritStreak >= CLOUD_HEALTH_THRESHOLDS.memory.minSustainedSamples
          ? "critical"
          : "warning";
      const canGrow =
        memoryTotalBytes !== null &&
        memoryTotalBytes <
          CLOUD_WORKSPACE_SIZES.performance.memoryMB * MIB * 0.75;
      warnings.push({
        resource: "memory",
        severity,
        dedupeId: `memory:${severity}`,
        title: `Memory is ${Math.round(memoryUsedPct)}% full`,
        detail: "Programs may stop if it runs out.",
        usagePct: memoryUsedPct,
        usageBucket: toUsageBucket(memoryUsedPct),
        action: canGrow ? "workspace_size" : "ask_agent",
      });
    }

    // 2. Low root disk space
    if (diskUsedPct !== null && diskAvailableBytes !== null) {
      const isCrit =
        diskUsedPct >= CLOUD_HEALTH_THRESHOLDS.disk.criticalPct ||
        diskAvailableBytes <=
          CLOUD_HEALTH_THRESHOLDS.disk.criticalAvailableBytes;
      const isWarn =
        isCrit ||
        diskUsedPct >= CLOUD_HEALTH_THRESHOLDS.disk.warningPct ||
        diskAvailableBytes <=
          CLOUD_HEALTH_THRESHOLDS.disk.warningAvailableBytes;
      if (isWarn) {
        const severity: CloudHealthSeverity = isCrit ? "critical" : "warning";
        warnings.push({
          resource: "disk",
          severity,
          dedupeId: `disk:${severity}`,
          title: fullnessTitle(
            "Disk",
            diskUsedPct,
            diskAvailableBytes,
            CLOUD_HEALTH_THRESHOLDS.disk.warningPct,
          ),
          detail: "Commands may fail if it fills up.",
          usagePct: diskUsedPct,
          usageBucket: toUsageBucket(diskUsedPct),
          action: "ask_agent",
        });
      }
    }
  }

  // 3. Memory-backed temporary storage (/tmp and /dev/shm) ONLY when reliable,
  // fresh mount data confirms a tmpfs mount is filling up, independent of root disk.
  if (input.tempStorage.status === "available") {
    const tmpfsMounts = [input.tempStorage.tmp, input.tempStorage.shm].filter(
      (m) =>
        m.fstype === "tmpfs" &&
        m.sizeBytes !== null &&
        m.sizeBytes > 0 &&
        m.usedPct !== null &&
        m.availableBytes !== null,
    );

    let worstMount: TempStorageMountReading | null = null;
    let worstSeverity: CloudHealthSeverity | null = null;

    for (const mount of tmpfsMounts) {
      const isCrit =
        mount.usedPct! >= CLOUD_HEALTH_THRESHOLDS.tempStorage.criticalPct ||
        mount.availableBytes! <=
          CLOUD_HEALTH_THRESHOLDS.tempStorage.criticalAvailableBytes;
      const isWarn =
        isCrit ||
        mount.usedPct! >= CLOUD_HEALTH_THRESHOLDS.tempStorage.warningPct ||
        mount.availableBytes! <=
          CLOUD_HEALTH_THRESHOLDS.tempStorage.warningAvailableBytes;
      if (!isWarn) continue;
      const severity: CloudHealthSeverity = isCrit ? "critical" : "warning";
      if (
        !worstMount ||
        (severity === "critical" && worstSeverity !== "critical") ||
        (severity === worstSeverity &&
          (mount.usedPct ?? 0) > (worstMount.usedPct ?? 0))
      ) {
        worstMount = mount;
        worstSeverity = severity;
      }
    }

    if (worstMount && worstSeverity) {
      warnings.push({
        resource: "temp_storage",
        severity: worstSeverity,
        dedupeId: `temp_storage:${worstMount.mount}:${worstSeverity}`,
        title: fullnessTitle(
          "Temporary storage",
          worstMount.usedPct!,
          worstMount.availableBytes!,
          CLOUD_HEALTH_THRESHOLDS.tempStorage.warningPct,
        ),
        detail: "Commands may freeze if it fills up.",
        usagePct: worstMount.usedPct,
        usageBucket: toUsageBucket(worstMount.usedPct),
        affectedMount: worstMount.mount,
        action: "ask_agent",
      });
    }
  }

  return { metrics, warnings };
}

/** Small mounts warn on space left before their percentage looks high. */
function fullnessTitle(
  label: string,
  usedPct: number,
  availableBytes: number,
  warningPct: number,
): string {
  return usedPct >= warningPct
    ? `${label} is ${Math.round(usedPct)}% full`
    : `${label} has ${formatBytes(availableBytes)} left`;
}

/** The message "Ask Agent" puts in the message box for the person to send. */
export function cloudHealthAgentPrompt(
  warning: Pick<CloudHealthWarning, "resource" | "affectedMount">,
): string {
  switch (warning.resource) {
    case "temp_storage":
      return `Temporary storage in the Cloud workspace is almost full. Delete files in ${warning.affectedMount ?? "/tmp and /dev/shm"} that nothing is using anymore, and keep anything we still need.`;
    case "disk":
      return "The Cloud workspace disk is almost full. Delete caches, build output and downloads we no longer need, keep my files and results, and tell me what you removed.";
    case "memory":
      return "The Cloud workspace is almost out of memory. Stop the programs using the most memory that we no longer need, and tell me what you stopped.";
  }
}

/**
 * Determine whether a previously warned resource has cleanly recovered below
 * its hysteresis recovery threshold (shared by the app and
 * symmetric backend recovery telemetry).
 */
export function hasResourceRecovered(
  resource: CloudHealthResource,
  metrics: CloudHealthMetricsView,
  tempStorage: TempStorageSnapshot,
  affectedMount?: "/tmp" | "/dev/shm",
): boolean {
  if (resource !== "temp_storage" && metrics.stale) return false;
  switch (resource) {
    case "memory":
      return (
        metrics.memoryUsedPct !== null &&
        metrics.memoryUsedPct < CLOUD_HEALTH_THRESHOLDS.memory.recoveryPct
      );
    case "disk":
      return (
        metrics.diskUsedPct !== null &&
        metrics.diskAvailableBytes !== null &&
        metrics.diskUsedPct < CLOUD_HEALTH_THRESHOLDS.disk.recoveryPct &&
        metrics.diskAvailableBytes >
          CLOUD_HEALTH_THRESHOLDS.disk.recoveryAvailableBytes
      );
    case "temp_storage": {
      if (tempStorage.status !== "available") return false;
      const candidateMounts = affectedMount
        ? [affectedMount === "/dev/shm" ? tempStorage.shm : tempStorage.tmp]
        : [tempStorage.tmp, tempStorage.shm];
      const tmpfsMounts = candidateMounts.filter(
        (m) =>
          m.fstype === "tmpfs" &&
          m.sizeBytes !== null &&
          m.sizeBytes > 0 &&
          m.usedPct !== null &&
          m.availableBytes !== null,
      );
      // Never treat an unknown or missing mount reading as recovered.
      if (tmpfsMounts.length === 0) return false;
      return tmpfsMounts.every(
        (m) =>
          m.usedPct! < CLOUD_HEALTH_THRESHOLDS.tempStorage.recoveryPct &&
          m.availableBytes! >
            CLOUD_HEALTH_THRESHOLDS.tempStorage.recoveryAvailableBytes,
      );
    }
  }
}
