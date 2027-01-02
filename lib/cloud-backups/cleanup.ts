import { Sandbox } from "@e2b/code-interpreter";
import { api } from "@/convex/_generated/api";
import { isEvidenceHoldError } from "@/convex/lib/evidenceHolds";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import { claimEvidenceDeletion } from "@/lib/evidence-holds";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";
import { isExpectedMissingResourceCleanupError } from "@/lib/utils/cleanup-errors";
import { readCloudWorkspaceState } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  CLOUD_BACKUP_FAILURE_RECOVERY_WINDOW_MS,
  isAutomaticBackupSnapshotName,
  shortWorkspaceId,
  toBackupExperimentArm,
  type PendingBackupAttemptRecord,
  type WorkspaceBackupRecord,
} from "./types";
import {
  CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
  CLOUD_WORKSPACE_BACKUP_PENDING_ZSET,
  claimBackupAssignmentOnce,
  clearAllUserBackupKeys,
  cloudWorkspaceBackupLockKey,
  deferExpiryZsetMember,
  deferPendingAttemptZsetMember,
  evaluateCloudBackupsFlagDecision,
  getActiveVerifiedBackups,
  isAllowedConvexCloudUrl,
  listPendingBackupAttemptsStrict,
  listRestoredCopyLineages,
  listUserBackupRecords,
  listUserBackupRecordsStrict,
  markBackupRecordPendingDelete,
  markBackupRecordRetainedByRestoredCopy,
  markPostFailureTaskCompleted,
  markRestoredCopyTaskCompleted,
  parseExpiryZsetMember,
  parsePendingAttemptZsetMember,
  readBackupConfig,
  readBackupExperimentFailureState,
  readBackupRestoreState,
  readCurrentConvexUrlBestEffort,
  readRestoredCopyLineage,
  recordFirstQualifyingFailureForExperiment,
  removeBackupRecordFromStore,
  removePendingBackupAttempt,
  removeRestoredCopyLineage,
} from "./store";
import {
  trackBackupAssignment,
  trackBackupDeleted,
  trackPostFailureCloudTaskCompleted,
  trackQualifyingResumeFailureForBackupExperiment,
  trackRestoredCopyTaskCompleted,
} from "./analytics";

const DELETE_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 20_000;
const HOLDING_COPY_INFO_TIMEOUT_MS = 5_000;
const MAX_SNAPSHOT_LOOKUP_PAGES = 10;
const DEFAULT_SWEEP_LIMIT = 100;
const TIMEOUT_WINDOW_SECONDS = 2 * 60 * 60;
const HOLD_RETRY_DEFER_MS = 60 * 60 * 1000;
const FAILURE_RETRY_DEFER_MS = 15 * 60 * 1000;

export type HoldingRestoredWorkspace = {
  sandboxId: string;
  shortId: string;
  region: TriggerRunRegion;
};

export type HeldBackupSummary = {
  backupId: string;
  holdingWorkspaces: HoldingRestoredWorkspace[];
};

function formatRegionName(region: TriggerRunRegion): string {
  return region === "eu-central-1" ? "Europe" : "US";
}

/**
 * True when E2B refuses snapshot deletion because one or more paused/running
 * restored sandboxes still depend on the underlying snapshot template.
 */
export function isSnapshotInUseBySandboxError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status =
    "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : "status" in error && typeof error.status === "number"
        ? error.status
        : undefined;
  const message =
    error instanceof Error
      ? error.message
      : "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  if (status !== undefined && status !== 400 && status !== 409) {
    return false;
  }
  return (
    (/cannot delete template\b/i.test(message) &&
      /sandbox(?:es)?\s+using\s+it/i.test(message)) ||
    /template\b.*\bin use\b.*sandbox/i.test(message)
  );
}

export function formatBackupInUseMessage(
  holdingWorkspaces: readonly HoldingRestoredWorkspace[],
  options: { deletedCount?: number; pluralBackups?: boolean } = {},
): string {
  const uniqueCopies = Array.from(
    new Map(
      holdingWorkspaces.map((item) => [item.sandboxId, item] as const),
    ).values(),
  );
  const copyPhrase =
    uniqueCopies.length === 1
      ? `restored workspace copy ${uniqueCopies[0].shortId} (${formatRegionName(uniqueCopies[0].region)}) still exists. Delete that copy first, then try again.`
      : uniqueCopies.length > 1
        ? `restored workspace copies ${uniqueCopies
            .map((item) => `${item.shortId} (${formatRegionName(item.region)})`)
            .join(
              ", ",
            )} still exist. Delete those copies first, then try again.`
        : "a workspace copy restored from it still exists. Delete that restored copy first, then try again.";

  if (options.pluralBackups) {
    const prefix =
      options.deletedCount && options.deletedCount > 0
        ? `Deleted ${options.deletedCount} backup${options.deletedCount === 1 ? "" : "s"}. `
        : "";
    return `${prefix}Some backups cannot be deleted while ${copyPhrase}`;
  }
  return `This backup cannot be deleted while ${copyPhrase}`;
}

