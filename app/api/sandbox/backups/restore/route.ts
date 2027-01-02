import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import {
  evaluateCloudBackupsFlagDecision,
  getActiveVerifiedBackups,
  listUserBackupRecords,
  toPublicRestoreState,
} from "@/lib/cloud-backups/store";
import {
  BackupRestoreError,
  restoreWorkspaceBackupAsNewCopy,
} from "@/lib/cloud-backups/restore";

export const runtime = "nodejs";
export const maxDuration = 180;

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: HEADERS });

const restoreRequestSchema = z
  .object({
    backupId: z.string().regex(/^wsb_[a-f0-9]{32}$/),
    confirmed: z.literal(true),
    token: z.string().uuid().optional(),
  })
  .strict();

function flushPostHogBestEffort() {
  try {
    after(async () => {
      await phLogger.flush().catch(() => undefined);
    });
  } catch {
    void phLogger.flush().catch(() => undefined);
  }
}

export async function POST(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) {
      return json({ error: "Invalid request origin." }, 403);
    }

    const { userId, subscription } = await getUserIDAndPro(request);
    if (subscription === "free") {
      throw new ChatSDKError(
        "forbidden:api",
        "Cloud workspace restore requires a paid plan.",
      );
    }

    const parsed = restoreRequestSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return json(
        {
          error:
            "Confirm creating a separate restored workspace copy before proceeding.",
        },
        400,
      );
    }

    const [flagDecision, records] = await Promise.all([
      evaluateCloudBackupsFlagDecision(userId),
      listUserBackupRecords(userId),
    ]);
    const hasExistingVerified =
      getActiveVerifiedBackups(records, Date.now()).length > 0;

    // Allow restoring existing backups through expiry even if the write flag
    // was later disabled.
    if (flagDecision !== true && !hasExistingVerified) {
      return json(
        {
          error: "Workspace backup restore is not available for this account.",
        },
        403,
      );
    }

    const restore = await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: parsed.data.backupId,
      restoreToken: parsed.data.token,
    });
    flushPostHogBestEffort();

    return json({ restore: toPublicRestoreState(restore) }, 200);
  } catch (error) {
    flushPostHogBestEffort();
    if (error instanceof ChatSDKError) return error.toResponse();
    if (error instanceof BackupRestoreError) {
      return json(
        {
          error: error.message,
          reason: error.reason,
          ...(error.copies ? { copies: error.copies } : {}),
        },
        error.status,
      );
    }
    return json(
      {
        error:
          "Could not restore this backup right now. Your current workspace is untouched.",
      },
      503,
    );
  }
}
