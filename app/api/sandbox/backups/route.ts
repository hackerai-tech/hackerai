import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import {
  assertUserCanAccessChatHistory,
  assertUserCanMakeCostIncurringRequest,
} from "@/lib/suspensions";
import {
  claimEvidenceDeletion,
  evidenceHoldResponse,
  getEvidenceHoldRefusal,
} from "@/lib/evidence-holds";
import { isEvidenceHoldError } from "@/convex/lib/evidenceHolds";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  cloudResumeFailureKey,
  readCloudWorkspaceState,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import {
  CLOUD_BACKUP_RETENTION_DAYS,
  MAX_VERIFIED_BACKUPS_PER_WORKSPACE,
  toBackupExperimentArm,
  type CloudBackupViewResponse,
  type PublicRestoredCopy,
} from "@/lib/cloud-backups/types";
import {
  areBackupWritesDisabled,
  claimBackupAssignmentOnce,
  evaluateCloudBackupsFlagDecision,
  getActiveVerifiedBackups,
  getVisibleUserBackups,
  listUserBackupRecords,
  readBackupConfig,
  readBackupRestoreState,
  saveBackupConfig,
  toPublicBackup,
  toPublicRestoreState,
} from "@/lib/cloud-backups/store";
import {
  BackupInUseByRestoredWorkspaceError,
  deleteAllCloudWorkspaceBackupsForUser,
  deleteSingleUserBackup,
  formatBackupInUseMessage,
  type HoldingRestoredWorkspace,
} from "@/lib/cloud-backups/cleanup";
import {
  RestoredCopyDeleteError,
  deleteRestoredCopy,
} from "@/lib/cloud-backups/restored-copies";
import {
  trackBackupAssignment,
  trackBackupPreferenceChanged,
} from "@/lib/cloud-backups/analytics";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";

export const runtime = "nodejs";
export const maxDuration = 30;

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: HEADERS });

const updateConfigSchema = z
  .object({
    enabled: z.boolean(),
    disclosureAccepted: z.boolean().optional(),
  })
  .strict();

function verifySameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  return origin === new URL(request.url).origin;
}

async function authorizePaidUser(request: NextRequest) {
  const { userId, subscription } = await getUserIDAndPro(request);
  if (subscription === "free") {
    throw new ChatSDKError(
      "forbidden:api",
      "Cloud workspace backups require a paid plan.",
    );
  }
  return userId;
}

const toPublicHoldingCopies = (
  workspaces: readonly HoldingRestoredWorkspace[],
): PublicRestoredCopy[] =>
  workspaces.map(({ sandboxId, shortId, region }) => ({
    id: sandboxId,
    shortId,
    region,
  }));

function flushPostHogBestEffort() {
  try {
    after(async () => {
      await phLogger.flush().catch(() => undefined);
    });
  } catch {
    void phLogger.flush().catch(() => undefined);
  }
}

export async function GET(request: NextRequest) {
  try {
    const userId = await authorizePaidUser(request);
    const nowMs = Date.now();
    const [flagDecision, records, config, restoreState, binding] =
      await Promise.all([
        evaluateCloudBackupsFlagDecision(userId),
        listUserBackupRecords(userId),
        readBackupConfig(userId),
        readBackupRestoreState(userId),
        readCloudWorkspaceState(userId).catch(() => null),
      ]);

    const verified = getActiveVerifiedBackups(records, nowMs);
    const visibleBackups = getVisibleUserBackups(records, nowMs);
    const flagEnabled = flagDecision === true;

    const currentSandboxId =
      binding?.phase === "e2b" ? binding.destinationId : null;
    const currentWorkspaceRegion =
      binding?.phase === "e2b" ? binding.region : null;

    if (flagDecision !== null) {
      const arm = toBackupExperimentArm(flagDecision);
      if (await claimBackupAssignmentOnce(userId, arm)) {
        let cluster: "us" | "eu" | null = null;
        if (currentWorkspaceRegion) {
          try {
            cluster = getE2BClusterRouting(currentWorkspaceRegion).createCluster
              .cluster;
          } catch {
            cluster = null;
          }
        }
        trackBackupAssignment({
          userId,
          arm,
          cluster,
          sandboxId: currentSandboxId,
          region: currentWorkspaceRegion,
          backupsEnabled: config.enabled,
          verifiedBackupCount: verified.length,
          latestBackupAtMs: verified[0]?.verifiedAtMs ?? null,
          nowMs,
        });
        flushPostHogBestEffort();
      }
    }

    // Preserve read/restore/delete access to existing backups even if the
    // rollout flag is turned off or new writes are paused.
    if (!flagEnabled && visibleBackups.length === 0 && !restoreState) {
      return json({ enabled: false } satisfies CloudBackupViewResponse, 200);
    }

    const redis = createRedisClient();
    const hasResumeFailure = Boolean(
      redis &&
      (await redis.get(cloudResumeFailureKey(userId)).catch(() => null)) !==
        null,
    );

    const response: CloudBackupViewResponse = {
      enabled: true,
      writesPaused: !flagEnabled || areBackupWritesDisabled(),
      config,
      currentWorkspaceRegion,
      currentWorkspaceUnavailable:
        hasResumeFailure ||
        binding?.phase === "recovery" ||
        (binding?.phase === "e2b" && binding.recoveryPending !== undefined),
      lastSuccessfulBackupAtMs: verified[0]?.verifiedAtMs ?? null,
      backups: visibleBackups.map((item) =>
        toPublicBackup(item, currentSandboxId, nowMs),
      ),
      restore: toPublicRestoreState(restoreState),
      limits: {
        maxPerWorkspace: MAX_VERIFIED_BACKUPS_PER_WORKSPACE,
        retentionDays: CLOUD_BACKUP_RETENTION_DAYS,
      },
    };
    return json(response, 200);
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    return json({ error: "Cloud workspace backups are unavailable." }, 503);
  }
}