export class BackupInUseByRestoredWorkspaceError extends Error {
  readonly code = "backup_in_use" as const;
  readonly status = 409 as const;

  constructor(
    readonly backupId: string,
    readonly holdingWorkspaces: HoldingRestoredWorkspace[],
  ) {
    super(formatBackupInUseMessage(holdingWorkspaces));
    this.name = "BackupInUseByRestoredWorkspaceError";
  }
}

/**
 * Identify live restored workspace copies created from `backupId` so we can
 * tell the user exactly which copy is preventing snapshot deletion.
 */
export async function resolveHoldingRestoredWorkspacesForBackup(args: {
  userId: string;
  backupId: string;
  region: TriggerRunRegion;
}): Promise<HoldingRestoredWorkspace[]> {
  const [lineages, restoreState] = await Promise.all([
    listRestoredCopyLineages(args.userId),
    readBackupRestoreState(args.userId),
  ]);

  const candidates = new Map<string, TriggerRunRegion>();
  for (const lineage of lineages) {
    if (lineage.backupId === args.backupId) {
      candidates.set(lineage.restoredSandboxId, lineage.region);
    }
  }
  if (
    restoreState &&
    restoreState.backupId === args.backupId &&
    restoreState.restoredSandboxId &&
    !candidates.has(restoreState.restoredSandboxId)
  ) {
    candidates.set(restoreState.restoredSandboxId, restoreState.region);
  }

  const confirmed: HoldingRestoredWorkspace[] = [];
  for (const [sandboxId, region] of candidates.entries()) {
    let cluster;
    try {
      cluster = getE2BClusterRouting(region).createCluster;
    } catch {
      confirmed.push({
        sandboxId,
        shortId: shortWorkspaceId(sandboxId),
        region,
      });
      continue;
    }
    try {
      const info = await Sandbox.getInfo(sandboxId, {
        ...cluster.connectionOptions,
        retries: 0,
        requestTimeoutMs: HOLDING_COPY_INFO_TIMEOUT_MS,
      });
      if (!info || info.state === "running" || info.state === "paused") {
        confirmed.push({
          sandboxId,
          shortId: shortWorkspaceId(sandboxId),
          region,
        });
      }
    } catch (error) {
      if (isExpectedMissingResourceCleanupError(error)) {
        await removeRestoredCopyLineage(args.userId, sandboxId);
        continue;
      }
      confirmed.push({
        sandboxId,
        shortId: shortWorkspaceId(sandboxId),
        region,
      });
    }
  }
  return confirmed;
}

async function withRecordConvexUrl<T>(
  allowRecordConvexUrl: boolean,
  recordConvexUrl: string | undefined,
  fn: (effectiveConvexKey: string) => Promise<T>,
): Promise<T> {
  if (!allowRecordConvexUrl || !isAllowedConvexCloudUrl(recordConvexUrl)) {
    return fn("default");
  }
  const normalized = recordConvexUrl.trim().replace(/\/$/, "");
  const previousUrl = readCurrentConvexUrlBestEffort();
  if (previousUrl && previousUrl.replace(/\/$/, "") === normalized) {
    return fn(normalized);
  }
  setConvexUrl(normalized);
  try {
    return await fn(normalized);
  } finally {
    if (previousUrl) {
      setConvexUrl(previousUrl);
    }
  }
}

async function isHeldAccount(userId: string): Promise<boolean> {
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  // Fail closed when backend hold verification cannot run: never delete
  // irreversible snapshots without confirming no evidence hold is active.
  if (!serviceKey) return true;
  try {
    return Boolean(
      await getConvexClient().query(api.evidenceHolds.isHeldForBackend, {
        serviceKey,
        userId,
      }),
    );
  } catch {
    // Fail closed on evidence hold read error during automated cleanup.
    return true;
  }
}

