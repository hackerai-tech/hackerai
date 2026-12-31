import { createHash, randomBytes } from "node:crypto";
import { after, NextRequest, NextResponse } from "next/server";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getConvexClient } from "@/lib/db/convex-client";
import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { getUserID } from "@/lib/auth/get-user-id";
import { phLogger } from "@/lib/posthog/server";
import { isSavedTestLoginsEnabled } from "@/lib/saved-logins/shared/policy";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import {
  isProtectedUrlAllowed,
  normalizeAllowedOrigin,
} from "@/lib/saved-logins/shared/navigation-lock";
import {
  PREVIEW_DEFER_OPEN_PARAM,
  PREVIEW_DEFER_WAIT_PARAM,
  withPreviewClientContext,
} from "@/lib/ai/browser-handoff/preview-activation-diagnostics";
import { BROWSER_DAEMON_PROGRESS_SEQUENCES } from "@/lib/ai/browser-handoff/daemon-program";
import { checkpointCloudErrorContext } from "@/lib/ai/tools/utils/persistence-failure";
import {
  normalizeBrowserInput,
  normalizeBrowserInputBatch,
} from "@/lib/ai/browser-handoff/input";
import {
  BrowserPreviewRefreshDeferred,
  BrowserPreviewUnavailable,
  type BrowserCaptureFailureContext,
  type BrowserStatusSuccess,
  type BrowserInputFailureContext,
  type BrowserViewportFailureContext,
  captureBrowserFrame,
  connectBrowserSandbox,
  isBrowserControlBlocked,
  getActiveBrowserSessionName,
  getActiveBrowserUrl,
  browserPauseFailureContext,
  browserRelayRenewFailureContext,
  browserRelayStopFailureContext,
  browserSessionReadFailureContext,
  browserSandboxIdentityFailureContext,
  browserSandboxLookupFailureContext,
  getPrivateStreamPort,
  sendBrowserInput,
  resizeBrowserViewport,
  setAgentBrowserPaused,
  startBrowserRelay,
  renewBrowserRelay,
  stopBrowserRelays,
} from "@/lib/ai/browser-handoff/server";

export const maxDuration = 30;
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = { "Cache-Control": "no-store" },
) => NextResponse.json(body, { status, headers });
const FRAME_HASH_RE = /^[a-f0-9]{16,64}$/i;

function parseIfFrameHash(params: URLSearchParams): string | null {
  const values = params.getAll("ifFrameHash");
  if (values.length !== 1) return null;
  const value = values[0];
  return FRAME_HASH_RE.test(value) ? value.toLowerCase() : null;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const normalizedTarget = etag.replace(/^W\//, "");
  return header
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === normalizedTarget);
}
const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
class BrowserAuthenticationError extends Error {}

async function resolveSession(
  request: NextRequest,
  sessionId: string,
  allowEnded = false,
) {
  let userId: string;
  try {
    userId = await getUserID(request);
  } catch {
    throw new BrowserAuthenticationError();
  }
  if (!serviceKey || !/^[a-f0-9]{32}$/.test(sessionId)) return null;
  const session = await getConvexClient().query(
    api.browserHandoffs.getForBackend,
    {
      serviceKey,
      userId,
      sessionId,
      allowEnded,
    },
  );
  return session ? { session, userId } : null;
}

const unavailable = (error: unknown) => {
  if (error instanceof BrowserPreviewUnavailable) {
    return json({ state: error.state }, error.state === "closed" ? 410 : 503);
  }
  return json({ state: "disconnected" }, 503);
};

type PreviewDeferralReason = "wait" | "open";
type NegotiatedPreviewDeferrals = "neither" | PreviewDeferralReason | "both";
/** Which qualifying setup-only capture shape held; closed for telemetry. */
type SetupOnlyCondition = "version_only" | "open_pre_socket";
/** How the selected-CLOSE owner reread ended without a 410; closed for telemetry. */
type SelectedCloseReread =
  "skipped" | "still_active" | "unconfirmed" | "failed" | "aborted";

// The OTLP logger caps records at 80 attributes, seven of them supplied by the logger.
const MAX_BROWSER_PREVIEW_LOG_FIELDS = 72;
const BROWSER_PREVIEW_REQUEST_ID =
  /^(?:[a-z0-9-]{1,32}::){0,2}[a-z0-9]{3,12}-\d{13}-[a-f0-9]{12,64}$/;

function recordPreviewPending(
  request: NextRequest,
  reason: PreviewDeferralReason | "setup_only",
  setupCondition?: SetupOnlyCondition,
) {
  try {
    const requestId = request.headers.get("x-vercel-id");
    if (!requestId || !BROWSER_PREVIEW_REQUEST_ID.test(requestId)) return;
    const build = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    phLogger.info(
      reason === "setup_only"
        ? "agent_browser_preview_open_pending"
        : "agent_browser_preview_refresh_deferral",
      {
        diagnostic_version: 1,
        reason,
        request_id: requestId,
        ...(setupCondition && { setup_condition: setupCondition }),
        ...(build && /^[a-f0-9]{40}$/i.test(build)
          ? { web_build_commit: build.toLowerCase() }
          : {}),
      },
    );
    after(async () => {
      try {
        await phLogger.flush();
      } catch {
        /* Optional delivery cannot alter the response. */
      }
    });
  } catch {
    /* Optional attribution must never change an accepted deferral. */
  }
}

function setupOnlyCaptureCondition(
  context?: BrowserCaptureFailureContext,
): SetupOnlyCondition | undefined {
  // Older or incomplete packets cannot distinguish setup from a lost browser.
  if (!(
    context?.capture_stage === "stream_status" &&
    context.capture_error_kind === "command_exit" &&
    context.capture_command_exit_code === 2 &&
    context.capture_precondition_reason === "socket_stat" &&
    context.capture_precondition_error === "missing" &&
    context.capture_wrapper_receipt_version === 1 &&
    context.capture_wrapper_session_matches === true &&
    context.capture_wrapper_history_version === 1 &&
    context.capture_wrapper_history_scope === "handoff_root" &&
    context.capture_wrapper_other_cli_completed === false &&
    context.capture_wrapper_option_prefix_completed === false &&
    context.capture_open_receipt_version === 1 &&
    context.capture_close_receipt_version === 1 &&
    context.capture_close_receipt_status === "not_observed"
  ))
    return undefined;
  // Only the version check has run.
  if (context.capture_wrapper_action === "version")
    return context.capture_wrapper_phase === "completed" &&
      context.capture_wrapper_exit_code === 0 &&
      context.capture_open_receipt_status === "not_observed"
      ? "version_only"
      : undefined;
  // The first plain OPEN is still running before its socket exists: no close
  // proof, and the helper's reread matched the same recent live invocation.
  return context.capture_wrapper_action === "open" &&
    context.capture_wrapper_phase === "started" &&
    context.capture_wrapper_age === "lt10s" &&
    context.capture_wrapper_process_visibility === "same_incarnation_visible" &&
    context.capture_open_receipt_status === "recorded" &&
    context.capture_open_phase === "started" &&
    context.capture_open_session_matches === true &&
    context.capture_open_age === "lt10s" &&
    context.capture_close_proof_failure_v1 === "proof_absent" &&
    context.capture_open_pre_socket_v1 === "still_started"
    ? "open_pre_socket"
    : undefined;
}

/**
 * A status exit2 beside a missing selected socket whose helper refused its own
 * close proof as mismatched, while the guest recorded a just-completed,
 * successful CLOSE of the selected session. A guest record never proves
 * closure; it only admits the existing owner-scoped reread.
 */
function hasRecentSelectedCloseReceipt(context?: BrowserCaptureFailureContext) {
  return (
    context?.capture_stage === "stream_status" &&
    context.capture_error_kind === "command_exit" &&
    context.capture_command_exit_code === 2 &&
    context.capture_precondition_reason === "socket_stat" &&
    context.capture_precondition_error === "missing" &&
    context.capture_close_proof_failure_v1 === "proof_mismatch" &&
    context.capture_close_receipt_version === 1 &&
    context.capture_close_receipt_status === "recorded" &&
    context.capture_close_scope === "selected_session" &&
    context.capture_close_phase === "completed" &&
    context.capture_close_exit_code === 0 &&
    context.capture_close_age === "lt10s"
  );
}

