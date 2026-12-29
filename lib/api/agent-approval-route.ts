import { NextRequest, NextResponse } from "next/server";
import { runs, sessions } from "@trigger.dev/sdk";

import { workos } from "@/app/api/workos";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatStatusForBackend } from "@/lib/db/actions";
import { ChatSDKError } from "@/lib/errors";
import { signAgentToolApprovalInput } from "@/lib/chat/agent-approval-authorization";
import {
  AGENT_TOOL_APPROVAL_PROTOCOL_VERSION,
  type AgentToolApprovalGrantKind,
  type UnsignedAgentToolApprovalInputRecord,
} from "@/types";
import type { AgentApiEndpoint } from "@/lib/api/agent-endpoints";
import { handleAgentRouteError } from "@/lib/api/agent-route-errors";
import { AGENT_APPROVAL_PROTOCOL_VERSION } from "@/lib/api/agent-approval-session";
import { SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS } from "@/lib/api/trigger-run-retrieve";

type ApprovalDecisionValue = {
  type: "agent-tool-approval";
  approvalId: string;
  toolCallId: string;
  decision: "approve" | "deny";
  grant: "full_access" | "target_prefix";
  targetPrefix?: string;
  targetKind?: AgentToolApprovalGrantKind;
  message?: string;
  at?: number;
};

type ApprovalRequestBody = {
  chatId?: unknown;
  approvalSessionId?: unknown;
  partId?: unknown;
  value?: unknown;
};

type TriggerRunSnapshot = {
  status?: string;
  metadata?: unknown;
};

type TriggerSessionSnapshot = {
  currentRunId?: string | null;
  closedAt?: Date | null;
};

const TERMINAL_RUN_STATUSES = new Set([
  "COMPLETED",
  "CANCELED",
  "FAILED",
  "CRASHED",
  "SYSTEM_FAILURE",
  "EXPIRED",
  "TIMED_OUT",
]);

const APPROVAL_TARGET_KINDS = new Set<AgentToolApprovalGrantKind>([
  "terminal_command",
  "terminal_interaction",
  "file_change",
]);

const inactiveApprovalResponse = () =>
  new NextResponse("Agent approval no longer active", { status: 409 });

/** Trigger's definitive closed-session rejection from appending this decision. */
function isClosedSessionAppend(error: unknown): boolean {
  try {
    if (!(error instanceof Error)) return false;
    const own = (key: string) =>
      Object.getOwnPropertyDescriptor(error, key)?.value;
    return (
      own("name") === "TriggerApiError" &&
      own("status") === 409 &&
      own("message") === "Cannot append to a closed session"
    );
  } catch {
    return false;
  }
}

const parseApprovalDecision = (
  value: unknown,
): ApprovalDecisionValue | null => {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    record.type !== "agent-tool-approval" ||
    typeof record.approvalId !== "string" ||
    typeof record.toolCallId !== "string" ||
    (record.decision !== "approve" && record.decision !== "deny") ||
    (record.grant !== "full_access" && record.grant !== "target_prefix") ||
    (record.targetPrefix !== undefined &&
      typeof record.targetPrefix !== "string") ||
    (record.targetKind !== undefined &&
      (typeof record.targetKind !== "string" ||
        !APPROVAL_TARGET_KINDS.has(
          record.targetKind as AgentToolApprovalGrantKind,
        ))) ||
    (record.message !== undefined && typeof record.message !== "string") ||
    (record.at !== undefined &&
      (typeof record.at !== "number" || !Number.isFinite(record.at)))
  ) {
    return null;
  }

  return {
    type: "agent-tool-approval",
    approvalId: record.approvalId,
    toolCallId: record.toolCallId,
    decision: record.decision,
    grant: record.grant,
    ...(record.targetPrefix ? { targetPrefix: record.targetPrefix } : {}),
    ...(record.targetKind
      ? { targetKind: record.targetKind as AgentToolApprovalGrantKind }
      : {}),
    ...(record.message ? { message: record.message } : {}),
    ...(typeof record.at === "number" ? { at: record.at } : {}),
  };
};

