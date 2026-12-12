import { v4 as uuidv4 } from "uuid";
import { sampleDiagnosticOperation } from "./diagnostic-sampling";
import {
  captureQueuedAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
  subscribeAuthenticatedAnalytics,
} from "./client";
import type { AcknowledgedCommandSettlement } from "@/packages/local/src/acknowledged-command-output";
import {
  isDesktopAckAge,
  isDesktopAckStopSource,
  type DesktopAckStopSource,
} from "./desktop-ack-privacy";
import {
  readNativeAuthorizationCause,
  readNativeAuthorizationConnector,
  readNativeAuthorizationDiagnostic,
  readNativeAuthorizationIo,
  readNativeAuthorizationMitigation,
  readNativeAuthorizationResponse,
  readNativeAuthorizationResponseRead,
  readNativeAuthorizationResponseReadTiming,
  readNativeAuthorizationTransport,
  type NativeAuthorizationCauseDiagnostic,
  type NativeAuthorizationConnectorDiagnostic,
  type NativeAuthorizationDiagnostic,
  type NativeAuthorizationIoDiagnostic,
  type NativeAuthorizationMitigationDiagnostic,
  type NativeAuthorizationResponseDiagnostic,
  type NativeAuthorizationResponseReadDiagnostic,
  type NativeAuthorizationResponseReadTimingDiagnostic,
  type NativeAuthorizationTransportDiagnostic,
} from "./native-authorization-diagnostics";
import {
  readDesktopTerminalErrorDiagnostic,
  type DesktopTerminalErrorDiagnostic,
} from "./desktop-terminal-error-diagnostics";
import {
  readDesktopInvocationAdmissionDiagnostic,
  readDesktopInvocationRejectionDiagnostic,
  readDesktopInvocationSpawnHintDiagnostic,
  readDesktopInvocationUnknownDiagnostic,
  readDesktopStreamFenceDiagnostic,
  readDesktopStreamFenceProcessErrorSourceDiagnostic,
  readDesktopStreamFenceRendererCancelDiagnostic,
  readDesktopStreamFenceWindowsLeaderWaitDiagnostic,
  type DesktopInvocationAdmissionDiagnostic,
  type DesktopInvocationRejectionDiagnostic,
  type DesktopInvocationSpawnHintDiagnostic,
  type DesktopInvocationUnknownDiagnostic,
  type DesktopStreamFenceDiagnostic,
  type DesktopStreamFenceProcessErrorSourceDiagnostic,
  type DesktopStreamFenceRendererCancelDiagnostic,
  type DesktopStreamFenceWindowsLeaderWaitDiagnostic,
} from "./desktop-invocation-rejection-diagnostics";

interface DesktopAckContext {
  connectionId: string | null;
  commandId: string;
  chatId?: string;
  triggerRunId?: string;
}

