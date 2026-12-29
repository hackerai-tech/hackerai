import type { NextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";

// Gate new controls only. Recovering an existing edit must work through a rollback.
export async function GET(req: NextRequest) {
  try {
    const userId = await getUserID(req);
    const enabled = await getPostHogBooleanFlagDecisionForUser(
      "editable-agent-follow-ups-v1",
      userId,
      undefined,
      { sendFeatureFlagEvents: false },
    );
    return Response.json(
      { enabled: enabled === true },
      {
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    return Response.json(
      { enabled: false },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
}
