import { ConvexError } from "convex/values";
import { NextResponse } from "next/server";

import {
  ChatSDKError,
  ERROR_TYPES,
  ERROR_SURFACES,
  getMessageByErrorCode,
} from "@/lib/errors";
import {
  AGENT_API_ENDPOINT,
  LEGACY_AGENT_API_ENDPOINT,
  type AgentApiEndpoint,
} from "@/lib/api/agent-endpoints";
import type { InitialChatPersistenceStep } from "@/lib/db/actions";
import {
  classifyGoalReconciliationFailure,
  GOAL_RECONCILIATION_STEPS,
  type GoalReconciliationStep,
} from "@/lib/goals/reconciliation-diagnostics";
import { selectedComputerFailureDiagnostics } from "@/lib/sandbox/selected-computer-diagnostics";

const MAX_ERROR_FIELD_LENGTH = 1000;
const MAX_STACK_FIELD_LENGTH = 2000;

// These stages belong to the start/status callers, not arbitrary request data.
const AGENT_START_STAGES = [
  "parse_request",
  "authenticate",
  "access_gates",
  "workspace_routing",
  "load_chat_and_preferences",
  "reconcile_goal",
  "resolve_execution_context",
  "prepare_desktop_attachments",
  "persist_user_message",
  "create_idempotency_key",
  "read_previous_owner",
  "sessions.start",
  "tasks.trigger",
  "create_tokens_and_associate_run",
] as const;

const SERVICE_UNAVAILABLE_STAGES = [
  ...AGENT_START_STAGES,
  "read_request",
  "get_chat",
  "retrieve_trigger_run",
  "recover_crashed_trigger_run",
  "clear_uninitialized_terminal_trigger_run",
  "clear_terminal_trigger_run",
  "clear_missing_trigger_run",
] as const;

/** Existing Agent start callsites that may deny a request; not policy reasons. */
const AGENT_START_GUARD_BOUNDARIES = [
  "account_access_gate",
  "terms_acceptance_gate",
  "regional_subscription_gate",
  "free_agent_sandbox_gate",
  "persistent_goal_request_gate",
  "chat_owner_gate",
] as const;
export type AgentStartGuardBoundary =
  (typeof AGENT_START_GUARD_BOUNDARIES)[number];

/** The parsed choices free_agent_sandbox_gate denies; not what a client sent. */
const FREE_SANDBOX_PREFERENCES = ["e2b", "unset", "empty"] as const;
export type FreeSandboxPreference = (typeof FREE_SANDBOX_PREFERENCES)[number];

type AgentRouteErrorContext = {
  requestId?: string;
  userId?: string;
  chatId?: string;
  runId?: string;
  approvalSessionId?: string;
  stage?: string;
  initialPersistenceStep?: InitialChatPersistenceStep;
  guardBoundary?: AgentStartGuardBoundary;
  freeSandboxPreference?: FreeSandboxPreference;
  goalReconciliationStep?: GoalReconciliationStep;
};

const getRequestIdKind = (requestId: unknown) =>
  typeof requestId !== "string" || requestId.length > 256
    ? "unavailable"
    : /^(?:[a-z]{3}[0-9]::){0,3}[a-z0-9]{3,16}-[0-9]{10,17}-[a-f0-9]{8,64}$/.test(
          requestId,
        )
      ? "vercel"
      : /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)
        ? "uuid"
        : "unavailable";

const getTypedErrorCode = (error: ChatSDKError) => {
  const type = Object.getOwnPropertyDescriptor(error, "type")?.value;
  const surface = Object.getOwnPropertyDescriptor(error, "surface")?.value;
  return ERROR_TYPES.some((value) => value === type) &&
    ERROR_SURFACES.some((value) => value === surface)
    ? `${type}:${surface}`
    : "unrecognized";
};

// The marker records which existing callsite was active, never why it denied.
const getGuardBoundary = (context: AgentRouteErrorContext) => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(
      context,
      "guardBoundary",
    );
    if (
      !descriptor ||
      ("value" in descriptor && descriptor.value === undefined)
    )
      return "other";
    return "value" in descriptor &&
      AGENT_START_GUARD_BOUNDARIES.some((value) => value === descriptor.value)
      ? (descriptor.value as AgentStartGuardBoundary)
      : "unreadable";
  } catch {
    return "unreadable";
  }
};

const getFreeSandboxPreference = (context: AgentRouteErrorContext) => {
  try {
    const value = Object.getOwnPropertyDescriptor(
      context,
      "freeSandboxPreference",
    )?.value;
    return FREE_SANDBOX_PREFERENCES.find((known) => known === value);
  } catch {
    // An unreadable marker is omitted without losing the receipt.
    return undefined;
  }
};