/**
 * A fresh status lookup's delivered helper deadline awaiting a response, beside
 * the selected session's recent sticky OPEN that completed with exit 1 and its
 * recent live STARTED other wrapper: the only scope of the failed-OPEN listener
 * queue code. A diagnostic scope, never a route decision.
 */
function isFailedOpenStatusDeadline(context?: BrowserCaptureFailureContext) {
  return (
    context?.capture_stage === "stream_status" &&
    context.capture_error_kind === "command_exit" &&
    context.capture_command_exit_code === 3 &&
    context.capture_deadline_phase === "awaiting_response" &&
    context.capture_open_receipt_status === "recorded" &&
    context.capture_open_phase === "completed" &&
    context.capture_open_exit_code === 1 &&
    context.capture_open_session_matches === true &&
    (context.capture_open_age === "lt10s" ||
      context.capture_open_age === "lt60s") &&
    context.capture_wrapper_action === "other" &&
    context.capture_wrapper_phase === "started" &&
    context.capture_wrapper_session_matches === true &&
    context.capture_wrapper_process_visibility === "same_incarnation_visible" &&
    (context.capture_wrapper_age === "lt10s" ||
      context.capture_wrapper_age === "lt60s")
  );
}

/**
 * A fresh status lookup's delivered helper deadline awaiting a response with one held
 * beside at least one pending connection, after the selected session's older sticky OPEN
 * that completed with exit 0 and its latest wrapper, an older completed other command
 * that exited 1: the only scope of the completed-OPEN pre-connect code. A diagnostic
 * scope, never a route decision.
 */
function isCompletedOpenStatusDeadline(context?: BrowserCaptureFailureContext) {
  return (
    context?.capture_stage === "stream_status" &&
    context.capture_error_kind === "command_exit" &&
    context.capture_command_exit_code === 3 &&
    context.capture_deadline_phase === "awaiting_response" &&
    context.capture_open_receipt_status === "recorded" &&
    context.capture_open_phase === "completed" &&
    context.capture_open_exit_code === 0 &&
    context.capture_open_session_matches === true &&
    context.capture_open_age === "older" &&
    context.capture_wrapper_action === "other" &&
    context.capture_wrapper_phase === "completed" &&
    context.capture_wrapper_exit_code === 1 &&
    context.capture_wrapper_session_matches === true &&
    context.capture_wrapper_age === "older" &&
    context.capture_daemon_socket_queue_version === 1 &&
    (context.capture_daemon_socket_pending_count ?? 0) >= 1 &&
    context.capture_daemon_socket_held_count === 1
  );
}

/**
 * A fresh status lookup's delivered helper deadline awaiting a response with one held
 * beside at least one pending connection, after the selected session's sticky OPEN that
 * completed with exit 0 and its latest wrapper, a recent live STARTED other command of
 * class other with its exact incarnation visible: the only scope of the live-other
 * pre-connect code. A diagnostic scope, never a route decision.
 */
function isLiveOtherStatusDeadline(context?: BrowserCaptureFailureContext) {
  return (
    isLiveOtherStatusDeadlineScope(context) &&
    (context?.capture_daemon_socket_pending_count ?? 0) >= 1 &&
    context?.capture_daemon_socket_held_count === 1
  );
}

/**
 * That same live-other status deadline with none pending and two to four held, beside
 * the selected daemon's recorded PID visible to this UID: the only scope of the
 * multi-held pre-connect overlap code. A diagnostic scope, never a route decision.
 */
function isLiveOtherMultiHeldStatusDeadline(
  context?: BrowserCaptureFailureContext,
) {
  const held = context?.capture_daemon_socket_held_count;
  return (
    isLiveOtherStatusDeadlineScope(context) &&
    context?.capture_daemon_pid_status === "recorded" &&
    context.capture_daemon_process_visibility === "same_uid" &&
    context.capture_daemon_socket_pending_count === 0 &&
    held !== undefined &&
    held >= 2 &&
    held <= 4
  );
}

/** The live-other records and queue version both pre-connect codes share. */
function isLiveOtherStatusDeadlineScope(
  context?: BrowserCaptureFailureContext,
) {
  return (
    context?.capture_stage === "stream_status" &&
    context.capture_error_kind === "command_exit" &&
    context.capture_command_exit_code === 3 &&
    context.capture_deadline_phase === "awaiting_response" &&
    context.capture_open_receipt_status === "recorded" &&
    context.capture_open_phase === "completed" &&
    context.capture_open_exit_code === 0 &&
    context.capture_open_session_matches === true &&
    context.capture_wrapper_action === "other" &&
    context.capture_wrapper_phase === "started" &&
    context.capture_wrapper_session_matches === true &&
    context.capture_wrapper_process_visibility === "same_incarnation_visible" &&
    context.capture_wrapper_command_class === "other" &&
    (context.capture_wrapper_age === "lt10s" ||
      context.capture_wrapper_age === "lt60s") &&
    context.capture_daemon_socket_queue_version === 1
  );
}

const FRESH_STAT_OUTCOMES = new Set([
  "sdk_rejected",
  "size_rejected",
  "cleanup_replaced",
]);

/**
 * The fresh_stat group, whole or empty: only beside that stage and a supported
 * outcome, with only the SDK labels the capture recorded for an SDK rejection.
 */
function freshStatFields(context?: BrowserCaptureFailureContext) {
  if (
    context?.capture_stage !== "fresh_stat" ||
    !FRESH_STAT_OUTCOMES.has(context.capture_fresh_stat_v1 ?? "")
  )
    return {};
  const fields: Record<string, unknown> = {
    capture_fresh_stat_v1: context.capture_fresh_stat_v1,
  };
  if (context.capture_fresh_stat_v1 === "sdk_rejected")
    for (const key of [
      "capture_fresh_stat_error_kind",
      "capture_fresh_stat_http_status",
      "capture_fresh_stat_type_error_signal",
      "capture_fresh_stat_transport_code",
    ] as const)
      if (context[key] !== undefined) fields[key] = context[key];
  return fields;
}

const FRAME_BRIDGE_SDK_PHASES = new Set(["start", "wait"]);
const SDK_TIMEOUT_ORIGINS = new Set<
  BrowserCaptureFailureContext["capture_frame_bridge_timeout_origin_v1"]
>([
  "rpc_deadline",
  "rpc_canceled",
  "sandbox_unavailable",
  "sandbox_gone",
  "unclassified",
]);

/**
 * The frame_bridge SDK timeout pair, whole or empty: only beside that stage,
 * with both closed values the capture recorded.
 */
function frameBridgeSdkFields(context?: BrowserCaptureFailureContext) {
  if (
    context?.capture_stage !== "frame_bridge" ||
    context.capture_error_kind !== "timeout" ||
    !FRAME_BRIDGE_SDK_PHASES.has(
      context.capture_frame_bridge_sdk_phase_v1 ?? "",
    ) ||
    !SDK_TIMEOUT_ORIGINS.has(context.capture_frame_bridge_timeout_origin_v1)
  )
    return {};
  return {
    capture_frame_bridge_sdk_phase_v1:
      context.capture_frame_bridge_sdk_phase_v1,
    capture_frame_bridge_timeout_origin_v1:
      context.capture_frame_bridge_timeout_origin_v1,
  };
}

const STATUS_SCRIPT_SELECTIONS = new Set<unknown>([
  "staged_shm",
  "staged_tmp",
  "inline",
]);

// Sample by the final hex digit of the platform request ID (about 1/16).
// The ID never enters this log. A valid stream port says nothing about the
// subsequent screenshot, frame delivery or recovery of an earlier request.
const STATUS_PROGRESS = new Set<unknown>([
  ...Object.values(BROWSER_DAEMON_PROGRESS_SEQUENCES),
  "unrecognized",
  "unreadable",
]);
const STATUS_TIMES = new Set<unknown>([
  "lt1s",
  "lt3s",
  "lt6s",
  "lt7s",
  "gte7s",
  "unmeasured",
]);

function sampleStatusSuccess(request: NextRequest) {
  try {
    const id = request.headers.get("x-vercel-id");
    return id?.endsWith("0") && BROWSER_PREVIEW_REQUEST_ID.test(id);
  } catch {
    return false;
  }
}

