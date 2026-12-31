import { task } from "@trigger.dev/sdk";
import { z } from "zod";
import { assertTriggerRunRegion } from "@/lib/api/trigger-region";
import { setConvexUrl } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import { runAutomaticWorkspaceBackup } from "@/lib/cloud-backups/backup-runner";

const payloadSchema = z
  .object({
    userId: z.string().min(1),
    sandboxId: z.string().min(1),
    region: z.enum(["us-east-1", "us-west-2", "eu-central-1"]),
    utcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    attemptId: z.string().uuid().optional(),
    convexUrl: z.string().url().optional(),
  })
  .strict();

export const cloudWorkspaceBackupTask = task({
  id: "cloud-workspace-backup",
  machine: { preset: "small-1x" },
  maxDuration: 5 * 60,
  retry: { maxAttempts: 1 },
  run: async (raw: z.infer<typeof payloadSchema>, { ctx }) => {
    const payload = payloadSchema.parse(raw);
    const environment =
      ctx.environment.type === "PREVIEW"
        ? "preview"
        : ctx.environment.type === "PRODUCTION"
          ? "production"
          : null;
    if (
      environment &&
      process.env.HACKERAI_ENVIRONMENT &&
      process.env.HACKERAI_ENVIRONMENT !== environment
    ) {
      throw new Error("Backup worker environment mismatch");
    }
    assertTriggerRunRegion({
      requestedRegion: payload.region,
      actualRegion: ctx.run.region,
      environmentType: ctx.environment.type,
    });
    if (payload.convexUrl) {
      setConvexUrl(payload.convexUrl);
    }
    try {
      return await runAutomaticWorkspaceBackup(payload);
    } finally {
      await phLogger.flush().catch(() => undefined);
    }
  },
});
