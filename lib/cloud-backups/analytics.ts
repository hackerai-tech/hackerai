import { createHash } from "node:crypto";
import { phLogger } from "@/lib/posthog/server";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import { fingerprintE2BTarget } from "@/lib/ai/tools/utils/e2b-target-fingerprint";
import {
  CLOUD_BACKUP_EVENT_VERSION,
  CLOUD_WORKSPACE_BACKUPS_FLAG,
  toBackupAgeBucket,
  toDurationBucket,
  type CloudBackupExperimentArm,
  type CloudBackupRestoreFailureReason,
  type CloudBackupRunOutcome,
} from "./types";

/**
 * Privacy-safe analytics for automatic Cloud workspace backups (HAC-363).
 *
 * Strict privacy guarantees:
 * - Uses opaque SHA-256 correlation IDs and workspace fingerprints only.
 * - Uses bounded enums, age buckets, and duration buckets only.
 * - Never sends file contents, filenames, paths, commands, credentials, or
 *   raw provider snapshot IDs.
 * - Marks QA/internal accounts via bounded `is_qa_traffic` flag so dashboards
 *   can exclude QA cleanly.
 */

export function opaqueBackupCorrelationId(
  namespace: string,
  value: string,
): string {
  return createHash("sha256").update(`${namespace}:${value}`).digest("hex");
}