export async function PUT(request: NextRequest) {
  try {
    if (!verifySameOrigin(request)) {
      return json({ error: "Invalid request origin." }, 403);
    }
    const userId = await authorizePaidUser(request);
    const parsed = updateConfigSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return json({ error: "Invalid backup preference request." }, 400);
    }

    if (parsed.data.enabled) {
      await assertUserCanMakeCostIncurringRequest(userId);
      const flagDecision = await evaluateCloudBackupsFlagDecision(userId);
      if (flagDecision !== true) {
        return json(
          { error: "Automatic backups are not enabled for this account." },
          403,
        );
      }
      if (parsed.data.disclosureAccepted !== true) {
        return json(
          {
            error:
              "Review retention and what is captured before enabling automatic backups.",
          },
          400,
        );
      }
    } else {
      await assertUserCanAccessChatHistory(userId);
    }

    const saved = await saveBackupConfig(userId, parsed.data.enabled);
    trackBackupPreferenceChanged({
      userId,
      enabled: saved.enabled,
      disclosureVersion: saved.disclosureVersion,
    });
    flushPostHogBestEffort();

    return json({ config: saved }, 200);
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    return json({ error: "Could not save backup settings. Try again." }, 503);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    if (!verifySameOrigin(request)) {
      return json({ error: "Invalid request origin." }, 403);
    }
    const userId = await authorizePaidUser(request);
    await assertUserCanAccessChatHistory(userId);

    const holdRefusal = await getEvidenceHoldRefusal(userId);
    if (holdRefusal) return holdRefusal;

    const url = new URL(request.url);
    const backupId = url.searchParams.get("backupId");
    const deleteAll = url.searchParams.get("all") === "1";
    const copyId = url.searchParams.get("copyId");

    if (copyId !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(copyId)) {
      return json({ error: "Invalid restored copy identifier." }, 400);
    }
    if (
      copyId === null &&
      !deleteAll &&
      (!backupId || !/^wsb_[a-f0-9]{32}$/.test(backupId))
    ) {
      return json({ error: "Invalid backup identifier." }, 400);
    }

    const claim = await claimEvidenceDeletion(userId);
    try {
      if (copyId !== null) {
        await deleteRestoredCopy(userId, copyId);
        return json({ deleted: 1 }, 200);
      }
      if (deleteAll) {
        const result = await deleteAllCloudWorkspaceBackupsForUser(userId, {
          permanent: false,
          clearKeys: false,
          reason: "user_requested",
        });
        flushPostHogBestEffort();
        if (result.heldByRestoredCopies?.length) {
          const holdingWorkspaces = result.heldByRestoredCopies.flatMap(
            (entry) => entry.holdingWorkspaces,
          );
          const uniqueHolding = Array.from(
            new Map(
              holdingWorkspaces.map((w) => [w.sandboxId, w] as const),
            ).values(),
          );
          return json(
            {
              error: formatBackupInUseMessage(uniqueHolding, {
                deletedCount: result.deleted,
                pluralBackups: true,
              }),
              code: "backup_in_use",
              deleted: result.deleted,
              failed: result.failed,
              copies: toPublicHoldingCopies(uniqueHolding),
            },
            409,
          );
        }
        if (result.failed > 0) {
          return json(
            {
              error:
                "Some backups could not be deleted right now. Remaining backups are queued for cleanup.",
              deleted: result.deleted,
              failed: result.failed,
            },
            503,
          );
        }
        return json({ deleted: result.deleted }, 200);
      }

      const result = await deleteSingleUserBackup({
        userId,
        backupId: backupId!,
        reason: "user_requested",
      });
      flushPostHogBestEffort();
      if (!result.deleted) {
        return json({ error: "Backup not found." }, 404);
      }
      return json({ deleted: 1 }, 200);
    } finally {
      await claim.release();
    }
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    if (isEvidenceHoldError(error)) return evidenceHoldResponse();
    if (error instanceof BackupInUseByRestoredWorkspaceError) {
      return json(
        {
          error: error.message,
          code: error.code,
          copies: toPublicHoldingCopies(error.holdingWorkspaces),
        },
        error.status,
      );
    }
    if (error instanceof RestoredCopyDeleteError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    return json({ error: "Could not finish deleting. Try again." }, 503);
  }
}
