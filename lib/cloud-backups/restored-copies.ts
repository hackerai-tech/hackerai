import { randomUUID } from "node:crypto";
import { Sandbox } from "@e2b/code-interpreter";
import {
  activityKeyFor,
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
const SWITCH_PAUSE_TTL_SECONDS = 30;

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
 * Refuse workspace switches until the returned function runs. Every switch
 * already refuses while the activity marker exists, so a marker left by real
 * activity is kept as it is.
 */
async function pauseWorkspaceSwitches(userId: string) {
  const redis = createRedisClient();
  if (!redis) throw new Error("Workspace store unavailable");
  const key = activityKeyFor(userId);
  const marker = `deleting-copy:${randomUUID()}`;
  await redis.set(key, marker, { nx: true, ex: SWITCH_PAUSE_TTL_SECONDS });
  return () =>
    redis
      .eval(
        `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`,
        [key],
        [marker],
      )
      .catch(() => {});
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
  // Pause switching first, so the copy cannot become selected after this check.
  const resumeSwitches = await pauseWorkspaceSwitches(userId);
  if ((await readSelectionText(userId)).includes(sandboxId)) {
    await resumeSwitches();
    throw new RestoredCopyDeleteError(
      "copy_in_use",
      409,
      "That restored copy is your current workspace. Switch to another workspace before deleting it.",
    );
  }
  // If this fails the copy may still be going away, so the pause just expires.
  await Sandbox.kill(sandboxId, {
    ...copy.cluster.connectionOptions,
    requestTimeoutMs: COPY_REQUEST_TIMEOUT_MS,
  });
  await resumeSwitches();
  await forgetRestoredCopy(userId, sandboxId);
}
