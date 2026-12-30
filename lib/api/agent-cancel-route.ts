import { NextRequest, NextResponse } from "next/server";

import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatStatusForBackend, setActiveTriggerRun } from "@/lib/db/actions";
import { handleAgentRouteError } from "@/lib/api/agent-route-errors";
import type { AgentApiEndpoint } from "@/lib/api/agent-endpoints";
import {
  cancelAgentTriggerRun,
  closeAgentApprovalSession,
} from "@/lib/api/agent-approval-session";
import { logger } from "@/lib/logger";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { goalServiceKey } from "@/lib/goals/server";
import { cancelLocalAutoContinuesForChat } from "@/lib/api/local-auto-continue-route";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";
import { isTaskNetworkStoreConfigured } from "@/lib/cloud-network/task-store";

const GOAL_PAUSE_WAIT_MS = 5_000;

type AgentCancelRejectionReason =
  "chat_owner_mismatch" | "chat_missing" | "stale_run";

function logAgentCancelRejection({
  req,
  endpoint,
  userId,
  chatId,
  reason,
}: {
  req: NextRequest;
  endpoint: AgentApiEndpoint;
  userId: string;
  chatId: string;
  reason: AgentCancelRejectionReason;
}) {
  logger.warn("Rejected Agent cancellation request", {
    event: "agent_cancel_rejected",
    request_id: req.headers.get("x-vercel-id") ?? "unknown",
    service: "hackerai-web",
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
    route: `${endpoint}/cancel`,
    endpoint,
    action: "cancel",
    reason,
    status_code: reason === "stale_run" ? 409 : 403,
    user_id: userId,
    chat_id: chatId,
  });
}

