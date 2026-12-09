import { NextRequest } from "next/server";
import { z } from "zod";
import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { privateConditionalJsonResponse } from "@/lib/api/http-cache";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import { isFindingRetestsEnabled } from "@/lib/findings/retest-policy";
import { getRetestReminderArm } from "@/lib/schedules/access";
import { getAgentRetestHistory } from "@/lib/findings/agent-retest-service";
import type { FindingRetestState } from "@/types/finding";

// History-only. Retests start and finish only through the Agent's own tools
// inside a user-sent request, which keep the normal sandbox approval rules.

const findingId = z.string().trim().min(1).max(128);

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

// The request owns read recovery for its whole lifetime, including supporting
// auth reads; the history read is also canceled with the request.
export const GET = withServiceQueryRecovery(async (req: NextRequest) => {
  try {
    const { userId, subscription } = await getUserIDAndPro(req);
    if (!(await isFindingRetestsEnabled(userId)))
      return privateConditionalJsonResponse(req, {
        enabled: false,
      } satisfies FindingRetestState);
    const id = findingId.safeParse(req.nextUrl.searchParams.get("findingId"));
    if (!id.success) return json({ message: "Invalid finding" }, 400);
    const history = await getAgentRetestHistory({
      userId,
      findingId: id.data,
      signal: req.signal,
    });
    if (!history.available)
      return json({ message: "Finding unavailable" }, 404);
    // Assignment only; the browser records exposure on the Retests tab.
    const arm = await getRetestReminderArm(userId, subscription);
    return privateConditionalJsonResponse(req, {
      enabled: true,
      chat_title: history.finding.chat_title,
      retests: history.retests,
      ...(arm && { reminder_arm: arm }),
    } satisfies FindingRetestState);
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    try {
      phLogger.warn("finding_retest_history_failed", {
        failure_kind: error instanceof Error ? "error" : "thrown_value",
      });
    } catch {
      // Diagnostics cannot replace the response.
    }
    return json({ message: "Retest history is unavailable right now." }, 503);
  }
});
