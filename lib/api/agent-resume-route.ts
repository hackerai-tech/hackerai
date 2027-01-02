import { NextRequest, NextResponse } from "next/server";
import { runs, auth, ApiError } from "@trigger.dev/sdk";

import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatStatusForBackend, setActiveTriggerRun } from "@/lib/db/actions";
import { handleAgentRouteError } from "@/lib/api/agent-route-errors";
import type { AgentApiEndpoint } from "@/lib/api/agent-endpoints";
import {
  AGENT_APPROVAL_PROTOCOL_VERSION,
  AGENT_APPROVAL_TOKEN_EXPIRATION,
  closeAgentApprovalSession,
} from "@/lib/api/agent-approval-session";
import { createAgentRunCorrelationToken } from "@/lib/api/agent-run-correlation";
import { ChatSDKError } from "@/lib/errors";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";

import { recoverCrashedAgentRun } from "./agent-crash-recovery";
import { AgentCrashRecoveryReplayLimitError } from "./agent-crash-recovery-error";
import { SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS } from "./trigger-run-retrieve";

const TERMINAL_STATUSES = new Set([
  "COMPLETED",
  "CANCELED",
  "FAILED",
  "CRASHED",
  "SYSTEM_FAILURE",
  "EXPIRED",
  "TIMED_OUT",
]);

const PUBLIC_TOKEN_WAIT_MS = 8_000;
// Both resume routes have a 30s function budget. Leave time to return the 503.
const PUBLIC_TOKEN_CUTOFF_MS = 25_000;

function reportResumeDenial(
  req: NextRequest,
  endpoint: AgentApiEndpoint,
  stage: "get_chat" | "reconcile_terminal_trigger_run",
  result: "missing" | "owner_mismatch",
) {
  try {
    // Fetch metadata is an untrusted hint. Never log arbitrary header values.
    const site = req.headers.get("sec-fetch-site");
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "agent_resume_lookup_denied",
        endpoint,
        stage,
        lookup_result_v1: result,
        fetch_site_v1:
          site === null
            ? "absent"
            : ["same-origin", "same-site", "cross-site", "none"].includes(site)
              ? site
              : "other",
      }),
    );
  } catch {
    // Keep the same public denial even when diagnostics fail.
  }
}

