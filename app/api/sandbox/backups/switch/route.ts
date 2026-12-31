import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import { toPublicRestoreState } from "@/lib/cloud-backups/store";
import {
  BackupSwitchError,
  switchToRestoredWorkspace,
} from "@/lib/cloud-backups/restore";

export const runtime = "nodejs";
export const maxDuration = 30;

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: HEADERS });

const switchRequestSchema = z
  .object({
    token: z.string().uuid(),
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
        "Switching Cloud workspaces requires a paid plan.",
      );
    }

    await assertUserCanAccessChatHistory(userId);

    const parsed = switchRequestSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return json({ error: "Invalid restore token." }, 400);
    }

    const result = await switchToRestoredWorkspace({
      userId,
      restoreToken: parsed.data.token,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
    });
    flushPostHogBestEffort();

    return json(
      {
        status: "selected",
        workspaceId: result.workspaceId,
        region: result.region,
        restore: toPublicRestoreState(result.restore),
      },
      200,
    );
  } catch (error) {
    flushPostHogBestEffort();
    if (error instanceof ChatSDKError) return error.toResponse();
    if (error instanceof BackupSwitchError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    return json(
      {
        error:
          "Could not switch workspaces right now. Your current workspace is unchanged.",
      },
      503,
    );
  }
}
