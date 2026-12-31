import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { captureGoalLifecycle } from "@/lib/goals/analytics";
import { captureAgentRunAdmitted } from "@/lib/analytics/agent-admission";
import { api, api as goalApi } from "@/convex/_generated/api";
import {
  createIsolatedConvexClient,
  getConvexClient,
  type ConvexCallScope,
} from "@/lib/db/convex-client";
import { withAgentConvexScope } from "@/lib/api/agent-convex";
import { isSavedTestLoginsEnabled } from "@/lib/saved-logins/shared/policy";
import type { Id } from "@/convex/_generated/dataModel";
import { goalServiceKey, reconcileGoal } from "@/lib/goals/server";
import type { GoalReconciliationStep } from "@/lib/goals/reconciliation-diagnostics";
import type { GoalContract } from "@/lib/goals/contracts";
import { validGoalRequest } from "@/lib/goals/contracts";
import { resolveCloudWorkspaceRegion } from "@/lib/ai/tools/utils/cloud-workspace-routing";
import {
  readCloudWorkspaceState,
  assertCloudWorkspaceAvailable,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";
import { requiresManualAgentResume } from "@/lib/chat/manual-agent-resume";
import { STOPPED_RUN_ID } from "@/lib/chat/local-auto-continue";
import { cancelLocalAutoContinuesForChat } from "@/lib/api/local-auto-continue-route";
import {
  enforceRegionalSubscriptionFirst,
  subscriptionFirstCountryFromRequest,
} from "@/lib/experiments/regional-subscription-first.server";
import { ensureTeamSeat } from "@/lib/billing/team-seat-admission";
import { NextRequest, NextResponse } from "next/server";
import { ConvexError } from "convex/values";
import { tasks, sessions } from "@trigger.dev/sdk";
import type { agentLongTask } from "@/trigger/agent-long";
import { geolocation } from "@vercel/functions";
import type { UIMessage } from "ai";

import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { canUseRetestReminders } from "@/lib/schedules/access";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { assertTermsAccepted } from "@/lib/legal/terms-acceptance.server";
import {
  getChatById,
  getUserCustomization,
  handleInitialChatAndUserMessage,
  type InitialChatPersistenceStep,
} from "@/lib/db/actions";
import {
  assertFreeAgentGates,
  buildExtraUsageConfig,
} from "@/lib/api/chat-stream-helpers";
import {
  AGENT_TRIGGER_TASK_ID,
  type AgentApiEndpoint,
} from "@/lib/api/agent-endpoints";
import {
  handleAgentRouteError,
  unavailableAgentChat,
  type AgentStartGuardBoundary,
  type FreeSandboxPreference,
} from "@/lib/api/agent-route-errors";
import {
  getRegionalExecutionContextForVercelRequest,
  type TriggerRunRegion,
} from "@/lib/api/trigger-region";
import { isFeatureEnabled } from "@/lib/auth/feature-flags";
import {
  coerceAgentPermissionMode,
  coerceSelectedModel,
  normalizeSelectedModelOverrideForSubscription,
} from "@/types";
import { ChatSDKError } from "@/lib/errors";
import {
  isClientChatMessageRole,
  requireOptionalIdentifier,
  requireRetiredTemporaryFieldAbsent,
} from "@/lib/api/chat-request-validation";
import { agentRunNeedsApprovalSession } from "@/lib/chat/agent-approval-session-policy";
import { readAnalyticsRequestContext } from "@/lib/analytics/request-context";
import { resolveProjectExecutionContext } from "@/lib/chat/project-context";
import { isDesktopPreference } from "@/lib/sandbox/environment";
import type {
  Todo,
  LimitRescueRequest,
  SandboxPreference,
  SelectedModel,
  AgentPermissionMode,
} from "@/types";
import { isLimitRescueRequest } from "@/types";
import { resolveAgentRunSpendCapContinuationModel } from "@/lib/chat/agent-run-spend-cap";
import {
  buildAgentContinuationGuardKey,
  readAgentContinuationPause,
  rejectPausedAgentContinue,
} from "@/lib/api/agent-continuation-guard";
import { findContinueUsageRefusal } from "@/lib/api/agent-continue-usage-refusal";
import { HybridSandboxManager } from "@/lib/ai/tools/utils/hybrid-sandbox-manager";
import {
  assertLocalSandboxFallbackAllowed,
  getSandboxWithFallbackGuard,
} from "@/lib/ai/tools/utils/sandbox-fallback";
import { AttachmentLocalCopySetupDeadlineError } from "@/lib/ai/tools/utils/attachment-command";
import {
  getUploadBasePath,
  hasLocalDesktopSourcePaths,
  prepareLocalDesktopAttachmentsForTrigger,
  rewriteSandboxFilePathsInMessages,
  rewriteSandboxFilePathsInText,
  stripLocalDesktopSourcePaths,
  uploadSandboxFiles,
} from "@/lib/utils/sandbox-file-utils";
import {
  buildLocalDesktopAttachmentTagOverlay,
  type LocalDesktopAttachmentTag,
} from "@/lib/utils/local-desktop-attachment-overlay";
import { AGENT_APPROVAL_PROTOCOL_VERSION } from "@/lib/api/agent-approval-session";
import { createAgentRunCorrelationToken } from "@/lib/api/agent-run-correlation";
import { resolveFreeAllowanceResetAssignment } from "@/lib/experiments/free-allowance-reset";
import PostHogClient from "@/app/posthog";
import {
  buildAgentApprovalSessionId,
  buildAgentRunDedupeKeyParts,
  buildAgentRunIdempotencyKey,
  finalizeStartedAgentRun,
  getAgentTriggerMachine,
  getAgentTriggerPriority,
  isAgentRunAssociationUnconfirmed,
  type AgentRunFinalizationStep,
  type AgentRunPreviousOwner,
} from "@/lib/api/agent-run-start";

// Existing importers of the route module keep working.
export {
  buildAgentApprovalSessionId,
  buildAgentRunDedupeKeyParts,
  finalizeStartedAgentRun,
  getAgentTriggerMachine,
};
import {
  AGENT_START_REJECTION_HEADER,
  AGENT_START_TRIGGER_PAYLOAD_TOO_LARGE,
} from "@/lib/agent-start-response";
import {
  DEFAULT_AGENT_AUTO_REVIEW_ASSIGNMENT,
  type AgentAutoReviewAssignment,
} from "@/lib/experiments/agent-auto-review";

// Both Agent routes have a 60s maxDuration. Desktop local-copy shell/path
// setup for one admission shares this budget from handler entry, leaving room
// for an in-flight setup command's bounded Stop and the response.
const DESKTOP_LOCAL_COPY_SETUP_BUDGET_MS = 45_000;

/** Share of people whose own-computer runs leave us-west-2. 0 undoes it. */
const OWN_COMPUTER_US_EAST_PERCENTAGE = 50;

/**
 * A run on the person's own computer has nothing in the worker's region, but
 * calls the database, Redis and the relay near us-east-1 on every step. A
 * Cloud run stays in its workspace's region.
 */
const ownComputerRunRegion = (
  userId: string,
  requestRegion: TriggerRunRegion,
): TriggerRunRegion =>
  requestRegion === "us-west-2" &&
  isFeatureEnabled(
    userId,
    "own-computer-us-east",
    OWN_COMPUTER_US_EAST_PERCENTAGE,
  )
    ? "us-east-1"
    : requestRegion;

/** agentGoals.control uses this refusal for both active and achieved goals. */
const GOAL_RESUME_UNSETTLED =
  "Wait for the current run to settle before resuming";
/** agentGoals.start uses this refusal while a run or goal is active. */
const GOAL_START_ACTIVE = "Pause or stop the active run first";
const isGoalRefusal = (error: unknown, refusal: string) => {
  try {
    return (
      error instanceof ConvexError &&
      Object.getOwnPropertyDescriptor(error, "data")?.value === refusal
    );
  } catch {
    return false;
  }
};

// Trigger.dev rejects a single trigger payload above 3 MiB. tasks.trigger()
// offloads large packets, but sessions.start() sends triggerConfig.basePayload
// inline, so enforce the documented payload boundary before either path.
export const AGENT_TRIGGER_PAYLOAD_MAX_BYTES = 3 * 1024 * 1024;

export const getAgentTriggerPayloadSizeBytes = (payload: unknown): number =>
  Buffer.byteLength(JSON.stringify(payload), "utf8");

export const isAgentTriggerPayloadSizeTooLarge = (sizeBytes: number): boolean =>
  sizeBytes > AGENT_TRIGGER_PAYLOAD_MAX_BYTES;

// Trigger's sessions.start route (api.v1.sessions.ts in the pinned v4.9.10)
// caps its JSON body at 32 KiB, and the SDK posts the whole envelope inline.
export const AGENT_SESSION_START_MAX_BODY_BYTES = 32 * 1024;

export const isAgentTriggerRequestSizeTooLarge = ({
  payloadBytes,
  requestBodyBytes,
}: {
  payloadBytes: number;
  requestBodyBytes?: number;
}): boolean =>
  isAgentTriggerPayloadSizeTooLarge(requestBodyBytes ?? payloadBytes);

export const isTriggerRequestBodyTooLargeError = (error: unknown): boolean => {
  if (!(error instanceof Error) || error.name !== "TriggerApiError") {
    return false;
  }

  const status = (error as Error & { status?: unknown; statusCode?: unknown })
    .status;
  const statusCode = (
    error as Error & { status?: unknown; statusCode?: unknown }
  ).statusCode;

  return (
    (status === 413 || statusCode === 413) &&
    error.message === "Request body too large"
  );
};

export const createAgentTriggerPayloadTooLargeResponse = () =>
  Response.json(
    {
      code: "bad_request:api",
      message:
        "The request couldn't be processed. Please check your input and try again.",
      cause:
        "This Agent request is too large to start. Remove some attachments or start a new chat and try again.",
    },
    {
      status: 413,
      headers: {
        [AGENT_START_REJECTION_HEADER]: AGENT_START_TRIGGER_PAYLOAD_TOO_LARGE,
      },
    },
  );

type AgentDeploymentEnvironment = {
  NODE_ENV?: string;
  VERCEL_ENV?: string;
  TRIGGER_VERSION?: string;
  TRIGGER_EXTERNAL_DEPLOYMENT_ID?: string;
  TRIGGER_AUTOMATIC_SKEW_VERSION_PROTECTION?: string;
  VERCEL_GIT_COMMIT_SHA?: string;
};

export const getAgentApprovalDeploymentPin = (
  environment: AgentDeploymentEnvironment = process.env,
): { lockToVersion?: string; externalDeploymentId?: string } => {
  // Preserve the legacy pin until the coordinated migration removes it.
  const workerVersion = environment.TRIGGER_VERSION?.trim();
  if (workerVersion) return { lockToVersion: workerVersion };

  const normalizeId = (value: string | undefined) => {
    const id = value?.trim();
    return id && id.length <= 128 ? id : undefined;
  };
  const automatic =
    environment.TRIGGER_AUTOMATIC_SKEW_VERSION_PROTECTION?.trim().toLowerCase();
  // Match the SDK's explicit-id / Vercel discovery precedence. Pass the pin
  // explicitly so Session identity and the worker it schedules cannot diverge.
  const externalDeploymentId =
    normalizeId(environment.TRIGGER_EXTERNAL_DEPLOYMENT_ID) ??
    (automatic === "1" || automatic === "true"
      ? normalizeId(environment.VERCEL_GIT_COMMIT_SHA)
      : undefined);
  return externalDeploymentId ? { externalDeploymentId } : {};
};

/**
 * The compact Desktop attachment transfer needs a worker that applies its tag
 * overlay; an older worker would ignore it and answer from saved history
 * without the tags. Only a positive same-build pin proves that: no legacy
 * TRIGGER_VERSION lock, and the selected externalDeploymentId is exactly this
 * app build's validated commit. An explicit TRIGGER_EXTERNAL_DEPLOYMENT_ID for
 * another release, a missing pin, or a missing or malformed commit returns
 * undefined, in every environment.
 */
export const getAgentCompactSessionDeploymentId = (
  pin: { lockToVersion?: string; externalDeploymentId?: string },
  environment: AgentDeploymentEnvironment = process.env,
): string | undefined => {
  if (pin.lockToVersion) return undefined;
  const commit = environment.VERCEL_GIT_COMMIT_SHA?.trim();
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return undefined;
  return pin.externalDeploymentId === commit ? commit : undefined;
};

export const shouldRequireAgentApprovalDeploymentPin = (
  environment: AgentDeploymentEnvironment = process.env,
) =>
  environment.VERCEL_ENV
    ? environment.VERCEL_ENV === "production"
    : environment.NODE_ENV === "production";

type AgentGoalRequest =
  | ({
      action: "start";
      expectedGeneration?: number;
      objective: string;
      criteria: string[];
    } & GoalContract)
  | { action: "resume"; expectedGeneration?: number; resumeOnReply?: boolean };
type AgentTriggerRequestBody = {
  goal?: AgentGoalRequest;
  messages: UIMessage[];
  chatId: string;
  todos?: Todo[];
  regenerate?: boolean;
  sandboxPreference?: SandboxPreference;
  agentPermissionMode?: AgentPermissionMode;
  selectedModel?: string;
  isAutoContinue?: boolean;
  isAutomaticContinuation?: boolean;
  limitRescue?: LimitRescueRequest;
  agentRunRequestId?: string;
  retestReminder?: boolean;
  projectId?: string;
  /** The composer's saved logins, sent while the chat does not exist yet. */
  savedLoginIds?: string[];
  /** Optional per-task Cloud network permission policy (HAC-361). */
  taskNetworkPolicy?: unknown;
  /** Only the server's automatic continuation of a claimed stop sends this. */
  localAutoContinue?: { stoppedRunId: string };
};

export const buildAgentPermissionRunSnapshot = (
  mode: AgentPermissionMode,
  sandboxPreference?: SandboxPreference,
) => ({
  mode,
  triggerTag: `permission_${mode}`,
  requiresApprovalSession: agentRunNeedsApprovalSession(
    mode,
    sandboxPreference,
  ),
});

export const AGENT_APPROVAL_TRIGGER_TAG_LIMIT = 5;

/**
 * Session records accept more tags than their persisted trigger config. Keep
 * the ordered run-identifying tags and leave lower-priority cohort tags on the
 * Session record and in metadata.
 */
export const getAgentApprovalTriggerTags = (
  triggerTags: readonly string[],
): string[] => triggerTags.slice(0, AGENT_APPROVAL_TRIGGER_TAG_LIMIT);

type AgentTriggerRequestParseResult =
  | { ok: true; body: AgentTriggerRequestBody }
  | { ok: false; response: NextResponse };

const parseAgentTriggerRequestBody = async (
  req: NextRequest,
): Promise<AgentTriggerRequestParseResult> => {
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return {
      ok: false,
      response: new NextResponse("Invalid JSON body", { status: 400 }),
    };
  }

  if (typeof rawBody !== "object" || rawBody === null) {
    return {
      ok: false,
      response: new NextResponse("Invalid JSON body", { status: 400 }),
    };
  }

  requireRetiredTemporaryFieldAbsent(rawBody);

  const body = rawBody as Record<string, unknown>;
  if (typeof body.chatId !== "string" || body.chatId.length === 0) {
    return {
      ok: false,
      response: new NextResponse("chatId required", { status: 400 }),
    };
  }
  if (!Array.isArray(body.messages)) {
    return {
      ok: false,
      response: new NextResponse("messages must be an array", { status: 400 }),
    };
  }
  if (
    body.messages.some(
      (message) =>
        message === null ||
        typeof message !== "object" ||
        !Array.isArray(message.parts),
    )
  ) {
    return {
      ok: false,
      response: new NextResponse("Each message must include a parts array", {
        status: 400,
      }),
    };
  }
  if (
    body.messages.some(
      (message) =>
        typeof (message as { id?: unknown }).id !== "string" ||
        (message as { id: string }).id.length === 0,
    )
  ) {
    return {
      ok: false,
      response: new NextResponse("Each message must include an id", {
        status: 400,
      }),
    };
  }
  // Clients may send only user and assistant messages, as in
  // requireChatMessagesArray. System and tool messages are built by the
  // server; a client-sent one would reach the model with that authority.
  if (
    body.messages.some(
      (message) =>
        !isClientChatMessageRole((message as { role?: unknown }).role),
    )
  ) {
    return {
      ok: false,
      response: new NextResponse(
        "Each message role must be user or assistant",
        { status: 400 },
      ),
    };
  }
  if (
    body.agentRunRequestId !== undefined &&
    (typeof body.agentRunRequestId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(body.agentRunRequestId))
  ) {
    return {
      ok: false,
      response: new NextResponse("Invalid Agent run request ID", {
        status: 400,
      }),
    };
  }

  const localAutoContinue = body.localAutoContinue as
    { stoppedRunId?: unknown } | undefined;
  if (
    localAutoContinue !== undefined &&
    (typeof localAutoContinue !== "object" ||
      localAutoContinue === null ||
      typeof localAutoContinue.stoppedRunId !== "string" ||
      !STOPPED_RUN_ID.test(localAutoContinue.stoppedRunId) ||
      body.isAutoContinue !== true ||
      body.isAutomaticContinuation === true)
  ) {
    return {
      ok: false,
      response: new NextResponse("Invalid automatic continuation", {
        status: 400,
      }),
    };
  }

  if (body.goal !== undefined && !validGoalRequest(body.goal)) {
    return {
      ok: false,
      response: new NextResponse("Invalid goal request", { status: 400 }),
    };
  }
  if (
    body.savedLoginIds !== undefined &&
    (!Array.isArray(body.savedLoginIds) ||
      body.savedLoginIds.length > 2 ||
      !body.savedLoginIds.every(
        (id) => typeof id === "string" && id.length > 0 && id.length <= 64,
      ))
  ) {
    return {
      ok: false,
      response: new NextResponse("Invalid saved logins", { status: 400 }),
    };
  }
  return {
    ok: true,
    body: {
      goal: body.goal as AgentGoalRequest | undefined,
      messages: body.messages as UIMessage[],
      chatId: body.chatId,
      todos: Array.isArray(body.todos) ? (body.todos as Todo[]) : undefined,
      regenerate: body.regenerate === true,
      retestReminder: body.retestReminder === true,
      sandboxPreference:
        typeof body.sandboxPreference === "string"
          ? (body.sandboxPreference as SandboxPreference)
          : undefined,
      agentPermissionMode: coerceAgentPermissionMode(
        typeof body.agentPermissionMode === "string"
          ? body.agentPermissionMode
          : undefined,
      ),
      selectedModel:
        typeof body.selectedModel === "string" ? body.selectedModel : undefined,
      isAutoContinue: body.isAutoContinue === true,
      isAutomaticContinuation:
        body.isAutoContinue === true && body.isAutomaticContinuation === true,
      limitRescue: isLimitRescueRequest(body.limitRescue)
        ? body.limitRescue
        : undefined,
      agentRunRequestId:
        typeof body.agentRunRequestId === "string"
          ? body.agentRunRequestId
          : undefined,
      projectId: requireOptionalIdentifier("projectId", body.projectId),
      ...(Array.isArray(body.savedLoginIds) &&
        body.savedLoginIds.length > 0 && {
          savedLoginIds: body.savedLoginIds as string[],
        }),
      ...(body.taskNetworkPolicy !== undefined && {
        taskNetworkPolicy: body.taskNetworkPolicy,
      }),
      ...(localAutoContinue && {
        localAutoContinue: {
          stoppedRunId: localAutoContinue.stoppedRunId as string,
        },
      }),
    },
  };
};