const getMetadata = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const hasActiveOrganizationMembership = async ({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<boolean> => {
  const memberships = await workos.userManagement.listOrganizationMemberships({
    userId,
    organizationId,
    statuses: ["active"],
  });
  return memberships.data.length > 0;
};

export const createAgentApprovalPost =
  ({ endpoint }: { endpoint: AgentApiEndpoint }) =>
  async (req: NextRequest) => {
    let stage = "parse_request";
    let userId: string | undefined;
    let chatId: string | undefined;
    let runId: string | undefined;
    let approvalSessionId: string | undefined;

    try {
      let body: ApprovalRequestBody;
      try {
        body = (await req.json()) as ApprovalRequestBody;
      } catch {
        return new NextResponse("Invalid JSON body", { status: 400 });
      }

      chatId = typeof body.chatId === "string" ? body.chatId : undefined;
      approvalSessionId =
        typeof body.approvalSessionId === "string"
          ? body.approvalSessionId
          : undefined;
      const partId = typeof body.partId === "string" ? body.partId : undefined;
      const decision = parseApprovalDecision(body.value);
      if (!chatId || !approvalSessionId || !partId || !decision) {
        return new NextResponse("Invalid Agent approval request", {
          status: 400,
        });
      }

      stage = "authenticate";
      const authContext = await getUserIDAndPro(req);
      userId = authContext.userId;
      if (authContext.subscription === "team" && !authContext.organizationId) {
        return new NextResponse("Active organization required", {
          status: 403,
        });
      }

      let chat: Awaited<ReturnType<typeof getChatStatusForBackend>>;
      if (authContext.organizationId) {
        const [membershipResult, chatResult] = await Promise.allSettled([
          hasActiveOrganizationMembership({
            userId,
            organizationId: authContext.organizationId,
          }),
          getChatStatusForBackend({ id: chatId }),
        ]);
        if (membershipResult.status === "rejected") {
          throw membershipResult.reason;
        }
        if (!membershipResult.value) {
          return new NextResponse("Active organization membership required", {
            status: 403,
          });
        }
        stage = "authorize_chat";
        if (chatResult.status === "rejected") {
          throw chatResult.reason;
        }
        chat = chatResult.value;
      } else {
        stage = "authorize_chat";
        chat = await getChatStatusForBackend({ id: chatId });
      }
      if (!chat || chat.user_id !== userId) {
        return new NextResponse("Forbidden", { status: 403 });
      }
      const pending = chat.active_agent_approval_request;
      if (
        chat.active_agent_approval_session_id !== approvalSessionId ||
        !chat.active_trigger_run_id ||
        pending?.approvalId !== decision.approvalId ||
        pending?.toolCallId !== decision.toolCallId
      ) {
        return inactiveApprovalResponse();
      }
      runId = chat.active_trigger_run_id;

      stage = "verify_trigger_state";
      const [run, session] = (await Promise.all([
        runs.retrieve(runId, SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS),
        sessions.retrieve(approvalSessionId),
      ])) as [TriggerRunSnapshot, TriggerSessionSnapshot];
      const metadata = getMetadata(run.metadata);
      if (
        (run.status && TERMINAL_RUN_STATUSES.has(run.status)) ||
        session.closedAt ||
        session.currentRunId !== runId ||
        metadata.userId !== userId ||
        metadata.chatId !== chatId ||
        metadata.approvalSessionId !== approvalSessionId ||
        metadata.approvalProtocolVersion !== AGENT_APPROVAL_PROTOCOL_VERSION
      ) {
        return inactiveApprovalResponse();
      }

      stage = "sign_and_append";
      const issuedAt = Date.now();
      const unsignedInput: UnsignedAgentToolApprovalInputRecord = {
        ...decision,
        protocolVersion: AGENT_TOOL_APPROVAL_PROTOCOL_VERSION,
        authorization: {
          issuedAt,
          userId,
          chatId,
          runId,
          approvalSessionId,
          subscription: authContext.subscription,
          ...(authContext.organizationId
            ? { organizationId: authContext.organizationId }
            : {}),
        },
      };
      const signedInput = signAgentToolApprovalInput(unsignedInput);
      try {
        await sessions.open(approvalSessionId).in.send(signedInput, {
          additionalHeaders: { "X-Part-Id": partId },
        });
      } catch (error) {
        if (isClosedSessionAppend(error)) return inactiveApprovalResponse();
        throw error;
      }

      return NextResponse.json({ accepted: true });
    } catch (error) {
      if (error instanceof ChatSDKError) return error.toResponse();
      return handleAgentRouteError({
        error,
        endpoint,
        action: "approve",
        fallbackMessage: "Failed to send Agent approval",
        context: { stage, userId, chatId, runId, approvalSessionId },
      });
    }
  };