// Keep owned-port requests separate. The helper can satisfy one from a
// verified listener without sending the daemon a status request.
function recordStatusSuccess(control: BrowserStatusSuccess, owned: boolean) {
  try {
    const { script, progress, ack, elapsed, entry_delivery, write_delivery } =
      control;
    if (
      !STATUS_SCRIPT_SELECTIONS.has(script) ||
      !STATUS_PROGRESS.has(progress) ||
      !STATUS_TIMES.has(ack) ||
      !STATUS_TIMES.has(elapsed) ||
      (entry_delivery !== undefined && !STATUS_TIMES.has(entry_delivery)) ||
      (write_delivery !== undefined && !STATUS_TIMES.has(write_delivery))
    )
      return;
    const build = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    phLogger.info(
      owned
        ? "agent_browser_owned_status_success_sampled"
        : "agent_browser_status_success_sampled",
      {
        diagnostic_version: 1,
        ...(build &&
          /^[a-f0-9]{40}$/i.test(build) && {
            web_build_commit: build.toLowerCase(),
          }),
        script,
        progress,
        ack,
        elapsed,
        ...(entry_delivery && { entry_delivery }),
        ...(write_delivery && { write_delivery }),
      },
    );
    after(async () => {
      try {
        await phLogger.flush();
      } catch {
        /* Best-effort delivery. */
      }
    });
  } catch {
    /* A dropped sample cannot change the preview. */
  }
}

type PreviewGetStage =
  | "resolve_session"
  | "connect_sandbox"
  | "read_active_session"
  | "capture_frame"
  | "verify_active_session";

