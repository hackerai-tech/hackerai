import { randomUUID } from "node:crypto";
import { Sandbox, SandboxError, type SandboxInfo } from "@e2b/code-interpreter";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { claimEvidenceDeletion } from "@/lib/evidence-holds";
import { reconcileActiveAgentRuns } from "@/lib/api/agent-run-reconciliation";
import { listCloudBackgroundProcesses } from "@/lib/ai/tools/utils/cloud-background-processes";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  cloudRecoveryConsentKey,
  cloudResumeFailureKey,
  readCloudWorkspaceState,
  recoveryResultKeyFor,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";
import { envdVersionAtLeast } from "@/lib/ai/tools/utils/e2b-runtime-diagnostics";
import { isRecoverableE2BSandboxVersion } from "@/lib/ai/tools/utils/e2b-sandbox-version";
import { hasUnrecognizedWorkspaceMetadata } from "@/lib/ai/tools/utils/e2b-disk-recovery";
import { E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS } from "@/lib/ai/tools/utils/e2b-lease";
import {
  CLOUD_BACKUP_RETENTION_MS,
  formatUtcDay,
  isAutomaticBackupSnapshotName,
  type CloudBackupRunOutcome,
  type WorkspaceBackupRecord,
} from "./types";
import {
  PENDING_ATTEMPT_SWEEP_GRACE_MS,
  acquireWorkspaceBackupLock,
  areBackupWritesDisabled,
  buildBackupSnapshotName,
  createBackupId,
  evaluateCloudBackupsFlagDecision,
  isBackupRegionEnabled,
  listUserBackupRecords,
  markBackupRecordPendingDelete,
  markBackupRecordRetainedByRestoredCopy,
  readBackupConfig,
  readBackupDayAttempt,
  readCurrentConvexUrlBestEffort,
  recordPendingBackupAttempt,
  recordVerifiedBackupAndFindExcess,
  removeBackupRecordFromStore,
  removePendingBackupAttempt,
  writeBackupDayAttempt,
} from "./store";
import {
  isSnapshotInUseBySandboxError,
  resolveHoldingRestoredWorkspacesForBackup,
} from "./cleanup";
import { trackBackupAttemptCompleted } from "./analytics";

const INFO_TIMEOUT_MS = 15_000;
const METRICS_TIMEOUT_MS = 5_000;
const SNAPSHOT_CREATE_TIMEOUT_MS = 120_000;
const SNAPSHOT_VERIFY_TIMEOUT_MS = 30_000;
const SNAPSHOT_DELETE_TIMEOUT_MS = 30_000;
const IN_USE_RETRY_DEFER_MS = 60 * 60 * 1000;
const MAX_SNAPSHOT_LIST_PAGES = 10;

const UNHEALTHY_CPU_PCT = 95;
const UNHEALTHY_MEMORY_PCT = 90;

export type RunAutomaticBackupArgs = {
  userId: string;
  sandboxId: string;
  region: TriggerRunRegion;
  utcDay?: string;
  attemptId?: string;
  nowMs?: number;
};

export type RunAutomaticBackupResult = {
  outcome: CloudBackupRunOutcome;
  backupId?: string;
  verifiedBackupCount: number;
  rotatedCount: number;
  durationMs: number;
};

