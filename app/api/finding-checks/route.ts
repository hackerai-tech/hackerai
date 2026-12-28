import { NextRequest } from "next/server";
import { privateConditionalJsonResponse } from "@/lib/api/http-cache";
import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { canUseFindingChecks } from "@/lib/findings/independent-check-policy";
import { phLogger } from "@/lib/posthog/server";

/**
 * Whether this user may see and request independent finding checks. The
 * results themselves are read live from Convex.
 */
export const GET = withServiceQueryRecovery(async (req: NextRequest) => {
  try {
    const { userId, subscription } = await getUserIDAndPro(req);
    return privateConditionalJsonResponse(req, {
      enabled: await canUseFindingChecks(userId, subscription),
    });
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    try {
      phLogger.warn("finding_checks_access_failed", {
        failure_kind: error instanceof Error ? "error" : "thrown_value",
      });
    } catch {
      // Diagnostics cannot replace the response.
    }
    return Response.json(
      { message: "Finding checks are unavailable right now." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
});