/** One primitive diagnostic per unavailable GET; never retain the private session or frame. */
const unavailableGet = (
  error: unknown,
  stage: PreviewGetStage,
  request: NextRequest,
  sessionId: string | undefined,
  session?: NonNullable<Awaited<ReturnType<typeof resolveSession>>>["session"],
  captureContext?: BrowserCaptureFailureContext,
  negotiatedDeferrals?: NegotiatedPreviewDeferrals,
  selectedCloseReread?: SelectedCloseReread,
) => {
  const response = unavailable(error);
  if (response.status !== 503) return response;
  try {
    const state =
      error instanceof BrowserPreviewUnavailable
        ? Object.getOwnPropertyDescriptor(error, "state")?.value
        : undefined;
    const requestId = request.headers.get("x-vercel-id");
    const build = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    const {
      capture_active_other_command_v1: activeOtherCommand,
      capture_close_proof_failure_v1: closeProofFailure,
      capture_close_proof_publication_v1: closeProofPublication,
      capture_failed_open_listener_queue_v1: failedOpenListenerQueue,
      // Appended after every other field below, in a slot still left.
      capture_completed_open_preconnect_held_v1: completedOpenPreconnectHeld,
      // Appended after that, in a slot still left.
      capture_live_other_preconnect_held_v1: liveOtherPreconnectHeld,
      // Appended after that, in a slot still left.
      capture_multiheld_preconnect_overlap_v1: multiHeldOverlap,
      capture_multiheld_preconnect_kept_v1: multiHeldKept,
      capture_wrapper_older_age_v1: olderWrapperAge,
      // The final slot can hold either the wait script or the start origin.
      capture_status_script_v1: statusScript,
      capture_sdk_wait_stdout_v1: waitStdout,
      capture_sdk_start_timeout_origin_v1: startTimeoutOrigin,
      capture_sdk_delivered_exit_progress_v1: deliveredExitProgress,
      capture_sdk_write_progress_delivery_v1: writeProgressDelivery,
      // A route decision input, not part of the unavailable event.
      capture_open_pre_socket_v1: _preSocketOpen,
      // Appended last below, whole or not at all.
      capture_fresh_stat_v1: _freshStat,
      capture_fresh_stat_error_kind: _freshStatErrorKind,
      capture_fresh_stat_http_status: _freshStatHttpStatus,
      capture_fresh_stat_type_error_signal: _freshStatTypeErrorSignal,
      capture_fresh_stat_transport_code: _freshStatTransportCode,
      // Appended after it, whole or not at all.
      capture_frame_bridge_sdk_phase_v1: _bridgeSdkPhase,
      capture_frame_bridge_timeout_origin_v1: _bridgeTimeoutOrigin,
      ...captureFields
    } = captureContext ?? {};
    const fields = {
      diagnostic_version: 1,
      failure_stage: stage,
      preview_state: state === "loading" ? "loading" : "disconnected",
      failure_kind:
        error instanceof BrowserPreviewUnavailable
          ? "preview_unavailable"
          : error instanceof TypeError
            ? "type_error"
            : error instanceof Error
              ? "other_error"
              : "thrown_value",
      fresh_requested: request.nextUrl.searchParams.get("fresh") === "1",
      ...(stage === "connect_sandbox" &&
        browserSandboxIdentityFailureContext(error)),
      ...((stage === "read_active_session" ||
        stage === "verify_active_session") &&
        browserSessionReadFailureContext(error)),
      ...(stage === "capture_frame" && captureFields),
      web_build_commit:
        build && /^[a-f0-9]{40}$/i.test(build)
          ? build.toLowerCase()
          : "unknown",
      ...(requestId && BROWSER_PREVIEW_REQUEST_ID.test(requestId)
        ? { request_id: requestId }
        : {}),
      ...(sessionId && /^[a-f0-9]{32}$/.test(sessionId)
        ? { browser_session_id: sessionId }
        : {}),
      ...(session && {
        handoff_state: [
          "agent",
          "waiting",
          "claiming",
          "human",
          "recovery",
          "resuming",
          "closed",
        ].includes(session.state)
          ? session.state
          : "unknown",
        run_active:
          typeof session.runActive === "boolean"
            ? session.runActive
            : "unknown",
        ...(/^run_[a-z0-9]{20,40}$/.test(session.runId)
          ? { trigger_run_id: session.runId }
          : {}),
      }),
    };
    const clientFields = withPreviewClientContext(
      fields,
      request.nextUrl.searchParams,
    );
    const logFields = {
      ...clientFields,
      ...(stage === "capture_frame" &&
        negotiatedDeferrals !== undefined &&
        Object.keys(clientFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_negotiated_deferrals_v1: negotiatedDeferrals,
        }),
    };
    // The optional fields come from disjoint helper exits and may use only
    // space remaining after baseline and negotiation fields.
    const optionalCaptureField =
      activeOtherCommand === "eval"
        ? { capture_active_other_command_v1: activeOtherCommand }
        : closeProofFailure !== undefined
          ? { capture_close_proof_failure_v1: closeProofFailure }
          : deliveredExitProgress !== undefined
            ? { capture_sdk_delivered_exit_progress_v1: deliveredExitProgress }
            : {};
    const eventFields = {
      ...logFields,
      ...(stage === "capture_frame" &&
        Object.keys(logFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS &&
        optionalCaptureField),
    };
    const closedFields = {
      ...eventFields,
      // Lowest priority: only beside that absent close proof, in a slot left after
      // every other field, so it never displaces one.
      ...(stage === "capture_frame" &&
        closeProofFailure === "proof_absent" &&
        closeProofPublication !== undefined &&
        "capture_close_proof_failure_v1" in eventFields &&
        Object.keys(eventFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_close_proof_publication_v1: closeProofPublication,
        }),
    };
    const timedFields = {
      ...closedFields,
      // Only beside the wait marker it times, in a slot left after every other
      // field, so it never displaces one.
      ...(stage === "capture_frame" &&
        writeProgressDelivery !== undefined &&
        "capture_sdk_wait_progress_v1" in closedFields &&
        Object.keys(closedFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_sdk_write_progress_delivery_v1: writeProgressDelivery,
        }),
    };
    const queuedFields = {
      ...timedFields,
      // Only for a negotiated OPEN deferral's failed-OPEN status deadline,
      // in a slot left after every other field, so it never displaces one.
      ...(stage === "capture_frame" &&
        failedOpenListenerQueue !== undefined &&
        (negotiatedDeferrals === "open" || negotiatedDeferrals === "both") &&
        isFailedOpenStatusDeadline(captureContext) &&
        Object.keys(timedFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_failed_open_listener_queue_v1: failedOpenListenerQueue,
        }),
    };
    const freshStat =
      stage === "capture_frame" ? freshStatFields(captureContext) : {};
    const statFields = {
      ...queuedFields,
      // Last and whole: only in slots left after every other field.
      ...(Object.keys(queuedFields).length + Object.keys(freshStat).length <=
        MAX_BROWSER_PREVIEW_LOG_FIELDS && freshStat),
    };
    const bridgeSdk =
      stage === "capture_frame" ? frameBridgeSdkFields(captureContext) : {};
    const bridgeFields = {
      ...statFields,
      // After fresh_stat (a disjoint stage), whole, only in slots still left.
      ...(Object.keys(statFields).length + Object.keys(bridgeSdk).length <=
        MAX_BROWSER_PREVIEW_LOG_FIELDS && bridgeSdk),
    };
    const lookup =
      (stage === "connect_sandbox" &&
        browserSandboxLookupFailureContext(error)) ||
      {};
    const lookupFields = {
      ...bridgeFields,
      // Last and whole: only this GET's own lookup rejection, in slots still left.
      ...(Object.keys(bridgeFields).length + Object.keys(lookup).length <=
        MAX_BROWSER_PREVIEW_LOG_FIELDS && lookup),
    };
    const heldFields = {
      ...lookupFields,
      // Only a fresh GET's completed-OPEN status deadline, with or without a
      // negotiated deferral, in a slot left after every other field.
      ...(stage === "capture_frame" &&
        (completedOpenPreconnectHeld === "present" ||
          completedOpenPreconnectHeld === "absent") &&
        request.nextUrl.searchParams.get("fresh") === "1" &&
        isCompletedOpenStatusDeadline(captureContext) &&
        Object.keys(lookupFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_completed_open_preconnect_held_v1:
            completedOpenPreconnectHeld,
        }),
    };
    const rereadFields = {
      ...heldFields,
      // Lowest priority: only beside the retained proof mismatch that admitted
      // the selected-CLOSE reread, in a slot left after every other field.
      ...(stage === "capture_frame" &&
        selectedCloseReread !== undefined &&
        closeProofFailure === "proof_mismatch" &&
        "capture_close_proof_failure_v1" in heldFields &&
        Object.keys(heldFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_selected_close_reread_v1: selectedCloseReread,
        }),
    };
    const liveOtherFields = {
      ...rereadFields,
      // Only a fresh GET's live-other status deadline, with or without a negotiated
      // deferral, in a slot left after every other field.
      ...(stage === "capture_frame" &&
        (liveOtherPreconnectHeld === "present" ||
          liveOtherPreconnectHeld === "absent") &&
        request.nextUrl.searchParams.get("fresh") === "1" &&
        isLiveOtherStatusDeadline(captureContext) &&
        Object.keys(rereadFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_live_other_preconnect_held_v1: liveOtherPreconnectHeld,
        }),
    };
    const overlapFields = {
      ...liveOtherFields,
      // Only a fresh GET's multi-held live-other status deadline, with or without a
      // negotiated deferral, in a slot left after every other field.
      ...(stage === "capture_frame" &&
        (multiHeldOverlap === "none" ||
          multiHeldOverlap === "some" ||
          multiHeldOverlap === "all") &&
        request.nextUrl.searchParams.get("fresh") === "1" &&
        isLiveOtherMultiHeldStatusDeadline(captureContext) &&
        Object.keys(liveOtherFields).length <
          MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_multiheld_preconnect_overlap_v1: multiHeldOverlap,
        }),
    };
    const diagnosticFields = {
      ...overlapFields,
      // Keep the existing write progress and overlap evidence ahead of stdin eval.
      // This status exit and the SDK timeout below are mutually exclusive.
      ...(activeOtherCommand === "eval_stdin" &&
        (negotiatedDeferrals === "open" || negotiatedDeferrals === "both") &&
        "capture_multiheld_preconnect_overlap_v1" in overlapFields &&
        Object.keys(overlapFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_active_other_command_v1: activeOtherCommand,
        }),
      // Only beside a logged status wait marker with the rpc_deadline origin, in
      // a slot left after every other field, so it never displaces one.
      ...(stage === "capture_frame" &&
        STATUS_SCRIPT_SELECTIONS.has(statusScript) &&
        overlapFields.capture_error_kind === "timeout" &&
        overlapFields.capture_stage === "stream_status" &&
        overlapFields.capture_sdk_command_phase === "wait" &&
        overlapFields.capture_sdk_wait_timeout_origin_v1 === "rpc_deadline" &&
        typeof overlapFields.capture_sdk_wait_progress_v1 === "string" &&
        Object.keys(overlapFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          // Reserve the script slot first, even when stdout is available.
          ...((waitStdout === "empty" || waitStdout === "nonempty") &&
            overlapFields.capture_sdk_wait_progress_v1.startsWith(
              "none_delivered:",
            ) &&
            Object.keys(overlapFields).length + 2 <=
              MAX_BROWSER_PREVIEW_LOG_FIELDS && {
              capture_sdk_wait_stdout_v1: waitStdout,
            }),
          capture_status_script_v1: statusScript,
        }),
      // Only a status start timeout, exclusive of the wait field above, in a
      // slot left after every other field, so it never displaces one.
      ...(stage === "capture_frame" &&
        SDK_TIMEOUT_ORIGINS.has(startTimeoutOrigin) &&
        overlapFields.capture_error_kind === "timeout" &&
        overlapFields.capture_stage === "stream_status" &&
        overlapFields.capture_sdk_command_phase === "start" &&
        Object.keys(overlapFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_sdk_start_timeout_origin_v1: startTimeoutOrigin,
        }),
    };
    const held = captureContext?.capture_daemon_socket_held_count;
    const keptFields = {
      ...diagnosticFields,
      // Only mixed sets of three or four leave the overlap count ambiguous.
      ...(diagnosticFields.capture_multiheld_preconnect_overlap_v1 === "some" &&
        (held === 3 || held === 4) &&
        multiHeldKept !== undefined &&
        Number.isInteger(multiHeldKept) &&
        multiHeldKept > 0 &&
        multiHeldKept < held &&
        Object.keys(diagnosticFields).length <
          MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_multiheld_preconnect_kept_v1: multiHeldKept,
        }),
    };
    phLogger.info("agent_browser_preview_get_unavailable", {
      ...keptFields,
      // Last, so the extra age bucket never displaces existing evidence.
      ...(stage === "capture_frame" &&
        (olderWrapperAge === "lt6m" || olderWrapperAge === "gte6m") &&
        keptFields.capture_stage === "stream_status" &&
        keptFields.capture_command_exit_code === 2 &&
        keptFields.capture_precondition_reason === "socket_stat" &&
        keptFields.capture_precondition_error === "missing" &&
        keptFields.capture_wrapper_age === "older" &&
        Object.keys(keptFields).length < MAX_BROWSER_PREVIEW_LOG_FIELDS && {
          capture_wrapper_older_age_v1: olderWrapperAge,
        }),
    });
    after(async () => {
      try {
        await phLogger.flush();
      } catch {
        /* Optional delivery cannot alter the response. */
      }
    });
  } catch {
    // Observability must preserve the original unavailable response and retry policy.
  }
  return response;
};

type PreviewPostStage =
  | "resolve_session"
  | "connect_sandbox"
  | "read_active_session"
  | "pause_browser"
  | "verify_active_session"
  | "drain_relays"
  | "read_stream_port"
  | "release_pointer"
  | "capture_frame"
  | "capture_and_relay"
  | "start_relay"
  | "finish_takeover"
  | "save_exit_note"
  | "unpause_browser"
  | "finish_resume"
  | "renew_relay"
  | "send_input"
  | "resize_viewport";