function parseRecordObject(raw: unknown): Record<string, unknown> | null {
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

function hasActiveRecoveryOrResumeFailureBlocker(args: {
  consentRaw: unknown;
  resultRaw: unknown;
  failureRaw: unknown;
  sandboxId: string;
  region: TriggerRunRegion;
}): boolean {
  if (args.consentRaw !== null && args.consentRaw !== undefined) {
    const consent = parseRecordObject(args.consentRaw);
    if (!consent) return true;
    const status = consent.status;
    if (status === "confirmed") return true;
    if (status === "executing") {
      const result = parseRecordObject(args.resultRaw);
      const target = parseRecordObject(consent.target);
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
      if (!validCompletedResult) return true;
    } else if (
      status !== "offered" &&
      status !== "declined" &&
      status !== "failed"
    ) {
      return true;
    }
  }

  if (args.failureRaw !== null && args.failureRaw !== undefined) {
    const failure = parseRecordObject(args.failureRaw);
    if (!failure) return true;
    if (
      failure.sandboxId === args.sandboxId &&
      failure.region === args.region
    ) {
      return true;
    }
  }

  return false;
}

function isTimeoutOrNetworkError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return true;
    }
    if (
      /\btimeout\b|\btimed out\b|\bfetch failed\b|\beconnreset\b|\bsocket\b/i.test(
        error.message,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Classify E2B `mode: "filesystem"` createSnapshot rejections without ever
 * substituting a memory snapshot. Note E2B SDK `handleApiError` surfaces
 * statusCode and message (not `.error_code`) on non-GuestUnresponsive errors.
 */
function classifyCreateSnapshotFailure(
  error: unknown,
):
  | "failed_filesystem_snapshot_disabled"
  | "failed_unsupported_node"
  | "failed_state_transition"
  | "failed_uncertain_timeout"
  | "failed_provider_error" {
  if (error instanceof SandboxError) {
    const status = error.statusCode;
    const msg = error.message ?? "";
    if (
      status === 400 &&
      /snapshot_filesystem_only_disabled|filesystem.*disabled|not enabled/i.test(
        msg,
      )
    ) {
      return "failed_filesystem_snapshot_disabled";
    }
    if (
      status === 409 &&
      /snapshot_filesystem_only_unsupported_node|unsupported_node|predates/i.test(
        msg,
      )
    ) {
      return "failed_unsupported_node";
    }
    if (status === 409) {
      return "failed_state_transition";
    }
    if (status === 400) {
      return "failed_filesystem_snapshot_disabled";
    }
  }
  if (isTimeoutOrNetworkError(error)) {
    return "failed_uncertain_timeout";
  }
  return "failed_provider_error";
}

async function findSnapshotByName(args: {
  sandboxId: string;
  snapshotName: string;
  expectedSnapshotId?: string;
  connectionOptions?: { apiKey: string; domain: string };
}): Promise<{ snapshotId: string; names: string[] } | null> {
  const paginator = Sandbox.listSnapshots({
    ...args.connectionOptions,
    sandboxId: args.sandboxId,
    name: args.snapshotName,
    retries: 3,
    requestTimeoutMs: SNAPSHOT_VERIFY_TIMEOUT_MS,
  });
  let pages = 0;
  do {
    if (++pages > MAX_SNAPSHOT_LIST_PAGES) return null;
    const items = await paginator.nextItems();
    for (const item of items) {
      const idMatch =
        args.expectedSnapshotId !== undefined
          ? item.snapshotId === args.expectedSnapshotId
          : true;
      const nameMatch =
        item.snapshotId.includes(args.snapshotName) ||
        item.names.some((n) => n.includes(args.snapshotName));
      if (idMatch && nameMatch) {
        return { snapshotId: item.snapshotId, names: item.names };
      }
    }
  } while (paginator.hasNext);
  return null;
}

async function isSandboxHealthyForBackup(
  sandboxId: string,
  info: SandboxInfo,
  connectionOptions?: { apiKey: string; domain: string },
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (info.envdUnresponsiveAtPause) return false;
  try {
    const metrics = await Sandbox.getMetrics(sandboxId, {
      ...connectionOptions,
      start: new Date(nowMs - 2 * 60_000),
      end: new Date(nowMs),
      retries: 0,
      requestTimeoutMs: METRICS_TIMEOUT_MS,
    });
    if (metrics.length === 0) return true;
    const latest = metrics[metrics.length - 1];
    if (
      Number.isFinite(latest.cpuUsedPct) &&
      latest.cpuUsedPct >= UNHEALTHY_CPU_PCT
    ) {
      return false;
    }
    if (
      Number.isFinite(latest.memUsed) &&
      Number.isFinite(latest.memTotal) &&
      latest.memTotal > 0 &&
      (latest.memUsed / latest.memTotal) * 100 >= UNHEALTHY_MEMORY_PCT
    ) {
      return false;
    }
    return true;
  } catch {
    // Metrics blips should not trigger false unhealthy skips when getInfo
    // confirmed a healthy running sandbox; real saturation is caught above.
    return true;
  }
}

/**
 * Inspect the actual `/tmp/hackerai-background` process registry on a sandbox
 * ALREADY verified to be `running` (never called on paused sandboxes).
 * Fails closed (treats probe error as busy) so background work is never paused
 * mid-execution.
 */
async function hasActiveBackgroundWorkOnRunningSandbox(
  sandboxId: string,
  connectionOptions?: { apiKey: string; domain: string },
): Promise<boolean> {
  try {
    const sandbox = await Sandbox.connect(sandboxId, {
      ...connectionOptions,
      timeoutMs: E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
      requestTimeoutMs: INFO_TIMEOUT_MS,
    });
    const running = await listCloudBackgroundProcesses(sandbox);
    return running.length > 0;
  } catch {
    return true;
  }
}

async function registerAndRotateWithHoldCheck(args: {
  userId: string;
  record: WorkspaceBackupRecord;
  connectionOptions?: { apiKey: string; domain: string };
}): Promise<
  | { registered: false }
  | {
      registered: true;
      verifiedBackupCount: number;
      rotatedCount: number;
    }
> {
  // Acquire an evidence-deletion claim BEFORE deciding whether rotation may
  // mark and delete excess backups. If an evidence hold is active (or hold
  // status cannot be verified), retain all verified backups beyond the limit.
  let deletionClaim: Awaited<ReturnType<typeof claimEvidenceDeletion>> | null =
    null;
  try {
    deletionClaim = await claimEvidenceDeletion(args.userId);
  } catch {
    deletionClaim = null;
  }

  try {
    const registration = await recordVerifiedBackupAndFindExcess(
      args.userId,
      args.record,
      { allowRotation: deletionClaim !== null },
    );

    if (!registration.registered) {
      // Cleanup or account deletion started while the snapshot was being
      // created. Only delete the newly created snapshot immediately while an
      // active evidence-deletion claim is held; otherwise preserve a durable,
      // non-restorable pending cleanup record for the hold-aware sweep.
      let deletedNow = false;
      if (deletionClaim !== null) {
        try {
          await Sandbox.deleteSnapshot(args.record.snapshotId, {
            ...args.connectionOptions,
            retries: 1,
            requestTimeoutMs: SNAPSHOT_DELETE_TIMEOUT_MS,
          });
          deletedNow = true;
        } catch {
          deletedNow = false;
        }
      }
      if (deletedNow) {
        await removePendingBackupAttempt(
          args.userId,
          args.record.snapshotName,
        ).catch(() => {});
      } else {
        await recordPendingBackupAttempt(args.userId, {
          attemptId: randomUUID(),
          kind: "automatic_filesystem",
          snapshotName: args.record.snapshotName,
          snapshotId: args.record.snapshotId,
          sourceSandboxId: args.record.sourceSandboxId,
          region: args.record.region,
          cluster: args.record.cluster,
          utcDay: args.record.utcDay,
          status: "uncertain",
          startedAtMs: args.record.createdAtMs,
          updatedAtMs: Date.now(),
          cleanupAfterMs: 0,
          expiresAtMs: args.record.expiresAtMs,
          ...(args.record.convexUrl
            ? { convexUrl: args.record.convexUrl }
            : {}),
        }).catch(() => {});
      }
      return { registered: false };
    }

    await removePendingBackupAttempt(
      args.userId,
      args.record.snapshotName,
    ).catch(() => {});

    const rotatedCount =
      deletionClaim !== null && registration.excessToRotate.length > 0
        ? await deleteRotatedSnapshots(
            args.userId,
            registration.excessToRotate,
            args.connectionOptions,
          )
        : 0;

    return {
      registered: true,
      verifiedBackupCount: registration.verifiedForWorkspace.length,
      rotatedCount,
    };
  } finally {
    await deletionClaim?.release().catch(() => {});
  }
}

async function deleteRotatedSnapshots(
  userId: string,
  excess: readonly WorkspaceBackupRecord[],
  connectionOptions?: { apiKey: string; domain: string },
): Promise<number> {
  let rotatedCount = 0;
  for (const old of excess) {
    // Hard isolation guard: never delete anything that is not a verified
    // HAC-363 automatic filesystem backup with our dedicated prefix.
    if (
      old.kind !== "automatic_filesystem" ||
      !isAutomaticBackupSnapshotName(old.snapshotName)
    ) {
      continue;
    }
    try {
      await Sandbox.deleteSnapshot(old.snapshotId, {
        ...connectionOptions,
        retries: 1,
        requestTimeoutMs: SNAPSHOT_DELETE_TIMEOUT_MS,
      });
      await removeBackupRecordFromStore(userId, old.backupId);
      rotatedCount += 1;
    } catch (error) {
      if (isSnapshotInUseBySandboxError(error)) {
        const holdingWorkspaces =
          await resolveHoldingRestoredWorkspacesForBackup({
            userId,
            backupId: old.backupId,
            region: old.region,
          });
        await markBackupRecordRetainedByRestoredCopy(userId, old.backupId, {
          pruneWhenUnused: true,
          holdingRestoredSandboxIds: holdingWorkspaces.map((w) => w.sandboxId),
          nextAttemptAtMs: Date.now() + IN_USE_RETRY_DEFER_MS,
        }).catch(() => {});
        continue;
      }
      // Leave marked pending_delete in expiry ZSET for scheduled orphan cleanup.
      await markBackupRecordPendingDelete(userId, old.backupId).catch(() => {});
    }
  }
  return rotatedCount;
}

/**
 * Execute at most one automatic filesystem-only backup per active Cloud
 * workspace per UTC day at a healthy idle point after work.
 *
 * Hard safety guarantees:
 * - Never wakes a paused sandbox.
 * - Never silently falls back to a memory (`mode: "full"`) snapshot.
 * - Skips busy, unhealthy, recovering, or unowned workspaces.
 * - Reconciles uncertain prior attempts via deterministic snapshot name before
 *   creating a new snapshot, avoiding duplicates.
 * - Verifies the new snapshot exists in E2B before rotating older backups out.
 */
export async function runAutomaticWorkspaceBackup(
  args: RunAutomaticBackupArgs,
): Promise<RunAutomaticBackupResult> {
  const startedAtMs = args.nowMs ?? Date.now();
  const utcDay = args.utcDay ?? formatUtcDay(startedAtMs);
  const attemptId = args.attemptId ?? randomUUID();
  const activeConvexUrl = readCurrentConvexUrlBestEffort();
  const cluster = getE2BClusterRouting(args.region).createCluster;

  const finish = async (
    outcome: CloudBackupRunOutcome,
    extra: {
      backupId?: string;
      verifiedBackupCount?: number;
      rotatedCount?: number;
    } = {},
  ): Promise<RunAutomaticBackupResult> => {
    const durationMs = Math.max(0, (args.nowMs ?? Date.now()) - startedAtMs);
    const verifiedBackupCount =
      extra.verifiedBackupCount ??
      (await listUserBackupRecords(args.userId)).filter(
        (b) => b.status === "verified" && b.expiresAtMs > Date.now(),
      ).length;
    const rotatedCount = extra.rotatedCount ?? 0;

    trackBackupAttemptCompleted({
      userId: args.userId,
      attemptId,
      outcome,
      region: args.region,
      cluster: cluster.cluster,
      sandboxId: args.sandboxId,
      durationMs,
      verifiedBackupCount,
      rotatedCount,
    });

    return {
      outcome,
      ...(extra.backupId ? { backupId: extra.backupId } : {}),
      verifiedBackupCount,
      rotatedCount,
      durationMs,
    };
  };

  if (areBackupWritesDisabled()) {
    return finish("skipped_writes_disabled");
  }
  if (!isBackupRegionEnabled(args.region)) {
    return finish("skipped_region_disabled");
  }

  const flagDecision = await evaluateCloudBackupsFlagDecision(args.userId);
  if (flagDecision !== true) {
    return finish("skipped_flag_disabled");
  }

  const config = await readBackupConfig(args.userId);
  if (!config.enabled) {
    return finish("skipped_not_enabled");
  }

  try {
    await assertUserCanMakeCostIncurringRequest(args.userId);
  } catch {
    return finish("skipped_recovery_or_cleanup");
  }

  const snapshotName = buildBackupSnapshotName(
    args.userId,
    args.sandboxId,
    utcDay,
  );

  // Fast-path daily deduplication check before acquiring workspace lock.
  const priorAttempt = await readBackupDayAttempt(
    args.userId,
    args.sandboxId,
    utcDay,
  );
  if (priorAttempt?.status === "verified") {
    return finish("skipped_already_backed_up_today");
  }

  const lock = await acquireWorkspaceBackupLock(args.userId, args.sandboxId);
  if (!lock) {
    return finish("skipped_lock_conflict");
  }

  try {
    // Re-check day state under lock.
    const lockedAttempt = await readBackupDayAttempt(
      args.userId,
      args.sandboxId,
      utcDay,
    );
    if (lockedAttempt?.status === "verified") {
      return finish("skipped_already_backed_up_today");
    }

    // Reconcile any prior uncertain/in-progress attempt before touching the
    // sandbox so a timed-out snapshot never produces a duplicate.
    if (
      lockedAttempt &&
      (lockedAttempt.status === "uncertain" ||
        lockedAttempt.status === "in_progress")
    ) {
      const reconciled = await findSnapshotByName({
        sandboxId: args.sandboxId,
        snapshotName,
        connectionOptions: cluster.connectionOptions,
      }).catch(() => null);
      if (reconciled) {
        const verifiedAtMs = args.nowMs ?? Date.now();
        const info = await Sandbox.getInfo(args.sandboxId, {
          ...cluster.connectionOptions,
          retries: 1,
          requestTimeoutMs: INFO_TIMEOUT_MS,
        }).catch(() => null);
        const sandboxVersion =
          typeof info?.metadata?.sandboxVersion === "string" &&
          isRecoverableE2BSandboxVersion(info.metadata.sandboxVersion)
            ? info.metadata.sandboxVersion
            : "v13";
        const record: WorkspaceBackupRecord = {
          backupId: createBackupId(),
          kind: "automatic_filesystem",
          snapshotId: reconciled.snapshotId,
          snapshotName,
          sourceSandboxId: args.sandboxId,
          region: args.region,
          cluster: cluster.cluster,
          template: cluster.template,
          sandboxVersion,
          utcDay,
          createdAtMs: lockedAttempt.startedAtMs,
          verifiedAtMs,
          expiresAtMs: verifiedAtMs + CLOUD_BACKUP_RETENTION_MS,
          durationMs: Math.max(0, verifiedAtMs - lockedAttempt.startedAtMs),
          status: "verified",
          ...(activeConvexUrl ? { convexUrl: activeConvexUrl } : {}),
        };
        const reg = await registerAndRotateWithHoldCheck({
          userId: args.userId,
          record,
          connectionOptions: cluster.connectionOptions,
        });
        if (!reg.registered) {
          return finish("skipped_recovery_or_cleanup");
        }
        await writeBackupDayAttempt(args.userId, args.sandboxId, utcDay, {
          attemptId: lockedAttempt.attemptId,
          status: "verified",
          snapshotName,
          snapshotId: reconciled.snapshotId,
          startedAtMs: lockedAttempt.startedAtMs,
          updatedAtMs: verifiedAtMs,
        });
        return finish("reconciled_verified", {
          backupId: record.backupId,
          verifiedBackupCount: reg.verifiedBackupCount,
          rotatedCount: reg.rotatedCount,
        });
      }
    }

    // Coordinate with active recovery, cleanup, deletion, and binding state.
    // Match `cloud-workspace-guard.ts` admission semantics so retained
    // completed recovery results (`verified_ready`), non-blocking consent
    // records (`offered`, `declined`, `failed`), and obsolete resume-failure
    // records from a different sandbox never permanently block backups.
    const redis = createRedisClient();
    if (!redis) return finish("skipped_recovery_or_cleanup");
    const [consentRaw, resultRaw, failureRaw] = await redis.mget<unknown[]>(
      cloudRecoveryConsentKey(args.userId),
      recoveryResultKeyFor(args.userId),
      cloudResumeFailureKey(args.userId),
    );
    if (
      hasActiveRecoveryOrResumeFailureBlocker({
        consentRaw,
        resultRaw,
        failureRaw,
        sandboxId: args.sandboxId,
        region: args.region,
      })
    ) {
      return finish("skipped_recovery_or_cleanup");
    }

    const binding = await readCloudWorkspaceState(args.userId);
    if (
      !binding ||
      binding.phase !== "e2b" ||
      binding.destinationId !== args.sandboxId ||
      binding.region !== args.region ||
      binding.recoveryPending !== undefined
    ) {
      return finish("skipped_workspace_not_bound");
    }

    // Active parent or subagent runs must never be interrupted by a snapshot.
    if ((await reconcileActiveAgentRuns(args.userId)) === "active") {
      return finish("skipped_busy_active_tasks");
    }

    // Read-only zero-wake inspection of sandbox state, owner, and capability.
    let info: SandboxInfo;
    try {
      info = await Sandbox.getInfo(args.sandboxId, {
        ...cluster.connectionOptions,
        retries: 1,
        requestTimeoutMs: INFO_TIMEOUT_MS,
      });
    } catch {
      return finish("failed_provider_error");
    }

    // Hard zero-wake invariant: NEVER wake a paused sandbox just for backup.
    if (info.state !== "running") {
      return finish("skipped_paused");
    }

    if (
      info.metadata?.userID !== args.userId ||
      info.metadata?.template !== cluster.template ||
      (info.metadata?.e2bCluster !== cluster.cluster &&
        !(
          cluster.cluster === "us" && info.metadata?.e2bCluster === undefined
        )) ||
      !isRecoverableE2BSandboxVersion(info.metadata?.sandboxVersion)
    ) {
      return finish("skipped_workspace_not_bound");
    }

    if (hasUnrecognizedWorkspaceMetadata(info.metadata)) {
      return finish("skipped_unrecognized_metadata");
    }

    if (envdVersionAtLeast(info.envdVersion, [0, 5, 0]) !== true) {
      return finish("skipped_unsupported_envd");
    }

    // Skip when detached Cloud background processes are actively running in
    // `/tmp/hackerai-background` (checked ONLY after confirming `state === "running"`).
    if (
      await hasActiveBackgroundWorkOnRunningSandbox(
        args.sandboxId,
        cluster.connectionOptions,
      )
    ) {
      return finish("skipped_busy_background_work");
    }

    if (
      !(await isSandboxHealthyForBackup(
        args.sandboxId,
        info,
        cluster.connectionOptions,
        startedAtMs,
      ))
    ) {
      return finish("skipped_unhealthy");
    }

    // Final active-run gate immediately before snapshot mutation.
    if ((await reconcileActiveAgentRuns(args.userId)) === "active") {
      return finish("skipped_busy_active_tasks");
    }

    const attemptExpiresAtMs = startedAtMs + CLOUD_BACKUP_RETENTION_MS;
    const basePendingAttempt = {
      attemptId,
      kind: "automatic_filesystem" as const,
      snapshotName,
      sourceSandboxId: args.sandboxId,
      region: args.region,
      cluster: cluster.cluster,
      utcDay,
      startedAtMs,
      expiresAtMs: attemptExpiresAtMs,
      ...(activeConvexUrl ? { convexUrl: activeConvexUrl } : {}),
    };

    // Durably register the in-progress attempt BEFORE calling createSnapshot
    // so crashed or timed-out creations remain discoverable by the sweep and
    // account/workspace deletion even if snapshotId is unknown or the sandbox
    // is later deleted. Fail closed if durable registration fails.
    try {
      const registeredAtMs = Date.now();
      await recordPendingBackupAttempt(args.userId, {
        ...basePendingAttempt,
        status: "in_progress",
        updatedAtMs: registeredAtMs,
        cleanupAfterMs: registeredAtMs + PENDING_ATTEMPT_SWEEP_GRACE_MS,
      });
    } catch {
      return finish("failed_provider_error");
    }

    await writeBackupDayAttempt(args.userId, args.sandboxId, utcDay, {
      attemptId,
      status: "in_progress",
      snapshotName,
      startedAtMs,
      updatedAtMs: Date.now(),
    });

    // Filesystem-only snapshot (`mode: "filesystem"`). Never silently substitute
    // a full memory snapshot if disabled or unsupported.
    let created: { snapshotId: string; names: string[] };
    try {
      created = await Sandbox.createSnapshot(args.sandboxId, {
        ...cluster.connectionOptions,
        mode: "filesystem",
        name: snapshotName,
        retries: 0,
        requestTimeoutMs: SNAPSHOT_CREATE_TIMEOUT_MS,
      });
    } catch (error) {
      const failureOutcome = classifyCreateSnapshotFailure(error);
      const failedAtMs = Date.now();
      const definitelyNotCreated =
        failureOutcome === "failed_filesystem_snapshot_disabled" ||
        failureOutcome === "failed_unsupported_node";
      if (definitelyNotCreated) {
        await removePendingBackupAttempt(args.userId, snapshotName).catch(
          () => {},
        );
      } else {
        await recordPendingBackupAttempt(args.userId, {
          ...basePendingAttempt,
          status: "uncertain",
          updatedAtMs: failedAtMs,
          cleanupAfterMs: failedAtMs + PENDING_ATTEMPT_SWEEP_GRACE_MS,
        }).catch(() => {});
      }
      await writeBackupDayAttempt(args.userId, args.sandboxId, utcDay, {
        attemptId,
        status: definitelyNotCreated ? "failed" : "uncertain",
        snapshotName,
        startedAtMs,
        updatedAtMs: failedAtMs,
        failureReason: failureOutcome,
      });
      return finish(failureOutcome);
    }

    if (!created?.snapshotId) {
      const failedAtMs = Date.now();
      await recordPendingBackupAttempt(args.userId, {
        ...basePendingAttempt,
        status: "uncertain",
        updatedAtMs: failedAtMs,
        cleanupAfterMs: failedAtMs + PENDING_ATTEMPT_SWEEP_GRACE_MS,
      }).catch(() => {});
      await writeBackupDayAttempt(args.userId, args.sandboxId, utcDay, {
        attemptId,
        status: "uncertain",
        snapshotName,
        startedAtMs,
        updatedAtMs: failedAtMs,
        failureReason: "missing_snapshot_id",
      });
      return finish("failed_verification");
    }

    // Record the newly returned snapshotId durably before verification so even
    // a worker crash during verification leaves an exact snapshotId for cleanup.
    await recordPendingBackupAttempt(args.userId, {
      ...basePendingAttempt,
      snapshotId: created.snapshotId,
      status: "in_progress",
      updatedAtMs: Date.now(),
      cleanupAfterMs: Date.now() + PENDING_ATTEMPT_SWEEP_GRACE_MS,
    }).catch(() => {});

    // Verify snapshot independently in E2B BEFORE rotating any older good backup out.
    const verified = await findSnapshotByName({
      sandboxId: args.sandboxId,
      snapshotName,
      expectedSnapshotId: created.snapshotId,
      connectionOptions: cluster.connectionOptions,
    }).catch(() => null);

    if (!verified) {
      const failedAtMs = Date.now();
      await recordPendingBackupAttempt(args.userId, {
        ...basePendingAttempt,
        snapshotId: created.snapshotId,
        status: "uncertain",
        updatedAtMs: failedAtMs,
        cleanupAfterMs: failedAtMs + PENDING_ATTEMPT_SWEEP_GRACE_MS,
      }).catch(() => {});
      await writeBackupDayAttempt(args.userId, args.sandboxId, utcDay, {
        attemptId,
        status: "uncertain",
        snapshotName,
        snapshotId: created.snapshotId,
        startedAtMs,
        updatedAtMs: failedAtMs,
        failureReason: "verification_not_found",
      });
      return finish("failed_verification");
    }

    const verifiedAtMs = args.nowMs ?? Date.now();
    const record: WorkspaceBackupRecord = {
      backupId: createBackupId(),
      kind: "automatic_filesystem",
      snapshotId: created.snapshotId,
      snapshotName,
      sourceSandboxId: args.sandboxId,
      region: args.region,
      cluster: cluster.cluster,
      template: cluster.template,
      sandboxVersion: info.metadata.sandboxVersion,
      utcDay,
      createdAtMs: startedAtMs,
      verifiedAtMs,
      expiresAtMs: verifiedAtMs + CLOUD_BACKUP_RETENTION_MS,
      durationMs: Math.max(0, verifiedAtMs - startedAtMs),
      status: "verified",
      ...(activeConvexUrl ? { convexUrl: activeConvexUrl } : {}),
    };

    const reg = await registerAndRotateWithHoldCheck({
      userId: args.userId,
      record,
      connectionOptions: cluster.connectionOptions,
    });
    if (!reg.registered) {
      return finish("skipped_recovery_or_cleanup");
    }

    await writeBackupDayAttempt(args.userId, args.sandboxId, utcDay, {
      attemptId,
      status: "verified",
      snapshotName,
      snapshotId: created.snapshotId,
      startedAtMs,
      updatedAtMs: verifiedAtMs,
    });

    // Keep remaining idle window short after snapshot if still idle so backup
    // does not leave the sandbox running unnecessarily.
    if ((await reconcileActiveAgentRuns(args.userId)) === "idle") {
      await Sandbox.setTimeout(
        args.sandboxId,
        E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
        {
          ...cluster.connectionOptions,
          requestTimeoutMs: 5_000,
        },
      ).catch(() => {});
    }

    return finish("verified", {
      backupId: record.backupId,
      verifiedBackupCount: reg.verifiedBackupCount,
      rotatedCount: reg.rotatedCount,
    });
  } finally {
    await lock.release();
  }
}
