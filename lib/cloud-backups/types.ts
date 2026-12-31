import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";

/**
 * Dedicated PostHog rollout flag for automatic Cloud workspace backups and
 * separate-copy restore (HAC-363). Independent of HAC-204 customer recovery.
 */
export const CLOUD_WORKSPACE_BACKUPS_FLAG = "cloud-workspace-auto-backups-v1";

export const CLOUD_BACKUP_EVENT_VERSION = 1;

export const CLOUD_BACKUP_DISCLOSURE_VERSION = 1;

/** Keep at most 3 verified automatic backups per workspace. */
export const MAX_VERIFIED_BACKUPS_PER_WORKSPACE = 3;

/** Each verified automatic backup expires after 30 days. */
export const CLOUD_BACKUP_RETENTION_DAYS = 30;
export const CLOUD_BACKUP_RETENTION_MS =
  CLOUD_BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** One restored copy for each of the backups kept per workspace. */
export const MAX_RESTORED_COPIES = 3;

/**
 * Enough to try each kept backup twice. Failed attempts count too, so the
 * window is short: an outage must not keep a user from their files for a day.
 */
export const MAX_RESTORE_ATTEMPTS_PER_WINDOW = 6;
export const RESTORE_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;

/** Primary experiment evaluation window after first qualifying resume failure. */
export const CLOUD_BACKUP_FAILURE_RECOVERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Stale threshold after which an interrupted restore claim can be retried. */
export const RESTORE_CLAIM_STALE_MS = 5 * 60 * 1000;

/** Deterministic prefix isolating automatic user backups from HAC-204 incident snapshots. */
export const AUTOMATIC_BACKUP_SNAPSHOT_PREFIX = "hac-wsb-";

export type CloudBackupExperimentArm = "treatment" | "control" | "unknown";

export type CloudBackupStatus = "verified" | "pending_delete";

export type CloudBackupConfig = {
  enabled: boolean;
  disclosureVersion: number;
  enabledAtMs?: number;
  updatedAtMs: number;
};

/**
 * Persisted automatic filesystem backup record.
 * Never exposed with raw snapshotId to analytics; UI only sees opaque backupId,
 * timestamps, region, and status.
 */
export type WorkspaceBackupRecord = {
  backupId: string;
  kind: "automatic_filesystem";
  snapshotId: string;
  snapshotName: string;
  sourceSandboxId: string;
  region: TriggerRunRegion;
  cluster: E2BCluster;
  template: string;
  sandboxVersion: string;
  utcDay: string;
  createdAtMs: number;
  verifiedAtMs: number;
  expiresAtMs: number;
  durationMs: number;
  status: CloudBackupStatus;
  /** Originating Convex deployment URL (used by Preview scheduled cleanup). */
  convexUrl?: string;
  /** Marked for automatic pruning once no restored workspace copy uses it. */
  pruneWhenUnused?: boolean;
  /** Restored workspace IDs observed holding this snapshot when E2B refused delete. */
  holdingRestoredSandboxIds?: string[];
};

/**
 * Durable record written BEFORE `Sandbox.createSnapshot` so crashed, timed-out,
 * or unverified snapshot attempts remain discoverable for both scheduled sweep
 * cleanup and workspace/account deletion even if the snapshot ID is unknown or
 * the source sandbox has already been deleted.
 */
export type PendingBackupAttemptRecord = {
  attemptId: string;
  kind: "automatic_filesystem";
  snapshotName: string;
  snapshotId?: string;
  sourceSandboxId: string;
  region: TriggerRunRegion;
  cluster: E2BCluster;
  utcDay: string;
  status: "in_progress" | "uncertain";
  startedAtMs: number;
  updatedAtMs: number;
  cleanupAfterMs: number;
  expiresAtMs: number;
  /** Originating Convex deployment URL (used by Preview scheduled cleanup). */
  convexUrl?: string;
};

/** Public client-safe view of a single backup (never exposes raw snapshotId). */
export type PublicWorkspaceBackup = {
  backupId: string;
  region: TriggerRunRegion;
  utcDay: string;
  createdAtMs: number;
  verifiedAtMs: number;
  expiresAtMs: number;
  sourceWorkspaceShortId: string;
  matchesCurrentWorkspace: boolean;
  expired?: boolean;
  retainedByRestoredCopy?: boolean;
  holdingWorkspaceShortIds?: string[];
};

export type CloudBackupRestoreStatus =
  "idle" | "restoring" | "verified" | "failed";

export type WorkspaceBackupRestoreState = {
  token: string;
  backupId: string;
  sourceSandboxId: string;
  region: TriggerRunRegion;
  cluster: E2BCluster;
  status: Exclude<CloudBackupRestoreStatus, "idle">;
  startedAtMs: number;
  updatedAtMs: number;
  restoredSandboxId?: string;
  checksPassedAtMs?: number;
  restoredAtMs?: number;
  switchedAtMs?: number;
  sourceUnavailableAtRequest: boolean;
  failureReason?: CloudBackupRestoreFailureReason;
};

