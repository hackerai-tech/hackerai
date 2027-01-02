import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { accessLocalWorkspaceFiles } from "@/lib/sandbox/local-workspace-files";
import { isEnvironmentPreference } from "@/lib/sandbox/environment";
import { resolveProjectExecutionContext } from "@/lib/chat/project-context";
import { NextRequest, NextResponse } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  assertUserCanMakeCostIncurringRequest,
  assertUserCanAccessChatHistory,
} from "@/lib/suspensions";
import { getChatById } from "@/lib/db/actions";
import { ChatSDKError, ERROR_SURFACES, ERROR_TYPES } from "@/lib/errors";
import { getExecutionRegionForVercelRequest } from "@/lib/api/trigger-region";
import { CloudWorkspaceUnavailableError } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import {
  getAttachmentCommandPublishUncertainty,
  getAttachmentDownloadFailureContext,
} from "@/lib/ai/tools/utils/attachment-download-diagnostics";
import {
  isLocalCommandDispatchError,
  isLocalCommandRelayUnsubscribedError,
} from "@/lib/ai/tools/utils/local-sandbox-errors";
import {
  PUBLISH_UNCERTAIN_STAGES,
  type ReceiverCleanupReason,
} from "@/lib/centrifugo/receiver-diagnostics";
import { getE2BConnectConflictMessageSignal } from "@/lib/ai/tools/utils/e2b-errors";
import { checkpointCloudErrorContext } from "@/lib/ai/tools/utils/persistence-failure";
import { E2B_TIMEOUT_ORIGINS } from "@/lib/ai/tools/utils/e2b-timeout-origin";
import { accessCloudWorkspaceFiles } from "@/lib/sandbox/cloud-workspace-files";
import {
  RECOVERY_WORKSPACE_PHASES,
  WORKSPACE_ACCESS_STEPS,
  workspaceRequest,
  WorkspaceFileError,
  type WorkspaceAccessProgress,
  type WorkspaceRequest,
} from "@/lib/sandbox/workspace-files";

export const maxDuration = 60;
const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers });

