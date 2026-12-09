import type { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { CLOUD_WORKSPACE_RESIZING_FLAG } from "@/lib/ai/tools/utils/e2b-workspace-size";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

/**
 * Whether Settings shows the workspace size choice. Workspaces read the same
 * flag when they start or resume, so a saved choice has no effect without it.
 */
export async function GET(req: NextRequest) {
  try {
    const { userId, subscription } = await getUserIDAndPro(req);
    const available =
      subscription !== "free" &&
      (await getPostHogBooleanFlagDecisionForUser(
        CLOUD_WORKSPACE_RESIZING_FLAG,
        userId,
        undefined,
        { sendFeatureFlagEvents: false },
      )) === true;
    return Response.json({ available }, { headers: NO_STORE_HEADERS });
  } catch {
    return Response.json({ available: false }, { headers: NO_STORE_HEADERS });
  }
}