type DesktopAckSettlement = Readonly<AcknowledgedCommandSettlement> & {
  terminalExitCode?: number | null;
  /** Same-invocation native send receipt; only for a terminal error. */
  nativeAuthorization?: NativeAuthorizationDiagnostic;
  /** Same-invocation closed IO cause; only joined to a valid send receipt. */
  nativeAuthorizationCause?: NativeAuthorizationCauseDiagnostic;
  /** Same-invocation transport detail; only joined to a valid send receipt. */
  nativeAuthorizationTransport?: NativeAuthorizationTransportDiagnostic;
  /** Same first IO error's supplement; only joined to valid send, cause and
   * unmapped transport groups that describe it. */
  nativeAuthorizationIo?: NativeAuthorizationIoDiagnostic;
  /** Same send failure's connector snapshot; only joined to a valid send
   * receipt. */
  nativeAuthorizationConnector?: NativeAuthorizationConnectorDiagnostic;
  /** Same-invocation approval rejection; independent of the send groups. */
  nativeAuthorizationResponse?: NativeAuthorizationResponseDiagnostic;
  /** Same response's mitigation marker; only joined to a valid response. */
  nativeAuthorizationMitigation?: NativeAuthorizationMitigationDiagnostic;
  /** Same response's failed JSON read; only joined to a valid `json_error`
   * response. */
  nativeAuthorizationResponseRead?: NativeAuthorizationResponseReadDiagnostic;
  /** Same read timeout's timing; only joined to a valid `timeout` read, its
   * 2xx `json_error` response and an `authorization_response_invalid`
   * rejection class. */
  nativeAuthorizationResponseReadTiming?: NativeAuthorizationResponseReadTimingDiagnostic;
  /** Same invocation's first terminal error source; only for a terminal error. */
  terminalError?: DesktopTerminalErrorDiagnostic;
  /** The same invocation's rejection message class; only joined to a valid
   * `invocation_rejected` terminal error kind. */
  invocationRejection?: DesktopInvocationRejectionDiagnostic;
  /** The same message's admission class; only joined to a valid
   * `execution_admission` rejection class. */
  invocationAdmission?: DesktopInvocationAdmissionDiagnostic;
  /** The same message's OS code hint; only joined to a valid `spawn_failed`
   * rejection class from a selected native command set. */
  invocationSpawnHint?: DesktopInvocationSpawnHintDiagnostic;
  /** The same message's closed unknown class; only joined to a valid
   * `unknown` rejection class from the authorized command set. */
  invocationUnknown?: DesktopInvocationUnknownDiagnostic;
  /** The native stream fence's first origin; only joined to a valid
   * authorized `lifecycle_stop_unconfirmed` unknown class. Its cleanup
   * failure is reported only for `owner_stop_requested` on an acknowledged
   * terminal. Beside its `cancel_ipc` stop request source, a runless
   * command's renderer cancel attempt pair rides the same carrier. A Darwin
   * stop's source and final group probe ride it only beside `tree_unconfirmed`. */
  streamFence?: DesktopStreamFenceDiagnostic &
    Partial<
      DesktopStreamFenceRendererCancelDiagnostic &
        DesktopStreamFenceWindowsLeaderWaitDiagnostic &
        DesktopStreamFenceProcessErrorSourceDiagnostic
    >;
};

/** Start/final cohort rate. Diagnostic finals outside it are still emitted
 * with an inclusion probability of 1; summaries count every command. */
const DETAIL_SAMPLE_RATE = 0.001;
/** Ordinary command results (success, no match, usage error). An exit code is
 * not delivery evidence, so these stay routine at any duration; the summary
 * still counts nonzero and slow commands. */
const ROUTINE_EXIT_CODES: ReadonlySet<number> = new Set([0, 1, 2]);
const SLOW_COMMAND_MS = 30_000;
const SUMMARY_FLUSH_MS = 5 * 60_000;

const emptyCounts = () => ({
  startedCount: 0,
  settledCount: 0,
  acknowledgedCount: 0,
  canceledCount: 0,
  incompleteCount: 0,
  terminalErrorCount: 0,
  nonzeroExitCount: 0,
  slowCount: 0,
  retryEvidenceCount: 0,
  retryEvidenceAcknowledgedCount: 0,
  bufferLimitCount: 0,
  deadlineExceededCount: 0,
  ownershipLostCount: 0,
  stoppedCount: 0,
  publishFailureCount: 0,
  replayCount: 0,
  resumeCount: 0,
});

/** Unsampled delivery counters, sampled pairs, and all exceptional finals.
 * Owned by one bridge; never retain command contents or an unbounded ID map.
 */
export class DesktopAckTelemetry {
  private owner: string | null = null;
  private generation = 0;
  private sessionId = "";
  private sequence = 0;
  private properties: Record<string, unknown> = {};
  private counts = emptyCounts();
  private pending = 0;
  private pendingAtStart = 0;
  private windowStartedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  private onPageHide = () => this.flush();
  private onVisibility = () => {
    if (document.visibilityState === "hidden") this.flush();
  };

