import { randomUUID } from "node:crypto";
import { Sandbox } from "@e2b/code-interpreter";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { reconcileActiveAgentRuns } from "@/lib/api/agent-run-reconciliation";
import {
  activityKeyFor,
  cloudRecoveryConsentKey,
  cloudRecoveryHistoryKey,
  cloudResumeFailureKey,
  cloudWorkspaceDeletionKey,
  cloudWorkspaceRegionKey,
  cloudWorkspaceSelectionHistoryKey,
  cloudWorkspaceStateKey,
  readCloudWorkspaceState,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { workspaceBinding } from "@/lib/ai/tools/utils/cloud-workspace-identity";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";
import {
  createAtWorkspaceSize,
  resolveCloudWorkspaceSize,
} from "@/lib/ai/tools/utils/cloud-workspace-sizing";
import { DEFAULT_NETWORK_POLICY } from "@/lib/cloud-network/policy";
import {
  ensureCloudNetworkForOwnedSandbox,
  readNetworkSettings,
} from "@/lib/cloud-network/service";
import {
  desiredE2BNetwork,
  managedEgressForCluster,
  resolveManagedEgress,
} from "@/lib/cloud-network/managed-egress";
import {
  MAX_RESTORE_ATTEMPTS_PER_WINDOW,
  MAX_RESTORED_COPIES,
  isAutomaticBackupSnapshotName,
  type CloudBackupRestoreFailureReason,
  type PublicRestoredCopy,
  type WorkspaceBackupRestoreState,
} from "./types";
import {
  markWorkspaceForDeletion,
  readRestoredCopies,
} from "./restored-copies";
import {
  claimBackupRestore,
  listUserBackupRecords,
  readBackupRestoreState,
  recordRestoredCopyLineage,
  reserveRestoreAttempt,
  updateBackupRestoreStateIfTokenMatches,
} from "./store";
import {
  trackBackupRestoreCompleted,
  trackBackupRestoreRequested,
  trackBackupWorkspaceSwitched,
} from "./analytics";

const CREATE_TIMEOUT_MS = 120_000;
const VERIFY_TIMEOUT_MS = 20_000;
const PAUSE_TIMEOUT_MS = 60_000;
const RESTORE_SANDBOX_INITIAL_TTL_MS = 5 * 60_000;
const MAX_SNAPSHOT_LIST_PAGES = 10;

/**
 * Strip only ephemeral HackerAI runtime/background/handoff state inside the
 * newly restored copy so stale processes, browser shims, or recovery probes
 * can never reactivate, while preserving all user files under /home/user.
 */
const RESTORE_HYGIENE_AND_VERIFY_CMD = [
  "rm -rf /tmp/hackerai-background /tmp/hackerai-browser-* /tmp/hackerai-ws-dl-* /tmp/.hackerai-handoff* /home/user/.hackerai-recovery-* 2>/dev/null || true",
  "test -d /home/user && test -r /home/user && echo RESTORE_OK",
].join("; ");

export class BackupRestoreError extends Error {
  constructor(
    readonly reason: CloudBackupRestoreFailureReason,
    readonly status: number,
    message: string,
    /** Copies the user can delete to make room, when that is the way out. */
    readonly copies?: PublicRestoredCopy[],
  ) {
    super(message);
    this.name = "BackupRestoreError";
  }
}

export class BackupSwitchError extends Error {
  constructor(
    readonly code:
      | "restore_not_ready"
      | "active_tasks"
      | "recovery_in_progress"
      | "workspace_unavailable"
      | "ownership_mismatch"
      | "switch_conflict",
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BackupSwitchError";
  }
}

async function isUserUnderEvidenceHold(userId: string): Promise<boolean> {
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  if (!serviceKey) return false;
  try {
    return Boolean(
      await getConvexClient().query(api.evidenceHolds.isHeldForBackend, {
        serviceKey,
        userId,
      }),
    );
  } catch {
    return true;
  }
}

async function verifySnapshotStillExists(args: {
  snapshotId: string;
  snapshotName: string;
  connectionOptions?: { apiKey: string; domain: string };
}): Promise<boolean> {
  const paginator = Sandbox.listSnapshots({
    ...args.connectionOptions,
    name: args.snapshotName,
    retries: 2,
    requestTimeoutMs: VERIFY_TIMEOUT_MS,
  });
  let pages = 0;
  do {
    if (++pages > MAX_SNAPSHOT_LIST_PAGES) return false;
    const items = await paginator.nextItems();
    if (items.some((item) => item.snapshotId === args.snapshotId)) {
      return true;
    }
  } while (paginator.hasNext);
  return false;
}

/**
 * An unfinished copy is listed in the workspace switcher, so the user may have
 * worked in it and then switched away. Every switch archives the previous
 * selection, so the current selection plus that history shows whether the copy
 * was ever selected. Unreadable or fenced state counts as selected. The copy
 * cannot be selected after this check, so the caller can delete it.
 */
async function blockAndCheckEverSelected(
  userId: string,
  sandboxId: string,
): Promise<boolean> {
  try {
    const redis = createRedisClient();
    if (!redis) return true;
    await markWorkspaceForDeletion(userId, sandboxId);
    // Read the selection first: a switch between the two reads has then already
    // archived it, so the copy cannot be missed by both.
    const binding = await readCloudWorkspaceState(userId);
    if (
      binding &&
      (binding.phase !== "e2b" || binding.destinationId === sandboxId)
    ) {
      return true;
    }
    const history = await redis.hgetall(
      cloudWorkspaceSelectionHistoryKey(userId),
    );
    return JSON.stringify(history ?? {}).includes(sandboxId);
  } catch {
    return true;
  }
}

/** Delete the copy a stale restore left behind, but only if nobody used it. */
async function discardUnusedStaleCopy(
  userId: string,
  stale: WorkspaceBackupRestoreState,
  nowMs: number,
): Promise<void> {
  const sandboxId = stale.restoredSandboxId;
  if (!sandboxId) return;
  let connectionOptions;
  try {
    connectionOptions = getE2BClusterRouting(stale.region).createCluster
      .connectionOptions;
  } catch {
    return;
  }
  const info = await Sandbox.getInfo(sandboxId, {
    ...connectionOptions,
    retries: 0,
    requestTimeoutMs: 5_000,
  }).catch(() => null);
  if (
    !info ||
    (info.state !== "running" && info.state !== "paused") ||
    info.metadata?.userID !== userId ||
    info.metadata?.workspaceCreationToken !== stale.token
  ) {
    return;
  }
  // Check last, so no slow provider call sits between this and the deletion.
  if (await blockAndCheckEverSelected(userId, sandboxId)) {
    // The new claim replaced the only record tying this copy to its backup.
    // Keep that link so a refused backup deletion can still name the copy.
    await recordRestoredCopyLineage(userId, {
      restoredSandboxId: sandboxId,
      restoreToken: stale.token,
      backupId: stale.backupId,
      region: stale.region,
      cluster: stale.cluster,
      voluntaryRestore: !stale.sourceUnavailableAtRequest,
      createdAtMs: nowMs,
    });
    return;
  }
  await Sandbox.kill(sandboxId, {
    ...connectionOptions,
    requestTimeoutMs: 5_000,
  }).catch(() => {});
}

/**
 * Why another copy may not be created now, or null when it may. Call only while
 * holding the restore claim: it allows one restore per user at a time, so two
 * requests can never both take the last place. An allowed attempt is counted.
 */
async function findRestoreLimitRefusal(
  userId: string,
): Promise<BackupRestoreError | null> {
  try {
    // Deleting every workspace sets this state first, then withdraws a restore
    // that already holds the claim.
    const binding = await readCloudWorkspaceState(userId);
    if (binding?.phase === "cleanup" || binding?.phase === "deleted") {
      return new BackupRestoreError(
        "workspaces_deleted",
        409,
        "Your Cloud workspaces are being deleted, so no copy was created.",
      );
    }
    const { count, deletable } = await readRestoredCopies(userId);
    if (count >= MAX_RESTORED_COPIES) {
      const names = new Intl.ListFormat("en", { type: "disjunction" }).format(
        deletable.map(
          ({ shortId, region }) =>
            `${shortId} (${region === "eu-central-1" ? "Europe" : "US"})`,
        ),
      );
      return new BackupRestoreError(
        "copy_limit",
        409,
        `You can keep up to ${MAX_RESTORED_COPIES} restored copies. Delete one you no longer need, then restore again: ${names}.`,
        deletable,
      );
    }
    const waitMs = await reserveRestoreAttempt(userId);
    if (waitMs > 0) {
      const minutes = Math.ceil(waitMs / 60_000);
      return new BackupRestoreError(
        "attempt_limit",
        429,
        `You can restore up to ${MAX_RESTORE_ATTEMPTS_PER_WINDOW} times an hour. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}. Your current workspace is untouched.`,
      );
    }
    return null;
  } catch {
    return new BackupRestoreError(
      "limits_unavailable",
      503,
      "Could not check your existing restored copies, so no new copy was created. Your current workspace is untouched. Try again in a few minutes.",
    );
  }
}

/**
 * Restore a verified automatic filesystem backup into a separate new Cloud
 * workspace.
 *
 * Hard safety guarantees:
 * - Rechecks ownership, entitlement, evidence hold, region, current network
 *   restrictions, and snapshot existence before creating anything.
 * - Never modifies `cloud_workspace_migration:v1:${userId}` or the original
 *   workspace, including on failure.
 * - Writes ONLY the 6 allow-listed E2B metadata keys so the restored copy
 *   stays compatible with `isOwnedWorkspace`, `chooseWorkspace`, and HAC-204.
 * - Applies current network restrictions and attributed egress, cleans
 *   ephemeral runtime artifacts, verifies `/home/user` readability, and pauses
 *   the restored copy BEFORE offering to switch.
 * - Kills the new copy on any verification failure so broken copies are never
 *   offered to the user.
 */
export async function restoreWorkspaceBackupAsNewCopy(args: {
  userId: string;
  backupId: string;
  restoreToken?: string;
  nowMs?: number;
}): Promise<WorkspaceBackupRestoreState> {
  const startedAtMs = args.nowMs ?? Date.now();
  const restoreToken = args.restoreToken ?? randomUUID();

  try {
    await assertUserCanMakeCostIncurringRequest(args.userId);
  } catch {
    throw new BackupRestoreError(
      "entitlement_denied",
      403,
      "Your account cannot create a restored workspace right now.",
    );
  }

  if (await isUserUnderEvidenceHold(args.userId)) {
    throw new BackupRestoreError(
      "evidence_hold",
      403,
      "Workspace restore is unavailable while an account hold is active.",
    );
  }

  const records = await listUserBackupRecords(args.userId);
  const backup = records.find(
    (item) =>
      item.backupId === args.backupId &&
      item.kind === "automatic_filesystem" &&
      item.status === "verified" &&
      isAutomaticBackupSnapshotName(item.snapshotName),
  );
  if (!backup) {
    throw new BackupRestoreError(
      "backup_not_found",
      404,
      "That workspace backup is no longer available.",
    );
  }
  if (backup.expiresAtMs <= startedAtMs) {
    throw new BackupRestoreError(
      "backup_expired",
      410,
      "That workspace backup has expired.",
    );
  }

  let cluster;
  try {
    cluster = getE2BClusterRouting(backup.region).createCluster;
  } catch {
    throw new BackupRestoreError(
      "region_unavailable",
      503,
      "The region for this backup is currently unavailable.",
    );
  }

  const redis = createRedisClient();
  const sourceUnavailableAtRequest = Boolean(
    redis && (await redis.get(cloudResumeFailureKey(args.userId))) !== null,
  );

  const initialState: WorkspaceBackupRestoreState = {
    token: restoreToken,
    backupId: backup.backupId,
    sourceSandboxId: backup.sourceSandboxId,
    region: backup.region,
    cluster: cluster.cluster,
    status: "restoring",
    startedAtMs,
    updatedAtMs: startedAtMs,
    sourceUnavailableAtRequest,
  };

  const claim = await claimBackupRestore(
    args.userId,
    initialState,
    startedAtMs,
  );
  if (!claim.claimed) {
    if (claim.existing?.token === restoreToken) {
      // Reconcile an interrupted same-token restore ONLY if hygiene cleanup,
      // network verification, and /home/user readability checks already passed
      // (`checksPassedAtMs` recorded) and the paused copy matches owner/token.
      if (
        claim.existing.status === "restoring" &&
        claim.existing.restoredSandboxId &&
        claim.existing.checksPassedAtMs !== undefined
      ) {
        const reconciledInfo = await Sandbox.getInfo(
          claim.existing.restoredSandboxId,
          {
            ...cluster.connectionOptions,
            retries: 1,
            requestTimeoutMs: VERIFY_TIMEOUT_MS,
          },
        ).catch(() => null);
        if (
          reconciledInfo &&
          reconciledInfo.state === "paused" &&
          reconciledInfo.metadata?.userID === args.userId &&
          reconciledInfo.metadata?.workspaceCreationToken === restoreToken
        ) {
          const reconciledAtMs = Date.now();
          const reconciledState: WorkspaceBackupRestoreState = {
            ...claim.existing,
            status: "verified",
            updatedAtMs: reconciledAtMs,
            restoredAtMs: claim.existing.restoredAtMs ?? reconciledAtMs,
          };
          const updated = await updateBackupRestoreStateIfTokenMatches(
            args.userId,
            restoreToken,
            reconciledState,
          );
          if (!updated) {
            throw new BackupRestoreError(
              "restore_in_progress",
              409,
              "Another workspace restore has replaced this request. Refresh and try again.",
            );
          }
          await recordRestoredCopyLineage(args.userId, {
            restoredSandboxId: claim.existing.restoredSandboxId,
            restoreToken,
            backupId: claim.existing.backupId,
            region: claim.existing.region,
            cluster: claim.existing.cluster,
            voluntaryRestore: !claim.existing.sourceUnavailableAtRequest,
            createdAtMs: reconciledAtMs,
          });
          return reconciledState;
        }
      }
      return claim.existing;
    }
    throw new BackupRestoreError(
      "restore_in_progress",
      409,
      "Another workspace restore is already in progress. Wait for it to finish.",
    );
  }

  const staleRestore =
    claim.replaced?.status === "restoring" ? claim.replaced : null;
  if (staleRestore) {
    await discardUnusedStaleCopy(args.userId, staleRestore, startedAtMs);
  }

  trackBackupRestoreRequested({
    userId: args.userId,
    restoreToken,
    backupCreatedAtMs: backup.createdAtMs,
    region: backup.region,
    sourceUnavailable: sourceUnavailableAtRequest,
    nowMs: startedAtMs,
  });

  const failWithState = async (
    error: BackupRestoreError,
    nextState: WorkspaceBackupRestoreState | null,
  ): Promise<never> => {
    await updateBackupRestoreStateIfTokenMatches(
      args.userId,
      restoreToken,
      nextState,
    ).catch(() => {});
    trackBackupRestoreCompleted({
      userId: args.userId,
      restoreToken,
      outcome: "failed",
      region: backup.region,
      cluster: cluster.cluster,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      sourceUnavailable: sourceUnavailableAtRequest,
      failureReason: error.reason,
    });
    throw error;
  };
  const failRestore = (
    reason: CloudBackupRestoreFailureReason,
    status: number,
    message: string,
  ) =>
    failWithState(new BackupRestoreError(reason, status, message), {
      ...initialState,
      status: "failed",
      updatedAtMs: Date.now(),
      failureReason: reason,
    });

  // Re-verify the snapshot still exists in E2B before allocating compute.
  const snapshotPresent = await verifySnapshotStillExists({
    snapshotId: backup.snapshotId,
    snapshotName: backup.snapshotName,
    connectionOptions: cluster.connectionOptions,
  }).catch(() => false);
  if (!snapshotPresent) {
    await failRestore(
      "snapshot_missing",
      404,
      "The backup snapshot could not be found. Your current workspace is untouched.",
    );
  }

  // Resolve current network restrictions, managed egress, and workspace size.
  let desiredNetwork: ReturnType<typeof desiredE2BNetwork> | undefined;
  let workspaceSize:
    Awaited<ReturnType<typeof resolveCloudWorkspaceSize>> | undefined;
  try {
    const [networkSettings, managedEgress, size] = await Promise.all([
      readNetworkSettings(args.userId),
      Promise.resolve().then(() => resolveManagedEgress(args.userId)),
      resolveCloudWorkspaceSize(args.userId),
    ]);
    desiredNetwork = desiredE2BNetwork(
      networkSettings?.policy ?? DEFAULT_NETWORK_POLICY,
      managedEgressForCluster(managedEgress, cluster.cluster),
    );
    workspaceSize = size;
  } catch {
    return await failRestore(
      "network_unavailable",
      503,
      "Could not verify your current network settings before restoring. Your current workspace is untouched.",
    );
  }
  if (!workspaceSize) {
    return await failRestore(
      "network_unavailable",
      503,
      "Could not verify your current network settings before restoring. Your current workspace is untouched.",
    );
  }

  const refusal = await findRestoreLimitRefusal(args.userId);
  if (refusal) {
    // Nothing was created, so bring back the previous restore's result. The
    // same token can then be retried once there is room.
    await failWithState(refusal, staleRestore ? null : claim.replaced);
  }

  let restoredSandbox: Sandbox | null = null;
  let claimHeld = true;
  try {
    const created = await createAtWorkspaceSize(workspaceSize, (resources) =>
      Sandbox.create(backup.snapshotId, {
        ...cluster.connectionOptions,
        network: desiredNetwork,
        retries: 0,
        requestTimeoutMs: CREATE_TIMEOUT_MS,
        timeoutMs: RESTORE_SANDBOX_INITIAL_TTL_MS,
        lifecycle: { onTimeout: "pause", autoResume: true },
        secure: true,
        idempotencyKey: restoreToken,
        ...resources,
        // Strictly match CUSTOMER_RECOVERY_METADATA_KEYS so the restored copy
        // stays selectable and eligible for future recovery without extra keys.
        metadata: {
          userID: args.userId,
          template: cluster.template,
          secure: "true",
          sandboxVersion: backup.sandboxVersion,
          e2bCluster: cluster.cluster,
          workspaceCreationToken: restoreToken,
        },
      }),
    );
    restoredSandbox = created.sandbox;
    // Persist the created sandbox ID while still `restoring` so an interrupted
    // request or transient final-write error can safely reconcile the copy.
    claimHeld = await updateBackupRestoreStateIfTokenMatches(
      args.userId,
      restoreToken,
      {
        ...initialState,
        restoredSandboxId: restoredSandbox.sandboxId,
        updatedAtMs: Date.now(),
      },
    ).catch(() => true);
  } catch {
    await failRestore(
      "create_failed",
      503,
      "Could not create a restored copy from this backup. Your current workspace is untouched.",
    );
  }

  if (!claimHeld) {
    // Deleting every workspace withdrew this restore while E2B was creating the
    // copy, and may have listed the workspaces before this one existed.
    await Sandbox.kill(restoredSandbox!.sandboxId, {
      ...cluster.connectionOptions,
      requestTimeoutMs: VERIFY_TIMEOUT_MS,
    }).catch(() => {});
    await failWithState(
      new BackupRestoreError(
        "workspaces_deleted",
        409,
        "This restore was stopped before it finished, so no copy was kept.",
      ),
      null,
    );
  }

  // Verify ownership, apply current attributed network policy, clean ephemeral
  // runtime directories, verify /home/user readability, and pause before offering.
  try {
    const info = await restoredSandbox!.getInfo({
      requestTimeoutMs: VERIFY_TIMEOUT_MS,
    });
    if (
      info.metadata?.userID !== args.userId ||
      info.metadata?.template !== cluster.template ||
      (info.metadata?.e2bCluster !== cluster.cluster &&
        !(cluster.cluster === "us" && info.metadata?.e2bCluster === undefined))
    ) {
      throw new Error("ownership_mismatch");
    }

    await ensureCloudNetworkForOwnedSandbox(
      restoredSandbox!,
      args.userId,
      cluster.cluster,
      AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    );

    const check = await restoredSandbox!.commands.run(
      RESTORE_HYGIENE_AND_VERIFY_CMD,
      {
        timeoutMs: VERIFY_TIMEOUT_MS,
        requestTimeoutMs: VERIFY_TIMEOUT_MS,
      },
    );
    if (
      check.exitCode !== 0 ||
      !String(check.stdout ?? "").includes("RESTORE_OK")
    ) {
      throw new Error("verification_failed");
    }

    // Record checksPassedAtMs in Redis (never in E2B sandbox metadata) right
    // before pausing so same-token reconciliation only ever promotes copies
    // whose ownership, network, hygiene, and readability checks succeeded.
    const checksPassedAtMs = Date.now();
    await updateBackupRestoreStateIfTokenMatches(args.userId, restoreToken, {
      ...initialState,
      restoredSandboxId: restoredSandbox!.sandboxId,
      checksPassedAtMs,
      updatedAtMs: checksPassedAtMs,
    }).catch(() => {});

    const paused = await restoredSandbox!.pause({
      retries: 0,
      requestTimeoutMs: PAUSE_TIMEOUT_MS,
    });
    if (!paused) {
      throw new Error("pause_failed");
    }
  } catch (error) {
    // Discard an unverified restored copy immediately; never offer a broken copy.
    if (restoredSandbox) {
      await Sandbox.kill(restoredSandbox.sandboxId, {
        ...cluster.connectionOptions,
        requestTimeoutMs: VERIFY_TIMEOUT_MS,
      }).catch(() => {});
    }
    const reason: CloudBackupRestoreFailureReason =
      error instanceof Error && error.message === "ownership_mismatch"
        ? "ownership_mismatch"
        : error instanceof Error && error.message === "pause_failed"
          ? "pause_failed"
          : "verification_failed";
    await failRestore(
      reason,
      503,
      "The restored workspace failed verification and was discarded. Your current workspace is untouched.",
    );
  }

  const verifiedAtMs = Date.now();
  const verifiedState: WorkspaceBackupRestoreState = {
    ...initialState,
    status: "verified",
    updatedAtMs: verifiedAtMs,
    restoredSandboxId: restoredSandbox!.sandboxId,
    checksPassedAtMs: verifiedAtMs,
    restoredAtMs: verifiedAtMs,
  };

  let verifiedSaved = false;
  try {
    verifiedSaved = await updateBackupRestoreStateIfTokenMatches(
      args.userId,
      restoreToken,
      verifiedState,
    );
  } catch {
    // One immediate retry for transient Redis blips before surfacing a clear
    // retryable error; `restoredSandboxId` + `checksPassedAtMs` are persisted.
    try {
      verifiedSaved = await updateBackupRestoreStateIfTokenMatches(
        args.userId,
        restoreToken,
        verifiedState,
      );
    } catch {
      throw new BackupRestoreError(
        "verification_failed",
        503,
        "Your restored copy was created, but we could not save its status yet. Retry to finish.",
      );
    }
  }
  if (!verifiedSaved) {
    // A newer restore claim (or a same-token retry + switch) superseded this
    // token. Never kill the paused copy here because the user may already have
    // switched to it; return 409 without overwriting the newer claim.
    throw new BackupRestoreError(
      "restore_in_progress",
      409,
      "Another workspace restore has replaced this request. Refresh and try again.",
    );
  }
  await recordRestoredCopyLineage(args.userId, {
    restoredSandboxId: restoredSandbox!.sandboxId,
    restoreToken,
    backupId: backup.backupId,
    region: backup.region,
    cluster: cluster.cluster,
    voluntaryRestore: !sourceUnavailableAtRequest,
    createdAtMs: verifiedAtMs,
  });

  trackBackupRestoreCompleted({
    userId: args.userId,
    restoreToken,
    outcome: "verified",
    region: backup.region,
    cluster: cluster.cluster,
    restoredSandboxId: restoredSandbox!.sandboxId,
    durationMs: Math.max(0, verifiedAtMs - startedAtMs),
    sourceUnavailable: sourceUnavailableAtRequest,
  });

  return verifiedState;
}

/**
 * Explicitly switch the user's active Cloud workspace binding to a verified
 * restored copy, archiving the prior binding into selection history and
 * leaving the original workspace intact in E2B so it stays selectable.
 *
 * Handles unavailable originals cleanly by archiving stale resume-failure
 * evidence pointing at the old sandbox ID while refusing to interfere with an
 * in-flight HAC-204 recovery execution.
 */
export async function switchToRestoredWorkspace(args: {
  userId: string;
  restoreToken: string;
  signal?: AbortSignal;
}): Promise<{
  workspaceId: string;
  region: WorkspaceBackupRestoreState["region"];
  restore: WorkspaceBackupRestoreState;
}> {
  const restore = await readBackupRestoreState(args.userId);
  if (
    !restore ||
    restore.token !== args.restoreToken ||
    restore.status !== "verified" ||
    !restore.restoredSandboxId
  ) {
    throw new BackupSwitchError(
      "restore_not_ready",
      409,
      "The restored workspace is not ready to switch to.",
    );
  }

  if ((await reconcileActiveAgentRuns(args.userId)) === "active") {
    throw new BackupSwitchError(
      "active_tasks",
      409,
      "Finish or stop active Agent tasks before switching workspaces.",
    );
  }

  const currentBinding = await readCloudWorkspaceState(args.userId);
  if (
    currentBinding &&
    (currentBinding.phase === "recovery" ||
      currentBinding.phase === "cleanup" ||
      currentBinding.phase === "deleted" ||
      currentBinding.phase === "provisioning")
  ) {
    throw new BackupSwitchError(
      "recovery_in_progress",
      409,
      "Cannot switch workspaces while recovery or cleanup is in progress.",
    );
  }

  const cluster = getE2BClusterRouting(restore.region).createCluster;
  let info;
  try {
    info = await Sandbox.getInfo(restore.restoredSandboxId, {
      ...cluster.connectionOptions,
      retries: 1,
      requestTimeoutMs: VERIFY_TIMEOUT_MS,
      ...(args.signal ? { signal: args.signal } : {}),
    });
  } catch {
    throw new BackupSwitchError(
      "workspace_unavailable",
      503,
      "Could not verify the restored workspace. Your current workspace is unchanged.",
    );
  }

  if (
    info.metadata?.userID !== args.userId ||
    info.metadata?.template !== cluster.template ||
    (info.metadata?.e2bCluster !== cluster.cluster &&
      !(cluster.cluster === "us" && info.metadata?.e2bCluster === undefined))
  ) {
    throw new BackupSwitchError(
      "ownership_mismatch",
      403,
      "Restored workspace ownership could not be verified.",
    );
  }

  const redis = createRedisClient();
  if (!redis) {
    throw new BackupSwitchError(
      "workspace_unavailable",
      503,
      "Workspace store is temporarily unavailable.",
    );
  }

  const nextBinding = workspaceBinding(
    restore.restoredSandboxId,
    restore.region,
    "selected",
  );
  const archiveKey = `switch-restored:${restore.token}`;
  const switchedAtMs = Date.now();

  const switched = await redis.eval(
    `if redis.call('EXISTS', KEYS[7]) == 1 then
       return -1
     end
     if redis.call('EXISTS', KEYS[8]) == 1 then
       return 0
     end
     local consentRaw = redis.call('GET', KEYS[4])
     if consentRaw then
       local ok, consent = pcall(cjson.decode, consentRaw)
       if not ok or type(consent) ~= 'table' or consent.status == 'confirmed' or consent.status == 'executing' then
         return 0
       end
     end
     local raw = redis.call('GET', KEYS[1])
     if raw then
       local ok, current = pcall(cjson.decode, raw)
       if not ok or type(current) ~= 'table' or current.phase ~= 'e2b' then
         return 0
       end
       if current.token then
         redis.call('HSETNX', KEYS[3], current.token, raw)
       end
     end
     local failureRaw = redis.call('GET', KEYS[5])
     if failureRaw then
       local ok, failure = pcall(cjson.decode, failureRaw)
       if ok and type(failure) == 'table' and failure.sandboxId ~= ARGV[3] then
         redis.call('HSETNX', KEYS[6], ARGV[4], cjson.encode({ switchedAt = tonumber(ARGV[5]), priorFailure = failure }))
         redis.call('DEL', KEYS[5])
         if consentRaw then
           redis.call('DEL', KEYS[4])
         end
       end
     end
     redis.call('SET', KEYS[2], ARGV[1])
     redis.call('SET', KEYS[1], ARGV[2])
     return 1`,
    [
      cloudWorkspaceStateKey(args.userId),
      cloudWorkspaceRegionKey(args.userId),
      cloudWorkspaceSelectionHistoryKey(args.userId),
      cloudRecoveryConsentKey(args.userId),
      cloudResumeFailureKey(args.userId),
      cloudRecoveryHistoryKey(args.userId),
      activityKeyFor(args.userId),
      cloudWorkspaceDeletionKey(args.userId, restore.restoredSandboxId),
    ],
    [
      restore.region,
      JSON.stringify(nextBinding),
      restore.restoredSandboxId,
      archiveKey,
      String(switchedAtMs),
    ],
  );

  if (switched === -1) {
    throw new BackupSwitchError(
      "active_tasks",
      409,
      "Recent Cloud workspace activity is still settling. Wait a moment and try again.",
    );
  }
  if (switched !== 1) {
    throw new BackupSwitchError(
      "switch_conflict",
      409,
      "Workspace state changed while switching. Refresh and try again.",
    );
  }

  const updatedRestore: WorkspaceBackupRestoreState = {
    ...restore,
    switchedAtMs,
    updatedAtMs: switchedAtMs,
  };
  await updateBackupRestoreStateIfTokenMatches(
    args.userId,
    restore.token,
    updatedRestore,
  ).catch(() => {});

  trackBackupWorkspaceSwitched({
    userId: args.userId,
    restoreToken: restore.token,
    region: restore.region,
    cluster: restore.cluster,
    restoredSandboxId: restore.restoredSandboxId,
    fromUnavailableOriginal: restore.sourceUnavailableAtRequest,
  });

  return {
    workspaceId: restore.restoredSandboxId,
    region: restore.region,
    restore: updatedRestore,
  };
}
