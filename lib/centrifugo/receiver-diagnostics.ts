import type { IsolatedOperationPhase } from "./dispatch-operation";
import {
  CentrifugoServerApiError,
  type CentrifugoUncertainStage,
} from "./server-api";

type ReceiverState = {
  sequence: number;
  terminalReceived: boolean;
  cancelRequested: boolean;
  dispatched: boolean;
};

export type ReceiverCleanupReason =
  | "terminal_ack_published"
  | "legacy_terminal"
  | "canceled"
  | "cancel_failed"
  | "deadline"
  | "output_unavailable"
  | "unsequenced_error"
  | "sequence_gap"
  | "recovery_incomplete"
  | "subscription_error"
  | "unsubscribed"
  | "presence_missing"
  | "dispatch_failed"
  | "disconnected"
  | "client_error"
  // The same session returned without this command's output.
  | "unreconciled";

/** Which wait timed out after command publication started. */
export type DispatchUncertainReason =
  "publish_timeout" | "operation_ready_timeout";

export const PUBLISH_UNCERTAIN_STAGES = [
  "request_timeout",
  "request_transport",
  "http_5xx",
  "response_timeout",
  "response_unreadable",
] as const satisfies readonly CentrifugoUncertainStage[];

/** Where a Server API publish lost its outcome; never whether it was received. */
export type PublishUncertainty = {
  dispatch_uncertain_stage_v1?: CentrifugoUncertainStage;
  /** Only with stage `http_5xx`. */
  dispatch_uncertain_http_status_v1?: number;
};

/** Reads only own data properties of the typed error, so no getter runs, and
 * returns only allowlisted values. */
function publishUncertainty(error: unknown): PublishUncertainty {
  try {
    if (!(error instanceof CentrifugoServerApiError)) return {};
    const own = (key: "uncertainStage" | "status"): unknown =>
      Object.getOwnPropertyDescriptor(error, key)?.value;
    const value = own("uncertainStage");
    const stage = PUBLISH_UNCERTAIN_STAGES.find((known) => known === value);
    if (!stage) return {};
    const status = stage === "http_5xx" ? own("status") : undefined;
    return {
      dispatch_uncertain_stage_v1: stage,
      ...(typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 500 &&
        status <= 599 && { dispatch_uncertain_http_status_v1: status }),
    };
  } catch {
    // Observability must not change command delivery or cleanup.
    return {};
  }
}

const ATTACHMENT_LOCAL_COPY_OWNER_STAGES = [
  "shell_detection",
  "source_native_path_conversion",
  "destination_native_path_conversion",
  "directory_and_copy",
] as const;
/** The local-copy step that issued this command; not its outcome or cause.
 * Server-internal: never forwarded to a provider SDK or the Desktop host. */
export type AttachmentLocalCopyOwnerStage =
  (typeof ATTACHMENT_LOCAL_COPY_OWNER_STAGES)[number];

/** Server-side, content-free counterpart to Desktop sender settlement telemetry.
 * A published cursor proves broker acceptance, not receipt by the sender.
 * Bound transition logs independently of retries; always retain final counters.
 */