export const createAgentCancelPost =
  ({ endpoint }: { endpoint: AgentApiEndpoint }) =>
  async (req: NextRequest) => {
    let stage:
      | "read_request"
      | "authenticate"
      | "get_chat"
      | "pause_goal"
      | "close_approval_session"
      | "cancel_trigger_run"
      | "clear_active_run" = "read_request";
    let userId: string | undefined;
    let ownedChat:
      | { chatId: string; runId?: string; approvalSessionId?: string }
      | undefined;
    const requestStartedAt = Date.now();
    const platformRequestId = req.headers.get("x-vercel-id");
    const requestId =
      platformRequestId && /^[A-Za-z0-9:_-]{1,128}$/.test(platformRequestId)
        ? platformRequestId
        : "unknown";
    // A platform hard timeout bypasses catch/finally. Keep the warning budget
    // at two for the entire request, even when several dependencies are slow.
    const slowRequestTimers = [10_000, 20_000].map((delay) =>
      setTimeout(() => {
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "agent_cancel_slow_request",
            service: "hackerai-web",
            environment:
              process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
            endpoint,
            request_id: requestId,
            user_id: userId,
            chat_id: ownedChat?.chatId,
            trigger_run_id: ownedChat?.runId,
            approval_session_id: ownedChat?.approvalSessionId,
            stage,
            elapsed_ms: Date.now() - requestStartedAt,
          }),
        );
      }, delay),
    );
    try {
      let body: { chatId?: string; expectedTriggerRunId?: string };
      try {
        body = await req.json();
      } catch {
        return new NextResponse("Invalid JSON body", { status: 400 });
      }
      const { chatId, expectedTriggerRunId } = body;
      if (!chatId || typeof chatId !== "string") {
        return new NextResponse("chatId required", { status: 400 });
      }
      if (
        expectedTriggerRunId !== undefined &&
        (typeof expectedTriggerRunId !== "string" ||
          expectedTriggerRunId.length === 0)
      ) {
        return new NextResponse("expectedTriggerRunId must be a string", {
          status: 400,
        });
      }

      stage = "authenticate";
      const authContext = await getUserIDAndPro(req, undefined, undefined, {
        skipEntitlements: true,
      });
      userId = authContext.userId;

      stage = "get_chat";
      const chat = await getChatStatusForBackend({ id: chatId });
      if (chat && chat.user_id !== userId) {
        logAgentCancelRejection({
          req,
          endpoint,
          userId,
          chatId,
          reason: "chat_owner_mismatch",
        });
        return new NextResponse("Forbidden", { status: 403 });
      }

      if (!chat) {
        logAgentCancelRejection({
          req,
          endpoint,
          userId,
          chatId,
          reason: "chat_missing",
        });
        return new NextResponse("Forbidden", { status: 403 });
      }

      const approvalSessionId = chat.active_agent_approval_session_id;
      const runId = chat.active_trigger_run_id;
      if (expectedTriggerRunId && runId !== expectedTriggerRunId) {
        logAgentCancelRejection({
          req,
          endpoint,
          userId,
          chatId,
          reason: "stale_run",
        });
        return NextResponse.json(
          {
            canceled: false,
            reason: "stale_run",
            activeTriggerRunId: runId ?? null,
          },
          { status: 409 },
        );
      }
      ownedChat = {
        chatId: chat.id,
        runId: runId ?? undefined,
        approvalSessionId: approvalSessionId ?? undefined,
      };
      // A Stop with no run yet ends an automatic continuation that is waiting
      // or still starting. Once one runs, it is the run this Stop cancels.
      // Only a lost-connection stop can have one, and an unstored Stop is not
      // acknowledged: the caller retries it.
      if (
        !runId &&
        chat.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON &&
        !(await cancelLocalAutoContinuesForChat({
          userId,
          chatId: chat.id,
          reason: "user_stop",
        }))
      )
        return NextResponse.json(
          { canceled: false, reason: "cancel_not_stored", retryable: true },
          { status: 503 },
        );
      if (runId) {
        stage = "pause_goal";
        const goalPauseAbort = new AbortController();
        let goalPauseTimer: ReturnType<typeof setTimeout> | undefined;
        const goalPauseDeadline = new Promise<never>((_, reject) => {
          goalPauseTimer = setTimeout(() => {
            goalPauseAbort.abort();
            reject(new Error("Goal pause wait budget exceeded"));
          }, GOAL_PAUSE_WAIT_MS);
        });
        try {
          // Isolate this best-effort write from the shared mutation queue. The
          // race also bounds a queued SDK call that does not observe abort.
          await Promise.race([
            getConvexClient(goalPauseAbort.signal).mutation(
              api.agentGoals.pauseForCanceledRun,
              { serviceKey: goalServiceKey(), chatId, userId, runId },
            ),
            goalPauseDeadline,
          ]);
        } catch {
          // Stopping cost-incurring work must survive a goal-storage failure.
          // Worker cleanup also resolves canceled goal runs to paused.
          logger.warn(
            "Could not confirm goal pause before Agent cancellation",
            {
              event: goalPauseAbort.signal.aborted
                ? "agent_cancel_goal_pause_unconfirmed"
                : "agent_cancel_goal_pause_failed",
              pause_acknowledgement: "unconfirmed",
              chat_id: chatId,
              trigger_run_id: runId,
              request_id: requestId,
              failure_reason: goalPauseAbort.signal.aborted
                ? "deadline_exceeded"
                : "request_failed",
            },
          );
        } finally {
          clearTimeout(goalPauseTimer);
        }
      }
      if (!runId) {
        stage = "close_approval_session";
        await closeAgentApprovalSession(
          approvalSessionId,
          "agent-run-canceled",
        );
        if (approvalSessionId) {
          stage = "clear_active_run";
          await setActiveTriggerRun({
            chatId,
            triggerRunId: null,
            approvalSessionId: null,
            expectedApprovalSessionId: approvalSessionId,
            clearApprovalPending: true,
          });
        }
        // No active run — treat as already-stopped (idempotent).
        return NextResponse.json({ canceled: false, reason: "no_active_run" });
      }

      stage = "cancel_trigger_run";
      const cancelUserId = userId;
      // Approval cleanup must not prevent Stop from reaching the worker.
      // Await both outcomes before clearing ownership or acknowledging success.
      const [cancellation, approvalClose] = await Promise.allSettled([
        cancelAgentTriggerRun(runId).finally(() => {
          stage = "close_approval_session";
        }),
        closeAgentApprovalSession(approvalSessionId, "agent-run-canceled"),
        ...(cancelUserId && isTaskNetworkStoreConfigured()
          ? [
              import("@/lib/ai/tools/utils/isolated-task-sandbox").then(
                ({ cancelPendingTaskNetworkApprovalAndToken }) =>
                  cancelPendingTaskNetworkApprovalAndToken({
                    chatId,
                    userId: cancelUserId,
                    runId,
                  }),
              ),
            ]
          : []),
      ]);
      if (cancellation.status === "rejected") {
        if (approvalClose.status === "rejected") {
          logger.warn(
            "Approval cleanup also failed during Agent cancellation",
            {
              event: "agent_cancel_approval_cleanup_failed",
              chat_id: chatId,
              trigger_run_id: runId,
              approval_session_id: approvalSessionId,
              request_id: requestId,
            },
          );
        }
        stage = "cancel_trigger_run";
        throw cancellation.reason;
      }
      if (approvalClose.status === "rejected") {
        stage = "close_approval_session";
        throw approvalClose.reason;
      }
      stage = "clear_active_run";
      await setActiveTriggerRun({
        chatId,
        triggerRunId: null,
        approvalSessionId: null,
        expectedRunId: runId,
        ...(approvalSessionId
          ? { expectedApprovalSessionId: approvalSessionId }
          : {}),
        clearApprovalPending: true,
      });

      return NextResponse.json({ canceled: true, runId });
    } catch (error) {
      return handleAgentRouteError({
        error,
        endpoint,
        action: "cancel",
        fallbackMessage: "Failed to cancel run",
        context: {
          requestId,
          userId,
          chatId: ownedChat?.chatId,
          runId: ownedChat?.runId,
          approvalSessionId: ownedChat?.approvalSessionId,
          stage,
        },
      });
    } finally {
      slowRequestTimers.forEach(clearTimeout);
    }
  };