async function deleteProviderSnapshotById(
  region: TriggerRunRegion,
  snapshotId: string,
  snapshotName: string,
): Promise<boolean> {
  if (!isAutomaticBackupSnapshotName(snapshotName)) {
    return false;
  }
  const cluster = getE2BClusterRouting(region).createCluster;
  try {
    await Sandbox.deleteSnapshot(snapshotId, {
      ...cluster.connectionOptions,
      retries: 1,
      requestTimeoutMs: DELETE_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    if (isExpectedMissingResourceCleanupError(error)) {
      return true;
    }
    throw error;
  }
}

async function deleteProviderSnapshotSafely(
  record: WorkspaceBackupRecord,
): Promise<boolean> {
  // Never delete anything that is not a verified HAC-363 automatic backup.
  if (
    record.kind !== "automatic_filesystem" ||
    !isAutomaticBackupSnapshotName(record.snapshotName)
  ) {
    return false;
  }
  return deleteProviderSnapshotById(
    record.region,
    record.snapshotId,
    record.snapshotName,
  );
}

/**
 * Look up any provider snapshot matching a deterministic `hac-wsb-*` backup
 * name without requiring `sandboxId`, so orphaned snapshots remain discoverable
 * even after a worker crash, createSnapshot timeout, or sandbox deletion.
 */
async function findProviderSnapshotIdsByBackupName(
  region: TriggerRunRegion,
  snapshotName: string,
): Promise<string[]> {
  if (!isAutomaticBackupSnapshotName(snapshotName)) {
    return [];
  }
  const cluster = getE2BClusterRouting(region).createCluster;
  const paginator = Sandbox.listSnapshots({
    ...cluster.connectionOptions,
    name: snapshotName,
    retries: 2,
    requestTimeoutMs: LIST_TIMEOUT_MS,
  });
  const matched = new Set<string>();
  let pages = 0;
  do {
    if (++pages > MAX_SNAPSHOT_LOOKUP_PAGES) break;
    const items = await paginator.nextItems();
    for (const item of items) {
      const nameMatch =
        item.snapshotId.includes(snapshotName) ||
        item.names.some((n) => n.includes(snapshotName));
      if (nameMatch) {
        matched.add(item.snapshotId);
      }
    }
  } while (paginator.hasNext);
  return Array.from(matched);
}

/**
 * Clean up one durably registered `in_progress` or `uncertain` snapshot
 * attempt. Uses the recorded `snapshotId` when known, or falls back to a
 * name-based `Sandbox.listSnapshots({ name })` lookup that still works after
 * the source sandbox has been deleted.
 */
async function cleanupPendingBackupAttempt(
  userId: string,
  attempt: PendingBackupAttemptRecord,
): Promise<{ deletedProviderSnapshots: number }> {
  if (
    attempt.kind !== "automatic_filesystem" ||
    !isAutomaticBackupSnapshotName(attempt.snapshotName)
  ) {
    await removePendingBackupAttempt(userId, attempt.snapshotName);
    return { deletedProviderSnapshots: 0 };
  }

  let deletedProviderSnapshots = 0;
  if (attempt.snapshotId) {
    const ok = await deleteProviderSnapshotById(
      attempt.region,
      attempt.snapshotId,
      attempt.snapshotName,
    );
    if (ok) deletedProviderSnapshots += 1;
  } else {
    const matchedIds = await findProviderSnapshotIdsByBackupName(
      attempt.region,
      attempt.snapshotName,
    );
    for (const snapshotId of matchedIds) {
      const ok = await deleteProviderSnapshotById(
        attempt.region,
        snapshotId,
        attempt.snapshotName,
      );
      if (ok) deletedProviderSnapshots += 1;
    }
  }

  await removePendingBackupAttempt(userId, attempt.snapshotName);
  return { deletedProviderSnapshots };
}

/**
 * Delete a single automatic workspace backup owned by `userId`.
 * Never touches HAC-204 incident snapshots or another user's backups.
 */
export async function deleteSingleUserBackup(args: {
  userId: string;
  backupId: string;
  reason?: "user_requested" | "expired";
}): Promise<{ deleted: boolean }> {
  const records = await listUserBackupRecordsStrict(args.userId);
  const target = records.find(
    (item) =>
      item.backupId === args.backupId &&
      item.kind === "automatic_filesystem" &&
      isAutomaticBackupSnapshotName(item.snapshotName),
  );
  if (!target) {
    return { deleted: false };
  }

  try {
    await deleteProviderSnapshotSafely(target);
    await removeBackupRecordFromStore(args.userId, target.backupId);
    trackBackupDeleted({
      userId: args.userId,
      reason: args.reason ?? "user_requested",
      count: 1,
    });
    return { deleted: true };
  } catch (error) {
    if (isSnapshotInUseBySandboxError(error)) {
      const holdingWorkspaces = await resolveHoldingRestoredWorkspacesForBackup(
        {
          userId: args.userId,
          backupId: target.backupId,
          region: target.region,
        },
      );
      await markBackupRecordRetainedByRestoredCopy(
        args.userId,
        target.backupId,
        {
          holdingRestoredSandboxIds: holdingWorkspaces.map((w) => w.sandboxId),
        },
      ).catch(() => {});
      throw new BackupInUseByRestoredWorkspaceError(
        target.backupId,
        holdingWorkspaces,
      );
    }
    await markBackupRecordPendingDelete(args.userId, target.backupId).catch(
      () => {},
    );
    throw error;
  }
}

/**
 * Delete every automatic user backup snapshot belonging to `userId` during
 * workspace deletion or permanent account deletion.
 *
 * Strictly isolated from HAC-204 incident snapshots and abuse containment
 * snapshots: only deletes snapshots recorded in `cloud_workspace_backups:v1`
 * whose name matches `hac-wsb-*`. Uses strict reading so transient Redis read
 * failures never wipe backup references or report clean deletion.
 */
export async function deleteAllCloudWorkspaceBackupsForUser(
  userId: string,
  options: {
    permanent?: boolean;
    clearKeys?: boolean;
    reason?: "user_requested" | "workspace_deleted" | "account_deleted";
  } = {},
): Promise<{
  deleted: number;
  failed: number;
  heldByRestoredCopies?: HeldBackupSummary[];
}> {
  const redis = createRedisClient();
  const [records, pendingAttempts] = await Promise.all([
    listUserBackupRecordsStrict(userId),
    listPendingBackupAttemptsStrict(userId),
  ]);
  let deleted = 0;
  let failed = 0;
  const heldByRestoredCopies: HeldBackupSummary[] = [];
  const deletedSnapshotNames = new Set<string>();
  const shouldClearKeys = options.clearKeys ?? Boolean(options.permanent);

  for (const record of records) {
    try {
      const ok = await deleteProviderSnapshotSafely(record);
      if (ok) {
        await removeBackupRecordFromStore(userId, record.backupId);
        deletedSnapshotNames.add(record.snapshotName);
        deleted += 1;
      }
    } catch (error) {
      if (isSnapshotInUseBySandboxError(error)) {
        const holdingWorkspaces =
          await resolveHoldingRestoredWorkspacesForBackup({
            userId,
            backupId: record.backupId,
            region: record.region,
          });
        await markBackupRecordRetainedByRestoredCopy(userId, record.backupId, {
          ...(shouldClearKeys
            ? {
                pruneWhenUnused: true,
                nextAttemptAtMs: Date.now() + HOLD_RETRY_DEFER_MS,
              }
            : {}),
          holdingRestoredSandboxIds: holdingWorkspaces.map((w) => w.sandboxId),
        }).catch(() => {});
        heldByRestoredCopies.push({
          backupId: record.backupId,
          holdingWorkspaces,
        });
        continue;
      }
      failed += 1;
      await markBackupRecordPendingDelete(userId, record.backupId).catch(
        () => {},
      );
    }
  }

  for (const attempt of pendingAttempts) {
    try {
      if (deletedSnapshotNames.has(attempt.snapshotName)) {
        await removePendingBackupAttempt(userId, attempt.snapshotName);
        continue;
      }
      // If a backup runner still holds this workspace's lock and the snapshot
      // ID is not yet known, preserve the pending attempt for the sweep so an
      // empty pre-creation lookup cannot drop the only durable cleanup record.
      if (!attempt.snapshotId && redis) {
        const lockActive = await redis
          .get<unknown>(
            cloudWorkspaceBackupLockKey(userId, attempt.sourceSandboxId),
          )
          .catch(() => "active");
        if (lockActive !== null) {
          await deferPendingAttemptZsetMember(
            userId,
            attempt.snapshotName,
            Date.now() + FAILURE_RETRY_DEFER_MS,
          );
          continue;
        }
      }
      const res = await cleanupPendingBackupAttempt(userId, attempt);
      deleted += res.deletedProviderSnapshots;
    } catch (error) {
      if (isSnapshotInUseBySandboxError(error)) {
        await deferPendingAttemptZsetMember(
          userId,
          attempt.snapshotName,
          Date.now() + HOLD_RETRY_DEFER_MS,
        );
        continue;
      }
      failed += 1;
      await deferPendingAttemptZsetMember(userId, attempt.snapshotName, 0);
    }
  }

  // Whole-key clearing runs ONLY during workspace or account finalization
  // (`clearKeys: true` or `permanent: true`). User-requested "Delete all
  // backups" leaves the workspace binding active, so removing only the
  // individually deleted records prevents wiping a backup registered
  // concurrently during the delete loop.
  if (failed === 0 && heldByRestoredCopies.length === 0 && shouldClearKeys) {
    await clearAllUserBackupKeys(userId, { permanent: options.permanent });
  }

  if (deleted > 0) {
    trackBackupDeleted({
      userId,
      reason:
        options.reason ??
        (options.permanent ? "account_deleted" : "workspace_deleted"),
      count: deleted,
    });
  }

  return {
    deleted,
    failed,
    ...(heldByRestoredCopies.length > 0 ? { heldByRestoredCopies } : {}),
  };
}

/**
 * Scheduled hourly sweep that expires automatic backups past their 30-day
 * retention window and retries orphaned `pending_delete` snapshots.
 * Respects account evidence holds with an atomic deletion claim around each
 * snapshot deletion, keeps backups held by restored copies visible until
 * those copies are deleted, and defers held/failing entries in the ZSET so
 * later unrelated expired backups always make progress.
 */
export async function sweepExpiredAndOrphanBackups(
  options: {
    nowMs?: number;
    limit?: number;
    allowRecordConvexUrl?: boolean;
  } = {},
): Promise<{
  scanned: number;
  deleted: number;
  skippedHeld: number;
  skippedInUse: number;
  failed: number;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? DEFAULT_SWEEP_LIMIT;
  const allowRecordConvexUrl = options.allowRecordConvexUrl === true;
  const redis = createRedisClient();
  if (!redis) {
    return {
      scanned: 0,
      deleted: 0,
      skippedHeld: 0,
      skippedInUse: 0,
      failed: 0,
    };
  }

  const dueMembers = await redis.zrange<string[]>(
    CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
    0,
    nowMs,
    { byScore: true, offset: 0, count: limit },
  );

  let deleted = 0;
  let skippedHeld = 0;
  let skippedInUse = 0;
  let failed = 0;
  const holdCache = new Map<string, boolean>();

  for (const member of dueMembers) {
    const parsed = parseExpiryZsetMember(member);
    if (!parsed) {
      await redis
        .zrem(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, member)
        .catch(() => {});
      continue;
    }
    const { userId, backupId } = parsed;

    let records: WorkspaceBackupRecord[];
    try {
      records = await listUserBackupRecordsStrict(userId);
    } catch {
      failed += 1;
      await deferExpiryZsetMember(
        userId,
        backupId,
        nowMs + FAILURE_RETRY_DEFER_MS,
      );
      continue;
    }

    const target = records.find((item) => item.backupId === backupId);
    if (!target) {
      await redis
        .zrem(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, member)
        .catch(() => {});
      continue;
    }

    if (
      target.status !== "pending_delete" &&
      target.pruneWhenUnused !== true &&
      target.expiresAtMs > nowMs
    ) {
      await deferExpiryZsetMember(userId, backupId, target.expiresAtMs);
      continue;
    }

    await withRecordConvexUrl(
      allowRecordConvexUrl,
      target.convexUrl,
      async (convexKey) => {
        const holdCacheKey = `${convexKey}|${userId}`;
        let held = holdCache.get(holdCacheKey);
        if (held === undefined) {
          held = await isHeldAccount(userId);
          holdCache.set(holdCacheKey, held);
        }
        if (held) {
          skippedHeld += 1;
          await deferExpiryZsetMember(
            userId,
            backupId,
            nowMs + HOLD_RETRY_DEFER_MS,
          );
          return;
        }

        let claim: Awaited<ReturnType<typeof claimEvidenceDeletion>> | null =
          null;
        try {
          claim = await claimEvidenceDeletion(userId);
        } catch (error) {
          if (isEvidenceHoldError(error)) {
            holdCache.set(holdCacheKey, true);
            skippedHeld += 1;
            await deferExpiryZsetMember(
              userId,
              backupId,
              nowMs + HOLD_RETRY_DEFER_MS,
            );
          } else {
            failed += 1;
            await deferExpiryZsetMember(
              userId,
              backupId,
              nowMs + FAILURE_RETRY_DEFER_MS,
            );
          }
          return;
        }

        try {
          await deleteProviderSnapshotSafely(target);
          await removeBackupRecordFromStore(userId, target.backupId);
          trackBackupDeleted({
            userId,
            reason: "expired",
            count: 1,
          });
          deleted += 1;
        } catch (error) {
          if (isSnapshotInUseBySandboxError(error)) {
            const holdingWorkspaces =
              await resolveHoldingRestoredWorkspacesForBackup({
                userId,
                backupId: target.backupId,
                region: target.region,
              });
            await markBackupRecordRetainedByRestoredCopy(
              userId,
              target.backupId,
              {
                pruneWhenUnused: true,
                holdingRestoredSandboxIds: holdingWorkspaces.map(
                  (w) => w.sandboxId,
                ),
                nextAttemptAtMs: nowMs + HOLD_RETRY_DEFER_MS,
              },
            ).catch(() => {});
            skippedInUse += 1;
          } else {
            failed += 1;
            await deferExpiryZsetMember(
              userId,
              backupId,
              nowMs + FAILURE_RETRY_DEFER_MS,
            );
          }
        } finally {
          await claim.release().catch(() => {});
        }
      },
    );
  }

  // Also sweep durably recorded in-progress / uncertain snapshot attempts so
  // crashed or timed-out creations cannot persist past retention or leave
  // untracked provider snapshots behind.
  const duePendingMembers = await redis.zrange<string[]>(
    CLOUD_WORKSPACE_BACKUP_PENDING_ZSET,
    0,
    nowMs,
    { byScore: true, offset: 0, count: limit },
  );

  for (const member of duePendingMembers) {
    const parsed = parsePendingAttemptZsetMember(member);
    if (!parsed) {
      await redis
        .zrem(CLOUD_WORKSPACE_BACKUP_PENDING_ZSET, member)
        .catch(() => {});
      continue;
    }
    const { userId, snapshotName } = parsed;

    let attempts: PendingBackupAttemptRecord[];
    let verifiedRecords: WorkspaceBackupRecord[];
    try {
      [attempts, verifiedRecords] = await Promise.all([
        listPendingBackupAttemptsStrict(userId),
        listUserBackupRecordsStrict(userId),
      ]);
    } catch {
      failed += 1;
      await deferPendingAttemptZsetMember(
        userId,
        snapshotName,
        nowMs + FAILURE_RETRY_DEFER_MS,
      );
      continue;
    }

    const attempt = attempts.find((item) => item.snapshotName === snapshotName);
    if (!attempt) {
      await redis
        .zrem(CLOUD_WORKSPACE_BACKUP_PENDING_ZSET, member)
        .catch(() => {});
      continue;
    }

    // If the snapshot was already promoted to a verified backup record, just
    // clear the pending attempt marker without touching the verified snapshot.
    if (
      verifiedRecords.some(
        (rec) => rec.snapshotName === snapshotName && rec.status === "verified",
      )
    ) {
      await removePendingBackupAttempt(userId, snapshotName).catch(() => {});
      continue;
    }

    if (attempt.cleanupAfterMs > nowMs && attempt.expiresAtMs > nowMs) {
      await deferPendingAttemptZsetMember(
        userId,
        snapshotName,
        Math.min(attempt.cleanupAfterMs, attempt.expiresAtMs),
      );
      continue;
    }

    // Never race an actively locked backup job on the same workspace.
    const lockActive = await redis
      .get<unknown>(
        cloudWorkspaceBackupLockKey(userId, attempt.sourceSandboxId),
      )
      .catch(() => "active");
    if (lockActive !== null) {
      await deferPendingAttemptZsetMember(
        userId,
        snapshotName,
        nowMs + FAILURE_RETRY_DEFER_MS,
      );
      continue;
    }

    await withRecordConvexUrl(
      allowRecordConvexUrl,
      attempt.convexUrl,
      async (convexKey) => {
        const holdCacheKey = `${convexKey}|${userId}`;
        let held = holdCache.get(holdCacheKey);
        if (held === undefined) {
          held = await isHeldAccount(userId);
          holdCache.set(holdCacheKey, held);
        }
        if (held) {
          skippedHeld += 1;
          await deferPendingAttemptZsetMember(
            userId,
            snapshotName,
            nowMs + HOLD_RETRY_DEFER_MS,
          );
          return;
        }

        let claim: Awaited<ReturnType<typeof claimEvidenceDeletion>> | null =
          null;
        try {
          claim = await claimEvidenceDeletion(userId);
        } catch (error) {
          if (isEvidenceHoldError(error)) {
            holdCache.set(holdCacheKey, true);
            skippedHeld += 1;
            await deferPendingAttemptZsetMember(
              userId,
              snapshotName,
              nowMs + HOLD_RETRY_DEFER_MS,
            );
          } else {
            failed += 1;
            await deferPendingAttemptZsetMember(
              userId,
              snapshotName,
              nowMs + FAILURE_RETRY_DEFER_MS,
            );
          }
          return;
        }

        try {
          const res = await cleanupPendingBackupAttempt(userId, attempt);
          if (res.deletedProviderSnapshots > 0) {
            trackBackupDeleted({
              userId,
              reason: "expired",
              count: res.deletedProviderSnapshots,
            });
            deleted += res.deletedProviderSnapshots;
          }
        } catch (error) {
          if (isSnapshotInUseBySandboxError(error)) {
            skippedInUse += 1;
            await deferPendingAttemptZsetMember(
              userId,
              snapshotName,
              nowMs + HOLD_RETRY_DEFER_MS,
            );
          } else {
            failed += 1;
            await deferPendingAttemptZsetMember(
              userId,
              snapshotName,
              nowMs + FAILURE_RETRY_DEFER_MS,
            );
          }
        } finally {
          await claim.release().catch(() => {});
        }
      },
    );
  }

  return {
    scanned: dueMembers.length + duePendingMembers.length,
    deleted,
    skippedHeld,
    skippedInUse,
    failed,
  };
}

/**
 * Symmetric treatment + control recording of a user's first qualifying resume
 * failure (independent of HAC-204's RECOVERY_FLAG gate!).
 */
export async function observeQualifyingResumeFailureForBackupExperiment(args: {
  userId: string;
  sandboxId: string;
  region: TriggerRunRegion;
  failureReason: "guest_agent_unresponsive" | "repeated_resume_timeout";
  nowMs?: number;
}): Promise<void> {
  try {
    const nowMs = args.nowMs ?? Date.now();
    const existing = await readBackupExperimentFailureState(args.userId);
    if (existing) return;

    const [flagDecision, records] = await Promise.all([
      evaluateCloudBackupsFlagDecision(args.userId),
      listUserBackupRecords(args.userId),
    ]);
    const arm = toBackupExperimentArm(flagDecision);
    const verified = getActiveVerifiedBackups(records, nowMs);
    const latestBackupAtMs = verified[0]?.verifiedAtMs ?? null;
    const hasVerifiedBackup = verified.length > 0;

    const created = await recordFirstQualifyingFailureForExperiment(
      args.userId,
      {
        arm,
        firstFailureAtMs: nowMs,
        hadVerifiedBackupAtFailure: hasVerifiedBackup,
        failureReason: args.failureReason,
      },
    );
    if (!created) return;

    const cluster = getE2BClusterRouting(args.region).createCluster.cluster;
    trackQualifyingResumeFailureForBackupExperiment({
      userId: args.userId,
      arm,
      failureReason: args.failureReason,
      region: args.region,
      cluster,
      sandboxId: args.sandboxId,
      hasVerifiedBackup,
      latestBackupAtMs,
      nowMs,
    });
  } catch {
    // Experiment measurement must never affect sandbox acquisition error handling.
  }
}

/**
 * Record primary 7-day post-failure task completion (symmetric treatment +
 * control) and secondary restored-copy task completion (including voluntary
 * restores) when a Cloud Agent task actually used a Cloud workspace and
 * completed successfully.
 */
export async function observeCloudTaskCompletedForBackupExperiment(args: {
  userId: string;
  sandboxId?: string | null;
  runStartedAtMs?: number;
  nowMs?: number;
}): Promise<void> {
  try {
    const sandboxId =
      typeof args.sandboxId === "string" && args.sandboxId.trim().length > 0
        ? args.sandboxId.trim()
        : null;
    // Require a Cloud workspace sandbox that was actually acquired during this
    // run so failed-to-connect runs, pure-text replies, or local runs never
    // inflate post-failure recovery metrics.
    if (!sandboxId) return;

    const nowMs = args.nowMs ?? Date.now();
    const runStartedAtMs = args.runStartedAtMs ?? nowMs;
    const binding = await readCloudWorkspaceState(args.userId).catch(
      () => null,
    );
    const region = binding?.phase === "e2b" ? binding.region : null;

    // Emit one deduplicated experiment assignment event symmetrically for both
    // treatment and control paid Cloud users so PostHog has an exact funnel denominator.
    const flagDecision = await evaluateCloudBackupsFlagDecision(args.userId);
    if (flagDecision !== null) {
      const arm = toBackupExperimentArm(flagDecision);
      if (await claimBackupAssignmentOnce(args.userId, arm)) {
        const [config, records] = await Promise.all([
          readBackupConfig(args.userId),
          listUserBackupRecords(args.userId),
        ]);
        const verified = getActiveVerifiedBackups(records, nowMs);
        let cluster: "us" | "eu" | null = null;
        if (region) {
          try {
            cluster = getE2BClusterRouting(region).createCluster.cluster;
          } catch {
            cluster = null;
          }
        }
        trackBackupAssignment({
          userId: args.userId,
          arm,
          cluster,
          sandboxId,
          region,
          backupsEnabled: config.enabled,
          verifiedBackupCount: verified.length,
          latestBackupAtMs: verified[0]?.verifiedAtMs ?? null,
          nowMs,
        });
      }
    }

    const restoredLineage = await readRestoredCopyLineage(
      args.userId,
      sandboxId,
    );

    if (restoredLineage && !restoredLineage.completedTaskRecordedAtMs) {
      const marked = await markRestoredCopyTaskCompleted(
        args.userId,
        restoredLineage.restoredSandboxId,
        nowMs,
      );
      if (marked) {
        trackRestoredCopyTaskCompleted({
          userId: args.userId,
          restoreToken: marked.restoreToken,
          voluntaryRestore: marked.voluntaryRestore,
          region: marked.region,
          cluster: marked.cluster,
          restoredSandboxId: marked.restoredSandboxId,
        });
      }
    }

    const failureState = await readBackupExperimentFailureState(args.userId);
    if (
      failureState &&
      !failureState.postFailureTaskRecordedAtMs &&
      runStartedAtMs > failureState.firstFailureAtMs &&
      nowMs > failureState.firstFailureAtMs
    ) {
      const msSinceFailure = nowMs - failureState.firstFailureAtMs;
      if (msSinceFailure <= CLOUD_BACKUP_FAILURE_RECOVERY_WINDOW_MS) {
        const marked = await markPostFailureTaskCompleted(args.userId, nowMs);
        if (marked) {
          trackPostFailureCloudTaskCompleted({
            userId: args.userId,
            arm: marked.arm,
            msSinceFailure,
            usedRestoredCopy: Boolean(restoredLineage),
            hadVerifiedBackupAtFailure: marked.hadVerifiedBackupAtFailure,
          });
        }
      }
    }
  } catch {
    // Best-effort experiment outcome recording only.
  }
}

/**
 * Symmetric treatment + control tracker for repeated resume timeouts
 * (2 distinct acquisition IDs within 2 hours, matching HAC-204's
 * `isRepeatedResumeTimeout` definition independently of HAC-204 rollout).
 */
export async function observeResumeTimeoutForBackupExperiment(args: {
  userId: string;
  sandboxId: string;
  region: TriggerRunRegion;
  acquisitionId: string;
  nowMs?: number;
}): Promise<void> {
  try {
    const redis = createRedisClient();
    if (!redis) return;
    const key = `cloud_workspace_backup_timeouts:v1:${args.userId}:${args.sandboxId}`;
    const count = await redis.eval(
      `local raw = redis.call('GET', KEYS[1])
       local list = {}
       if raw then
         local ok, parsed = pcall(cjson.decode, raw)
         if ok and type(parsed) == 'table' then list = parsed end
       end
       for _, id in ipairs(list) do
         if id == ARGV[1] then return #list end
       end
       table.insert(list, ARGV[1])
       if #list > 2 then table.remove(list, 1) end
       redis.call('SET', KEYS[1], cjson.encode(list), 'EX', tonumber(ARGV[2]))
       return #list`,
      [key],
      [args.acquisitionId, String(TIMEOUT_WINDOW_SECONDS)],
    );
    if (Number(count) >= 2) {
      await observeQualifyingResumeFailureForBackupExperiment({
        userId: args.userId,
        sandboxId: args.sandboxId,
        region: args.region,
        failureReason: "repeated_resume_timeout",
        nowMs: args.nowMs,
      });
    }
  } catch {
    // Best-effort experiment measurement only.
  }
}