/** Preserve each POST response while recording only finite failure context. */
const unavailablePost = (
  error: unknown,
  stage: PreviewPostStage,
  request: NextRequest,
  sessionId: string | undefined,
  action: unknown,
  session?: NonNullable<Awaited<ReturnType<typeof resolveSession>>>["session"],
  recoveryResponse = false,
  failureDiagnostic?: {
    context?: BrowserCaptureFailureContext;
    frameAgeExceeded?: boolean;
    inputContext?: BrowserInputFailureContext;
    viewportContext?: BrowserViewportFailureContext;
  },
) => {
  const response = recoveryResponse
    ? json({ state: "recovery" }, 503)
    : unavailable(error);
  if (response.status !== 503) return response;
  try {
    const state =
      error instanceof BrowserPreviewUnavailable
        ? Object.getOwnPropertyDescriptor(error, "state")?.value
        : undefined;
    const requestId = request.headers.get("x-vercel-id");
    const build = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    // TAKE reads the port with one SDK command before its own guards. Reuse
    // the closed SDK projections without labeling this failure a renewal.
    let streamPortContext: Record<string, unknown> | undefined;
    if (action === "take" && stage === "read_stream_port") {
      try {
        const cloud = checkpointCloudErrorContext(error);
        const command = browserRelayRenewFailureContext(error);
        streamPortContext = {
          post_stream_port_diagnostic_version: 1,
          post_stream_port_error_kind:
            command.relay_renew_error_kind === "command_exit" ||
            command.relay_renew_error_kind === "timeout"
              ? command.relay_renew_error_kind
              : error instanceof BrowserPreviewUnavailable
                ? "preview_unavailable"
                : cloud.cloud_error_kind,
          post_stream_port_http_status: cloud.cloud_http_status,
          post_stream_port_command_exit_code:
            command.relay_renew_command_exit_code,
          ...(cloud.cloud_type_error_signal === undefined
            ? {}
            : {
                post_stream_port_type_error_signal:
                  cloud.cloud_type_error_signal,
                post_stream_port_transport_code: cloud.cloud_transport_code,
              }),
        };
      } catch {
        // Keep the existing event and response if optional projection fails.
      }
    }
    let relayStopContext = {};
    if (stage === "drain_relays") {
      try {
        relayStopContext = browserRelayStopFailureContext(error);
      } catch {
        // Optional stop diagnostics cannot discard the existing event or response.
      }
    }
    phLogger.info("agent_browser_preview_post_unavailable", {
      diagnostic_version: 1,
      action:
        typeof action === "string" &&
        [
          "exposure",
          "take",
          "resume",
          "release",
          "heartbeat",
          "input",
          "viewport",
        ].includes(action)
          ? action
          : "unknown",
      failure_stage: stage,
      ...(stage === "connect_sandbox" &&
        browserSandboxIdentityFailureContext(error)),
      ...(stage === "capture_frame" && {
        post_capture_diagnostic_version: 1,
        post_capture_context_status: failureDiagnostic?.context
          ? "recorded"
          : failureDiagnostic?.frameAgeExceeded
            ? "frame_age_guard"
            : "not_observed",
        ...failureDiagnostic?.context,
      }),
      ...((stage === "release_pointer" || stage === "send_input") && {
        post_input_diagnostic_version: 1,
        post_input_context_status: failureDiagnostic?.inputContext
          ? "recorded"
          : "not_observed",
        ...failureDiagnostic?.inputContext,
      }),
      ...(action === "viewport" &&
        stage === "resize_viewport" &&
        failureDiagnostic?.viewportContext),
      ...streamPortContext,
      ...relayStopContext,
      ...(action === "take" &&
        stage === "pause_browser" &&
        browserPauseFailureContext(error)),
      ...(action === "heartbeat" && stage === "renew_relay"
        ? browserRelayRenewFailureContext(error)
        : {}),
      preview_state: recoveryResponse
        ? "recovery"
        : state === "loading"
          ? "loading"
          : "disconnected",
      failure_kind:
        error instanceof BrowserPreviewUnavailable
          ? "preview_unavailable"
          : error instanceof TypeError
            ? "type_error"
            : error instanceof Error
              ? "other_error"
              : "thrown_value",
      web_build_commit:
        build && /^[a-f0-9]{40}$/i.test(build)
          ? build.toLowerCase()
          : "unknown",
      ...(requestId &&
      /^(?:[a-z0-9-]{1,32}::){0,2}[a-z0-9]{3,12}-\d{13}-[a-f0-9]{12,64}$/.test(
        requestId,
      )
        ? { request_id: requestId }
        : {}),
      ...(sessionId && /^[a-f0-9]{32}$/.test(sessionId)
        ? { browser_session_id: sessionId }
        : {}),
      ...(session && {
        handoff_state: [
          "agent",
          "waiting",
          "claiming",
          "human",
          "recovery",
          "resuming",
          "closed",
        ].includes(session.state)
          ? session.state
          : "unknown",
        run_active:
          typeof session.runActive === "boolean"
            ? session.runActive
            : "unknown",
        ...(/^run_[a-z0-9]{20,40}$/.test(session.runId)
          ? { trigger_run_id: session.runId }
          : {}),
      }),
    });
    after(async () => {
      try {
        await phLogger.flush();
      } catch {
        /* Optional delivery cannot alter the response. */
      }
    });
  } catch {
    /* Keep input, grants, notes, session names, frames and raw errors private. */
  }
  return response;
};