export type PublicBackupRestoreState = {
  token: string;
  backupId: string;
  region: TriggerRunRegion;
  status: Exclude<CloudBackupRestoreStatus, "idle">;
  startedAtMs: number;
  updatedAtMs: number;
  restoredWorkspaceId?: string;
  restoredWorkspaceShortId?: string;
  restoredAtMs?: number;
  switchedAtMs?: number;
  failureReason?: CloudBackupRestoreFailureReason;
};

/** A restored copy the user can delete to make room for another. */
export type PublicRestoredCopy = {
  id: string;
  shortId: string;
  region: TriggerRunRegion;
  lastStartedAtMs?: number;
};

export type CloudBackupRunOutcome =
  | "verified"
  | "reconciled_verified"
  | "skipped_flag_disabled"
  | "skipped_not_enabled"
  | "skipped_writes_disabled"
  | "skipped_region_disabled"
  | "skipped_already_backed_up_today"
  | "skipped_busy_active_tasks"
  | "skipped_busy_background_work"
  | "skipped_workspace_not_bound"
  | "skipped_recovery_or_cleanup"
  | "skipped_paused"
  | "skipped_unhealthy"
  | "skipped_unrecognized_metadata"
  | "skipped_unsupported_envd"
  | "skipped_lock_conflict"
  | "failed_filesystem_snapshot_disabled"
  | "failed_unsupported_node"
  | "failed_state_transition"
  | "failed_verification"
  | "failed_uncertain_timeout"
  | "failed_provider_error";

export type CloudBackupRestoreFailureReason =
  | "backup_not_found"
  | "backup_expired"
  | "snapshot_missing"
  | "entitlement_denied"
  | "evidence_hold"
  | "region_unavailable"
  | "network_unavailable"
  | "create_failed"
  | "verification_failed"
  | "ownership_mismatch"
  | "pause_failed"
  | "restore_in_progress"
  | "copy_limit"
  | "attempt_limit"
  | "limits_unavailable"
  | "workspaces_deleted";

export type CloudBackupViewResponse =
  | { enabled: false }
  | {
      enabled: true;
      writesPaused: boolean;
      config: CloudBackupConfig;
      currentWorkspaceRegion: TriggerRunRegion | null;
      currentWorkspaceUnavailable: boolean;
      lastSuccessfulBackupAtMs: number | null;
      backups: PublicWorkspaceBackup[];
      restore: PublicBackupRestoreState | null;
      limits: {
        maxPerWorkspace: number;
        retentionDays: number;
      };
    };

export type CloudBackupAgeBucket =
  "none" | "lt_6h" | "6h_24h" | "1d_3d" | "3d_7d" | "7d_30d" | "gt_30d";

export type CloudBackupDurationBucket =
  "lt_5s" | "5s_15s" | "15s_30s" | "30s_60s" | "60s_120s" | "gt_120s";

export function toBackupExperimentArm(
  decision: boolean | null | undefined,
): CloudBackupExperimentArm {
  if (decision === true) return "treatment";
  if (decision === false) return "control";
  return "unknown";
}

export function formatUtcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function toBackupAgeBucket(
  latestBackupAtMs: number | null | undefined,
  nowMs: number = Date.now(),
): CloudBackupAgeBucket {
  if (
    typeof latestBackupAtMs !== "number" ||
    !Number.isFinite(latestBackupAtMs)
  ) {
    return "none";
  }
  const ageHours = Math.max(0, nowMs - latestBackupAtMs) / (60 * 60 * 1000);
  if (ageHours < 6) return "lt_6h";
  if (ageHours < 24) return "6h_24h";
  if (ageHours < 72) return "1d_3d";
  if (ageHours < 168) return "3d_7d";
  if (ageHours <= 720) return "7d_30d";
  return "gt_30d";
}

export function toDurationBucket(
  durationMs: number,
): CloudBackupDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "lt_5s";
  const sec = durationMs / 1000;
  if (sec < 5) return "lt_5s";
  if (sec < 15) return "5s_15s";
  if (sec < 30) return "15s_30s";
  if (sec < 60) return "30s_60s";
  if (sec < 120) return "60s_120s";
  return "gt_120s";
}

export function shortWorkspaceId(sandboxId: string): string {
  return sandboxId.length > 6 ? sandboxId.slice(-6) : sandboxId;
}

export function isAutomaticBackupSnapshotName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.startsWith(AUTOMATIC_BACKUP_SNAPSHOT_PREFIX) &&
    /^hac-wsb-[a-f0-9]{16}-\d{8}$/.test(name)
  );
}
