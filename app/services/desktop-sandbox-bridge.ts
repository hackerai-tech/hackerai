import {
  prepareDesktopStreamCancel,
  registerDesktopCommand,
  wasDesktopRunStopped,
} from "./desktop-command-cancellation";
import { AcknowledgedCommandOutput } from "@/packages/local/src/acknowledged-command-output";
import {
  DESKTOP_SESSION_CHALLENGE,
  DESKTOP_PAGE_UNLOADED,
  DESKTOP_SESSION_ENDED,
  answerDesktopSessionChallenge,
  parseDesktopSessionChallenge,
  readDesktopSessionIdentity,
  type DesktopSessionChallenge,
  type DesktopSessionIdentity,
} from "@/lib/centrifugo/desktop-session";
import { OperationChannelRouter } from "@/packages/local/src/operation-channels";
import {
  Centrifuge,
  State,
  SubscriptionState,
  errorCodes,
  type Subscription,
} from "centrifuge";
import {
  captureAuthenticatedEvent,
  captureQueuedAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
  getPermittedAnalyticsUserId,
} from "@/lib/analytics/client";
import {
  AUTHORIZED_FILE_REQUEST_ACL_DENIAL,
  DESKTOP_NATIVE_VERSION_LATE_WINDOW_MS,
  DesktopFileBridgeError,
  getDesktopFileFailure,
  readAuthorizedFileStatRejection,
  type DesktopFileFailure,
  type DesktopFileReceiverAdapter,
  type DesktopFileReceiverDiagnostic,
  type DesktopFileReceiverStage,
  type DesktopNativeStatErrorKind,
  type DesktopNativeVersionLateLookup,
  type DesktopNativeVersionLookup,
} from "@/lib/centrifugo/desktop-file-errors";
import { DesktopAckTelemetry } from "@/lib/analytics/desktop-ack";
import {
  nativeAuthorizationCauseDiagnostic,
  nativeAuthorizationConnectorDiagnostic,
  nativeAuthorizationDiagnostic,
  nativeAuthorizationIoDiagnostic,
  nativeAuthorizationMitigationDiagnostic,
  nativeAuthorizationResponseDiagnostic,
  nativeAuthorizationResponseReadDiagnostic,
  nativeAuthorizationResponseReadTimingDiagnostic,
  nativeAuthorizationTransportDiagnostic,
  parseNativeAuthorizationResponseMitigation,
  parseNativeAuthorizationResponseRead,
  parseNativeAuthorizationResponseReadTiming,
  parseNativeAuthorizationResponseReceipt,
  parseNativeAuthorizationSendCause,
  parseNativeAuthorizationSendConnector,
  parseNativeAuthorizationSendIo,
  parseNativeAuthorizationSendReceipt,
  parseNativeAuthorizationSendTransport,
  type NativeAuthorizationResponseMitigation,
  type NativeAuthorizationResponseRead,
  type NativeAuthorizationResponseReadTiming,
  type NativeAuthorizationResponseReceipt,
  type NativeAuthorizationSendCause,
  type NativeAuthorizationSendConnector,
  type NativeAuthorizationSendIo,
  type NativeAuthorizationSendReceipt,
  type NativeAuthorizationSendTransport,
} from "@/lib/analytics/native-authorization-diagnostics";
import {
  isDesktopAckStopSource,
  type DesktopAckStopSource,
} from "@/lib/analytics/desktop-ack-privacy";
import {
  classifyNativeTerminalError,
  desktopTerminalErrorDiagnostic,
  type DesktopTerminalErrorKind,
} from "@/lib/analytics/desktop-terminal-error-diagnostics";
import {
  classifyNativeInvocationRejectionMessage,
  desktopInvocationAdmissionDiagnostic,
  desktopInvocationRejectionDiagnostic,
  desktopInvocationSpawnHintDiagnostic,
  desktopInvocationUnknownDiagnostic,
  desktopStreamFenceDiagnostic,
  desktopStreamFenceProcessErrorSourceDiagnostic,
  desktopStreamFenceRendererCancelDiagnostic,
  desktopStreamFenceWindowsLeaderWaitDiagnostic,
  parseNativeStreamFenceRejection,
  type DesktopInvocationAdmissionDiagnostic,
  type DesktopInvocationRejectionDiagnostic,
  type DesktopInvocationSpawnHintDiagnostic,
  type DesktopInvocationUnknownDiagnostic,
  type DesktopStreamFenceCancelWaitOwnerPhase,
  type DesktopStreamFenceCleanupFailure,
  type DesktopStreamFenceOrigin,
  type DesktopStreamFenceProcessErrorSource,
  type DesktopStreamFenceUnprovenLaunchPath,
  type DesktopStreamFenceResumeCount,
  type DesktopStreamFenceStopRequestSource,
  type DesktopStreamFenceWindowsLeaderState,
  type NativeStreamFenceDarwinStop,
  type NativeStreamFenceWindowsTaskkill,
} from "@/lib/analytics/desktop-invocation-rejection-diagnostics";
import { DesktopRelayTelemetry } from "@/lib/analytics/desktop-relay";
import { captureDesktopOperationReadinessFailure } from "@/lib/analytics/desktop-operation-readiness";
import {
  isAuthorizationChallengeOrigin,
  parseNativeAuthorizationChallenge,
  uploadNativeAuthorizationChallenge,
} from "@/lib/desktop/authorization-challenge-diagnostic";
import { isUnauthenticatedConvexError } from "@/lib/auth/expected-auth-errors";
import {
  readClosedConvexAuthProviderState,
  readClosedConvexAuthTokenDecision,
  readConvexAuthRecoveryStep,
  readConvexAuthTokenDecision,
  type ClosedConvexAuthTokenDecision,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";
import {
  sandboxConnectionChannel,
  DESKTOP_COMMAND_DELIVERY_GRACE_MS,
  type SandboxMessage,
  type CommandCancelMessage,
  type CommandMessage,
  type PtyCreateMessage,
  type PtyInputMessage,
  type PtyResizeMessage,
  type PtyKillMessage,
  type FileRequestMessage,
  type FileStatMessage,
  type FileReadMessage,
  type FileWriteMessage,
  type FileAppendMessage,
  type FileRemoveMessage,
  type FileListMessage,
} from "@/lib/centrifugo/types";
import {
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
} from "@/lib/ai/tools/utils/pty-session-manager";
import {
  CentrifugoMessageReassembler,
  CentrifugoPublishQueue,
  RELAY_QUEUE_MAX_BYTES,
  RELAY_QUEUE_MAX_MESSAGES,
  RelayOutputOverflowError,
} from "@/packages/local/src/centrifugo-transport";
import { buildCentrifugoTransportConfig } from "@/packages/local/src/centrifugo-endpoints";
import {
  LOCAL_RUN_HOST_HOLD_MS,
  LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS,
  LOCAL_SANDBOX_RETIRE_AFTER_MS,
} from "@/lib/centrifugo/presence";
import { normalizeSandboxPlatform } from "@/lib/ai/tools/utils/platform-utils";

type RefreshTokenResult =
  | { ok: true; centrifugoToken: string }
  | {
      ok: false;
      terminated: true;
      reason:
        "connection_not_found" | "ownership_mismatch" | "connection_inactive";
      connectionId: string;
      clientVersion: string | null;
      status: string | null;
      disconnectReason:
        | "client_disconnect"
        | "desktop_disconnect"
        | "desktop_kicked_by_new_session"
        | "token_regenerated"
        | "presence_sweep"
        | "command_unresponsive"
        | null;
      msSinceDisconnected: number | null;
      msSinceLastHeartbeat: number | null;
      msSinceCreated: number | null;
    };

type DesktopBridgeTerminationReason =
  | "unauthenticated"
  | "connection_not_found"
  | "ownership_mismatch"
  | "session_replaced"
  | "connection_inactive"
  | "transport_disconnected";

type DesktopBridgeConnectionState = "connecting" | "connected";

function terminationReason(
  result: Extract<RefreshTokenResult, { ok: false }>,
): DesktopBridgeTerminationReason {
  return result.reason === "connection_inactive" &&
    result.disconnectReason === "desktop_kicked_by_new_session"
    ? "session_replaced"
    : result.reason;
}

type DesktopStreamPublishFailureReason = "connection_closed" | "timeout";

const DESKTOP_STREAM_PUBLISH_MAX_ATTEMPTS = 3;
const DESKTOP_STREAM_PUBLISH_RETRY_BASE_DELAY_MS = 250;
const DESKTOP_STREAM_RECONNECT_WAIT_MS = 5_000;
const DESKTOP_STREAM_PENDING_MAX_BYTES = 256 * 1024;
const DESKTOP_STREAM_PENDING_MAX_CHUNKS = 256;
const DESKTOP_BRIDGE_READY_TIMEOUT_MS = 15_000;
const DESKTOP_BRIDGE_RECONNECT_TIMEOUT_MS = 30_000;
const DESKTOP_RELAY_MAX_RECONNECT_DELAY_MS = 5_000;
const DESKTOP_WAKE_PROBE_TIMEOUT_MS = 5_000;
const MAX_KILLED_PTY_TOMBSTONES = 512;
const textEncoder = new TextEncoder();
// An Agent run on this connection is evidenced by its session challenge or a
// dispatched operation. Model steps between operations rarely run this long.
const DESKTOP_RUN_ACTIVITY_WINDOW_MS = 15 * 60_000;
// Centrifugo closes a socket whose connect handshake ran late, typically right
// after waking from sleep. The registration itself is still valid.
const CENTRIFUGO_STALE_DISCONNECT_CODE = 3502;
// Reconnects after stale closes before a ready subscription; then fall back
// to a fresh bridge, which also renegotiates the transport.
const DESKTOP_STALE_RECONNECT_LIMIT = 3;
const DESKTOP_FILE_PROBE_TIMEOUT_MS = 3_000;
// Matches convex/localSandbox.ts generateCentrifugoToken() 1h expiration when
// tokens omit `iat`; refreshed slightly early using local monotonic wall-clock
// elapsed time so reconnects/sleep wake never send an expired JWT.
const DEFAULT_CENTRIFUGO_TOKEN_TTL_MS = 3_600_000;
const CENTRIFUGO_TOKEN_REFRESH_BUFFER_MS = 60_000;

function extractTokenTtlMs(token: string): number {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return DEFAULT_CENTRIFUGO_TOKEN_TTL_MS;
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const payload = JSON.parse(atob(b64)) as { iat?: unknown; exp?: unknown };
    if (
      typeof payload.iat === "number" &&
      typeof payload.exp === "number" &&
      Number.isFinite(payload.iat) &&
      Number.isFinite(payload.exp) &&
      payload.exp > payload.iat
    ) {
      return (payload.exp - payload.iat) * 1_000;
    }
  } catch {
    // Fall back to the server's 1h TTL when the token payload cannot be decoded.
  }
  return DEFAULT_CENTRIFUGO_TOKEN_TTL_MS;
}

function describeCentrifugeError(error: unknown): {
  code?: number;
  message: string;
} {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      ...(typeof code === "number" && Number.isFinite(code) ? { code } : {}),
      message: error.message || "unknown",
    };
  }
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    const code =
      typeof record.code === "number" && Number.isFinite(record.code)
        ? record.code
        : undefined;
    const message =
      typeof record.message === "string" && record.message.length > 0
        ? record.message
        : String(error);
    return { ...(code !== undefined ? { code } : {}), message };
  }
  return { message: String(error ?? "unknown") };
}

/** An ACL denial does not establish that a command registration is missing. */
function nativeCommandMissing(error: unknown, command: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    !/not allowed|denied/i.test(message) &&
    message.includes(command) &&
    /not found|not registered|unknown command/i.test(message)
  );
}

/** Native authorization commands were introduced after desktop-v0.0.72. */
function usesPublishedLegacyDesktopCommands(version: string): boolean {
  const match = /^0\.0\.(\d{1,5})$/.exec(version);
  if (!match) return false;
  const patch = Number(match[1]);
  // 0.0.0 is an unversioned development build, not a published legacy binary.
  return patch >= 1 && patch <= 72;
}

/** The version lookup's first deadline; its class is recorded at this point. */
const NATIVE_VERSION_LOOKUP_DEADLINE_MS = 500;

/** Distinguishes the 500ms timer from a lookup without an in-window result. */
const NATIVE_VERSION_LOOKUP_TIMED_OUT = Symbol("native version lookup timeout");

/**
 * Only the native package version, never the fixed browser user agent or
 * arbitrary error text.
 */
function classifyNativeVersion(value: unknown): {
  version: string;
  lookup: "resolved_published_legacy" | "resolved_other" | "invalid";
} {
  if (typeof value === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value))
    return {
      version: value,
      lookup: usesPublishedLegacyDesktopCommands(value)
        ? "resolved_published_legacy"
        : "resolved_other",
    };
  return { version: "unknown", lookup: "invalid" };
}

interface NativeVersionSettlement {
  readonly elapsedMs: number;
  readonly version: string;
  readonly lookup: Exclude<
    DesktopNativeVersionLateLookup,
    "pending" | "unresolved"
  >;
}

/** Read the monotonic clock when it returns a finite timestamp. */
function readDiagnosticClock(): number | undefined {
  try {
    const now = performance.now();
    return Number.isFinite(now) ? now : undefined;
  } catch {
    return undefined;
  }
}

/** The analytics queue owner, read for diagnostics only; never throws. */
function readAnalyticsOwner(): string | undefined {
  try {
    return getPermittedAnalyticsUserId() ?? undefined;
  } catch {
    return undefined;
  }
}

/** Non-negative elapsed time since a diagnostics clock read, if readable. */
function diagnosticElapsedSince(startedAt: number): number | undefined {
  const now = readDiagnosticClock();
  if (now === undefined || now < startedAt) return undefined;
  return now - startedAt;
}

/**
 * One start generation's own version IPC after its 500ms deadline. Written
 * only by that IPC's settlement inside the window; holds no raw version.
 */
interface NativeVersionLateObservation {
  readonly startedAt: number;
  /**
   * Consent-permitted analytics owner read before this start's version IPC;
   * cleared if it changes across registration. Gates only the follow-up and
   * is never sent, stored or put on the transport.
   */
  owner?: string;
  settled?: Exclude<DesktopNativeVersionLateLookup, "pending" | "unresolved">;
  /** Armed at most once, by an exact ACL denial read while still pending. */
  report?: (outcome: DesktopNativeVersionLateLookup) => void;
}

/**
 * The armed pending case's single follow-up: how that same lookup IPC ended
 * within its window, after the immediate file_error could only say pending.
 */
const NATIVE_VERSION_LATE_LOOKUP_EVENT = "desktop_native_version_late_lookup";

/** Read once at a failure; undefined (omitted) when the clock is unusable. */
function nativeVersionLateLookup(
  observation: NativeVersionLateObservation,
): DesktopNativeVersionLateLookup | undefined {
  if (observation.settled) return observation.settled;
  const elapsed = diagnosticElapsedSince(observation.startedAt);
  if (elapsed === undefined) return undefined;
  // Inclusive, like settlement: a response at the boundary could still count.
  return elapsed <= DESKTOP_NATIVE_VERSION_LATE_WINDOW_MS
    ? "pending"
    : "unresolved";
}

const NATIVE_PREVIOUS_EXITS = new Set(["clean", "unclean", "none", "unknown"]);
const NATIVE_WEB_PROCESS_TERMINATIONS = new Set([
  "none",
  "crashed",
  "memory_limit",
  "api",
  "unknown",
]);

type NativeLifecycleTelemetry = {
  native_launch_id?: string;
  native_previous_exit?: string;
  native_previous_web_process_termination?: string;
  native_page_generation?: number;
  native_web_process_termination?: string;
};

/**
 * Native lifecycle evidence from get_desktop_os_info, kept only when every
 * fixed field validates. Older binaries omit it. An unclean previous exit is
 * not a crash: forced quit and installer restarts look the same. The previous
 * web process termination is the prior native process's last WebKit reason.
 */
function nativeLifecycleTelemetry(value: unknown): NativeLifecycleTelemetry {
  if (typeof value !== "object" || value === null) return {};
  const {
    launchId,
    previousExit,
    previousWebProcessTermination,
    pageGeneration,
    webProcessTermination,
  } = value as Record<string, unknown>;
  if (
    typeof launchId !== "string" ||
    !/^[0-9a-f]{32}$/.test(launchId) ||
    typeof previousExit !== "string" ||
    !NATIVE_PREVIOUS_EXITS.has(previousExit) ||
    typeof previousWebProcessTermination !== "string" ||
    !NATIVE_WEB_PROCESS_TERMINATIONS.has(previousWebProcessTermination) ||
    typeof pageGeneration !== "number" ||
    !Number.isSafeInteger(pageGeneration) ||
    pageGeneration < 0 ||
    typeof webProcessTermination !== "string" ||
    !NATIVE_WEB_PROCESS_TERMINATIONS.has(webProcessTermination)
  )
    return {};
  return {
    native_launch_id: launchId,
    native_previous_exit: previousExit,
    native_previous_web_process_termination: previousWebProcessTermination,
    native_page_generation: pageGeneration,
    native_web_process_termination: webProcessTermination,
  };
}

/**
 * One file_stat invocation's last attempted boundary and selected adapter, with
 * the version lookup outcome read alongside that selection.
 * Callers that pass none record into a discarded object.
 */
interface FileStatReceiverTrace {
  stage?: DesktopFileReceiverStage;
  adapter?: DesktopFileReceiverAdapter;
  nativeVersionLookup?: DesktopNativeVersionLookup;
  /** Captured with nativeVersionLookup from the same start. */
  nativeVersionLate?: NativeVersionLateObservation;
  /** Only from the opted-in authorized invoke's own metadata error. */
  nativeStatErrorKind?: DesktopNativeStatErrorKind;
}

function fileStatReceiverDiagnostic(
  trace: FileStatReceiverTrace,
): DesktopFileReceiverDiagnostic | undefined {
  if (!trace.stage || !trace.adapter) return undefined;
  const authorizedInvoke =
    trace.stage === "native_invoke" && trace.adapter === "authorized_native";
  // Read once, at the failure; only the timed-out authorized invoke reports it.
  const late =
    authorizedInvoke &&
    trace.nativeVersionLookup === "timeout" &&
    trace.nativeVersionLate
      ? nativeVersionLateLookup(trace.nativeVersionLate)
      : undefined;
  return {
    version: 1,
    stage: trace.stage,
    adapter: trace.adapter,
    ...(trace.nativeVersionLookup && {
      nativeVersionLookup: trace.nativeVersionLookup,
    }),
    ...(late && { nativeVersionLateLookup: late }),
    ...(authorizedInvoke &&
      trace.nativeStatErrorKind && {
        nativeStatErrorKind: trace.nativeStatErrorKind,
      }),
  };
}

/** Recognize browser transport failures without swallowing native filesystem errors. */
function isFileTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^(load failed|failed to fetch|fetch failed|networkerror.*|network request failed)$/i.test(
    message,
  );
}

interface StreamChunk {
  type: "stdout" | "stderr" | "exit" | "error";
  data?: string;
  exitCode?: number;
  message?: string;
}

interface DesktopStreamPublishRecoveryState {
  initialRelayGeneration: number;
  failureReported: boolean;
  recoveryReported: boolean;
  exhaustionReported: boolean;
  observedChunks: number;
  publishedChunks: number;
  exhaustedChunks: number;
  terminalChunkObserved: "exit" | "error" | null;
  terminalChunkPublished: boolean;
}

type DesktopStreamTelemetryContext = Pick<
  CommandMessage,
  "chatId" | "triggerRunId"
>;

function shouldForwardStreamChunk(chunk: StreamChunk): boolean {
  if (chunk.type === "stdout" || chunk.type === "stderr") {
    return Boolean(chunk.data);
  }
  return true;
}

function classifyDesktopStreamPublishFailure(
  error: unknown,
): DesktopStreamPublishFailureReason | null {
  let code: unknown;
  let message: unknown;

  if (error instanceof Error) {
    message = error.message;
    try {
      const parsed = JSON.parse(error.message) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        code = (parsed as { code?: unknown }).code;
        message = (parsed as { message?: unknown }).message;
      }
    } catch {
      // Centrifuge can also reject with a normal Error message.
    }
  } else if (typeof error === "object" && error !== null) {
    code = (error as { code?: unknown }).code;
    message = (error as { message?: unknown }).message;
  } else {
    message = error;
  }

  if (code === errorCodes.connectionClosed || message === "connection closed") {
    return "connection_closed";
  }
  if (code === errorCodes.timeout || message === "timeout") {
    return "timeout";
  }
  return null;
}

type OutputControl = {
  type: "command_output_ack" | "command_output_resume";
  commandId: string;
  targetConnectionId: string;
  sequence: number;
};

type TargetedIncomingMessage =
  | OutputControl
  | DesktopSessionChallenge
  | CommandMessage
  | CommandCancelMessage
  | FileRequestMessage
  | PtyCreateMessage
  | PtyInputMessage
  | PtyResizeMessage
  | PtyKillMessage;

const HEARTBEAT_AUTH_OPERATION_REJECTED =
  "Desktop authentication is recovering. Wait for reconnection before trying again.";

function canReceiveDuringHeartbeatRecovery(type: unknown): boolean {
  return (
    type === "command_cancel" ||
    type === "command_output_ack" ||
    type === "command_output_resume" ||
    type === "pty_kill"
  );
}

function isTargetedIncomingMessage(
  message: unknown,
): message is TargetedIncomingMessage {
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const { type, targetConnectionId } = message as {
    type?: unknown;
    targetConnectionId?: unknown;
  };
  return (
    typeof targetConnectionId === "string" &&
    (type === "command" ||
      type === "command_cancel" ||
      type === "command_output_ack" ||
      type === "command_output_resume" ||
      type === DESKTOP_SESSION_CHALLENGE ||
      type === "file_stat" ||
      type === "file_read" ||
      type === "file_write" ||
      type === "file_append" ||
      type === "file_remove" ||
      type === "file_list" ||
      type === "pty_create" ||
      type === "pty_input" ||
      type === "pty_resize" ||
      type === "pty_kill")
  );
}

/**
 * Committed foreground WorkOS user presence plus Convex SDK auth readiness.
 * This is telemetry context only, not proof of the backend principal or token.
 */
export type NativeAuthFrontendState =
  | "owner_absent"
  | "owner_present_convex_loading"
  | "owner_present_convex_authenticated"
  | "owner_present_convex_unauthenticated"
  | "unavailable";

const NATIVE_AUTH_FRONTEND_STATES: readonly NativeAuthFrontendState[] = [
  "owner_absent",
  "owner_present_convex_loading",
  "owner_present_convex_authenticated",
  "owner_present_convex_unauthenticated",
  "unavailable",
];

// Only a known closed value may reach analytics; anything else is unavailable.
function readNativeAuthFrontendState(
  read: (() => NativeAuthFrontendState) | undefined,
): NativeAuthFrontendState {
  try {
    const state: unknown = read?.();
    return (
      NATIVE_AUTH_FRONTEND_STATES.find((known) => known === state) ??
      "unavailable"
    );
  } catch {
    return "unavailable";
  }
}

// State read immediately before the app invokes one registration, heartbeat or
// token callback. This is app-level callback invocation, not network dispatch:
// Convex may queue the mutation, so it does not prove what the backend saw or
// why it failed.
type NativeAuthInvocation = {
  convexFunction:
    | "localSandbox:connectDesktop"
    | "localSandbox:heartbeatDesktop"
    | "localSandbox:refreshCentrifugoTokenDesktop";
  frontendState: NativeAuthFrontendState;
  providerState: ConvexAuthProviderState;
  tokenDecision: ClosedConvexAuthTokenDecision;
};