export const createAgentResumeGet =
  ({ endpoint }: { endpoint: AgentApiEndpoint }) =>
  async (req: NextRequest) => {
    let stage = "authenticate";
    let userId: string | undefined;
    let chatId: string | undefined;
    let runId: string | undefined;
    let approvalSessionId: string | undefined;
    const requestId =
      req.headers.get("x-request-id") ??
      req.headers.get("x-vercel-id") ??
      undefined;
    const requestStartedAt = Date.now();
    let tokenDeadline: ReturnType<typeof setTimeout> | undefined;
    const slowRequestInterval = setInterval(() => {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "agent_resume_slow_request",
          service: "hackerai-web",
          environment:
            process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
          endpoint,
          request_id: requestId,
          user_id: userId,
          chat_id: chatId,
          trigger_run_id: runId,
          stage,
          elapsed_ms: Date.now() - requestStartedAt,
        }),
      );
    }, 10_000);

    try {
      const authContext = await getUserIDAndPro(req, undefined, undefined, {
        skipEntitlements: true,
      });
      userId = authContext.userId;

      stage = "validate_request";
      chatId = req.nextUrl.searchParams.get("chatId") ?? undefined;
      if (!chatId) {
        return new NextResponse("chatId required", { status: 400 });
      }

      stage = "get_chat";
      const [chat] = await Promise.all([
        getChatStatusForBackend({ id: chatId }),
        assertUserCanAccessChatHistory(userId, { retryNetworkFailure: true }),
      ]);
      if (!chat || chat.user_id !== userId) {
        reportResumeDenial(
          req,
          endpoint,
          "get_chat",
          chat ? "owner_mismatch" : "missing",
        );
        return new NextResponse("Forbidden", { status: 403 });
      }
      runId = chat.active_trigger_run_id;
      approvalSessionId = chat.active_agent_approval_session_id;
      if (!runId) {
        if (approvalSessionId) {
          stage = "clear_orphaned_approval_session";
          await closeAgentApprovalSession(
            approvalSessionId,
            "agent-run-missing",
          );
          await setActiveTriggerRun({
            chatId,
            triggerRunId: null,
            approvalSessionId: null,
            expectedApprovalSessionId: approvalSessionId,
            clearApprovalPending: true,
          });
        }
        return new NextResponse(null, { status: 204 });
      }

      let runStatus: string | undefined;
      let runMetadata: unknown;
      try {
        stage = "retrieve_trigger_run";
        const run = await runs.retrieve(
          runId,
          SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
        );
        runStatus = run.status;
        runMetadata = run.metadata;
      } catch (err) {
        // Only treat a 404 as "run gone" so we self-heal the stored id.
        // Re-throw transient errors (network, 5xx) to leave the mapping intact.
        if (err instanceof ApiError && err.status === 404) {
          runStatus = "EXPIRED";
        } else {
          throw err;
        }
      }

      if (runStatus && TERMINAL_STATUSES.has(runStatus)) {
        if (runStatus === "CRASHED") {
          stage = "recover_crashed_trigger_run";
          let outcome: "recovered" | "stale";
          try {
            outcome = await recoverCrashedAgentRun({
              chatId,
              userId,
              runId,
              metadata: runMetadata,
            });
          } catch (error) {
            if (!(error instanceof AgentCrashRecoveryReplayLimitError))
              throw error;
            console.warn(
              JSON.stringify({
                event: "agent_crash_recovery_blocked",
                service: "hackerai-web",
                action: "resume",
                reason: error.reason,
                chat_id: chatId.slice(0, 128),
                user_id: userId.slice(0, 128),
                trigger_run_id: runId.slice(0, 128),
                ...error.context,
              }),
            );
            return NextResponse.json(
              {
                code: "bad_request:api",
                cause:
                  "This Agent run stopped. Saved messages are preserved, but its remaining output could not be restored automatically.",
                metadata: { recovery: "blocked" },
              },
              { status: 409 },
            );
          }
          if (outcome === "stale")
            return new NextResponse(null, { status: 409 });
        }
        stage = "clear_terminal_trigger_run";
        await closeAgentApprovalSession(
          approvalSessionId,
          "agent-run-terminal",
        );
        const detached = await setActiveTriggerRun({
          chatId,
          triggerRunId: null,
          approvalSessionId: null,
          expectedRunId: runId,
          ...(runStatus === "CRASHED" ? { recoveredCrash: true } : {}),
          clearApprovalPending: true,
        });
        if (detached === "stale") {
          // Stop may already have cleared this run while resume was retrieving
          // its terminal status. There is nothing to resume in that case; keep
          // a real replacement run distinct from successful cancellation.
          stage = "reconcile_terminal_trigger_run";
          const latestChat = await getChatStatusForBackend({ id: chatId });
          if (!latestChat || latestChat.user_id !== userId) {
            reportResumeDenial(
              req,
              endpoint,
              "reconcile_terminal_trigger_run",
              latestChat ? "owner_mismatch" : "missing",
            );
            return new NextResponse("Forbidden", { status: 403 });
          }
          return new NextResponse(null, {
            status: latestChat.active_trigger_run_id ? 409 : 204,
          });
        }
        return new NextResponse(null, { status: 204 });
      }

      stage = "create_public_token";
      const tokenWaitMs = Math.max(
        0,
        Math.min(
          PUBLIC_TOKEN_WAIT_MS,
          PUBLIC_TOKEN_CUTOFF_MS - (Date.now() - requestStartedAt),
        ),
      );
      const publicTokenDeadlineError = (tokenCallsStarted: boolean) => {
        try {
          console.warn(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "warn",
              event: "agent_resume_public_token_deadline",
              service: "hackerai-web",
              agent_resume_public_token_deadline_version: 1,
              http_status: 503,
              endpoint,
              action: "resume",
              stage: "create_public_token",
              deadline_reason:
                tokenWaitMs < PUBLIC_TOKEN_WAIT_MS
                  ? "handler_cutoff"
                  : "wait_budget",
              token_calls_started: tokenCallsStarted,
              approval_token_required: Boolean(approvalSessionId),
              token_wait_ms: tokenWaitMs,
              elapsed_ms: Date.now() - requestStartedAt,
            }),
          );
        } catch {
          // Optional diagnostics must not change the deadline response.
        }
        return new ChatSDKError(
          "offline:api",
          "Reconnecting to this Agent run is taking longer than expected. Retry shortly.",
        );
      };
      if (tokenWaitMs === 0) throw publicTokenDeadlineError(false);

      // The SDK cannot cancel a mint. The race bounds delivery and consumes
      // late results while leaving the run and approval session attached.
      const [publicAccessToken, approvalSessionPublicAccessToken] =
        await Promise.race([
          Promise.all([
            auth.createPublicToken({
              scopes: { read: { runs: [runId] } },
              expirationTime: "6h",
            }),
            approvalSessionId
              ? auth.createPublicToken({
                  scopes: {
                    write: { sessions: approvalSessionId },
                  } as any,
                  expirationTime: AGENT_APPROVAL_TOKEN_EXPIRATION,
                })
              : Promise.resolve(undefined),
          ]),
          new Promise<never>((_, reject) => {
            tokenDeadline = setTimeout(
              () => reject(publicTokenDeadlineError(true)),
              tokenWaitMs,
            );
          }),
        ]);

      const response = NextResponse.json({
        runId,
        runCorrelationToken: createAgentRunCorrelationToken({
          userId,
          chatId,
          runId,
        }),
        publicAccessToken,
        chatId,
        approvalProtocolVersion: AGENT_APPROVAL_PROTOCOL_VERSION,
        ...(approvalSessionId && approvalSessionPublicAccessToken
          ? {
              approvalSessionId,
              approvalSessionPublicAccessToken,
            }
          : {}),
      });
      return response;
    } catch (error) {
      return handleAgentRouteError({
        error,
        endpoint,
        action: "resume",
        fallbackMessage: "Failed to resume run",
        context: {
          requestId,
          userId,
          chatId,
          runId,
          stage,
        },
      });
    } finally {
      clearTimeout(tokenDeadline);
      clearInterval(slowRequestInterval);
    }
  };
