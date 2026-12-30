/**
 * Shared pure domain model, thresholds, freshness rules, warning evaluation,
 * and privacy-safe formatting for Cloud sandbox health in the Computer panel
 * and symmetric backend pressure-episode analytics.
 */

export const CLOUD_SANDBOX_HEALTH_FLAG = "cloud-sandbox-health-panel-v1";

export const CLOUD_HEALTH_EVENT_VERSION = 1;

/** E2B emits timestamped resource samples roughly every 5 seconds. */
export const CLOUD_HEALTH_SAMPLE_CADENCE_MS = 5_000;

/**
 * Number of consecutive recent samples required before raising a sustained CPU
 * or memory pressure warning (~15 seconds at E2B's 5s cadence). Single or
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
 * Documented warning and recovery thresholds shared verbatim between the
 * Computer panel UI and backend treatment/control pressure-episode tracking.
 */
export const CLOUD_HEALTH_THRESHOLDS = {
  cpu: {
    warningPct: 90,
    criticalPct: 98,
    recoveryPct: 80,
    minSustainedSamples: CLOUD_HEALTH_SUSTAINED_MIN_SAMPLES,
  },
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

export type CloudHealthResource = "cpu" | "memory" | "disk" | "temp_storage";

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

export type CloudHealthNextStepAction = "workspace_size" | "data_controls";

export type CloudHealthWarning = {
  resource: CloudHealthResource;
  severity: CloudHealthSeverity;
  /** Stable identifier for the current resource alert, used to dedupe refreshes. */
  dedupeId: string;
  title: string;
  detail: string;
  nextStep: string;
  usagePct: number | null;
  usageBucket: CloudHealthUsageBucket;
  affectedMount?: "/tmp" | "/dev/shm";
  action?: CloudHealthNextStepAction;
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
    cpuWarningPct: number;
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
    if (
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|"
    ) {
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
    if (ENV_ASSIGNMENT_TOKEN.test(token) || token.includes("=")) {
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

export function formatBytesBinary(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "Unavailable";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(0)} KiB`;
  if (bytes < GIB) {
    const mib = bytes / MIB;
    return `${mib >= 100 ? Math.round(mib) : mib.toFixed(1)} MiB`;
  }
  const gib = bytes / GIB;
  return `${gib >= 10 ? gib.toFixed(1) : gib.toFixed(2)} GiB`;
}

export function formatDurationShort(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return "Unavailable";
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 && totalMinutes < 5
      ? `${totalMinutes}m ${seconds}s`
      : `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function formatRelativeAge(ageMs: number | null | undefined): string {
  if (typeof ageMs !== "number" || !Number.isFinite(ageMs) || ageMs < 0) {
    return "unknown";
  }
  if (ageMs < 5_000) return "just now";
  return `${formatDurationShort(ageMs)} ago`;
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
    // 1. Sustained CPU pressure
    const cpuWarnStreak = countTrailingConsecutive(
      validSamples,
      (s) =>
        Number.isFinite(s.cpuUsedPct) &&
        s.cpuUsedPct >= CLOUD_HEALTH_THRESHOLDS.cpu.warningPct,
    );
    const cpuCritStreak = countTrailingConsecutive(
      validSamples,
      (s) =>
        Number.isFinite(s.cpuUsedPct) &&
        s.cpuUsedPct >= CLOUD_HEALTH_THRESHOLDS.cpu.criticalPct,
    );
    if (
      cpuWarnStreak >= CLOUD_HEALTH_THRESHOLDS.cpu.minSustainedSamples &&
      cpuUsedPct !== null
    ) {
      const severity: CloudHealthSeverity =
        cpuCritStreak >= CLOUD_HEALTH_THRESHOLDS.cpu.minSustainedSamples
          ? "critical"
          : "warning";
      warnings.push({
        resource: "cpu",
        severity,
        dedupeId: `cpu:${severity}`,
        title: severity === "critical" ? "CPU saturated" : "High CPU usage",
        detail: `Sustained at ${Math.round(cpuUsedPct)}% across recent samples.`,
        nextStep:
          "Wait for active scans to finish, or ask the Agent to stop unneeded background tasks.",
        usagePct: cpuUsedPct,
        usageBucket: toUsageBucket(cpuUsedPct),
        action: "workspace_size",
      });
    }

    // 2. Sustained memory pressure (or observed OOM kills while memory stays elevated)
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
      const oomSuffix =
        oomKills && oomKills > 0
          ? ` (${oomKills} out-of-memory ${oomKills === 1 ? "kill" : "kills"} recorded)`
          : "";
      warnings.push({
        resource: "memory",
        severity,
        dedupeId: `memory:${severity}`,
        title:
          severity === "critical"
            ? "Memory nearly exhausted"
            : "High memory usage",
        detail: `Sustained at ${Math.round(memoryUsedPct)}% (${formatBytesBinary(memoryUsedBytes)} / ${formatBytesBinary(memoryTotalBytes)})${oomSuffix}.`,
        nextStep:
          "Ask the Agent to stop memory-heavy tools, or switch Workspace size to Performance for the next resume.",
        usagePct: memoryUsedPct,
        usageBucket: toUsageBucket(memoryUsedPct),
        action: "workspace_size",
      });
    }

    // 3. Low root disk space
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
          title:
            severity === "critical"
              ? "Disk space critically low"
              : "Low disk space",
          detail: `${formatBytesBinary(diskAvailableBytes)} available (${Math.round(diskUsedPct)}% used).`,
          nextStep:
            "Ask the Agent to remove large temporary or build files before running more tools.",
          usagePct: diskUsedPct,
          usageBucket: toUsageBucket(diskUsedPct),
        });
      }
    }
  }

  // 4. Memory-backed temporary storage (/tmp and /dev/shm) ONLY when reliable,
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
      const mountLabel =
        worstMount.mount === "/dev/shm"
          ? "Shared memory (/dev/shm)"
          : "Temporary storage (/tmp)";
      warnings.push({
        resource: "temp_storage",
        severity: worstSeverity,
        dedupeId: `temp_storage:${worstMount.mount}:${worstSeverity}`,
        title: `${mountLabel} nearly full`,
        detail: `${Math.round(worstMount.usedPct!)}% used (${formatBytesBinary(worstMount.availableBytes)} free of ${formatBytesBinary(worstMount.sizeBytes)} tmpfs).`,
        nextStep: `Ask the Agent to clear large files in ${worstMount.mount} so the workspace does not freeze.`,
        usagePct: worstMount.usedPct,
        usageBucket: toUsageBucket(worstMount.usedPct),
        affectedMount: worstMount.mount,
      });
    }
  }

  return { metrics, warnings };
}

/**
 * Determine whether a previously warned resource has cleanly recovered below
 * its hysteresis recovery threshold (used for both UI recovery notices and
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
    case "cpu":
      return (
        metrics.cpuUsedPct !== null &&
        metrics.cpuUsedPct < CLOUD_HEALTH_THRESHOLDS.cpu.recoveryPct
      );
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
