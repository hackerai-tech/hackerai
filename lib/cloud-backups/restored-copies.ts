import { Sandbox } from "@e2b/code-interpreter";
import {
  cloudWorkspaceDeletionKey,
  readCloudWorkspaceState,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { listWorkspaceInventory } from "@/lib/ai/tools/utils/cloud-workspace-identity";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { isExpectedMissingResourceCleanupError } from "@/lib/utils/cleanup-errors";
import {
  isAutomaticBackupSnapshotName,
  shortWorkspaceId,
  type PublicRestoredCopy,
} from "./types";
import { forgetRestoredCopy } from "./store";

const COPY_REQUEST_TIMEOUT_MS = 5_000;
// Longer than a workspace switch request can run (30 seconds).
const DELETION_MARK_TTL_SECONDS = 60;

export class RestoredCopyDeleteError extends Error {
  constructor(
    readonly code: "copy_not_found" | "copy_in_use",
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "RestoredCopyDeleteError";
  }
}

/**
 * Restored copies that still exist, read from E2B because the saved records are
 * best-effort. E2B names a workspace after the snapshot it was created from.
 * Throws when either region cannot be read.
 */
async function findRestoredCopies(userId: string) {
  const inventory = await listWorkspaceInventory(userId);
  const copies = await Promise.all(
    inventory
      .filter(({ item }) => isAutomaticBackupSnapshotName(item.name ?? ""))
      .map(async (copy) => {
        try {
          await Sandbox.getInfo(copy.item.sandboxId, {
            ...copy.cluster.connectionOptions,
            retries: 0,
            requestTimeoutMs: COPY_REQUEST_TIMEOUT_MS,
          });
        } catch (error) {
          // The list can still show a copy for a moment after its deletion.
          if (isExpectedMissingResourceCleanupError(error)) return [];
        }
        return [copy];
      }),
  );
  return copies.flat();
}

/**
 * The saved selection as text. Any mention of a copy counts as in use, so a
 * recovery that involves the copy protects it too.
 */
const readSelectionText = async (userId: string) =>
  JSON.stringify(await readCloudWorkspaceState(userId));

/** How many restored copies exist, and which of them the user can delete. */
export async function readRestoredCopies(
  userId: string,
): Promise<{ count: number; deletable: PublicRestoredCopy[] }> {
  const [copies, selection] = await Promise.all([
    findRestoredCopies(userId),
    readSelectionText(userId),
  ]);
  return {
    count: copies.length,
    deletable: copies
      .filter(({ item }) => !selection.includes(item.sandboxId))
      .map(({ item, cluster }) => ({
        id: item.sandboxId,
        shortId: shortWorkspaceId(item.sandboxId),
        region: cluster.cluster === "eu" ? "eu-central-1" : "us-east-1",
        lastStartedAtMs: new Date(item.startedAt).getTime(),
      })),
  };
}

/**
 * Stop a workspace from being selected while it is deleted. Switches check this
 * mark in the same step that saves the selection, so once it is set, a workspace
 * that is not selected cannot become selected. The mark expires instead of being
 * cleared: a switch may have verified the workspace before its deletion.
 */
export async function markWorkspaceForDeletion(
  userId: string,
  sandboxId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Workspace store unavailable");
  await redis.set(cloudWorkspaceDeletionKey(userId, sandboxId), "1", {
    ex: DELETION_MARK_TTL_SECONDS,
  });
}

/**
 * Permanently delete one of the user's restored copies. Never deletes an
 * original workspace or the workspace the user currently has selected.
 */
export async function deleteRestoredCopy(
  userId: string,
  sandboxId: string,
): Promise<void> {
  const copy = (await findRestoredCopies(userId)).find(
    ({ item }) => item.sandboxId === sandboxId,
  );
  if (!copy) {
    throw new RestoredCopyDeleteError(
      "copy_not_found",
      404,
      "That restored copy no longer exists.",
    );
  }
  await markWorkspaceForDeletion(userId, sandboxId);
  if ((await readSelectionText(userId)).includes(sandboxId)) {
    throw new RestoredCopyDeleteError(
      "copy_in_use",
      409,
      "That restored copy is your current workspace. Switch to another workspace before deleting it.",
    );
  }
  await Sandbox.kill(sandboxId, {
    ...copy.cluster.connectionOptions,
    requestTimeoutMs: COPY_REQUEST_TIMEOUT_MS,
  });
  await forgetRestoredCopy(userId, sandboxId);
}
