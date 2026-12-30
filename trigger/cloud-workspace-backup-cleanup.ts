import { logger, schedules } from "@trigger.dev/sdk";
import { phLogger } from "@/lib/posthog/server";
import { sweepExpiredAndOrphanBackups } from "@/lib/cloud-backups/cleanup";

/**
 * Hourly scheduled expiry and orphan cleanup for automatic Cloud workspace
 * backups (30-day retention + rotated snapshots whose immediate delete failed).
 */
export const cloudWorkspaceBackupCleanupTask = schedules.task({
  id: "cloud-workspace-backup-cleanup",
  cron: {
    pattern: "15 * * * *",
    window: "5m",
    environments: ["PREVIEW", "PRODUCTION"],
  },
  machine: { preset: "small-1x" },
  maxDuration: 5 * 60,
  retry: { maxAttempts: 1 },
  queue: { name: "cloud-workspace-backup-cleanup", concurrencyLimit: 1 },
  run: async (_payload, { ctx }) => {
    try {
      const summary = await sweepExpiredAndOrphanBackups({
        allowRecordConvexUrl: ctx.environment.type === "PREVIEW",
      });
      logger.info("Cloud workspace backup expiry sweep completed", summary);
      return summary;
    } finally {
      await phLogger.flush().catch(() => undefined);
    }
  },
});
