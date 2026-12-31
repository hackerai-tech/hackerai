import { readCloudWorkspaceState } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { phLogger } from "@/lib/posthog/server";
import { formatUtcDay } from "./types";
import {
  areBackupWritesDisabled,
  buildBackupSnapshotName,
  isBackupRegionEnabled,
  readBackupConfig,
  readBackupDayAttempt,
  readCurrentConvexUrlBestEffort,
} from "./store";

const DISPATCH_COALESCE_WINDOW_MS = 5 * 60_000;
// Match the 10-minute workspace lock TTL so a killed backup worker cannot
// strand `in_progress` and suppress backups for the rest of the UTC day.
const IN_PROGRESS_ATTEMPT_STALE_MS = 10 * 60_000;

/**
 * Fast-path check at Cloud run-end that enqueues a delayed
 * `cloud-workspace-backup` Trigger.dev job only when the user has enabled
 * backups and today's backup is not yet verified or in progress.
 *
 * Waiting 20s lets immediate follow-up turns claim active status (so backup
 * cleanly skips as busy) while staying well inside E2B's 2-minute idle tail
 * so paused workspaces are never woken. A short coalescing window deduplicates
 * bursty run completions without suppressing later retries on the same day if
 * an earlier attempt skipped while the workspace was busy.
 */
export async function scheduleAutomaticCloudWorkspaceBackupIfEligible(args: {
  userId: string;
  region: TriggerRunRegion;
  convexUrl?: string;
  nowMs?: number;
  isTest?: boolean;
}): Promise<boolean> {
  try {
    if (areBackupWritesDisabled()) return false;
    if (!isBackupRegionEnabled(args.region)) return false;

    const config = await readBackupConfig(args.userId);
    if (!config.enabled) return false;

    const binding = await readCloudWorkspaceState(args.userId).catch(
      () => null,
    );
    if (
      !binding ||
      binding.phase !== "e2b" ||
      binding.region !== args.region ||
      binding.recoveryPending !== undefined
    ) {
      return false;
    }

    const nowMs = args.nowMs ?? Date.now();
    const utcDay = formatUtcDay(nowMs);
    const attempt = await readBackupDayAttempt(
      args.userId,
      binding.destinationId,
      utcDay,
    );
    const hasFreshInProgressAttempt =
      attempt?.status === "in_progress" &&
      nowMs - attempt.updatedAtMs < IN_PROGRESS_ATTEMPT_STALE_MS;
    if (attempt?.status === "verified" || hasFreshInProgressAttempt) {
      return false;
    }

    const snapshotName = buildBackupSnapshotName(
      args.userId,
      binding.destinationId,
      utcDay,
    );
    const bucket = Math.floor(nowMs / DISPATCH_COALESCE_WINDOW_MS);
    const { idempotencyKeys, TriggerClient } = await import("@trigger.dev/sdk");
    const idempotencyKey = await idempotencyKeys.create(
      `cloud-backup:${snapshotName}:${bucket}`,
    );
    const convexUrl = args.convexUrl ?? readCurrentConvexUrlBestEffort();
    // Detach delayed backup runs from parent cancellation unless this is a
    // dashboard test run, and pin to the current worker deployment version.
    const client = new TriggerClient({ inheritContext: Boolean(args.isTest) });
    await client.tasks.trigger(
      "cloud-workspace-backup",
      {
        userId: args.userId,
        sandboxId: binding.destinationId,
        region: args.region,
        utcDay,
        ...(convexUrl ? { convexUrl } : {}),
      },
      {
        delay: "20s",
        region: args.region,
        version: process.env.TRIGGER_VERSION,
        idempotencyKey,
        idempotencyKeyTTL: "10m",
      },
    );
    return true;
  } catch (error) {
    // Scheduling automatic backups must never fail or delay an Agent run.
    phLogger.warn("Automatic cloud workspace backup dispatch failed", {
      userId: args.userId,
      region: args.region,
      error,
    });
    return false;
  }
}