export const GET = withServiceQueryRecovery(async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  let resolved: Awaited<ReturnType<typeof resolveSession>>;
  let sessionId: string | undefined;
  let stage: PreviewGetStage = "resolve_session";
  let captureContext: BrowserCaptureFailureContext | undefined;
  let negotiatedDeferrals: NegotiatedPreviewDeferrals | undefined;
  try {
    sessionId = (await params).sessionId;
    resolved = await resolveSession(request, sessionId);
  } catch (error) {
    return error instanceof BrowserAuthenticationError
      ? json({ state: "unauthorized" }, 401)
      : unavailableGet(error, stage, request, sessionId);
  }
  if (!resolved) return json({ state: "expired" }, 404);
  try {
    stage = "connect_sandbox";
    const sandbox = await connectBrowserSandbox(resolved.session, {
      observeLookupFailure: true,
    });
    stage = "read_active_session";
    const browserSessionName = await getActiveBrowserSessionName(
      sandbox,
      resolved.session,
    );
    if (
      resolved.session.state === "human" &&
      resolved.session.controlledSessionName !== browserSessionName
    )
      return json({ state: "stale" }, 409);
    const query = request.nextUrl.searchParams;
    const fresh = query.get("fresh") === "1";
    const passiveAgentRefresh =
      fresh &&
      resolved.session.state === "agent" &&
      resolved.session.runActive === true;
    const optedIn = (param: string) => {
      const values = query.getAll(param);
      return values.length === 1 && values[0] === "1";
    };
    const deferDuringWait =
      passiveAgentRefresh && optedIn(PREVIEW_DEFER_WAIT_PARAM);
    const deferDuringOpen =
      passiveAgentRefresh && optedIn(PREVIEW_DEFER_OPEN_PARAM);
    negotiatedDeferrals = deferDuringOpen
      ? deferDuringWait
        ? "both"
        : "open"
      : deferDuringWait
        ? "wait"
        : "neither";
    stage = "capture_frame";
    let frame: Awaited<ReturnType<typeof captureBrowserFrame>> | undefined;
    let deferralReason: PreviewDeferralReason | undefined;
    let setupCondition: SetupOnlyCondition | undefined;
    try {
      frame = await captureBrowserFrame(
        sandbox,
        resolved.session,
        browserSessionName,
        fresh,
        undefined,
        (context) => {
          captureContext = context;
        },
        {
          recognizeClosed: true,
          observeStatusProgress: true,
          ...(sampleStatusSuccess(request) &&
            (fresh
              ? {
                  onStatusSuccess: (control) =>
                    recordStatusSuccess(control, false),
                }
              : {
                  onOwnedStatusSuccess: (control) =>
                    recordStatusSuccess(control, true),
                })),
          observeFreshStat: true,
          observeFrameBridgeSdkPhase: true,
          ...(deferDuringWait && { deferDuringWait: true }),
          ...(deferDuringOpen && { deferDuringOpen: true }),
          // Display-only: input always installs a separate POST take frame first.
          ...(passiveAgentRefresh && { freshScreenshotOnly: true }),
        },
      );
    } catch (error) {
      if (error instanceof BrowserPreviewRefreshDeferred) {
        const allowed =
          error.reason === "open"
            ? deferDuringOpen
            : error.reason === "wait" && deferDuringWait;
        if (!allowed) throw error;
        deferralReason = error.reason;
      } else {
        if (
          fresh ||
          resolved.session.state !== "agent" ||
          resolved.session.runActive !== true ||
          (error instanceof BrowserPreviewUnavailable &&
            error.state === "closed")
        )
          throw error;
        setupCondition = setupOnlyCaptureCondition(captureContext);
        if (!setupCondition) throw error;
      }
    }
    stage = "verify_active_session";
    if (
      (await getActiveBrowserSessionName(sandbox, resolved.session)) !==
      browserSessionName
    )
      return json({ state: "stale" }, 409);
    if (frame === undefined) {
      if (setupCondition) {
        recordPreviewPending(request, "setup_only", setupCondition);
        return json({ state: "loading" }, 202);
      }
      const response = json(
        {
          state: resolved.session.state,
          refreshDeferred: true,
          ...(deferralReason === "open" && { refreshDeferredReason: "open" }),
        },
        202,
      );
      if (deferralReason) recordPreviewPending(request, deferralReason);
      return response;
    }
    const controlBlocked = isBrowserControlBlocked(sandbox)
      ? { controlBlocked: true }
      : {};
    const frameImage = typeof frame.image === "string" ? frame.image : "";
    const frameHash = createHash("sha256").update(frameImage).digest("hex");
    const etagDigest = createHash("sha256")
      .update(
        JSON.stringify([
          resolved.session.state,
          browserSessionName,
          frame.width ?? 0,
          frame.height ?? 0,
          frameHash,
        ]),
      )
      .digest("hex")
      .slice(0, 32);
    const etag = `"${etagDigest}"`;
    const frameHeaders = {
      ETag: etag,
      "Cache-Control": "private, no-cache",
    };
    if (etagMatches(request.headers?.get?.("if-none-match") ?? null, etag)) {
      return new NextResponse(null, { status: 304, headers: frameHeaders });
    }
    const requestedFrameHash = parseIfFrameHash(query);
    if (requestedFrameHash && requestedFrameHash === frameHash) {
      const { image: _omitted, ...frameMeta } = frame;
      return json(
        {
          state: resolved.session.state,
          frame: frameMeta,
          frameHash,
          frameUnchanged: true,
          now: Date.now(),
          ...controlBlocked,
        },
        200,
        frameHeaders,
      );
    }
    return json(
      {
        state: resolved.session.state,
        frame,
        frameHash,
        now: Date.now(),
        ...controlBlocked,
      },
      200,
      frameHeaders,
    );
  } catch (error) {
    const session = resolved.session;
    const activeSessionRead =
      stage === "read_active_session" ||
      (stage === "verify_active_session" &&
        request.nextUrl.searchParams.get("fresh") === "1")
        ? browserSessionReadFailureContext(error)
        : undefined;
    const missingActiveSession =
      activeSessionRead?.active_session_read_diagnostic_version === 1 &&
      activeSessionRead.active_session_read_error_kind === "file_not_found";
    const missingFreshFrame =
      stage === "capture_frame" &&
      captureContext?.capture_stage === "fresh_read" &&
      captureContext.capture_fresh_read_diagnostic_version === 1 &&
      captureContext.capture_fresh_read_phase === "sdk_read" &&
      captureContext.capture_fresh_read_error_kind === "file_not_found";
    const missingSocketAfterSelectedClose =
      stage === "capture_frame" &&
      request.nextUrl.searchParams.get("fresh") === "1" &&
      hasRecentSelectedCloseReceipt(captureContext);
    // Only this exact path reports how its reread ended; "skipped" until attempted.
    let selectedCloseReread: SelectedCloseReread | undefined =
      missingSocketAfterSelectedClose ? "skipped" : undefined;
    if (
      (missingActiveSession ||
        missingFreshFrame ||
        missingSocketAfterSelectedClose) &&
      session.state === "agent" &&
      session.runActive === true &&
      serviceKey &&
      request.signal &&
      !request.signal.aborted
    ) {
      // Owner cleanup can remove the selection, frame or socket before the close
      // is visible. Only the existing ownership-scoped query can confirm that close.
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(1_500),
      ]);
      let rereadReturned = false;
      try {
        const current = await getConvexClient(signal).query(
          api.browserHandoffs.getForBackend,
          {
            serviceKey,
            userId: resolved.userId,
            sessionId: session.sessionId,
            allowEnded: true,
          },
        );
        rereadReturned = true;
        if (
          !signal.aborted &&
          current?.state === "closed" &&
          current.runActive === false &&
          current.sessionId === session.sessionId &&
          current.runId === session.runId &&
          current.userId === resolved.userId
        ) {
          return json({ state: "closed" }, 410);
        }
        if (missingSocketAfterSelectedClose)
          selectedCloseReread = signal.aborted
            ? "aborted"
            : current?.sessionId === session.sessionId &&
                current.runId === session.runId &&
                current.userId === resolved.userId &&
                current.runActive === true &&
                typeof current.state === "string" &&
                current.state !== "closed"
              ? "still_active"
              : "unconfirmed";
      } catch {
        // Retain the original capture failure if closure cannot be confirmed.
        // A returned row whose checks threw reports nothing rather than a guess.
        if (missingSocketAfterSelectedClose)
          selectedCloseReread = rereadReturned
            ? undefined
            : signal.aborted
              ? "aborted"
              : "failed";
      }
    }
    return unavailableGet(
      error,
      stage,
      request,
      sessionId,
      resolved.session,
      captureContext,
      negotiatedDeferrals,
      selectedCloseReread,
    );
  }
});

type BrowserAction = {
  action?: unknown;
  browserSessionName?: unknown;
  grant?: unknown;
  input?: unknown;
  inputs?: unknown;
  width?: unknown;
  height?: unknown;
  requestId?: unknown;
  note?: unknown;
  saveLogin?: unknown;
};

type SaveLoginRequest = {
  name: string;
  accountRole: string;
  origins: string[];
  checkPath?: string;
  identityMarker?: string;
  scope: "personal" | "project";
  replaceSavedLoginId?: Id<"saved_logins">;
};

/** Shape only: the backend owns the field rules and reports their messages. */
function parseSaveLogin(value: unknown): SaveLoginRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const save = value as Record<string, unknown>;
  const optional = (key: string) =>
    save[key] === undefined || typeof save[key] === "string";
  if (
    typeof save.name !== "string" ||
    typeof save.accountRole !== "string" ||
    !Array.isArray(save.origins) ||
    !save.origins.every((origin) => typeof origin === "string") ||
    (save.scope !== "personal" && save.scope !== "project") ||
    !optional("checkPath") ||
    !optional("identityMarker") ||
    !optional("replaceSavedLoginId")
  )
    return null;
  return {
    name: save.name,
    accountRole: save.accountRole,
    origins: save.origins as string[],
    scope: save.scope,
    ...(save.checkPath !== undefined && {
      checkPath: save.checkPath as string,
    }),
    ...(save.identityMarker !== undefined && {
      identityMarker: save.identityMarker as string,
    }),
    ...(save.replaceSavedLoginId !== undefined && {
      replaceSavedLoginId: save.replaceSavedLoginId as Id<"saved_logins">,
    }),
  };
}

const savedLoginMessage = (error: unknown) =>
  error instanceof ConvexError &&
  typeof error.data === "object" &&
  error.data !== null &&
  error.data.code === "VALIDATION_ERROR" &&
  typeof error.data.message === "string"
    ? error.data.message
    : null;

