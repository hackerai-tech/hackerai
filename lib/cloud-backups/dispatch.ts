import { readCloudWorkspaceState } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { formatUtcDay } from "./types";
import {
  areBackupWritesDisabled,
  buildBackupSnapshotName,
  isBackupRegionEnabled,
  readBackupConfig,
  readBackupDayAttempt,
} from "./store";

/**
 * Fast-path check at Cloud run-end that enqueues at most one delayed
 * `cloud-workspace-backup` Trigger.dev job per (user, workspace, UTC day)
 * only when the user has enabled backups and today's backup is not yet verified.
 *
 * Waiting 20s lets immediate follow-up turns claim active status (so backup
 * cleanly skips as busy) while staying well inside E2B's 2-minute idle tail
 * so paused workspaces are never woken.
 */
export async function scheduleAutomaticCloudWorkspaceBackupIfEligible(args: {
  userId: string;
  region: TriggerRunRegion;
  nowMs?: number;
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
    if (attempt?.status === "verified" || attempt?.status === "in_progress") {
      return false;
    }

    const snapshotName = buildBackupSnapshotName(
      args.userId,
      binding.destinationId,
      utcDay,
    );
    const { tasks } = await import("@trigger.dev/sdk");
    await tasks.trigger(
      "cloud-workspace-backup",
      {
        userId: args.userId,
        sandboxId: binding.destinationId,
        region: args.region,
        utcDay,
      },
      {
        delay: "20s",
        region: args.region,
        idempotencyKey: snapshotName,
        idempotencyKeyTTL: "24h",
      },
    );
    return true;
  } catch {
    // Scheduling automatic backups must never fail or delay an Agent run.
    return false;
  }
}