function encodeRfc5987Value(value: string): string {
  const wellFormed = Buffer.from(value, "utf8").toString("utf8");
  return encodeURIComponent(wellFormed).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Build an ASCII-safe RFC 5987 Content-Disposition header so Unicode filenames never fail Response construction. */
function buildAttachmentContentDisposition(rawFilename: string): string {
  const cleaned =
    Array.from(rawFilename, (char) => {
      const code = char.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? "_" : char;
    })
      .join("")
      .trim() || "download";
  const asciiFallback =
    Array.from(cleaned, (char) => {
      const code = char.charCodeAt(0);
      return code < 0x20 || code > 0x7e || char === '"' || char === "\\"
        ? "_"
        : char;
    })
      .join("")
      .trim() || "download";
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987Value(cleaned)}`;
}

type Stage =
  | "request"
  | "auth"
  | "history_access"
  | "chat"
  | "cost_gate"
  | "rate_limit"
  | "environment"
  | "project"
  | "workspace";

/** Carries a fixed diagnostic reason; responses still use only code/status. */
class AuthorizationRejection extends WorkspaceFileError {
  constructor(
    code: string,
    status: number,
    readonly reason: string,
  ) {
    super(code, status);
  }
}

async function authorize(
  req: NextRequest,
  chatId: string,
  progress: { stage: Stage } = { stage: "auth" },
  historyAccess?: Parameters<typeof assertUserCanAccessChatHistory>[1],
  options: { requireSubscription?: boolean } = {},
) {
  progress.stage = "auth";
  let session: { userId: string; subscription?: string };
  try {
    session =
      options.requireSubscription === false
        ? await getUserIDAndPro(req, undefined, undefined, {
            skipEntitlements: true,
          })
        : await getUserIDAndPro(req);
  } catch {
    throw new AuthorizationRejection("unauthorized", 401, "unauthenticated");
  }
  progress.stage = "history_access";
  await assertUserCanAccessChatHistory(session.userId, historyAccess);
  progress.stage = "chat";
  const chat = await getChatById({ id: chatId });
  if (!chat || chat.user_id !== session.userId || chat.deletion_started_at)
    throw new AuthorizationRejection(
      "not_found",
      404,
      !chat
        ? "chat_missing"
        : chat.user_id !== session.userId
          ? "chat_not_owned"
          : "chat_deleting",
    );
  return { ...session, chat };
}

// Closed vocabularies only: a rejection log must never carry request values,
// unrecognized property names, identifiers, paths, or provider error text.
const SCHEMA_FIELDS = new Set(Object.keys(workspaceRequest.shape));
const SCHEMA_ISSUE_CODES = new Set([
  "invalid_type",
  "too_big",
  "too_small",
  "invalid_format",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "invalid_value",
  "custom",
]);
const WORKSPACE_ERROR_CODES = new Set([
  "workspace_unavailable",
  "select_environment",
  "workspace_changed",
  "local_reader_unavailable",
  "desktop_stop_unconfirmed",
  "not_found",
  "invalid_request",
  "unreadable_path",
  "file_too_large",
  "file_changed",
  "directory_too_large",
  "invalid_path",
  "not_file",
]);
const ERROR_NAMES = new Set([
  "TypeError",
  "SyntaxError",
  "RangeError",
  "ZodError",
  "AbortError",
  "TimeoutError",
]);

type Diagnostics = Record<string, string | number | boolean>;
type Rejection = { reason: string } & Diagnostics;
type WorkspaceAccess = WorkspaceAccessProgress & { reader: "local" | "cloud" };
const ACCESS_STEPS = new Set<string>(WORKSPACE_ACCESS_STEPS);
const RECEIVER_REASONS = new Set<ReceiverCleanupReason>([
  "terminal_ack_published",
  "legacy_terminal",
  "canceled",
  "cancel_failed",
  "deadline",
  "output_unavailable",
  "unsequenced_error",
  "sequence_gap",
  "recovery_incomplete",
  "subscription_error",
  "unsubscribed",
  "presence_missing",
  "dispatch_failed",
  "disconnected",
  "client_error",
]);

/** Project only known transport facts from the exact rejection. Do not copy
 * error text, causes, commands, or connection IDs into the warning. */
function describeLocalReaderDispatch(error: unknown): Diagnostics {
  try {
    const dispatch = isLocalCommandDispatchError(error);
    if (!dispatch && !isLocalCommandRelayUnsubscribedError(error)) return {};
    // Set only by the command receiver that selected this exact rejection.
    const context = getAttachmentDownloadFailureContext(error);
    const reason = context?.attachment_command_receiver_reason;
    const receiver =
      context?.attachment_command_receiver_version === 1 &&
      reason &&
      RECEIVER_REASONS.has(reason) &&
      typeof context.attachment_command_receiver_publish_completed === "boolean"
        ? {
            reader_receiver_reason: reason,
            reader_publish_completed:
              context.attachment_command_receiver_publish_completed,
          }
        : undefined;
    // The receiver accepted a message for this command before its deadline.
    // Readiness signals, incomplete fragments and unrecovered sequence gaps do
    // not count, so false does not prove that the host sent nothing.
    const firstMessageObserved =
      dispatch && receiver && reason === "deadline"
        ? context?.attachment_command_receiver_first_message_observed
        : undefined;
    const publicationStarted = dispatch
      ? error.dispatched
      : receiver && context?.attachment_command_receiver_publication_started;
    return {
      reader_failure: dispatch ? "dispatch_error" : "relay_unsubscribed",
      ...(typeof publicationStarted === "boolean"
        ? { reader_publication_started: publicationStarted }
        : {}),
      ...receiver,
      ...(typeof firstMessageObserved === "boolean"
        ? { reader_first_message_observed: firstMessageObserved }
        : {}),
      ...(dispatch &&
      publicationStarted === true &&
      reason === "deadline" &&
      receiver?.reader_publish_completed === false
        ? describeReaderPublishUncertainty(error)
        : {}),
    };
  } catch {
    // Optional detail must not drop the existing rejection fields.
    return {};
  }
}

/** Only the exact publish attempt. A missing readiness reply after an
 * accepted publish can also leave reader_publish_completed false. */
function describeReaderPublishUncertainty(error: unknown): Diagnostics {
  const uncertainty = getAttachmentCommandPublishUncertainty(error);
  if (!uncertainty) return {};
  const stage = Object.getOwnPropertyDescriptor(
    uncertainty,
    "dispatch_uncertain_stage_v1",
  )?.value;
  if (!PUBLISH_UNCERTAIN_STAGES.includes(stage)) return {};
  const fields: Diagnostics = { reader_publish_uncertain_stage_v1: stage };
  if (stage === "http_5xx") {
    const status = Object.getOwnPropertyDescriptor(
      uncertainty,
      "dispatch_uncertain_http_status_v1",
    )?.value;
    if (Number.isInteger(status) && status >= 500 && status <= 599)
      fields.reader_publish_uncertain_http_status_v1 = status;
  }
  return fields;
}

const TARGET_FINGERPRINT = /^[a-f0-9]{64}$/;

/** Hash of the validated, fenced sandbox the adapter passed to connect. A
 * reader failure or unexpected value drops only this field. */
function describeCloudTarget(
  field: "connect_target_fingerprint" | "cloud_reader_target_fingerprint_v1",
  read: () => string | null | undefined,
): Diagnostics {
  try {
    const fingerprint = read();
    return typeof fingerprint === "string" &&
      TARGET_FINGERPRINT.test(fingerprint)
      ? { [field]: fingerprint }
      : {};
  } catch {
    return {};
  }
}

/** Closed SDK/transport labels for an unexpected Cloud resume connect
 * rejection. The status is the error's reported statusCode, not an observed
 * response; the conflict signal exists only for an SDK 409. Only an SDK 409
 * guest-agent conflict includes a fingerprint for correlation with Agent connects. */
function describeCloudConnect(
  error: unknown,
  access: WorkspaceAccess,
): Diagnostics {
  try {
    const context = checkpointCloudErrorContext(error);
    const conflict = getE2BConnectConflictMessageSignal(error);
    return {
      connect_error_kind: context.cloud_error_kind,
      connect_reported_status: context.cloud_http_status,
      ...(context.cloud_type_error_signal === undefined
        ? {}
        : {
            connect_type_error_signal: context.cloud_type_error_signal,
            ...(context.cloud_transport_code === undefined
              ? {}
              : { connect_transport_code: context.cloud_transport_code }),
          }),
      ...(conflict ? { connect_conflict_message_signal: conflict } : {}),
      ...(conflict === "guest_agent_unresponsive"
        ? describeCloudTarget("connect_target_fingerprint", () =>
            access.connectTargetFingerprint?.(),
          )
        : {}),
    };
  } catch {
    // Optional detail must not drop the existing rejection fields.
    return {};
  }
}

const READER_SDK_PHASES = new Set<string>(["start", "wait"]);
const TIMEOUT_ORIGINS = new Set<string>(E2B_TIMEOUT_ORIGINS);

/** Which pinned-SDK call (start or wait) rejected an unexpected Cloud list or
 * resume reader run with this exact SDK TimeoutError, and its closed origin
 * hint. Any other rejection, or an unreadable record, omits both fields. */
function describeCloudReaderTimeout(
  error: unknown,
  access: WorkspaceAccess,
): Diagnostics {
  try {
    const timeout = access.cloudReaderTimeout?.(error);
    if (!timeout) return {};
    const { phase, timeoutOrigin } = timeout;
    return READER_SDK_PHASES.has(phase) && TIMEOUT_ORIGINS.has(timeoutOrigin)
      ? {
          cloud_reader_sdk_phase_v1: phase,
          cloud_reader_timeout_origin_v1: timeoutOrigin,
          // Correlate repeated start cancellations without treating them as
          // proof of a missing workspace or a command that never ran.
          ...(phase === "start" && timeoutOrigin === "rpc_canceled"
            ? describeCloudTarget("cloud_reader_target_fingerprint_v1", () =>
                timeout.targetFingerprint(),
              )
            : {}),
        }
      : {};
  } catch {
    // Optional detail must not drop the existing rejection fields.
    return {};
  }
}

function logRejection(
  status: number,
  action: string | undefined,
  details: Rejection | (() => Rejection),
) {
  try {
    const fields = typeof details === "function" ? details() : details;
    console.warn(
      JSON.stringify({
        ...fields,
        event: "workspace_files_request_rejected",
        status,
        action,
      }),
    );
  } catch {
    // Diagnostics must preserve the original failure response.
  }
}

/** Snapshot a pending POST before the platform deadline. Vercel provides
 * the request metadata for correlation. A streamed body after the handler
 * returns or an event loop stalled past the deadline is outside this scope. */
const PENDING_WARNING_MS = 45_000;

function logPending(
  stage: Stage,
  action: WorkspaceRequest["action"] | undefined,
  access: WorkspaceAccess | undefined,
) {
  try {
    console.warn(
      JSON.stringify({
        event: "workspace_files_request_pending",
        diagnostic_version: 1,
        stage,
        action,
        ...(stage === "workspace" && access
          ? {
              reader: access.reader,
              ...(access.step && ACCESS_STEPS.has(access.step)
                ? { step: access.step }
                : {}),
            }
          : {}),
      }),
    );
  } catch {
    // A timer callback must never throw or affect the pending request.
  }
}

function knownAction(body: unknown) {
  const action = workspaceRequest.shape.action.safeParse(
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>).action
      : undefined,
  );
  return action.success ? action.data : undefined;
}

function describeSchemaFailure(
  issues: readonly { code: string; path: PropertyKey[] }[],
): Rejection {
  const [issue] = issues;
  const field = issue?.path[0];
  return {
    reason: "invalid_schema",
    issue_count: issues.length,
    ...(typeof field === "string" && SCHEMA_FIELDS.has(field) ? { field } : {}),
    ...(issue && SCHEMA_ISSUE_CODES.has(issue.code)
      ? { issue_code: issue.code }
      : {}),
  };
}

function describeFailure(
  error: unknown,
  stage: Stage,
  // List and Cloud resume pass fixed access labels for unexpected failures.
  access?: WorkspaceAccess,
  action?: string,
): Rejection {
  if (error instanceof AuthorizationRejection)
    return { reason: error.reason, stage };
  if (error instanceof ChatSDKError) {
    const reason =
      stage === "history_access" && error.type === "forbidden"
        ? "history_access_denied"
        : stage === "cost_gate" && error.type === "forbidden"
          ? "cost_suspended"
          : stage === "project"
            ? "project_unavailable"
            : "request_denied";
    return {
      reason,
      stage,
      error_type: ERROR_TYPES.includes(error.type) ? error.type : "other",
      error_surface: ERROR_SURFACES.includes(error.surface)
        ? error.surface
        : "other",
    };
  }
  if (error instanceof WorkspaceFileError)
    return {
      // Allow-listed by filesystemListDiagnostics (reader list not_found/
      // unreadable_path) or a local list reader's closed delivered-exit label;
      // never auth or sandbox lookup failures, and never in the response.
      ...error.diagnostics,
      reason: "workspace_file_error",
      stage,
      error_code: WORKSPACE_ERROR_CODES.has(error.code) ? error.code : "other",
    };
  if (error instanceof CloudWorkspaceUnavailableError)
    return {
      reason: "recovery_required",
      stage,
      recovery_reason:
        CloudWorkspaceUnavailableError.getCleanupClaimFailureReason(error),
      // Cloud list/resume only: the access step, and the validated persisted
      // phase when the adapter refused before the availability fence.
      ...(stage === "workspace" && access?.reader === "cloud"
        ? {
            ...(access.step && ACCESS_STEPS.has(access.step)
              ? { failed_step: access.step }
              : {}),
            ...(access.step === "lookup" &&
            access.recoveryWorkspacePhase &&
            RECOVERY_WORKSPACE_PHASES.includes(access.recoveryWorkspacePhase)
              ? { recovery_workspace_phase: access.recoveryWorkspacePhase }
              : {}),
          }
        : {}),
    };
  return {
    reason: "unexpected_error",
    stage,
    error_name:
      error instanceof Error && ERROR_NAMES.has(error.name)
        ? error.name
        : "other",
    ...(stage === "workspace" && access
      ? {
          reader: access.reader,
          ...(access.step && ACCESS_STEPS.has(access.step)
            ? { failed_step: access.step }
            : {}),
          ...(access.reader === "local" && access.step === "run_reader"
            ? describeLocalReaderDispatch(error)
            : {}),
          ...(access.reader === "cloud" &&
          access.step === "connect" &&
          action === "resume"
            ? describeCloudConnect(error, access)
            : {}),
          ...(access.reader === "cloud" &&
          access.step === "run_reader" &&
          (action === "list" || action === "resume")
            ? describeCloudReaderTimeout(error, access)
            : {}),
        }
      : {}),
  };
}

function relayDisconnectedResponse(error: unknown) {
  try {
    if (!isLocalCommandRelayUnsubscribedError(error)) return undefined;
    const sandboxId = workspaceRequest.shape.sandboxId.safeParse(
      error.connectionId,
    );
    return json(
      {
        error: "environment_disconnected",
        ...(sandboxId.success && sandboxId.data
          ? { sandboxId: sandboxId.data }
          : {}),
      },
      503,
    );
  } catch {
    // An uninspectable rejection keeps the generic unavailable response.
    return undefined;
  }
}

function failure(error: unknown) {
  if (error instanceof ChatSDKError)
    return json({ error: error.type }, error.statusCode);
  if (error instanceof WorkspaceFileError)
    return json({ error: error.code }, error.status);
  if (error instanceof CloudWorkspaceUnavailableError)
    return json({ error: "recovery_required" }, 409);
  // Provider exceptions can contain request URLs and user paths. Never return or log them.
  return json({ error: "workspace_unavailable" }, 503);
}

export async function GET(req: NextRequest) {
  try {
    const chatId = req.nextUrl.searchParams.get("chatId");
    if (!chatId || chatId.length > 128) return json({ enabled: false }, 400);
    // Read-only capability probe: it may retry one transport failure or plain
    // HTTP 503 of the history read. POST keeps the single read before any
    // sandbox access.
    await authorize(
      req,
      chatId,
      undefined,
      {
        retryNetworkFailure: true,
        retryServiceUnavailable: true,
        signal: req.signal,
      },
      { requireSubscription: false },
    );
    return json({ enabled: true });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(req: NextRequest) {
  let action: WorkspaceRequest["action"] | undefined;
  const progress: { stage: Stage } = { stage: "request" };
  let access: WorkspaceAccess | undefined;
  const reject = (error: string, status: number, fields: Rejection) => {
    logRejection(status, action, fields);
    return json({ error }, status);
  };
  // One-shot and request-local; reads the progress current when it fires.
  const pending = setTimeout(
    () => logPending(progress.stage, action, access),
    PENDING_WARNING_MS,
  );
  try {
    // Cookie-authenticated actions are same-origin, including explicit resume.
    const origin = req.headers.get("origin");
    if (origin && origin !== req.nextUrl.origin)
      return reject("forbidden", 403, { reason: "origin_mismatch" });
    const text = await req.text();
    if (text.length > 8192)
      return reject("invalid_request", 400, { reason: "body_too_large" });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return reject("invalid_request", 400, { reason: "malformed_json" });
    }
    const parsed = workspaceRequest.safeParse(body);
    if (!parsed.success) {
      action = knownAction(body);
      return reject(
        "invalid_request",
        400,
        describeSchemaFailure(parsed.error.issues),
      );
    }
    const input = parsed.data;
    action = input.action;
    const auth = await authorize(req, input.chatId, progress);
    const userId = auth.userId;
    const preference = input.environment ?? auth.chat.sandbox_type ?? "e2b";
    const local = preference !== "e2b" && preference !== "cloud";
    if (!local && auth.subscription === "free")
      return reject("subscription_required", 403, {
        reason: "subscription_required",
      });
    if (!["status", "list"].includes(input.action) && !input.sandboxId)
      return reject("invalid_request", 400, { reason: "sandbox_id_missing" });
    progress.stage = "cost_gate";
    await assertUserCanMakeCostIncurringRequest(userId);
    progress.stage = "rate_limit";
    const redis = createRedisClient();
    if (redis) {
      const count = await redis.eval<unknown[], number>(
        "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end; return n",
        [`workspace_files_rate:${userId}`],
        [],
      );
      if (count > 120)
        return reject("rate_limited", 429, { reason: "rate_limited" });
    }
    let normalizedPreference = preference;
    if (
      local &&
      preference !== "desktop" &&
      !isEnvironmentPreference(preference)
    ) {
      progress.stage = "environment";
      const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
      if (!serviceKey)
        throw new WorkspaceFileError("workspace_unavailable", 503);
      normalizedPreference = await getConvexClient().query(
        api.localSandbox.resolveEnvironmentPreferenceForBackend,
        { serviceKey, userId, preference },
      );
    }
    progress.stage = "project";
    const project = local
      ? await resolveProjectExecutionContext({
          chat: auth.chat,
          userId,
          mode: "agent",
          sandboxPreference: normalizedPreference,
        })
      : {};
    progress.stage = "workspace";
    access = { reader: local ? "local" : "cloud" };
    const streamCloudDownload =
      !local &&
      input.action === "download" &&
      input.byteOffset === 0 &&
      req.headers.get("accept")?.includes("application/octet-stream") === true;
    const result = local
      ? await accessLocalWorkspaceFiles(
          userId,
          normalizedPreference,
          input,
          project.workingDirectory,
          access,
        )
      : streamCloudDownload
        ? await accessCloudWorkspaceFiles(
            userId,
            getExecutionRegionForVercelRequest(req),
            input,
            access,
            { streamDownload: true, signal: req.signal },
          )
        : await accessCloudWorkspaceFiles(
            userId,
            getExecutionRegionForVercelRequest(req),
            input,
            access,
          );
    access = undefined;
    if (
      result &&
      typeof result === "object" &&
      "kind" in result &&
      result.kind === "binary_stream"
    ) {
      const rawFilename = input.path.split("/").pop() || "download";
      return new Response(result.stream, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": "application/octet-stream",
          "Content-Disposition": buildAttachmentContentDisposition(rawFilename),
          "Content-Length": String(result.size),
          "X-Workspace-Size": String(result.size),
          "X-Workspace-Revision": result.revision,
          "X-Workspace-Sandbox-Id": result.sandboxId,
        },
      });
    }
    return json(result);
  } catch (error) {
    // Only a local reader reached after authorization can return a connection
    // for the client to recheck. The relay rejected it before publication.
    const disconnected =
      access?.reader === "local" && access.step === "run_reader"
        ? relayDisconnectedResponse(error)
        : undefined;
    const response = disconnected ?? failure(error);
    const workspaceDiagnostics =
      action === "list" || (action === "resume" && access?.reader === "cloud")
        ? access
        : undefined;
    logRejection(response.status, action, () =>
      describeFailure(error, progress.stage, workspaceDiagnostics, action),
    );
    return response;
  } finally {
    clearTimeout(pending);
  }
}