/**
 * The first committed Convex auth result its owner observed for the same page,
 * session owner and bridge generation after a heartbeat auth stop, or
 * "unsettled" when the owner's window closed with Convex still loading. This
 * is frontend SDK state only: not relay presence or the backend principal.
 */
export type HeartbeatAuthSettlementOutcome =
  "authenticated" | "unauthenticated" | "unsettled";

const HEARTBEAT_AUTH_SETTLEMENT_EVENT =
  "desktop_bridge_heartbeat_auth_settlement";
// Our token recovery holds Convex in loading; only these invocations qualify.
const HEARTBEAT_AUTH_RECOVERY_PROVIDER_STATES =
  new Set<ConvexAuthProviderState>([
    "token_recovery",
    "authkit_loading_and_token_recovery",
  ]);

/** Settles on a gate wake, ended auth, or abort; never rejects. */
async function waitForHeartbeatAuth(
  wake: Promise<void>,
  signal: AbortSignal,
): Promise<"wake" | "auth_ended" | "aborted"> {
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      wake.then(
        () => "wake" as const,
        () => "auth_ended" as const,
      ),
      new Promise<"aborted">((resolve) => {
        onAbort = () => resolve("aborted");
        if (signal.aborted) return resolve("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Coarse latency from the stop's monotonic read; never a timestamp. */
function heartbeatAuthSettlementLatency(startedAt: number | undefined) {
  const elapsed =
    startedAt === undefined ? undefined : diagnosticElapsedSince(startedAt);
  if (elapsed === undefined) return "unavailable";
  if (elapsed < 1_000) return "lt_1s";
  if (elapsed < 5_000) return "1s_5s";
  return elapsed < 30_000 ? "5s_30s" : "30s_plus";
}

// The committed provider's latest token attempt is telemetry context only: it
// does not identify the token a heartbeat/token callback actually carried.
function readNativeAuthTokenDecision(
  read: (() => unknown) | undefined,
): ClosedConvexAuthTokenDecision {
  return readClosedConvexAuthTokenDecision(read ?? readConvexAuthTokenDecision);
}

// Join an existing auth-stop (or registration rejection) event to its backend
// failure without copying error text. SDK formats may change; missing or
// malformed markers simply omit the ID.
function nativeAuthDiagnostics(
  error: unknown,
  {
    convexFunction,
    frontendState,
    providerState,
    tokenDecision,
  }: NativeAuthInvocation,
  {
    readNativeAuthFrontendState: readFrontendState,
    readNativeAuthProviderState: readProviderState,
    readNativeAuthTokenDecision: readTokenDecision,
  }: NativeAuthStateReaders,
): Record<string, string | number> {
  const stopTokenDecision = readNativeAuthTokenDecision(readTokenDecision);
  const diagnostics: Record<string, string | number> = {
    native_auth_diagnostic_version: 1,
    // Distinguish this pending-heartbeat guard from older loaded bridges.
    // This identifies the heartbeat policy, not the native binary or build.
    heartbeat_backpressure_version: 1,
    convex_function: convexFunction,
    // Read at the stop; compare with the invocation value to separate state
    // present when the callback was invoked from a later transition.
    native_auth_frontend_state: readNativeAuthFrontendState(readFrontendState),
    native_auth_request_state_version: 1,
    native_auth_request_frontend_state: frontendState,
    // Which provider boolean (AuthKit loading and/or our token recovery) held
    // Convex in loading, at invocation and again at the stop.
    native_auth_provider_state_version: 1,
    native_auth_request_provider_state: providerState,
    native_auth_provider_state:
      readClosedConvexAuthProviderState(readProviderState),
    // The provider's latest token attempt at invocation and again at the stop.
    // "same" means the invocation's attempt was still the latest at the stop.
    native_auth_token_decision_version: 1,
    native_auth_request_token_mode: tokenDecision.mode,
    native_auth_request_token_outcome: tokenDecision.outcome,
    native_auth_request_token_result: tokenDecision.result,
    native_auth_request_token_age: tokenDecision.age,
    native_auth_request_token_context: tokenDecision.context,
    native_auth_token_mode: stopTokenDecision.mode,
    native_auth_token_outcome: stopTokenDecision.outcome,
    native_auth_token_result: stopTokenDecision.result,
    native_auth_token_age: stopTokenDecision.age,
    native_auth_token_context: stopTokenDecision.context,
    native_auth_token_attempt:
      tokenDecision.attempt && stopTokenDecision.attempt
        ? tokenDecision.attempt === stopTokenDecision.attempt
          ? "same"
          : "changed"
        : "unavailable",
  };
  try {
    const message = error instanceof Error ? error.message : undefined;
    const match =
      typeof message === "string"
        ? message
            .slice(0, 512)
            .match(
              /^\[CONVEX M\((localSandbox:(?:connectDesktop|heartbeatDesktop|refreshCentrifugoTokenDesktop))\)\] \[Request ID: ([a-f0-9]{16})\]/,
            )
        : null;
    if (match?.[1] === convexFunction) diagnostics.convex_request_id = match[2];
  } catch {
    // Diagnostics must not interrupt the existing authentication stop path.
  }
  return diagnostics;
}

// A closed boolean only while the reader's own fence holds; anything else,
// including a throwing reader, is unavailable.
function readRegistrationAuthRefreshing(
  read: (() => unknown) | undefined,
): boolean | undefined {
  try {
    const refreshing = read?.();
    return typeof refreshing === "boolean" ? refreshing : undefined;
  } catch {
    return undefined;
  }
}

interface DesktopBridgeConfig {
  // The recovery owner keeps one telemetry window across replacement bridges.
  relayTelemetry?: DesktopRelayTelemetry;
  connectDesktop: (args: {
    environmentId?: string;
    connectionName: string;
    osInfo?: {
      platform: string;
      arch: string;
      release: string;
      hostname: string;
    };
    capabilities?: {
      commands: boolean;
      pty: boolean;
      files?: boolean;
      operationChannels?: boolean;
      commandStdin?: boolean;
    };
    nativeSession?: { launchId: string; pageGeneration: number };
  }) => Promise<{
    connectionId: string;
    centrifugoToken: string;
    centrifugoWsUrl: string;
  }>;
  refreshCentrifugoTokenDesktop: (args: {
    connectionId: string;
  }) => Promise<RefreshTokenResult>;
  disconnectDesktop: (args: {
    connectionId: string;
  }) => Promise<{ success: boolean }>;
  heartbeatDesktop: (args: {
    connectionId: string;
  }) => Promise<{ success: boolean }>;
  onConnectionState?: (
    state: DesktopBridgeConnectionState,
    environmentId?: string,
  ) => void;
  onTerminated?: (reason: DesktopBridgeTerminationReason) => void;
  // Read before each registration/heartbeat/token callback invocation and again
  // at its catch; reported only for that callback's authentication failure.
  readNativeAuthFrontendState?: () => NativeAuthFrontendState;
  readNativeAuthProviderState?: () => ConvexAuthProviderState;
  // Defaults to the committed provider's module state; injectable for tests.
  readNativeAuthTokenDecision?: () => unknown;
  /**
   * Asked synchronously immediately before registration. Returns true when
   * connectDesktop may be invoked now; otherwise a promise that settles when
   * the committed auth state or session owner may have changed (or `signal`
   * aborts), after which it is asked again. Throws when this start no longer
   * belongs to the current session.
   */
  registrationAuthGate?: (signal: AbortSignal) => true | Promise<void>;
  /**
   * Asked synchronously immediately before each periodic heartbeat. Returns
   * true when heartbeatDesktop may be invoked now; false when this session's
   * auth has ended, so the heartbeat stops as unauthenticated without being
   * sent; otherwise a promise that settles when the committed auth state or
   * session owner may have changed (or `signal` aborts), after which it is
   * asked again with `previouslyDeferred` true. A held heartbeat waits at
   * most one heartbeat interval from its first deferral. Must not throw.
   * Also asked once with `previouslyDeferred` false after a narrow heartbeat
   * auth rejection (see `rejectedHeartbeatRecovery`); only a promise there
   * defers that rejection's stop.
   */
  heartbeatAuthGate?: (
    signal: AbortSignal,
    previouslyDeferred: boolean,
  ) => boolean | Promise<void>;
  /**
   * Diagnostics only. Offered once, after a heartbeat's own authentication
   * stop has completed, when that heartbeat was invoked during our token
   * recovery and Convex was still loading at the stop. The owner may call
   * `report` at most once while the same page, session owner and bridge
   * generation remain; ignoring the offer is always safe.
   */
  observeHeartbeatAuthSettlement?: (
    report: (outcome: HeartbeatAuthSettlementOutcome) => void,
  ) => void;
  /**
   * Diagnostics only. Read synchronously once, at a held heartbeat's deadline
   * stop: the committed frontend state while the hold still belongs to the
   * gate's bridge generation and session owner, otherwise undefined. Must not
   * start, wake or stop anything.
   */
  readHeartbeatAuthHoldFrontendState?: () =>
    NativeAuthFrontendState | undefined;
  /**
   * Diagnostics only. Read synchronously immediately before registration and
   * again at its authentication rejection: the committed Convex `isRefreshing`
   * flag while it still belongs to the gate's bridge generation and session
   * owner, otherwise undefined. Must not start, wake or stop anything.
   */
  readRegistrationAuthRefreshing?: () => boolean | undefined;
}

type HeartbeatAuthGate = NonNullable<DesktopBridgeConfig["heartbeatAuthGate"]>;
type HeartbeatAuthHoldEnd = "deadline" | "auth_ended";
/** Whether, and why, this heartbeat invocation followed an auth hold. */
type HeartbeatAuthHoldOrigin = "none" | "pre_send" | "post_rejection";

type NativeAuthStateReaders = Pick<
  DesktopBridgeConfig,
  | "readNativeAuthFrontendState"
  | "readNativeAuthProviderState"
  | "readNativeAuthTokenDecision"
>;

/** One runless Windows acknowledged invocation's renderer
 * `cancel_stream_command` IPC attempts, by caller, until its first terminal. */
interface RendererCancelAttempts {
  readonly router: OperationChannelRouter<Subscription>;
  open: boolean;
  relay_command_cancel: boolean;
  output_overflow: boolean;
}

/** Bounds stop()'s wait for the session-ended notice to reach the relay. */
const SESSION_ENDED_PUBLISH_TIMEOUT_MS = 1_000;

export class DesktopSandboxBridge {
  private environmentId?: string;

  getEnvironmentId(): string | undefined {
    return this.environmentId;
  }
  private client: Centrifuge | null = null;
  private subscription: Subscription | null = null;
  private connectionId: string | null = null;
  private activeCommands = new Set<string>();
  private commandDeliveryDeadlines = new Map<string, number>();
  private commandDeliveryCleanupTimers = new Set<
    ReturnType<typeof setTimeout>
  >();
  private activeCommandChannelCleanups = new Set<() => void>();
  private isStoppingOrStopped = true;
  private commandOutputStopSource: DesktopAckStopSource = "command_cleanup";
  private startupGeneration = 0;
  private config: DesktopBridgeConfig;
  private publishQueue: CentrifugoPublishQueue | null = null;
  private operationRouter: OperationChannelRouter<Subscription> | null = null;
  private ptyControlQueues = new Map<string, Promise<void>>();
  private activePtySessions = new Set<string>();
  private activePtyChannels = new Map<string, () => void>();
  private killedPtySessions = new Set<string>();
  private nativeFileIpcAvailable: boolean | null = null;
  private nativeFileIpcFailure: DesktopFileFailure | undefined;
  private nativeAppVersion = "unknown";
  // Always assigned together with nativeAppVersion.
  private nativeVersionLookup: DesktopNativeVersionLookup = "unobserved";
  // Cleared at each start; set only by a timed-out lookup of a start that
  // passed its stop guard, so a stale start cannot overwrite it.
  private nativeVersionLate: NativeVersionLateObservation | undefined;
  // That observation's only follow-up timer; cleared at stop/start/terminate.
  private nativeVersionLateTimer: ReturnType<typeof setTimeout> | undefined;
  private nativePlatform = "unknown";
  private nativeLifecycle: NativeLifecycleTelemetry = {};
  /** Native identity proven at startup; older binaries have none. */
  private nativeSession: DesktopSessionIdentity | undefined;
  private sessionChallengeInFlight = false;
  /** The current start's pending registration auth wait, aborted at stop. */
  private registrationAuthWait: AbortController | null = null;
  /** The current heartbeat's pending auth hold, aborted at stop/restart. */
  private heartbeatAuthHold: AbortController | null = null;
  /** Pending Centrifugo token-refresh auth holds, aborted at stop/restart. */
  private tokenAuthHolds = new Set<AbortController>();
  /** A server auth rejection fences relay work until a successful heartbeat. */
  private relayAwaitingAuthenticatedHeartbeat = false;

  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlightGeneration: number | null = null;
  private consecutiveHeartbeatFailures = 0;
  private relayUnavailableAt: number | null = null;
  private successfulRelayConnections = 0;
  private relayStarted = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectOnlineListener: ((force?: boolean) => void) | null = null;
  private reconnectResumeCleanup: (() => void) | null = null;
  private clientOnlineTokenListener: (() => void) | null = null;
  private offlinePaused = false;
  private wakeReconnectInProgress = false;
  private wakeProbeInFlight = false;
  private tokenIssuedAtMs: number | null = null;
  private tokenTtlMs = DEFAULT_CENTRIFUGO_TOKEN_TTL_MS;
  private tokenClearedForRefresh = false;
  private tokenRefreshSeq = 0;
  /** When the current wait for a ready subscription began. */
  private reconnectWaitStartedAt: number | null = null;
  /** Last session challenge or dispatched operation for this connection. */
  private lastRunActivityAt: number | null = null;
  private staleReconnects = 0;
  private readonly relayTelemetry: DesktopRelayTelemetry;
  private readonly ackTelemetry = new DesktopAckTelemetry();
  constructor(config: DesktopBridgeConfig) {
    this.config = config;
    this.relayTelemetry =
      config.relayTelemetry ??
      new DesktopRelayTelemetry(captureAuthenticatedEvent);
  }

  /** Read after getOsInfo(), which proves this launch's native identity. */
  private registrationNativeSession() {
    const session = this.nativeSession;
    return session
      ? {
          nativeSession: {
            launchId: session.launchId,
            pageGeneration: session.pageGeneration,
          },
        }
      : {};
  }

  getConnectionId(): string | null {
    return this.connectionId;
  }

  isRelayConnected(): boolean {
    return (
      !this.isStoppingOrStopped &&
      this.relayStarted &&
      this.client?.state === State.Connected &&
      this.subscription?.state === SubscriptionState.Subscribed
    );
  }

  private recordTokenIssued(token: string, issuedAtMs: number): void {
    this.tokenIssuedAtMs = issuedAtMs;
    this.tokenTtlMs = extractTokenTtlMs(token);
    this.tokenClearedForRefresh = false;
  }

  private isTokenNearExpiry(now = Date.now()): boolean {
    if (this.tokenIssuedAtMs === null) return false;
    const refreshAfterMs = Math.max(
      0,
      this.tokenTtlMs - CENTRIFUGO_TOKEN_REFRESH_BUFFER_MS,
    );
    return now - this.tokenIssuedAtMs >= refreshAfterMs;
  }

  /**
   * Clear Centrifuge's cached JWT before a reconnect/wake handshake when local
   * elapsed wall-clock time shows the token has expired (e.g., across OS sleep
   * or a long disconnect). Immune to client/server clock skew.
   */
  private clearExpiredTokenIfNeeded(
    client: Centrifuge,
    { ignoreOffline = false }: { ignoreOffline?: boolean } = {},
  ): boolean {
    if (this.tokenClearedForRefresh || !this.isTokenNearExpiry()) {
      return false;
    }
    if (
      !ignoreOffline &&
      typeof navigator !== "undefined" &&
      navigator.onLine === false
    ) {
      return false;
    }
    this.tokenClearedForRefresh = true;
    (client as { setToken?: (token: string) => void }).setToken?.("");
    return true;
  }

  /**
   * Resume a Centrifuge client paused during an offline wait. When `force` is
   * true (explicit user Retry), bypass `navigator.onLine === false` so a stale
   * WKWebView offline flag cannot strand the bridge.
   */
  resumeIfOfflinePaused(force = false): boolean {
    if (
      this.isStoppingOrStopped ||
      !this.relayStarted ||
      !this.reconnectOnlineListener
    ) {
      return false;
    }
    if (
      !force &&
      typeof navigator !== "undefined" &&
      navigator.onLine === false
    ) {
      return false;
    }
    const resume = this.reconnectOnlineListener;
    resume(force);
    return true;
  }

  /**
   * Nudge an active bridge immediately after OS wake so half-open WebSockets
   * and stale presence recover without waiting for server ping timeout.
   */
  handleSystemWake(): void {
    if (
      this.isStoppingOrStopped ||
      !this.relayStarted ||
      !this.connectionId ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return;
    }
    void this.sendHeartbeat();
    const client = this.client;
    const subscription = this.subscription;
    if (!client || !subscription) return;

    if (this.resumeIfOfflinePaused(false)) {
      return;
    }

    if (client.state === State.Disconnected) {
      this.clearExpiredTokenIfNeeded(client);
      this.watchRelayReconnect();
      this.config.onConnectionState?.("connecting");
      client.connect();
      return;
    }

    if (
      client.state !== State.Connected ||
      subscription.state !== SubscriptionState.Subscribed
    ) {
      this.clearExpiredTokenIfNeeded(client);
      this.watchRelayReconnect();
      return;
    }

    if (this.isTokenNearExpiry()) {
      this.clearExpiredTokenIfNeeded(client);
      this.tokenRefreshSeq += 1;
      this.wakeReconnectInProgress = true;
      try {
        client.disconnect();
      } catch {
        this.wakeReconnectInProgress = false;
        return;
      }
      if (this.wakeReconnectInProgress) {
        this.wakeReconnectInProgress = false;
        this.watchRelayReconnect();
        this.config.onConnectionState?.("connecting");
        client.connect();
      }
      return;
    }

    if (this.wakeProbeInFlight) return;
    this.wakeProbeInFlight = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probeTimedOut = Symbol("wake_probe_timeout");
    void Promise.race([
      subscription.presence().then(
        () => "ok" as const,
        () => "failed" as const,
      ),
      new Promise<typeof probeTimedOut>((resolve) => {
        timer = setTimeout(
          () => resolve(probeTimedOut),
          DESKTOP_WAKE_PROBE_TIMEOUT_MS,
        );
      }),
    ])
      .then((outcome) => {
        if (
          outcome === "ok" ||
          this.isStoppingOrStopped ||
          this.client !== client ||
          this.subscription !== subscription ||
          (typeof navigator !== "undefined" && navigator.onLine === false)
        ) {
          return;
        }
        if (client.state === State.Connected) {
          this.clearExpiredTokenIfNeeded(client);
          this.tokenRefreshSeq += 1;
          this.wakeReconnectInProgress = true;
          try {
            client.disconnect();
          } catch {
            this.wakeReconnectInProgress = false;
            return;
          }
          if (this.wakeReconnectInProgress) {
            this.wakeReconnectInProgress = false;
            this.watchRelayReconnect();
            this.config.onConnectionState?.("connecting");
            client.connect();
          }
        }
      })
      .finally(() => {
        clearTimeout(timer);
        this.wakeProbeInFlight = false;
      });
  }

  private logRelayState(
    state: "connecting" | "connected" | "disconnected" | "error",
    details: Record<string, unknown> = {},
  ): void {
    const properties = {
      connectionId: this.connectionId,
      clientSurface: "desktop_bridge",
      state,
      reconnectAttempt: Math.max(0, this.successfulRelayConnections - 1),
      ...this.nativeLifecycle,
      ...details,
    };
    const message = JSON.stringify({
      timestamp: new Date().toISOString(),
      event: "desktop_bridge_relay_state_changed",
      ...properties,
    });
    if (state === "connected") {
      console.info("[desktop-bridge]", message);
    } else {
      console.warn("[desktop-bridge]", message);
    }
    this.relayTelemetry.record(
      state === "error"
        ? "desktop_bridge_relay_error"
        : "desktop_bridge_relay_state_changed",
      properties,
    );
  }

  // Call immediately before invoking the callback; each pending call keeps its
  // own value so a later invocation or transition cannot overwrite it.
  private nativeAuthInvocation(
    convexFunction: NativeAuthInvocation["convexFunction"],
  ): NativeAuthInvocation {
    return {
      convexFunction,
      frontendState: readNativeAuthFrontendState(
        this.config.readNativeAuthFrontendState,
      ),
      providerState: readClosedConvexAuthProviderState(
        this.config.readNativeAuthProviderState,
      ),
      tokenDecision: readNativeAuthTokenDecision(
        this.config.readNativeAuthTokenDecision,
      ),
    };
  }

  /**
   * Sample the same owner's frontend state when a hold expires. For a
   * rejected heartbeat, the original request and rejection fields stay
   * separate from this snapshot. No new request runs during the hold.
   * Omit the snapshot if the owner or generation changed or the read failed.
   * Sampled relay summaries retain the last stop's snapshot.
   * `recoveryStep` (a rejected heartbeat's hold only) adds which AuthKit await
   * the same-context pending recovery attempt is still in, if it is in one.
   */
  private heartbeatAuthHoldDeadlineSnapshot(
    recoveryStep = false,
  ): Record<string, string | number> {
    let fenced: NativeAuthFrontendState | undefined;
    try {
      fenced = this.config.readHeartbeatAuthHoldFrontendState?.();
    } catch {
      return {};
    }
    if (fenced === undefined) return {};
    const tokenDecision = readNativeAuthTokenDecision(
      this.config.readNativeAuthTokenDecision,
    );
    const step =
      recoveryStep &&
      tokenDecision.mode === "recovery" &&
      tokenDecision.outcome === "pending" &&
      tokenDecision.context === "same"
        ? readConvexAuthRecoveryStep(tokenDecision.attempt)
        : undefined;
    return {
      hold_deadline_snapshot_version: 1,
      hold_deadline_frontend_state: readNativeAuthFrontendState(() => fenced),
      hold_deadline_provider_state: readClosedConvexAuthProviderState(
        this.config.readNativeAuthProviderState,
      ),
      hold_deadline_token_mode: tokenDecision.mode,
      hold_deadline_token_outcome: tokenDecision.outcome,
      hold_deadline_token_result: tokenDecision.result,
      hold_deadline_token_age: tokenDecision.age,
      hold_deadline_token_context: tokenDecision.context,
      ...(step && { hold_deadline_recovery_step_v1: step }),
    };
  }

  private async sendHeartbeat(): Promise<void> {
    const connectionId = this.connectionId;
    const generation = this.startupGeneration;
    if (
      this.isStoppingOrStopped ||
      !connectionId ||
      this.heartbeatInFlightGeneration === generation
    )
      return;

    // Auto-resume if WKWebView dropped the DOM `online` event while the relay
    // was paused offline and connectivity is back on the heartbeat tick.
    if (this.offlinePaused) {
      this.resumeIfOfflinePaused(false);
    }

    // Convex queues unresolved mutations across disconnects. Keep the timer from
    // building a heartbeat backlog while the current request is still pending
    // or held for auth.
    this.heartbeatInFlightGeneration = generation;
    try {
      const gate = this.config.heartbeatAuthGate;
      if (!gate) {
        await this.invokeHeartbeat(connectionId, generation, "none");
        return;
      }
      await this.holdHeartbeatForAuth(
        gate,
        new AbortController(),
        connectionId,
        generation,
        undefined,
        (held) =>
          this.invokeHeartbeat(
            connectionId,
            generation,
            held ? "pre_send" : "none",
          ),
        (holdEnd) => this.stopHeldHeartbeat(holdEnd),
      );
    } finally {
      if (this.heartbeatInFlightGeneration === generation) {
        this.heartbeatInFlightGeneration = null;
      }
    }
  }

  /**
   * Asks the gate (or awaits `initialWake`, an answer it already gave) until
   * it permits this connection's heartbeat, holding at most one heartbeat
   * interval from the first deferral. `send` runs synchronously with the
   * gate's permitting answer, with no await between them, so a stale
   * continuation cannot heartbeat under a newer auth state. Stop/restart end
   * the hold silently; a deadline or ended auth calls `stopUnsent` instead.
   */
  private async holdHeartbeatForAuth(
    gate: HeartbeatAuthGate,
    hold: AbortController,
    connectionId: string,
    generation: number,
    initialWake: Promise<void> | undefined,
    send: (held: boolean) => Promise<void>,
    stopUnsent: (holdEnd: HeartbeatAuthHoldEnd) => void,
  ): Promise<void> {
    this.heartbeatAuthHold = hold;
    let wake = initialWake;
    let held = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerExpired = false;
    hold.signal.addEventListener("abort", () => clearTimeout(timer), {
      once: true,
    });
    try {
      let deadline: number | undefined;
      for (;;) {
        // Wall time keeps advancing while the computer sleeps, so a late
        // wake past the deadline never sends.
        if (deadline !== undefined && !(Date.now() < deadline)) {
          stopUnsent("deadline");
          return;
        }
        let answer: boolean | Promise<void>;
        if (wake) {
          answer = wake;
          wake = undefined;
        } else {
          try {
            answer = gate(hold.signal, held);
          } catch {
            // A gate fault can never create a hold, only end one.
            answer = !held;
          }
        }
        if (answer === true) break;
        if (answer === false) {
          stopUnsent("auth_ended");
          return;
        }
        held = true;
        if (deadline === undefined) {
          deadline = Date.now() + LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS;
          // Keep the original timer across wakes, even if the wall clock
          // moves backward.
          timer = setTimeout(() => {
            timerExpired = true;
            hold.abort();
          }, LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS);
        }
        const result = await waitForHeartbeatAuth(answer, hold.signal);
        if (
          this.heartbeatAuthHold !== hold ||
          this.isStoppingOrStopped ||
          this.connectionId !== connectionId ||
          this.startupGeneration !== generation
        )
          return;
        if (timerExpired) {
          stopUnsent("deadline");
          return;
        }
        if (result === "aborted" || hold.signal.aborted) return;
        if (result === "auth_ended") {
          stopUnsent(result);
          return;
        }
      }
    } finally {
      // Detach any pending auth waiter and deadline timer.
      hold.abort();
      if (this.heartbeatAuthHold === hold) this.heartbeatAuthHold = null;
    }
    // Reached synchronously from the gate's permitting answer.
    await send(held);
  }

  /** A held heartbeat is never sent: it stops as an auth failure would. */
  private stopHeldHeartbeat(holdEnd: HeartbeatAuthHoldEnd): void {
    this.logRelayState("disconnected", {
      source: "heartbeat_auth_hold",
      reason: "heartbeat_auth_hold_exhausted",
      holdEnd,
      ...(holdEnd === "deadline" && this.heartbeatAuthHoldDeadlineSnapshot()),
    });
    this.terminateClient("unauthenticated");
  }

  /**
   * The one recovery for a heartbeat auth rejection that raced our token
   * recovery: invoked directly while Convex was committed authenticated with
   * the provider ready, not after any auth hold, and caught while our token
   * recovery holds Convex in loading. The SDK can clear auth for a missing
   * token in that window, so this rejection alone does not prove the session
   * ended; the backend rejects it before any read or write. Only the existing
   * gate's initial wait for this owner and generation defers the stop: any
   * other answer, a missing gate or a gate fault keeps it terminal now.
   * Synchronous, so a declined recovery stops exactly as before.
   */
  private rejectedHeartbeatRecovery(
    invocation: NativeAuthInvocation,
    diagnostics: Record<string, string | number>,
  ):
    | { gate: HeartbeatAuthGate; hold: AbortController; wake: Promise<void> }
    | undefined {
    const gate = this.config.heartbeatAuthGate;
    if (
      !gate ||
      invocation.convexFunction !== "localSandbox:heartbeatDesktop" ||
      invocation.frontendState !== "owner_present_convex_authenticated" ||
      invocation.providerState !== "ready" ||
      diagnostics.native_auth_frontend_state !==
        "owner_present_convex_loading" ||
      diagnostics.native_auth_provider_state !== "token_recovery"
    )
      return undefined;
    const hold = new AbortController();
    let answer: boolean | Promise<void>;
    try {
      answer = gate(hold.signal, false);
    } catch {
      answer = true;
    }
    if (typeof answer === "boolean") {
      hold.abort();
      return undefined;
    }
    return { gate, hold, wake: answer };
  }

  /** Preserve the original rejection when a deferred heartbeat cannot resume. */
  private stopRejectedHeartbeat(
    diagnostics: Record<string, string | number>,
    holdEnd: HeartbeatAuthHoldEnd,
  ): void {
    this.logRelayState("disconnected", {
      reason: "heartbeat_unauthenticated",
      ...diagnostics,
      source: "heartbeat_auth_retry",
      holdEnd,
      ...(holdEnd === "deadline" &&
        this.heartbeatAuthHoldDeadlineSnapshot(true)),
    });
    this.terminateClient("unauthenticated");
  }

  private async invokeHeartbeat(
    connectionId: string,
    generation: number,
    holdOrigin: HeartbeatAuthHoldOrigin,
  ): Promise<void> {
    let invocation = this.nativeAuthInvocation("localSandbox:heartbeatDesktop");
    try {
      const result = await this.config.heartbeatDesktop({ connectionId });
      if (
        this.isStoppingOrStopped ||
        this.connectionId !== connectionId ||
        this.startupGeneration !== generation
      )
        return;
      if (!result.success) {
        // The legacy heartbeat response has no reason. Resolve it through the
        // existing token endpoint so a displaced session cannot kick its replacement.
        // An auth failure here belongs to this callback, not the earlier heartbeat.
        invocation = this.nativeAuthInvocation(
          "localSandbox:refreshCentrifugoTokenDesktop",
        );
        const state = await this.config.refreshCentrifugoTokenDesktop({
          connectionId,
        });
        if (
          this.isStoppingOrStopped ||
          this.connectionId !== connectionId ||
          this.startupGeneration !== generation
        )
          return;
        const reason = state.ok
          ? "connection_inactive"
          : terminationReason(state);
        this.logRelayState("disconnected", {
          reason: "heartbeat_connection_inactive",
          ...(isDesktopAckStopSource(reason) && { terminationReason: reason }),
        });
        this.terminateClient(reason);
        return;
      }
      // Success proves the live backend authenticated the owner of this
      // connection. A frontend auth wake alone never reopens the relay.
      this.relayAwaitingAuthenticatedHeartbeat = false;
      if (holdOrigin !== "none") {
        this.logRelayState("connected", {
          source:
            holdOrigin === "post_rejection"
              ? "heartbeat_auth_retry"
              : "heartbeat_auth_hold",
        });
      }
      if (this.consecutiveHeartbeatFailures > 0) {
        this.logRelayState("connected", {
          source: "heartbeat",
          recoveredAfterFailures: this.consecutiveHeartbeatFailures,
        });
        this.consecutiveHeartbeatFailures = 0;
      }
    } catch (error) {
      if (
        this.isStoppingOrStopped ||
        this.connectionId !== connectionId ||
        this.startupGeneration !== generation
      )
        return;
      if (isUnauthenticatedConvexError(error)) {
        const diagnostics = nativeAuthDiagnostics(
          error,
          invocation,
          this.config,
        );
        // One reissue per tick: never after a pre-send hold or a reissue.
        const recovery =
          holdOrigin === "none"
            ? this.rejectedHeartbeatRecovery(invocation, diagnostics)
            : undefined;
        if (recovery) {
          this.relayAwaitingAuthenticatedHeartbeat = true;
          await this.holdHeartbeatForAuth(
            recovery.gate,
            recovery.hold,
            connectionId,
            generation,
            recovery.wake,
            () =>
              this.invokeHeartbeat(connectionId, generation, "post_rejection"),
            (holdEnd) => this.stopRejectedHeartbeat(diagnostics, holdEnd),
          );
          return;
        }
        this.logRelayState("disconnected", {
          reason: "heartbeat_unauthenticated",
          ...diagnostics,
          ...(holdOrigin === "post_rejection" && {
            source: "heartbeat_auth_retry",
          }),
        });
        const settlement = this.heartbeatAuthSettlementReport(
          connectionId,
          invocation,
          diagnostics,
        );
        this.terminateClient("unauthenticated");
        if (settlement) {
          try {
            this.config.observeHeartbeatAuthSettlement?.(settlement);
          } catch {
            // Diagnostics only.
          }
        }
        return;
      }
      this.consecutiveHeartbeatFailures += 1;
      if (
        this.consecutiveHeartbeatFailures === 1 ||
        this.consecutiveHeartbeatFailures % 4 === 0
      ) {
        this.logRelayState("error", {
          errorType: "heartbeat",
          consecutiveFailures: this.consecutiveHeartbeatFailures,
          error:
            error instanceof Error ? error.message : String(error ?? "unknown"),
        });
      }
    }
  }

  /**
   * The one-shot report for an exact heartbeat auth stop that the stop's own
   * fields cannot settle: invoked during our token recovery and still loading
   * at the stop. Carries only the stop's existing correlation fields and is
   * bound to the analytics owner read at the stop.
   */
  private heartbeatAuthSettlementReport(
    connectionId: string,
    invocation: NativeAuthInvocation,
    diagnostics: Record<string, string | number>,
  ): ((outcome: HeartbeatAuthSettlementOutcome) => void) | undefined {
    try {
      const owner = readAnalyticsOwner();
      if (
        !this.config.observeHeartbeatAuthSettlement ||
        invocation.convexFunction !== "localSandbox:heartbeatDesktop" ||
        !HEARTBEAT_AUTH_RECOVERY_PROVIDER_STATES.has(
          invocation.providerState,
        ) ||
        diagnostics.native_auth_frontend_state !==
          "owner_present_convex_loading" ||
        !owner
      )
        return undefined;
      const startedAt = readDiagnosticClock();
      const { native_launch_id, native_page_generation } = this.nativeLifecycle;
      const requestId = diagnostics.convex_request_id;
      let open = true;
      return (outcome) => {
        if (!open) return;
        open = false;
        try {
          if (readAnalyticsOwner() !== owner) return;
          captureQueuedAuthenticatedEvent({
            event: HEARTBEAT_AUTH_SETTLEMENT_EVENT,
            properties: {
              connectionId,
              version: 1,
              outcome,
              ...(outcome !== "unsettled" && {
                latency: heartbeatAuthSettlementLatency(startedAt),
              }),
              ...(typeof requestId === "string" && {
                convex_request_id: requestId,
              }),
              ...(native_launch_id !== undefined && {
                native_launch_id,
                native_page_generation,
              }),
            },
            dedupeKey: connectionId,
          });
        } catch {
          // Diagnostics only.
        }
      };
    } catch {
      return undefined;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    void this.sendHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      void this.sendHeartbeat();
    }, LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    this.heartbeatAuthHold?.abort();
    this.heartbeatAuthHold = null;
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private abortTokenAuthHolds(): void {
    for (const hold of this.tokenAuthHolds) hold.abort();
    this.tokenAuthHolds.clear();
  }

  private async holdTokenRefreshForAuth<T>(
    gate: HeartbeatAuthGate,
    hold: AbortController,
    connectionId: string,
    generation: number,
    initialWake: Promise<void> | undefined,
    send: (held: boolean) => Promise<T>,
    stopUnsent: (holdEnd: HeartbeatAuthHoldEnd) => never,
  ): Promise<T> {
    this.tokenAuthHolds.add(hold);
    let wake = initialWake;
    let held = Boolean(initialWake);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerExpired = false;
    let deadline: number | undefined;
    const armDeadline = () => {
      if (deadline !== undefined) return;
      deadline = Date.now() + LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS;
      timer = setTimeout(() => {
        timerExpired = true;
        hold.abort();
      }, LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS);
    };
    hold.signal.addEventListener("abort", () => clearTimeout(timer), {
      once: true,
    });
    if (wake) armDeadline();
    try {
      for (;;) {
        if (
          this.isStoppingOrStopped ||
          this.connectionId !== connectionId ||
          this.startupGeneration !== generation
        ) {
          throw new Error(
            "[DesktopSandboxBridge] Cannot refresh token: bridge stopped",
          );
        }
        if (deadline !== undefined && !(Date.now() < deadline)) {
          stopUnsent("deadline");
        }
        let answer: boolean | Promise<void>;
        if (wake) {
          answer = wake;
          wake = undefined;
        } else {
          try {
            answer = gate(hold.signal, held);
          } catch {
            answer = !held;
          }
        }
        if (answer === true) break;
        if (answer === false) {
          stopUnsent("auth_ended");
        }
        held = true;
        armDeadline();
        const result = await waitForHeartbeatAuth(answer, hold.signal);
        if (
          this.isStoppingOrStopped ||
          this.connectionId !== connectionId ||
          this.startupGeneration !== generation
        ) {
          throw new Error(
            "[DesktopSandboxBridge] Cannot refresh token: bridge stopped",
          );
        }
        if (timerExpired) {
          stopUnsent("deadline");
        }
        if (result === "aborted" || hold.signal.aborted) {
          throw new Error(
            "[DesktopSandboxBridge] Cannot refresh token: bridge stopped",
          );
        }
        if (result === "auth_ended") {
          stopUnsent(result);
        }
      }
    } finally {
      hold.abort();
      this.tokenAuthHolds.delete(hold);
    }
    // Reached synchronously from the gate's permitting answer.
    return await send(held);
  }

  private stopHeldTokenRefresh(holdEnd: HeartbeatAuthHoldEnd): void {
    this.logRelayState("disconnected", {
      source: "token_refresh_auth_hold",
      reason: "token_refresh_auth_hold_exhausted",
      holdEnd,
      ...(holdEnd === "deadline" && this.heartbeatAuthHoldDeadlineSnapshot()),
    });
    this.terminateClient("unauthenticated");
  }

  private rejectedTokenRefreshRecovery(
    diagnostics: Record<string, string | number>,
  ):
    | { gate: HeartbeatAuthGate; hold: AbortController; wake: Promise<void> }
    | undefined {
    const gate = this.config.heartbeatAuthGate;
    if (
      !gate ||
      diagnostics.native_auth_frontend_state !==
        "owner_present_convex_loading" ||
      !HEARTBEAT_AUTH_RECOVERY_PROVIDER_STATES.has(
        diagnostics.native_auth_provider_state as ConvexAuthProviderState,
      )
    )
      return undefined;
    const hold = new AbortController();
    let answer: boolean | Promise<void>;
    try {
      answer = gate(hold.signal, false);
    } catch {
      answer = true;
    }
    if (typeof answer === "boolean") {
      hold.abort();
      return undefined;
    }
    return { gate, hold, wake: answer };
  }

  private stopRejectedTokenRefresh(
    connectionId: string,
    diagnostics: Record<string, string | number>,
    holdEnd: HeartbeatAuthHoldEnd,
  ): void {
    const eventProps = {
      connectionId,
      clientSurface: "desktop_bridge",
      reason: "unauthenticated" as const,
      ...diagnostics,
      source: "token_refresh_auth_retry",
      holdEnd,
    };
    console.warn(
      "[DesktopSandboxBridge] Centrifugo refresh aborted — user not authenticated; stopping client to break retry loop",
      eventProps,
    );
    captureAuthenticatedEvent("sandbox_connection_terminated", eventProps);
    this.terminateClient("unauthenticated");
  }

  private recordPendingPtyKillTombstone(sessionId: string): void {
    this.killedPtySessions.delete(sessionId);
    this.killedPtySessions.add(sessionId);
    if (this.killedPtySessions.size > MAX_KILLED_PTY_TOMBSTONES) {
      const oldest = this.killedPtySessions.values().next().value;
      if (oldest !== undefined) this.killedPtySessions.delete(oldest);
    }
  }

  private cleanupActiveCommandChannels(): void {
    const cleanups = [...this.activeCommandChannelCleanups];
    this.activeCommandChannelCleanups.clear();
    for (const cleanup of cleanups) {
      cleanup();
    }
  }

  private killTrackedPtySessions(): void {
    const sessionIds = [...this.activePtySessions];
    this.activePtySessions.clear();
    const channelCleanups = [...this.activePtyChannels.values()];
    this.activePtyChannels.clear();
    this.killedPtySessions.clear();
    for (const cleanup of channelCleanups) {
      cleanup();
    }
    if (sessionIds.length === 0) return;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        Promise.allSettled(
          sessionIds.map((sessionId) =>
            invoke("execute_pty_kill", { sessionId }),
          ),
        ),
      )
      .catch(() => {});
  }

  private clearClientOnlineTokenListener(): void {
    if (this.clientOnlineTokenListener) {
      if (typeof window !== "undefined") {
        window.removeEventListener("online", this.clientOnlineTokenListener);
      }
      this.clientOnlineTokenListener = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.reconnectResumeCleanup) {
      this.reconnectResumeCleanup();
      this.reconnectResumeCleanup = null;
    }
    this.reconnectOnlineListener = null;
    this.offlinePaused = false;
    this.reconnectWaitStartedAt = null;
  }

  /**
   * A run whose watcher proved this native session waits for this same
   * connection to return; a new registration can never satisfy it. Its window
   * starts when it notices the outage, so hold for LOCAL_RUN_HOST_HOLD_MS.
   * Only recent run activity counts, so an idle bridge still renegotiates its
   * transport after the shorter timeout.
   */
  private runMayAwaitConnection(now: number): boolean {
    const outageStartedAt = this.reconnectWaitStartedAt;
    const activityAt = this.lastRunActivityAt;
    return (
      outageStartedAt !== null &&
      activityAt !== null &&
      outageStartedAt - activityAt <= DESKTOP_RUN_ACTIVITY_WINDOW_MS &&
      now - outageStartedAt < LOCAL_RUN_HOST_HOLD_MS
    );
  }

  private watchRelayReconnect(): void {
    if (
      !this.relayStarted ||
      this.reconnectTimer ||
      this.reconnectOnlineListener ||
      this.isStoppingOrStopped
    )
      return;
    this.reconnectWaitStartedAt ??= Date.now();
    // Centrifuge pins its first working transport. A fresh bridge lets its
    // WebSocket/HTTP fallback negotiation run again after a persistent outage.
    // Only a ready subscription clears this deadline, not a socket handshake.
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isStoppingOrStopped) return;
      // An executing command and its retained output belong to this connection.
      // Re-registering while the worker still awaits it abandons that output.
      // Keep the SDK reconnecting until the bounded command delivery window ends.
      const now = Date.now();
      const heldForRunOrCommand =
        [...this.commandDeliveryDeadlines.values()].some(
          (deadline) => deadline > now,
        ) || this.runMayAwaitConnection(now);

      if (
        typeof navigator !== "undefined" &&
        navigator.onLine === false &&
        typeof window !== "undefined"
      ) {
        // Do not tear down the bridge while still offline. Always wait for
        // connectivity to return, then apply the retirement bound (preserving
        // active run/command holds) once online.
        const onOnline = (force = false) => {
          if (this.reconnectOnlineListener !== onOnline) return;
          this.reconnectOnlineListener = null;
          this.reconnectResumeCleanup?.();
          this.reconnectResumeCleanup = null;
          const wasOfflinePaused = this.offlinePaused;
          this.offlinePaused = false;
          if (this.isStoppingOrStopped || !this.relayStarted) return;
          const returnedAt = Date.now();
          const offlineElapsedMs =
            this.reconnectWaitStartedAt !== null
              ? returnedAt - this.reconnectWaitStartedAt
              : 0;
          const stillHeld =
            [...this.commandDeliveryDeadlines.values()].some(
              (deadline) => deadline > returnedAt,
            ) || this.runMayAwaitConnection(returnedAt);
          if (!stillHeld && offlineElapsedMs >= LOCAL_SANDBOX_RETIRE_AFTER_MS) {
            this.logRelayState("error", {
              errorType: "reconnect_readiness",
              reason: "offline_retired",
            });
            this.terminateClient("transport_disconnected");
            return;
          }
          if (this.client) {
            this.clearExpiredTokenIfNeeded(this.client, {
              ignoreOffline: force,
            });
            if (wasOfflinePaused) {
              this.config.onConnectionState?.("connecting");
              this.client.connect();
            }
          }
          this.watchRelayReconnect();
        };
        const handleWindowOnline = () => onOnline(false);
        const handleWindowFocus = () => {
          if (navigator.onLine !== false) onOnline(false);
        };
        const handleVisibilityChange = () => {
          if (
            typeof document !== "undefined" &&
            document.visibilityState === "visible" &&
            navigator.onLine !== false
          ) {
            onOnline(false);
          }
        };
        this.reconnectOnlineListener = onOnline;
        this.reconnectResumeCleanup = () => {
          window.removeEventListener("online", handleWindowOnline);
          window.removeEventListener("focus", handleWindowFocus);
          if (typeof document !== "undefined") {
            document.removeEventListener(
              "visibilitychange",
              handleVisibilityChange,
            );
          }
        };
        window.addEventListener("online", handleWindowOnline, { once: true });
        window.addEventListener("focus", handleWindowFocus);
        if (typeof document !== "undefined") {
          document.addEventListener("visibilitychange", handleVisibilityChange);
        }
        // Pause Centrifuge's 5s reconnect loop while offline so it does not
        // spin sockets/timers/error telemetry indefinitely. Only pause when no
        // legacy (non-ack-v1) command is running or draining retained output,
        // since legacy publish retries do not treat clientDisconnected as transient.
        const hasLegacyCommand =
          [...this.activeCommands].some(
            (id) => !this.acknowledgedOutputs.has(id),
          ) ||
          [...this.commandDeliveryDeadlines.keys()].some(
            (id) => !this.acknowledgedOutputs.has(id),
          );
        const canPauseClient = this.client !== null && !hasLegacyCommand;
        if (canPauseClient && this.client) {
          this.tokenRefreshSeq += 1;
          this.offlinePaused = true;
          try {
            this.client.disconnect();
          } catch {
            this.offlinePaused = false;
          }
        }
        // Close the race where connectivity returned before listener setup.
        if (
          this.reconnectOnlineListener === onOnline &&
          navigator.onLine !== false
        ) {
          onOnline(false);
        }
        return;
      }

      if (heldForRunOrCommand) {
        this.watchRelayReconnect();
        return;
      }
      this.logRelayState("error", {
        errorType: "reconnect_readiness",
        reason: "reconnect_timeout",
      });
      this.terminateClient("transport_disconnected");
    }, DESKTOP_BRIDGE_RECONNECT_TIMEOUT_MS);
  }

  private terminateClient(reason: DesktopBridgeTerminationReason): void {
    if (this.isStoppingOrStopped) return;
    this.commandOutputStopSource = reason;
    this.isStoppingOrStopped = true;
    this.offlinePaused = false;
    this.wakeReconnectInProgress = false;
    this.tokenIssuedAtMs = null;
    this.tokenClearedForRefresh = false;
    this.tokenRefreshSeq = 0;
    this.clearClientOnlineTokenListener();
    this.abortTokenAuthHolds();
    this.killTrackedPtySessions();
    this.cleanupActiveCommandChannels();
    for (const stream of this.acknowledgedOutputs.values()) stream.stop();
    this.ackTelemetry.dispose();
    this.acknowledgedOutputs.clear();
    this.commandDeliveryDeadlines.clear();
    for (const timer of this.commandDeliveryCleanupTimers) clearTimeout(timer);
    this.commandDeliveryCleanupTimers.clear();
    this.clearNativeVersionLateReportTimer();
    this.stopHeartbeat();
    this.relayStarted = false;
    this.clearReconnectTimer();
    if (!this.config.relayTelemetry) {
      this.relayTelemetry.flush();
      this.relayTelemetry.reset();
    }
    const client = this.client;
    const subscription = this.subscription;
    this.client = null;
    this.subscription = null;
    this.publishQueue?.close();
    this.publishQueue = null;
    this.operationRouter?.stop();
    this.operationRouter = null;
    this.ptyControlQueues.clear();
    this.connectionId = null;
    try {
      subscription?.unsubscribe();
    } catch {
      // already in a terminal state
    }
    try {
      subscription?.removeAllListeners();
    } catch {
      // already in a terminal state
    }
    try {
      if (subscription) client?.removeSubscription(subscription);
    } catch {
      // already in a terminal state
    }
    try {
      client?.disconnect();
    } catch {
      // already in a terminal state
    }
    try {
      client?.removeAllListeners();
    } catch {
      // already in a terminal state
    }
    this.config.onTerminated?.(reason);
  }

  async start(): Promise<string> {
    const generation = ++this.startupGeneration;
    const wasStopped = () =>
      this.isStoppingOrStopped || generation !== this.startupGeneration;
    this.registrationAuthWait?.abort();
    this.heartbeatAuthHold?.abort();
    this.heartbeatAuthHold = null;
    this.abortTokenAuthHolds();
    this.offlinePaused = false;
    this.wakeReconnectInProgress = false;
    this.wakeProbeInFlight = false;
    this.tokenIssuedAtMs = null;
    this.tokenTtlMs = DEFAULT_CENTRIFUGO_TOKEN_TTL_MS;
    this.tokenClearedForRefresh = false;
    this.tokenRefreshSeq = 0;
    this.clearClientOnlineTokenListener();
    this.killedPtySessions.clear();
    this.relayAwaitingAuthenticatedHeartbeat = false;
    this.isStoppingOrStopped = false;
    this.commandOutputStopSource = "command_cleanup";
    this.nativeFileIpcAvailable = null;
    this.nativeFileIpcFailure = undefined;
    this.nativeLifecycle = {};
    this.nativeSession = undefined;
    this.lastRunActivityAt = null;
    this.nativeVersionLate = undefined;
    this.clearNativeVersionLateReportTimer();
    // Diagnostics only: the analytics owner before this start's first IPC.
    const analyticsOwner = readAnalyticsOwner();
    // Older desktop binaries do not expose identity yet. Keep their legacy
    // registration path until the native update is installed.
    const { invoke } = await import("@tauri-apps/api/core");
    let environmentId: string | undefined;
    try {
      environmentId = await invoke<string>("get_environment_id");
    } catch (error) {
      if (
        !String(error).includes("get_environment_id") ||
        !/not found|unknown command|not registered|not allowed by acl/i.test(
          String(error),
        )
      )
        throw error;
    }
    if (wasStopped()) throw new Error("Desktop bridge stopped during startup");
    this.environmentId = environmentId;
    // Identity is local; saved tasks must recognize this computer even when
    // backend registration or relay readiness fails during startup.
    if (environmentId) {
      this.config.onConnectionState?.("connecting", environmentId);
    }
    const nativeVersion = await this.lookupNativeAppVersion(
      generation,
      analyticsOwner,
    );
    if (wasStopped()) throw new Error("Desktop bridge stopped during startup");
    // Every adapter choice below reads this version, so a timed-out lookup
    // gets the rest of its existing late window on that same IPC first.
    const version = nativeVersion.pending
      ? ((await this.settleTimedOutNativeVersion(nativeVersion.pending)) ??
        nativeVersion.version)
      : nativeVersion.version;
    if (wasStopped()) throw new Error("Desktop bridge stopped during startup");
    // Only a start that is still current may commit its version or publish
    // its late observation. The lookup class still records the 500ms result.
    this.nativeAppVersion = version;
    this.nativeVersionLookup = nativeVersion.lookup;
    this.nativeVersionLate = nativeVersion.late;
    const osInfo = await this.getOsInfo();
    if (wasStopped()) throw new Error("Desktop bridge stopped during startup");
    const platform =
      osInfo?.platform === "win32" ? "windows" : osInfo?.platform;
    this.nativePlatform = ["darwin", "linux", "windows"].includes(
      platform ?? "",
    )
      ? platform!
      : "unknown";
    const files = await this.probeFileBridge();
    const commandStdin = await this.probeCommandStdin();
    if (wasStopped()) throw new Error("Desktop bridge stopped during startup");

    // Local identity is already published above; only the backend
    // registration waits for the session's auth to settle.
    const gate = this.config.registrationAuthGate;
    if (gate) {
      const wait = new AbortController();
      this.registrationAuthWait = wait;
      try {
        for (
          let ready = gate(wait.signal);
          ready !== true;
          ready = gate(wait.signal)
        ) {
          // Do not accumulate abort listeners across auth-state wakes.
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<void>((resolve) => {
            onAbort = resolve;
            if (wait.signal.aborted) resolve();
            else wait.signal.addEventListener("abort", onAbort, { once: true });
          });
          try {
            await Promise.race([ready, aborted]);
          } finally {
            if (onAbort) wait.signal.removeEventListener("abort", onAbort);
          }
          if (wasStopped())
            throw new Error("Desktop bridge stopped during startup");
        }
        if (wasStopped())
          throw new Error("Desktop bridge stopped during startup");
      } finally {
        if (this.registrationAuthWait === wait)
          this.registrationAuthWait = null;
      }
    }
    // No await between the gate's final answer and this invocation, so a
    // stale continuation cannot register under a newer auth state.
    const registration = this.nativeAuthInvocation(
      "localSandbox:connectDesktop",
    );
    const registrationRefreshing = readRegistrationAuthRefreshing(
      this.config.readRegistrationAuthRefreshing,
    );
    let registered: Awaited<ReturnType<DesktopBridgeConfig["connectDesktop"]>>;
    const registrationStartedAt = Date.now();
    try {
      registered = await this.config.connectDesktop({
        ...(environmentId ? { environmentId } : {}),
        connectionName: osInfo?.hostname || "Desktop",
        osInfo,
        capabilities: {
          commands: true,
          pty: true,
          files,
          operationChannels: true,
          ...(commandStdin && { commandStdin: true }),
        },
        // Lets the server recognize this same session when it reconnects.
        ...this.registrationNativeSession(),
      });
    } catch (error) {
      // Observe only: an authentication rejection before any connection ID
      // exists. The caller still receives this exact error and owns retries.
      try {
        if (!wasStopped() && isUnauthenticatedConvexError(error)) {
          this.logRelayState("error", {
            source: "registration",
            errorType: "unauthenticated",
            native_app_version: this.nativeAppVersion,
            native_platform: this.nativePlatform,
            ...nativeAuthDiagnostics(error, registration, this.config),
            // The invocation's flag, only if the same owner and generation
            // still hold at the rejection.
            ...(registrationRefreshing !== undefined &&
              readRegistrationAuthRefreshing(
                this.config.readRegistrationAuthRefreshing,
              ) !== undefined && {
                native_auth_request_refreshing_v1: registrationRefreshing
                  ? "yes"
                  : "no",
              }),
          });
        }
      } catch {
        // Diagnostics must not replace the registration error.
      }
      throw error;
    }
    const { connectionId, centrifugoToken, centrifugoWsUrl } = registered;

    if (wasStopped()) {
      // stop() could not see this connection while registration was pending.
      // Clean up only this attempt, without touching a newer start's relay.
      void this.config.disconnectDesktop({ connectionId }).catch(() => {
        console.warn(
          "[DesktopSandboxBridge] Failed to disconnect canceled startup",
        );
      });
      throw new Error("Desktop bridge stopped during startup");
    }

    this.connectionId = connectionId;
    this.recordTokenIssued(centrifugoToken, registrationStartedAt);
    // Diagnostics only: an analytics identity switch across registration
    // forfeits this connection's optional late-version follow-up.
    if (
      this.nativeVersionLate &&
      readAnalyticsOwner() !== this.nativeVersionLate.owner
    )
      this.nativeVersionLate.owner = undefined;

    const transportConfig = buildCentrifugoTransportConfig(centrifugoWsUrl);
    this.staleReconnects = 0;
    const isCurrentTokenConnection = () =>
      !this.isStoppingOrStopped &&
      this.connectionId === connectionId &&
      this.startupGeneration === generation;
    const invokeTokenRefresh = async (
      alreadyHeld: boolean,
      refreshSeq: number,
    ): Promise<string> => {
      if (!isCurrentTokenConnection()) {
        throw new Error(
          "[DesktopSandboxBridge] Cannot refresh token: connectionId is null",
        );
      }
      let result: RefreshTokenResult;
      const invocation = this.nativeAuthInvocation(
        "localSandbox:refreshCentrifugoTokenDesktop",
      );
      const refreshStartedAt = Date.now();
      try {
        result = await this.config.refreshCentrifugoTokenDesktop({
          connectionId,
        });
      } catch (error) {
        if (!isCurrentTokenConnection()) throw error;
        if (isUnauthenticatedConvexError(error)) {
          const diagnostics = nativeAuthDiagnostics(
            error,
            invocation,
            this.config,
          );
          const recovery = !alreadyHeld
            ? this.rejectedTokenRefreshRecovery(diagnostics)
            : undefined;
          if (recovery) {
            return await this.holdTokenRefreshForAuth(
              recovery.gate,
              recovery.hold,
              connectionId,
              generation,
              recovery.wake,
              () => invokeTokenRefresh(true, ++this.tokenRefreshSeq),
              (holdEnd) => {
                this.stopRejectedTokenRefresh(
                  connectionId,
                  diagnostics,
                  holdEnd,
                );
                throw error;
              },
            );
          }
          const eventProps = {
            connectionId,
            clientSurface: "desktop_bridge",
            reason: "unauthenticated" as const,
            ...diagnostics,
          };
          console.warn(
            "[DesktopSandboxBridge] Centrifugo refresh aborted — user not authenticated; stopping client to break retry loop",
            eventProps,
          );
          captureAuthenticatedEvent(
            "sandbox_connection_terminated",
            eventProps,
          );
          this.terminateClient("unauthenticated");
        } else {
          console.error(
            "[DesktopSandboxBridge] Failed to refresh Centrifugo token:",
            error,
          );
        }
        throw error;
      }
      if (result.ok) {
        if (alreadyHeld && !isCurrentTokenConnection()) {
          throw new Error(
            "[DesktopSandboxBridge] Cannot refresh token: connectionId is null",
          );
        }
        if (isCurrentTokenConnection() && refreshSeq === this.tokenRefreshSeq) {
          this.recordTokenIssued(result.centrifugoToken, refreshStartedAt);
        }
        return result.centrifugoToken;
      }
      if (!isCurrentTokenConnection()) {
        throw new Error(`Centrifugo refresh aborted: ${result.reason}`);
      }

      const eventProps = {
        connectionId,
        clientSurface: "desktop_bridge",
        reason: result.reason,
        serverConnectionId: result.connectionId,
        serverClientVersion: result.clientVersion,
        serverStatus: result.status,
        disconnectReason: result.disconnectReason,
        msSinceDisconnected: result.msSinceDisconnected,
        msSinceLastHeartbeat: result.msSinceLastHeartbeat,
        msSinceCreated: result.msSinceCreated,
      };
      console.warn(
        "[DesktopSandboxBridge] Centrifugo refresh aborted — server reports connection terminated; stopping client to break retry loop",
        eventProps,
      );
      captureAuthenticatedEvent("sandbox_connection_terminated", eventProps);
      this.terminateClient(terminationReason(result));
      throw new Error(`Centrifugo refresh aborted: ${result.reason}`);
    };
    this.client = new Centrifuge(transportConfig.endpoints, {
      token: centrifugoToken,
      emulationEndpoint: transportConfig.emulationEndpoint,
      maxReconnectDelay: DESKTOP_RELAY_MAX_RECONNECT_DELAY_MS,
      getToken: async () => {
        if (!isCurrentTokenConnection()) {
          throw new Error(
            "[DesktopSandboxBridge] Cannot refresh token: connectionId is null",
          );
        }
        const refreshSeq = ++this.tokenRefreshSeq;
        const gate = this.config.heartbeatAuthGate;
        if (!gate) return invokeTokenRefresh(false, refreshSeq);
        return this.holdTokenRefreshForAuth(
          gate,
          new AbortController(),
          connectionId,
          generation,
          undefined,
          (held) => invokeTokenRefresh(held, refreshSeq),
          (holdEnd) => {
            this.stopHeldTokenRefresh(holdEnd);
            throw new Error(`Centrifugo refresh aborted: ${holdEnd}`);
          },
        );
      },
    });
    const client = this.client;

    const userId = this.extractUserIdFromToken(centrifugoToken);
    const channel = sandboxConnectionChannel(userId, connectionId);
    const subscription = this.client.newSubscription(channel);
    this.subscription = subscription;
    this.publishQueue = new CentrifugoPublishQueue(async (message) => {
      // Queued work can outlive stop() or a reconnect; never publish it on a
      // replacement subscription.
      if (this.isStoppingOrStopped || this.subscription !== subscription)
        return;
      await subscription.publish(message);
    });

    client.on("connecting", (ctx) => {
      if (this.isStoppingOrStopped) return;
      this.clearExpiredTokenIfNeeded(client);
      if (this.relayUnavailableAt === null) {
        this.relayUnavailableAt = Date.now();
      }
      this.watchRelayReconnect();
      this.config.onConnectionState?.("connecting");
      this.logRelayState("connecting", {
        code: ctx.code,
        reason: ctx.reason,
      });
    });
    client.on("connected", (ctx) => {
      if (this.isStoppingOrStopped) return;
      this.successfulRelayConnections += 1;
      this.logRelayState("connected", {
        transport: ctx.transport,
        outageDurationMs:
          this.relayUnavailableAt === null
            ? 0
            : Date.now() - this.relayUnavailableAt,
      });
      this.relayUnavailableAt = null;
    });
    client.on("disconnected", (ctx) => {
      // A client replaced by a restart must not tear down its successor.
      if (this.isStoppingOrStopped || this.client !== client) return;
      if (this.offlinePaused) return;
      const wakeReconnect = this.wakeReconnectInProgress;
      this.wakeReconnectInProgress = false;
      // A late handshake doesn't invalidate this connection, and a run may be
      // waiting for it. Reconnect it: token refresh and heartbeats still end
      // it if the backend has retired it, and the stuck-relay watchdog stays
      // armed until a subscription is ready.
      const reconnectSameConnection =
        wakeReconnect ||
        (ctx.code === CENTRIFUGO_STALE_DISCONNECT_CODE &&
          this.staleReconnects < DESKTOP_STALE_RECONNECT_LIMIT);
      this.logRelayState("disconnected", {
        code: ctx.code,
        reason: ctx.reason,
        ...(reconnectSameConnection && { sameConnectionRetry: true }),
      });
      if (reconnectSameConnection) {
        if (!wakeReconnect) this.staleReconnects += 1;
        else {
          this.watchRelayReconnect();
          this.config.onConnectionState?.("connecting");
        }
        this.clearExpiredTokenIfNeeded(client);
        client.connect();
        return;
      }
      this.terminateClient("transport_disconnected");
    });
    client.on("error", (ctx) => {
      if (this.isStoppingOrStopped) return;
      this.logRelayState("error", {
        errorType: ctx.type,
        code: ctx.error.code,
        reason: ctx.error.message,
        transport: ctx.transport,
      });
    });

    subscription.on("subscribing", (ctx) => {
      if (this.isStoppingOrStopped || this.subscription !== subscription)
        return;
      if (this.relayUnavailableAt === null) {
        this.relayUnavailableAt = Date.now();
      }
      this.watchRelayReconnect();
      this.config.onConnectionState?.("connecting");
      this.logRelayState("connecting", {
        source: "subscription",
        code: ctx.code,
        reason: ctx.reason,
      });
    });
    subscription.on("subscribed", (ctx) => {
      if (this.isStoppingOrStopped || this.subscription !== subscription)
        return;
      this.staleReconnects = 0;
      this.clearReconnectTimer();
      this.config.onConnectionState?.("connected");
      this.logRelayState("connected", {
        source: "subscription",
        recovered: ctx.recovered,
        wasRecovering: ctx.wasRecovering,
      });
    });
    subscription.on("unsubscribed", (ctx) => {
      if (this.isStoppingOrStopped || this.subscription !== subscription)
        return;
      this.logRelayState("disconnected", {
        source: "subscription",
        code: ctx.code,
        reason: ctx.reason,
      });
      this.terminateClient("transport_disconnected");
    });
    subscription.on("error", (ctx) => {
      if (this.isStoppingOrStopped) return;
      this.logRelayState("error", {
        source: "subscription",
        errorType: ctx.type,
        code: ctx.error.code,
        reason: ctx.error.message,
      });
    });

    const handleIncoming = (
      message: unknown,
      receivedDuringAuthRecovery = false,
    ) => {
      if (!isTargetedIncomingMessage(message)) {
        return;
      }

      if (message.targetConnectionId !== this.connectionId) {
        return;
      }
      if (
        (receivedDuringAuthRecovery ||
          this.relayAwaitingAuthenticatedHeartbeat) &&
        !canReceiveDuringHeartbeatRecovery(message.type)
      ) {
        void this.rejectUnauthenticatedRelayOperation(message).catch(() => {
          console.error("[DesktopSandboxBridge] Auth recovery reply failed");
        });
        return;
      }
      // Any targeted operation or session challenge comes from a run.
      this.lastRunActivityAt = Date.now();

      switch (message.type) {
        case "command":
          this.handleCommand(message as CommandMessage).catch((err) => {
            console.error(
              "[DesktopSandboxBridge] Command handling failed:",
              err,
            );
          });
          break;

        case "command_output_ack":
        case "command_output_resume": {
          const stream = this.acknowledgedOutputs.get(message.commandId);
          if (message.type === "command_output_ack")
            stream?.acknowledge(message.sequence);
          else stream?.resume(message.sequence);
          break;
        }

        case DESKTOP_SESSION_CHALLENGE:
          void this.answerSessionChallenge(message).catch(() => {
            console.error("[DesktopSandboxBridge] Session proof failed");
          });
          break;

        case "command_cancel":
          this.handleCommandCancel(message as CommandCancelMessage).catch(
            (err) => {
              console.error(
                "[DesktopSandboxBridge] Command cancel failed:",
                err,
              );
            },
          );
          break;

        case "file_stat":
          this.handleFileStat(message as FileStatMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] File stat failed:", err);
          });
          break;

        case "file_read":
          this.handleFileRead(message as FileReadMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] File read failed:", err);
          });
          break;

        case "file_write":
          this.handleFileWrite(message as FileWriteMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] File write failed:", err);
          });
          break;

        case "file_append":
          this.handleFileAppend(message as FileAppendMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] File append failed:", err);
          });
          break;

        case "file_remove":
          this.handleFileRemove(message as FileRemoveMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] File remove failed:", err);
          });
          break;

        case "file_list":
          this.handleFileList(message as FileListMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] File list failed:", err);
          });
          break;

        case "pty_create":
          this.handlePtyCreate(message as PtyCreateMessage).catch((err) => {
            console.error("[DesktopSandboxBridge] PTY create failed:", err);
          });
          break;

        case "pty_input":
          this.enqueuePtyControl((message as PtyInputMessage).sessionId, () =>
            this.handlePtyInput(message as PtyInputMessage),
          );
          break;

        case "pty_resize":
          this.enqueuePtyControl((message as PtyResizeMessage).sessionId, () =>
            this.handlePtyResize(message as PtyResizeMessage),
          );
          break;

        case "pty_kill":
          this.handlePtyKill(message as PtyKillMessage).catch(() => {});
          break;

        default:
          break;
      }
    };
    const operationRouter = new OperationChannelRouter<Subscription>(
      client,
      userId,
      connectionId,
      (operation) => {
        // The invocation this overflow belongs to, before any await.
        const owner =
          operation.kind === "command"
            ? this.rendererCancelAttempts.get(operation.id)
            : undefined;
        const cancelCommand =
          operation.kind === "command"
            ? prepareDesktopStreamCancel(operation.id, "output_overflow")
            : null;
        void import("@tauri-apps/api/core")
          .then(async ({ invoke }) => {
            if (operation.kind === "pty") {
              await invoke("execute_pty_kill", {
                sessionId: operation.id,
              });
              this.activePtySessions.delete(operation.id);
              return;
            }
            if (cancelCommand) {
              this.markRendererCancelAttempt(
                operation.id,
                owner,
                "output_overflow",
                operationRouter,
              );
              await cancelCommand(invoke);
            }
          })
          .catch(() => {
            console.error(
              "[DesktopSandboxBridge] Output overflow cleanup failed",
            );
          });
      },
      ({ phase, kind, id, rejectionCode }) => {
        // Only this live router's connection, for this bridge's account.
        if (
          this.isStoppingOrStopped ||
          this.operationRouter !== operationRouter ||
          this.connectionId !== connectionId
        )
          return;
        // Read now: the router closes this route as soon as this returns.
        let clientState: unknown;
        try {
          clientState = client.state;
        } catch {
          // An unreadable state must not drop the failure itself.
        }
        captureDesktopOperationReadinessFailure({
          owner: userId,
          connectionId,
          phase,
          kind,
          operationId: id,
          rejectionCode,
          clientState,
        });
      },
    );
    this.operationRouter = operationRouter;
    const reassembler = new CentrifugoMessageReassembler();
    this.subscription.on("publication", (ctx) => {
      const message = reassembler.accept(ctx.data);
      if (
        !message ||
        this.isStoppingOrStopped ||
        this.operationRouter !== operationRouter
      )
        return;
      // An isolated route can become ready after the heartbeat succeeds.
      // Carry the admission decision for its initial publication across that wait.
      const receivedDuringAuthRecovery =
        this.relayAwaitingAuthenticatedHeartbeat;
      void operationRouter
        .dispatch(
          message,
          (incoming) =>
            handleIncoming(
              incoming,
              incoming === message && receivedDuringAuthRecovery,
            ),
          (control) =>
            !this.relayAwaitingAuthenticatedHeartbeat ||
            canReceiveDuringHeartbeatRecovery(control.type),
        )
        .catch((error) => {
          console.error(
            "[DesktopSandboxBridge] Operation subscription failed:",
            error,
          );
        });
    });

    this.clearClientOnlineTokenListener();
    if (typeof window !== "undefined") {
      // Registered before client.connect() so it runs ahead of Centrifuge's
      // internal online listener and clears expired JWTs before <30s reconnects.
      const onClientOnline = () => {
        if (
          this.isStoppingOrStopped ||
          this.client !== client ||
          client.state !== State.Connecting
        ) {
          return;
        }
        this.clearExpiredTokenIfNeeded(client);
      };
      this.clientOnlineTokenListener = onClientOnline;
      window.addEventListener("online", onClientOnline);
    }

    this.subscription.subscribe();
    client.connect();

    try {
      await Promise.all([
        client.ready(DESKTOP_BRIDGE_READY_TIMEOUT_MS),
        subscription.ready(DESKTOP_BRIDGE_READY_TIMEOUT_MS),
      ]);
    } catch (error) {
      if (!wasStopped()) {
        const details = describeCentrifugeError(error);
        this.logRelayState("error", {
          errorType: "startup_readiness",
          ...(details.code !== undefined ? { code: details.code } : {}),
          reason: details.message,
          error: details.message,
        });
      }
      throw error;
    }
    if (wasStopped() || this.connectionId !== connectionId) {
      throw new Error("Desktop bridge stopped before relay became ready");
    }
    this.relayStarted = true;
    if (
      client.state === State.Connected &&
      subscription.state === SubscriptionState.Subscribed
    ) {
      this.config.onConnectionState?.("connected");
    } else {
      this.watchRelayReconnect();
      this.config.onConnectionState?.("connecting");
    }
    this.startHeartbeat();

    return connectionId;
  }

  private extractUserIdFromToken(token: string): string {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Invalid JWT");
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const payload = JSON.parse(atob(b64));
    if (!payload.sub || typeof payload.sub !== "string") {
      throw new Error("JWT missing 'sub' claim");
    }
    return payload.sub;
  }

  private async rejectUnauthenticatedRelayOperation(
    operation: TargetedIncomingMessage,
  ): Promise<void> {
    const message = HEARTBEAT_AUTH_OPERATION_REJECTED;
    switch (operation.type) {
      case "command":
        await this.publishResult({
          type: "error",
          commandId: operation.commandId,
          message,
        });
        return;
      case "file_stat":
      case "file_read":
      case "file_write":
      case "file_append":
      case "file_remove":
      case "file_list":
        await this.publishResult({
          type: "file_error",
          requestId: operation.requestId,
          message,
        });
        return;
      case "pty_create":
      case "pty_input":
        await this.publishResult({
          type: "pty_error",
          sessionId: operation.sessionId,
          message,
        });
        return;
    }
  }

  private assertRelayOperationAllowed(type: string, generation: number): void {
    if (this.isStoppingOrStopped || this.startupGeneration !== generation)
      throw new Error("Desktop connection ended before the operation started.");
    if (
      this.relayAwaitingAuthenticatedHeartbeat &&
      !canReceiveDuringHeartbeatRecovery(type)
    )
      throw new Error(HEARTBEAT_AUTH_OPERATION_REJECTED);
  }

  /** Select the installed binary's command set; a native denial never downgrades it. */
  private async invokeAuthorizedDesktopOperation<T>(
    message: { type: string; authorizationId?: string },
    authorizedCommand: string,
    legacyCommand: string,
    legacyArgs: Record<string, unknown>,
    channelArgs: Record<string, unknown> = {},
    // Optional arguments older authorized binaries ignore; never sent to legacy.
    authorizedOnlyArgs: Record<string, unknown> = {},
    trace: FileStatReceiverTrace = {},
  ): Promise<T> {
    const generation = this.startupGeneration;
    trace.stage = "module_load";
    const { invoke } = await import("@tauri-apps/api/core");
    this.assertRelayOperationAllowed(message.type, generation);
    trace.stage = "native_invoke";
    trace.nativeVersionLookup = this.nativeVersionLookup;
    trace.nativeVersionLate = this.nativeVersionLate;
    if (usesPublishedLegacyDesktopCommands(this.nativeAppVersion)) {
      trace.adapter = "published_legacy_native";
      return invoke<T>(legacyCommand, { ...legacyArgs, ...channelArgs });
    }
    trace.adapter = "authorized_native";
    try {
      return await invoke<T>(authorizedCommand, {
        authorizationId: message.authorizationId ?? "",
        message,
        ...channelArgs,
        ...authorizedOnlyArgs,
      });
    } catch (rejection) {
      // Only the opted-in file_stat's own metadata error is structured; all
      // handling below and after sees its exact native string.
      let error = rejection;
      if (authorizedOnlyArgs.includeFileStatErrorKind === true) {
        const read = readAuthorizedFileStatRejection(rejection);
        error = read.error;
        if (read.kind) trace.nativeStatErrorKind = read.kind;
      }
      if (!nativeCommandMissing(error, authorizedCommand)) throw error;
      this.assertRelayOperationAllowed(message.type, generation);
      trace.adapter = "compatibility_native";
      return invoke<T>(legacyCommand, { ...legacyArgs, ...channelArgs });
    }
  }

  /**
   * Keep the closed classification from the same in-window settlement used
   * for adapter selection. A superseded start records nothing.
   */
  private observeLateNativeVersion(
    settlement: Promise<NativeVersionSettlement | undefined>,
    startedAt: number | undefined,
    generation: number,
    owner: string | undefined,
  ): NativeVersionLateObservation | undefined {
    if (startedAt === undefined) return undefined;
    const late: NativeVersionLateObservation = { startedAt, owner };
    void settlement.then((result) => {
      try {
        if (result && generation === this.startupGeneration) {
          late.settled = result.lookup;
          late.report?.(result.lookup);
        }
      } catch {
        // Diagnostics only.
      }
    });
    return late;
  }

  /**
   * Arm this start's single follow-up for an exact authorized ACL denial whose
   * receiver field could only say pending. It reports the same IPC's in-window
   * settlement, or unresolved from one diagnostic-only timer at the window's
   * end, or at once if the window already closed after that pending read.
   * Fenced to the arming generation, connection and the analytics owner taken
   * before this start's version IPC; never touches the failure reply,
   * selection or dispatch, and any failure only omits it.
   */
  private armNativeVersionLateReport(
    observation: NativeVersionLateObservation,
  ): void {
    try {
      const connectionId = this.connectionId;
      const generation = this.startupGeneration;
      const { owner } = observation;
      if (
        observation.report ||
        observation.settled ||
        observation !== this.nativeVersionLate ||
        this.isStoppingOrStopped ||
        !connectionId ||
        !owner ||
        readAnalyticsOwner() !== owner
      )
        return;
      const elapsed = diagnosticElapsedSince(observation.startedAt);
      if (elapsed === undefined) return;
      let open = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const report = (outcome: DesktopNativeVersionLateLookup) => {
        if (!open) return;
        open = false;
        clearTimeout(timer);
        if (this.nativeVersionLateTimer === timer)
          this.nativeVersionLateTimer = undefined;
        try {
          if (
            this.isStoppingOrStopped ||
            this.startupGeneration !== generation ||
            this.connectionId !== connectionId ||
            this.nativeVersionLate !== observation ||
            observation.owner !== owner ||
            readAnalyticsOwner() !== owner
          )
            return;
          // Queued and identity-bound, so a boot-time PostHog load cannot
          // drop it; one per connection by its opaque ID.
          captureQueuedAuthenticatedEvent({
            event: NATIVE_VERSION_LATE_LOOKUP_EVENT,
            properties: { connectionId, version: 1, outcome },
            dedupeKey: connectionId,
          });
        } catch {
          // Diagnostics only.
        }
      };
      observation.report = report;
      // The pending read was inside the window but this one is past it: the
      // window already closed unsettled, so no timer is needed.
      if (elapsed > DESKTOP_NATIVE_VERSION_LATE_WINDOW_MS) {
        report("unresolved");
        return;
      }
      // One past the inclusive bound, so a boundary settlement reports first.
      timer = setTimeout(
        () => report("unresolved"),
        DESKTOP_NATIVE_VERSION_LATE_WINDOW_MS - elapsed + 1,
      );
      this.nativeVersionLateTimer = timer;
    } catch {
      // Diagnostics only.
    }
  }

  private clearNativeVersionLateReportTimer(): void {
    clearTimeout(this.nativeVersionLateTimer);
    this.nativeVersionLateTimer = undefined;
  }

  /** Wait only for the remainder of the original lookup's window. */
  private async settleTimedOutNativeVersion({
    call,
    startedAt,
  }: {
    call: Promise<NativeVersionSettlement | undefined>;
    startedAt: number;
  }): Promise<string | undefined> {
    const elapsed = diagnosticElapsedSince(startedAt);
    const remaining =
      elapsed === undefined
        ? 0
        : Math.max(0, DESKTOP_NATIVE_VERSION_LATE_WINDOW_MS - elapsed);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A settled in-window result wins even if startup resumes at the deadline.
      const result = await Promise.race([
        call,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remaining);
        }),
      ]);
      return result?.version;
    } finally {
      clearTimeout(timer);
    }
  }

  private async lookupNativeAppVersion(
    generation: number,
    owner: string | undefined,
  ): Promise<{
    version: string;
    lookup: DesktopNativeVersionLookup;
    late?: NativeVersionLateObservation;
    pending?: {
      call: Promise<NativeVersionSettlement | undefined>;
      startedAt: number;
    };
  }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const startedAt = readDiagnosticClock();
      const settle = (
        value: unknown,
        rejected = false,
      ): NativeVersionSettlement | undefined => {
        const elapsedMs =
          startedAt === undefined
            ? undefined
            : diagnosticElapsedSince(startedAt);
        // A delayed timer callback cannot make an expired result eligible.
        if (
          elapsedMs === undefined ||
          elapsedMs > DESKTOP_NATIVE_VERSION_LATE_WINDOW_MS
        )
          return undefined;
        return {
          ...(rejected
            ? { version: "unknown", lookup: "rejected" }
            : classifyNativeVersion(value)),
          elapsedMs,
        };
      };
      const call = invoke<unknown>("plugin:app|version").then(
        (value) => settle(value),
        () => settle(undefined, true),
      );
      const initial = await Promise.race([
        call,
        new Promise<typeof NATIVE_VERSION_LOOKUP_TIMED_OUT>((resolve) => {
          timer = setTimeout(
            () => resolve(NATIVE_VERSION_LOOKUP_TIMED_OUT),
            NATIVE_VERSION_LOOKUP_DEADLINE_MS,
          );
        }),
      ]);
      if (
        initial &&
        initial !== NATIVE_VERSION_LOOKUP_TIMED_OUT &&
        initial.elapsedMs <= NATIVE_VERSION_LOOKUP_DEADLINE_MS
      )
        return initial;
      return {
        version:
          initial === NATIVE_VERSION_LOOKUP_TIMED_OUT
            ? "unknown"
            : (initial?.version ?? "unknown"),
        lookup: "timeout",
        late: this.observeLateNativeVersion(call, startedAt, generation, owner),
        ...(initial === NATIVE_VERSION_LOOKUP_TIMED_OUT &&
          startedAt !== undefined && {
            pending: { call, startedAt },
          }),
      };
    } catch {
      return { version: "unknown", lookup: "rejected" };
    } finally {
      clearTimeout(timer);
    }
  }

  private async probeCommandStdin(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return await Promise.race([
        invoke<unknown>("get_command_stdin_support").then(
          (supported) => supported === true,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 500);
        }),
      ]);
    } catch {
      return false; // Older native apps must never silently discard stdin.
    } finally {
      clearTimeout(timer);
    }
  }

  private async getOsInfo(): Promise<
    | { platform: string; arch: string; release: string; hostname: string }
    | undefined
  > {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if (!usesPublishedLegacyDesktopCommands(this.nativeAppVersion)) {
        try {
          const native = await invoke<{
            platform: string;
            arch: string;
            release: string;
            hostname: string;
            lifecycle?: unknown;
          }>("get_desktop_os_info");
          this.nativeLifecycle = nativeLifecycleTelemetry(native.lifecycle);
          this.nativeSession = readDesktopSessionIdentity(native.lifecycle);
          // Registration validates exactly these fields; never forward extras.
          return {
            platform: normalizeSandboxPlatform(native.platform),
            arch: native.arch,
            release: native.release,
            hostname: native.hostname,
          };
        } catch (error) {
          if (!nativeCommandMissing(error, "get_desktop_os_info")) throw error;
        }
      }
      const result = await invoke<{
        stdout: string;
        stderr: string;
        exit_code: number;
      }>("execute_command", {
        command: "uname -srm && hostname",
        timeoutMs: 5000,
      });
      if (result.exit_code === 0) {
        const lines = result.stdout.trim().split("\n");
        const [uname, hostname] = [lines[0] || "", lines[1] || "Desktop"];
        const parts = uname.trim().split(/\s+/);
        return {
          platform: normalizeSandboxPlatform(
            parts[0]?.toLowerCase() || "unknown",
          ),
          release: parts[1] || "unknown",
          arch: parts[2] || "unknown",
          hostname: hostname.trim(),
        };
      }

      // uname failed — try Windows-specific detection
      const winResult = await invoke<{
        stdout: string;
        stderr: string;
        exit_code: number;
      }>("execute_command", {
        command: "ver && hostname",
        timeoutMs: 5000,
      });
      if (winResult.exit_code === 0) {
        const lines = winResult.stdout.trim().split("\n").filter(Boolean);
        // `ver` outputs e.g. "Microsoft Windows [Version 10.0.22631.4890]"
        const verLine = lines[0] || "";
        const hostname = lines[1]?.trim() || "Desktop";
        const versionMatch = verLine.match(/\[Version\s+([\d.]+)\]/i);
        const archResult = await invoke<{
          stdout: string;
          stderr: string;
          exit_code: number;
        }>("execute_command", {
          command: "echo %PROCESSOR_ARCHITECTURE%",
          timeoutMs: 5000,
        });
        const arch =
          archResult.exit_code === 0
            ? archResult.stdout.trim().toLowerCase()
            : "unknown";
        return {
          platform: "win32",
          release: versionMatch?.[1] || "unknown",
          arch: arch === "amd64" ? "x64" : arch,
          hostname,
        };
      }
    } catch (error) {
      console.warn("[DesktopSandboxBridge] Failed to get OS info:", error);
    }
    return undefined;
  }

  private acknowledgedOutputs = new Map<string, AcknowledgedCommandOutput>();
  /** Each entry is set and removed only by its own invocation. */
  private rendererCancelAttempts = new Map<string, RendererCancelAttempts>();

  /** Record a renderer cancel IPC attempt, just before its call, only for the
   * `owner` its caller captured before any await: still open, still this
   * command's entry and active, and started by this live router. A stale
   * owner is never redirected to a replacement invocation. */
  private markRendererCancelAttempt(
    commandId: string,
    owner: RendererCancelAttempts | undefined,
    caller: "relay_command_cancel" | "output_overflow",
    router: OperationChannelRouter<Subscription> | null,
  ): void {
    if (
      owner?.open &&
      this.rendererCancelAttempts.get(commandId) === owner &&
      this.activeCommands.has(commandId) &&
      owner.router === router &&
      this.operationRouter === router &&
      !this.isStoppingOrStopped
    )
      owner[caller] = true;
  }

  private async handleAcknowledgedCommand(
    command: CommandMessage,
  ): Promise<void> {
    const router = this.operationRouter!;
    const connectionId = this.connectionId;
    const deadline =
      Date.now() +
      (command.timeout ?? 30_000) +
      DESKTOP_COMMAND_DELIVERY_GRACE_MS;
    let terminalExitCode: number | null = null;
    // Invocation-local native send receipts: one callback attempt per channel,
    // closed by settlement, owned by the analytics identity at command start,
    // and joined only to this invocation's rejection. The cause receipt and the
    // transport detail each have their own channel and latch; no callback
    // closes another, and both join only the v1 receipt. The response receipt
    // likewise has its own channel and latch, independent of the send ones, and
    // the same response's mitigation marker joins only that response receipt.
    // The IO supplement has its own channel and latch too, and joins only the
    // v1, cause and transport receipts that describe the same IO error. The
    // connector snapshot has its own channel and latch and joins only the v1
    // receipt. The JSON read snapshot has its own channel and latch, and joins
    // only a `json_error` response receipt; either may arrive first. The
    // native stream fence origin is no callback: an opted-in authorized
    // command carries it in its own exact unconfirmed-stop rejection, and it
    // joins only that rejection as this invocation's first terminal. An
    // `owner_stop_requested` origin's cleanup failure rides the same rejection
    // and latch, as does a `tree_unconfirmed` failure's Windows taskkill
    // receipt, its not-found exit code report's first stop request source,
    // Darwin's own stop source and final group probe beside a
    // `tree_unconfirmed` failure, and a `cancel_wait_timeout` origin's owner
    // phase.
    const { nativeAppVersion } = this;
    const receiptOwner = getIdentifiedAnalyticsUserId();
    // The same gate as the optional channels: only an identified owner's
    // invocation of an authorized-capable native app offers the opt-in.
    const streamFenceOffered =
      Boolean(receiptOwner) &&
      !usesPublishedLegacyDesktopCommands(nativeAppVersion);
    // The owner phase and the stop request source are scoped to Windows
    // Desktop: no other platform offers either, so no other platform ever
    // reports them.
    const streamFenceWindowsOffered =
      streamFenceOffered && this.nativePlatform === "windows";
    // Darwin's own stop source and final group probe: offered only to
    // Darwin Desktop, so no other platform ever reports them.
    const streamFenceDarwinOffered =
      streamFenceOffered && this.nativePlatform === "darwin";
    // Only that Windows offer's `cancel_ipc` source of a runless command can
    // report which renderer cancel IPC callers were attempted before this
    // invocation's first terminal; the first terminal closes it. Runless is
    // an absent run ID: any other representation never reports.
    const runless = command.triggerRunId === undefined;
    const cancelAttempts: RendererCancelAttempts | null =
      streamFenceWindowsOffered && runless
        ? {
            router,
            open: true,
            relay_command_cancel: false,
            output_overflow: false,
          }
        : null;
    const receiptFenced = () =>
      this.isStoppingOrStopped ||
      this.operationRouter !== router ||
      this.connectionId !== connectionId ||
      getIdentifiedAnalyticsUserId() !== receiptOwner;
    let receiptOpen = true;
    let causeOpen = true;
    let transportOpen = true;
    let ioOpen = true;
    let connectorOpen = true;
    let responseOpen = true;
    let mitigationOpen = true;
    let responseReadOpen = true;
    let responseReadTimingOpen = true;
    // The challenge record has its own latch and fence, independent of the
    // analytics identity: it is uploaded once and never joins any final.
    let challengeOpen = true;
    const challengeFenced = () =>
      this.isStoppingOrStopped ||
      this.operationRouter !== router ||
      this.connectionId !== connectionId;
    let streamFenceOrigin: DesktopStreamFenceOrigin | null = null;
    let streamFenceCleanupFailure: DesktopStreamFenceCleanupFailure | null =
      null;
    let streamFenceWindowsTaskkill: NativeStreamFenceWindowsTaskkill | null =
      null;
    let streamFenceOwnerPhase: DesktopStreamFenceCancelWaitOwnerPhase | null =
      null;
    let streamFenceStopRequestSource: DesktopStreamFenceStopRequestSource | null =
      null;
    let streamFenceDarwinStop: NativeStreamFenceDarwinStop | null = null;
    let windowsLeaderState: DesktopStreamFenceWindowsLeaderState | null = null;
    let processErrorSource: DesktopStreamFenceProcessErrorSource | null = null;
    let unprovenLaunchPath: DesktopStreamFenceUnprovenLaunchPath | undefined;
    let unprovenLaunchResumeCount: DesktopStreamFenceResumeCount | undefined;
    let sendReceipt: NativeAuthorizationSendReceipt | null = null;
    let sendCause: NativeAuthorizationSendCause | null = null;
    let sendTransport: NativeAuthorizationSendTransport | null = null;
    let sendIo: NativeAuthorizationSendIo | null = null;
    let sendConnector: NativeAuthorizationSendConnector | null = null;
    let responseReceipt: NativeAuthorizationResponseReceipt | null = null;
    let responseMitigation: NativeAuthorizationResponseMitigation | null = null;
    let responseRead: NativeAuthorizationResponseRead | null = null;
    let responseReadTiming: NativeAuthorizationResponseReadTiming | null = null;
    let invocationRejected = false;
    // The stream keeps only the first terminal it is handed, so the kind
    // latches with it, synchronously before append can settle. A later
    // terminal, a fenced callback or settlement itself can never set it.
    let terminalLatched = false;
    let terminalErrorKind: DesktopTerminalErrorKind | null = null;
    /** True only when this call recorded `errorKind` as the first terminal. */
    const latchTerminal = (errorKind: DesktopTerminalErrorKind | null) => {
      if (terminalLatched) return false;
      terminalLatched = true;
      if (cancelAttempts) cancelAttempts.open = false;
      if (!errorKind || receiptFenced()) return false;
      terminalErrorKind = errorKind;
      return true;
    };
    // The rejection's message class, and its admission, spawn or unknown
    // refinement, join only that recorded kind. The trace reports the command
    // set the existing adapter selected.
    const invocationTrace: FileStatReceiverTrace = {};
    let invocationRejection: DesktopInvocationRejectionDiagnostic | null = null;
    let invocationAdmission: DesktopInvocationAdmissionDiagnostic | null = null;
    let invocationSpawnHint: DesktopInvocationSpawnHintDiagnostic | null = null;
    let invocationUnknown: DesktopInvocationUnknownDiagnostic | null = null;
    const onSettled = this.ackTelemetry.start({
      connectionId,
      commandId: command.commandId,
      chatId: command.chatId,
      triggerRunId: command.triggerRunId,
    });
    const stream = new AcknowledgedCommandOutput(
      command.commandId,
      deadline,
      (frame) => router.publish(frame as unknown as Record<string, unknown>),
      () =>
        !this.isStoppingOrStopped &&
        this.operationRouter === router &&
        this.connectionId === connectionId,
      (settlement) => {
        if (
          settlement.reason === "buffer_limit" &&
          !stream.canceled &&
          this.activeCommands.has(command.commandId)
        ) {
          const owner = this.rendererCancelAttempts.get(command.commandId);
          const cancelCommand = prepareDesktopStreamCancel(
            command.commandId,
            "output_overflow",
          );
          void import("@tauri-apps/api/core")
            .then(({ invoke }) => {
              this.markRendererCancelAttempt(
                command.commandId,
                owner,
                "output_overflow",
                router,
              );
              return cancelCommand(invoke);
            })
            .catch(() => {
              console.error(
                "[DesktopSandboxBridge] Output overflow cleanup failed",
              );
            });
        }
        receiptOpen = false;
        causeOpen = false;
        transportOpen = false;
        ioOpen = false;
        connectorOpen = false;
        responseOpen = false;
        mitigationOpen = false;
        responseReadOpen = false;
        responseReadTimingOpen = false;
        challengeOpen = false;
        terminalLatched = true;
        if (cancelAttempts) cancelAttempts.open = false;
        const streamFence =
          terminalErrorKind === "invocation_rejected"
            ? desktopStreamFenceDiagnostic(
                invocationRejection,
                invocationUnknown,
                streamFenceOrigin,
                streamFenceCleanupFailure,
                streamFenceWindowsTaskkill,
                streamFenceOwnerPhase,
                streamFenceStopRequestSource,
                streamFenceDarwinStop,
              )
            : null;
        const windowsLeaderWait = desktopStreamFenceWindowsLeaderWaitDiagnostic(
          streamFence,
          windowsLeaderState,
        );
        const processErrorSourceDiagnostic =
          desktopStreamFenceProcessErrorSourceDiagnostic(
            streamFence,
            processErrorSource,
            unprovenLaunchPath,
            unprovenLaunchResumeCount,
          );
        const rendererCancel =
          cancelAttempts &&
          desktopStreamFenceRendererCancelDiagnostic(
            streamFence,
            runless,
            cancelAttempts.relay_command_cancel
              ? cancelAttempts.output_overflow
                ? "both"
                : "relay_command_cancel"
              : cancelAttempts.output_overflow
                ? "output_overflow"
                : "unobserved",
          );
        onSettled(
          {
            ...settlement,
            terminalExitCode,
            ...(terminalErrorKind && {
              terminalError: desktopTerminalErrorDiagnostic(terminalErrorKind),
            }),
            ...(terminalErrorKind === "invocation_rejected" &&
              invocationRejection && {
                invocationRejection,
                ...(invocationAdmission && { invocationAdmission }),
                ...(invocationSpawnHint && { invocationSpawnHint }),
                ...(invocationUnknown && { invocationUnknown }),
                ...(streamFence && {
                  streamFence: {
                    ...streamFence,
                    ...rendererCancel,
                    ...windowsLeaderWait,
                    ...processErrorSourceDiagnostic,
                  },
                }),
              }),
            ...(invocationRejected &&
              sendReceipt && {
                nativeAuthorization: nativeAuthorizationDiagnostic(
                  sendReceipt,
                  nativeAppVersion,
                ),
                ...(sendCause && {
                  nativeAuthorizationCause:
                    nativeAuthorizationCauseDiagnostic(sendCause),
                }),
                ...(sendTransport && {
                  nativeAuthorizationTransport:
                    nativeAuthorizationTransportDiagnostic(sendTransport),
                }),
                ...(sendIo && {
                  nativeAuthorizationIo:
                    nativeAuthorizationIoDiagnostic(sendIo),
                }),
                ...(sendConnector && {
                  nativeAuthorizationConnector:
                    nativeAuthorizationConnectorDiagnostic(sendConnector),
                }),
              }),
            ...(invocationRejected &&
              responseReceipt && {
                nativeAuthorizationResponse:
                  nativeAuthorizationResponseDiagnostic(responseReceipt),
                ...(responseMitigation && {
                  nativeAuthorizationMitigation:
                    nativeAuthorizationMitigationDiagnostic(responseMitigation),
                }),
                ...(responseRead &&
                  responseReceipt.approval === "json_error" && {
                    nativeAuthorizationResponseRead:
                      nativeAuthorizationResponseReadDiagnostic(responseRead),
                    // Only this invocation's classified read timeout.
                    ...(responseReadTiming &&
                      responseRead.kind === "timeout" &&
                      terminalErrorKind === "invocation_rejected" &&
                      invocationRejection?.desktop_invocation_rejection_reason ===
                        "authorization_response_invalid" &&
                      invocationRejection?.desktop_invocation_rejection_adapter ===
                        "authorized_native" && {
                        nativeAuthorizationResponseReadTiming:
                          nativeAuthorizationResponseReadTimingDiagnostic(
                            responseReadTiming,
                          ),
                      }),
                  }),
              }),
          },
          this.commandOutputStopSource,
        );
      },
      router.overlappingOutput,
    );
    this.acknowledgedOutputs.set(command.commandId, stream);
    if (cancelAttempts)
      this.rendererCancelAttempts.set(command.commandId, cancelAttempts);
    this.commandDeliveryDeadlines.set(command.commandId, deadline);
    this.activeCommands.add(command.commandId);
    let diagnosticChannel: object | undefined;
    let causeChannel: object | undefined;
    let responseChannel: object | undefined;
    let mitigationChannel: object | undefined;
    let transportChannel: object | undefined;
    let ioChannel: object | undefined;
    let connectorChannel: object | undefined;
    let responseReadChannel: object | undefined;
    let responseReadTimingChannel: object | undefined;
    let challengeChannel: object | undefined;
    let outputChannel: object | undefined;
    // Set before the invocation, once both channels it joins exist.
    let readTimingConnectorOffered = false;
    try {
      const { Channel } = await import("@tauri-apps/api/core");
      // Optional: construction or delivery failure leaves the command unchanged.
      // Published legacy binaries take the legacy command, which has no use for
      // them, and an unidentified owner could never report them.
      if (
        receiptOwner &&
        !usesPublishedLegacyDesktopCommands(nativeAppVersion)
      ) {
        try {
          const receiptChannel = new Channel<unknown>();
          receiptChannel.onmessage = (value) => {
            if (!receiptOpen) return;
            receiptOpen = false;
            if (receiptFenced()) return;
            sendReceipt = parseNativeAuthorizationSendReceipt(value);
          };
          diagnosticChannel = receiptChannel;
        } catch {
          diagnosticChannel = undefined;
        }
        // A cause is only ever reported with the v1 receipt.
        if (diagnosticChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!causeOpen) return;
              causeOpen = false;
              if (receiptFenced()) return;
              sendCause = parseNativeAuthorizationSendCause(value);
            };
            causeChannel = channel;
          } catch {
            causeChannel = undefined;
          }
        }
        // Independent of the send channels: either can fail on its own.
        try {
          const channel = new Channel<unknown>();
          channel.onmessage = (value) => {
            if (!responseOpen) return;
            responseOpen = false;
            if (receiptFenced()) return;
            responseReceipt = parseNativeAuthorizationResponseReceipt(value);
          };
          responseChannel = channel;
        } catch {
          responseChannel = undefined;
        }
        // A mitigation marker is only ever reported with the response receipt.
        if (responseChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!mitigationOpen) return;
              mitigationOpen = false;
              if (receiptFenced()) return;
              responseMitigation =
                parseNativeAuthorizationResponseMitigation(value);
            };
            mitigationChannel = channel;
          } catch {
            mitigationChannel = undefined;
          }
        }
        // A transport detail, like the cause, is only ever reported with the
        // v1 receipt.
        if (diagnosticChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!transportOpen) return;
              transportOpen = false;
              if (receiptFenced()) return;
              sendTransport = parseNativeAuthorizationSendTransport(value);
            };
            transportChannel = channel;
          } catch {
            transportChannel = undefined;
          }
        }
        // An IO supplement only ever refines the transport detail.
        if (transportChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!ioOpen) return;
              ioOpen = false;
              if (receiptFenced()) return;
              sendIo = parseNativeAuthorizationSendIo(value);
            };
            ioChannel = channel;
          } catch {
            ioChannel = undefined;
          }
        }
        // A connector snapshot is only ever reported with the v1 receipt.
        if (diagnosticChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!connectorOpen) return;
              connectorOpen = false;
              if (receiptFenced()) return;
              sendConnector = parseNativeAuthorizationSendConnector(
                value,
                this.nativePlatform,
              );
            };
            connectorChannel = channel;
          } catch {
            connectorChannel = undefined;
          }
        }
        // A read snapshot is only ever reported with the response receipt.
        if (responseChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!responseReadOpen) return;
              responseReadOpen = false;
              if (receiptFenced()) return;
              responseRead = parseNativeAuthorizationResponseRead(value);
            };
            responseReadChannel = channel;
          } catch {
            responseReadChannel = undefined;
          }
        }
        // A read timing is only ever reported with a timeout read snapshot.
        if (responseReadChannel) {
          try {
            const channel = new Channel<unknown>();
            channel.onmessage = (value) => {
              if (!responseReadTimingOpen) return;
              responseReadTimingOpen = false;
              if (receiptFenced()) return;
              // A connector member is accepted only when this call offered it.
              responseReadTiming = parseNativeAuthorizationResponseReadTiming(
                value,
                readTimingConnectorOffered,
              );
            };
            responseReadTimingChannel = channel;
          } catch {
            responseReadTimingChannel = undefined;
          }
        }
        // The native app reads the connector record only beside its own
        // connector channel, and reports it only within the read timing.
        readTimingConnectorOffered = Boolean(
          responseReadTimingChannel && connectorChannel,
        );
      }
      // Created after every optional receipt channel, so none of their
      // construction changes. Offered to any authorized-capable native app on
      // the canonical or a localhost page, whatever the analytics identity; an
      // older native app ignores it. A record goes only to this origin's own
      // endpoint.
      if (
        !usesPublishedLegacyDesktopCommands(nativeAppVersion) &&
        isAuthorizationChallengeOrigin(globalThis.location?.origin)
      ) {
        try {
          const challenge = new Channel<unknown>();
          challenge.onmessage = (value) => {
            if (!challengeOpen) return;
            challengeOpen = false;
            if (challengeFenced()) return;
            const record = parseNativeAuthorizationChallenge(value);
            if (record) uploadNativeAuthorizationChallenge(record);
          };
          challengeChannel = challenge;
        } catch {
          challengeChannel = undefined;
        }
      }
      const channel = new Channel<StreamChunk>();
      outputChannel = channel;
      channel.onmessage = (chunk) => {
        if (chunk.type === "exit") {
          terminalExitCode = chunk.exitCode ?? null;
          latchTerminal(null);
        }
        if (chunk.type === "error")
          latchTerminal(classifyNativeTerminalError(chunk.message));
        if (shouldForwardStreamChunk(chunk)) stream.append(chunk);
      };
      try {
        if (wasDesktopRunStopped(command.chatId, command.triggerRunId)) {
          terminalExitCode = 130;
          latchTerminal(null);
          stream.append({ type: "exit", exitCode: 130 });
        } else {
          await this.invokeAuthorizedDesktopOperation(
            command,
            "execute_authorized_stream_command",
            "execute_stream_command",
            {
              commandId: command.commandId,
              command: command.command,
              cwd: command.cwd,
              env: command.env,
              ...(command.stdin !== undefined && {
                stdin: command.stdin,
                stdinEncoding: command.stdinEncoding ?? "utf8",
              }),
              timeoutMs: command.timeout ?? 30_000,
            },
            { onEvent: channel },
            {
              ...(diagnosticChannel && {
                onAuthorizationDiagnostic: diagnosticChannel,
              }),
              ...(causeChannel && {
                onAuthorizationCauseDiagnostic: causeChannel,
              }),
              ...(responseChannel && {
                onAuthorizationResponseDiagnostic: responseChannel,
              }),
              ...(mitigationChannel && {
                onAuthorizationMitigationDiagnostic: mitigationChannel,
              }),
              ...(challengeChannel && {
                onAuthorizationChallengeDiagnostic: challengeChannel,
              }),
              ...(transportChannel && {
                onAuthorizationTransportDiagnostic: transportChannel,
              }),
              ...(ioChannel && { onAuthorizationIoDiagnostic: ioChannel }),
              ...(connectorChannel && {
                onAuthorizationConnectorDiagnostic: connectorChannel,
                // Older Windows builds ignore the opt-ins and keep v1, v2
                // without the TCP timing, or v3 without the client
                // retirement, which stay valid.
                ...(this.nativePlatform === "windows" && {
                  includeConnectorTcpProgress: true,
                  includeConnectorTcpTiming: true,
                  includeConnectorPoolCheckout: true,
                  includeConnectorClientRetirement: true,
                }),
              }),
              ...(responseReadChannel && {
                onAuthorizationResponseReadDiagnostic: responseReadChannel,
              }),
              // An older native app ignores it and sends no timing.
              ...(responseReadTimingChannel && {
                onAuthorizationResponseReadTimingDiagnostic:
                  responseReadTimingChannel,
              }),
              // An older native app ignores it and keeps the v1 timing.
              ...(readTimingConnectorOffered && {
                includeResponseReadTimingConnector: true,
              }),
              // Outside the signed message; never sent to a legacy command.
              // The cleanup opt-in is only ever offered with the origin one,
              // the taskkill opt-in only with both, and its root report
              // opt-in only with all three. An older native app ignores it
              // and keeps the v1 taskkill receipt, which is still accepted.
              // The process error source opt-in, offered only beside the
              // origin one, likewise leaves an older app's origin unchanged.
              ...(streamFenceOffered && {
                includeStreamFenceOrigin: true,
                includeStreamFenceCleanup: true,
                includeStreamFenceWindowsTaskkill: true,
                includeStreamFenceWindowsTaskkillRootReport: true,
                includeStreamFenceProcessErrorSource: true,
              }),
              // Only with the origin opt-in, and only to Windows Desktop. An
              // older native app ignores it and keeps the origin alone. The
              // stop request source opt-in, offered only beside all four
              // above, likewise leaves an older app's v2 receipt unchanged.
              ...(streamFenceWindowsOffered && {
                includeStreamFenceCancelWaitOwnerPhase: true,
                includeStreamFenceStopRequestSource: true,
                includeStreamFenceWindowsLeaderWait: true,
                includeStreamFenceUnprovenLaunch: true,
                // An older native app ignores it and keeps the v1 path.
                includeStreamFenceResumeCount: true,
              }),
              // Only with the origin and cleanup opt-ins, and only to Darwin
              // Desktop. An older native app ignores it and keeps the cleanup.
              ...(streamFenceDarwinOffered && {
                includeStreamFenceDarwinStop: true,
              }),
            },
            invocationTrace,
          );
        }
      } catch (caught) {
        invocationRejected = true;
        // Only the authorized command offered the opt-in can carry the fence
        // origin in its rejection; it is unwrapped to the exact original
        // message. Every other rejection is kept exactly as received.
        const fenceRejection =
          streamFenceOffered && invocationTrace.adapter === "authorized_native"
            ? parseNativeStreamFenceRejection(caught)
            : null;
        const error: unknown = fenceRejection ? fenceRejection.message : caught;
        // Classified before append can settle; the product message is unchanged.
        // A failure before any command set was selected is never read as a
        // native message.
        if (latchTerminal("invocation_rejected")) {
          streamFenceOrigin = fenceRejection?.origin ?? null;
          streamFenceCleanupFailure = fenceRejection?.cleanupFailure ?? null;
          streamFenceWindowsTaskkill = fenceRejection?.windowsTaskkill ?? null;
          // Never kept unless this invocation offered them.
          streamFenceOwnerPhase = streamFenceWindowsOffered
            ? (fenceRejection?.cancelWaitOwnerPhase ?? null)
            : null;
          streamFenceStopRequestSource = streamFenceWindowsOffered
            ? (fenceRejection?.stopRequestSource ?? null)
            : null;
          streamFenceDarwinStop = streamFenceDarwinOffered
            ? (fenceRejection?.darwinStop ?? null)
            : null;
          windowsLeaderState = streamFenceWindowsOffered
            ? (fenceRejection?.windowsLeaderState ?? null)
            : null;
          processErrorSource = fenceRejection?.processErrorSource ?? null;
          unprovenLaunchPath = streamFenceWindowsOffered
            ? fenceRejection?.unprovenLaunchPath
            : undefined;
          unprovenLaunchResumeCount = streamFenceWindowsOffered
            ? fenceRejection?.unprovenLaunchResumeCount
            : undefined;
          if (invocationTrace.adapter) {
            // One read of the message yields every class.
            const rejection = classifyNativeInvocationRejectionMessage(error);
            invocationRejection = desktopInvocationRejectionDiagnostic(
              rejection.reason,
              invocationTrace.adapter,
            );
            invocationAdmission = desktopInvocationAdmissionDiagnostic(
              invocationRejection,
              rejection.admission,
            );
            invocationSpawnHint = desktopInvocationSpawnHintDiagnostic(
              invocationRejection,
              rejection.spawnOsCodeHint,
            );
            // Only an authorized `unknown` group admits it.
            invocationUnknown = desktopInvocationUnknownDiagnostic(
              invocationRejection,
              rejection.unknownClass,
            );
          } else
            invocationRejection = desktopInvocationRejectionDiagnostic(
              "unknown",
              "not_selected",
            );
        }
        stream.append({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.activeCommands.delete(command.commandId);
      }
      // Native completion and result delivery have separate lifetimes.
      await stream.delivered;
    } catch (error) {
      if (stream.canceled) return;
      console.warn("[desktop-bridge] acknowledged output incomplete", {
        commandId: command.commandId,
      });
      // Explicitly fail completeness, never synthesize successful exit or rerun.
      if (this.operationRouter === router && !this.isStoppingOrStopped) {
        await router
          .publish({
            type: "command_output_unavailable",
            commandId: command.commandId,
            message:
              error instanceof Error
                ? error.message
                : "Command output recovery failed",
          })
          .catch(() => {});
      }
    } finally {
      stream.stop();
      // Native apps that ignore an optional argument never end its channel.
      // Release each callback through the pinned SDK Channel's own method, which
      // its typings mark private; the focused bridge test pins this behavior.
      for (const optional of [
        diagnosticChannel,
        causeChannel,
        responseChannel,
        mitigationChannel,
        transportChannel,
        ioChannel,
        connectorChannel,
        responseReadChannel,
        responseReadTimingChannel,
        challengeChannel,
        outputChannel,
      ]) {
        try {
          (
            optional as { cleanupCallback?: () => void } | undefined
          )?.cleanupCallback?.();
        } catch {
          // Diagnostics must never affect command settlement.
        }
      }
      this.acknowledgedOutputs.delete(command.commandId);
      if (this.rendererCancelAttempts.get(command.commandId) === cancelAttempts)
        this.rendererCancelAttempts.delete(command.commandId);
      this.commandDeliveryDeadlines.delete(command.commandId);
      this.activeCommands.delete(command.commandId);
      // Retain only the lightweight route after cancellation: a lost cancel
      // response must still be answerable on retry. Its existing TTL closes it.
      if (!stream.canceled) router.closeCommand(command.commandId);
    }
  }

  private async handleCommand(command: CommandMessage): Promise<void> {
    // Only a Windows command can report an unconfirmed native cancel, and only
    // to the analytics owner identified when it started.
    const unregister = registerDesktopCommand(
      command.commandId,
      command.chatId,
      command.triggerRunId,
      this.nativePlatform === "windows" ? getIdentifiedAnalyticsUserId() : null,
    );
    try {
      await this.executeCommand(command);
    } finally {
      unregister();
    }
  }

  private async executeCommand(command: CommandMessage): Promise<void> {
    if (
      command.outputProtocol === "ack-v1" &&
      this.operationRouter?.retainCommandOutput(command.commandId)
    ) {
      return this.handleAcknowledgedCommand(command);
    }
    const { commandId } = command;
    const commandConnectionId = this.connectionId;
    const commandRouter = this.operationRouter;
    const canPublish = () =>
      !this.isStoppingOrStopped &&
      this.connectionId === commandConnectionId &&
      this.operationRouter === commandRouter;
    const telemetryContext: DesktopStreamTelemetryContext = {
      chatId: command.chatId,
      triggerRunId: command.triggerRunId,
    };
    this.activeCommands.add(commandId);
    const commandStartedAt = Date.now();
    const recoveryState: DesktopStreamPublishRecoveryState = {
      initialRelayGeneration: this.successfulRelayConnections,
      failureReported: false,
      recoveryReported: false,
      exhaustionReported: false,
      observedChunks: 0,
      publishedChunks: 0,
      exhaustedChunks: 0,
      terminalChunkObserved: null,
      terminalChunkPublished: false,
    };

    let nativeInvocationSettled = false;
    let terminalDeliverySettled = false;
    let settlementReported = false;
    let invocationFailed = false;
    let outputChannel: object | undefined;
    let outputChannelCleanedUp = false;
    let deliveryCleanupTimer: ReturnType<typeof setTimeout> | null = null;
    let deferredDeliveryCleanup = false;
    let commandRecoveryDeadlineAt: number | undefined;
    const releaseOutputChannel = () => {
      if (deliveryCleanupTimer) {
        clearTimeout(deliveryCleanupTimer);
        this.commandDeliveryCleanupTimers.delete(deliveryCleanupTimer);
        deliveryCleanupTimer = null;
      }
      this.activeCommandChannelCleanups.delete(releaseOutputChannel);
      if (outputChannelCleanedUp) return;
      outputChannelCleanedUp = true;
      try {
        (
          outputChannel as { cleanupCallback?: () => void } | undefined
        )?.cleanupCallback?.();
      } catch {
        // Channel cleanup must never affect command settlement.
      }
    };
    const reportSettlement = (deadlineReached = false) => {
      if (
        !recoveryState.failureReported ||
        settlementReported ||
        (!terminalDeliverySettled && !deadlineReached)
      )
        return;
      settlementReported = true;
      recoveryState.exhaustedChunks =
        recoveryState.observedChunks - recoveryState.publishedChunks;
      this.reportDesktopStreamCommandSettlement(
        commandId,
        recoveryState,
        Date.now() - commandStartedAt,
        telemetryContext,
      );
    };
    const markTerminalDeliverySettled = () => {
      terminalDeliverySettled = true;
      if (nativeInvocationSettled) reportSettlement();
      if (deferredDeliveryCleanup) {
        if (
          commandRecoveryDeadlineAt !== undefined &&
          this.commandDeliveryDeadlines.get(commandId) ===
            commandRecoveryDeadlineAt
        ) {
          this.commandDeliveryDeadlines.delete(commandId);
        }
        releaseOutputChannel();
      }
    };

    try {
      const { Channel } = await import("@tauri-apps/api/core");

      const channel = new Channel<StreamChunk>();
      outputChannel = channel;
      this.activeCommandChannelCleanups.add(releaseOutputChannel);
      const recoveryDeadlineAt =
        Date.now() +
        (command.timeout ?? 30_000) +
        DESKTOP_COMMAND_DELIVERY_GRACE_MS;
      commandRecoveryDeadlineAt = recoveryDeadlineAt;
      this.commandDeliveryDeadlines.set(commandId, recoveryDeadlineAt);
      let nextSequence = 0;
      let streamPublishTail: Promise<void> = Promise.resolve();
      const pendingChunks = new Map<
        number,
        { chunk: StreamChunk; bytes: number }
      >();
      let pendingBytes = 0;
      let deliveryBlocked = false;
      let bufferLimitExceeded = false;
      const retainChunk = (sequence: number, chunk: StreamChunk) => {
        if (bufferLimitExceeded) return;
        const bytes = textEncoder.encode(
          chunk.data ?? chunk.message ?? "",
        ).byteLength;
        if (
          pendingChunks.size >= DESKTOP_STREAM_PENDING_MAX_CHUNKS ||
          pendingBytes + bytes > DESKTOP_STREAM_PENDING_MAX_BYTES
        ) {
          bufferLimitExceeded = true;
          return;
        }
        pendingChunks.set(sequence, { chunk, bytes });
        pendingBytes += bytes;
      };
      const acknowledgeChunk = (sequence: number) => {
        const pending = pendingChunks.get(sequence);
        if (pending) pendingBytes -= pending.bytes;
        pendingChunks.delete(sequence);
      };

      const flushPending = async () => {
        if (bufferLimitExceeded) return;
        for (const [sequence, { chunk }] of pendingChunks) {
          if (!canPublish() || Date.now() >= recoveryDeadlineAt) return;
          try {
            await this.forwardChunkWithRetry(
              commandId,
              chunk,
              sequence,
              recoveryState,
              recoveryDeadlineAt,
              telemetryContext,
              canPublish,
            );
            if (canPublish()) acknowledgeChunk(sequence);
          } catch (error) {
            if (!classifyDesktopStreamPublishFailure(error)) throw error;
            return;
          }
        }
        deliveryBlocked = pendingChunks.size > 0;
      };
      let recoveryTask: Promise<void> | undefined;
      const startRecovery = () => {
        if (recoveryTask) return;
        // Native callbacks are not awaited by Tauri. Drain retained output even
        // while the process is still running, and keep trying after it exits.
        // Serialize retries with new output; preserve original sequence numbers
        // so uncertain publish acknowledgments cannot duplicate tool output.
        recoveryTask = (async () => {
          while (
            canPublish() &&
            deliveryBlocked &&
            !bufferLimitExceeded &&
            Date.now() < recoveryDeadlineAt
          ) {
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.min(1_000, recoveryDeadlineAt - Date.now()),
              ),
            );
            const retry = streamPublishTail.then(flushPending);
            streamPublishTail = retry.catch(() => undefined);
            await retry;
          }
        })()
          .catch(() => {
            // forwardChunkWithRetry already reports non-transient failures.
            // Do not produce an unhandled rejection from this background drain.
          })
          .finally(() => {
            recoveryTask = undefined;
            void streamPublishTail.then(() => {
              if (
                recoveryState.terminalChunkObserved !== null &&
                !recoveryTask
              ) {
                markTerminalDeliverySettled();
              }
            });
          });
      };

      channel.onmessage = (chunk) => {
        if (!shouldForwardStreamChunk(chunk)) return;

        const sequence = nextSequence++;
        recoveryState.observedChunks += 1;
        if (chunk.type === "exit" || chunk.type === "error") {
          recoveryState.terminalChunkObserved = chunk.type;
        }
        const operation = streamPublishTail.then(async () => {
          if (!canPublish()) return;
          if (deliveryBlocked) {
            // Bound recovery history, without limiting healthy output streams.
            // Never send a later sequence or exit after losing retained data.
            retainChunk(sequence, chunk);
            return;
          }
          try {
            await this.forwardChunkWithRetry(
              commandId,
              chunk,
              sequence,
              recoveryState,
              recoveryDeadlineAt,
              telemetryContext,
              canPublish,
            );
            if (canPublish()) acknowledgeChunk(sequence);
          } catch (error) {
            // Tauri does not await Channel callbacks. Exhausted known
            // transients are already reported above, so keep them from
            // becoming one unhandled rejection per subsequent stream chunk.
            // Unknown failures are logged before reaching this catch and
            // remain rejected for callers that directly await this operation.
            if (!classifyDesktopStreamPublishFailure(error)) throw error;
            deliveryBlocked = true;
            retainChunk(sequence, chunk);
            startRecovery();
          }
        });
        streamPublishTail = operation.catch(() => undefined);
        void streamPublishTail.then(() => {
          if (
            (chunk.type === "exit" || chunk.type === "error") &&
            !recoveryTask
          ) {
            markTerminalDeliverySettled();
          }
        });
        return operation;
      };

      try {
        if (wasDesktopRunStopped(command.chatId, command.triggerRunId)) {
          channel.onmessage({ type: "exit", exitCode: 130 });
        } else {
          await this.invokeAuthorizedDesktopOperation(
            command,
            "execute_authorized_stream_command",
            "execute_stream_command",
            {
              commandId,
              command: command.command,
              cwd: command.cwd,
              env: command.env,
              ...(command.stdin !== undefined && {
                stdin: command.stdin,
                stdinEncoding: command.stdinEncoding ?? "utf8",
              }),
              timeoutMs: command.timeout ?? 30000,
            },
            { onEvent: channel },
          );
        }
      } finally {
        // Delivery can outlive the process. A later Stop must still acknowledge
        // that there is no native process left to cancel.
        this.activeCommands.delete(commandId);
        nativeInvocationSettled = true;
      }
      const settledDelivery = streamPublishTail.then(flushPending);
      streamPublishTail = settledDelivery.catch(() => undefined);
      await settledDelivery;
      await recoveryTask;
      if (recoveryState.exhaustionReported || bufferLimitExceeded) {
        recoveryState.exhaustedChunks =
          recoveryState.observedChunks - recoveryState.publishedChunks;
      }
      if (bufferLimitExceeded) {
        captureAuthenticatedEvent("desktop_stream_buffer_limit_exceeded", {
          connectionId: commandConnectionId,
          commandId,
          ...telemetryContext,
          pendingChunks: pendingChunks.size,
          pendingBytes,
        });
      }
    } catch (error) {
      invocationFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        "[desktop-bridge]",
        JSON.stringify({
          event: "desktop_stream_command_failed",
          service: "desktop_bridge",
          command_id: commandId,
          message,
        }),
      );
      if (canPublish()) {
        await this.publishResult({
          type: "error",
          commandId,
          message,
        });
      }
    } finally {
      const deadline = this.commandDeliveryDeadlines.get(commandId);
      if (
        !terminalDeliverySettled &&
        !invocationFailed &&
        canPublish() &&
        deadline !== undefined
      ) {
        // IPC invocation completion does not wait for Channel delivery. Preserve
        // both ownership and the Tauri Channel callback for frames still in
        // transit, releasing them once terminal delivery settles, at the
        // deadline, or on bridge teardown.
        deferredDeliveryCleanup = true;
        const timer = setTimeout(
          () => {
            if (deliveryCleanupTimer === timer) deliveryCleanupTimer = null;
            this.commandDeliveryCleanupTimers.delete(timer);
            if (this.commandDeliveryDeadlines.get(commandId) === deadline) {
              this.commandDeliveryDeadlines.delete(commandId);
            }
            reportSettlement(true);
            releaseOutputChannel();
          },
          Math.max(0, deadline - Date.now()),
        );
        deliveryCleanupTimer = timer;
        this.commandDeliveryCleanupTimers.add(timer);
      } else {
        this.commandDeliveryDeadlines.delete(commandId);
        releaseOutputChannel();
      }
      reportSettlement(!canPublish());
      this.activeCommands.delete(commandId);
    }
  }

  private reportDesktopStreamCommandSettlement(
    commandId: string,
    recoveryState: DesktopStreamPublishRecoveryState,
    durationMs: number,
    telemetryContext: DesktopStreamTelemetryContext,
  ): void {
    if (!recoveryState.failureReported) return;

    const outcome =
      recoveryState.exhaustedChunks > 0
        ? "incomplete"
        : recoveryState.publishedChunks === recoveryState.observedChunks &&
            recoveryState.terminalChunkPublished
          ? "recovered"
          : "interrupted";
    const properties = {
      connectionId: this.connectionId,
      commandId,
      ...(telemetryContext.chatId && { chatId: telemetryContext.chatId }),
      ...(telemetryContext.triggerRunId && {
        triggerRunId: telemetryContext.triggerRunId,
      }),
      outcome,
      observedChunks: recoveryState.observedChunks,
      publishedChunks: recoveryState.publishedChunks,
      exhaustedChunks: recoveryState.exhaustedChunks,
      terminalChunkObserved: recoveryState.terminalChunkObserved,
      terminalChunkPublished: recoveryState.terminalChunkPublished,
      sequenceComplete:
        recoveryState.observedChunks === recoveryState.publishedChunks,
      durationMs,
    };
    const log = JSON.stringify({
      timestamp: new Date().toISOString(),
      level: outcome === "recovered" ? "info" : "error",
      event: "desktop_stream_command_settled",
      service: "desktop_bridge",
      environment: process.env.NODE_ENV ?? "unknown",
      request_id: commandId,
      connection_id: this.connectionId,
      command_id: commandId,
      chat_id: telemetryContext.chatId,
      trigger_run_id: telemetryContext.triggerRunId,
      outcome,
      observed_chunks: recoveryState.observedChunks,
      published_chunks: recoveryState.publishedChunks,
      exhausted_chunks: recoveryState.exhaustedChunks,
      terminal_chunk_observed: recoveryState.terminalChunkObserved,
      terminal_chunk_published: recoveryState.terminalChunkPublished,
      sequence_complete:
        recoveryState.observedChunks === recoveryState.publishedChunks,
      duration_ms: durationMs,
    });

    if (outcome === "recovered") {
      console.info(log);
    } else {
      console.error(log);
    }
    captureAuthenticatedEvent("desktop_stream_command_settled", properties);
  }

  private getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private fileReplyPublisher(): (message: SandboxMessage) => Promise<void> {
    const router = this.operationRouter;
    const subscription = this.subscription;
    return (message) => {
      // Native I/O may finish after stop/re-registration. Never send an old
      // operation's result on the replacement connection.
      if (this.operationRouter !== router || this.subscription !== subscription)
        return Promise.resolve();
      return this.publishResult(message);
    };
  }

  private async publishFileError(
    requestId: string,
    error: unknown,
    reply: (message: SandboxMessage) => Promise<void>,
    receiverDiagnostic?: DesktopFileReceiverDiagnostic,
  ): Promise<void> {
    const fileFailure = getDesktopFileFailure(error);
    await reply({
      type: "file_error",
      requestId,
      message: this.getErrorMessage(error),
      ...(fileFailure !== "unknown" ? { fileFailure } : {}),
      ...(receiverDiagnostic ? { receiverDiagnostic } : {}),
    });
  }

  private unavailableNativeFileCommand(
    error: unknown,
  ): DesktopFileFailure | undefined {
    const message = this.getErrorMessage(error);
    if (
      /^(?:command )?desktop_file_request not allowed(?: by acl)?\b/i.test(
        message,
      )
    )
      return "native_ipc_denied";
    if (
      /^(?:command )?desktop_file_request (?:not found|not registered)$/i.test(
        message,
      ) ||
      /^unknown command:? ['"]?desktop_file_request['"]?$/i.test(message)
    )
      return "native_ipc_unavailable";
    return undefined;
  }

  private async callLegacyLocalFileServer<T>(
    route: string,
    body: Record<string, unknown>,
    trace: FileStatReceiverTrace,
    assertAllowed: () => void,
  ): Promise<T> {
    trace.adapter = "legacy_loopback";
    trace.stage = "module_load";
    const { invoke } = await import("@tauri-apps/api/core");
    trace.stage = "loopback_info";
    const info = await invoke<{ port: number; token: string }>(
      "get_cmd_server_info",
    );
    trace.stage = "loopback_setup";
    if (!info.port || !info.token) {
      throw new DesktopFileBridgeError(
        "legacy_http_rejected",
        "Desktop file server is not ready. Fully reopen HackerAI Desktop and reconnect.",
      );
    }

    assertAllowed();
    trace.stage = "loopback_request";
    const response = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify(body),
    });
    trace.stage = "loopback_response";
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new DesktopFileBridgeError(
        "legacy_http_rejected",
        typeof payload?.error === "string"
          ? payload.error
          : `Desktop file server request failed: ${response.status}`,
      );
    }
    return payload as T;
  }

  /** Check file transport availability without creating files or hanging terminal startup. */
  private async probeFileBridge(): Promise<boolean> {
    // A startup transport hiccup must not pin this connection to files=false.
    // Retry only this read-only probe, within the original total startup budget.
    const deadline = Date.now() + DESKTOP_FILE_PROBE_TIMEOUT_MS;
    let lastFailureEvent: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remainingMs = deadline - Date.now();
      if (this.isStoppingOrStopped || remainingMs <= 0) break;
      const outcome = await this.probeFileBridgeOnce(remainingMs);
      if (outcome.ok) return true;
      lastFailureEvent = outcome.eventProps;
      if (outcome.fatalError) {
        captureAuthenticatedEvent(
          "desktop_file_bridge_probe_failed",
          outcome.eventProps,
        );
        throw outcome.fatalError;
      }
      if (outcome.permissionDenied) {
        captureAuthenticatedEvent(
          "desktop_file_bridge_probe_failed",
          outcome.eventProps,
        );
        return true;
      }
      if (outcome.stopRetrying) break;
    }
    if (lastFailureEvent && !this.isStoppingOrStopped) {
      captureAuthenticatedEvent(
        "desktop_file_bridge_probe_failed",
        lastFailureEvent,
      );
    }
    return false;
  }

  private async probeFileBridgeOnce(timeoutMs: number): Promise<
    | { ok: true }
    | {
        ok: false;
        permissionDenied: boolean;
        stopRetrying: boolean;
        eventProps: Record<string, unknown>;
        fatalError?: unknown;
      }
  > {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A read-only directory stat checks the transport without creating files
      // or depending on a particular home directory or shell.
      const payload = await Promise.race([
        this.callDesktopFileBridge<{ kind: string; path: string }>(
          "file_stat",
          "/files/stat",
          { path: "." },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Desktop file probe timed out")),
            timeoutMs,
          );
        }),
      ]);
      if (
        !payload ||
        payload.kind !== "not_file" ||
        typeof payload.path !== "string"
      ) {
        throw new DesktopFileBridgeError(
          "invalid_response",
          "Invalid desktop file probe response",
        );
      }
      return { ok: true };
    } catch (error) {
      // A filesystem permission error proves the handler responded. Keep native
      // handling so an access denial cannot silently select a different adapter.
      const message = this.getErrorMessage(error);
      const permissionDenied =
        /permission denied|access denied|operation not permitted|forbidden/i.test(
          message,
        );
      const fileFailure = getDesktopFileFailure(error);
      const eventProps = {
        transport:
          this.nativeFileIpcAvailable === false ? "legacy_http" : "native_ipc",
        reason: permissionDenied ? "permission_denied" : "unavailable",
        native_failure: this.nativeFileIpcFailure,
        file_failure: fileFailure,
        native_app_version: this.nativeAppVersion,
        native_platform: this.nativePlatform,
      };
      // A native ACL rejection cannot recover through relay retries. Do not
      // register a connected computer that every subsequent Agent will reject,
      // or bypass the denial through the HTTP/command adapters.
      if (fileFailure === "native_ipc_denied") {
        return {
          ok: false,
          permissionDenied: false,
          stopRetrying: true,
          eventProps,
          fatalError: error,
        };
      }
      const aclDenied = /not allowed(?: by acl)?/i.test(message);
      return {
        ok: false,
        permissionDenied,
        stopRetrying: aclDenied,
        eventProps,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async callDesktopFileBridge<T>(
    requestType:
      | "file_stat"
      | "file_read"
      | "file_write"
      | "file_append"
      | "file_remove"
      | "file_list",
    legacyRoute: string,
    body: Record<string, unknown>,
    message?: FileRequestMessage,
    trace: FileStatReceiverTrace = {},
  ): Promise<T> {
    const generation = this.startupGeneration;
    const assertAllowed = () => {
      if (message) this.assertRelayOperationAllowed(message.type, generation);
    };
    assertAllowed();
    if (this.nativeFileIpcAvailable !== false) {
      // A module failure here precedes the authorized helper's own selection.
      trace.stage = "module_load";
      trace.nativeVersionLookup = this.nativeVersionLookup;
      trace.adapter = usesPublishedLegacyDesktopCommands(this.nativeAppVersion)
        ? "published_legacy_native"
        : "authorized_native";
      const { invoke } = await import("@tauri-apps/api/core");
      assertAllowed();
      try {
        const request = { ...body, type: requestType };
        let payload: T;
        if (message) {
          payload = await this.invokeAuthorizedDesktopOperation<T>(
            message,
            "authorized_desktop_file_request",
            "desktop_file_request",
            { request },
            {},
            // Outside the signed message; older binaries ignore it.
            requestType === "file_stat"
              ? { includeFileStatErrorKind: true }
              : {},
            trace,
          );
        } else if (usesPublishedLegacyDesktopCommands(this.nativeAppVersion)) {
          payload = await invoke<T>("desktop_file_request", { request });
        } else {
          try {
            payload = await invoke<T>("probe_desktop_file_bridge");
          } catch (error) {
            if (!nativeCommandMissing(error, "probe_desktop_file_bridge")) {
              throw error;
            }
            payload = await invoke<T>("desktop_file_request", { request });
          }
        }
        this.nativeFileIpcAvailable = true;
        this.nativeFileIpcFailure = undefined;
        return payload;
      } catch (error) {
        const unavailable = this.unavailableNativeFileCommand(error);
        if (!unavailable) {
          if (isFileTransportError(error)) {
            throw this.fileTransportFailure(requestType, "native_ipc");
          }
          throw error;
        }
        this.nativeFileIpcFailure = unavailable;
        if (unavailable === "native_ipc_denied") {
          throw new DesktopFileBridgeError(
            unavailable,
            "Desktop native file access is denied by the app permissions. Update and fully reopen HackerAI Desktop, then reconnect.",
          );
        }
        this.nativeFileIpcAvailable = false;
        console.warn(
          "[desktop-bridge] Native file IPC is unavailable; using the legacy loopback bridge",
        );
      }
    }

    // Binaries predating IPC may silently ignore allowed_root. Never send a
    // scoped mutation to a handler whose containment support is unverified.
    if (
      (requestType === "file_write" || requestType === "file_append") &&
      typeof body.allowed_root === "string" &&
      body.allowed_root.trim()
    ) {
      throw new DesktopFileBridgeError(
        "scoped_write_requires_native",
        "Project-folder writes require the native file API. Update HackerAI Desktop, fully reopen it and reconnect before retrying. No file write was sent.",
      );
    }
    try {
      return await this.callLegacyLocalFileServer<T>(
        legacyRoute,
        body,
        trace,
        assertAllowed,
      );
    } catch (error) {
      if (isFileTransportError(error)) {
        throw this.fileTransportFailure(requestType, "legacy_http");
      }
      throw error;
    }
  }

  /** Report the failing adapter without logging paths, content, credentials, or raw errors. */
  private fileTransportFailure(
    operation: string,
    transport: "native_ipc" | "legacy_http",
  ): Error {
    captureAuthenticatedEvent("desktop_file_bridge_transport_failed", {
      connectionId: this.connectionId,
      operation,
      transport,
      native_failure: this.nativeFileIpcFailure,
    });
    return new DesktopFileBridgeError(
      transport === "legacy_http"
        ? "legacy_http_transport"
        : "native_ipc_transport",
      `Desktop file bridge transport failed (${transport}, ${operation}). ${transport === "legacy_http" ? "Update and fully reopen HackerAI Desktop, then reconnect." : "Reconnect the Desktop app and retry after it is ready."}${["file_write", "file_append", "file_remove"].includes(operation) ? " A file change may have completed; verify the file before retrying a mutation." : ""} This is not a file-permission diagnosis.`,
    );
  }

  private countLines(content: string): number {
    if (content.length === 0) return 0;
    return content.endsWith("\n")
      ? content.split("\n").length - 1
      : content.split("\n").length;
  }

  private normalizeReadPayload(
    path: string,
    payload: unknown,
    range?: [number, number],
  ): {
    path: string;
    sizeBytes: number;
    totalLines: number;
    content?: string;
    startLine?: number;
    tooLarge?: boolean;
    truncated?: boolean;
  } {
    const data =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>)
        : {};
    const content = typeof data.content === "string" ? data.content : undefined;

    if (typeof data.sizeBytes === "number") {
      return {
        path: typeof data.path === "string" ? data.path : path,
        sizeBytes: data.sizeBytes,
        totalLines:
          typeof data.totalLines === "number"
            ? data.totalLines
            : content !== undefined
              ? this.countLines(content)
              : 0,
        ...(content !== undefined ? { content } : {}),
        ...(typeof data.startLine === "number"
          ? { startLine: data.startLine }
          : range
            ? { startLine: range[0] }
            : {}),
        ...(data.tooLarge === true ? { tooLarge: true } : {}),
        ...(data.truncated === true ? { truncated: true } : {}),
      };
    }

    if (content === undefined) {
      throw new Error("Desktop file bridge returned an invalid read payload");
    }

    const lines = content.split("\n");
    const selectedContent = range
      ? lines
          .slice(range[0] - 1, range[1] === -1 ? undefined : range[1])
          .join("\n")
      : content;

    return {
      path,
      sizeBytes: textEncoder.encode(content).byteLength,
      totalLines: this.countLines(content),
      content: selectedContent,
      startLine: range?.[0] ?? 1,
    };
  }

  private async handleFileStat(message: FileStatMessage): Promise<void> {
    const reply = this.fileReplyPublisher();
    const { requestId, path } = message;
    // Invocation-local, so concurrent stats never share or overwrite evidence.
    const trace: FileStatReceiverTrace = {};
    try {
      const payload = await this.callDesktopFileBridge<{
        kind: "file" | "not_file" | "missing";
        path: string;
        sizeBytes?: number;
      }>("file_stat", "/files/stat", { path }, message, trace);
      trace.stage = "stat_reply_validation";
      if (
        typeof payload.path !== "string" ||
        (payload.kind !== "file" &&
          payload.kind !== "not_file" &&
          payload.kind !== "missing")
      ) {
        throw new DesktopFileBridgeError(
          "invalid_response",
          "Desktop file bridge returned an invalid stat payload",
        );
      }
      if (payload.kind === "file" && typeof payload.sizeBytes !== "number") {
        throw new DesktopFileBridgeError(
          "invalid_response",
          "Desktop file bridge returned an invalid stat payload",
        );
      }
      trace.stage = "reply_publication";
      await reply({
        type: "file_stat_result",
        requestId,
        kind: payload.kind,
        path: payload.path,
        ...(payload.kind === "file" ? { sizeBytes: payload.sizeBytes } : {}),
      });
    } catch (error) {
      const diagnostic = fileStatReceiverDiagnostic(trace);
      // Only the exact authorized ACL denial whose field could only say
      // pending; the reply below neither waits for nor depends on it.
      if (
        diagnostic?.nativeVersionLateLookup === "pending" &&
        trace.nativeVersionLate &&
        this.getErrorMessage(error) === AUTHORIZED_FILE_REQUEST_ACL_DENIAL
      )
        this.armNativeVersionLateReport(trace.nativeVersionLate);
      await this.publishFileError(requestId, error, reply, diagnostic);
    }
  }

  private async handleFileRead(message: FileReadMessage): Promise<void> {
    const reply = this.fileReplyPublisher();
    const { requestId, path, range, maxFullBytes, maxResultBytes } = message;
    try {
      const payload = await this.callDesktopFileBridge<unknown>(
        "file_read",
        "/files/read",
        {
          path,
          range_start: range?.[0],
          range_end: range?.[1],
          max_full_bytes: maxFullBytes,
          max_result_bytes: maxResultBytes,
        },
        message,
      );
      await reply({
        type: "file_read_result",
        requestId,
        ...this.normalizeReadPayload(path, payload, range),
      });
    } catch (error) {
      await this.publishFileError(requestId, error, reply);
    }
  }

  private async handleFileWrite(message: FileWriteMessage): Promise<void> {
    const reply = this.fileReplyPublisher();
    const { requestId, path, content, isBase64, allowedRoot } = message;
    try {
      await this.callDesktopFileBridge(
        "file_write",
        "/files/write",
        {
          path,
          content,
          is_base64: Boolean(isBase64),
          allowed_root: allowedRoot,
        },
        message,
      );
      await reply({ type: "file_ok", requestId });
    } catch (error) {
      await this.publishFileError(requestId, error, reply);
    }
  }

  private async handleFileAppend(message: FileAppendMessage): Promise<void> {
    const reply = this.fileReplyPublisher();
    const { requestId, path, content, isBase64, allowedRoot } = message;
    try {
      await this.callDesktopFileBridge(
        "file_append",
        "/files/append",
        {
          path,
          content,
          is_base64: Boolean(isBase64),
          allowed_root: allowedRoot,
        },
        message,
      );
      await reply({ type: "file_ok", requestId });
    } catch (error) {
      await this.publishFileError(requestId, error, reply);
    }
  }

  private async handleFileRemove(message: FileRemoveMessage): Promise<void> {
    const reply = this.fileReplyPublisher();
    const { requestId, path } = message;
    try {
      await this.callDesktopFileBridge(
        "file_remove",
        "/files/remove",
        {
          path,
        },
        message,
      );
      await reply({ type: "file_ok", requestId });
    } catch (error) {
      await this.publishFileError(requestId, error, reply);
    }
  }

  private async handleFileList(message: FileListMessage): Promise<void> {
    const reply = this.fileReplyPublisher();
    const { requestId, path } = message;
    try {
      const entries = await this.callDesktopFileBridge<Array<{ name: string }>>(
        "file_list",
        "/files/list",
        { path },
        message,
      );
      await reply({
        type: "file_list_result",
        requestId,
        entries,
      });
    } catch (error) {
      await this.publishFileError(requestId, error, reply);
    }
  }

  /**
   * Answer the run observer's challenge on this connection with identity read
   * from native code now and this session's retained command output. This
   * never invokes execution. One answer at a time bounds native reads.
   */
  private async answerSessionChallenge(message: unknown): Promise<void> {
    const challenge = parseDesktopSessionChallenge(message);
    const connectionId = this.connectionId;
    const generation = this.startupGeneration;
    const queue = this.publishQueue;
    if (!challenge || !connectionId || !queue || this.sessionChallengeInFlight)
      return;
    this.sessionChallengeInFlight = true;
    try {
      const proof = await answerDesktopSessionChallenge(challenge, {
        connectionId,
        startup: this.nativeSession,
        readNativeOsInfo: async () => {
          const { invoke } = await import("@tauri-apps/api/core");
          return invoke<unknown>("get_desktop_os_info");
        },
        // An entry stays mapped until native invocation settles, even after
        // its window closed (e.g. overflow): only a live window is retained.
        retainsOutput: (commandId) =>
          this.acknowledgedOutputs.get(commandId)?.resumable === true,
      });
      // A late answer from a stopped or replaced bridge is never published.
      if (
        !proof ||
        this.isStoppingOrStopped ||
        this.connectionId !== connectionId ||
        this.startupGeneration !== generation ||
        this.publishQueue !== queue
      )
        return;
      await queue.publish(proof as unknown as Record<string, unknown>);
    } finally {
      this.sessionChallengeInFlight = false;
    }
  }

  private async handleCommandCancel(
    command: CommandCancelMessage,
  ): Promise<void> {
    // Cancellation is idempotent: if the command already left the active set,
    // there is no process left to terminate.
    let canceled = !this.activeCommands.has(command.commandId);
    // The router that delivered this control, and the invocation it targets,
    // before any await.
    const router = this.operationRouter;
    const owner = this.rendererCancelAttempts.get(command.commandId);
    const cancelCommand = prepareDesktopStreamCancel(
      command.commandId,
      "relay_command_cancel",
    );
    if (this.activeCommands.has(command.commandId)) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        this.markRendererCancelAttempt(
          command.commandId,
          owner,
          "relay_command_cancel",
          router,
        );
        canceled = await cancelCommand(invoke);
      } catch (error) {
        console.error(
          "[desktop-bridge]",
          JSON.stringify({
            event: "desktop_stream_command_cancel_failed",
            service: "desktop_bridge",
            command_id: command.commandId,
            error_name: error instanceof Error ? error.name : "UnknownError",
          }),
        );
      }
    }

    await this.publishResult({
      type: "command_cancel_result",
      commandId: command.commandId,
      canceled,
    });
    if (canceled) this.acknowledgedOutputs.get(command.commandId)?.cancel();
  }

  private async forwardChunk(
    commandId: string,
    chunk: StreamChunk,
    sequence?: number,
  ): Promise<void> {
    const sequenceField = sequence === undefined ? {} : { sequence };
    switch (chunk.type) {
      case "stdout":
        if (chunk.data) {
          await this.publishResult({
            type: "stdout",
            commandId,
            data: chunk.data,
            ...sequenceField,
          });
        }
        break;
      case "stderr":
        if (chunk.data) {
          await this.publishResult({
            type: "stderr",
            commandId,
            data: chunk.data,
            ...sequenceField,
          });
        }
        break;
      case "exit":
        if (chunk.exitCode === undefined) {
          console.warn(
            "[desktop-bridge]",
            JSON.stringify({
              event: "desktop_stream_exit_code_missing",
              service: "desktop_bridge",
              command_id: commandId,
            }),
          );
        }
        await this.publishResult({
          type: "exit",
          commandId,
          exitCode: chunk.exitCode ?? -1,
          ...sequenceField,
        });
        break;
      case "error":
        console.error(
          "[desktop-bridge]",
          JSON.stringify({
            event: "desktop_stream_error_chunk_received",
            service: "desktop_bridge",
            command_id: commandId,
            message: chunk.message || "Unknown error",
          }),
        );
        await this.publishResult({
          type: "error",
          commandId,
          message: chunk.message || "Unknown error",
          ...sequenceField,
        });
        break;
    }
  }

  private async forwardChunkWithRetry(
    commandId: string,
    chunk: StreamChunk,
    sequence: number,
    recoveryState: DesktopStreamPublishRecoveryState,
    recoveryDeadlineAt: number,
    telemetryContext: DesktopStreamTelemetryContext,
    canPublish: () => boolean,
  ): Promise<void> {
    let firstFailureAt: number | null = null;
    let firstFailureReason: DesktopStreamPublishFailureReason | null = null;

    for (
      let attempt = 1;
      attempt <= DESKTOP_STREAM_PUBLISH_MAX_ATTEMPTS;
      attempt++
    ) {
      if (!canPublish()) return;

      try {
        // The Desktop socket can reconnect before the worker. With broker
        // history disabled, flushing in that gap loses output despite publish
        // succeeding. Keep recovery bounded by the existing delivery deadline.
        const checkedReceiver =
          (recoveryState.failureReported ||
            this.successfulRelayConnections !==
              recoveryState.initialRelayGeneration) &&
          Boolean(this.operationRouter);
        if (
          checkedReceiver &&
          !(await this.operationRouter!.hasCommandReceiver(commandId).catch(
            (error: unknown) => {
              if (classifyDesktopStreamPublishFailure(error)) throw error;
              // An inconclusive lookup is never proof of a receiver. Retain
              // output and retry within the same bounded delivery window.
              return false;
            },
          ))
        ) {
          throw {
            code: errorCodes.timeout,
            message: "Command receiver has not rejoined",
          };
        }
        if (!canPublish()) return;
        if (checkedReceiver && Date.now() >= recoveryDeadlineAt) {
          throw {
            code: errorCodes.timeout,
            message: "Command delivery deadline expired",
          };
        }
        await this.forwardChunk(commandId, chunk, sequence);
        if (!canPublish()) return;
        recoveryState.publishedChunks += 1;
        if (chunk.type === "exit" || chunk.type === "error") {
          recoveryState.terminalChunkPublished = true;
        }
        if (
          firstFailureAt !== null &&
          firstFailureReason !== null &&
          !recoveryState.recoveryReported
        ) {
          recoveryState.recoveryReported = true;
          const recoveryLatencyMs = Date.now() - firstFailureAt;
          console.info(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "info",
              event: "desktop_stream_publish_recovered",
              service: "desktop_bridge",
              environment: process.env.NODE_ENV ?? "unknown",
              request_id: commandId,
              connection_id: this.connectionId,
              command_id: commandId,
              chat_id: telemetryContext.chatId,
              trigger_run_id: telemetryContext.triggerRunId,
              chunk_type: chunk.type,
              reason: firstFailureReason,
              attempts: attempt,
              recovery_latency_ms: recoveryLatencyMs,
            }),
          );
          captureAuthenticatedEvent("desktop_stream_publish_recovered", {
            connectionId: this.connectionId,
            commandId,
            ...(telemetryContext.chatId && {
              chatId: telemetryContext.chatId,
            }),
            ...(telemetryContext.triggerRunId && {
              triggerRunId: telemetryContext.triggerRunId,
            }),
            chunkType: chunk.type,
            reason: firstFailureReason,
            attempts: attempt,
            recoveryLatencyMs,
          });
        }
        return;
      } catch (error) {
        if (!canPublish()) return;
        const reason = classifyDesktopStreamPublishFailure(error);
        if (!reason) throw error;

        firstFailureAt ??= Date.now();
        firstFailureReason ??= reason;

        if (!recoveryState.failureReported) {
          recoveryState.failureReported = true;
          console.warn(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "warn",
              event: "desktop_stream_publish_failed",
              service: "desktop_bridge",
              environment: process.env.NODE_ENV ?? "unknown",
              request_id: commandId,
              connection_id: this.connectionId,
              command_id: commandId,
              chat_id: telemetryContext.chatId,
              trigger_run_id: telemetryContext.triggerRunId,
              chunk_type: chunk.type,
              reason,
              attempt,
              max_attempts: DESKTOP_STREAM_PUBLISH_MAX_ATTEMPTS,
            }),
          );
          captureAuthenticatedEvent("desktop_stream_publish_failed", {
            connectionId: this.connectionId,
            commandId,
            ...(telemetryContext.chatId && {
              chatId: telemetryContext.chatId,
            }),
            ...(telemetryContext.triggerRunId && {
              triggerRunId: telemetryContext.triggerRunId,
            }),
            chunkType: chunk.type,
            reason,
            attempt,
            maxAttempts: DESKTOP_STREAM_PUBLISH_MAX_ATTEMPTS,
          });
        }

        if (
          attempt < DESKTOP_STREAM_PUBLISH_MAX_ATTEMPTS &&
          Date.now() < recoveryDeadlineAt
        ) {
          await this.waitForRelayReady(attempt, recoveryDeadlineAt);
          if (!canPublish()) return;
          if (Date.now() < recoveryDeadlineAt) continue;
        }

        recoveryState.exhaustedChunks += 1;
        if (!recoveryState.exhaustionReported) {
          recoveryState.exhaustionReported = true;
          const recoveryLatencyMs = Date.now() - firstFailureAt;
          const exhaustionReason =
            Date.now() >= recoveryDeadlineAt ? "deadline" : "attempts";
          console.error(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "error",
              event: "desktop_stream_publish_recovery_exhausted",
              service: "desktop_bridge",
              environment: process.env.NODE_ENV ?? "unknown",
              request_id: commandId,
              connection_id: this.connectionId,
              command_id: commandId,
              chat_id: telemetryContext.chatId,
              trigger_run_id: telemetryContext.triggerRunId,
              chunk_type: chunk.type,
              reason: firstFailureReason,
              attempts: attempt,
              exhaustion_reason: exhaustionReason,
              recovery_latency_ms: recoveryLatencyMs,
            }),
          );
          captureAuthenticatedEvent(
            "desktop_stream_publish_recovery_exhausted",
            {
              connectionId: this.connectionId,
              commandId,
              ...(telemetryContext.chatId && {
                chatId: telemetryContext.chatId,
              }),
              ...(telemetryContext.triggerRunId && {
                triggerRunId: telemetryContext.triggerRunId,
              }),
              chunkType: chunk.type,
              reason: firstFailureReason,
              attempts: attempt,
              exhaustionReason,
              recoveryLatencyMs,
            },
          );
        }
        throw error;
      }
    }
  }

  private async waitForRelayReady(
    attempt: number,
    recoveryDeadlineAt: number,
  ): Promise<void> {
    const remainingBeforeBackoffMs = Math.max(
      0,
      recoveryDeadlineAt - Date.now(),
    );
    const backoffMs = Math.min(
      DESKTOP_STREAM_PUBLISH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
      remainingBeforeBackoffMs,
    );
    if (backoffMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
    if (this.isStoppingOrStopped) return;

    const readyTimeoutMs = Math.min(
      DESKTOP_STREAM_RECONNECT_WAIT_MS,
      Math.max(0, recoveryDeadlineAt - Date.now()),
    );
    if (readyTimeoutMs <= 0) return;

    const readyChecks = [
      this.client?.ready(readyTimeoutMs),
      this.subscription?.ready(readyTimeoutMs),
    ].filter((promise): promise is Promise<void> => Boolean(promise));
    await Promise.allSettled(readyChecks);
  }

  private async publishResult(message: SandboxMessage): Promise<void> {
    if (this.isStoppingOrStopped) return;
    if (!this.publishQueue) {
      throw new Error(
        "[DesktopSandboxBridge] Cannot publish result: subscription is null",
      );
    }
    try {
      const queue = this.publishQueue;
      const subscription = this.subscription;
      const payload = message as unknown as Record<string, unknown>;
      if (this.operationRouter) {
        await this.operationRouter.publish(payload, (value) =>
          subscription!.publish(value),
        );
      } else {
        await queue.publish(payload);
      }
    } catch (error) {
      if (
        !(error instanceof RelayOutputOverflowError) &&
        !classifyDesktopStreamPublishFailure(error)
      ) {
        console.error(
          "[DesktopSandboxBridge] Failed to publish result:",
          error,
        );
      }
      throw error;
    }
  }

  private async handlePtyCreate(msg: PtyCreateMessage): Promise<void> {
    const { sessionId, command, cols, rows, cwd, env } = msg;
    const router = this.operationRouter;
    const subscription = this.subscription;
    let cleanupChannel: (() => void) | undefined;

    try {
      const { invoke, Channel } = await import("@tauri-apps/api/core");

      const channel = new Channel<string>();
      let ready = false;
      const pendingChunks: string[] = [];
      let pendingBytes = 0;
      let failed = false;
      let channelCleanedUp = false;
      // Debounce buffer for PTY output - accumulate chunks before publishing
      // to reduce RPC overhead from node-pty's per-character callbacks.
      const PTY_DEBOUNCE_MS = 8;
      let ptyBuffer = "";
      let ptyDebounceTimer: ReturnType<typeof setTimeout> | null = null;
      const releaseChannel = () => {
        if (ptyDebounceTimer) {
          clearTimeout(ptyDebounceTimer);
          ptyDebounceTimer = null;
        }
        if (channelCleanedUp) return;
        channelCleanedUp = true;
        if (this.activePtyChannels.get(sessionId) === releaseChannel) {
          this.activePtyChannels.delete(sessionId);
        }
        try {
          (
            channel as unknown as { cleanupCallback?: () => void }
          ).cleanupCallback?.();
        } catch {
          // Channel cleanup must never affect PTY teardown.
        }
      };
      cleanupChannel = releaseChannel;
      const failOutput = () => {
        if (failed) return;
        failed = true;
        pendingChunks.length = 0;
        pendingBytes = 0;
        ptyBuffer = "";
        releaseChannel();
        router?.failOutput({ sessionId }, (value) =>
          subscription!.publish(value),
        );
      };
      // publishResult synchronously admits to the bounded operation queue;
      // another promise chain here would retain output outside that budget.
      const enqueuePublish = (message: SandboxMessage) => {
        if (failed || this.operationRouter !== router) return;
        void this.publishResult(message).catch((error) => {
          if (error instanceof RelayOutputOverflowError) failOutput();
          else
            console.error(
              "[DesktopSandboxBridge] Failed to publish PTY output",
            );
        });
      };

      const flushPtyBuffer = () => {
        if (ptyBuffer) {
          enqueuePublish({
            type: "pty_data",
            sessionId,
            data: ptyBuffer,
          });
          ptyBuffer = "";
        }
        ptyDebounceTimer = null;
      };

      const forwardPtyChunk = (chunk: string) => {
        if (
          failed ||
          this.isStoppingOrStopped ||
          this.operationRouter !== router
        )
          return;
        // The Tauri PTY backend sends raw output strings and a final JSON
        // exit sentinel: {"type":"exit","exitCode":N,"sessionId":"..."}.
        // Fast-check before JSON.parse so raw terminal output never throws on
        // every chunk, and require ALL three sentinel fields before treating a
        // chunk as an exit.
        if (chunk.charCodeAt(0) === 123 && chunk.includes('"type":"exit"')) {
          try {
            const parsed = JSON.parse(chunk) as {
              type?: unknown;
              exitCode?: unknown;
              sessionId?: unknown;
            };
            if (
              parsed.type === "exit" &&
              parsed.sessionId === sessionId &&
              typeof parsed.exitCode === "number"
            ) {
              // Flush any buffered data before exit
              if (ptyDebounceTimer) {
                clearTimeout(ptyDebounceTimer);
                flushPtyBuffer();
              }
              this.activePtySessions.delete(sessionId);
              releaseChannel();
              enqueuePublish({
                type: "pty_exit",
                sessionId,
                exitCode: parsed.exitCode,
              });
              return;
            }
          } catch {
            // Not JSON — regular PTY output
          }
        }

        // Accumulate chunks and debounce publish
        ptyBuffer += chunk;
        if (ptyBuffer.length >= 16 * 1024) {
          if (ptyDebounceTimer) clearTimeout(ptyDebounceTimer);
          flushPtyBuffer();
        } else if (!ptyDebounceTimer) {
          ptyDebounceTimer = setTimeout(flushPtyBuffer, PTY_DEBOUNCE_MS);
        }
      };

      channel.onmessage = (chunk: string) => {
        if (
          failed ||
          this.isStoppingOrStopped ||
          this.operationRouter !== router
        )
          return;
        if (!ready) {
          const bytes = textEncoder.encode(chunk).byteLength;
          if (
            pendingChunks.length >= RELAY_QUEUE_MAX_MESSAGES ||
            pendingBytes + bytes > RELAY_QUEUE_MAX_BYTES
          ) {
            failOutput();
            return;
          }
          pendingBytes += bytes;
          pendingChunks.push(chunk);
        } else forwardPtyChunk(chunk);
      };

      const result = await this.invokeAuthorizedDesktopOperation<{
        pid: number | null;
        session_id: string;
      }>(
        msg,
        "execute_authorized_pty_create",
        "execute_pty_create",
        {
          sessionId,
          command,
          cols: cols ?? DEFAULT_PTY_COLS,
          rows: rows ?? DEFAULT_PTY_ROWS,
          cwd,
          env,
        },
        { onData: channel },
      );

      if (
        failed ||
        this.isStoppingOrStopped ||
        this.operationRouter !== router ||
        this.killedPtySessions.has(sessionId)
      ) {
        this.killedPtySessions.delete(sessionId);
        // Creation may have registered the process after the first kill attempt.
        try {
          await invoke("execute_pty_kill", { sessionId });
        } finally {
          releaseChannel();
        }
        return;
      }

      // Rust's PtyCreateResult.pid is Option<u32> — serializes to `null` when
      // the child didn't expose a pid. Reject that case explicitly so the
      // server doesn't get a pty_ready with a bogus pid cast.
      if (typeof result.pid !== "number") {
        await invoke("execute_pty_kill", { sessionId }).catch(() => {});
        releaseChannel();
        throw new Error(
          `execute_pty_create returned no pid for sessionId=${sessionId}`,
        );
      }

      this.activePtySessions.add(sessionId);
      this.activePtyChannels.set(sessionId, releaseChannel);

      // Native output can arrive before invoke resolves. Announce readiness
      // first: an early exit otherwise closes the route before pty_ready.
      enqueuePublish({
        type: "pty_ready",
        sessionId,
        pid: result.pid,
      });
      ready = true;
      for (const chunk of pendingChunks) forwardPtyChunk(chunk);
      pendingChunks.length = 0;
      pendingBytes = 0;
    } catch (err) {
      cleanupChannel?.();
      // The failure path never reaches the channel.onmessage listener, so
      // no pty_data was queued for this session — publishResult direct is
      // safe here. (enqueuePublish is also out of scope in this catch.)
      await this.publishResult({
        type: "pty_error",
        sessionId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handlePtyInput(msg: PtyInputMessage): Promise<void> {
    const { sessionId, data } = msg;
    try {
      await this.invokeAuthorizedDesktopOperation(
        msg,
        "execute_authorized_pty_input",
        "execute_pty_input",
        { sessionId, data },
      );
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : JSON.stringify(err) || "unknown pty_input error";
      console.error("[desktop-bridge] execute_pty_input failed:", err);
      await this.publishResult({
        type: "pty_error",
        sessionId,
        message,
      });
    }
  }

  private enqueuePtyControl(
    sessionId: string,
    operation: () => Promise<void>,
  ): void {
    const generation = this.startupGeneration;
    const prior = this.ptyControlQueues.get(sessionId) ?? Promise.resolve();
    const current = prior
      .catch(() => {})
      .then(async () => {
        if (this.isStoppingOrStopped || generation !== this.startupGeneration)
          return;
        await operation();
      })
      .catch(() => {
        console.error("[DesktopSandboxBridge] PTY control operation failed");
      });
    this.ptyControlQueues.set(sessionId, current);
    void current.then(() => {
      if (this.ptyControlQueues.get(sessionId) === current)
        this.ptyControlQueues.delete(sessionId);
    });
  }

  private async handlePtyResize(msg: PtyResizeMessage): Promise<void> {
    const { sessionId, cols, rows } = msg;
    try {
      await this.invokeAuthorizedDesktopOperation(
        msg,
        "execute_authorized_pty_resize",
        "execute_pty_resize",
        { sessionId, cols, rows },
      );
    } catch (err) {
      console.warn(
        `[DesktopSandboxBridge] pty_resize failed sessionId=${sessionId}:`,
        err,
      );
    }
  }

  private async handlePtyKill(msg: PtyKillMessage): Promise<void> {
    const { sessionId } = msg;
    const isLiveSession = this.activePtySessions.has(sessionId);
    if (!isLiveSession) {
      // Track pending-create tombstones separately from live PTYs so a kill
      // racing with execute_pty_create still cleans up after spawn.
      this.recordPendingPtyKillTombstone(sessionId);
    }
    try {
      await this.invokeAuthorizedDesktopOperation(
        msg,
        "execute_authorized_pty_kill",
        "execute_pty_kill",
        { sessionId },
      );
      // Only stop tracking a live PTY after native kill succeeds (or on
      // pty_exit), so bridge teardown still stops it if kill auth fails.
      this.activePtySessions.delete(sessionId);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : JSON.stringify(err) || "unknown pty_kill error";
      console.error("[desktop-bridge] execute_pty_kill failed:", err);
      // Surface the failure to the server so the adapter's failTransport()
      // path can resolve `exited` — otherwise awaiters of handle.exited
      // would only escape via the 1500ms kill-timeout fallback.
      await this.publishResult({
        type: "pty_error",
        sessionId,
        message,
      });
    }
  }

  /**
   * Ends this bridge. `pageUnloading` is for a page that is going away (a
   * reload, a navigation, or a window closing): its run ends as a departure
   * the same launch's next page may continue, not as an intentional stop.
   */
  async stop({
    pageUnloading = false,
    awaitDisconnect = false,
  }: {
    pageUnloading?: boolean;
    awaitDisconnect?: boolean;
  } = {}): Promise<void> {
    this.startupGeneration += 1;
    this.commandOutputStopSource = "bridge_stop";
    this.isStoppingOrStopped = true;
    this.offlinePaused = false;
    this.wakeReconnectInProgress = false;
    this.tokenIssuedAtMs = null;
    this.tokenClearedForRefresh = false;
    this.tokenRefreshSeq = 0;
    this.clearClientOnlineTokenListener();
    this.registrationAuthWait?.abort();
    this.registrationAuthWait = null;
    this.abortTokenAuthHolds();
    this.killTrackedPtySessions();
    this.cleanupActiveCommandChannels();
    for (const stream of this.acknowledgedOutputs.values()) stream.stop();
    this.ackTelemetry.dispose();
    this.acknowledgedOutputs.clear();
    this.commandDeliveryDeadlines.clear();
    for (const timer of this.commandDeliveryCleanupTimers) clearTimeout(timer);
    this.commandDeliveryCleanupTimers.clear();
    this.clearNativeVersionLateReportTimer();
    this.stopHeartbeat();
    this.relayStarted = false;
    this.clearReconnectTimer();
    if (!this.config.relayTelemetry) {
      this.relayTelemetry.flush();
      this.relayTelemetry.reset();
    }
    this.publishQueue?.close();
    this.publishQueue = null;
    this.operationRouter?.stop();
    this.operationRouter = null;
    this.ptyControlQueues.clear();
    const connectionId = this.connectionId;
    this.connectionId = null;

    // Captured before the bounded wait below: a restart during that wait owns
    // the new client and subscription, which this stop must not tear down.
    const client = this.client;
    const subscription = this.subscription;
    if (subscription) {
      // A run waiting for this connection would otherwise wait out its whole
      // recovery window. The client writes a publish only while connected, so
      // wait (bounded) for it before teardown; a failed send changes nothing.
      if (connectionId) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            subscription
              .publish({
                type: pageUnloading
                  ? DESKTOP_PAGE_UNLOADED
                  : DESKTOP_SESSION_ENDED,
                connectionId,
              })
              .catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, SESSION_ENDED_PUBLISH_TIMEOUT_MS);
            }),
          ]);
        } catch {
          // Not subscribed: the run's own window still bounds its wait.
        } finally {
          clearTimeout(timer);
        }
      }
      try {
        subscription.unsubscribe();
        subscription.removeAllListeners();
      } catch (error) {
        console.warn("[DesktopSandboxBridge] Failed to unsubscribe:", error);
      }
      if (client) {
        try {
          client.removeSubscription(subscription);
        } catch (error) {
          console.warn(
            "[DesktopSandboxBridge] Failed to remove subscription:",
            error,
          );
        }
      }
      if (this.subscription === subscription) this.subscription = null;
    }

    if (client) {
      try {
        client.disconnect();
      } catch (error) {
        console.warn(
          "[DesktopSandboxBridge] Failed to disconnect client:",
          error,
        );
      }
      try {
        client.removeAllListeners();
      } catch {
        // already cleaned up
      }
      if (this.client === client) this.client = null;
    }

    // Convex queues mutations while offline. Local cleanup and recovery must
    // never wait for that network request to settle.
    if (connectionId) {
      const disconnected = this.config
        .disconnectDesktop({ connectionId })
        .catch((error) => {
          console.warn("[DesktopSandboxBridge] Failed to disconnect:", error);
        });
      // A sign-out navigates once this resolves, and Convex asks the user to
      // confirm leaving while a mutation is still in flight. The sign-out
      // bounds this wait, so an offline mutation cannot hold it.
      if (awaitDisconnect) await disconnected;
    }
  }
}
