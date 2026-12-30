import { NextRequest, NextResponse } from "next/server";
import { wait } from "@trigger.dev/sdk";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatStatusForBackend } from "@/lib/db/actions";
import { ChatSDKError } from "@/lib/errors";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import { evaluateCloudTaskNetworkFlagDecision } from "@/lib/cloud-network/task-flag";
import { decidePendingTaskNetworkApproval } from "@/lib/cloud-network/task-store";

export const maxDuration = 30;

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
} as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS });
}

/**
 * POST /api/agent/task-network/decision
 *
 * Submits an explicit user approval or denial for a pending
 * `Ask before connecting` destination request on an isolated Cloud task.
 * Strictly separate from tool approvals (`AgentApprovalPrompt`).
 */
export async function POST(request: NextRequest) {
  let userId: string;
  let subscription: string;
  try {
    const auth = await getUserIDAndPro(request);
    userId = auth.userId;
    subscription = auth.subscription;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }

  if (subscription === "free") {
    return json({ error: "forbidden" }, 403);
  }

  try {
    await assertUserCanAccessChatHistory(userId);
  } catch (error) {
    if (error instanceof ChatSDKError && error.type === "forbidden") {
      return json({ error: "denied" }, 403);
    }
    return json({ error: "unavailable" }, 503);
  }

  if (process.env.CLOUD_TASK_NETWORK_DISABLED === "true") {
    return json({ error: "unavailable" }, 503);
  }

  // Still allow owners to decide an already-active pending approval even if
  // rollout flag evaluation transiently times out.
  await evaluateCloudTaskNetworkFlagDecision(userId);

  let body: { chatId?: unknown; requestId?: unknown; decision?: unknown };
  try {
    body = (await request.json()) as {
      chatId?: unknown;
      requestId?: unknown;
      decision?: unknown;
    };
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }

  const chatId =
    typeof body.chatId === "string" && body.chatId.trim().length > 0
      ? body.chatId.trim()
      : null;
  const requestId =
    typeof body.requestId === "string" && body.requestId.trim().length > 0
      ? body.requestId.trim()
      : null;
  const decision =
    body.decision === "approve"
      ? "approved"
      : body.decision === "deny"
        ? "denied"
        : null;

  if (!chatId || !requestId || !decision) {
    return json(
      {
        error:
          "Valid chatId, requestId, and decision ('approve' | 'deny') are required.",
      },
      400,
    );
  }

  let chat: Awaited<ReturnType<typeof getChatStatusForBackend>>;
  try {
    chat = await getChatStatusForBackend({ id: chatId });
  } catch {
    return json({ error: "Could not verify chat ownership." }, 503);
  }
  if (chat && chat.user_id !== userId) {
    return json({ error: "forbidden" }, 403);
  }

  const nowMs = Date.now();
  let result: Awaited<ReturnType<typeof decidePendingTaskNetworkApproval>>;
  try {
    result = await decidePendingTaskNetworkApproval({
      chatId,
      userId,
      requestId,
      decision,
      nowMs,
    });
  } catch {
    return json({ error: "Network approval store is unavailable." }, 503);
  }

  if (result.kind === "not_found") {
    return json(
      { error: "This network access request is no longer active." },
      404,
    );
  }
  if (result.kind === "expired") {
    return json(
      {
        error:
          "This network access request expired; the destination remains blocked.",
        status: "timed_out",
      },
      409,
    );
  }
  if (result.kind === "already_decided") {
    return json(
      {
        error: "This network access request was already decided.",
        status: result.approval.status,
      },
      409,
    );
  }

  try {
    await wait.completeToken(result.approval.tokenId, {
      decision,
      decidedAtMs: nowMs,
    });
  } catch {
    // Token may have already timed out or been canceled by user stop; return 409.
    return json(
      {
        error: "The Agent task is no longer waiting for this network approval.",
        status: decision,
      },
      409,
    );
  }

  return json({
    ok: true,
    requestId,
    status: decision,
    destination: result.approval.destination,
  });
}