export function createReceiverDiagnostics(
  context: {
    commandId: string;
    triggerRunId?: string;
    enabled: boolean;
    /** What the server asked Desktop to do; not the native lifetime or receipt. */
    requestedBackground?: boolean;
    /** Requested execution budget, excluding any receiver delivery allowance. */
    requestedTimeoutMs?: number;
    /** Local-copy step that issued this command, when one did. */
    attachmentLocalCopyOwnerStage?: AttachmentLocalCopyOwnerStage;
  },
  state: () => ReceiverState,
) {
  const started = Date.now();
  let startRecorded = false;
  // Closed group: omitted entirely unless the stage is a known value.
  const copyOwner = () => {
    try {
      const stage: unknown = context.attachmentLocalCopyOwnerStage;
      return ATTACHMENT_LOCAL_COPY_OWNER_STAGES.some((known) => known === stage)
        ? {
            attachment_local_copy_owner_version: 1,
            attachment_local_copy_owner_stage: stage as string,
          }
        : {};
    } catch {
      return {};
    }
  };
  // Closed group: omitted entirely unless both requested values are valid.
  const requestIntent = () => {
    try {
      const background: unknown = context.requestedBackground;
      const timeoutMs: unknown = context.requestedTimeoutMs;
      if (
        typeof background !== "boolean" ||
        typeof timeoutMs !== "number" ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0
      )
        return {};
      return {
        request_intent_version: 1,
        request_background: background,
        request_timeout_ms: timeoutMs,
      };
    } catch {
      return {};
    }
  };
  let transitions = 0;
  let suppressed = 0;
  let closed = false;
  let generation = 0;
  let ackAttempts = 0;
  let resumeAttempts = 0;
  let publishFailures = 0;
  let lastPublishedSequence = -1;
  let terminalType: "exit" | "error" | undefined;
  let cancelConfirmed: boolean | undefined;
  let lastPublishError: "timeout" | "other" | undefined;
  let dispatchPhase: IsolatedOperationPhase | "not_started" | "uncertain" =
    "not_started";
  let uncertainReason: DispatchUncertainReason | undefined;
  let uncertainPublish: PublishUncertainty | undefined;
  const uncertainty = () =>
    uncertainReason
      ? {
          dispatch_uncertain_version: 1,
          dispatch_uncertain_reason: uncertainReason,
          ...uncertainPublish,
        }
      : {};
  // Set only by a matching readiness reply after a readiness timeout.
  let lateReadyObserved = false;
  const lateReady = () =>
    uncertainReason === "operation_ready_timeout"
      ? {
          late_operation_ready_v1: lateReadyObserved
            ? "observed"
            : "not_observed",
        }
      : {};
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const emit = (
    phase: string,
    details: Record<string, string | number | boolean | undefined> = {},
    final = false,
  ) => {
    if (!context.enabled || closed) return;
    if (!final && transitions++ >= 12) {
      suppressed++;
      return;
    }
    try {
      const s = state();
      console.info(
        JSON.stringify({
          event: "desktop_command_receiver",
          schema_version: 1,
          command_id: context.commandId,
          trigger_run_id: context.triggerRunId,
          phase,
          elapsed_ms: Date.now() - started,
          subscription_generation: generation,
          last_received_sequence: s.sequence,
          terminal_received: s.terminalReceived,
          cancel_requested: s.cancelRequested,
          command_dispatched: s.dispatched,
          last_published_sequence: lastPublishedSequence,
          ack_attempts: ackAttempts,
          resume_attempts: resumeAttempts,
          cursor_publish_failures: publishFailures,
          suppressed_transitions: suppressed,
          terminal_type: terminalType,
          cancel_confirmed: cancelConfirmed,
          last_cursor_publish_error: lastPublishError,
          ...details,
        }),
      );
    } catch {
      // Observability must not change command delivery or cleanup.
    }
  };
  return {
    start() {
      const first = !startRecorded;
      startRecorded = true;
      emit(
        "started",
        first && context.enabled ? { ...requestIntent(), ...copyOwner() } : {},
      );
      if (context.enabled && !closed && !waitTimer) {
        // One passive snapshot before a web request's platform deadline.
        waitTimer = setTimeout(() => {
          emit("command_wait", {
            dispatch_phase: dispatchPhase,
            ...uncertainty(),
          });
        }, 10_000);
      }
    },
    dispatchPhase(phase: IsolatedOperationPhase) {
      dispatchPhase = phase;
    },
    subscribed(recovered: boolean) {
      generation++;
      emit("subscribed", { recovered });
    },
    transition(
      phase:
        | "subscribing"
        | "connected"
        | "cancel_requested"
        | "sequence_gap"
        | "subscription_retry"
        | "client_retry",
    ) {
      emit(phase);
    },
    /** `error` only refines a publish timeout; it is never retained or logged.
     * Its finite values are kept even when transition logs are disabled. */
    dispatchUncertain(reason: DispatchUncertainReason, error?: unknown) {
      dispatchPhase = "uncertain";
      uncertainReason = reason;
      uncertainPublish =
        !closed && reason === "publish_timeout"
          ? publishUncertainty(error)
          : undefined;
      emit("dispatch_uncertain", uncertainty());
    },
    /** This receiver's finite publish uncertainty, if any. Logged here only
     * when transition logs are enabled. */
    publishUncertainty: () => uncertainPublish,
    /** An `operation_ready` reply on this command's own receiver. Records
     * only that one arrived after the readiness wait timed out; it implies
     * nothing about execution or cancellation. Reads only an own data
     * property, so a getter or throwing value is never observed. */
    operationReady(data: unknown) {
      if (
        !context.enabled ||
        closed ||
        lateReadyObserved ||
        uncertainReason !== "operation_ready_timeout" ||
        typeof data !== "object" ||
        data === null
      )
        return;
      try {
        const id = Object.getOwnPropertyDescriptor(data, "commandId");
        lateReadyObserved =
          id !== undefined && "value" in id && id.value === context.commandId;
      } catch {
        // Fail closed: an unreadable reply is not evidence of readiness.
      }
    },
    cursorAttempt(resume: boolean) {
      if (resume) resumeAttempts++;
      else ackAttempts++;
    },
    terminal(type: "exit" | "error") {
      terminalType = type;
      emit("terminal_received");
    },
    cancelResult(confirmed: boolean) {
      cancelConfirmed = confirmed;
      emit("cancel_result");
    },
    cursorResult(
      resume: boolean,
      sequence: number,
      ok: boolean,
      timeout = false,
    ) {
      if (ok) lastPublishedSequence = Math.max(lastPublishedSequence, sequence);
      else {
        publishFailures++;
        lastPublishError = timeout ? "timeout" : "other";
      }
      // Routine prefix ACKs only update counters; retain failure/resume/terminal evidence.
      if (!ok || resume || state().terminalReceived)
        emit(ok ? "cursor_published" : "cursor_publish_failed", {
          cursor: resume ? "resume" : "ack",
          sequence,
        });
    },
    finish(reason: ReceiverCleanupReason) {
      clearTimeout(waitTimer);
      emit("cleanup", { reason, ...uncertainty(), ...lateReady() }, true);
      closed = true;
    },
  };
}