/** Finite reconcile_goal attribution for a failed Agent start; never error contents. */
const getGoalReconciliationFields = (
  error: unknown,
  context: AgentRouteErrorContext,
) => {
  let step: GoalReconciliationStep | "unknown" = "unknown";
  try {
    const value = Object.getOwnPropertyDescriptor(
      context,
      "goalReconciliationStep",
    )?.value;
    if (GOAL_RECONCILIATION_STEPS.some((known) => known === value))
      step = value;
  } catch {
    // An unreadable marker stays unknown rather than guessing a step.
  }
  const { failureKind, convexRequestId } =
    classifyGoalReconciliationFailure(error);
  return {
    goal_reconciliation_diagnostic_version: 1,
    goal_reconciliation_step: step,
    goal_reconciliation_failure_kind: failureKind,
    goal_reconciliation_convex_request_id: convexRequestId,
  };
};

/** A receipt for this returned 403, not proof the denial was legitimate. */
const logAgentStartForbidden = (
  error: ChatSDKError,
  endpoint: AgentApiEndpoint,
  context: AgentRouteErrorContext,
) => {
  const stage = Object.getOwnPropertyDescriptor(context, "stage")?.value;
  const requestId = Object.getOwnPropertyDescriptor(
    context,
    "requestId",
  )?.value;
  const requestIdKind = getRequestIdKind(requestId);
  const build = process.env.VERCEL_GIT_COMMIT_SHA;
  const guardBoundary = getGuardBoundary(context);
  const freeSandboxPreference =
    guardBoundary === "free_agent_sandbox_gate"
      ? getFreeSandboxPreference(context)
      : undefined;
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: "agent_start_forbidden_context",
      service: "hackerai-web",
      agent_start_forbidden_diagnostic_version: 1,
      http_status: 403,
      endpoint,
      action: "start",
      stage: AGENT_START_STAGES.some((value) => value === stage)
        ? stage
        : "unknown",
      guard_boundary: guardBoundary,
      ...(freeSandboxPreference
        ? { free_sandbox_preference_v1: freeSandboxPreference }
        : {}),
      error_code: getTypedErrorCode(error),
      request_id_kind: requestIdKind,
      ...(requestIdKind !== "unavailable" ? { request_id: requestId } : {}),
      ...(typeof build === "string" && /^[a-f0-9]{40}$/i.test(build)
        ? { web_build_commit: build.toLowerCase() }
        : {}),
    }),
  );
};

/** Trigger 4.9.10's exact JSON error for a sessions.start on a closed externalId. */
const TRIGGER_CLOSED_SESSION_MESSAGE =
  "Session is closed; use a different externalId to create a new session";
const AGENT_START_CLOSED_SESSION_CAUSE =
  "This Agent request has already ended. Reload the chat to see its latest state.";

/**
 * Only the definitive upstream closed-session rejection, read from own data
 * properties. Trigger rejects it before creating a run; other 409s stay 500.
 */
const isAgentStartClosedSessionRejection = (
  error: unknown,
  endpoint: AgentApiEndpoint,
  action: string,
  context: AgentRouteErrorContext,
) => {
  try {
    if (
      action !== "start" ||
      (endpoint !== AGENT_API_ENDPOINT &&
        endpoint !== LEGACY_AGENT_API_ENDPOINT) ||
      !(error instanceof Error) ||
      Object.getOwnPropertyDescriptor(context, "stage")?.value !==
        "sessions.start"
    )
      return false;
    const own = (key: string) =>
      Object.getOwnPropertyDescriptor(error, key)?.value;
    return (
      own("name") === "TriggerApiError" &&
      own("status") === 409 &&
      own("message") === TRIGGER_CLOSED_SESSION_MESSAGE
    );
  } catch {
    return false;
  }
};

/** A receipt for this returned 409; never the raw error, body or identifiers. */
const logAgentStartClosedSession = (
  endpoint: AgentApiEndpoint,
  context: AgentRouteErrorContext,
) => {
  try {
    const requestId = Object.getOwnPropertyDescriptor(
      context,
      "requestId",
    )?.value;
    const requestIdKind = getRequestIdKind(requestId);
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "warn",
        event: "agent_start_session_closed",
        service: "hackerai-web",
        agent_start_session_closed_diagnostic_version: 1,
        http_status: 409,
        endpoint,
        action: "start",
        stage: "sessions.start",
        request_id_kind: requestIdKind,
        ...(requestIdKind !== "unavailable" ? { request_id: requestId } : {}),
      }),
    );
  } catch {
    // Optional diagnostics must not change the returned 409.
  }
};

const truncate = (value: string, maxLength: number): string =>
  value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;

const getErrorStringField = (
  error: unknown,
  key: string,
): string | undefined => {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
};

const getErrorNumberField = (
  error: unknown,
  key: string,
): number | undefined => {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
};