function isQaTraffic(userId: string): boolean {
  const qaList = (process.env.CLOUD_BACKUPS_QA_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return qaList.includes(userId);
}

function baseBackupEventProps(userId: string) {
  return {
    userId,
    flag_key: CLOUD_WORKSPACE_BACKUPS_FLAG,
    is_qa_traffic: isQaTraffic(userId),
    event_version: CLOUD_BACKUP_EVENT_VERSION,
    $process_person_profile: false,
  };
}

export function trackBackupAssignment(args: {
  userId: string;
  arm: CloudBackupExperimentArm;
  cluster: E2BCluster | null;
  sandboxId: string | null;
  region: TriggerRunRegion | null;
  backupsEnabled: boolean;
  verifiedBackupCount: number;
  latestBackupAtMs: number | null;
  nowMs?: number;
}): void {
  const workspaceFingerprint = fingerprintE2BTarget(
    args.cluster,
    args.sandboxId,
  );
  phLogger.event("cloud_workspace_backup_assigned", {
    ...baseBackupEventProps(args.userId),
    experiment_arm: args.arm,
    backups_enabled: args.backupsEnabled,
    verified_backup_count: args.verifiedBackupCount,
    latest_backup_age_bucket: toBackupAgeBucket(
      args.latestBackupAtMs,
      args.nowMs,
    ),
    ...(args.region ? { region: args.region } : {}),
    ...(workspaceFingerprint
      ? { workspace_fingerprint: workspaceFingerprint }
      : {}),
  });
}

export function trackBackupAttemptCompleted(args: {
  userId: string;
  attemptId: string;
  outcome: CloudBackupRunOutcome;
  region: TriggerRunRegion;
  cluster: E2BCluster;
  sandboxId: string;
  durationMs: number;
  verifiedBackupCount: number;
  rotatedCount: number;
}): void {
  const workspaceFingerprint = fingerprintE2BTarget(
    args.cluster,
    args.sandboxId,
  );
  phLogger.event("cloud_workspace_backup_completed", {
    ...baseBackupEventProps(args.userId),
    attempt_correlation_id: opaqueBackupCorrelationId(
      "cloud-backup-attempt:v1",
      args.attemptId,
    ),
    outcome: args.outcome,
    region: args.region,
    duration_bucket: toDurationBucket(args.durationMs),
    duration_ms: Math.max(0, Math.round(args.durationMs)),
    verified_backup_count: args.verifiedBackupCount,
    rotated_count: args.rotatedCount,
    ...(workspaceFingerprint
      ? { workspace_fingerprint: workspaceFingerprint }
      : {}),
  });
}

export function trackBackupPreferenceChanged(args: {
  userId: string;
  enabled: boolean;
  disclosureVersion: number;
}): void {
  phLogger.event("cloud_workspace_backup_preference_changed", {
    ...baseBackupEventProps(args.userId),
    backups_enabled: args.enabled,
    disclosure_version: args.disclosureVersion,
    surface: "agents_settings",
  });
}

export function trackBackupRestoreRequested(args: {
  userId: string;
  restoreToken: string;
  backupCreatedAtMs: number;
  region: TriggerRunRegion;
  sourceUnavailable: boolean;
  nowMs?: number;
}): void {
  phLogger.event("cloud_workspace_backup_restore_requested", {
    ...baseBackupEventProps(args.userId),
    restore_correlation_id: opaqueBackupCorrelationId(
      "cloud-backup-restore:v1",
      args.restoreToken,
    ),
    region: args.region,
    backup_age_bucket: toBackupAgeBucket(args.backupCreatedAtMs, args.nowMs),
    source_unavailable: args.sourceUnavailable,
  });
}

export function trackBackupRestoreCompleted(args: {
  userId: string;
  restoreToken: string;
  outcome: "verified" | "failed";
  region: TriggerRunRegion;
  cluster: E2BCluster;
  restoredSandboxId?: string;
  durationMs: number;
  sourceUnavailable: boolean;
  failureReason?: CloudBackupRestoreFailureReason;
}): void {
  const restoredFingerprint = args.restoredSandboxId
    ? fingerprintE2BTarget(args.cluster, args.restoredSandboxId)
    : null;
  phLogger.event("cloud_workspace_backup_restore_completed", {
    ...baseBackupEventProps(args.userId),
    restore_correlation_id: opaqueBackupCorrelationId(
      "cloud-backup-restore:v1",
      args.restoreToken,
    ),
    outcome: args.outcome,
    region: args.region,
    duration_bucket: toDurationBucket(args.durationMs),
    duration_ms: Math.max(0, Math.round(args.durationMs)),
    source_unavailable: args.sourceUnavailable,
    ...(args.failureReason ? { failure_reason: args.failureReason } : {}),
    ...(restoredFingerprint
      ? { restored_workspace_fingerprint: restoredFingerprint }
      : {}),
  });
}

export function trackBackupWorkspaceSwitched(args: {
  userId: string;
  restoreToken: string;
  region: TriggerRunRegion;
  cluster: E2BCluster;
  restoredSandboxId: string;
  fromUnavailableOriginal: boolean;
}): void {
  const restoredFingerprint = fingerprintE2BTarget(
    args.cluster,
    args.restoredSandboxId,
  );
  phLogger.event("cloud_workspace_backup_workspace_switched", {
    ...baseBackupEventProps(args.userId),
    restore_correlation_id: opaqueBackupCorrelationId(
      "cloud-backup-restore:v1",
      args.restoreToken,
    ),
    region: args.region,
    from_unavailable_original: args.fromUnavailableOriginal,
    ...(restoredFingerprint
      ? { restored_workspace_fingerprint: restoredFingerprint }
      : {}),
  });
}

export function trackBackupDeleted(args: {
  userId: string;
  reason:
    "user_requested" | "expired" | "workspace_deleted" | "account_deleted";
  count: number;
}): void {
  phLogger.event("cloud_workspace_backup_deleted", {
    ...baseBackupEventProps(args.userId),
    deletion_reason: args.reason,
    deleted_count: args.count,
  });
}

/**
 * Symmetric treatment + control event emitted once per user's first qualifying
 * resume failure (guest_agent_unresponsive or repeated resume timeout),
 * matching the exact same failure definition across both arms.
 */
export function trackQualifyingResumeFailureForBackupExperiment(args: {
  userId: string;
  arm: CloudBackupExperimentArm;
  failureReason: "guest_agent_unresponsive" | "repeated_resume_timeout";
  region: TriggerRunRegion;
  cluster: E2BCluster;
  sandboxId: string;
  hasVerifiedBackup: boolean;
  latestBackupAtMs: number | null;
  nowMs?: number;
}): void {
  const workspaceFingerprint = fingerprintE2BTarget(
    args.cluster,
    args.sandboxId,
  );
  phLogger.event("cloud_workspace_backup_qualifying_resume_failure", {
    ...baseBackupEventProps(args.userId),
    experiment_arm: args.arm,
    failure_reason: args.failureReason,
    region: args.region,
    has_verified_backup: args.hasVerifiedBackup,
    latest_backup_age_bucket: toBackupAgeBucket(
      args.latestBackupAtMs,
      args.nowMs,
    ),
    ...(workspaceFingerprint
      ? { workspace_fingerprint: workspaceFingerprint }
      : {}),
  });
}

/**
 * Primary outcome event: successful Cloud task within 7 days of first
 * qualifying resume failure, attributed to original assignment arm.
 */
export function trackPostFailureCloudTaskCompleted(args: {
  userId: string;
  arm: CloudBackupExperimentArm;
  msSinceFailure: number;
  usedRestoredCopy: boolean;
  hadVerifiedBackupAtFailure: boolean;
}): void {
  const days = args.msSinceFailure / (24 * 60 * 60 * 1000);
  const daysBucket =
    days < 1 ? "lt_1d" : days < 3 ? "1d_3d" : days <= 7 ? "3d_7d" : "gt_7d";
  phLogger.event("cloud_workspace_backup_post_failure_task_completed", {
    ...baseBackupEventProps(args.userId),
    experiment_arm: args.arm,
    days_since_failure_bucket: daysBucket,
    within_7d_window: days <= 7,
    used_restored_copy: args.usedRestoredCopy,
    had_verified_backup_at_failure: args.hadVerifiedBackupAtFailure,
  });
}

/**
 * Secondary outcome event: successful Cloud task completed in a restored copy
 * (tracks both failure-driven and voluntary restores separately).
 */
export function trackRestoredCopyTaskCompleted(args: {
  userId: string;
  restoreToken: string;
  voluntaryRestore: boolean;
  region: TriggerRunRegion;
  cluster: E2BCluster;
  restoredSandboxId: string;
}): void {
  const restoredFingerprint = fingerprintE2BTarget(
    args.cluster,
    args.restoredSandboxId,
  );
  phLogger.event("cloud_workspace_backup_restored_copy_task_completed", {
    ...baseBackupEventProps(args.userId),
    restore_correlation_id: opaqueBackupCorrelationId(
      "cloud-backup-restore:v1",
      args.restoreToken,
    ),
    voluntary_restore: args.voluntaryRestore,
    region: args.region,
    ...(restoredFingerprint
      ? { restored_workspace_fingerprint: restoredFingerprint }
      : {}),
  });
}