/**
 * True only when the worker's own history query, read to its end, has no
 * message for this chat. Filtered rows can leave an empty page that is not the
 * end. That page, or a failed or timed-out read, proves nothing, so the start
 * continues and the worker decides.
 */
const isSavedHistoryEmpty = async (
  chatId: string,
  userId: string,
): Promise<boolean> => {
  try {
    const { page, isDone } = await withAgentConvexScope(
      "startChatRead",
      ({ client }) =>
        client.query(api.messages.getMessagesPageForBackend, {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          chatId,
          userId,
          paginationOpts: { numItems: 1, cursor: null },
        }),
    );
    return isDone === true && page.length === 0;
  } catch {
    return false;
  }
};

/** Share recovery across admission reads without replaying persistence or run dispatch. */
export const createAgentTriggerPost = ({
  endpoint,
}: {
  endpoint: AgentApiEndpoint;
}) =>
  withServiceQueryRecovery(async (req: NextRequest) => {
    const routeStartedAt = Date.now();
    let stage = "parse_request";
    let initialPersistenceStep: InitialChatPersistenceStep | undefined;
    let desktopAttachmentStep:
      | "sandbox_context"
      | "acquire_sandbox"
      | "upload_files"
      | "close_sandbox"
      | undefined;
    // Observational only: names the existing guard callsite still in progress.
    let guardBoundary: AgentStartGuardBoundary | undefined;
    let freeSandboxPreference: FreeSandboxPreference | undefined;
    let goalReconciliationStep: GoalReconciliationStep | undefined;
    let runFinalizationStep: AgentRunFinalizationStep | undefined;
    const diagnosticContext: {
      requestId?: string;
      userId?: string;
      chatId?: string;
      runId?: string;
    } = {
      requestId: req.headers.get("x-vercel-id")?.slice(0, 128) ?? undefined,
    };
    // A platform timeout cannot run catch/finally. Emit the in-flight phase
    // before that deadline, without including request contents or credentials.
    const slowRequestInterval = setInterval(() => {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "agent_start_slow_request",
          service: "hackerai-web",
          environment:
            process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
          endpoint,
          request_id: diagnosticContext.requestId,
          user_id: diagnosticContext.userId,
          chat_id: diagnosticContext.chatId,
          trigger_run_id: diagnosticContext.runId,
          stage,
          ...(stage === "persist_user_message" && initialPersistenceStep
            ? { initial_persistence_step: initialPersistenceStep }
            : {}),
          ...(stage === "prepare_desktop_attachments" && desktopAttachmentStep
            ? { desktop_attachment_step: desktopAttachmentStep }
            : {}),
          ...(stage === "create_tokens_and_associate_run" && runFinalizationStep
            ? { run_finalization_step: runFinalizationStep }
            : {}),
          elapsed_ms: Date.now() - routeStartedAt,
        }),
      );
    }, 10_000);
    let reservedGoal:
      { chatId: string; userId: string; generation: number } | undefined;
    // Goal lifecycle reads and writes keep their existing unbounded timing and
    // order, on one fresh client per admission so another chat's pending write
    // on the shared singleton cannot hold them.
    let goalConvex: ConvexCallScope | undefined;
    const getGoalConvex = () =>
      (goalConvex ??= { client: createIsolatedConvexClient() });
    const releaseReservedGoal = async () => {
      if (!reservedGoal) return;
      const goal = reservedGoal;
      reservedGoal = undefined;
      try {
        await getGoalConvex().client.mutation(goalApi.agentGoals.failDispatch, {
          serviceKey: goalServiceKey(),
          ...goal,
        });
      } catch {
        // A persistence outage leaves the goal fenced for explicit recovery.
      }
      await captureGoalLifecycle("admission_failed", {
        ...goal,
        goalGeneration: goal.generation,
      });
    };
    try {
      const parsedBody = await parseAgentTriggerRequestBody(req);
      if (!parsedBody.ok) return parsedBody.response;
      const analyticsRequestContext = readAnalyticsRequestContext(req.headers);

      const {
        messages,
        chatId,
        todos,
        regenerate,
        sandboxPreference,
        agentPermissionMode = "full_access",
        selectedModel: rawSelectedModel,
        isAutoContinue,
        isAutomaticContinuation,
        limitRescue,
        agentRunRequestId,
        retestReminder,
        projectId: requestedProjectId,
        goal: goalRequest,
        localAutoContinue,
        savedLoginIds,
      } = parsedBody.body;

      diagnosticContext.chatId = chatId.slice(0, 128);
      stage = "authenticate";
      const {
        userId,
        subscription,
        organizationId,
        freeQuotaSubject: legacyQuotaSubject,
        freeUsageQuotaSubject,
        analyticsAccountCohort,
        accountCreatedAt,
        authSessionBinding,
      } = await getUserIDAndPro(req, undefined, undefined, {
        // Only an automatic continuation is bound to its sign-in session.
        sessionBinding: localAutoContinue !== undefined,
      });
      const freeQuotaSubject = freeUsageQuotaSubject ?? legacyQuotaSubject;
      // Resolved once from this authenticated session; the worker records
      // exposure at its first cost-cap check. Never rejects. Workers deployed
      // before the capped refill (version 2) or recurring weekly rollout
      // (version 3) reject that assignment and run the monthly allowance on
      // the same month buckets.
      const freeAllowanceResetPromise =
        subscription === "free"
          ? resolveFreeAllowanceResetAssignment({
              posthog: PostHogClient(),
              userId,
              subscription,
              freeUsageSubject: freeQuotaSubject ?? userId,
              accountCreatedAt,
              analyticsAccountCohort,
            })
          : Promise.resolve(undefined);
      diagnosticContext.userId = userId.slice(0, 128);
      // An open reminder card can still reflect an earlier experiment result.
      // Recheck before the request can save a message or start a run.
      if (
        retestReminder &&
        !(await canUseRetestReminders(userId, subscription))
      )
        throw new ChatSDKError(
          "forbidden:api",
          "Retest reminders are currently disabled.",
        );
      // The exact returning connection an automatic continuation must use.
      let localAutoContinueConnectionId: string | undefined;
      let localAutoContinueDeploymentId: string | undefined;
      if (localAutoContinue) {
        if (
          process.env.VERCEL_ENV === "production" ||
          process.env.VERCEL_ENV === "preview"
        ) {
          // A hosted web deployment may only start an automatic continuation
          // on its own worker build, which understands the connection pin.
          localAutoContinueDeploymentId = process.env.VERCEL_GIT_COMMIT_SHA;
          if (
            !localAutoContinueDeploymentId ||
            !/^[0-9a-f]{40}$/.test(localAutoContinueDeploymentId) ||
            process.env.TRIGGER_VERSION?.trim()
          ) {
            return new NextResponse(
              "Automatic continuation is temporarily unavailable.",
              { status: 503 },
            );
          }
        }
        // Only the one claimed start of this stop may run as automatic, and
        // only for the sign-in session that ran the stopped run.
        stage = "local_auto_continue_claim";
        const claim =
          authSessionBinding === undefined
            ? null
            : await getConvexClient().query(
                api.agentLocalAutoContinues.getClaim,
                {
                  serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
                  stoppedRunId: localAutoContinue.stoppedRunId,
                  authSessionBinding,
                },
              );
        // Bound to the computer that came back: a generic Desktop
        // preference could otherwise select another connected one.
        if (
          !claim ||
          claim.userId !== userId ||
          claim.chatId !== chatId ||
          claim.sandboxPreference !== sandboxPreference ||
          typeof claim.connectionId !== "string" ||
          !claim.connectionId
        )
          return new NextResponse(
            "This automatic continuation is no longer pending.",
            { status: 409 },
          );
        localAutoContinueConnectionId = claim.connectionId;
      }
      let selectedModelOverride: SelectedModel | undefined =
        normalizeSelectedModelOverrideForSubscription(
          coerceSelectedModel(rawSelectedModel ?? null),
          subscription,
        );
      stage = "access_gates";
      guardBoundary = "account_access_gate";
      await assertUserCanMakeCostIncurringRequest(userId, {
        retryNetworkFailure: true,
        signal: req.signal,
      });
      guardBoundary = "terms_acceptance_gate";
      await assertTermsAccepted({
        userId,
        accountCreatedAt,
        signal: req.signal,
      });
      guardBoundary = undefined;
      const regionalSubscriptionCountry =
        subscriptionFirstCountryFromRequest(req);
      guardBoundary = "regional_subscription_gate";
      await enforceRegionalSubscriptionFirst({
        userId,
        subscription,
        country: regionalSubscriptionCountry,
        surface: "agent",
      });
      guardBoundary = undefined;
      if (subscription === "team" && organizationId) {
        guardBoundary = "account_access_gate";
        await ensureTeamSeat(userId, organizationId);
        guardBoundary = undefined;
      }
      const userLocation = geolocation(req);
      const { triggerRegion: requestTriggerRegion, requestRegionClass } =
        getRegionalExecutionContextForVercelRequest(req, userLocation);
      const genericDelegationEnabled = true;

      guardBoundary = "free_agent_sandbox_gate";
      // The parsed value: "unset" also covers a non-string the parser dropped.
      if (sandboxPreference === undefined) freeSandboxPreference = "unset";
      else if (sandboxPreference === "") freeSandboxPreference = "empty";
      else if (sandboxPreference === "e2b") freeSandboxPreference = "e2b";
      assertFreeAgentGates({
        mode: "agent",
        subscription,
        sandboxPreference,
      });
      guardBoundary = undefined;

      stage = "workspace_routing";
      const triggerRegion =
        !sandboxPreference || sandboxPreference === "e2b"
          ? await resolveCloudWorkspaceRegion({
              userId,
              preferredRegion: requestTriggerRegion,
              signal: req.signal,
            })
          : ownComputerRunRegion(userId, requestTriggerRegion);

      // Serialize cloud Agent admission with recovery before a run is queued.
      // The same activity/fence CAS protects acquisition and cached clients.
      if (!sandboxPreference || sandboxPreference === "e2b") {
        const workspace = await readCloudWorkspaceState(userId);
        await assertCloudWorkspaceAvailable(
          userId,
          workspace?.phase === "e2b" ? workspace.destinationId : undefined,
          triggerRegion,
        );
      }

      const requestMessages = Array.isArray(messages) ? messages : [];
      const hasNoRequestMessages = requestMessages.length === 0;
      const rejectEmptyPrompt = (
        reason?: "regenerate_missing_chat" | "regenerate_empty_history",
      ) => {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "agent_empty_message_payload_rejected",
            service: "chat-handler",
            endpoint,
            timestamp: new Date().toISOString(),
            ...(reason ? { reason } : { chat_id: chatId, user_id: userId }),
            subscription,
          }),
        );
        return new ChatSDKError(
          "bad_request:api",
          "No message content was found for this request. Please send a new message and try again.",
          {
            empty_prompt: true,
            new_messages_count: 0,
          },
        );
      };
      if (!regenerate && !isAutoContinue && hasNoRequestMessages)
        throw rejectEmptyPrompt();

      // These independent authorization/config reads used to run serially
      // before Trigger was called. Overlap them so the worker starts booting as
      // soon as possible after the suspension check succeeds.
      stage = "load_chat_and_preferences";
      const [existingChat, userCustomization] = await Promise.all([
        withAgentConvexScope("startChatRead", (convex) =>
          getChatById({ id: chatId }, convex),
        ),
        getUserCustomization({ userId }),
      ]);
      if (
        existingChat?.user_id === userId &&
        existingChat.active_agent_user_wait
      ) {
        return new NextResponse(
          "Agent is waiting for your reply in this chat. Reply to continue or stop the run first.",
          { status: 409 },
        );
      }

      if (
        goalRequest &&
        (subscription === "free" ||
          limitRescue ||
          (regenerate &&
            (goalRequest.action !== "resume" ||
              goalRequest.expectedGeneration === undefined)))
      ) {
        guardBoundary = "persistent_goal_request_gate";
        throw new ChatSDKError(
          "forbidden:chat",
          "Persistent goals are unavailable for this request.",
        );
      }
      if (existingChat && existingChat.user_id !== userId) {
        guardBoundary = "chat_owner_gate";
        throw new ChatSDKError("forbidden:chat");
      }
      if (existingChat?.deletion_started_at !== undefined)
        throw unavailableAgentChat();
      // Regenerate reads its prompt from saved history and never saves one, so
      // without a chat it would create an empty one and a run that must fail.
      // Goal runs and continuations keep their own admission.
      const regeneratesFromSavedHistory =
        regenerate && hasNoRequestMessages && !isAutoContinue && !goalRequest;
      if (regeneratesFromSavedHistory && !existingChat)
        throw rejectEmptyPrompt("regenerate_missing_chat");

      stage = "reconcile_goal";
      const existingGoal = existingChat
        ? await reconcileGoal(
            chatId,
            userId,
            (step) => {
              goalReconciliationStep = step;
            },
            getGoalConvex(),
          )
        : null;
      // Later local guards did not fail inside a reconciliation step.
      goalReconciliationStep = undefined;
      if (
        !goalRequest &&
        existingGoal &&
        (existingGoal.activeRunId ||
          ["queued", "running", "waiting", "needs_approval"].includes(
            existingGoal.state,
          ))
      )
        throw new ChatSDKError(
          "bad_request:api",
          "Pause the goal and wait for its current run to settle before sending another Agent request.",
        );
      if (
        goalRequest?.action === "resume" &&
        existingGoal &&
        (existingGoal.sandboxPreference !== (sandboxPreference ?? "e2b") ||
          existingGoal.permissionMode !== agentPermissionMode ||
          existingGoal.selectedModel !== (selectedModelOverride ?? "auto"))
      )
        throw new ChatSDKError(
          "bad_request:api",
          "Restore the goal’s original sandbox, model and permission mode before resuming.",
        );
      stage = "resolve_execution_context";
      // A chat can be saved while its first message was refused.
      if (
        regeneratesFromSavedHistory &&
        (await isSavedHistoryEmpty(chatId, userId))
      )
        throw rejectEmptyPrompt("regenerate_empty_history");
      // Fetch existing chat to: (a) detect isNewChat for title generation,
      // (b) pass to handleInitialChatAndUserMessage so it skips saveChat on
      //     regenerate/auto-continue and does the ownership check instead.
      const [projectContext, extraUsageConfig] = await Promise.all([
        resolveProjectExecutionContext({
          chat: existingChat,
          requestedProjectId,
          userId,
          mode: "agent",
          sandboxPreference,
        }),
        buildExtraUsageConfig({
          userId,
          subscription,
          userCustomization,
          organizationId,
        }),
      ]);
      // A stale client may still send its automatic continuation after the
      // run saved a stop that only the user can resume.
      if (
        isAutomaticContinuation &&
        requiresManualAgentResume(existingChat?.finish_reason)
      ) {
        throw new ChatSDKError(
          "bad_request:api",
          existingChat?.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON
            ? "The local connection was lost. Resume manually from the chat when your computer is connected."
            : "Browser takeover was not completed in time. Resume manually from the chat when you're ready.",
        );
      }
      const isNewChat = !existingChat && !regenerate && !isAutoContinue;
      const autoReviewAssignment: AgentAutoReviewAssignment | undefined =
        agentPermissionMode === "auto_review"
          ? DEFAULT_AGENT_AUTO_REVIEW_ASSIGNMENT
          : undefined;
      selectedModelOverride = resolveAgentRunSpendCapContinuationModel({
        finishReason: existingChat?.finish_reason,
        isAutoContinue,
        mode: "agent",
        subscription,
        selectedModelOverride,
        extraUsageConfig,
      });
      // Persistence uses the top-level Continue flag to mark hidden turns.
      // Client message IDs and optional metadata can change on every retry.
      const continuationGuardKey =
        existingChat &&
        subscription !== "free" &&
        isAutoContinue &&
        !isAutomaticContinuation &&
        !localAutoContinue &&
        !goalRequest &&
        !limitRescue &&
        !regenerate &&
        !requiresManualAgentResume(existingChat.finish_reason) &&
        !requestMessages.some((message) =>
          message.parts.some((part) => part?.type === "file"),
        )
          ? buildAgentContinuationGuardKey({
              userId,
              chatId,
              chatUpdateTime: existingChat.update_time,
              subscription,
              selectedModel: selectedModelOverride,
              extraUsageConfig,
            })
          : undefined;
      if (continuationGuardKey) {
        const pausedMs = await readAgentContinuationPause(continuationGuardKey);
        if (pausedMs > 0)
          return rejectPausedAgentContinue({ endpoint, remainingMs: pausedMs });
        const usageRefusal = await findContinueUsageRefusal({
          userId,
          chatId,
          endpoint,
          subscription,
          organizationId,
          selectedModel: selectedModelOverride,
          extraUsageConfig,
        });
        if (usageRefusal) throw usageRefusal;
      }
      let messagesForPersistence =
        stripLocalDesktopSourcePaths(requestMessages);
      let messagesForTrigger = messagesForPersistence;
      let localDesktopAttachmentsPrepared = false;
      let localDesktopAttachmentTags: LocalDesktopAttachmentTag[] | undefined;

      if (hasLocalDesktopSourcePaths(requestMessages)) {
        stage = "prepare_desktop_attachments";
        if (!isDesktopPreference(sandboxPreference ?? "e2b")) {
          throw new ChatSDKError(
            "bad_request:api",
            "Desktop-local attachments can only be used with the desktop sandbox.",
          );
        }

        let {
          messages: preparedMessages,
          sandboxFiles,
          attachmentTags,
        } = prepareLocalDesktopAttachmentsForTrigger(
          requestMessages,
          getUploadBasePath("desktop"),
        );
        if (sandboxFiles.length > 0) {
          const sandboxManager = new HybridSandboxManager(
            userId,
            () => {},
            sandboxPreference,
            process.env.CONVEX_SERVICE_ROLE_KEY!,
            null,
            subscription,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            localAutoContinue
              ? { connectionId: localAutoContinueConnectionId ?? null }
              : undefined,
          );
          desktopAttachmentStep = "sandbox_context";
          await sandboxManager.getSandboxContextForPrompt();
          assertLocalSandboxFallbackAllowed({
            fallbackInfo: sandboxManager.consumeFallbackInfo(),
            requireLocalSandbox: true,
          });

          let stagedSandbox: any = null;
          let uploadResult: Awaited<ReturnType<typeof uploadSandboxFiles>>;
          try {
            desktopAttachmentStep = "upload_files";
            uploadResult = await uploadSandboxFiles(
              sandboxFiles,
              async () => {
                desktopAttachmentStep = "acquire_sandbox";
                const { sandbox } = await getSandboxWithFallbackGuard({
                  sandboxManager,
                  requireLocalSandbox: true,
                });
                stagedSandbox = sandbox;
                desktopAttachmentStep = "upload_files";
                return sandbox;
              },
              {
                localCopySetupDeadlineAt:
                  routeStartedAt + DESKTOP_LOCAL_COPY_SETUP_BUDGET_MS,
                logContext: {
                  service: "hackerai-web",
                  requestId:
                    req.headers.get("x-vercel-id")?.slice(0, 128) ?? undefined,
                  userId,
                  chatId: chatId.slice(0, 128),
                },
              },
            );
          } catch (error) {
            // Unconfirmed cancellation and other failures keep their own path.
            if (!(error instanceof AttachmentLocalCopySetupDeadlineError))
              throw error;
            throw new ChatSDKError(
              "bad_request:api",
              "Your computer took too long to prepare local attachments. Reconnect this computer, then send the message again.",
            );
          } finally {
            desktopAttachmentStep = "close_sandbox";
            await stagedSandbox?.close?.().catch(() => {});
          }
          if (uploadResult.failedCount > 0) {
            const noun =
              uploadResult.failedCount === 1 ? "attachment" : "attachments";
            throw new ChatSDKError(
              "bad_request:api",
              `Failed to prepare ${uploadResult.failedCount} local ${noun}. Reconnect this computer and retry the message. If the file was moved or deleted, reattach it.`,
            );
          }
          preparedMessages = rewriteSandboxFilePathsInMessages(
            preparedMessages,
            uploadResult.pathRewrites,
          );
          attachmentTags = attachmentTags?.map((tag) => ({
            ...tag,
            text: rewriteSandboxFilePathsInText(
              tag.text,
              uploadResult.pathRewrites,
            ),
          }));
        }
        messagesForTrigger = preparedMessages;
        localDesktopAttachmentsPrepared = true;
        localDesktopAttachmentTags = attachmentTags;
      }

      const reserveGoal = async () => {
        if (!goalRequest) return;
        const goalClient = getGoalConvex().client;
        // Only existing chats reserve before persistence. A later failure
        // cannot tell the composer its send was refused.
        const conflictOn =
          (refusal: string, cause: string) => (error: unknown) => {
            if (!existingChat || !isGoalRefusal(error, refusal)) throw error;
            const conflict = new ChatSDKError("bad_request:api", cause);
            conflict.statusCode = 409;
            throw conflict;
          };
        const savedGoal =
          goalRequest.action === "start"
            ? await goalClient
                .mutation(goalApi.agentGoals.start, {
                  serviceKey: goalServiceKey(),
                  chatId,
                  userId,
                  ...(goalRequest.expectedGeneration !== undefined
                    ? { expectedGeneration: goalRequest.expectedGeneration }
                    : {}),
                  objective: goalRequest.objective,
                  criteria: goalRequest.criteria,
                  verificationCommand: goalRequest.verificationCommand,
                  constraints: goalRequest.constraints,
                  boundaries: goalRequest.boundaries,
                  stopWhen: goalRequest.stopWhen,
                  sandboxPreference: sandboxPreference ?? "e2b",
                  permissionMode: agentPermissionMode,
                  selectedModel: selectedModelOverride ?? "auto",
                })
                .catch(
                  conflictOn(
                    GOAL_START_ACTIVE,
                    "Check /goal status. Pause or stop the active run before starting another goal.",
                  ),
                )
            : await goalClient
                .mutation(goalApi.agentGoals.control, {
                  serviceKey: goalServiceKey(),
                  chatId,
                  userId,
                  action: "resume",
                  ...(goalRequest.resumeOnReply ? { resumeOnReply: true } : {}),
                  ...(goalRequest.expectedGeneration !== undefined
                    ? { generation: goalRequest.expectedGeneration }
                    : {}),
                })
                .catch(
                  conflictOn(
                    GOAL_RESUME_UNSETTLED,
                    "Check /goal status. If a run is active, wait for it to finish before resuming.",
                  ),
                );
        reservedGoal = { chatId, userId, generation: savedGoal.generation };
        await captureGoalLifecycle(
          goalRequest.action === "start" ? "admitted" : "resumed",
          { chatId, userId, subscription },
          savedGoal,
        );
      };

      // Fence an existing goal before writing input that a queued worker could
      // otherwise consume. New chats must exist before reserving their goal.
      if (existingChat) await reserveGoal();
      stage = "persist_user_message";
      // One isolated, bounded client runs this admission's chat and message
      // writes in order. Started after Desktop attachment uploads so they
      // cannot spend it, and outside the singleton's queue so another chat's
      // pending write cannot hold them. Goal writes and analytics stay outside.
      await withAgentConvexScope("startPersistence", (persistence) =>
        handleInitialChatAndUserMessage(
          {
            chatId,
            userId,
            messages: messagesForPersistence,
            regenerate,
            chat: existingChat ?? null,
            isHidden: isAutoContinue ? true : undefined,
            projectId: projectContext.projectId,
            sandboxType: sandboxPreference ?? "e2b",
            onPersistenceStep: (step) => {
              initialPersistenceStep = step;
            },
          },
          persistence,
        ),
      );
      initialPersistenceStep = undefined;
      // An existing chat's picker writes its own choice; a new chat's choice
      // rides on this first request and must land before the worker reads it.
      if (
        !existingChat &&
        savedLoginIds &&
        (await isSavedTestLoginsEnabled(userId))
      ) {
        try {
          await getConvexClient().mutation(
            api.savedLogins.setForChatForBackend,
            {
              serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
              userId,
              chatId,
              savedLoginIds: savedLoginIds as Id<"saved_logins">[],
            },
          );
        } catch {
          // The run starts without them; the composer shows none selected.
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "saved_login_selection_failed",
              chat_id: chatId,
            }),
          );
        }
      }
      // The user acted first: once their message or Resume is saved, it
      // replaces any automatic continuation still waiting for this chat's
      // computer, even if dispatch below fails. The claim also refuses after
      // a newer user message, so a failed cancellation cannot undo this.
      if (
        !localAutoContinue &&
        existingChat?.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON
      )
        await cancelLocalAutoContinuesForChat({
          userId,
          chatId,
          reason: isAutoContinue ? "manual_resume" : "user_message",
        });

      if (!existingChat) await reserveGoal();
      if (reservedGoal && goalRequest?.action === "start") {
        const goalMessage = messagesForPersistence.findLast(
          (m) => m.role === "user",
        );
        if (goalMessage)
          await getGoalConvex().client.mutation(
            goalApi.agentGoals.markMessage,
            {
              serviceKey: goalServiceKey(),
              ...reservedGoal,
              messageId: goalMessage.id,
            },
          );
      }
      // Snapshot permission behavior once for this run. UI changes made while
      // it is active apply to the next run and cannot mutate a resumed run.
      const permissionSnapshot = buildAgentPermissionRunSnapshot(
        agentPermissionMode,
        sandboxPreference,
      );
      const triggerTags = [`user_${userId}`, `chat_${chatId}`];
      if (subscription !== "free") triggerTags.push(`sub_${subscription}`);
      triggerTags.push(permissionSnapshot.triggerTag);

      // Persisted chats are rehydrated from Convex inside the task after the
      // route saves the latest user message. Avoid sending the same history
      // through Trigger unless the task cannot rehydrate it, or the route has
      // prepared desktop-local attachment tags that only exist in this payload.
      const messagesForPayload = localDesktopAttachmentsPrepared
        ? messagesForTrigger
        : [];

      const triggerRequestedAt = Date.now();
      const triggerPriority = getAgentTriggerPriority(subscription);
      const triggerMachine = getAgentTriggerMachine(subscription);
      const approvalDeploymentPin = localAutoContinueDeploymentId
        ? { externalDeploymentId: localAutoContinueDeploymentId }
        : getAgentApprovalDeploymentPin();
      const approvalWorkerVersion = approvalDeploymentPin.lockToVersion;
      const approvalExternalDeploymentId =
        approvalDeploymentPin.externalDeploymentId;
      const triggerDedupeKeyParts = buildAgentRunDedupeKeyParts({
        userId,
        chatId,
        requestMessages,
        regenerate,
        isAutoContinue,
        existingChatUpdateTime: existingChat?.update_time,
        triggerRequestedAt,
        agentRunRequestId,
      });
      stage = "create_idempotency_key";
      const triggerIdempotencyKey = await buildAgentRunIdempotencyKey(
        triggerDedupeKeyParts,
      );
      const approvalSessionId = permissionSnapshot.requiresApprovalSession
        ? buildAgentApprovalSessionId({
            chatId,
            keyParts: triggerDedupeKeyParts,
            approvalProtocolVersion: AGENT_APPROVAL_PROTOCOL_VERSION,
            approvalWorkerVersion,
            approvalExternalDeploymentId,
          })
        : undefined;
      if (
        approvalSessionId &&
        shouldRequireAgentApprovalDeploymentPin() &&
        !approvalWorkerVersion &&
        !approvalExternalDeploymentId
      ) {
        throw new ChatSDKError(
          "bad_request:api",
          "Agent approval is temporarily unavailable while its worker version is being deployed.",
        );
      }
      // Approval protocol rollout order is Convex -> Trigger worker -> Vercel.
      // The v2 worker must reject unsupported approvalProtocolVersion values;
      // old workers ignore this field, so the route that emits v2 deploys last.
      let resolvedTaskNetwork:
        | {
            taskKey: string;
            policy: import("@/lib/cloud-network/task-policy").TaskNetworkPolicy;
            workspacePolicySnapshot: import("@/lib/cloud-network/policy").NetworkPolicy;
            approvedDestinations: string[];
            deniedDestinations: string[];
            explicitSelection: boolean;
            activeSandboxId?: string;
            activeSandboxCluster?: import("@/lib/ai/tools/utils/e2b-cluster").E2BCluster;
            activeSandboxRegion?: import("@/lib/api/trigger-region").TriggerRunRegion;
          }
        | undefined;
      const isPaidCloudRequest =
        subscription !== "free" &&
        ((sandboxPreference ?? "e2b") === "e2b" ||
          sandboxPreference === "cloud");
      if (isPaidCloudRequest) {
        const {
          evaluateCloudTaskNetworkFlagDecision,
          toTaskNetworkExperimentArm,
        } = await import("@/lib/cloud-network/task-flag");
        const {
          assertDestinationWithinLimits,
          computeOpaqueTaskKey,
          isIsolatedTaskNetworkMode,
          normalizeTaskNetworkPolicy,
        } = await import("@/lib/cloud-network/task-policy");
        const {
          claimTaskNetworkAssignmentOnce,
          isTaskNetworkStoreConfigured,
          saveChatTaskNetworkState,
        } = await import("@/lib/cloud-network/task-store");
        const { resolveOrInheritChatTaskNetworkState } =
          await import("@/lib/cloud-network/task-inheritance");
        const { trackTaskNetworkAssigned } =
          await import("@/lib/cloud-network/task-analytics");

        // 1. Read any existing saved per-task policy (or inherited branch policy)
        // FIRST and independently of rollout flag evaluation so a flag timeout or
        // pause can NEVER silently downgrade an isolated chat to the shared workspace.
        let storedChatNetwork:
          | import("@/lib/cloud-network/task-store").StoredChatTaskNetworkState
          | null = null;
        if (isTaskNetworkStoreConfigured()) {
          try {
            storedChatNetwork = await resolveOrInheritChatTaskNetworkState({
              chatId,
              userId,
            });
          } catch {
            throw new ChatSDKError(
              "offline:chat",
              "Task network settings are temporarily unavailable. Please try again.",
            );
          }
        } else if (parsedBody.body.taskNetworkPolicy !== undefined) {
          throw new ChatSDKError(
            "offline:chat",
            "Task network settings are temporarily unavailable. Please try again.",
          );
        }

        const ownedStoredNetwork =
          storedChatNetwork && storedChatNetwork.userId === userId
            ? storedChatNetwork
            : null;
        const hasSavedIsolatedPolicy = Boolean(
          ownedStoredNetwork &&
          isIsolatedTaskNetworkMode(ownedStoredNetwork.policy.mode),
        );

        // 2. Evaluate rollout flag for experiment assignment and new selections.
        const flagDecision = await evaluateCloudTaskNetworkFlagDecision(userId);
        const arm = toTaskNetworkExperimentArm(flagDecision);
        if (arm !== "unknown" && isTaskNetworkStoreConfigured()) {
          const claimed = await claimTaskNetworkAssignmentOnce(
            userId,
            arm,
          ).catch(() => false);
          if (claimed) {
            try {
              trackTaskNetworkAssigned({ userId, arm, subscription });
            } catch {
              // Optional telemetry must not fail request admission.
            }
          }
        }

        // Emergency kill switch: refuse to downgrade an existing isolated chat
        // to the shared workspace.
        if (
          process.env.CLOUD_TASK_NETWORK_DISABLED === "true" &&
          hasSavedIsolatedPolicy
        ) {
          throw new ChatSDKError(
            "offline:chat",
            "Per-task network isolation is temporarily disabled. This isolated task cannot fall back to the shared workspace.",
          );
        }

        let candidateInput: unknown = undefined;
        if (ownedStoredNetwork?.locked && hasSavedIsolatedPolicy) {
          candidateInput = ownedStoredNetwork.policy;
        } else if (parsedBody.body.taskNetworkPolicy !== undefined) {
          if (flagDecision !== true) {
            const explicitMode =
              typeof parsedBody.body.taskNetworkPolicy === "object" &&
              parsedBody.body.taskNetworkPolicy !== null &&
              "mode" in parsedBody.body.taskNetworkPolicy
                ? (parsedBody.body.taskNetworkPolicy as { mode?: unknown }).mode
                : undefined;
            if (explicitMode !== "workspace_default") {
              throw new ChatSDKError(
                flagDecision === null ? "offline:chat" : "forbidden:api",
                flagDecision === null
                  ? "Per-task network permissions are temporarily unavailable. Please try again."
                  : "Per-task network permissions are not enabled for this account.",
              );
            }
          } else {
            candidateInput = parsedBody.body.taskNetworkPolicy;
          }
        } else if (hasSavedIsolatedPolicy && ownedStoredNetwork) {
          // Honor an already-saved isolated draft policy even if rollout flag
          // timed out or paused before first send.
          candidateInput = ownedStoredNetwork.policy;
        }

        if (candidateInput !== undefined) {
          const { DEFAULT_NETWORK_POLICY } =
            await import("@/lib/cloud-network/policy");
          const { readNetworkSettings } =
            await import("@/lib/cloud-network/service");
          const { managedEgressForCluster, resolveManagedEgress } =
            await import("@/lib/cloud-network/managed-egress");

          // Fail closed if workspace network limits cannot be read; reserve
          // DEFAULT_NETWORK_POLICY strictly for a successful query returning null.
          let wsSettings: Awaited<ReturnType<typeof readNetworkSettings>>;
          try {
            wsSettings = await readNetworkSettings(userId);
          } catch {
            throw new ChatSDKError(
              "offline:chat",
              "Workspace network limits are temporarily unavailable. Please try again.",
            );
          }
          const workspacePolicySnapshot =
            wsSettings?.policy ?? DEFAULT_NETWORK_POLICY;

          let managedEgress = null;
          try {
            const cfg = resolveManagedEgress(userId);
            managedEgress =
              managedEgressForCluster(cfg, "us") ??
              managedEgressForCluster(cfg, "eu");
          } catch {
            throw new ChatSDKError(
              "offline:chat",
              "Managed network settings are temporarily unavailable. Please try again.",
            );
          }

          let normalizedPolicy: import("@/lib/cloud-network/task-policy").TaskNetworkPolicy;
          try {
            normalizedPolicy = normalizeTaskNetworkPolicy(candidateInput, {
              workspacePolicy: workspacePolicySnapshot,
              managedEgress,
            });
          } catch (error) {
            throw new ChatSDKError(
              "bad_request:api",
              error instanceof Error
                ? error.message
                : "Invalid per-task network policy.",
            );
          }

          if (isIsolatedTaskNetworkMode(normalizedPolicy.mode)) {
            const taskKey =
              ownedStoredNetwork?.taskKey ?? computeOpaqueTaskKey(chatId);
            // Revalidate previously approved destinations against the fresh
            // workspace and managed-egress limits so narrowed workspace rules
            // immediately revoke out-of-bounds approvals on follow-up runs.
            const revalidatedPriorApprovals = (
              ownedStoredNetwork?.approvedDestinations ?? []
            ).flatMap((dest) => {
              try {
                return [
                  assertDestinationWithinLimits(
                    dest,
                    workspacePolicySnapshot,
                    managedEgress,
                  ),
                ];
              } catch {
                return [];
              }
            });
            const approvedDestinations = [
              ...new Set([
                ...normalizedPolicy.allow,
                ...revalidatedPriorApprovals,
              ]),
            ].sort();
            const deniedDestinations =
              ownedStoredNetwork?.deniedDestinations ?? [];
            const explicitSelection =
              ownedStoredNetwork?.explicitSelection ??
              parsedBody.body.taskNetworkPolicy !== undefined;
            try {
              await saveChatTaskNetworkState({
                userId,
                chatId,
                taskKey,
                policy: normalizedPolicy,
                workspacePolicySnapshot,
                approvedDestinations,
                deniedDestinations,
                explicitSelection,
                locked: true,
                verified: ownedStoredNetwork?.verified ?? false,
                ...(ownedStoredNetwork?.activeSandboxId
                  ? {
                      activeSandboxId: ownedStoredNetwork.activeSandboxId,
                      ...(ownedStoredNetwork.activeSandboxCluster
                        ? {
                            activeSandboxCluster:
                              ownedStoredNetwork.activeSandboxCluster,
                          }
                        : {}),
                      ...(ownedStoredNetwork.activeSandboxRegion
                        ? {
                            activeSandboxRegion:
                              ownedStoredNetwork.activeSandboxRegion,
                          }
                        : {}),
                    }
                  : {}),
                updatedAtMs: Date.now(),
              });
            } catch {
              throw new ChatSDKError(
                "offline:chat",
                "Could not lock task network settings. Please try again.",
              );
            }
            resolvedTaskNetwork = {
              taskKey,
              policy: normalizedPolicy,
              workspacePolicySnapshot,
              approvedDestinations,
              deniedDestinations,
              explicitSelection,
              ...(ownedStoredNetwork?.activeSandboxId
                ? {
                    activeSandboxId: ownedStoredNetwork.activeSandboxId,
                    ...(ownedStoredNetwork.activeSandboxCluster
                      ? {
                          activeSandboxCluster:
                            ownedStoredNetwork.activeSandboxCluster,
                        }
                      : {}),
                    ...(ownedStoredNetwork.activeSandboxRegion
                      ? {
                          activeSandboxRegion:
                            ownedStoredNetwork.activeSandboxRegion,
                        }
                      : {}),
                  }
                : {}),
            };
          }
        }
      }

      const freeAllowanceReset = await freeAllowanceResetPromise;
      const agentPayload = {
        ...(reservedGoal ? { goalGeneration: reservedGoal.generation } : {}),
        ...(resolvedTaskNetwork ? { taskNetwork: resolvedTaskNetwork } : {}),
        chatId,
        userId,
        subscription,
        organizationId,
        freeQuotaSubject,
        ...(freeAllowanceReset && { freeAllowanceReset }),
        regionalSubscriptionCountry,
        messages: messagesForPayload,
        localDesktopAttachmentsPrepared,
        // The Agent worker always hydrates todos from Convex (trigger/agent-long.ts),
        // so neither approval sessions nor tasks.trigger payloads need the client's
        // duplicate list. Keep the field's array shape for payload compatibility.
        baseTodos: [],
        sandboxPreference,
        agentPermissionMode: permissionSnapshot.mode,
        approvalSessionId,
        approvalProtocolVersion: AGENT_APPROVAL_PROTOCOL_VERSION,
        selectedModel: selectedModelOverride,
        autoReviewAssignment,
        userLocation,
        triggerRegion,
        requestRegion: requestTriggerRegion,
        requestRegionClass,
        isAutoContinue,
        isAutomaticContinuation,
        // Content-free analytics link: the run resumes a saved manual stop,
        // by the user or by the server once its computer came back.
        ...(isAutoContinue &&
          !isAutomaticContinuation &&
          requiresManualAgentResume(existingChat?.finish_reason) && {
            resumeFromFinishReason: existingChat.finish_reason,
            resumeTrigger: localAutoContinue
              ? ("automatic" as const)
              : ("manual" as const),
          }),
        ...(localAutoContinue && {
          localAutoContinueOfRunId: localAutoContinue.stoppedRunId,
          // The worker may use this connection only, never the environment's
          // latest one, which another sign-in session may have registered.
          localAutoContinueConnectionId,
        }),
        regenerate,
        limitRescue,
        // Server-derived only; the worker records early failures against it.
        ...(continuationGuardKey && { continuationGuardKey }),
        isNewChat,
        endpoint,
        analyticsRequestContext,
        genericDelegationEnabled,
        convexUrl: process.env.NEXT_PUBLIC_CONVEX_URL,
        requestTiming: {
          routeStartedAt,
          triggerRequestedAt,
        },
      };
      const triggerPayloadBytes = getAgentTriggerPayloadSizeBytes(agentPayload);
      const triggerApiMethod = approvalSessionId
        ? "sessions.start"
        : "tasks.trigger";
      const requestId = req.headers.get("x-vercel-id");
      const webRequestId =
        requestId &&
        requestId.length <= 128 &&
        /^(?:[a-z0-9-]{1,32}::)?[a-z0-9]{3,12}-\d{13}-[a-f0-9]{12,64}$/.test(
          requestId,
        )
          ? requestId
          : undefined;
      const triggerMetadata = {
        status: "queued",
        chatId,
        userId,
        subscription,
        loginRequired: false,
        endpoint,
        // Task metadata identifies its creating request. Session metadata may
        // reflect a later cached start; it does not prove that start made a run.
        ...(webRequestId ? { webRequestId } : {}),
        routeStartedAt,
        triggerRequestedAt,
        triggerPriority,
        triggerMachine,
        requestMessageCount: requestMessages.length,
        triggerPayloadMessageCount: messagesForPayload.length,
        agentPermissionMode: permissionSnapshot.mode,
        genericDelegationEnabled,
        approvalProtocolVersion: AGENT_APPROVAL_PROTOCOL_VERSION,
        ...(approvalWorkerVersion ? { approvalWorkerVersion } : {}),
        ...(approvalExternalDeploymentId
          ? { approvalExternalDeploymentId }
          : {}),
        ...(approvalSessionId ? { approvalSessionId } : {}),
        ...(autoReviewAssignment && {
          autoReviewRolloutPhase: autoReviewAssignment.phase,
        }),
      };
      const triggerOptions = {
        ...(triggerPriority > 0 ? { priority: triggerPriority } : {}),
        machine: triggerMachine,
        tags: triggerTags,
        region: triggerRegion,
        idempotencyKey: triggerIdempotencyKey,
        idempotencyKeyTTL: "6h",
        metadata: triggerMetadata,
        ...(localAutoContinueDeploymentId && {
          externalDeploymentId: localAutoContinueDeploymentId,
        }),
      };
      let triggerRequestBodyBytes: number | undefined;
      const triggerPayloadTooLargeResponse = async (
        reason: "payload_limit_exceeded" | "trigger_api_413",
        rejected: {
          payloadBytes?: number;
          requestBodyBytes: number | undefined;
          messageCount?: number;
        } = {
          payloadBytes: triggerPayloadBytes,
          requestBodyBytes: triggerRequestBodyBytes,
          messageCount: messagesForPayload.length,
        },
      ) => {
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "agent_trigger_payload_rejected",
            service: "hackerai-web",
            environment:
              process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
            endpoint,
            reason,
            http_status: 413,
            trigger_api_method: triggerApiMethod,
            trigger_payload_bytes: rejected.payloadBytes,
            trigger_request_body_bytes: rejected.requestBodyBytes,
            trigger_payload_limit_bytes:
              triggerApiMethod === "sessions.start"
                ? AGENT_SESSION_START_MAX_BODY_BYTES
                : AGENT_TRIGGER_PAYLOAD_MAX_BYTES,
            trigger_payload_message_count: rejected.messageCount,
            base_todos_count: Array.isArray(todos) ? todos.length : 0,
            local_desktop_attachments_prepared: localDesktopAttachmentsPrepared,
            agent_permission_mode: permissionSnapshot.mode,
            request_id:
              req.headers.get("x-vercel-id")?.slice(0, 128) ?? "unknown",
            user_id: userId.slice(0, 128),
            chat_id: chatId.slice(0, 128),
            organization_id: organizationId?.slice(0, 128),
          }),
        );

        await releaseReservedGoal();
        return createAgentTriggerPayloadTooLargeResponse();
      };

      const approvalTriggerConfig = {
        basePayload: agentPayload,
        machine: triggerMachine,
        tags: getAgentApprovalTriggerTags(triggerTags),
        region: triggerRegion,
        ...approvalDeploymentPin,
      };
      const approvalSessionBody = approvalSessionId
        ? {
            type: `agent-long-approval.v${AGENT_APPROVAL_PROTOCOL_VERSION}`,
            externalId: approvalSessionId,
            taskIdentifier: AGENT_TRIGGER_TASK_ID,
            tags: triggerTags,
            metadata: triggerMetadata,
            triggerConfig: approvalTriggerConfig,
          }
        : undefined;
      if (approvalSessionBody)
        triggerRequestBodyBytes =
          getAgentTriggerPayloadSizeBytes(approvalSessionBody);
      // Prepared Desktop history that cannot fit sessions.start sends only its
      // generated attachment tags, which the worker applies to the saved
      // history after matching each row's saved Desktop file parts. Only a
      // fresh user start saved the latest user message for this request, and
      // only a worker pinned to this exact app build is known to apply the
      // overlay. Every other envelope is sent unchanged, so Trigger's own 413
      // keeps its existing handled response.
      const compactDeploymentId =
        approvalSessionBody &&
        triggerRequestBodyBytes! > AGENT_SESSION_START_MAX_BODY_BYTES &&
        localDesktopAttachmentsPrepared &&
        !regenerate &&
        !isAutoContinue &&
        !isAutomaticContinuation &&
        !localAutoContinue &&
        !goalRequest &&
        !reservedGoal
          ? getAgentCompactSessionDeploymentId(approvalDeploymentPin)
          : undefined;
      const attachmentTagOverlay = compactDeploymentId
        ? buildLocalDesktopAttachmentTagOverlay({
            attachmentTags: localDesktopAttachmentTags,
            persistedMessages: messagesForPersistence,
            rawLocalPaths: requestMessages.flatMap((message) =>
              (message.parts ?? []).flatMap((part: any) =>
                typeof part?.localPath === "string" ? [part.localPath] : [],
              ),
            ),
          })
        : undefined;
      const compactSessionBody =
        approvalSessionBody && attachmentTagOverlay
          ? {
              ...approvalSessionBody,
              metadata: { ...triggerMetadata, triggerPayloadMessageCount: 0 },
              triggerConfig: {
                ...approvalTriggerConfig,
                basePayload: {
                  ...agentPayload,
                  messages: [],
                  localDesktopAttachmentTagOverlay: attachmentTagOverlay,
                },
                externalDeploymentId: compactDeploymentId,
              },
            }
          : undefined;
      let compactMeasurements:
        | {
            payloadBytes?: number;
            requestBodyBytes: number;
            messageCount?: number;
          }
        | undefined;
      if (compactSessionBody) {
        // The SDK keeps an explicit, trimmed id as is, so these serialized
        // bytes are the bytes on the wire. Check the pin survived
        // serialization rather than trusting the object.
        const serialized = JSON.stringify(compactSessionBody);
        const wire = JSON.parse(serialized);
        const wirePayload = wire.triggerConfig?.basePayload;
        compactMeasurements = {
          requestBodyBytes: Buffer.byteLength(serialized, "utf8"),
          payloadBytes:
            wirePayload === undefined
              ? undefined
              : getAgentTriggerPayloadSizeBytes(wirePayload),
          messageCount: Array.isArray(wirePayload?.messages)
            ? wirePayload.messages.length
            : undefined,
        };
        if (
          compactMeasurements.requestBodyBytes >
            AGENT_SESSION_START_MAX_BODY_BYTES ||
          wire.triggerConfig?.externalDeploymentId !== compactDeploymentId ||
          "lockToVersion" in wire.triggerConfig ||
          compactMeasurements.messageCount !== 0
        )
          return triggerPayloadTooLargeResponse(
            "payload_limit_exceeded",
            compactMeasurements,
          );
      }
      const sessionStartBody = compactSessionBody ?? approvalSessionBody;
      if (
        isAgentTriggerRequestSizeTooLarge({
          payloadBytes: triggerPayloadBytes,
          requestBodyBytes:
            compactMeasurements?.requestBodyBytes ?? triggerRequestBodyBytes,
        })
      ) {
        return triggerPayloadTooLargeResponse("payload_limit_exceeded");
      }

      // The last ordinary owner read runs before dispatch, so its failure or
      // timeout cannot leave a started run behind. Goal starts are fenced by
      // their generation at association instead.
      let previousOwner: AgentRunPreviousOwner | undefined;
      if (!reservedGoal) {
        stage = "read_previous_owner";
        const ownerChat = await withAgentConvexScope(
          "startPreviousOwnerRead",
          (convex) => getChatById({ id: chatId }, convex),
        );
        if (!ownerChat || ownerChat.deletion_started_at !== undefined)
          throw new ChatSDKError(
            "not_found:chat",
            "The chat was deleted before the Agent run could start.",
          );
        if (ownerChat.user_id !== userId) {
          guardBoundary = "chat_owner_gate";
          throw new ChatSDKError("forbidden:chat");
        }
        previousOwner = {
          runId: ownerChat.active_trigger_run_id ?? null,
          approvalSessionId: ownerChat.active_agent_approval_session_id ?? null,
        };
      }

      let runId: string;
      try {
        stage = triggerApiMethod;
        if (sessionStartBody) {
          const session = await sessions.start(sessionStartBody);
          runId = session.runId;
        } else {
          const handle = await tasks.trigger<typeof agentLongTask>(
            AGENT_TRIGGER_TASK_ID,
            agentPayload,
            triggerOptions,
          );
          runId = handle.id;
        }
      } catch (error) {
        if (isTriggerRequestBodyTooLargeError(error)) {
          return triggerPayloadTooLargeResponse(
            "trigger_api_413",
            compactMeasurements,
          );
        }
        throw error;
      }

      const triggerCompletedAt = Date.now();
      diagnosticContext.runId = runId;
      stage = "create_tokens_and_associate_run";

      // Claim ownership only after tokens are available, then settle the exact
      // displaced owner. Concurrent admissions cannot overwrite a newer claim.
      const { publicAccessToken, approvalSessionPublicAccessToken } =
        await finalizeStartedAgentRun({
          expectedRunId: existingChat?.active_trigger_run_id ?? null,
          chatId,
          userId,
          runId,
          approvalSessionId,
          goal: reservedGoal,
          previousOwner,
          onFinalizationStep: (step) => {
            runFinalizationStep = step;
          },
        }).finally(() => {
          // Only an in-flight finalizer await is named; goal release and error
          // handling after it are not finalization steps.
          runFinalizationStep = undefined;
        });
      // The associated worker owns this generation, even if response creation fails.
      reservedGoal = undefined;
      captureAgentRunAdmitted({
        runId,
        userId,
        subscription,
        isAutoContinue: isAutoContinue === true,
      });

      console.info(`[${endpoint}] started trigger run`, {
        chatId,
        runId,
        routeDurationMs: Date.now() - routeStartedAt,
        triggerDurationMs: triggerCompletedAt - triggerRequestedAt,
        triggerPayloadMessageCount: compactSessionBody
          ? 0
          : messagesForPayload.length,
        persistedMessageCount: messagesForPersistence.length,
        localDesktopAttachmentsPrepared,
        agentPermissionMode,
      });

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
      // The dispatched worker may already own this generation; failing its
      // dispatch would fence out the run the chat can still reconnect to.
      if (isAgentRunAssociationUnconfirmed(error)) reservedGoal = undefined;
      await releaseReservedGoal();
      return handleAgentRouteError({
        error,
        endpoint,
        action: "start",
        fallbackMessage: "Failed to start agent run",
        context: {
          ...diagnosticContext,
          stage,
          initialPersistenceStep,
          guardBoundary,
          freeSandboxPreference,
          goalReconciliationStep,
        },
      });
    } finally {
      clearInterval(slowRequestInterval);
    }
  });