const serializeRouteError = (error: unknown) => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : (() => {
            try {
              return JSON.stringify(error);
            } catch {
              return String(error);
            }
          })();

  return {
    error_name: error instanceof Error ? error.name : typeof error,
    error_message: truncate(message, MAX_ERROR_FIELD_LENGTH),
    error_status:
      getErrorNumberField(error, "status") ??
      getErrorNumberField(error, "statusCode"),
    error_code: getErrorStringField(error, "code"),
    error_stack:
      error instanceof Error && error.stack
        ? truncate(error.stack, MAX_STACK_FIELD_LENGTH)
        : undefined,
  };
};

export const unavailableAgentChat = () =>
  new ChatSDKError(
    "not_found:chat",
    "This chat is unavailable. Start a new chat to continue.",
  );

/** Preserve typed responses; optional receipts must never change delivery. */
export function handleAgentRouteError({
  error,
  endpoint,
  action,
  fallbackMessage,
  context = {},
}: {
  error: unknown;
  endpoint: AgentApiEndpoint;
  action: "start" | "resume" | "cancel" | "status" | "approve" | "reply";
  fallbackMessage: string;
  context?: AgentRouteErrorContext;
}) {
  if (error instanceof ChatSDKError) {
    const response = error.toResponse();
    try {
      if (
        (action === "start" || action === "status") &&
        (endpoint === AGENT_API_ENDPOINT ||
          endpoint === LEGACY_AGENT_API_ENDPOINT) &&
        response.status === 503
      ) {
        const stage = Object.getOwnPropertyDescriptor(context, "stage")?.value;
        const requestId = Object.getOwnPropertyDescriptor(
          context,
          "requestId",
        )?.value;
        const requestIdKind = getRequestIdKind(requestId);
        // A receipt for this returned response, not proof of provider cause,
        // request execution elsewhere, persistence or customer recovery.
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "agent_route_service_unavailable",
            service: "hackerai-web",
            agent_route_error_diagnostic_version: 1,
            http_status: 503,
            endpoint,
            action,
            stage: SERVICE_UNAVAILABLE_STAGES.some((value) => value === stage)
              ? stage
              : "unknown",
            error_code: getTypedErrorCode(error),
            request_id_kind: requestIdKind,
            ...(requestIdKind !== "unavailable"
              ? { request_id: requestId }
              : {}),
            // Only this process's exact selected-computer failure has a tuple;
            // copied or client-supplied metadata cannot create these fields.
            ...selectedComputerFailureDiagnostics(error),
          }),
        );
      } else if (
        action === "start" &&
        (endpoint === AGENT_API_ENDPOINT ||
          endpoint === LEGACY_AGENT_API_ENDPOINT) &&
        response.status === 403
      ) {
        logAgentStartForbidden(error, endpoint, context);
      }
    } catch {
      // Optional diagnostics must preserve the exact original response.
    }
    return response;
  }

  if (isAgentStartClosedSessionRejection(error, endpoint, action, context)) {
    logAgentStartClosedSession(endpoint, context);
    return NextResponse.json(
      {
        code: "bad_request:api",
        message: getMessageByErrorCode("bad_request:api"),
        cause: AGENT_START_CLOSED_SESSION_CAUSE,
      },
      { status: 409 },
    );
  }

  const goalFields =
    action === "start" &&
    (endpoint === AGENT_API_ENDPOINT ||
      endpoint === LEGACY_AGENT_API_ENDPOINT) &&
    context.stage === "reconcile_goal"
      ? getGoalReconciliationFields(error, context)
      : undefined;

  // The chat can disappear between the ownership check and the first
  // goal read. Never infer deletion or apply this to later settlement errors.
  if (
    goalFields?.goal_reconciliation_step === "get_goal" &&
    goalFields.goal_reconciliation_failure_kind === "goal_chat_unavailable" &&
    error instanceof ConvexError
  ) {
    try {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "agent_start_goal_chat_unavailable",
          service: "hackerai-web",
          endpoint,
          action,
          stage: context.stage,
          ...goalFields,
        }),
      );
    } catch {
      // The rejected start must still return its 404.
    }
    return unavailableAgentChat().toResponse();
  }

  const logSuffix =
    action === "start" ? "failed to trigger task" : `${action} failed`;
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "agent_route_failed",
      service: "hackerai-web",
      environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
      endpoint,
      action,
      log_message: `[${endpoint}] ${logSuffix}`,
      request_id: context.requestId,
      user_id: context.userId,
      chat_id: context.chatId,
      trigger_run_id: context.runId,
      approval_session_id: context.approvalSessionId,
      stage: context.stage,
      ...(context.stage === "persist_user_message" &&
      context.initialPersistenceStep
        ? { initial_persistence_step: context.initialPersistenceStep }
        : {}),
      ...goalFields,
      ...serializeRouteError(error),
    }),
  );
  return NextResponse.json(
    {
      code: "bad_request:api",
      message: "Something went wrong. Please try again later.",
      cause: fallbackMessage,
    },
    { status: 500 },
  );
}