/**
 * Apply authenticated browser controls with the existing grant, rollback and
 * response contracts. Failure telemetry uses the resolved session snapshot;
 * it never rereads ownership or records private control payloads.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const processingStartedAt = performance.now();
  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(request.url).origin)
    return json({ error: "Invalid origin" }, 403);
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return json({ error: "JSON required" }, 415);
  let body: BrowserAction;
  try {
    if (Number(request.headers.get("content-length") ?? 0) > 10_000)
      return json({ error: "Input too large" }, 413);
    const reader = request.body?.getReader();
    if (!reader) return json({ error: "Invalid input" }, 400);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 10_000) {
          void reader.cancel().catch(() => undefined);
          return json({ error: "Input too large" }, 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    body = JSON.parse(
      new TextDecoder().decode(Buffer.concat(chunks)),
    ) as BrowserAction;
  } catch {
    return json({ error: "Invalid input" }, 400);
  }
  if (!body || typeof body !== "object")
    return json({ error: "Invalid input" }, 400);
  let resolved: Awaited<ReturnType<typeof resolveSession>>;
  let sessionId: string | undefined;
  let stage: PreviewPostStage = "resolve_session";
  try {
    sessionId = (await params).sessionId;
    resolved = await resolveSession(
      request,
      sessionId,
      body.action === "resume",
    );
  } catch (error) {
    return error instanceof BrowserAuthenticationError
      ? json({ error: "Unauthorized" }, 401)
      : unavailablePost(error, stage, request, sessionId, body.action);
  }
  if (!resolved || !serviceKey) return json({ state: "expired" }, 404);
  const { session, userId } = resolved;
  const scope = { serviceKey, userId, sessionId: session.sessionId };
  const convex = getConvexClient();

  if (body.action === "exposure") {
    const first = await convex.mutation(
      api.browserHandoffs.markExposedForBackend,
      scope,
    );
    if (first) {
      phLogger.event("agent_browser_preview_exposed", {
        userId,
        chat_id: session.chatId,
        trigger_run_id: session.runId,
        agent_id: session.agentId,
      });
      after(() => phLogger.flush());
    }
    return json({ ok: true });
  }

  if (body.action === "take") {
    if (
      !["agent", "waiting", "recovery"].includes(session.state) ||
      typeof body.browserSessionName !== "string" ||
      body.browserSessionName.length > 80
    )
      return json({ state: "stale" }, 409);
    const grant = randomBytes(32).toString("base64url");
    const wasPaused = session.state === "recovery";
    const claimed = await convex.mutation(
      api.browserHandoffs.beginTakeoverForBackend,
      {
        ...scope,
        grant,
      },
    );
    if (!claimed) return json({ state: "stale" }, 409);
    let paused = false;
    let captureContext: BrowserCaptureFailureContext | undefined;
    let inputContext: BrowserInputFailureContext | undefined;
    try {
      stage = "connect_sandbox";
      const sandbox = await connectBrowserSandbox(session);
      if (isBrowserControlBlocked(sandbox))
        throw new BrowserPreviewUnavailable("disconnected");
      stage = "read_active_session";
      if (
        (await getActiveBrowserSessionName(sandbox, session)) !==
        body.browserSessionName
      )
        throw new BrowserPreviewUnavailable("closed");
      stage = "pause_browser";
      await setAgentBrowserPaused(sandbox, session, true);
      paused = true;
      stage = "verify_active_session";
      if (
        (await getActiveBrowserSessionName(sandbox, session)) !==
        body.browserSessionName
      )
        throw new BrowserPreviewUnavailable("closed");
      // A previous grant may have disconnected while dragging. Drain its
      // accepted input and release the pointer before exposing a new grant.
      stage = "drain_relays";
      await stopBrowserRelays(sandbox, session);
      stage = "read_stream_port";
      const streamPort = await getPrivateStreamPort(
        sandbox,
        session,
        body.browserSessionName,
      );
      stage = "release_pointer";
      await sendBrowserInput(
        sandbox,
        session,
        body.browserSessionName,
        [
          {
            type: "input_mouse",
            eventType: "mouseReleased",
            x: 0,
            y: 0,
            button: "left",
          },
        ],
        streamPort,
        (context) => {
          inputContext = context;
        },
      );
      // Both jobs use the same paused browser. Drain both before rollback so
      // a late relay cannot outlive a failed capture and reopen revoked input.
      stage = "capture_and_relay";
      const [capture, relay] = await Promise.allSettled([
        captureBrowserFrame(
          sandbox,
          session,
          body.browserSessionName,
          true,
          streamPort,
          (context) => {
            captureContext = context;
          },
          { freshScreenshotOnly: true },
        ),
        startBrowserRelay(
          sandbox,
          session,
          body.browserSessionName,
          grant,
          origin,
          streamPort,
        ),
      ]);
      if (capture.status === "rejected") {
        stage = "capture_frame";
        throw capture.reason;
      }
      if (relay.status === "rejected") {
        stage = "start_relay";
        throw relay.reason;
      }
      const frame = capture.value;
      const relayUrl = relay.value;
      stage = "finish_takeover";
      const active = await convex.mutation(
        api.browserHandoffs.finishTakeoverForBackend,
        {
          ...scope,
          grant,
          browserSessionName: body.browserSessionName,
        },
      );
      if (!active) throw new BrowserPreviewUnavailable("closed");
      phLogger.event("agent_browser_human_control_started", {
        userId,
        chat_id: session.chatId,
        trigger_run_id: session.runId,
        agent_id: session.agentId,
      });
      after(() => phLogger.flush());
      return json({ state: "human", grant, frame, relayUrl });
    } catch (error) {
      if (paused) {
        try {
          const sandbox = await connectBrowserSandbox(session);
          await stopBrowserRelays(sandbox, session, grant);
          if (!wasPaused) {
            await setAgentBrowserPaused(sandbox, session, false);
            paused = false;
          }
        } catch {
          // Keep the recovery state if the gate cannot be reopened safely.
        }
      }
      await convex.mutation(api.browserHandoffs.abortTakeoverForBackend, {
        ...scope,
        grant,
        paused: paused || wasPaused,
      });
      return unavailablePost(
        error,
        stage,
        request,
        sessionId,
        body.action,
        session,
        false,
        { context: captureContext, inputContext },
      );
    }
  }

  if (body.action === "resume") {
    if (
      typeof body.requestId !== "string" ||
      !/^[a-f0-9-]{36}$/.test(body.requestId) ||
      (body.note !== undefined &&
        (typeof body.note !== "string" || body.note.length > 4000))
    )
      return json({ error: "Invalid handoff note" }, 400);
    const saveNote = () =>
      convex.mutation(api.browserHandoffs.saveExitNoteForBackend, {
        ...scope,
        requestId: body.requestId as string,
        note: (body.note as string | undefined) ?? "",
      });
    const saveLogin =
      body.saveLogin === undefined ? undefined : parseSaveLogin(body.saveLogin);
    // Refused before resume begins: the user keeps control and can fix it.
    const saveRefused = (error: string, status: number) =>
      json({ error, saveLoginRejected: true }, status);
    if (saveLogin === null) return saveRefused("Invalid saved login", 400);
    if (saveLogin && !(await isSavedTestLoginsEnabled(userId)))
      // The worker of a run without the flag never takes a save, so a request
      // created now would stay pending.
      return saveRefused("Saved logins are not available", 403);
    if (session.runActive === false || session.state === "agent") {
      try {
        const continuation = await saveNote();
        return json({
          state: session.state,
          restart: !continuation.runActive,
          continuation,
          ...(saveLogin && { loginSave: "unavailable" }),
        });
      } catch {
        return json(
          { error: "Could not save the handoff. Please try again." },
          409,
        );
      }
    }
    if (
      typeof body.browserSessionName !== "string" ||
      body.browserSessionName.length > 80
    )
      return json({ error: "A current browser frame is required" }, 400);
    let loginSave: "requested" | "pending" | undefined;
    let protectedSignInTransition = false;
    if (
      saveLogin &&
      hasSavedLoginRuntimeIsolation() &&
      !session.isolatedBrowser
    ) {
      // A login can be saved only from a session that lived exclusively in the
      // dedicated browser sandbox. Start one at the same target and ask the
      // user to sign in once there while preserving their save fields.
      if (!session.acceptsLoginSaves) {
        return saveRefused(
          "This Agent run cannot save logins. Save it during a new run.",
          409,
        );
      }
      const fallbackOrigin = normalizeAllowedOrigin(saveLogin.origins[0] ?? "");
      if (!fallbackOrigin) {
        return saveRefused("Use http or https sites", 400);
      }
      let targetUrl = `${fallbackOrigin}${saveLogin.checkPath ?? "/"}`;
      try {
        const currentSandbox = await connectBrowserSandbox(session);
        const liveUrl = await getActiveBrowserUrl(
          currentSandbox,
          session,
          body.browserSessionName,
        );
        if (liveUrl && isProtectedUrlAllowed(liveUrl, saveLogin.origins)) {
          targetUrl = liveUrl;
        }
      } catch {
        // Fall back to the first declared origin + optional check path.
      }
      let transitionResult:
        "requested" | "pending" | "unavailable" | "not_taken";
      try {
        transitionResult = await convex.mutation(
          api.browserHandoffs.requestProtectedSignInForBackend,
          {
            ...scope,
            grant: typeof body.grant === "string" ? body.grant : "",
            targetUrl,
            origins: saveLogin.origins,
          },
        );
      } catch (error) {
        const message = savedLoginMessage(error);
        return message
          ? saveRefused(message, 400)
          : saveRefused("Could not save the login. Please try again.", 503);
      }
      if (transitionResult === "unavailable")
        return json({ state: "stale" }, 409);
      if (transitionResult === "not_taken")
        return saveRefused(
          "This Agent run cannot save logins. Save it during a new run.",
          409,
        );
      protectedSignInTransition = true;
    } else if (saveLogin && session.loginSavePending) {
      // An earlier exit attempt recorded it; the worker takes it on resume.
      loginSave = "pending";
    } else if (saveLogin) {
      let requested:
        | "requested"
        | "pending"
        | "unavailable"
        | "not_taken"
        | "requires_protected_signin";
      try {
        requested = await convex.mutation(
          api.browserHandoffs.requestLoginSaveForBackend,
          {
            ...scope,
            grant: typeof body.grant === "string" ? body.grant : "",
            ...saveLogin,
          },
        );
      } catch (error) {
        const message = savedLoginMessage(error);
        return message
          ? saveRefused(message, 400)
          : saveRefused("Could not save the login. Please try again.", 503);
      }
      if (requested === "unavailable") return json({ state: "stale" }, 409);
      // The run's worker started without saved logins and will never take it.
      if (
        requested === "not_taken" ||
        requested === "requires_protected_signin"
      )
        return saveRefused(
          "This Agent run cannot save logins. Save it during a new run.",
          409,
        );
      loginSave = requested;
    }
    const started = await convex.mutation(
      api.browserHandoffs.beginResumeForBackend,
      {
        ...scope,
        ...(protectedSignInTransition && { protectedSignInRequested: true }),
        grant: typeof body.grant === "string" ? body.grant : undefined,
      },
    );
    if (!started) return json({ state: "stale" }, 409);
    let unpaused = false;
    let captureContext: BrowserCaptureFailureContext | undefined;
    let inputContext: BrowserInputFailureContext | undefined;
    let captureFrameAgeExceeded = false;
    try {
      stage = "connect_sandbox";
      const sandbox = await connectBrowserSandbox(session);
      stage = "drain_relays";
      await stopBrowserRelays(sandbox, session);
      stage = "read_active_session";
      if (
        (await getActiveBrowserSessionName(sandbox, session)) !==
        body.browserSessionName
      )
        throw new BrowserPreviewUnavailable("closed");
      // Also cover the HTTP fallback and a vanished relay. The resuming state
      // excludes new input until the pointer is released and a frame is fresh.
      stage = "release_pointer";
      await sendBrowserInput(
        sandbox,
        session,
        body.browserSessionName,
        [
          {
            type: "input_mouse",
            eventType: "mouseReleased",
            x: 0,
            y: 0,
            button: "left",
          },
        ],
        undefined,
        (context) => {
          inputContext = context;
        },
      );
      stage = "capture_frame";
      const frame = await captureBrowserFrame(
        sandbox,
        session,
        body.browserSessionName,
        true,
        undefined,
        (context) => {
          captureContext = context;
        },
        { freshScreenshotOnly: true },
      );
      if (Date.now() - frame.capturedAt > 15_000) {
        captureFrameAgeExceeded = true;
        throw new BrowserPreviewUnavailable("disconnected");
      }
      stage = "save_exit_note";
      const continuation = await saveNote();
      stage = "unpause_browser";
      await setAgentBrowserPaused(sandbox, session, false);
      unpaused = true;
      stage = "finish_resume";
      const resumed = await convex.mutation(
        api.browserHandoffs.finishResumeForBackend,
        scope,
      );
      if (!resumed) throw new BrowserPreviewUnavailable("disconnected");
      phLogger.event("agent_browser_human_control_resumed", {
        userId,
        chat_id: session.chatId,
        trigger_run_id: session.runId,
        agent_id: session.agentId,
      });
      after(() => phLogger.flush());
      return json({
        state: "agent",
        frame,
        continuation,
        restart: false,
        ...(loginSave && { loginSave }),
        ...(protectedSignInTransition && { protectedSignInTransition: true }),
      });
    } catch (error) {
      if (unpaused) {
        try {
          const sandbox = await connectBrowserSandbox(session);
          await setAgentBrowserPaused(sandbox, session, true);
        } catch {
          // The grant is revoked, and the stale resuming state blocks takeover.
        }
      }
      await convex
        .mutation(api.browserHandoffs.abortResumeForBackend, scope)
        .catch(() => undefined);
      return unavailablePost(
        error,
        stage,
        request,
        sessionId,
        body.action,
        session,
        false,
        {
          context: captureContext,
          frameAgeExceeded: captureFrameAgeExceeded,
          inputContext,
        },
      );
    }
  }

  if (typeof body.grant !== "string" || body.grant.length < 32)
    return json({ error: "Control grant required" }, 403);
  if (body.action === "release") {
    const released = await convex.mutation(
      api.browserHandoffs.releaseForBackend,
      {
        ...scope,
        grant: body.grant,
      },
    );
    if (released) {
      try {
        stage = "connect_sandbox";
        const sandbox = await connectBrowserSandbox(session);
        stage = "drain_relays";
        await stopBrowserRelays(sandbox, session, body.grant);
      } catch (error) {
        return unavailablePost(
          error,
          stage,
          request,
          sessionId,
          body.action,
          session,
          true,
        );
      }
    }
    return json(
      { state: released ? "recovery" : "stale" },
      released ? 200 : 409,
    );
  }
  if (body.action === "heartbeat") {
    const lease = Date.now() + 25_000;
    const valid = await convex.mutation(
      api.browserHandoffs.assertGrantForBackend,
      {
        ...scope,
        grant: body.grant,
        renew: true,
      },
    );
    if (valid) {
      try {
        stage = "connect_sandbox";
        const sandbox = await connectBrowserSandbox(session);
        stage = "renew_relay";
        await renewBrowserRelay(sandbox, session, body.grant, lease);
      } catch (error) {
        return unavailablePost(
          error,
          stage,
          request,
          sessionId,
          body.action,
          session,
          true,
        );
      }
    }
    return valid
      ? json({
          state: "human",
          leaseValidForMs: Math.max(0, lease - Date.now()),
          processingDurationMs: Math.max(
            0,
            performance.now() - processingStartedAt,
          ),
        })
      : json({ state: "recovery" }, 409);
  }
  if (body.action === "input" || body.action === "viewport") {
    const resizing = body.action === "viewport";
    if (
      resizing &&
      ![body.width, body.height].every(
        (value) =>
          typeof value === "number" &&
          Number.isInteger(value) &&
          value >= 240 &&
          value <= 2560,
      )
    )
      return json({ error: "Invalid browser viewport" }, 400);
    const events = resizing
      ? []
      : body.inputs !== undefined
        ? normalizeBrowserInputBatch(body.inputs)
        : normalizeBrowserInput(body.input);
    if (!events) return json({ error: "Invalid browser input" }, 400);
    if (!session.controlledSessionName) return json({ state: "recovery" }, 409);
    const inputId = randomBytes(16).toString("hex");
    const valid = await convex.mutation(
      api.browserHandoffs.beginInputForBackend,
      {
        ...scope,
        grant: body.grant,
        inputId,
      },
    );
    if (!valid) return json({ state: "recovery" }, 409);
    let inputContext: BrowserInputFailureContext | undefined;
    let viewportContext: BrowserViewportFailureContext | undefined;
    try {
      stage = "connect_sandbox";
      const sandbox = await connectBrowserSandbox(session);
      stage = "read_active_session";
      if (
        (await getActiveBrowserSessionName(sandbox, session)) !==
        session.controlledSessionName
      )
        return json({ state: "stale" }, 409);
      if (resizing) {
        stage = "resize_viewport";
        const frame = await resizeBrowserViewport(
          sandbox,
          session,
          session.controlledSessionName,
          body.width as number,
          body.height as number,
          (context) => {
            viewportContext = context;
          },
        );
        return json({ frame });
      }
      stage = "send_input";
      await sendBrowserInput(
        sandbox,
        session,
        session.controlledSessionName,
        events,
        undefined,
        (context) => {
          inputContext = context;
        },
      );
      return json({ ok: true });
    } catch (error) {
      return unavailablePost(
        error,
        stage,
        request,
        sessionId,
        body.action,
        session,
        false,
        { inputContext, viewportContext },
      );
    } finally {
      await convex
        .mutation(api.browserHandoffs.finishInputForBackend, {
          ...scope,
          inputId,
        })
        .catch(() => undefined);
    }
  }
  return json({ error: "Unknown action" }, 400);
}
