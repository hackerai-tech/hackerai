import { after, NextRequest, NextResponse } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { phLogger } from "@/lib/posthog/server";
import {
  CLOUD_TASK_NETWORK_MODES,
  type CloudTaskNetworkMode,
} from "@/lib/cloud-network/task-policy";
import { evaluateCloudTaskNetworkFlagDecision } from "@/lib/cloud-network/task-flag";
import { claimTaskNetworkAnalyticsDedupe } from "@/lib/cloud-network/task-store";
import { trackTaskNetworkHelpfulness } from "@/lib/cloud-network/task-analytics";

export const maxDuration = 15;

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
} as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS });
}

/**
 * POST /api/agent/task-network/helpfulness
 *
 * Records the optional sampled yes/no perceived-value check ("Did this setting
 * help you complete this task?") using closed enums and opaque task keys only.
 */
export async function POST(request: NextRequest) {
  let userId: string;
  try {
    const auth = await getUserIDAndPro(request);
    userId = auth.userId;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }

  const enabled = await evaluateCloudTaskNetworkFlagDecision(userId);
  if (enabled !== true) {
    return json({ error: "forbidden" }, 403);
  }

  let body: { taskKey?: unknown; mode?: unknown; helpful?: unknown };
  try {
    body = (await request.json()) as {
      taskKey?: unknown;
      mode?: unknown;
      helpful?: unknown;
    };
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }

  const taskKey =
    typeof body.taskKey === "string" && /^tn_[a-f0-9]{24}$/.test(body.taskKey)
      ? body.taskKey
      : null;
  const mode =
    typeof body.mode === "string" &&
    (CLOUD_TASK_NETWORK_MODES as readonly string[]).includes(body.mode)
      ? (body.mode as CloudTaskNetworkMode)
      : null;
  const helpful =
    body.helpful === "yes" || body.helpful === "no" ? body.helpful : null;

  if (!taskKey || !mode || !helpful) {
    return json(
      { error: "Valid taskKey, mode, and helpful ('yes' | 'no') required." },
      400,
    );
  }

  const fresh = await claimTaskNetworkAnalyticsDedupe(
    "helpfulness",
    `${userId}:${taskKey}`,
  );
  if (fresh) {
    trackTaskNetworkHelpfulness({ userId, taskKey, mode, helpful });
    after(async () => {
      await phLogger.flush().catch(() => {});
    });
  }

  return json({ ok: true, recorded: fresh });
}