  private markActivity() {
    if (this.counts.startedCount === 0 && this.counts.settledCount === 0)
      this.windowStartedAt = Date.now();
  }

  private scheduleFlush() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, SUMMARY_FLUSH_MS);
  }

  private capture(
    event: string,
    properties: Record<string, unknown>,
    dedupeKey: string,
  ) {
    if (!this.owner || getIdentifiedAnalyticsUserId() !== this.owner)
      return false;
    try {
      return captureQueuedAuthenticatedEvent({ event, properties, dedupeKey });
    } catch {
      return false;
    }
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.owner || getIdentifiedAnalyticsUserId() !== this.owner) {
      this.reset();
      return;
    }
    if (this.counts.startedCount === 0 && this.counts.settledCount === 0)
      return;
    if (
      this.capture(
        "desktop_ack_delivery_summary",
        {
          ...this.properties,
          ...this.counts,
          telemetrySessionId: this.sessionId,
          windowSequence: this.sequence,
          telemetry_sample_rate: 1,
          pendingAtStart: this.pendingAtStart,
          pendingAtEnd: this.pending,
          windowStartedAt: new Date(this.windowStartedAt).toISOString(),
          windowEndedAt: new Date().toISOString(),
        },
        `${this.sessionId}:${this.sequence}`,
      )
    ) {
      this.sequence++;
      this.counts = emptyCounts();
      this.pendingAtStart = this.pending;
      this.windowStartedAt = Date.now();
    } else {
      this.scheduleFlush();
    }
  }

  private reset() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (typeof window !== "undefined")
      window.removeEventListener("pagehide", this.onPageHide);
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onVisibility);
    this.owner = null;
    this.counts = emptyCounts();
    this.pending = this.pendingAtStart = 0;
    this.generation++;
  }

  dispose() {
    this.flush();
    this.reset();
  }

  start(context: DesktopAckContext) {
    const userId = getIdentifiedAnalyticsUserId();
    if (!userId) return () => {};
    if (
      this.owner !== userId ||
      this.properties.connectionId !== context.connectionId
    ) {
      this.dispose();
      this.owner = userId;
      this.sessionId = uuidv4();
      this.sequence = 0;
      this.windowStartedAt = Date.now();
      const commit = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
      this.properties = {
        schemaVersion: 2,
        outputProtocol: "ack-v1",
        connectionId: context.connectionId,
        ...(/^[a-f0-9]{40}$/i.test(commit ?? "") && {
          hackerai_frontend_build_commit: commit,
        }),
      };
      this.unsubscribe = subscribeAuthenticatedAnalytics(() => {
        if (getIdentifiedAnalyticsUserId() !== this.owner) this.reset();
      });
      if (typeof window !== "undefined")
        window.addEventListener("pagehide", this.onPageHide);
      if (typeof document !== "undefined")
        document.addEventListener("visibilitychange", this.onVisibility);
    }
    const generation = this.generation;
    const dedupeKey = JSON.stringify([context.connectionId, context.commandId]);
    // The same key and hash keep each sampled start paired with its final.
    const sampled = sampleDiagnosticOperation(dedupeKey, DETAIL_SAMPLE_RATE);
    const properties = {
      ...this.properties,
      commandId: context.commandId,
      ...(context.chatId && { chatId: context.chatId }),
      ...(context.triggerRunId && { triggerRunId: context.triggerRunId }),
      telemetry_sampled: sampled,
      telemetry_detail_sample_rate: DETAIL_SAMPLE_RATE,
    };
    this.markActivity();
    this.counts.startedCount++;
    this.pending++;
    this.scheduleFlush();
    if (sampled)
      this.capture(
        "desktop_ack_command_started",
        {
          ...properties,
          telemetry_sample_rate: DETAIL_SAMPLE_RATE,
        },
        dedupeKey,
      );
    let settled = false;
    return (
      result: DesktopAckSettlement,
      stopSource?: DesktopAckStopSource,
    ) => {
      if (settled) return;
      settled = true;
      if (
        generation !== this.generation ||
        getIdentifiedAnalyticsUserId() !== userId
      )
        return;
      const recovery =
        result.publishFailures > 0 ||
        result.replayAttempts > 0 ||
        result.resumeRequests > 0;
      const diagnostic =
        recovery ||
        result.outcome !== "acknowledged" ||
        result.reason !== "terminal_ack" ||
        !result.terminalAcknowledged ||
        result.terminalType !== "exit" ||
        typeof result.terminalExitCode !== "number" ||
        !ROUTINE_EXIT_CODES.has(result.terminalExitCode);
      this.markActivity();
      this.pending--;
      this.counts.settledCount++;
      if (result.outcome === "acknowledged") this.counts.acknowledgedCount++;
      if (result.outcome === "canceled") this.counts.canceledCount++;
      if (result.outcome === "incomplete") this.counts.incompleteCount++;
      if (result.terminalType === "error") this.counts.terminalErrorCount++;
      if (
        typeof result.terminalExitCode === "number" &&
        result.terminalExitCode !== 0
      )
        this.counts.nonzeroExitCount++;
      if (result.durationMs >= SLOW_COMMAND_MS) this.counts.slowCount++;
      if (recovery) {
        this.counts.retryEvidenceCount++;
        if (result.outcome === "acknowledged")
          this.counts.retryEvidenceAcknowledgedCount++;
      }
      if (result.reason === "buffer_limit") this.counts.bufferLimitCount++;
      if (result.reason === "deadline_exceeded")
        this.counts.deadlineExceededCount++;
      if (result.reason === "ownership_lost") this.counts.ownershipLostCount++;
      if (result.reason === "stopped") this.counts.stoppedCount++;
      this.counts.publishFailureCount += result.publishFailures;
      this.counts.replayCount += result.replayAttempts;
      this.counts.resumeCount += result.resumeRequests;
      this.scheduleFlush();
      if (!sampled && !diagnostic) return;
      const nativeAuthorization =
        result.terminalType === "error"
          ? readNativeAuthorizationDiagnostic(result.nativeAuthorization)
          : null;
      const nativeAuthorizationCause = nativeAuthorization
        ? readNativeAuthorizationCause(result.nativeAuthorizationCause)
        : null;
      const nativeAuthorizationTransport = nativeAuthorization
        ? readNativeAuthorizationTransport(result.nativeAuthorizationTransport)
        : null;
      const nativeAuthorizationIo = readNativeAuthorizationIo(
        result.nativeAuthorizationIo,
        {
          diagnostic: nativeAuthorization,
          cause: nativeAuthorizationCause,
          transport: nativeAuthorizationTransport,
        },
      );
      const nativeAuthorizationConnector = nativeAuthorization
        ? readNativeAuthorizationConnector(
            result.nativeAuthorizationConnector,
            nativeAuthorization,
          )
        : null;
      const nativeAuthorizationResponse =
        result.terminalType === "error"
          ? readNativeAuthorizationResponse(result.nativeAuthorizationResponse)
          : null;
      const nativeAuthorizationMitigation = nativeAuthorizationResponse
        ? readNativeAuthorizationMitigation(
            result.nativeAuthorizationMitigation,
          )
        : null;
      const nativeAuthorizationResponseRead =
        readNativeAuthorizationResponseRead(
          result.nativeAuthorizationResponseRead,
          nativeAuthorizationResponse,
        );
      const terminalError =
        result.terminalType === "error"
          ? readDesktopTerminalErrorDiagnostic(result.terminalError)
          : null;
      const invocationRejection =
        terminalError?.desktop_terminal_error_kind === "invocation_rejected"
          ? readDesktopInvocationRejectionDiagnostic(result.invocationRejection)
          : null;
      const nativeAuthorizationResponseReadTiming =
        readNativeAuthorizationResponseReadTiming(
          result.nativeAuthorizationResponseReadTiming,
          nativeAuthorizationResponse,
          nativeAuthorizationResponseRead,
          invocationRejection,
        );
      const invocationAdmission = readDesktopInvocationAdmissionDiagnostic(
        result.invocationAdmission,
        invocationRejection,
      );
      const invocationSpawnHint = readDesktopInvocationSpawnHintDiagnostic(
        result.invocationSpawnHint,
        invocationRejection,
      );
      const invocationUnknown = readDesktopInvocationUnknownDiagnostic(
        result.invocationUnknown,
        invocationRejection,
      );
      // The acknowledged terminal admits cleanup for a stop or owner timeout.
      // A tree-only failure can add its Windows taskkill result. Only an
      // explicit stop can add its first request source, beside a not-found
      // report, or, exclusively without any Windows property, Darwin's stop
      // source and final group probe beside its tree-only failure. A
      // cancellation-wait timeout may instead add the owner phase.
      const streamFence = readDesktopStreamFenceDiagnostic(
        result.streamFence,
        invocationRejection,
        invocationUnknown,
        result.terminalAcknowledged === true,
      );
      // Only beside that validated `cancel_ipc` source of a command without
      // any run ID representation, valid or not.
      const streamFenceRendererCancel =
        readDesktopStreamFenceRendererCancelDiagnostic(
          result.streamFence,
          streamFence,
          context.triggerRunId === undefined,
        );
      const windowsLeaderWait =
        readDesktopStreamFenceWindowsLeaderWaitDiagnostic(
          result.streamFence,
          streamFence,
        );
      // Only beside a validated `owner_process_error` origin on the same
      // acknowledged terminal.
      const processErrorSource =
        readDesktopStreamFenceProcessErrorSourceDiagnostic(
          result.streamFence,
          streamFence,
          result.terminalAcknowledged === true,
        );
      this.capture(
        "desktop_ack_command_settled",
        {
          ...properties,
          telemetry_sample_rate: diagnostic ? 1 : DETAIL_SAMPLE_RATE,
          outcome: result.outcome,
          reason: result.reason,
          ...(result.reason === "stopped" &&
            result.outcome === "incomplete" &&
            isDesktopAckStopSource(stopSource) && { stopSource }),
          observedFrames: result.observedFrames,
          enqueuedFrames: result.enqueuedFrames,
          acknowledgedFrames: result.acknowledgedFrames,
          publishAttempts: result.publishAttempts,
          replayAttempts: result.replayAttempts,
          publishFailures: result.publishFailures,
          resumeRequests: result.resumeRequests,
          pendingFrames: result.pendingFrames,
          pendingBytes: result.pendingBytes,
          peakPendingBytes: result.peakPendingBytes,
          terminalType: result.terminalType,
          terminalExitCode: result.terminalExitCode ?? null,
          terminalAcknowledged: result.terminalAcknowledged,
          durationMs: result.durationMs,
          ...(isDesktopAckAge(result.oldestPendingAgeMs) && {
            oldestPendingAgeMs: result.oldestPendingAgeMs,
          }),
          ...(isDesktopAckAge(result.lastAcknowledgementAgeMs) && {
            lastAcknowledgementAgeMs: result.lastAcknowledgementAgeMs,
          }),
          ...(isDesktopAckAge(result.publishInFlightAgeMs) && {
            publishInFlightAgeMs: result.publishInFlightAgeMs,
          }),
          ...nativeAuthorization,
          ...nativeAuthorizationCause,
          ...nativeAuthorizationTransport,
          ...nativeAuthorizationIo,
          ...nativeAuthorizationConnector,
          ...nativeAuthorizationResponse,
          ...nativeAuthorizationMitigation,
          ...nativeAuthorizationResponseRead,
          ...nativeAuthorizationResponseReadTiming,
          ...terminalError,
          ...invocationRejection,
          ...invocationAdmission,
          ...invocationSpawnHint,
          ...invocationUnknown,
          ...streamFence,
          ...streamFenceRendererCancel,
          ...windowsLeaderWait,
          ...processErrorSource,
        },
        dedupeKey,
      );
    };
  }
}
