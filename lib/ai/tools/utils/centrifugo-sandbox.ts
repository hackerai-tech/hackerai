import {
  CURL_PROGRESS_WRITE_OUT,
  copyAttachmentDownloadFailureContext,
  curl35Hint,
  curlCommandHint,
  getAttachmentDownloadFailureContext,
  recordAttachmentDownloadFailure,
  recordAttachmentDownloadBoundary,
  recordAttachmentCommandReceiver,
  recordAttachmentCommandSetupAttempt,
  readAttachmentCommandReceiverClientError,
  classifyRunnerSpawnError,
  classifyAttachmentCommandWait,
  uploadCurl28Hint,
  type AttachmentClientSelection,
  type AttachmentCommandTerminal,
  type AttachmentCommandReceiverClientError,
  type AttachmentCommandWait,
  type AttachmentDownloadBoundary,
  type AttachmentDownloadShellContextObservation,
} from "./attachment-download-diagnostics";
import {
  AUTHORIZED_FILE_REQUEST_ACL_DENIAL,
  DesktopFileBridgeError,
  desktopFileUnavailableMessage,
  getDesktopFileFailure,
  parseDesktopFileFailure,
  readDesktopFileReceiverDiagnostic,
  type DesktopFileFailure,
  type DesktopFileReceiverDiagnostic,
} from "@/lib/centrifugo/desktop-file-errors";

import { CONNECTED_AGENT_BROWSER_GUIDANCE } from "@/lib/ai/browser-guidance";
import { phLogger } from "@/lib/posthog/server";
import { emitPostHogLog } from "@/lib/posthog/logs";
import { WINDOWS_COMMAND_SHELL_GUIDANCE } from "@/lib/ai/windows-guidance";
import {
  PersistenceError,
  classifyPersistenceFailure,
  persistenceCommandError,
} from "./persistence-failure";
import {
  createReceiverDiagnostics,
  type ReceiverCleanupReason,
  type AttachmentLocalCopyOwnerStage,
} from "@/lib/centrifugo/receiver-diagnostics";
import { sandboxOperationChannel } from "@/packages/local/src/operation-channels";
import {
  dispatchIsolatedOperation,
  startEarlyDispatchChecks,
  RelayOperationReadinessTimeout,
  type IsolatedOperationPhase,
} from "@/lib/centrifugo/dispatch-operation";
import {
  AttachmentCommandCleanupError,
  AttachmentLocalCopySetupDeadlineError,
  runAttachmentCommand,
  throwIfAttachmentAborted,
} from "./attachment-command";
import { recordLocalCopyFailure } from "./local-copy-failure-context";
import { abortableDelay } from "@/lib/utils/abortable-delay";
import {
  DESKTOP_SESSION_CHALLENGE,
  DESKTOP_SESSION_PROOF,
  continuesPastUnknownOutcome,
  type DesktopDispatchGate,
  type PublishedDesktopCommand,
} from "@/lib/centrifugo/desktop-session";
import {
  LocalConnectionLostError,
  type LocalOperationKind,
  type LocalUnreconciledCause,
} from "@/lib/chat/local-connection-stop";
import { IncompleteFileWriteError } from "./incomplete-file-write";
import { EventEmitter } from "events";
import { createHash } from "node:crypto";
import { Centrifuge, errorCodes, type Subscription } from "centrifuge";

import { generateCentrifugoToken } from "@/lib/centrifugo/jwt";
import {
  sandboxConnectionChannel,
  DESKTOP_COMMAND_DELIVERY_GRACE_MS,
  type CommandResponseMessage,
  type CommandMessage,
  type FileRequestMessage,
  type FileResponseMessage,
  type FileOkMessage,
  type FileStatResultMessage,
  type FileReadResultMessage,
  type FileListResultMessage,
} from "@/lib/centrifugo/types";
import { presenceHasConnectionId } from "@/lib/centrifugo/presence";
import { CentrifugoServerApiError } from "@/lib/centrifugo/server-api";
import {
  estimateRelayPayloadBytes,
  recordRelayReceivedBytes,
} from "@/lib/centrifugo/traffic";
import {
  isCentrifugoPublishTimeout,
  CentrifugoMessageReassembler,
  fragmentCentrifugoMessage,
  fragmentMatchesCorrelation,
} from "@/packages/local/src/centrifugo-transport";
import {
  getPlatformDisplayName,
  escapeShellValue,
  normalizeSandboxPlatform,
  getSandboxFileName,
} from "./platform-utils";
import { hostRecoversSession, type ConnectionInfo } from "./sandbox-types";
import {
  buildPosixCurlUploadCommand,
  isCurlLoaderFailure,
  wrapDesktopPosixUpload,
  desktopPowerShellUploadStatus,
  desktopUploadConnectEvidence,
  desktopUploadEvidence,
  desktopUploadResolveEvidence,
  type DesktopPowerShellUploadStatus,
  type DesktopUploadHttp,
  getUploadFailureDiagnostics,
} from "./sandbox-upload-diagnostics";
import { validateDownloadUrl } from "./path-validation";
import {
  buildUploadNetworkProbeCommand,
  parseUploadNetworkProbe,
  type UploadProbeShell,
} from "./sandbox-upload-network-diagnostics";
import {
  LocalCommandRelayUnsubscribedError,
  LocalCommandDispatchError,
  type LocalFileDispatchWait,
  type LocalFilePublishUncertainty,
  LocalFileRequestError,
  NativePathResolutionError,
  type NativePathResolutionFailure,
  type NativePathReceiverMode,
  getLocalFileRequestFailure,
  hasUnknownExecutionOutcome,
  isDesktopStopUnconfirmed,
  isLocalCommandRelayUnsubscribedError,
  markDesktopCurlLoaderFailure,
  markDesktopStopUnconfirmed,
  markWindowsPathConversionError,
  markWindowsProjectFolderError,
} from "./local-sandbox-errors";
import {
  STOP_UNCONFIRMED_MESSAGE,
  classifyNativeInvocationRejectionMessage,
  type DesktopInvocationSpawnOsCodeHint,
} from "@/lib/analytics/desktop-invocation-rejection-diagnostics";
import { classifyNativeTerminalError } from "@/lib/analytics/desktop-terminal-error-diagnostics";

const VALID_MESSAGE_TYPES = new Set([
  "command_output_unavailable",
  "command",
  "command_cancel",
  "command_cancel_result",
  "stdout",
  "stderr",
  "exit",
  "error",
]);

const IGNORED_MESSAGE_TYPES = new Set([
  "command_output_ack",
  "command_output_resume",
  DESKTOP_SESSION_CHALLENGE,
  DESKTOP_SESSION_PROOF,
  "file_stat",
  "file_read",
  "file_write",
  "file_append",
  "file_remove",
  "file_list",
  "file_ok",
  "file_error",
  "file_stat_result",
  "file_read_result",
  "file_list_result",
  "pty_create",
  "pty_input",
  "pty_resize",
  "pty_kill",
  "pty_ready",
  "pty_data",
  "pty_exit",
  "pty_error",
]);

const FILE_DOWNLOAD_TIMEOUT_MS = 120000;
const SETUP_COMMAND_TIMEOUT_MS = 30000;
const SETUP_COMMAND_MAX_ATTEMPTS = 2;
const SETUP_COMMAND_RETRY_DELAY_MS = 500;
const COMMAND_CANCEL_ACK_TIMEOUT_MS = 5000;
const COMMAND_CANCEL_RETRY_MS = 1500;
const COMMAND_CANCEL_TERMINAL_ACK_TIMEOUT_MS = 1000;
const IGNORE_CLIENT_ERROR = () => {};

function disposeCentrifugeClient(client: Centrifuge): void {
  try {
    client.disconnect();
  } catch {
    // Ignore errors during disconnect.
  }
  try {
    client.removeAllListeners();
    // Retain a zero-closure error listener so a late async transport error
    // emitted after disconnect cannot throw an uncaught EventEmitter error.
    client.on("error", IGNORE_CLIENT_ERROR);
  } catch {
    // Ignore errors during listener cleanup.
  }
}
const TRANSIENT_COMMAND_TIMEOUT_ERROR_PATTERN =
  /\b(?:deadline_exceeded|operation timed out:.*\btimeoutMs\b|exceeding ['"]?timeoutMs['"]?|Command timeout after \d+ms)\b/i;

/** Which path of a local copy issued a setup command. */
type LocalCopyRole = "source" | "destination";

/** Classify rejected conversion output without retaining any path or output text. */
function nativePathOutputShape(value: string) {
  if (value.startsWith("\uFEFF")) return "leading_bom";
  if (value.startsWith("\u001b")) return "leading_ansi";
  if (/^["'](?:[A-Za-z]:[\\/]|\\\\)/.test(value))
    return "quoted_windows_absolute";
  if (/^[ \t]+(?:[A-Za-z]:[\\/]|\\\\)/.test(value))
    return "whitespace_windows_absolute";
  if (value.startsWith("/")) return "posix_absolute";
  if (/(?:[A-Za-z]:[\\/]|\\\\)/.test(value)) return "embedded_windows_absolute";
  return "relative_or_other";
}

const NATIVE_PATH_STDERR_SCAN_CODE_UNITS = 2048;

type NativePathStderrFamily =
  | "empty"
  | "utility_name_prefix"
  | "runtime_fatal_shape"
  | "shell_command_not_found"
  | "shell_no_such_file"
  | "unknown";

const NATIVE_PATH_SHELL_REPORT =
  /^(?:\/(?:usr\/)?bin\/)?bash(?:\.exe)?: (?:line \d{1,8}: )?\/usr\/bin\/cygpath: (command not found|No such file or directory)$/;

/**
 * Classify returned conversion stderr by a fixed leading text shape only. A
 * shape is not proof of its producer or cause, and no text is retained.
 */
function nativePathStderrFamily(
  stderr: string,
  exitCode: number,
): NativePathStderrFamily {
  if (stderr.length === 0) return "empty";
  const line = stderr
    .slice(0, NATIVE_PATH_STDERR_SCAN_CODE_UNITS)
    .split(/[\r\n]/, 1)[0];
  // MSYS2 cygpath.cc leads its own messages with its program name.
  if (/^cygpath(?:\.exe)?: /.test(line)) return "utility_name_prefix";
  if (exitCode === 127) {
    const shellReport = NATIVE_PATH_SHELL_REPORT.exec(line);
    if (shellReport)
      return shellReport[1] === "command not found"
        ? "shell_command_not_found"
        : "shell_no_such_file";
  }
  // MSYS2/Cygwin api_fatal: "<n> [<thread>] <program> (<pid>) <path>: *** fatal error".
  if (
    /^ {0,16}\d{1,12} \[[A-Za-z0-9_]{1,32}\] /.test(line) &&
    line.includes(": *** fatal error")
  )
    return "runtime_fatal_shape";
  return "unknown";
}

// A startup warning can precede a shell report. Preserve the leading
// family and never treat a truncated line as a complete report.
function nativePathStderrFields(stderr: string, exitCode: number) {
  const family = nativePathStderrFamily(stderr, exitCode);
  if (exitCode !== 127 || family !== "unknown")
    return { stderr_family: family };

  const lines = stderr
    .slice(0, NATIVE_PATH_STDERR_SCAN_CODE_UNITS)
    .split(/\r?\n/);
  if (stderr.length > NATIVE_PATH_STDERR_SCAN_CODE_UNITS) lines.pop();
  const laterReport = lines.some(
    (line, index) => index > 0 && NATIVE_PATH_SHELL_REPORT.test(line),
  );
  return {
    stderr_family: family,
    stderr_127_shape_v1: laterReport ? "later_shell_report" : "other",
  };
}

type NativeReceiverErrorClass =
  | "authorization_invalid"
  | "origin_unavailable_or_denied"
  | "authorization_client_unavailable"
  | "authorization_send_unavailable"
  | "authorization_denied"
  | "authorization_response_invalid"
  | "authorized_ipc_denied"
  | "authorization_message_invalid"
  | "authorized_file_request_invalid"
  | "other";

// Exact public authorization errors from the Desktop native file command
// (packages/desktop/src-tauri/src/lib.rs). Never log the message itself.
const NATIVE_RECEIVER_ERROR_CLASSES: ReadonlyMap<
  string,
  NativeReceiverErrorClass
> = new Map([
  ["Invalid Desktop operation authorization", "authorization_invalid"],
  ["Desktop origin is unavailable", "origin_unavailable_or_denied"],
  [
    "Desktop origin is not allowed for native authorization",
    "origin_unavailable_or_denied",
  ],
  [
    "Desktop authorization client unavailable",
    "authorization_client_unavailable",
  ],
  [
    "Desktop operation authorization unavailable",
    "authorization_send_unavailable",
  ],
  ["Desktop operation was not authorized", "authorization_denied"],
  ["Invalid Desktop authorization response", "authorization_response_invalid"],
]);

// Exact rejections of an authorized_desktop_file_request invocation: Tauri's
// release ACL denial for that command (pinned tauri src/webview/mod.rs), the
// authorization message shape check and the redeemed file request shape checks
// (packages/desktop/src-tauri/src/lib.rs). Classified only when the receiver
// reports that exact invoke boundary, so other adapters' text stays "other".
const AUTHORIZED_NATIVE_RECEIVER_ERROR_CLASSES: ReadonlyMap<
  string,
  NativeReceiverErrorClass
> = new Map([
  [AUTHORIZED_FILE_REQUEST_ACL_DENIAL, "authorized_ipc_denied"],
  ["Invalid Desktop operation", "authorization_message_invalid"],
  ["Desktop operation type is missing", "authorized_file_request_invalid"],
  [
    "Desktop operation type is not allowed here",
    "authorized_file_request_invalid",
  ],
  ["File path is missing", "authorized_file_request_invalid"],
]);

function nativeReceiverErrorClass(
  message: string,
  diagnostic: DesktopFileReceiverDiagnostic | undefined,
): NativeReceiverErrorClass {
  const authorizedInvoke =
    diagnostic?.version === 1 &&
    diagnostic.stage === "native_invoke" &&
    diagnostic.adapter === "authorized_native";
  return (
    NATIVE_RECEIVER_ERROR_CLASSES.get(message) ??
    (authorizedInvoke
      ? AUTHORIZED_NATIVE_RECEIVER_ERROR_CLASSES.get(message)
      : undefined) ??
    "other"
  );
}

/**
 * Version 1 of the last sender step the read-only capability probe entered.
 * Each phase means only that the server began that step. None implies that a
 * request reached the Desktop, that native code ran, or that a step finished.
 * - path_resolution: resolving the probe path (Windows may run a shell lookup).
 * - token: minting the reply-channel token.
 * - reply_subscription: reply client created; waiting for its subscription.
 * - shared_presence / shared_publish: connection-channel presence check and
 *   publish call (Desktop without operation channels).
 * - control_ready ... ready_received: the existing isolated dispatch phases;
 *   "publish" begins before operation authorization.
 * - response_wait: dispatch returned; awaiting the matched native response.
 * - response_received: matched response accepted; ACK and cleanup pending.
 */
type FileProbeSenderPhase =
  | "path_resolution"
  | "token"
  | "reply_subscription"
  | "shared_presence"
  | "shared_publish"
  | IsolatedOperationPhase
  | "response_wait"
  | "response_received";

/**
 * Observation-only probe state. It must never drive request behavior.
 * dispatchEntered: the reply subscription's dispatch handler ran (not delivery).
 * publicationStarted: a request publish was attempted (not delivery/execution).
 * Once frozen at the deadline or settlement, late callbacks cannot rewrite it.
 */
interface FileProbeSenderState {
  phase: FileProbeSenderPhase;
  fileRequestId: string | null;
  dispatchEntered: boolean;
  publicationStarted: boolean;
  startedAt?: number;
  operationReadyStart?: FileProbeElapsed;
  responseWaitStart?: FileProbeElapsed;
  responseWaitTransport?: "operation_channel" | "shared_connection";
  /** Set only by the deadline's own abort, just before cleanup unsubscribes. */
  operationReadySubscription?: ReplySubscriptionState;
  responseWaitSubscription?: ReplySubscriptionState;
  frozen: boolean;
}

type FileProbeElapsed = "lt_1s" | "lt_2s" | "gte_2s";
type ReplySubscriptionState = "subscribed" | "subscribing" | "unsubscribed";

/** This server's local view only; it says nothing about the Desktop receiver. */
function replySubscriptionState(
  subscription: Subscription | undefined,
): ReplySubscriptionState | undefined {
  try {
    const state: unknown = subscription?.state;
    return state === "subscribed" ||
      state === "subscribing" ||
      state === "unsubscribed"
      ? state
      : undefined;
  } catch {
    return undefined;
  }
}

function fileProbeTime(): number | undefined {
  try {
    const now = performance.now();
    return Number.isFinite(now) ? now : undefined;
  } catch {
    return undefined;
  }
}

function fileProbeElapsed(
  startedAt: number | undefined,
): FileProbeElapsed | undefined {
  const now = fileProbeTime();
  if (startedAt === undefined || now === undefined || now < startedAt)
    return undefined;
  const elapsed = now - startedAt;
  return elapsed < 1000 ? "lt_1s" : elapsed < 2000 ? "lt_2s" : "gte_2s";
}

function noteFileProbe(
  probe: FileProbeSenderState | undefined,
  update: Partial<Omit<FileProbeSenderState, "frozen">>,
): void {
  if (!probe || probe.frozen) return;
  // How much of the shared three-second deadline elapsed before the sender
  // began this wait? This says nothing about native receipt or execution.
  if (update.phase === "operation_ready")
    probe.operationReadyStart = fileProbeElapsed(probe.startedAt);
  if (update.responseWaitTransport === "operation_channel")
    probe.responseWaitStart = fileProbeElapsed(probe.startedAt);
  Object.assign(probe, update);
}

type HttpClient = "curl" | "wget" | "powershell";

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const getPathBasename = (path: string): string | undefined => {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1];
};

const redactTransferDetails = (
  value: string,
  url: string,
  paths: string[],
): string => {
  let redacted = value;
  const urlVariants = [url];
  let urlPathname: string | undefined;
  try {
    const parsed = new URL(url);
    urlVariants.push(`${parsed.origin}${parsed.pathname}`);
    if (parsed.pathname && parsed.pathname !== "/") {
      urlPathname = parsed.pathname;
      urlVariants.push(parsed.pathname);
    }
  } catch {
    urlVariants.push(url.split("?")[0]);
  }
  for (const urlVariant of new Set(
    urlVariants.sort((left, right) => right.length - left.length),
  )) {
    redacted = redacted.split(urlVariant).join("[redacted-url]");
  }
  const pathVariants = paths.flatMap((path) => [path, getPathBasename(path)]);
  for (const path of new Set(
    pathVariants
      .filter((value): value is string => Boolean(value))
      .sort((left, right) => right.length - left.length),
  )) {
    redacted = redacted.split(path).join("[redacted-destination-path]");
  }
  const sourceBasename = urlPathname ? getPathBasename(urlPathname) : undefined;
  if (sourceBasename) {
    redacted = redacted.split(sourceBasename).join("[redacted-url]");
  }
  return redacted;
};

// A published operation whose outcome is unknown may still run on the host:
// sending it again could duplicate it, so it is never retried.
const isTransientCommandTimeoutError = (error: unknown): boolean =>
  !hasUnknownExecutionOutcome(error) &&
  TRANSIENT_COMMAND_TIMEOUT_ERROR_PATTERN.test(getErrorMessage(error));

/**
 * A command's own relay socket closed before it connected, so the command was
 * never published. Decided only from this receiver's typed rejection and the
 * closed snapshot it bound to that rejection; never from error text. Any
 * connection, subscription, publication or message, a connection-limit
 * predicate or missing evidence leaves the original failure terminal.
 */
const isPreconnectTransportClosure = (error: unknown): boolean => {
  if (
    !(error instanceof LocalCommandDispatchError) ||
    error.dispatched !== false ||
    error.retryable !== true
  )
    return false;
  const receiver = getAttachmentDownloadFailureContext(error);
  return (
    receiver?.attachment_command_receiver_version === 1 &&
    receiver.attachment_command_receiver_reason === "client_error" &&
    receiver.attachment_command_receiver_connected_observed === false &&
    receiver.attachment_command_receiver_subscribed_observed === false &&
    receiver.attachment_command_receiver_publication_started === false &&
    receiver.attachment_command_receiver_publish_completed === false &&
    receiver.attachment_command_receiver_first_message_observed === false &&
    receiver.attachment_command_receiver_client_error_version === 1 &&
    receiver.attachment_command_receiver_client_error_type === "transport" &&
    receiver.attachment_command_receiver_client_error_code ===
      errorCodes.transportClosed &&
    receiver.attachment_command_receiver_client_error_connection_limit_predicate ===
      false
  );
};

/**
 * A waiting copy's own error for a shell detection another copy issued. Callers
 * annotate errors by identity, so none is shared. Everything that decides
 * retries, reporting or the stop guard is carried over; causes become text.
 */
function ownShellDetectionError(error: unknown): unknown {
  if (error instanceof AttachmentLocalCopySetupDeadlineError)
    return new AttachmentLocalCopySetupDeadlineError();
  if (error instanceof AttachmentCommandCleanupError)
    return new AttachmentCommandCleanupError(
      ownShellDetectionError(error.cause),
    );
  if (!(error instanceof Error)) return error;
  let own: Error;
  if (error instanceof PersistenceError)
    own = new PersistenceError(
      error.message,
      error.persistenceCategory,
      error.exitCode,
    );
  else if (error instanceof LocalCommandDispatchError)
    own = new LocalCommandDispatchError(
      error.message,
      error.dispatched,
      error.retryable,
      hasUnknownExecutionOutcome(error),
    );
  else if (error instanceof LocalCommandRelayUnsubscribedError)
    own = new LocalCommandRelayUnsubscribedError(error.connectionId);
  else {
    own = new Error(error.message);
    own.name = error.name;
  }
  if (isDesktopStopUnconfirmed(error)) markDesktopStopUnconfirmed(own);
  return copyAttachmentDownloadFailureContext(error, own);
}

/** The content-free cause of a receiver that ended without a terminal. */
function unreconciledCause(
  reason: ReceiverCleanupReason,
): LocalUnreconciledCause {
  switch (reason) {
    case "unreconciled":
      return "host_returned_unretained";
    case "deadline":
      return "receiver_deadline";
    case "output_unavailable":
      return "output_unavailable";
    case "cancel_failed":
      return "cancel_unconfirmed";
    default:
      return "receiver_failed";
  }
}

export const serializePromptText = (value: string): string =>
  JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

export function parseSandboxMessage(
  data: unknown,
): CommandResponseMessage | null {
  if (typeof data !== "object" || data === null) {
    console.warn("Invalid sandbox message: not an object", data);
    return null;
  }

  const msg = data as Record<string, unknown>;

  if (typeof msg.type === "string" && IGNORED_MESSAGE_TYPES.has(msg.type)) {
    return null;
  }

  if (typeof msg.type !== "string" || !VALID_MESSAGE_TYPES.has(msg.type)) {
    console.warn("Invalid sandbox message: unknown type", msg.type);
    return null;
  }

  if (typeof msg.commandId !== "string") {
    console.warn("Invalid sandbox message: commandId is not a string", msg);
    return null;
  }

  if (
    msg.sequence !== undefined &&
    (typeof msg.sequence !== "number" ||
      !Number.isSafeInteger(msg.sequence) ||
      msg.sequence < 0)
  ) {
    console.warn(
      "Invalid sandbox message: sequence is not a non-negative integer",
      { commandId: msg.commandId, sequence: msg.sequence },
    );
    return null;
  }

  if (
    msg.outputProtocol !== undefined &&
    (msg.outputProtocol !== "ack-v1" || msg.sequence === undefined)
  )
    return null;

  switch (msg.type) {
    case "exit":
      if (typeof msg.exitCode !== "number") {
        console.warn("Invalid exit message: missing exitCode", msg);
        return null;
      }
      break;
    case "stdout":
    case "stderr":
      if (typeof msg.data !== "string") {
        console.warn(`Invalid ${msg.type} message: missing data`, msg);
        return null;
      }
      break;
    case "command_output_unavailable":
    case "error":
      if (typeof msg.message !== "string") {
        console.warn("Invalid error message: missing message field", msg);
        return null;
      }
      break;
    case "command":
      if (typeof msg.command !== "string") {
        console.warn("Invalid command message: missing command", msg);
        return null;
      }
      break;
    case "command_cancel":
      break;
    case "command_cancel_result":
      if (typeof msg.canceled !== "boolean") {
        console.warn(
          "Invalid command_cancel_result message: missing canceled",
          msg,
        );
        return null;
      }
      break;
  }

  return data as CommandResponseMessage;
}

const VALID_FILE_RESPONSE_TYPES = new Set([
  "file_ok",
  "file_error",
  "file_stat_result",
  "file_read_result",
  "file_list_result",
]);

function parseFileResponseMessage(data: unknown): FileResponseMessage | null {
  if (typeof data !== "object" || data === null) return null;

  const msg = data as Record<string, unknown>;
  if (
    typeof msg.type !== "string" ||
    !VALID_FILE_RESPONSE_TYPES.has(msg.type)
  ) {
    return null;
  }
  if (typeof msg.requestId !== "string") return null;

  switch (msg.type) {
    case "file_error":
      return typeof msg.message === "string"
        ? (data as FileResponseMessage)
        : null;
    case "file_stat_result":
      return (msg.kind === "file" ||
        msg.kind === "missing" ||
        msg.kind === "not_file") &&
        typeof msg.path === "string"
        ? (data as FileResponseMessage)
        : null;
    case "file_read_result":
      return typeof msg.path === "string" &&
        typeof msg.sizeBytes === "number" &&
        typeof msg.totalLines === "number"
        ? (data as FileResponseMessage)
        : null;
    case "file_list_result":
      return Array.isArray(msg.entries) ? (data as FileResponseMessage) : null;
    case "file_ok":
      return data as FileResponseMessage;
    default:
      return null;
  }
}

/** Server-internal caller of a command; never published to the host. */
export type DesktopCommandOrigin =
  "terminal_tool" | "file_tool_helper" | "sandbox_setup";

/** Fixed labels only: compares the marker, never reads or stringifies it. */
function desktopCommandOriginLabel(
  origin: unknown,
): DesktopCommandOrigin | "unattributed" {
  return origin === "terminal_tool" ||
    origin === "file_tool_helper" ||
    origin === "sandbox_setup"
    ? origin
    : "unattributed";
}

function desktopErrorOriginEvent(message: string, cancelRequested: boolean) {
  if (message === STOP_UNCONFIRMED_MESSAGE)
    return "desktop_stop_unconfirmed_origin";
  // Cancellation still wins settlement. Only the stop refusal is evidence
  // about subsequent calls on this sandbox.
  if (cancelRequested) return;
  if (
    NATIVE_RECEIVER_ERROR_CLASSES.get(message) ===
    "authorization_send_unavailable"
  )
    return "desktop_authorization_error_origin";
  if (classifyNativeTerminalError(message) === "native_command_timeout")
    return "desktop_command_timeout_origin";
}

/** Worker-only markers for calls to toNativePath. Never sent to the host. */
const PATH_CONVERSION_SOURCES = {
  path_conversion_file_relay_probe: "file_relay_probe",
  path_conversion_file_request_path: "file_request_path",
  path_conversion_file_write_root: "file_write_root",
  path_conversion_copy_source: "copy_source",
  path_conversion_copy_destination: "copy_destination",
  path_conversion_shell_path: "shell_path",
  path_conversion_transfer_script: "transfer_script",
} as const;

/** Worker-only markers for a Desktop file request's own path, by operation. */
const FILE_REQUEST_PATH_TYPES = {
  path_conversion_file_stat_request_path: "file_stat",
  path_conversion_file_read_request_path: "file_read",
  path_conversion_file_write_request_path: "file_write",
  path_conversion_file_append_request_path: "file_append",
  path_conversion_file_remove_request_path: "file_remove",
  path_conversion_file_list_request_path: "file_list",
} as const satisfies Record<string, FileRequestInput["type"]>;

type DesktopPathConversionProbe =
  keyof typeof PATH_CONVERSION_SOURCES | keyof typeof FILE_REQUEST_PATH_TYPES;

// Lexical hints for the Windows /tmp fallback in getSandboxArtifactDirectory.
// Neither proof of the caller nor a filesystem or authorization decision.
function desktopArtifactPath(path: string) {
  if (
    path === "/tmp/terminal_execution_records" ||
    path.startsWith("/tmp/terminal_execution_records/")
  )
    return "execution_records";
  if (
    path === "/tmp/terminal_full_output" ||
    path.startsWith("/tmp/terminal_full_output/")
  )
    return "full_output";
  if (
    path === "/tmp/agent-transcripts" ||
    path.startsWith("/tmp/agent-transcripts/")
  )
    return "agent_transcripts";
  return "other";
}

/** A diagnostic must not evaluate an accessor before path resolution. */
function fileRequestPathProbe(
  input: FileRequestInput,
): DesktopPathConversionProbe {
  try {
    const type: unknown = Object.getOwnPropertyDescriptor(input, "type")?.value;
    switch (type) {
      case "file_stat":
      case "file_read":
      case "file_write":
      case "file_append":
      case "file_remove":
      case "file_list":
        return `path_conversion_${type}_request_path`;
    }
  } catch {
    // Preserve the original conversion if the descriptor cannot be inspected.
  }
  return "path_conversion_file_request_path";
}

// The operation that needed a shell, before any path conversion could run.
// These labels are not part of the per-probe sampling key.
const SHELL_CALLERS = {
  ...PATH_CONVERSION_SOURCES,
  ...FILE_REQUEST_PATH_TYPES,
  shell_context: "shell_context",
  http_client: "http_client",
  powershell: "powershell",
  direct: "direct",
} as const;

// Keep the path local to toNativePath. The shell probe can fail before
// cygpath runs, so carry only the same lexical hint as the conversion guard.
const WRITE_SHELL_ARTIFACTS = {
  write_execution_records: "execution_records",
  write_full_output: "full_output",
  write_agent_transcripts: "agent_transcripts",
  write_other: "other",
} as const;

export type DesktopShellCaller =
  keyof typeof SHELL_CALLERS | keyof typeof WRITE_SHELL_ARTIFACTS;

function desktopShellCallerFields(caller: unknown) {
  if (typeof caller !== "string") return;
  if (Object.hasOwn(WRITE_SHELL_ARTIFACTS, caller)) {
    return {
      desktop_shell_caller_v1: "file_write",
      desktop_artifact_path_v1:
        WRITE_SHELL_ARTIFACTS[caller as keyof typeof WRITE_SHELL_ARTIFACTS],
    };
  }
  if (Object.hasOwn(SHELL_CALLERS, caller)) {
    return {
      desktop_shell_caller_v1:
        SHELL_CALLERS[caller as keyof typeof SHELL_CALLERS],
    };
  }
}

export type DesktopSetupProbe =
  | DesktopPathConversionProbe
  | "shell_detection"
  | "path_conversion"
  | "powershell_detection"
  | "curl_capabilities"
  | "curl_detection"
  | "wget_detection"
  | "wget_version";

/** Only fixed labels. Never coerce an unrecognized marker or inspect the command. */
function desktopSetupProbeFields(probe: unknown) {
  if (
    typeof probe === "string" &&
    Object.hasOwn(PATH_CONVERSION_SOURCES, probe)
  ) {
    return {
      desktop_setup_probe_v1: "path_conversion",
      desktop_path_conversion_source_v1:
        PATH_CONVERSION_SOURCES[probe as keyof typeof PATH_CONVERSION_SOURCES],
    };
  }
  if (
    typeof probe === "string" &&
    Object.hasOwn(FILE_REQUEST_PATH_TYPES, probe)
  ) {
    return {
      desktop_setup_probe_v1: "path_conversion",
      desktop_path_conversion_source_v1: "file_request_path",
      desktop_file_request_type_v1:
        FILE_REQUEST_PATH_TYPES[probe as keyof typeof FILE_REQUEST_PATH_TYPES],
    };
  }
  return {
    desktop_setup_probe_v1:
      probe === "shell_detection" ||
      probe === "path_conversion" ||
      probe === "powershell_detection" ||
      probe === "curl_capabilities" ||
      probe === "curl_detection" ||
      probe === "wget_detection" ||
      probe === "wget_version"
        ? probe
        : undefined,
  };
}

// A returning host can only report retention for commands it was asked
// about. Join to native settlements without adding IDs to the rejection.
function reportUnreconciledSetup(
  runId: string | undefined,
  commandId: string,
  setupProbe: DesktopSetupProbe | undefined,
  namedInChallenge: boolean | undefined,
) {
  try {
    if (
      typeof namedInChallenge !== "boolean" ||
      typeof runId !== "string" ||
      !/^run_[a-z0-9]{20,40}$/.test(runId)
    )
      return;
    const probe = desktopSetupProbeFields(setupProbe);
    if (!probe.desktop_setup_probe_v1) return;
    phLogger.info("desktop_setup_unreconciled", {
      diagnostic_version: 1,
      trigger_run_id: runId,
      command_sha256: createHash("sha256").update(commandId).digest("hex"),
      ...probe,
      named_in_challenge: namedInChallenge,
    });
  } catch {
    // Diagnostics must not interrupt reconciliation of other commands.
  }
}

/** Fixed labels only; never the arbitrary status itself. */
export type DeliveredExitCategory =
  "exit_1" | "exit_2" | "exit_126" | "exit_127" | "other_nonzero";

/** The upload command branch `uploadToUrl` built, named from its own
 * selection only: platform, detected shell and HTTP client. */
export type DesktopUploadExitRoute =
  | "posix_curl"
  | "windows_bash_curl"
  | "windows_cmd_curl"
  | "wget"
  | "powershell";

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  pid?: number;
}

type DistributiveOmit<T, K extends keyof any> = T extends unknown
  ? Omit<T, K>
  : never;
export type FileRequestInput = DistributiveOmit<
  FileRequestMessage,
  "requestId" | "targetConnectionId"
>;

const FILE_CHANGE_REQUESTS = new Set<FileRequestInput["type"]>([
  "file_write",
  "file_append",
  "file_remove",
]);

export interface CentrifugoConfig {
  wsUrl: string;
  tokenSecret: string;
}

/** A published operation this run continued past with an unknown outcome. */
export type UnknownDesktopOperation = Readonly<{
  operationId: string;
  kind: LocalOperationKind;
  cause: LocalUnreconciledCause;
}>;

/** The owner's handle on one published operation's registry entry. */
export interface PublishedOperationRegistration {
  /** Settled with a known outcome: nothing remains to reconcile. */
  release(): void;
  /**
   * Its outcome is unknown and it may still run. It stays recorded for the
   * run, is never reconciled or published again, and the gate is told so a
   * later dispatch first needs a fresh proof of the same session. Pass
   * `reconciled` only when the observer itself settled it during a proof it
   * accepted, which needs no further report. Idempotent.
   */
  markUnknown(cause: LocalUnreconciledCause, reconciled?: boolean): void;
}

/** Output could not be recovered after the same Desktop session returned. */
export const DESKTOP_OUTPUT_UNRECONCILED_MESSAGE =
  "The connection to this computer was interrupted and its output could not be recovered after it reconnected";

/**
 * Centrifugo-based sandbox that implements E2B-compatible interface.
 * Uses Centrifugo pub/sub for real-time command streaming.
 */
export class CentrifugoSandbox extends EventEmitter {
  readonly sandboxKind = "centrifugo" as const;
  private activeClients: Centrifuge[] = [];
  private nativeFileRelayConfirmed = false;
  private nativeFileRelayConfirmation?: Promise<void>;
  private readonly commandReceipts = new WeakMap<
    CommandResult,
    {
      commandId: string;
      acknowledgedOutput: boolean;
      terminalAckPublished: boolean;
      lastReceivedSequence: number;
      /** The received frame type that settled this result. */
      terminal: AttachmentCommandTerminal;
      /** A Desktop receiver's own error frame carried the exact native
       * stop-unconfirmed message. Never set from output or other hosts. */
      desktopStopUnconfirmed?: true;
      desktopNativeCommandTimedOut?: true;
      retryOfNativeTimeout?: string;
      /** Closed hint from this Desktop probe's error frame only, never stderr. */
      desktopShellSpawnHint?: DesktopInvocationSpawnOsCodeHint | null;
    }
  >();
  private readonly reportedPathRetries = new Set<
    "resolved" | "timed_out" | "rejected"
  >();
  private readonly reportedNativePathFailures =
    new Set<NativePathResolutionFailure>();
  // Per sandbox, keyed by event and fixed caller and probe labels.
  private readonly desktopErrorOriginCounts = new Map<string, number>();
  // Diagnostic history only. This never controls admission or retries.
  private observedDesktopStopRefusal = false;
  /** The owning run's live host readiness, checked before each publication. */
  private dispatchGate?: DesktopDispatchGate;
  /** Commands whose execution publication began and that have not settled. */
  private readonly publishedCommands = new Map<
    string,
    PublishedDesktopCommand
  >();
  /** Published operations with an unknown outcome; never forgotten or resent. */
  private readonly unknownOperations = new Map<
    string,
    UnknownDesktopOperation
  >();

  constructor(
    private userId: string,
    private connectionInfo: ConnectionInfo,
    private config: CentrifugoConfig,
    private workingDirectory?: string,
    private triggerRunId?: string,
    private chatId?: string,
  ) {
    super();
  }

  getConnectionId(): string {
    return this.connectionInfo.connectionId;
  }

  getConnectionName(): string {
    return this.connectionInfo.name;
  }

  /** Returns the immutable identity metadata used to bind recovery to this host. */
  getConnectionInfo(): Readonly<ConnectionInfo> {
    return {
      ...this.connectionInfo,
      ...(this.connectionInfo.osInfo
        ? { osInfo: { ...this.connectionInfo.osInfo } }
        : {}),
      ...(this.connectionInfo.capabilities
        ? { capabilities: { ...this.connectionInfo.capabilities } }
        : {}),
    };
  }

  getWorkingDirectory(): string | undefined {
    return this.workingDirectory;
  }

  /**
   * Admit new command and file publications only while the owning run's
   * selected host is verified. Undefined restores ungated dispatch.
   */
  setDispatchGate(gate: DesktopDispatchGate | undefined): void {
    this.dispatchGate = gate;
  }

  /** The owning run's readiness, for transports that publish on their own. */
  getDispatchGate(): DesktopDispatchGate | undefined {
    return this.dispatchGate;
  }

  /** In-flight commands to reconcile after the selected host returns. */
  getPublishedCommands(): PublishedDesktopCommand[] {
    return [...this.publishedCommands.values()];
  }

  /** Operations this run continued past with an unknown outcome. */
  getUnknownOperations(): UnknownDesktopOperation[] {
    return [...this.unknownOperations.values()];
  }

  /**
   * Record an operation whose execution publication began, until it settles.
   * One without replayable output reports outputComplete() false, so a host
   * return while it is active settles it as an unknown outcome.
   */
  registerPublishedOperation(
    operation: PublishedDesktopCommand,
  ): PublishedOperationRegistration {
    const { commandId, kind } = operation;
    // The gate that admitted this publication is the one told of its outcome.
    const gate = this.dispatchGate;
    this.publishedCommands.set(commandId, operation);
    const take = () => {
      if (this.publishedCommands.get(commandId) !== operation) return false;
      this.publishedCommands.delete(commandId);
      return true;
    };
    return {
      release: () => void take(),
      markUnknown: (cause, reconciled = false) => {
        if (!take()) return;
        this.unknownOperations.set(
          commandId,
          Object.freeze({ operationId: commandId, kind, cause }),
        );
        if (!reconciled)
          gate?.reportUncertainExecution?.({ cause, operation: kind });
      },
    };
  }

  /** Track an externally created Centrifugo client so sandbox.close() tears it down. */
  registerActiveClient(client: Centrifuge): () => void {
    if (!this.activeClients.includes(client)) {
      this.activeClients.push(client);
    }
    return () => {
      const idx = this.activeClients.indexOf(client);
      if (idx !== -1) {
        this.activeClients.splice(idx, 1);
      }
    };
  }

  supportsPty(): boolean {
    return this.connectionInfo.capabilities?.pty !== false;
  }

  supportsNativeFileRelay(): boolean {
    return (
      this.connectionInfo.isDesktop === true &&
      (this.connectionInfo.capabilities?.files === true ||
        this.nativeFileRelayConfirmed)
    );
  }

  /** Call once before exposing this sandbox: artifact paths must not flip mid-run. */
  confirmNativeFileRelay(): Promise<void> {
    if (
      this.connectionInfo.isDesktop !== true ||
      this.connectionInfo.capabilities?.files === true
    )
      return Promise.resolve();
    return (this.nativeFileRelayConfirmation ??= this.probeNativeFileRelay());
  }

  private async probeNativeFileRelay(): Promise<void> {
    // A slow startup probe can leave a working Desktop registered as files=false.
    // Confirm on that same connection before choosing artifact paths/transport.
    // Do not grant commandStdin or bypass Local's private-storage preparation.
    const controller = new AbortController();
    // Dispatch begins with path resolution; the deadline covers every phase.
    const sender: FileProbeSenderState = {
      startedAt: fileProbeTime(),
      phase: "path_resolution",
      fileRequestId: null,
      dispatchEntered: false,
      publicationStarted: false,
      frozen: false,
    };
    const deadline = setTimeout(() => {
      sender.frozen = true;
      controller.abort();
    }, 3000);
    let failure: ReturnType<typeof getLocalFileRequestFailure> | undefined;
    let fileFailure: DesktopFileFailure | undefined;
    let receiverErrorClass: NativeReceiverErrorClass | undefined;
    let receiverDiagnostic: DesktopFileReceiverDiagnostic | undefined;
    try {
      await this.dispatchFileRequest<FileStatResultMessage>(
        { type: "file_stat", path: "." },
        new Set(["file_stat_result"]),
        3000,
        controller.signal,
        undefined,
        sender,
      );
      this.nativeFileRelayConfirmed = true;
    } catch (error) {
      // A matched same-request file_error is final at receipt, even when its
      // bounded ACK wait outlasts the deadline; only that receipt keeps its
      // class. Anything else after the deadline remains a timeout.
      const matchedReceipt =
        error instanceof LocalFileRequestError &&
        error.failure === "native_error";
      failure =
        controller.signal.aborted && !matchedReceipt
          ? "timeout"
          : getLocalFileRequestFailure(error);
      fileFailure =
        error instanceof LocalFileRequestError ? error.fileFailure : undefined;
      // Only the matched file_error's own text; unrecognized text stays "other".
      if (
        failure === "native_error" &&
        fileFailure === "unknown" &&
        error instanceof LocalFileRequestError
      )
        receiverErrorClass = nativeReceiverErrorClass(
          error.message,
          error.receiverDiagnostic,
        );
      // Observation only: the receiver's last attempted boundary and adapter.
      if (failure === "native_error" && error instanceof LocalFileRequestError)
        receiverDiagnostic = error.receiverDiagnostic;
    } finally {
      clearTimeout(deadline);
      sender.frozen = true;
    }
    // Only beside the exact authorized ACL denial: whether the receiver's
    // own timed-out version IPC settled within its bounded window.
    const receiverLateLookup =
      receiverErrorClass === "authorized_ipc_denied"
        ? receiverDiagnostic?.nativeVersionLateLookup
        : undefined;
    // Only beside the matched filesystem file_error: the closed class of the
    // authorized native stat's own metadata error.
    const receiverStatErrorKind =
      failure === "native_error" && fileFailure === "filesystem"
        ? receiverDiagnostic?.nativeStatErrorKind
        : undefined;
    console.info(
      JSON.stringify({
        event: "desktop_file_capability_probe",
        service: this.getRelayTrafficSource(),
        request_id: this.triggerRunId,
        connection_id: this.connectionInfo.connectionId,
        outcome: this.nativeFileRelayConfirmed ? "recovered" : "unavailable",
        failure,
        file_failure: fileFailure,
        receiver_error_class: receiverErrorClass,
        receiver_stage_version: receiverDiagnostic?.version,
        receiver_stage: receiverDiagnostic?.stage,
        receiver_adapter: receiverDiagnostic?.adapter,
        receiver_native_version_lookup: receiverDiagnostic?.nativeVersionLookup,
        receiver_native_version_late_lookup: receiverLateLookup,
        receiver_native_stat_error_kind: receiverStatErrorKind,
        // Overall-deadline failures only: where the sender was when it expired.
        ...(failure === "timeout" && {
          sender_phase_version: 1,
          sender_phase: sender.phase,
          sender_file_request_id: sender.fileRequestId,
          sender_dispatch_entered: sender.dispatchEntered,
          sender_publication_started: sender.publicationStarted,
        }),
      }),
    );
    if (!this.nativeFileRelayConfirmed) {
      // Correlate the closed failure taxonomy with the Agent run in PostHog.
      // The existing Agent log flush handles delivery.
      const runId = this.triggerRunId;
      if (typeof runId === "string" && /^run_[a-z0-9]{20,40}$/.test(runId)) {
        try {
          emitPostHogLog({
            level: "warn",
            event: "desktop_file_capability_probe",
            body: "desktop_file_capability_probe",
            attributes: {
              probe_mirror_version: 1,
              trigger_run_id: runId,
              outcome: "unavailable",
              failure,
              file_failure: fileFailure,
              receiver_error_class: receiverErrorClass,
              receiver_stage_version: receiverDiagnostic?.version,
              receiver_stage: receiverDiagnostic?.stage,
              receiver_adapter: receiverDiagnostic?.adapter,
              receiver_native_version_lookup:
                receiverDiagnostic?.nativeVersionLookup,
              receiver_native_version_late_lookup: receiverLateLookup,
              receiver_native_stat_error_kind: receiverStatErrorKind,
              ...(failure === "timeout" && {
                sender_phase_version: 1,
                sender_phase: sender.phase,
                sender_dispatch_entered: sender.dispatchEntered,
                sender_publication_started: sender.publicationStarted,
                ...(sender.phase === "response_wait" &&
                  sender.responseWaitTransport && {
                    sender_response_wait_transport:
                      sender.responseWaitTransport,
                    ...(sender.responseWaitStart && {
                      sender_response_wait_start_v1: sender.responseWaitStart,
                    }),
                    ...(sender.responseWaitSubscription && {
                      sender_response_wait_subscription_v1:
                        sender.responseWaitSubscription,
                    }),
                  }),
                // Sender budget used before this wait, and its own reply
                // subscription at expiry. Neither proves native receipt.
                ...(sender.phase === "operation_ready" && {
                  ...(sender.operationReadyStart && {
                    sender_operation_ready_start_v1: sender.operationReadyStart,
                  }),
                  ...(sender.operationReadySubscription && {
                    sender_operation_ready_subscription_v1:
                      sender.operationReadySubscription,
                  }),
                }),
                // The sender did not see readiness. The request UUID digest
                // lets operators join this to an exact receiver receipt.
                ...(sender.phase === "operation_ready" &&
                  sender.dispatchEntered &&
                  sender.publicationStarted &&
                  typeof sender.fileRequestId === "string" &&
                  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
                    sender.fileRequestId,
                  ) && {
                    sender_file_request_sha256: createHash("sha256")
                      .update(sender.fileRequestId)
                      .digest("hex"),
                  }),
              }),
            },
          });
        } catch {
          // Best-effort telemetry cannot replace the unavailable-bridge error.
        }
      }
      throw new DesktopFileBridgeError(
        fileFailure ?? "unknown",
        desktopFileUnavailableMessage(fileFailure ?? "unknown"),
      );
    }
  }

  supportsOperationChannels(): boolean {
    return this.connectionInfo.capabilities?.operationChannels === true;
  }

  /**
   * The host keeps a command's output until this receiver acknowledges it,
   * so a relay drop replays output instead of losing it. Only on the
   * command's own channel, and only for a host that can prove its session.
   */
  private retainsCommandOutput(): boolean {
    return (
      this.supportsOperationChannels() &&
      hostRecoversSession(this.connectionInfo)
    );
  }

  /** Selected connection mode for diagnostics, not the physical host OS. */
  private receiverMode(): NativePathReceiverMode {
    return `${this.connectionInfo.isDesktop === true ? "desktop" : this.connectionInfo.isDesktop === false ? "local" : "unknown"}_${this.supportsOperationChannels() ? "isolated" : "shared"}`;
  }

  supportsCommandStdin(): boolean {
    return this.connectionInfo.capabilities?.commandStdin === true;
  }

  /** Native write/append support may be available without the full file API. */
  protected supportsNativeFileMutations(): boolean {
    if (
      this.connectionInfo.isDesktop === true &&
      this.connectionInfo.capabilities?.files === false &&
      !this.nativeFileRelayConfirmed &&
      this.workingDirectory
    ) {
      // The native adapter enforces allowedRoot, including symlinks. Do not
      // downgrade project-scoped mutations to an unscoped shell write.
      throw new Error(
        "Desktop project file writes require the native file bridge. Reconnect the Desktop app and retry after it is ready.",
      );
    }
    return this.supportsNativeFileRelay();
  }

  getUserId(): string {
    return this.userId;
  }

  getRelayTrafficSource(): "agent-long" | "chat-handler" {
    return this.triggerRunId ? "agent-long" : "chat-handler";
  }

  getWsUrl(): string {
    return this.config.wsUrl;
  }

  /**
   * Mint a short-lived Centrifugo JWT for this sandbox's user. Keeps the
   * signing secret encapsulated — callers never see `tokenSecret`.
   */
  async issueToken(ttlSeconds: number): Promise<string> {
    return generateCentrifugoToken(this.userId, ttlSeconds);
  }

  /**
   * Get sandbox context for AI based on mode
   */
  getSandboxContext(): string | null {
    const { capabilities, osInfo } = this.connectionInfo;

    if (osInfo) {
      const { platform: reportedPlatform, arch, release, hostname } = osInfo;
      const platform = normalizeSandboxPlatform(reportedPlatform);
      const platformName = getPlatformDisplayName(platform);

      const shellInfo =
        platform === "win32"
          ? WINDOWS_COMMAND_SHELL_GUIDANCE
          : this.connectionInfo.isDesktop
            ? 'Desktop commands use the host\'s configured login shell with -lc, which may be zsh, bash, or sh. Do not assume Bash. Confirm the shell and home directory with `printf \'%s\\n\' "$SHELL" "$HOME"` before using shell-specific syntax or choosing an absolute workspace path.'
            : `Commands are invoked via /bin/bash -c.`;
      const agentBrowserProbe =
        platform === "win32"
          ? "where agent-browser && agent-browser --version"
          : "command -v agent-browser && agent-browser --version";
      const projectContext = this.workingDirectory
        ? `\nActive project folder: ${serializePromptText(this.workingDirectory)}\nRun commands from this folder by default and resolve relative file paths from it.`
        : "";
      return `You are executing commands on ${platformName} ${release} (${arch}) in DANGEROUS MODE.
${shellInfo}
Commands run directly on the host OS "${hostname}" without Docker isolation. Be careful with:
- File system operations (no sandbox protection)
- Network operations (direct access to host network)
- Process management (can affect host system)${projectContext}

Quote URLs and paths, especially URLs containing ?, &, or brackets; zsh treats unquoted patterns as globs. Do not assume /root or /home/user exists on this host. Check command availability before use; if rg is missing, use grep or find. A successful final pipeline command does not prove earlier commands succeeded: inspect stderr and use explicit status checks or pipefail when supported. Other than the browser setup described below, do not install host tools without the user's request.

Browser automation is host-dependent on this connection. Chromium and agent-browser are preinstalled only in the Cloud sandbox. If browser automation is needed, first check with \`${agentBrowserProbe}\`.
${CONNECTED_AGENT_BROWSER_GUIDANCE}${capabilities?.pty === false ? "\n\nInteractive PTY sessions are not available on this connection. Use non-interactive terminal commands only." : ""}`;
    }

    return `You are connected to a computer in DANGEROUS MODE. Commands run directly on the host without Docker isolation. OS information is unavailable; inspect the host before choosing shell-specific commands.
${CONNECTED_AGENT_BROWSER_GUIDANCE}`;
  }

  /**
   * Get OS context for AI when in dangerous mode (alias for backwards compatibility)
   */
  getOsContext(): string | null {
    return this.getSandboxContext();
  }

  protected async runFileRequest<T extends FileResponseMessage>(
    input: FileRequestInput,
    expectedTypes: Set<string>,
    timeoutMs = 30000,
    signal?: AbortSignal,
    nativePaths?: Map<string, string>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!this.supportsNativeFileRelay()) {
      throw new LocalFileRequestError(
        "unavailable",
        "Native desktop file relay is not available.",
      );
    }

    return this.dispatchFileRequest<T>(
      input,
      expectedTypes,
      timeoutMs,
      signal,
      nativePaths,
    );
  }

  // Only the read-only acquisition probe may enter here without an advertised
  // capability. All public file operations still pass through runFileRequest.
  private async dispatchFileRequest<T extends FileResponseMessage>(
    input: FileRequestInput,
    expectedTypes: Set<string>,
    timeoutMs: number,
    signal?: AbortSignal,
    nativePaths?: Map<string, string>,
    probe?: FileProbeSenderState,
  ): Promise<T> {
    signal?.throwIfAborted();
    // Resolve before subscribing so a failed/cancelled shell lookup cannot
    // leave a pending native mutation or an unhandled subscription callback.
    const nativePath = await this.toNativePath(
      this.resolveWorkingPath(input.path),
      probe ? "path_conversion_file_relay_probe" : fileRequestPathProbe(input),
      signal,
      nativePaths,
    );
    const allowedRoot =
      this.workingDirectory &&
      (input.type === "file_write" || input.type === "file_append")
        ? await this.toNativePath(
            this.workingDirectory,
            "path_conversion_file_write_root",
            signal,
            nativePaths,
          )
        : undefined;
    signal?.throwIfAborted();
    const requestId = crypto.randomUUID();
    noteFileProbe(probe, { phase: "token", fileRequestId: requestId });
    const isolated = this.supportsOperationChannels();
    const channel = isolated
      ? sandboxOperationChannel(
          this.userId,
          this.connectionInfo.connectionId,
          "file",
          requestId,
        )
      : sandboxConnectionChannel(this.userId, this.connectionInfo.connectionId);
    const tokenExpSeconds = Math.ceil(timeoutMs / 1000) + 30;
    const token = await generateCentrifugoToken(this.userId, tokenExpSeconds);
    signal?.throwIfAborted();
    noteFileProbe(probe, { phase: "reply_subscription" });
    const client = new Centrifuge(this.config.wsUrl, { token });
    this.activeClients.push(client);

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timeoutId: NodeJS.Timeout | undefined;
      let subscription: Subscription | undefined;
      let requestDispatchStarted = false;
      let requestPublicationStarted = false;
      let uncertainReadiness = false;
      // Observation only, read if the deadline expires on a published change.
      let dispatchWait: LocalFileDispatchWait = "dispatch_pending";
      let publishUncertainty: LocalFilePublishUncertainty | undefined;
      let publishHttpStatus: number | undefined;
      let receivedPayloadBytesEstimate = 0;
      let unmatchedPayloadBytesEstimate = 0;
      let trafficMetricRecorded = false;
      const reassembler = new CentrifugoMessageReassembler();

      const onAbort = () => {
        // The probe froze in this same tick; fail() unsubscribes next.
        if (probe && isolated && !settled) {
          if (probe.phase === "operation_ready")
            probe.operationReadySubscription =
              replySubscriptionState(subscription);
          else if (probe.phase === "response_wait")
            probe.responseWaitSubscription =
              replySubscriptionState(subscription);
        }
        fail(
          new LocalFileRequestError("aborted", "Desktop file request aborted"),
        );
      };
      const cleanup = () => {
        if (!trafficMetricRecorded) {
          trafficMetricRecorded = true;
          recordRelayReceivedBytes(
            "file",
            this.triggerRunId ? "agent-long" : "chat-handler",
            receivedPayloadBytesEstimate,
            unmatchedPayloadBytesEstimate,
            isolated ? "operation" : "connection",
          );
        }
        signal?.removeEventListener("abort", onAbort);
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        if (subscription) {
          try {
            subscription.unsubscribe();
            subscription.removeAllListeners();
          } catch {
            // Ignore cleanup errors.
          }
        }
        disposeCentrifugeClient(client);
        const idx = this.activeClients.indexOf(client);
        if (idx !== -1) {
          this.activeClients.splice(idx, 1);
        }
      };

      const fail = (error: LocalFileRequestError) => {
        if (settled) return;
        settled = true;
        if (probe) probe.frozen = true;
        error.changeUnconfirmed =
          requestPublicationStarted && FILE_CHANGE_REQUESTS.has(input.type);
        // Only the request deadline fails with "timeout".
        if (error.changeUnconfirmed && error.failure === "timeout") {
          error.dispatchWait = dispatchWait;
          error.publishUncertainty = publishUncertainty;
          error.publishHttpStatus = publishHttpStatus;
        }
        cleanup();
        reject(error);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      timeoutId = setTimeout(() => {
        fail(
          new LocalFileRequestError(
            uncertainReadiness ? "readiness_timeout" : "timeout",
            `Desktop file request timed out after ${timeoutMs}ms connectionId=${this.connectionInfo.connectionId}`,
          ),
        );
      }, timeoutMs + 5000);

      subscription = client.newSubscription(channel);
      subscription.on("publication", (ctx) => {
        if (ctx.data?.type === "operation_ready") return;
        if (settled) return;

        const payloadBytes = estimateRelayPayloadBytes(ctx.data);
        receivedPayloadBytesEstimate += payloadBytes;
        if (!fragmentMatchesCorrelation(ctx.data, "requestId", requestId)) {
          unmatchedPayloadBytesEstimate += payloadBytes;
          return;
        }

        const reassembled = reassembler.accept(ctx.data);
        if (!reassembled) return;
        const message = parseFileResponseMessage(reassembled);
        if (!message || message.requestId !== requestId) {
          unmatchedPayloadBytesEstimate += payloadBytes;
          return;
        }

        if (message.type !== "file_error" && !expectedTypes.has(message.type))
          return;

        settled = true;
        noteFileProbe(probe, { phase: "response_received" });
        if (probe) probe.frozen = true;
        // Receipt is final even if the broker never acknowledges our ACK.
        // Keep the subscription briefly for delivery, but bound caller cleanup.
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          cleanup();
          if (message.type === "file_error")
            reject(
              new LocalFileRequestError(
                "native_error",
                message.message,
                parseDesktopFileFailure(message.fileFailure) ??
                  getDesktopFileFailure(new Error(message.message)),
                readDesktopFileReceiverDiagnostic(message),
              ),
            );
          else resolve(message as T);
        };
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(finish, 1000);
        void Promise.resolve()
          .then(() =>
            isolated && subscription
              ? subscription.publish({
                  type: "file_response_ack",
                  requestId,
                  targetConnectionId: this.connectionInfo.connectionId,
                })
              : undefined,
          )
          .catch(() => {})
          .finally(finish);
      });

      subscription.on("error", (ctx) => {
        // Preserve this request through temporary resubscription failures. The
        // sender retains its response; we must not replay the file operation.
        if (
          isolated &&
          requestDispatchStarted &&
          ctx.type === "subscribe" &&
          (ctx.error.code < 100 ||
            ("temporary" in ctx.error && ctx.error.temporary === true))
        )
          return;
        fail(
          new LocalFileRequestError(
            "subscription_error",
            `Centrifugo file subscription error: ${ctx.error?.message ?? "unknown"}`,
          ),
        );
      });

      subscription.on("subscribed", () => {
        if (settled || !subscription) return;

        // File writes and appends are not safe to replay after a reconnect.
        if (requestDispatchStarted) return;
        requestDispatchStarted = true;
        noteFileProbe(probe, {
          dispatchEntered: true,
          ...(!isolated && { phase: "shared_presence" }),
        });

        void (async () => {
          try {
            const presence = isolated ? null : await subscription!.presence();
            if (
              presence !== null &&
              !presenceHasConnectionId(
                presence,
                this.connectionInfo.connectionId,
              )
            ) {
              fail(
                new LocalFileRequestError(
                  "relay_unsubscribed",
                  `Local sandbox connection ${this.connectionInfo.connectionId} is not subscribed to the file relay. Reconnect the Desktop app, wait until it is ready, then try again.`,
                ),
              );
              return;
            }
          } catch (error) {
            console.warn(
              "[local-file]",
              JSON.stringify({
                event: "local_file_presence_check_failed",
                service: "web",
                request_id: requestId,
                connection_id: this.connectionInfo.connectionId,
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          }

          if (settled || !subscription) return;
          const request = {
            ...input,
            ...(isolated ? { fileResponseAck: true } : {}),
            // Native metadata and mutations must name the same file as shell
            // transfers, including Windows /tmp and Git Bash drive paths.
            path: nativePath,
            requestId,
            ...(allowedRoot ? { allowedRoot } : {}),
            targetConnectionId: this.connectionInfo.connectionId,
          } as FileRequestMessage;

          const gate = this.dispatchGate;
          try {
            if (isolated) {
              await dispatchIsolatedOperation(
                client,
                this.userId,
                this.connectionInfo.connectionId,
                request as unknown as Record<string, unknown>,
                () => !settled,
                subscription!,
                () => {
                  requestPublicationStarted = true;
                  noteFileProbe(probe, { publicationStarted: true });
                },
                probe && ((phase) => noteFileProbe(probe, { phase })),
                this.connectionInfo.isDesktop === true,
                { gate, signal },
              );
            } else {
              while (gate && !gate.isReady()) await gate.waitUntilReady(signal);
              signal?.throwIfAborted();
              if (settled) return;
              requestPublicationStarted = true;
              noteFileProbe(probe, {
                phase: "shared_publish",
                publicationStarted: true,
              });
              await subscription.publish(request);
            }
            // The isolated branch has observed readiness. The shared branch
            // has completed its publish call and does not wait for readiness.
            dispatchWait = isolated
              ? "result_after_ready"
              : "result_after_shared_publish";
            noteFileProbe(probe, {
              phase: "response_wait",
              responseWaitTransport: isolated
                ? "operation_channel"
                : "shared_connection",
            });
          } catch (error) {
            if (
              isolated &&
              requestPublicationStarted &&
              !settled &&
              (error instanceof RelayOperationReadinessTimeout ||
                isCentrifugoPublishTimeout(error))
            ) {
              // Publication may have reached the client. Retain the original
              // reply channel and deadline; never replay a write or append.
              uncertainReadiness =
                error instanceof RelayOperationReadinessTimeout;
              // A readiness timeout already has its own failure kind.
              if (!uncertainReadiness) {
                dispatchWait = "publish_unacknowledged";
                if (error instanceof CentrifugoServerApiError) {
                  try {
                    publishUncertainty = error.uncertainStage;
                    if (publishUncertainty === "http_5xx") {
                      const status: unknown = Object.getOwnPropertyDescriptor(
                        error,
                        "status",
                      )?.value;
                      if (typeof status === "number")
                        publishHttpStatus = status;
                    }
                  } catch {
                    // Optional diagnostics must not interrupt the original wait.
                  }
                } else publishUncertainty = "non_server_api";
              }
              return;
            }
            fail(
              new LocalFileRequestError(
                error instanceof RelayOperationReadinessTimeout
                  ? "readiness_timeout"
                  : isLocalCommandRelayUnsubscribedError(error)
                    ? "relay_unsubscribed"
                    : "dispatch_error",
                `Failed to publish desktop file request: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              ),
            );
          }
        })();
      });

      subscription.subscribe();
      client.connect();
    });
  }

  commands = {
    run: async (
      command: string,
      opts?: {
        envVars?: Record<string, string>;
        cwd?: string;
        timeoutMs?: number;
        background?: boolean;
        onStdout?: (data: string) => void;
        onStderr?: (data: string) => void;
        displayName?: string;
        stdin?: string | Buffer;
        signal?: AbortSignal;
        onCancelReady?: (cancel: () => Promise<boolean>) => void;
      },
      /** Server-internal diagnostics only; never published to the host. */
      copyOwnerStage?: AttachmentLocalCopyOwnerStage,
      /** Server-internal caller marker for the Desktop error-frame warning. */
      commandOrigin?: DesktopCommandOrigin,
      /** Server-internal setup call site; labeled only with `sandbox_setup`. */
      setupProbe?: DesktopSetupProbe,
      shellCaller?: DesktopShellCaller,
    ): Promise<{
      stdout: string;
      stderr: string;
      exitCode: number;
      pid?: number;
    }> => {
      if (opts?.stdin !== undefined && !this.supportsCommandStdin()) {
        throw new LocalCommandDispatchError(
          new Error("Command stdin requires an updated HackerAI local client"),
          false,
        );
      }
      // Concurrent commands can finish after a refusal even if they started before it.
      const startedAfterStopRefusal = this.observedDesktopStopRefusal;
      const commandId = crypto.randomUUID();
      const timeout = opts?.timeoutMs ?? 30000;
      const isolated = this.supportsOperationChannels();
      const channel = isolated
        ? sandboxOperationChannel(
            this.userId,
            this.connectionInfo.connectionId,
            "command",
            commandId,
          )
        : sandboxConnectionChannel(
            this.userId,
            this.connectionInfo.connectionId,
          );

      // A host that retains output keeps it across relay outages after
      // execution ends. Keep the receiver and its token alive for that bounded
      // delivery window; this does not extend execution or change the
      // deadlines of a host that does not retain output. Desktop keeps the
      // window on a shared channel too, as before.
      const maxWaitTime =
        timeout +
        5000 +
        (this.connectionInfo.isDesktop || this.retainsCommandOutput()
          ? DESKTOP_COMMAND_DELIVERY_GRACE_MS
          : 0);
      const tokenExpSeconds = Math.ceil(maxWaitTime / 1000) + 30;
      const token = await generateCentrifugoToken(
        this.userId,
        tokenExpSeconds,
      ).catch((error: unknown) => {
        throw new LocalCommandDispatchError(error, false);
      });

      // Create a centrifuge client for this command
      const client = new Centrifuge(this.config.wsUrl, {
        token,
      });
      this.activeClients.push(client);

      const result = await new Promise<CommandResult>((resolve, fail) => {
        let commandPublicationStarted = false;
        // Settled as unknown on a run that continues past it.
        let outcomeUnknown = false;
        const reject = (
          error: unknown,
          retryable = false,
          // Only the terminal client_error branch supplies this snapshot.
          clientError?: AttachmentCommandReceiverClientError,
        ) => {
          const rejection = isLocalCommandRelayUnsubscribedError(error)
            ? error
            : new LocalCommandDispatchError(
                error,
                commandPublicationStarted,
                retryable && !commandPublicationStarted,
                outcomeUnknown,
              );
          // Every rejection follows cleanup; never fabricate a reason.
          if (cleanupReason)
            recordAttachmentCommandReceiver(rejection, {
              reason: cleanupReason,
              connectedObserved: Boolean(tConnected),
              subscribedObserved: Boolean(tSubscribed),
              publicationStarted: commandPublicationStarted,
              publishCompleted: Boolean(tPublished),
              firstMessageObserved: Boolean(tFirstMessage),
              publishUncertainty: diagnostics.publishUncertainty(),
              ...(clientError && { clientError }),
            });
          fail(rejection);
        };
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timeoutId: NodeJS.Timeout | undefined;
        let cancelAckTimeoutId: NodeJS.Timeout | undefined;
        let cancelRetryTimeoutId: NodeJS.Timeout | undefined;
        let cancelTerminalAckTimeoutId: NodeJS.Timeout | undefined;
        let cancelTerminalAckInFlight = false;
        let subscription: Subscription | undefined;
        let publishedCommand = false;
        let commandPublishInFlight = false;
        let commandDispatchStarted = false;
        let receivedPayloadBytesEstimate = 0;
        let unmatchedPayloadBytesEstimate = 0;
        let trafficMetricRecorded = false;
        let cancelRequested = false;
        let cancelPublishStarted = false;
        let cancelTriggeredBySignal = false;
        let lastStreamSequence = -1;
        let streamInterrupted = false;
        let streamRecoveryIncomplete = false;
        let receivedUnsequencedOutput = false;
        let acknowledgedOutput = false;
        let acknowledgementTimer: ReturnType<typeof setTimeout> | undefined;
        let terminalReceived = false;
        let terminalCursorPublished = false;
        let terminalReceivedDuringCancellation = false;
        let completeTerminal: (() => void) | undefined;
        // The host retains this command's output only when it was requested.
        const requestsAcknowledgedOutput = this.retainsCommandOutput();
        const gate = this.dispatchGate;
        // Ends only readiness waits before publication starts; never a
        // published command, whose Stop goes to the host.
        const dispatchAbort = new AbortController();
        const diagnostics = createReceiverDiagnostics(
          {
            commandId,
            triggerRunId: this.triggerRunId,
            enabled: isolated && this.connectionInfo.isDesktop === true,
            // Requested execution intent, not maxWaitTime's delivery window.
            requestedBackground: opts?.background === true,
            requestedTimeoutMs: timeout,
            attachmentLocalCopyOwnerStage: copyOwnerStage,
          },
          () => ({
            sequence: lastStreamSequence,
            terminalReceived,
            cancelRequested,
            dispatched: commandPublicationStarted,
          }),
        );
        diagnostics.start();
        const sendOutputCursor = async (
          type: "command_output_ack" | "command_output_resume",
          // A host that returned may hold output this receiver never saw.
          requested = false,
        ) => {
          if (
            !subscription ||
            settled ||
            !(acknowledgedOutput || (requested && requestsAcknowledgedOutput))
          )
            return;
          // A preceding output ACK may complete after terminal receipt. Only
          // a successfully published terminal cursor can release its receiver.
          const sequence = lastStreamSequence;
          diagnostics.cursorAttempt(type === "command_output_resume");
          try {
            await subscription.publish({
              type,
              commandId,
              sequence,
              targetConnectionId: this.connectionInfo.connectionId,
            });
            diagnostics.cursorResult(
              type === "command_output_resume",
              sequence,
              true,
            );
            if (
              !settled &&
              terminalReceived &&
              sequence === lastStreamSequence
            ) {
              terminalCursorPublished = true;
              completeTerminal?.();
            }
          } catch (error: unknown) {
            diagnostics.cursorResult(
              type === "command_output_resume",
              sequence,
              false,
              isCentrifugoPublishTimeout(error),
            );
            // Keep the receiver until sender replay, reconnect, cancellation,
            // or the existing deadline; never redispatch the command.
          }
        };
        const acknowledgeOutput = () => {
          if (acknowledgementTimer !== undefined) return;
          acknowledgementTimer = setTimeout(() => {
            acknowledgementTimer = undefined;
            void sendOutputCursor("command_output_ack");
          }, 25);
        };
        let cancelAttemptPromise: Promise<boolean> | null = null;
        let resolveCancelAttempt: ((confirmed: boolean) => void) | null = null;
        const reassembler = new CentrifugoMessageReassembler();

        // Timing diagnostics — track which phase we reached before timeout
        const t0 = Date.now();
        let tConnected = 0;
        let tSubscribed = 0;
        let tPublished = 0;
        let tFirstMessage = 0;
        let cleanupReason: ReceiverCleanupReason | undefined;

        const published: PublishedDesktopCommand = {
          commandId,
          kind: "command",
          // Sequenced frames are accepted only in order, so a received
          // terminal means every frame before it was received too.
          outputComplete: () => acknowledgedOutput && terminalReceived,
          resumeOutput: () => {
            void sendOutputCursor("command_output_resume", true);
          },
          abandon: (namedInChallenge) => {
            if (settled) return;
            settled = true;
            cleanup("unreconciled");
            reject(new Error(DESKTOP_OUTPUT_UNRECONCILED_MESSAGE));
            if (
              commandOrigin === "sandbox_setup" &&
              this.connectionInfo.isDesktop === true
            )
              reportUnreconciledSetup(
                this.triggerRunId,
                commandId,
                setupProbe,
                namedInChallenge,
              );
          },
        };
        let registration: PublishedOperationRegistration | undefined;
        const markPublicationStarted = () => {
          commandPublicationStarted = true;
          registration ??= this.registerPublishedOperation(published);
        };

        const cleanup = (reason: ReceiverCleanupReason) => {
          cleanupReason = reason;
          diagnostics.finish(reason);
          // Published, but neither a terminal nor a confirmed cancellation
          // arrived: execution may continue. Keep it recorded as unknown, and
          // let no later dispatch proceed past it without a fresh proof.
          if (!terminalReceived && reason !== "canceled") {
            registration?.markUnknown(
              unreconciledCause(reason),
              reason === "unreconciled",
            );
            outcomeUnknown =
              registration !== undefined && continuesPastUnknownOutcome(gate);
          } else registration?.release();
          dispatchAbort.abort();
          clearTimeout(acknowledgementTimer);
          // Every terminal path must release Stop callers before clearing the
          // cancellation timers. Confirmed cancellation resolves true first.
          resolveCancelAttempt?.(false);
          resolveCancelAttempt = null;
          cancelAttemptPromise = null;

          if (!trafficMetricRecorded) {
            trafficMetricRecorded = true;
            recordRelayReceivedBytes(
              "command",
              this.triggerRunId ? "agent-long" : "chat-handler",
              receivedPayloadBytesEstimate,
              unmatchedPayloadBytesEstimate,
              isolated ? "operation" : "connection",
            );
          }
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = undefined;
          }
          if (cancelAckTimeoutId) {
            clearTimeout(cancelAckTimeoutId);
            cancelAckTimeoutId = undefined;
          }
          clearTimeout(cancelRetryTimeoutId);
          cancelRetryTimeoutId = undefined;
          if (cancelTerminalAckTimeoutId) {
            clearTimeout(cancelTerminalAckTimeoutId);
            cancelTerminalAckTimeoutId = undefined;
          }
          if (subscription) {
            try {
              subscription.unsubscribe();
              subscription.removeAllListeners();
            } catch {
              // Ignore errors during cleanup
            }
          }
          disposeCentrifugeClient(client);
          const idx = this.activeClients.indexOf(client);
          if (idx !== -1) {
            this.activeClients.splice(idx, 1);
          }
          opts?.signal?.removeEventListener("abort", handleAbort);
        };

        const resolveCanceled = () => {
          if (settled) return;
          resolveCancelAttempt?.(true);
          resolveCancelAttempt = null;
          cancelAttemptPromise = null;
          settled = true;
          cleanup("canceled");
          resolve({
            stdout,
            stderr,
            exitCode: 130,
          });
        };

        const failCancellation = (message: string) => {
          clearTimeout(cancelRetryTimeoutId);
          cancelRetryTimeoutId = undefined;
          if (cancelAckTimeoutId) {
            clearTimeout(cancelAckTimeoutId);
            cancelAckTimeoutId = undefined;
          }
          resolveCancelAttempt?.(false);
          resolveCancelAttempt = null;
          cancelAttemptPromise = null;
          cancelRequested = false;
          cancelPublishStarted = false;
          if (terminalReceivedDuringCancellation) {
            // A later ACK must not turn a failed/timed-out Stop into success.
            completeTerminal = () => {
              if (settled) return;
              settled = true;
              cleanup("cancel_failed");
              reject(new Error(message));
            };
          }

          if (cancelTriggeredBySignal && !settled) {
            settled = true;
            cleanup("cancel_failed");
            reject(new Error(message));
          }
        };

        const publishCancel = () => {
          if (settled) return;
          if (!cancelRequested) {
            cancelRequested = true;
            diagnostics.transition("cancel_requested");
          }
          if (!publishedCommand || !subscription) {
            if (commandPublishInFlight) {
              // Still unpublished: end any readiness wait now. Once
              // publication starts, Stop waits for it and targets the host.
              if (!commandPublicationStarted) dispatchAbort.abort();
              return;
            }
            resolveCanceled();
            return;
          }
          if (cancelPublishStarted) return;
          cancelPublishStarted = true;
          const attempt = cancelAttemptPromise;
          cancelAckTimeoutId = setTimeout(() => {
            if (cancelAttemptPromise === attempt) {
              failCancellation(
                "Local command cancellation was not acknowledged.",
              );
            }
          }, COMMAND_CANCEL_ACK_TIMEOUT_MS);

          let retried = false;
          const sendCancel = (retry: boolean) => {
            subscription!
              .publish({
                type: "command_cancel",
                commandId,
                targetConnectionId: this.connectionInfo.connectionId,
              })
              .catch((error: unknown) => {
                if (cancelAttemptPromise === attempt && (retry || !retried)) {
                  // A missing RPC ACK does not prove the control was rejected.
                  // Leave the bounded resend/acknowledgement deadline in charge.
                  if (isCentrifugoPublishTimeout(error)) return;
                  failCancellation(
                    "Failed to publish local command cancellation.",
                  );
                }
              });
          };
          // Stop is idempotent for this exact command/connection. Resend once
          // if no terminal response arrives, even if the first RPC is stalled.
          // Never replay the command or extend the acknowledgement deadline.
          cancelRetryTimeoutId = setTimeout(() => {
            cancelRetryTimeoutId = undefined;
            if (settled || cancelAttemptPromise !== attempt) return;
            retried = true;
            sendCancel(true);
          }, COMMAND_CANCEL_RETRY_MS);
          sendCancel(false);
        };

        const requestCancellation = (
          triggeredBySignal = false,
        ): Promise<boolean> => {
          cancelTriggeredBySignal ||= triggeredBySignal;
          // Settled. A command whose outcome is unknown may still run, so
          // Stop never reports it terminated. It also sends no command_cancel:
          // the receiver is already closed, and nothing about an unknown
          // operation is published again. Stop reports it unconfirmed and
          // the caller keeps reporting its outcome as unknown.
          if (settled) return Promise.resolve(!outcomeUnknown);
          if (cancelAttemptPromise) return cancelAttemptPromise;

          cancelAttemptPromise = new Promise<boolean>((resolveAttempt) => {
            resolveCancelAttempt = resolveAttempt;
          });
          publishCancel();
          return cancelAttemptPromise;
        };

        const handleAbort = () => {
          void requestCancellation(true);
        };

        opts?.onCancelReady?.(() => requestCancellation(false));

        if (opts?.signal?.aborted) {
          resolveCanceled();
          return;
        }
        opts?.signal?.addEventListener("abort", handleAbort, { once: true });

        // Set up timeout
        timeoutId = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup("deadline");
            const phases = [
              `connected: ${tConnected ? `${tConnected - t0}ms` : "no"}`,
              `subscribed: ${tSubscribed ? `${tSubscribed - t0}ms` : "no"}`,
              `published: ${tPublished ? `${tPublished - t0}ms` : "no"}`,
              `firstMsg: ${tFirstMessage ? `${tFirstMessage - t0}ms` : "no"}`,
            ].join(", ");
            reject(
              new Error(
                `Command timeout after ${maxWaitTime}ms [${phases}]` +
                  ` connectionId=${this.connectionInfo.connectionId}`,
              ),
              true,
            );
          }
        }, maxWaitTime);

        // Fixed here because the permission below covers exactly this command.
        const commandMessage: CommandMessage = {
          type: "command",
          commandId,
          command,
          env: opts?.envVars && { ...opts.envVars },
          cwd: opts?.cwd ?? this.workingDirectory,
          timeout,
          background: opts?.background,
          displayName: opts?.displayName,
          ...(opts?.stdin !== undefined && {
            stdin:
              typeof opts.stdin === "string"
                ? opts.stdin
                : opts.stdin.toString("base64"),
            stdinEncoding: typeof opts.stdin === "string" ? "utf8" : "base64",
          }),
          chatId: this.chatId,
          triggerRunId: this.triggerRunId,
          targetConnectionId: this.connectionInfo.connectionId,
          ...(requestsAcknowledgedOutput
            ? { outputProtocol: "ack-v1" as const }
            : {}),
        };
        const early =
          isolated && this.connectionInfo.isDesktop === true
            ? startEarlyDispatchChecks(
                this.userId,
                this.connectionInfo.connectionId,
                commandMessage as unknown as Record<string, unknown>,
                { gate, signal: dispatchAbort.signal },
              )
            : undefined;

        // Subscribe to the sandbox channel
        subscription = client.newSubscription(channel);

        subscription.on("publication", (ctx) => {
          const data = ctx.data;
          if (data?.type === "operation_ready") {
            diagnostics.operationReady(data);
            return;
          }
          if (settled) return;

          const payloadBytes = estimateRelayPayloadBytes(ctx.data);
          receivedPayloadBytesEstimate += payloadBytes;
          if (!fragmentMatchesCorrelation(ctx.data, "commandId", commandId)) {
            unmatchedPayloadBytesEstimate += payloadBytes;
            return;
          }

          const reassembled = reassembler.accept(ctx.data);
          if (!reassembled) return;
          const message = parseSandboxMessage(reassembled);
          if (!message) {
            if (
              typeof reassembled === "object" &&
              reassembled !== null &&
              "type" in reassembled &&
              typeof reassembled.type === "string" &&
              IGNORED_MESSAGE_TYPES.has(reassembled.type)
            ) {
              unmatchedPayloadBytesEstimate += payloadBytes;
            }
            return;
          }
          if (message.commandId !== commandId) {
            unmatchedPayloadBytesEstimate += payloadBytes;
            return;
          }
          if (message.type === "command_output_unavailable") {
            settled = true;
            cleanup("output_unavailable");
            reject(new Error(message.message));
            return;
          }
          if (message.type === "command" || message.type === "command_cancel") {
            return;
          }

          if (
            message.type !== "command_cancel_result" &&
            message.outputProtocol === "ack-v1" &&
            requestsAcknowledgedOutput
          )
            acknowledgedOutput = true;
          const sequence = "sequence" in message ? message.sequence : undefined;
          if (
            acknowledgedOutput &&
            message.type === "error" &&
            sequence === undefined
          ) {
            settled = true;
            cleanup("unsequenced_error");
            reject(new Error(message.message));
            return;
          }

          if (terminalReceived && message.type !== "command_cancel_result") {
            if (acknowledgedOutput && sequence === lastStreamSequence)
              acknowledgeOutput();
            return;
          }

          if (sequence !== undefined) {
            if (sequence <= lastStreamSequence) {
              if (acknowledgedOutput) acknowledgeOutput();
              return;
            }
            if (sequence !== lastStreamSequence + 1 && acknowledgedOutput) {
              diagnostics.transition("sequence_gap");
              void sendOutputCursor("command_output_resume");
              return;
            }
            if (sequence !== lastStreamSequence + 1) {
              settled = true;
              cleanup("sequence_gap");
              console.error(
                JSON.stringify({
                  timestamp: new Date().toISOString(),
                  level: "error",
                  event: "local_command_stream_sequence_gap",
                  service: "web",
                  environment: process.env.NODE_ENV ?? "unknown",
                  request_id: commandId,
                  command_id: commandId,
                  connection_id: this.connectionInfo.connectionId,
                  expected_sequence: lastStreamSequence + 1,
                  received_sequence: sequence,
                }),
              );
              reject(
                new Error(
                  `Local sandbox output stream lost a chunk (expected sequence ${lastStreamSequence + 1}, received ${sequence}). Reconnect the local runner or Desktop app, then try again.`,
                ),
              );
              return;
            }
            lastStreamSequence = sequence;
          }
          if (acknowledgedOutput && sequence !== undefined) acknowledgeOutput();
          if (!tFirstMessage) tFirstMessage = Date.now();

          if (
            !cancelRequested &&
            (message.type === "exit" || message.type === "error") &&
            streamRecoveryIncomplete &&
            (sequence === undefined || receivedUnsequencedOutput)
          ) {
            settled = true;
            cleanup("recovery_incomplete");
            reject(
              new Error(
                "Local command output completeness is unknown after an unrecovered relay interruption.",
              ),
            );
            return;
          }

          switch (message.type) {
            case "stdout":
              receivedUnsequencedOutput ||= sequence === undefined;
              stdout += message.data;
              opts?.onStdout?.(message.data);
              break;
            case "stderr":
              receivedUnsequencedOutput ||= sequence === undefined;
              stderr += message.data;
              opts?.onStderr?.(message.data);
              break;
            case "exit":
              if (cancelRequested) {
                // A terminal can race the cancel result (including native Stop).
                // Retain the receiver for its sequenced ACK just as on completion.
                if (!terminalReceived) {
                  terminalReceived = true;
                  diagnostics.terminal(message.type);
                }
                terminalReceivedDuringCancellation = true;
                completeTerminal = resolveCanceled;
                if (acknowledgedOutput && sequence !== undefined)
                  void sendOutputCursor("command_output_ack");
                else resolveCanceled();
                break;
              }
              if (terminalReceived) break;
              terminalReceived = true;
              diagnostics.terminal(message.type);
              completeTerminal = () => {
                if (settled) return;
                settled = true;
                cleanup(
                  terminalCursorPublished
                    ? "terminal_ack_published"
                    : "legacy_terminal",
                );
                const completed = {
                  stdout,
                  stderr,
                  exitCode: message.exitCode,
                  pid: message.pid,
                };
                this.commandReceipts.set(completed, {
                  commandId,
                  acknowledgedOutput,
                  terminalAckPublished: terminalCursorPublished,
                  lastReceivedSequence: lastStreamSequence,
                  terminal: { type: "exit" },
                });
                resolve(completed);
              };
              if (acknowledgedOutput && sequence !== undefined)
                void sendOutputCursor("command_output_ack");
              else completeTerminal();
              break;
            case "command_cancel_result":
              if (!cancelRequested) break;
              diagnostics.cancelResult(message.canceled);
              if (terminalReceivedDuringCancellation && acknowledgedOutput) {
                if (cancelTerminalAckInFlight) break;
                if (!message.canceled) {
                  // A cancel reply does not acknowledge the sequenced terminal.
                  // Preserve receiver ownership until its ACK or the existing deadline.
                  completeTerminal = () => {
                    const reason =
                      "Local command cancellation was not confirmed.";
                    failCancellation(reason);
                    if (!settled) {
                      settled = true;
                      cleanup("cancel_failed");
                      reject(new Error(reason));
                    }
                  };
                } else {
                  // The host confirmed cancellation and calls stream.cancel() right
                  // after publishing command_cancel_result, so no further terminal
                  // replays will arrive. Clear the 5s cancel timeout, attempt one
                  // bounded best-effort ACK, and resolve canceled even if that ACK
                  // fails or hangs.
                  cancelTerminalAckInFlight = true;
                  clearTimeout(cancelRetryTimeoutId);
                  cancelRetryTimeoutId = undefined;
                  if (cancelAckTimeoutId) {
                    clearTimeout(cancelAckTimeoutId);
                    cancelAckTimeoutId = undefined;
                  }
                  clearTimeout(acknowledgementTimer);
                  acknowledgementTimer = undefined;
                  completeTerminal = resolveCanceled;
                  void Promise.race([
                    sendOutputCursor("command_output_ack"),
                    new Promise<void>((resolveAckTimeout) => {
                      cancelTerminalAckTimeoutId = setTimeout(
                        resolveAckTimeout,
                        COMMAND_CANCEL_TERMINAL_ACK_TIMEOUT_MS,
                      );
                    }),
                  ]).finally(() => {
                    if (cancelTerminalAckTimeoutId) {
                      clearTimeout(cancelTerminalAckTimeoutId);
                      cancelTerminalAckTimeoutId = undefined;
                    }
                    resolveCanceled();
                  });
                }
                break;
              }
              if (message.canceled) {
                resolveCanceled();
              } else {
                failCancellation(
                  "Local command cancellation was not confirmed.",
                );
              }
              break;
            case "error":
              const desktopFields =
                this.connectionInfo.isDesktop === true
                  ? {
                      desktop_command_origin_v1:
                        desktopCommandOriginLabel(commandOrigin),
                      ...(commandOrigin === "sandbox_setup" &&
                        desktopSetupProbeFields(setupProbe)),
                    }
                  : undefined;
              if (!cancelRequested) {
                console.warn(
                  "[local-command]",
                  JSON.stringify({
                    event: "local_command_error_received",
                    service: "web",
                    command_id: commandId,
                    connection_id: this.connectionInfo.connectionId,
                    stdout_length: stdout.length,
                    stderr_length: stderr.length,
                    message: message.message,
                    ...desktopFields,
                  }),
                );
              }
              if (terminalReceived) break;
              terminalReceived = true;
              diagnostics.terminal(message.type);
              // Long runs can exhaust the worker trace before a burst starts.
              // Sample the first failure and repeats per caller for exact joins
              // to Desktop settlements, without forwarding the error text.
              const originEvent =
                desktopFields &&
                desktopErrorOriginEvent(message.message, cancelRequested);
              if (originEvent) {
                const stopRefusal =
                  originEvent === "desktop_stop_unconfirmed_origin";
                if (stopRefusal) this.observedDesktopStopRefusal = true;
                try {
                  const key = JSON.stringify([originEvent, desktopFields]);
                  const occurrence =
                    (this.desktopErrorOriginCounts.get(key) ?? 0) + 1;
                  if (occurrence <= 32)
                    this.desktopErrorOriginCounts.set(key, occurrence);
                  if (
                    occurrence === 1 ||
                    occurrence === 8 ||
                    occurrence === 32
                  ) {
                    phLogger.info(originEvent, {
                      diagnostic_version: 1,
                      command_id: commandId,
                      occurrence,
                      ...(stopRefusal && {
                        started_after_stop_refusal_v1: startedAfterStopRefusal,
                        ...(commandOrigin === "sandbox_setup" &&
                          setupProbe === "shell_detection" &&
                          desktopShellCallerFields(shellCaller)),
                      }),
                      ...desktopFields,
                    });
                  }
                } catch {
                  // A diagnostic failure must not prevent delivery or the terminal ACK.
                }
              }
              if (cancelRequested) {
                // A terminal can race the cancel result (including native Stop).
                // Retain the receiver for its sequenced ACK just as on completion.
                terminalReceivedDuringCancellation = true;
                completeTerminal = resolveCanceled;
                if (acknowledgedOutput && sequence !== undefined)
                  void sendOutputCursor("command_output_ack");
                else resolveCanceled();
                break;
              }
              completeTerminal = () => {
                if (settled) return;
                settled = true;
                cleanup(
                  terminalCursorPublished
                    ? "terminal_ack_published"
                    : "legacy_terminal",
                );
                const completed = {
                  stdout,
                  stderr: stderr
                    ? `${stderr}\n${message.message}`
                    : message.message,
                  exitCode: -1,
                };
                this.commandReceipts.set(completed, {
                  commandId,
                  acknowledgedOutput,
                  terminalAckPublished: terminalCursorPublished,
                  lastReceivedSequence: lastStreamSequence,
                  terminal: {
                    type: "error",
                    // Only this frame's own message from a non-Desktop
                    // runner; Desktop and unknown hosts stay unclassified.
                    ...(this.connectionInfo.isDesktop === false && {
                      runnerSpawnError: classifyRunnerSpawnError(
                        message.message,
                      ),
                    }),
                  },
                  ...(desktopFields &&
                    commandOrigin === "sandbox_setup" &&
                    setupProbe === "shell_detection" && {
                      desktopShellSpawnHint:
                        classifyNativeInvocationRejectionMessage(
                          message.message,
                        ).spawnOsCodeHint,
                    }),
                  ...(this.connectionInfo.isDesktop === true &&
                    terminalCursorPublished &&
                    classifyNativeTerminalError(message.message) ===
                      "native_command_timeout" && {
                      desktopNativeCommandTimedOut: true as const,
                    }),
                  ...(this.connectionInfo.isDesktop === true &&
                    message.message === STOP_UNCONFIRMED_MESSAGE && {
                      desktopStopUnconfirmed: true as const,
                    }),
                });
                resolve(completed);
              };
              if (acknowledgedOutput && sequence !== undefined)
                void sendOutputCursor("command_output_ack");
              else completeTerminal();
              break;
          }
        });

        subscription.on("error", (ctx) => {
          // Centrifuge resubscribes after temporary subscription failures. Keep
          // the same command and its output until recovery or the existing deadline.
          if (
            commandDispatchStarted &&
            ctx.type === "subscribe" &&
            (ctx.error.code < 100 ||
              ("temporary" in ctx.error && ctx.error.temporary === true))
          ) {
            diagnostics.transition("subscription_retry");
            return;
          }
          if (!settled) {
            settled = true;
            cleanup("subscription_error");
            reject(
              new Error(
                `Centrifugo subscription error: ${ctx.error?.message ?? "unknown"}`,
              ),
              ctx.type === "subscribe" &&
                (ctx.error.code < 100 ||
                  ("temporary" in ctx.error && ctx.error.temporary === true)),
            );
          }
        });

        subscription.on("unsubscribed", (ctx) => {
          if (settled) return;
          settled = true;
          cleanup("unsubscribed");
          reject(
            new Error(
              `Centrifugo subscription terminally unsubscribed: ${ctx.reason}`,
            ),
          );
        });

        // Wait for subscription to be fully established before publishing command.
        // "subscribed" fires after the server confirms the subscription,
        // ensuring we receive messages published to the channel.
        subscription.on("subscribing", () => {
          diagnostics.transition("subscribing");
          if (publishedCommand || commandPublishInFlight)
            streamInterrupted = true;
        });
        subscription.on("subscribed", (ctx) => {
          if (settled) return;
          diagnostics.subscribed(ctx?.recovered === true);

          if (commandDispatchStarted && streamInterrupted) {
            // Legacy clients do not sequence chunks. Unless broker recovery
            // succeeded, their next exit cannot prove all output was received.
            streamRecoveryIncomplete ||= ctx?.recovered !== true;
            streamInterrupted = false;
          }

          // A reconnect may emit "subscribed" again while a command is still
          // running. Never execute the same command twice, including when the
          // second event arrives before the first presence check completes.
          if (commandDispatchStarted) {
            void sendOutputCursor("command_output_resume");
            return;
          }
          commandDispatchStarted = true;
          tSubscribed = Date.now();

          void (async () => {
            try {
              const presence = isolated ? null : await subscription!.presence();
              if (
                presence !== null &&
                !presenceHasConnectionId(
                  presence,
                  this.connectionInfo.connectionId,
                )
              ) {
                if (settled) return;
                settled = true;
                cleanup("presence_missing");
                reject(
                  new LocalCommandRelayUnsubscribedError(
                    this.connectionInfo.connectionId,
                  ),
                );
                return;
              }
            } catch (error) {
              console.warn(
                "[local-command]",
                JSON.stringify({
                  event: "local_command_presence_check_failed",
                  service: "web",
                  command_id: commandId,
                  connection_id: this.connectionInfo.connectionId,
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
              );
            }

            if (settled) return;
            commandPublishInFlight = true;

            (async () => {
              if (isolated) {
                await dispatchIsolatedOperation(
                  client,
                  this.userId,
                  this.connectionInfo.connectionId,
                  commandMessage as unknown as Record<string, unknown>,
                  () => !settled,
                  subscription!,
                  markPublicationStarted,
                  diagnostics.dispatchPhase,
                  this.connectionInfo.isDesktop === true,
                  { gate, signal: dispatchAbort.signal, early },
                );
                return;
              }
              // The same live admission as isolated dispatch, read in the
              // tick that starts publication.
              while (gate && !gate.isReady())
                await gate.waitUntilReady(dispatchAbort.signal);
              dispatchAbort.signal.throwIfAborted();
              if (settled)
                throw new Error("Command ended before dispatch completed");
              markPublicationStarted();
              if (opts?.stdin === undefined) {
                // Preserve the legacy command shape for local clients that do
                // not implement transport-fragment reassembly.
                await subscription!.publish(commandMessage);
              } else {
                let first = true;
                for (const fragment of fragmentCentrifugoMessage(
                  commandMessage as unknown as Record<string, unknown>,
                )) {
                  // As in isolated dispatch: each later fragment waits for a
                  // verified host, and none follows once the command settled
                  // (for example as unknown). A partial request is never
                  // restarted or completed.
                  if (!first) {
                    while (gate && !gate.isReady())
                      await gate.waitUntilReady(dispatchAbort.signal);
                    dispatchAbort.signal.throwIfAborted();
                    if (settled)
                      throw new Error(
                        "Command ended before dispatch completed",
                      );
                  }
                  first = false;
                  await subscription!.publish(fragment);
                }
              }
            })()
              .then(() => {
                commandPublishInFlight = false;
                tPublished = Date.now();
                publishedCommand = true;
                if (cancelRequested || opts?.signal?.aborted) {
                  publishCancel();
                }
              })
              .catch((err: unknown) => {
                commandPublishInFlight = false;
                if (!settled && !commandPublicationStarted) {
                  // Nothing reached the host: a pending Stop completes here,
                  // and a lost selected host keeps its own cause.
                  if (cancelRequested || opts?.signal?.aborted) {
                    resolveCanceled();
                    return;
                  }
                  if (err instanceof LocalConnectionLostError) {
                    settled = true;
                    cleanup("dispatch_failed");
                    reject(err);
                    return;
                  }
                }
                if (
                  !settled &&
                  isolated &&
                  commandPublicationStarted &&
                  (err instanceof RelayOperationReadinessTimeout ||
                    isCentrifugoPublishTimeout(err))
                ) {
                  // A lost publish/readiness reply does not prove the command
                  // failed to execute. Keep its original receiver and deadline;
                  // never resend execution. Stop must still target this command.
                  publishedCommand = true;
                  diagnostics.dispatchUncertain(
                    err instanceof RelayOperationReadinessTimeout
                      ? "operation_ready_timeout"
                      : "publish_timeout",
                    err,
                  );
                  if (cancelRequested || opts?.signal?.aborted) publishCancel();
                  return;
                }
                if (cancelRequested || opts?.signal?.aborted) {
                  failCancellation(
                    "Command publication failed while cancellation was pending.",
                  );
                }
                if (!settled) {
                  settled = true;
                  cleanup("dispatch_failed");
                  if (
                    !commandPublicationStarted &&
                    isLocalCommandRelayUnsubscribedError(err)
                  ) {
                    reject(err);
                    return;
                  }
                  reject(
                    new Error(
                      `Failed to publish command: ${
                        err instanceof Error
                          ? err.message
                          : (() => {
                              try {
                                return JSON.stringify(err);
                              } catch {
                                return String(err);
                              }
                            })()
                      }`,
                    ),
                  );
                }
              });
          })().catch((err: unknown) => {
            if (!settled) {
              commandPublishInFlight = false;
              settled = true;
              cleanup("dispatch_failed");
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });

        client.on("disconnected", (ctx) => {
          if (settled) return;
          settled = true;
          cleanup("disconnected");
          reject(
            new Error(
              `Centrifugo client terminally disconnected: ${ctx.reason}`,
            ),
          );
        });

        client.on("connected", () => {
          diagnostics.transition("connected");
          tConnected = Date.now();
        });

        client.on("error", (ctx) => {
          // A failed reconnect attempt is not a command failure. Centrifuge
          // owns transport retries; never replace an already dispatched command.
          if (
            commandDispatchStarted &&
            (ctx.type === "transport" ||
              (ctx.type === "connect" &&
                (ctx.error.code < 100 ||
                  ("temporary" in ctx.error && ctx.error.temporary === true))))
          ) {
            diagnostics.transition("client_retry");
            return;
          }
          if (!settled) {
            settled = true;
            cleanup("client_error");
            const msg = ctx.error?.message ?? "unknown";
            const isConnectionLimit =
              msg.includes("connection limit") || ctx.error?.code === 4503;
            const error = new Error(
              isConnectionLimit
                ? "Centrifugo connection limit reached. The server has too many active connections. Please try again later."
                : `Centrifugo client error: ${msg}`,
            );
            const retryable =
              isConnectionLimit ||
              ctx.type === "transport" ||
              (ctx.type === "connect" &&
                (ctx.error.code < 100 ||
                  ("temporary" in ctx.error && ctx.error.temporary === true)));
            // Only after the original outcome is settled: descriptor reads can
            // reach SDK-context traps, so they must not affect it. Closed
            // values plus the predicate above; never the message.
            const clientError = readAttachmentCommandReceiverClientError(
              ctx,
              isConnectionLimit,
            );
            reject(error, retryable, clientError);
          }
        });

        subscription.subscribe();
        client.connect();
      });

      return result;
    },
  };

  // Escape paths for shell using single quotes (prevents $(), backticks, etc.)
  private static escapePath(path: string): string {
    return `'${path.replace(/'/g, "'\\''")}'`;
  }

  protected resolveWorkingPath(path: string): string {
    if (!this.workingDirectory) return path;
    const isAbsolute =
      path.startsWith("/") ||
      (this.isWindows() && path.startsWith("\\")) ||
      /^[A-Za-z]:[\\/]/.test(path);
    if (isAbsolute) return path;

    const windows = this.isWindows();
    const separator =
      windows && this.workingDirectory.includes("\\") ? "\\" : "/";
    const base = this.workingDirectory.replace(
      windows ? /[\\/]+$/ : /\/+$/,
      "",
    );
    const relative = path.replace(windows ? /^[\\/]+/ : /^\/+/, "");
    return `${base}${separator}${relative}`;
  }

  // Bound the complete shell argument, including quoting and path, below
  // Linux per-argument and Windows Git Bash process command-line limits.
  private static readonly MAX_POSIX_FILE_COMMAND_BYTES = 16 * 1024;
  // Cap each POSIX stdin write chunk so fragmented Centrifugo messages stay at
  // <=15 frames (~360 KiB wire), avoiding Centrifugo's 1 MiB client queue / 1s
  // write timeout disconnects on slow 1-3 Mbps links. Binary chunks are capped
  // at 192 KiB raw because stdin buffers are base64-encoded (~256 KiB) first.
  private static readonly MAX_POSIX_STDIN_TEXT_JSON_BYTES = 256 * 1024;
  private static readonly MAX_POSIX_STDIN_BINARY_BYTES = 192 * 1024;

  // Keep legacy shared-channel native file relay messages comfortably below
  // Centrifugo's 64 KiB frame limit. Base64 chunks must stay divisible by 4.
  private static readonly MAX_NATIVE_FILE_MESSAGE_CHARS = 48 * 1024;
  // Isolated operation channels support transparent fragment reassembly, and
  // capping each JSON-serialized chunk at 256 KiB (divisible by 4 for base64)
  // keeps every in-flight operation at <=15 fragments so slow 1-3 Mbps links do
  // not hit Centrifugo's 1 MiB client queue / 1s write timeout while still
  // eliminating ~6x per-48-KiB WS/JWT/presence/auth round-trips and keeping
  // <=256 KiB writes atomic.
  private static readonly MAX_ISOLATED_NATIVE_FILE_JSON_BYTES = 256 * 1024;

  // cmd.exe has an ~8191 character command line limit. Reserve room for
  // `echo `, redirect operator, and file path — keep data under 7000 chars.
  private static readonly MAX_CMD_CHUNK_SIZE = 7000;

  /** Backslashes are filename characters on POSIX, separators on Windows. */
  private parentDir(path: string): string {
    const lastSep = this.isWindows()
      ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
      : path.lastIndexOf("/");
    return lastSep > 0 ? path.substring(0, lastSep) : "";
  }

  /**
   * Whether the target machine is Windows in dangerous mode.
   * Docker containers are always Linux regardless of host OS.
   */
  isWindows(): boolean {
    return (
      normalizeSandboxPlatform(this.connectionInfo.osInfo?.platform ?? "") ===
        "win32" || this.shellKind === "cmd"
    );
  }

  /** Only reuse the shell already selected by the failed upload. Convert rooted
   * drive paths just as other Git Bash filesystem operations do. */
  windowsUploadSnapshotSource(rawPath: string): string | null {
    // A drive-relative name uses that drive's own current directory.
    if (this.shellKind !== "bash" || /^[A-Za-z]:(?![\\/])/.test(rawPath))
      return null;
    const path = this.resolveWorkingPath(rawPath);
    if (!/^(?:[A-Za-z]:[\\/]|\/(?![\\/]))/.test(path)) return null;
    const source = CentrifugoSandbox.toBashPath(path);
    // Bash cannot read an NTFS alternate data stream.
    return source.includes(":") ? null : source;
  }

  /** Resolve POSIX mount paths using the same Windows shell that created them. */
  private async toNativePath(
    path: string,
    /** Names this call site on a Desktop error-frame warning. */
    setupProbe: DesktopPathConversionProbe,
    signal?: AbortSignal,
    nativePaths?: Map<string, string>,
    copyRole?: LocalCopyRole,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (!this.isWindows()) return path;
    if (
      path.startsWith("/") &&
      !path.startsWith("//") &&
      (await this.detectShell(
        signal,
        copyRole,
        undefined,
        setupProbe === "path_conversion_file_write_request_path"
          ? `write_${desktopArtifactPath(path)}`
          : setupProbe,
      )) === "bash"
    ) {
      const cached = nativePaths?.get(path);
      if (cached !== undefined) return cached;
      // Git Bash /tmp is an MSYS mount, often the user's Windows TEMP directory.
      // Use its installed utility, independent of PATH or project executables.
      const result = await this.runSetupCommand(
        `/usr/bin/cygpath -w -- ${CentrifugoSandbox.escapePath(path)}`,
        {
          setupProbe,
          signal,
          copyOwnerStage: copyRole && `${copyRole}_native_path_conversion`,
          retryReturnedNativeTimeout: true,
        },
      );
      const resolved = result.stdout.replace(/\r?\n$/, "");
      const rejected =
        result.exitCode !== 0 ||
        /[\r\n\0]/.test(resolved) ||
        !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(resolved);
      const receipt = this.commandReceipts.get(result);
      if (receipt?.retryOfNativeTimeout) {
        // Sample once per outcome per sandbox, only after the path guard.
        // A resolved path says nothing about the subsequent file operation.
        const outcome = receipt.desktopNativeCommandTimedOut
          ? "timed_out"
          : rejected
            ? "rejected"
            : "resolved";
        if (!this.reportedPathRetries.has(outcome)) {
          this.reportedPathRetries.add(outcome);
          try {
            phLogger.info("windows_native_path_timeout_retry", {
              diagnostic_version: 1,
              first_command_id: receipt.retryOfNativeTimeout,
              command_id: receipt.commandId,
              outcome,
            });
          } catch {
            // Diagnostics must not change path resolution.
          }
        }
      }
      if (rejected) {
        // Never guess another file location when conversion fails.
        let failure: NativePathResolutionFailure;
        if (result.exitCode !== 0) {
          const category = classifyPersistenceFailure(result.stderr);
          failure =
            category === "missing_utility" ||
            category === "shell_syntax" ||
            category === "permission"
              ? category
              : "command_failed";
        } else {
          failure =
            resolved.length === 0
              ? "empty_output"
              : /[\r\n\0]/.test(resolved)
                ? "output_control"
                : "non_absolute_output";
        }
        // Link the actual guard to existing command receipts, not the metric
        // exporter's run context. Each sandbox emits at most one per reason.
        let receiverMode: NativePathReceiverMode | undefined;
        try {
          receiverMode = this.receiverMode();
        } catch {
          /* Optional mode context cannot replace the guarded path failure. */
        }
        if (!this.reportedNativePathFailures.has(failure)) {
          this.reportedNativePathFailures.add(failure);
          try {
            phLogger.info("windows_native_path_resolution_failed", {
              diagnostic_version: 1,
              diagnostic_scope: "first_reason_per_sandbox",
              ...((receiverMode === "desktop_isolated" ||
                receiverMode === "desktop_shared") &&
                receipt?.terminal.type === "error" &&
                Object.hasOwn(FILE_REQUEST_PATH_TYPES, setupProbe) && {
                  desktop_artifact_path_v1: desktopArtifactPath(path),
                }),
              receiver_mode: receiverMode,
              reason: failure,
              trigger_run_id: this.triggerRunId,
              command_id: receipt?.commandId,
              receipt_available: receipt !== undefined,
              acknowledged_output: receipt?.acknowledgedOutput,
              terminal_ack_published: receipt?.terminalAckPublished,
              last_received_sequence: receipt?.lastReceivedSequence,
              exit_success: result.exitCode === 0,
              ...(result.exitCode !== 0 && {
                exit_observation_version: 1,
                // Keep only a POSIX status; native error terminals (-1) and
                // any other returned value collapse to "other".
                exit_code:
                  Number.isInteger(result.exitCode) &&
                  result.exitCode >= 1 &&
                  result.exitCode <= 255
                    ? result.exitCode
                    : "other",
                ...nativePathStderrFields(result.stderr, result.exitCode),
              }),
              ...(failure === "non_absolute_output" && {
                stdout_shape_version: 1,
                stdout_shape: nativePathOutputShape(resolved),
              }),
              stdout_bytes: Buffer.byteLength(result.stdout, "utf8"),
              stderr_bytes: Buffer.byteLength(result.stderr, "utf8"),
            });
          } catch {
            // Diagnostics cannot replace the original guarded failure.
          }
        }
        const resolutionError = new NativePathResolutionError(
          failure,
          receiverMode
            ? {
                commandId: receipt?.commandId,
                receiverMode,
              }
            : undefined,
        );
        if (
          result.exitCode === 127 &&
          receipt?.terminal.type === "exit" &&
          this.connectionInfo.isDesktop === true &&
          normalizeSandboxPlatform(
            this.connectionInfo.osInfo?.platform ?? "",
          ) === "win32"
        ) {
          markWindowsPathConversionError(resolutionError);
        }
        throw receipt?.desktopStopUnconfirmed
          ? markDesktopStopUnconfirmed(resolutionError)
          : resolutionError;
      }
      nativePaths?.set(path, resolved);
      return resolved;
    }
    // cmd.exe has no MSYS mount table; preserve its established upload alias.
    if (path === "/tmp" || path.startsWith("/tmp/")) {
      return "C:\\temp" + path.slice(4).replace(/\//g, "\\");
    }
    const bashDrive = path.match(/^\/([A-Za-z])(?:\/(.*))?$/);
    if (bashDrive) {
      return `${bashDrive[1].toUpperCase()}:\\${(bashDrive[2] ?? "").replace(/\//g, "\\")}`;
    }
    return path.replace(/\//g, "\\");
  }

  /**
   * Escape a value for the target platform's shell.
   * Uses double quotes on Windows (cmd.exe), single quotes on POSIX.
   */
  private escapeForTarget(value: string): string {
    return escapeShellValue(
      value,
      this.isWindows() ? "win32" : this.connectionInfo.osInfo?.platform,
    );
  }

  /**
   * Convert a Windows path (`C:\temp\foo`) to its MSYS/git-bash form
   * (`/c/temp/foo`). Leaves POSIX paths untouched. Used when the remote
   * shell is git-bash on Windows — since PR #346, that's the default, so
   * cmd.exe syntax like `if not exist` and backslash paths break.
   */
  private static toBashPath(path: string): string {
    const drive = path.match(/^([A-Za-z]):[\\/](.*)$/);
    if (drive) {
      return `/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
    }
    return path.replace(/\\/g, "/");
  }

  // Cache for detected remote shell (git-bash vs cmd.exe on Windows)
  private shellKind: "bash" | "cmd" | null = null;

  /**
   * Detect whether the remote shell is bash (git-bash on Windows, or any
   * POSIX host) or cmd.exe. Cached per sandbox instance.
   *
   * Probe: `echo $BASH_VERSION` — cmd.exe echoes the literal variable while
   * POSIX shells either expand it (Bash) or emit an empty line (sh/dash/zsh).
   */
  async detectShell(
    signal?: AbortSignal,
    /** Set only by a local copy, to attribute a probe it actually issues. */
    copyRole?: LocalCopyRole,
    /** Caller-owned; receives only this call's own probe failure outcome. */
    observation?: AttachmentDownloadShellContextObservation,
    caller: DesktopShellCaller = "direct",
  ): Promise<"bash" | "cmd"> {
    signal?.throwIfAborted();
    if (this.shellKind) return this.shellKind;
    const declaredPlatform = this.connectionInfo.osInfo?.platform;
    // Older desktop clients did not publish osInfo. Probe those connections
    // instead of assuming Bash: a Windows cmd relay would otherwise receive
    // single-quoted signed URLs and split their `&` query fields into commands.
    if (declaredPlatform && !this.isWindows()) {
      this.shellKind = "bash";
      return "bash";
    }
    let probe: CommandResult;
    try {
      probe = await this.runSetupCommand("echo $BASH_VERSION", {
        setupProbe: "shell_detection",
        shellCaller: caller,
        signal,
        displayName: "",
        copyOwnerStage: copyRole && "shell_detection",
      });
    } catch (error) {
      if (observation) {
        observation.detectShellResult = "rejected";
        delete observation.detectShellTerminal;
      }
      throw error;
    }
    if (probe.exitCode !== 0) {
      const failure = this.persistenceErrorForCommand(
        "Failed to detect local shell",
        probe,
      );
      if (observation) {
        observation.detectShellResult =
          probe.exitCode === -1
            ? "nonzero_exit_minus_one"
            : "nonzero_exit_other";
        const receipt =
          probe.exitCode === -1 ? this.commandReceipts.get(probe) : undefined;
        if (receipt) observation.detectShellTerminal = { ...receipt.terminal };
        else delete observation.detectShellTerminal;
        if (
          this.connectionInfo.isDesktop === true &&
          receipt?.terminal.type === "error"
        ) {
          const windowsReported =
            normalizeSandboxPlatform(declaredPlatform ?? "") === "win32";
          if (
            receipt.desktopShellSpawnHint === "code_267" &&
            this.workingDirectory &&
            windowsReported
          ) {
            markWindowsProjectFolderError(failure);
          }
          try {
            // Join only the exact probe receipt to existing native ACKs.
            // Keep the identifier out of the attachment error and its metadata.
            phLogger.info("attachment_download_desktop_shell_probe_error", {
              diagnostic_version: 1,
              service: this.getRelayTrafficSource(),
              trigger_run_id: this.triggerRunId,
              command_id: receipt.commandId,
              // Shell detection uses the default cwd. An OS code alone
              // cannot tell us if a project folder was supplied or exists.
              ...(receipt.desktopShellSpawnHint && {
                shell_spawn_os_code_v1: receipt.desktopShellSpawnHint,
                shell_spawn_cwd_supplied_v1:
                  typeof this.workingDirectory === "string",
                shell_spawn_windows_reported_v1: windowsReported,
              }),
            });
          } catch {
            // Correlation logging must not change the attachment failure.
          }
        }
      }
      throw failure;
    }
    this.shellKind = probe.stdout.trim() === "$BASH_VERSION" ? "cmd" : "bash";
    return this.shellKind;
  }

  /** In-flight source shell detections only; removed before any copy resumes. */
  private readonly copyBatchShellDetections = new WeakMap<
    object,
    {
      callerSignal: AbortSignal | undefined;
      deadlineAt: number | undefined;
      detection: Promise<unknown>;
    }
  >();

  /**
   * Let overlapping copies of one batch wait for one shell detection. The
   * first copy's setup signal owns the command; copies that could be stopped
   * at another time are not joined and detect the shell themselves. A failure
   * fails every waiting copy with its own error and is never remembered.
   */
  private async detectCopyBatchShell(
    batch: object,
    callerSignal: AbortSignal | undefined,
    deadlineAt: number | undefined,
    setupSignal: AbortSignal | undefined,
  ): Promise<void> {
    if (this.shellKind) return;
    const inFlight = this.copyBatchShellDetections.get(batch);
    if (!inFlight) {
      const detection = this.detectShell(
        setupSignal,
        "source",
        undefined,
        "shell_context",
      ).finally(() => this.copyBatchShellDetections.delete(batch));
      this.copyBatchShellDetections.set(batch, {
        callerSignal,
        deadlineAt,
        detection,
      });
      await detection;
      return;
    }
    if (
      inFlight.callerSignal !== callerSignal ||
      inFlight.deadlineAt !== deadlineAt
    )
      return;
    try {
      // Like a copy's own probe, this settles only after an aborted command's
      // cancellation is confirmed or fails.
      await inFlight.detection;
    } catch (error) {
      if (!(error instanceof AttachmentCommandCleanupError))
        setupSignal?.throwIfAborted();
      throw ownShellDetectionError(error);
    }
  }

  private async runSetupCommand(
    command: string,
    options: {
      /** Required: names this call site on a Desktop error-frame warning. */
      setupProbe: DesktopSetupProbe;
      shellCaller?: DesktopShellCaller;
      displayName?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      /** Reused by each attempt; every attempt is its own command. */
      copyOwnerStage?: AttachmentLocalCopyOwnerStage;
      /** The Windows path conversion only reads the shell mount mapping. */
      retryReturnedNativeTimeout?: boolean;
    },
  ): Promise<CommandResult> {
    let nativeTimeoutCommandId: string | undefined;
    for (let attempt = 1; attempt <= SETUP_COMMAND_MAX_ATTEMPTS; attempt++) {
      try {
        const result = await runAttachmentCommand(
          this,
          command,
          options.signal,
          {
            timeoutMs: options.timeoutMs ?? SETUP_COMMAND_TIMEOUT_MS,
            displayName: options.displayName ?? "",
          },
          options.copyOwnerStage,
          "sandbox_setup",
          options.setupProbe,
          options.shellCaller,
        );
        options.signal?.throwIfAborted();
        const receipt = this.commandReceipts.get(result);
        if (nativeTimeoutCommandId && receipt) {
          receipt.retryOfNativeTimeout = nativeTimeoutCommandId;
        }
        if (
          attempt === SETUP_COMMAND_MAX_ATTEMPTS ||
          !options.retryReturnedNativeTimeout ||
          !receipt?.desktopNativeCommandTimedOut
        )
          return result;
        nativeTimeoutCommandId = receipt.commandId;
        // A new invocation still goes through Desktop’s stop fence.
        console.warn(
          "[centrifugo-setup] Windows path conversion timed out, retrying once",
        );
      } catch (error) {
        throwIfAttachmentAborted(options.signal, error);
        if (
          attempt === SETUP_COMMAND_MAX_ATTEMPTS ||
          !isTransientCommandTimeoutError(error)
        ) {
          recordAttachmentCommandSetupAttempt(error, attempt);
          throw error;
        }
        console.warn(
          `[centrifugo-setup] command timeout on attempt ${attempt}/${SETUP_COMMAND_MAX_ATTEMPTS}, retrying: ${getErrorMessage(error)}`,
        );
      }
      await abortableDelay(
        SETUP_COMMAND_RETRY_DELAY_MS * attempt,
        options.signal,
      );
    }

    throw new Error("Setup command failed without returning a result");
  }

  /**
   * Shell-aware context bundle for file operations: resolves the remote
   * shell kind, converts a raw path to the form that shell expects, and
   * returns escaping helpers for paths and arbitrary shell values.
   *
   * Centralizes the branching that used to be duplicated across every
   * `files.*` method and `ensureDirectory`. A caller-owned `observation`
   * receives the call last entered; it never affects this context.
   */
  private async shellContext(
    rawPath: string,
    signal?: AbortSignal,
    observation?: AttachmentDownloadShellContextObservation,
    copyRole?: LocalCopyRole,
  ): Promise<{
    useBash: boolean;
    path: string;
    nativePath: string;
    escapePath: (value: string) => string;
    escapeValue: (value: string) => string;
  }> {
    if (observation) observation.stage = "detect_shell";
    const shell = await this.detectShell(
      signal,
      copyRole,
      observation,
      "shell_context",
    );
    signal?.throwIfAborted();
    const useBash = shell === "bash";
    if (observation) observation.stage = "native_path_conversion";
    const nativePath = await this.toNativePath(
      this.resolveWorkingPath(rawPath),
      copyRole === "source"
        ? "path_conversion_copy_source"
        : copyRole === "destination"
          ? "path_conversion_copy_destination"
          : "path_conversion_shell_path",
      signal,
      undefined,
      copyRole,
    );
    const path =
      useBash && this.isWindows()
        ? CentrifugoSandbox.toBashPath(nativePath)
        : nativePath;
    const escapePath = useBash
      ? (v: string) => CentrifugoSandbox.escapePath(v)
      : (v: string) => this.escapeForTarget(v);
    const escapeValue = useBash
      ? (v: string) => `'${v.replace(/'/g, "'\\''")}'`
      : (v: string) => this.escapeForTarget(v);
    return { useBash, path, nativePath, escapePath, escapeValue };
  }

  /**
   * Ensure a directory exists on the target, using the correct command for the shell.
   */
  private async ensureDirectory(
    dir: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!dir) return;
    const {
      useBash,
      path: shellDir,
      escapePath,
    } = await this.shellContext(dir, signal);
    const escaped = escapePath(shellDir);
    // cmd.exe mkdir creates parent dirs by default; use `if not exist` to
    // skip gracefully when it already exists without swallowing real errors.
    const command = useBash
      ? `mkdir -p ${escaped}`
      : `if not exist ${escaped} mkdir ${escaped}`;
    const result = await this.runFileCommand(command, {
      displayName: "",
      signal,
    });
    if (result.exitCode !== 0) {
      throw this.persistenceErrorForCommand(
        "Failed to create directory",
        result,
      );
    }
  }

  /** This relay's own `result` ended in a Desktop receiver's exact native
   * stop-unconfirmed `error` frame. Copies, output and other hosts are false. */
  isDesktopStopUnconfirmedResult(result: CommandResult): boolean {
    return this.commandReceipts.get(result)?.desktopStopUnconfirmed === true;
  }

  /** Closed exit label for this relay's own `result` only when it was settled
   * by a delivered `exit` frame with a positive status. Copies, canceled
   * results, `error` frames, success and invalid statuses are undefined. */
  deliveredExitCategory(
    result: CommandResult,
  ): DeliveredExitCategory | undefined {
    if (this.commandReceipts.get(result)?.terminal.type !== "exit")
      return undefined;
    const { exitCode } = result;
    if (!Number.isSafeInteger(exitCode) || exitCode <= 0) return undefined;
    return exitCode === 1 ||
      exitCode === 2 ||
      exitCode === 126 ||
      exitCode === 127
      ? `exit_${exitCode}`
      : "other_nonzero";
  }

  private persistenceErrorForCommand(message: string, result: CommandResult) {
    const error = persistenceCommandError(message, result);
    return this.isDesktopStopUnconfirmedResult(result)
      ? markDesktopStopUnconfirmed(error)
      : error;
  }

  // Cache for the detected HTTP client, and whether a probe found it.
  private httpClient: HttpClient | null = null;
  private httpClientProbePositive: boolean | undefined;
  private powerShellExecutable: string | undefined;
  private uploadReadDiagnosticStarted = false;

  private async diagnoseUploadReadFailure(path: string): Promise<void> {
    // Reserve before awaiting: concurrent and repeated failed files share one
    // metadata-only probe per adapter. Never read file contents or list folders.
    if (this.uploadReadDiagnosticStarted) return;
    this.uploadReadDiagnosticStarted = true;
    const escaped = CentrifugoSandbox.escapePath(path);
    const marker = "__HACKERAI_UPLOAD_READ_FLAGS__:";
    const command =
      `printf '${marker}'; ` +
      ["-e", "-f", "-r"]
        .map(
          (flag) =>
            `if test ${flag} ${escaped}; then printf 1; else printf 0; fi; `,
        )
        .join("") +
      "printf '\\n'";
    let probeStatus: "complete" | "invalid_response" | "unavailable" =
      "unavailable";
    let flags: boolean[] | null = null;
    try {
      const result = await this.commands.run(command, {
        timeoutMs: 2_000,
        displayName: "",
      });
      const match = result.stdout.match(
        /(?:^|\n)__HACKERAI_UPLOAD_READ_FLAGS__:([01])([01])([01])\r?(?:\n|$)/,
      );
      if (result.exitCode === 0 && match) {
        probeStatus = "complete";
        flags = match.slice(1).map((flag) => flag === "1");
      } else if (result.exitCode === 0) {
        probeStatus = "invalid_response";
      }
    } catch {
      // Diagnostics must not replace the upload failure or retry publication.
    }
    try {
      console.warn(
        "[centrifugo-http]",
        JSON.stringify({
          level: "warn",
          event: "sandbox_file_upload_input_diagnostic",
          sandbox_type: "desktop",
          platform: "posix",
          http_client: "curl",
          exit_code: 26,
          probe_status: probeStatus,
          input_exists: flags?.[0] ?? null,
          input_regular_file: flags?.[1] ?? null,
          // A confined curl process can still differ from this shell's view.
          input_readable_by_shell: flags?.[2] ?? null,
          native_file_relay: this.supportsNativeFileRelay(),
        }),
      );
    } catch {
      // Logging is optional; preserve the original redacted upload error.
    }
  }

  private throwIfAttachmentProbeStopUnconfirmed(result: CommandResult): void {
    if (this.isDesktopStopUnconfirmedResult(result)) {
      throw markDesktopStopUnconfirmed(new Error(STOP_UNCONFIRMED_MESSAGE));
    }
  }

  private async resolvePowerShellExecutable(
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (this.powerShellExecutable) return this.powerShellExecutable;
    // Cache only verified results: an in-flight probe belongs to its caller,
    // so Stop cannot cancel another transfer sharing this sandbox.
    const shell = await this.detectShell(
      signal,
      undefined,
      undefined,
      "powershell",
    );
    // Resolve on the selected computer, never against the worker's PATH.
    const candidates =
      shell === "bash"
        ? [
            "powershell.exe",
            "pwsh.exe",
            '"$(cygpath -u "${SYSTEMROOT:-${WINDIR:-C:/Windows}}")/System32/WindowsPowerShell/v1.0/powershell.exe"',
          ]
        : [
            "powershell",
            "pwsh",
            '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
          ];
    for (const executable of candidates) {
      const result = await this.runSetupCommand(
        `${executable} -NoLogo -NoProfile -NonInteractive -Command "Write-Output 'hackerai-powershell-ready'"`,
        {
          setupProbe: "powershell_detection",
          displayName: "",
          timeoutMs: 5_000,
          signal,
        },
      );
      signal?.throwIfAborted();
      this.throwIfAttachmentProbeStopUnconfirmed(result);
      if (
        result.exitCode === 0 &&
        result.stdout.trim() === "hackerai-powershell-ready"
      ) {
        this.powerShellExecutable = executable;
        return executable;
      }
    }
    throw new Error(
      "No supported Windows attachment transfer client is available. Install curl or PowerShell, or restore it to PATH.",
    );
  }

  private snapCurlFallbackSelected = false;

  private uploadNetworkProbeAttempted = false;

  private async diagnoseUploadNetworkFailure(
    uploadUrl: string,
    useBash: boolean,
    exitCode: 6 | 28 | 35 | 124 | -1,
  ): Promise<void> {
    try {
      if (this.uploadNetworkProbeAttempted) return;
      const shell: UploadProbeShell = this.isWindows()
        ? useBash
          ? "windows-bash"
          : "cmd"
        : "posix";
      const command = buildUploadNetworkProbeCommand(
        uploadUrl,
        shell,
        this.isWindows() && this.curlCaps?.sslNoRevoke === true,
      );
      if (!command) return;
      // Set before awaiting: concurrent uploads share this instance's budget.
      this.uploadNetworkProbeAttempted = true;
      let output: string | undefined;
      let commandExitCode: number | null = null;
      try {
        const result = await this.commands.run(command, {
          timeoutMs: 10_000,
          displayName: "",
        });
        output = result.stdout;
        if (
          Number.isSafeInteger(result.exitCode) &&
          result.exitCode >= 0 &&
          result.exitCode <= 255
        )
          commandExitCode = result.exitCode;
      } catch {
        // No retry: this measures connectivity, never repeats the upload.
      }
      console.warn(
        "[centrifugo-http]",
        JSON.stringify({
          level: "warn",
          event: "sandbox_file_upload_network_diagnostic",
          diagnostic_version: 1,
          sandbox_type: this.connectionInfo.isDesktop ? "desktop" : "local",
          platform: this.isWindows() ? "windows" : "posix",
          shell,
          upload_exit_code: exitCode,
          command_exit_code: commandExitCode,
          ...parseUploadNetworkProbe(output),
        }),
      );
    } catch {
      // Even a failed probe or logging sink must preserve the original error.
    }
  }

  // Cache for detected curl capabilities (probed once per sandbox).
  // --retry-all-errors requires curl >= 7.71.0
  // --retry-connrefused requires curl >= 7.52.0
  private curlCaps: {
    retryAllErrors: boolean;
    retryConnrefused: boolean;
    sslNoRevoke: boolean;
  } | null = null;

  private async detectCurlCaps(
    signal?: AbortSignal,
    /** False when asked before curl is selected: a missing curl also answers,
     * so the caller keeps the answer only once curl is the client. */
    remember = true,
  ): Promise<{
    retryAllErrors: boolean;
    retryConnrefused: boolean;
    sslNoRevoke: boolean;
  }> {
    let caps: NonNullable<typeof this.curlCaps>;
    signal?.throwIfAborted();
    if (this.curlCaps) return this.curlCaps;
    try {
      const probe = await this.runSetupCommand("curl --help all 2>&1", {
        setupProbe: "curl_capabilities",
        signal,
        displayName: "",
      });
      this.throwIfAttachmentProbeStopUnconfirmed(probe);
      const help = probe.stdout || "";
      caps = {
        retryAllErrors: help.includes("--retry-all-errors"),
        retryConnrefused: help.includes("--retry-connrefused"),
        sslNoRevoke: help.includes("--ssl-no-revoke"),
      };
    } catch (error) {
      throwIfAttachmentAborted(signal, error);
      if (isDesktopStopUnconfirmed(error)) throw error;
      caps = {
        retryAllErrors: false,
        retryConnrefused: false,
        sslNoRevoke: false,
      };
    }
    if (remember) this.curlCaps = caps;
    return caps;
  }

  /**
   * Detect an available HTTP client for the target platform.
   * Alpine Linux uses wget by default, most other distros have curl.
   * Windows falls back to PowerShell when curl.exe is unavailable.
   */
  private async detectHttpClient(
    signal?: AbortSignal,
    /** Owned by one transfer; set as this call selects, before it returns. */
    observation?: { selection?: AttachmentClientSelection },
  ): Promise<HttpClient> {
    signal?.throwIfAborted();
    if (this.httpClient) {
      // A cache without recorded provenance stays unattributed.
      if (observation && this.httpClientProbePositive !== undefined)
        observation.selection = this.httpClientProbePositive
          ? "cached_probe_positive"
          : "cached_unverified_default";
      return this.httpClient;
    }
    const select = (client: HttpClient, probePositive: boolean) => {
      this.httpClient = client;
      this.httpClientProbePositive = probePositive;
      if (observation)
        observation.selection = probePositive
          ? "current_probe_positive"
          : "current_unverified_default";
      return client;
    };

    // Most supported Windows versions bundle curl.exe, but hardened or older
    // installations can omit it. Probe with syntax matching the selected
    // shell, then fall back to Windows PowerShell's HTTP client.
    if (this.isWindows()) {
      const shell = await this.detectShell(
        signal,
        undefined,
        undefined,
        "http_client",
      );
      const curlCheck = await this.runSetupCommand(
        shell === "bash" ? "command -v curl || true" : "where curl 2>nul",
        { setupProbe: "curl_detection", displayName: "", signal },
      );
      this.throwIfAttachmentProbeStopUnconfirmed(curlCheck);
      if (
        curlCheck.exitCode === 0 &&
        /curl(?:\.exe)?/i.test(curlCheck.stdout)
      ) {
        return select("curl", true);
      }

      await this.resolvePowerShellExecutable(signal);
      return select("powershell", true);
    }

    const curlCheck = await this.runSetupCommand("command -v curl || true", {
      setupProbe: "curl_detection",
      displayName: "",
      signal,
    });
    this.throwIfAttachmentProbeStopUnconfirmed(curlCheck);
    const curlPath = curlCheck.stdout.trim().split(/\s+/)[0] ?? "";
    // Strict Snap packages use a private /tmp mount namespace. A shell probe
    // can report the destination writable while Snap curl still cannot open
    // that same host path, so prefer the already-supported wget when present.
    if (curlPath && !curlPath.endsWith("/snap/bin/curl")) {
      return select("curl", true);
    }

    const wgetCheck = await this.runSetupCommand("command -v wget || true", {
      setupProbe: "wget_detection",
      displayName: "",
      signal,
    });
    this.throwIfAttachmentProbeStopUnconfirmed(wgetCheck);
    if (wgetCheck.stdout.includes("wget")) {
      if (curlPath.endsWith("/snap/bin/curl")) {
        this.snapCurlFallbackSelected = true;
        console.warn(
          "[centrifugo-http]",
          JSON.stringify({
            level: "warn",
            event: "centrifugo_http_client_fallback_selected",
            service: "web",
            environment:
              process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
            timestamp: new Date().toISOString(),
            trace_id: this.connectionInfo.connectionId,
            user_id: this.userId,
            connection_id: this.connectionInfo.connectionId,
            from_client: "curl",
            from_package: "snap",
            to_client: "wget",
            reason: "snap_filesystem_confinement",
          }),
        );
      }
      return select("wget", true);
    }

    // Snap curl found without wget is still a positive probe.
    if (curlPath) {
      return select("curl", true);
    }

    return select("curl", false);
  }

  private static encodePowerShellValue(value: string): string {
    const encoded = Buffer.from(value, "utf8").toString("base64");
    return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`;
  }

  /** Split UTF-8 text on surrogate-safe boundaries so each JSON string fits maxJsonBytes. */
  private static splitStringByJsonByteBudget(
    content: string,
    maxJsonBytes: number,
  ): string[] {
    if (content.length === 0) return [""];
    if (
      content.length * 6 <= maxJsonBytes ||
      Buffer.byteLength(JSON.stringify(content), "utf8") <= maxJsonBytes
    ) {
      return [content];
    }
    const chunks: string[] = [];
    let offset = 0;
    while (offset < content.length) {
      let low = 1;
      let high = Math.min(content.length - offset, maxJsonBytes);
      let best = 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        let end = offset + mid;
        // Keep UTF-16 surrogate pairs together when cutting mid-string.
        if (
          end < content.length &&
          content.charCodeAt(end - 1) >= 0xd800 &&
          content.charCodeAt(end - 1) <= 0xdbff
        ) {
          end = end + 1 <= content.length ? end + 1 : end - 1;
        }
        const slice = content.slice(offset, end);
        if (Buffer.byteLength(JSON.stringify(slice), "utf8") <= maxJsonBytes) {
          best = end - offset;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      chunks.push(content.slice(offset, offset + best));
      offset += best;
    }
    return chunks;
  }

  /** Execute one file mutation without retrying partially completed writes. */
  private async runFileCommand(
    command: string,
    options: {
      displayName?: string;
      signal?: AbortSignal;
      stdin?: string | Buffer;
    },
  ): Promise<CommandResult> {
    const { signal, ...commandOptions } = options;
    const result = await runAttachmentCommand(
      this,
      command,
      signal,
      commandOptions,
    );
    signal?.throwIfAborted();
    return result;
  }

  /** Give temporary-file cleanup its own bounded lifetime after user cancellation. */
  private async cleanupTransferFile(path: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await this.files.remove(path, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async preparePowerShellCommand(
    script: string,
    signal?: AbortSignal,
  ): Promise<{ command: string; cleanup: () => Promise<void> }> {
    signal?.throwIfAborted();
    const executable = await this.resolvePowerShellExecutable(signal);
    const scriptName = `hackerai-transfer-${crypto.randomUUID()}.ps1`;
    // Native Desktop writes enforce the selected project root. Stage helper
    // scripts there too, rather than attempting an out-of-project temp write.
    const scriptPath = this.workingDirectory
      ? scriptName
      : `/tmp/${scriptName}`;
    const nativeScriptPath = await this.toNativePath(
      this.resolveWorkingPath(scriptPath),
      "path_conversion_transfer_script",
      signal,
    );
    try {
      // files.write already chunks legacy cmd.exe writes below its command
      // length limit and uses the native file relay when the client supports it.
      await this.files.write(nativeScriptPath, script, { signal });
      const { path, escapePath } = await this.shellContext(
        nativeScriptPath,
        signal,
      );
      return {
        command: `${executable} -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${escapePath(path)}`,
        cleanup: async () => {
          await this.cleanupTransferFile(nativeScriptPath);
        },
      };
    } catch (error) {
      await this.cleanupTransferFile(nativeScriptPath).catch(() => undefined);
      throw error;
    }
  }

  private async statNativeFile(
    rawPath: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<FileStatResultMessage> {
    return this.runFileRequest<FileStatResultMessage>(
      { type: "file_stat", path: rawPath },
      new Set(["file_stat_result"]),
      options?.timeoutMs ?? 30000,
      options?.signal,
    );
  }

  private async readNativeTextFile(
    rawPath: string,
    options: {
      range?: [number, number];
      maxFullBytes?: number;
      maxResultBytes?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<FileReadResultMessage> {
    return this.runFileRequest<FileReadResultMessage>(
      {
        type: "file_read",
        path: rawPath,
        ...(options.range ? { range: options.range } : {}),
        ...(typeof options.maxFullBytes === "number"
          ? { maxFullBytes: options.maxFullBytes }
          : {}),
        ...(typeof options.maxResultBytes === "number"
          ? { maxResultBytes: options.maxResultBytes }
          : {}),
      },
      new Set(["file_read_result"]),
      options.timeoutMs ?? 120000,
      options.signal,
    );
  }

  private async writeNativeFile(
    rawPath: string,
    content: string | Buffer | ArrayBuffer,
    signal?: AbortSignal,
  ): Promise<void> {
    if (typeof content === "string") {
      if (
        Buffer.byteLength(content, "utf8") <=
        CentrifugoSandbox.MAX_NATIVE_FILE_MESSAGE_CHARS
      ) {
        await this.runFileRequest<FileOkMessage>(
          {
            type: "file_write",
            path: rawPath,
            content,
          },
          new Set(["file_ok"]),
          120000,
          signal,
        );
        return;
      }
      if (this.supportsOperationChannels()) {
        // Normalize lone UTF-16 surrogates to U+FFFD (matching Buffer.from UTF-8
        // on the base64 path) so Rust serde_json does not reject the payload.
        const chunks = CentrifugoSandbox.splitStringByJsonByteBudget(
          content.toWellFormed(),
          CentrifugoSandbox.MAX_ISOLATED_NATIVE_FILE_JSON_BYTES,
        );
        await this.sendNativeTextChunks(rawPath, chunks, "file_write", signal);
        return;
      }
    }

    const encodedContent =
      typeof content === "string"
        ? Buffer.from(content, "utf8").toString("base64")
        : content instanceof ArrayBuffer
          ? Buffer.from(content).toString("base64")
          : content.toString("base64");

    if (encodedContent.length === 0) {
      await this.runFileRequest<FileOkMessage>(
        {
          type: "file_write",
          path: rawPath,
          content: "",
          isBase64: true,
        },
        new Set(["file_ok"]),
        120000,
        signal,
      );
      return;
    }

    await this.sendNativeBase64Chunks(
      rawPath,
      encodedContent,
      "file_write",
      signal,
    );
  }

  private async sendNativeTextChunks(
    rawPath: string,
    chunks: readonly string[],
    firstChunkType: "file_write" | "file_append",
    signal?: AbortSignal,
  ): Promise<void> {
    const nativePaths = new Map<string, string>();
    const totalChunks = chunks.length;
    for (let index = 0; index < totalChunks; index++) {
      try {
        await this.runFileRequest<FileOkMessage>(
          {
            type: index === 0 ? firstChunkType : "file_append",
            path: rawPath,
            content: chunks[index],
          },
          new Set(["file_ok"]),
          120000,
          signal,
          nativePaths,
        );
      } catch (error) {
        if (totalChunks === 1) throw error;
        throw new IncompleteFileWriteError(
          index,
          totalChunks,
          firstChunkType === "file_write" ? "write" : "append",
          { cause: error },
        );
      }
    }
  }

  private async sendNativeBase64Chunks(
    rawPath: string,
    encodedContent: string,
    firstChunkType: "file_write" | "file_append",
    signal?: AbortSignal,
  ): Promise<void> {
    // Pin successful mount resolutions only for this write, including its root.
    // This avoids per-chunk relay probes without reusing stale mounts on a later
    // operation or replacement connection, or redirecting an append mid-write.
    const nativePaths = new Map<string, string>();
    const chunkSize = this.supportsOperationChannels()
      ? CentrifugoSandbox.MAX_ISOLATED_NATIVE_FILE_JSON_BYTES
      : CentrifugoSandbox.MAX_NATIVE_FILE_MESSAGE_CHARS;
    const totalChunks = Math.ceil(encodedContent.length / chunkSize);
    for (let index = 0; index < totalChunks; index++) {
      const offset = index * chunkSize;
      try {
        await this.runFileRequest<FileOkMessage>(
          {
            type: index === 0 ? firstChunkType : "file_append",
            path: rawPath,
            content: encodedContent.slice(offset, offset + chunkSize),
            isBase64: true,
          },
          new Set(["file_ok"]),
          120000,
          signal,
          nativePaths,
        );
      } catch (error) {
        // A single message either applied or did not; a sequence that stopped
        // partway has an unknown result on disk, even at its first chunk.
        if (totalChunks === 1) throw error;
        throw new IncompleteFileWriteError(
          index,
          totalChunks,
          firstChunkType === "file_write" ? "write" : "append",
          { cause: error },
        );
      }
    }
  }

  private async appendNativeTextFile(
    rawPath: string,
    content: string,
  ): Promise<void> {
    if (
      Buffer.byteLength(content, "utf8") <=
      CentrifugoSandbox.MAX_NATIVE_FILE_MESSAGE_CHARS
    ) {
      await this.runFileRequest<FileOkMessage>(
        {
          type: "file_append",
          path: rawPath,
          content,
        },
        new Set(["file_ok"]),
        120000,
      );
      return;
    }

    if (this.supportsOperationChannels()) {
      const chunks = CentrifugoSandbox.splitStringByJsonByteBudget(
        content.toWellFormed(),
        CentrifugoSandbox.MAX_ISOLATED_NATIVE_FILE_JSON_BYTES,
      );
      await this.sendNativeTextChunks(rawPath, chunks, "file_append");
      return;
    }

    await this.sendNativeBase64Chunks(
      rawPath,
      Buffer.from(content, "utf8").toString("base64"),
      "file_append",
    );
  }

  private async removeNativeFile(
    rawPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.runFileRequest<FileOkMessage>(
      { type: "file_remove", path: rawPath },
      new Set(["file_ok"]),
      30000,
      signal,
    );
  }

  private async listNativeFiles(
    rawPath: string,
  ): Promise<Array<{ name: string }>> {
    const result = await this.runFileRequest<FileListResultMessage>(
      { type: "file_list", path: rawPath },
      new Set(["file_list_result"]),
      30000,
    );
    return result.entries;
  }

  files = {
    stat: async (
      rawPath: string,
      options?: { signal?: AbortSignal; timeoutMs?: number },
    ): Promise<FileStatResultMessage> => {
      return this.statNativeFile(rawPath, options);
    },

    readText: async (
      rawPath: string,
      options?: {
        range?: [number, number];
        maxFullBytes?: number;
        maxResultBytes?: number;
        signal?: AbortSignal;
        timeoutMs?: number;
      },
    ): Promise<FileReadResultMessage> => {
      return this.readNativeTextFile(rawPath, options);
    },

    append: async (rawPath: string, content: string): Promise<void> => {
      if (this.supportsNativeFileMutations()) {
        await this.appendNativeTextFile(rawPath, content);
        return;
      }

      const existingContent = await this.files.read(rawPath).catch(() => "");
      await this.files.write(rawPath, existingContent + content);
    },

    write: async (
      rawPath: string,
      content: string | Buffer | ArrayBuffer,
      options?: { signal?: AbortSignal },
    ): Promise<void> => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      if (this.supportsNativeFileMutations()) {
        try {
          await this.writeNativeFile(rawPath, content, signal);
        } catch (error) {
          throwIfAttachmentAborted(signal, error);
          throw error;
        }
        signal?.throwIfAborted();
        return;
      }

      const { useBash, path, nativePath, escapePath, escapeValue } =
        await this.shellContext(rawPath, signal);
      const fileName = getSandboxFileName(path, this.isWindows());
      const escapedPath = escapePath(path);
      // Legacy Windows relays may launch Bash through cmd.exe, whose command
      // line limit applies even though the inner shell accepts POSIX syntax.
      const commandBudget = this.isWindows()
        ? CentrifugoSandbox.MAX_CMD_CHUNK_SIZE
        : CentrifugoSandbox.MAX_POSIX_FILE_COMMAND_BYTES;
      const overhead = Buffer.byteLength(
        `printf '%s' "" | base64 -d >> ${escapedPath}`,
        "utf8",
      );
      const chunkSize = Math.floor((commandBudget - overhead) / 4) * 4;
      if (useBash && chunkSize < 4) {
        // Reject before even issuing mkdir with an oversized path argument.
        throw new Error("File path exceeds the local file command limit");
      }

      // Use the resolved parent so mkdir and the write target the same mount.
      const dir = this.parentDir(nativePath);
      if (useBash && this.supportsCommandStdin()) {
        const mkdirPrefix = dir
          ? await (async () => {
              const { path: shellDir, escapePath: escapeDir } =
                await this.shellContext(dir, signal);
              return `mkdir -p ${escapeDir(shellDir)} && `;
            })()
          : "";
        if (typeof content === "string") {
          const chunks = CentrifugoSandbox.splitStringByJsonByteBudget(
            content,
            CentrifugoSandbox.MAX_POSIX_STDIN_TEXT_JSON_BYTES,
          );
          for (let index = 0; index < chunks.length; index++) {
            const command =
              index === 0
                ? `${mkdirPrefix}cat > ${escapedPath}`
                : `cat >> ${escapedPath}`;
            const result = await this.runFileCommand(command, {
              displayName: index === 0 ? `Writing: ${fileName}` : "",
              signal,
              stdin: chunks[index],
            });
            if (result.exitCode !== 0) {
              throw this.persistenceErrorForCommand(
                "Failed to write file",
                result,
              );
            }
          }
          return;
        }

        const bytes =
          content instanceof ArrayBuffer ? Buffer.from(content) : content;
        const step = CentrifugoSandbox.MAX_POSIX_STDIN_BINARY_BYTES;
        for (
          let offset = 0;
          offset < bytes.length || offset === 0;
          offset += step
        ) {
          const slice = bytes.subarray(offset, offset + step);
          const command =
            offset === 0
              ? `${mkdirPrefix}cat > ${escapedPath}`
              : `cat >> ${escapedPath}`;
          const result = await this.runFileCommand(command, {
            displayName: offset === 0 ? `Writing: ${fileName}` : "",
            signal,
            stdin: slice,
          });
          if (result.exitCode !== 0) {
            throw this.persistenceErrorForCommand(
              "Failed to write file",
              result,
            );
          }
        }
        return;
      }

      if (dir) {
        await this.ensureDirectory(dir, signal);
      }

      let contentStr: string;
      let isBinary = false;

      if (typeof content === "string") {
        contentStr = content;
      } else if (content instanceof ArrayBuffer) {
        contentStr = Buffer.from(content).toString("base64");
        isBinary = true;
      } else {
        contentStr = content.toString("base64");
        isBinary = true;
      }

      if (!useBash) {
        // Windows cmd.exe: use certutil to decode base64
        const b64 = isBinary
          ? contentStr
          : Buffer.from(contentStr).toString("base64");

        // Chunk to stay within cmd.exe's ~8191 char command line limit.
        const chunkSize = CentrifugoSandbox.MAX_CMD_CHUNK_SIZE;
        const chunks: string[] = [];
        if (b64.length > chunkSize) {
          for (let i = 0; i < b64.length; i += chunkSize) {
            chunks.push(b64.slice(i, i + chunkSize));
          }
        } else {
          chunks.push(b64);
        }

        // Write base64 to temp file, then certutil -decode to target
        // certutil adds header/footer lines, so we write raw base64 via echo
        const tempFileId = Date.now();
        const tempFile = this.escapeForTarget(`${path}.b64tmp.${tempFileId}`);
        try {
          for (let i = 0; i < chunks.length; i++) {
            const operator = i === 0 ? ">" : ">>";
            const result = await this.runFileCommand(
              `echo ${chunks[i]} ${operator} ${tempFile}`,
              { displayName: i === 0 ? `Writing: ${fileName}` : "", signal },
            );
            if (result.exitCode !== 0) {
              throw this.persistenceErrorForCommand(
                "Failed to write file",
                result,
              );
            }
          }
          // files.write replaces existing checkpoints, as the native and POSIX paths do.
          // certutil otherwise fails with ERROR_FILE_EXISTS on the second write.
          const decodeResult = await this.runFileCommand(
            `certutil -f -decode ${tempFile} ${escapedPath} >nul`,
            { displayName: "", signal },
          );
          if (decodeResult.exitCode !== 0) {
            throw this.persistenceErrorForCommand(
              "Failed to decode file",
              decodeResult,
            );
          }
        } finally {
          // Cleanup must not replace certutil's write status with del's status.
          await this.cleanupTransferFile(`${path}.b64tmp.${tempFileId}`).catch(
            () => undefined,
          );
        }
      } else {
        const literalCommand = isBinary
          ? undefined
          : `printf '%s' ${escapeValue(contentStr)} > ${escapedPath}`;
        if (
          literalCommand &&
          Buffer.byteLength(literalCommand, "utf8") <= commandBudget
        ) {
          const result = await this.runFileCommand(literalCommand, {
            displayName: `Writing: ${fileName}`,
            signal,
          });
          if (result.exitCode !== 0) {
            throw this.persistenceErrorForCommand(
              "Failed to write file",
              result,
            );
          }
          return;
        }

        // Encode large text as well as binary data. Chunking base64 on a
        // multiple of four preserves UTF-8 bytes and avoids shell expansion.
        const encoded = isBinary
          ? contentStr
          : Buffer.from(contentStr, "utf8").toString("base64");
        for (
          let offset = 0;
          offset < encoded.length || offset === 0;
          offset += chunkSize
        ) {
          const chunk = encoded.slice(offset, offset + chunkSize);
          const operator = offset === 0 ? ">" : ">>";
          const result = await this.runFileCommand(
            `printf '%s' "${chunk}" | base64 -d ${operator} ${escapedPath}`,
            { displayName: offset === 0 ? `Writing: ${fileName}` : "", signal },
          );
          if (result.exitCode !== 0) {
            throw this.persistenceErrorForCommand(
              "Failed to write file",
              result,
            );
          }
        }
      }
    },

    read: async (rawPath: string): Promise<string> => {
      if (this.supportsNativeFileRelay()) {
        const payload = await this.readNativeTextFile(rawPath);
        if (payload.tooLarge) {
          throw new Error(`File is too large to read in full: ${rawPath}`);
        }
        return payload.content ?? "";
      }

      const { useBash, path, escapePath } = await this.shellContext(rawPath);
      const fileName = getSandboxFileName(path, this.isWindows());
      const escaped = escapePath(path);
      // cmd.exe uses `type`, bash uses `cat`
      const command = useBash ? `cat ${escaped}` : `type ${escaped}`;
      const result = await this.commands.run(command, {
        displayName: `Reading: ${fileName}`,
      });
      if (result.exitCode !== 0) {
        throw new Error(`Failed to read file: ${result.stderr}`);
      }
      return result.stdout;
    },

    copyLocal: async (
      sourceRawPath: string,
      destRawPath: string,
      options?: {
        signal?: AbortSignal;
        /** Absolute epoch ms bounding only read-only shell/path setup. */
        setupDeadlineAt?: number;
        /** Opaque identity of one staging batch. Its overlapping copies with
         * this same signal and deadline ask which shell runs only once. */
        batch?: object;
      },
    ): Promise<void> => {
      options?.signal?.throwIfAborted();
      const deadlineAt = options?.setupDeadlineAt;
      let setupSignal = options?.signal;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      if (deadlineAt !== undefined) {
        const expired = new AbortController();
        const expire = () =>
          expired.abort(new AttachmentLocalCopySetupDeadlineError());
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs > 0) deadlineTimer = setTimeout(expire, remainingMs);
        else expire();
        // A caller's Stop that is already pending keeps its own reason.
        setupSignal = options?.signal
          ? AbortSignal.any([options.signal, expired.signal])
          : expired.signal;
      }
      // The deadline bounds only these read-only shell/path probes. Each
      // role attributes only the setup commands it actually issues.
      const [sourceCtx, destCtx] = await (async () => {
        try {
          if (options?.batch)
            await this.detectCopyBatchShell(
              options.batch,
              options.signal,
              deadlineAt,
              setupSignal,
            );
          const source = await this.shellContext(
            sourceRawPath,
            setupSignal,
            undefined,
            "source",
          );
          const destination = await this.shellContext(
            destRawPath,
            setupSignal,
            undefined,
            "destination",
          );
          // Never start the write once the setup budget is spent.
          setupSignal?.throwIfAborted();
          return [source, destination] as const;
        } finally {
          clearTimeout(deadlineTimer);
        }
      })();
      // A resolved probe can resume before an overdue timer callback.
      options?.signal?.throwIfAborted();
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw new AttachmentLocalCopySetupDeadlineError();
      }
      const fileName = getSandboxFileName(destCtx.path, this.isWindows());
      const dir = this.parentDir(destCtx.path);

      // cmd.exe treats the rest of the line as the IF body; group it so an
      // existing directory cannot also skip the copy.
      const mkdirPart = !dir
        ? ""
        : destCtx.useBash
          ? `mkdir -p ${destCtx.escapePath(dir)} &&`
          : `(if not exist ${destCtx.escapePath(dir)} mkdir ${destCtx.escapePath(dir)}) &&`;
      const copyPart = destCtx.useBash
        ? `cp -f ${sourceCtx.escapePath(sourceCtx.path)} ${destCtx.escapePath(destCtx.path)}`
        : `copy /Y ${sourceCtx.escapePath(sourceCtx.path)} ${destCtx.escapePath(destCtx.path)} >nul`;

      // One combined mutation; never split into separate directory/copy stages.
      const result = await runAttachmentCommand(
        this,
        `${mkdirPart} ${copyPart}`,
        options?.signal,
        {
          displayName: `Preparing: ${fileName}`,
        },
        "directory_and_copy",
      );
      options?.signal?.throwIfAborted();
      if (result.exitCode !== 0) {
        const failureDetail =
          result.stderr || result.stdout || `exit status ${result.exitCode}`;
        const copyError = Object.assign(
          new Error(`Failed to prepare local file: ${failureDetail}`),
          { exitCode: result.exitCode },
        );
        if (this.isDesktopStopUnconfirmedResult(result))
          markDesktopStopUnconfirmed(copyError);
        throw recordLocalCopyFailure(copyError, {
          shell: destCtx.useBash ? "bash" : "cmd",
          receiverMode: () => this.receiverMode(),
          sourcePath: sourceCtx.path,
          destinationPath: destCtx.path,
          stderr: result.stderr,
          // Only this relay's returned result has a receipt.
          receipt: this.commandReceipts.get(result),
        });
      }
    },

    remove: async (
      rawPath: string,
      options?: { signal?: AbortSignal },
    ): Promise<void> => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      if (this.supportsNativeFileRelay()) {
        await this.removeNativeFile(rawPath, signal);
        return;
      }

      const { useBash, path, escapePath } = await this.shellContext(
        rawPath,
        signal,
      );
      const fileName = getSandboxFileName(path, this.isWindows());
      const escaped = escapePath(path);
      // cmd.exe: try both del (files) and rmdir (dirs) to handle either case
      const command = useBash
        ? `rm -rf ${escaped}`
        : `del /q /f ${escaped} 2>nul & rmdir /s /q ${escaped} 2>nul`;
      const result = await this.runFileCommand(command, {
        displayName: `Removing: ${fileName}`,
        signal,
      });
      // Under cmd.exe, if both del and rmdir fail the path didn't exist — that's OK for rm -rf semantics
      if (useBash && result.exitCode !== 0) {
        throw new Error(`Failed to remove file: ${result.stderr}`);
      }
    },

    list: async (rawPath: string = "/"): Promise<{ name: string }[]> => {
      if (this.supportsNativeFileRelay()) {
        return this.listNativeFiles(rawPath);
      }

      const { useBash, path, escapePath } = await this.shellContext(rawPath);
      const dirName = path.split(/[/\\]/).pop() || path;
      const escaped = escapePath(path);
      // cmd.exe: `dir /b /a-d` lists files only (no dirs), one per line
      const command = useBash
        ? `find ${escaped} -maxdepth 1 -type f 2>/dev/null || true`
        : `dir /b /a-d ${escaped} 2>nul`;
      const result = await this.commands.run(command, {
        displayName: `Listing: ${dirName}`,
      });
      if (result.exitCode !== 0) return [];

      return result.stdout
        .split("\n")
        .filter(Boolean)
        .map((name) => {
          // cmd.exe `dir /b` returns relative names; prepend the directory path.
          // bash `find` already returns full paths, so only rewrite under cmd.
          if (!useBash && !name.startsWith(path)) {
            const sep = path.endsWith("/") || path.endsWith("\\") ? "" : "/";
            return { name: `${path}${sep}${name.trim()}` };
          }
          return { name: name.trim() };
        });
    },

    downloadFromUrl: async (
      url: string,
      rawPath: string,
      options?: { signal?: AbortSignal },
    ): Promise<void> => {
      let phase: AttachmentDownloadBoundary["phase"] = "entry";
      let diagnosticAttempt = 0;
      let resultState: AttachmentDownloadBoundary["resultState"] =
        "not_observed";
      const shellContextObservation: AttachmentDownloadShellContextObservation =
        {};
      try {
        const signal = options?.signal;
        signal?.throwIfAborted();
        phase = "validate_url";
        validateDownloadUrl(url);
        // When the shell is git-bash (default on Windows since PR #346),
        // emit POSIX syntax with MSYS-form paths. cmd.exe syntax like
        // `if not exist` breaks under bash and leaves the target dir missing,
        // causing curl to fail with the Windows "invalid filename syntax" error.
        phase = "shell_context";
        // Every other question is worded for the shell, so ask this one alone.
        if (!this.shellKind) {
          shellContextObservation.stage = "detect_shell";
          await this.detectShell(
            signal,
            undefined,
            shellContextObservation,
            "shell_context",
          );
        }
        // This call's own selection; later awaits and concurrent transfers
        // sharing the adapter cache cannot change it.
        const clientObservation: { selection?: AttachmentClientSelection } = {};
        // Each question is its own relay round trip, so ask them together. Keep
        // them separate commands: "curl: command not found" from the options
        // question must not read as an installed curl. All of them end before
        // any answer is used, so a failure or Stop leaves none running.
        const [contextAnswer, clientAnswer, capsAnswer] =
          await Promise.allSettled([
            this.shellContext(rawPath, signal, shellContextObservation),
            this.detectHttpClient(signal, clientObservation),
            this.httpClient && this.httpClient !== "curl"
              ? null
              : this.detectCurlCaps(signal, false),
          ]);
        // An unconfirmed Stop, of this run or an earlier command, outranks any
        // other failure: callers must not treat the computer as idle.
        for (const [step, answer] of [
          ["shell_context", contextAnswer],
          ["http_client", clientAnswer],
          ["curl_capabilities", capsAnswer],
        ] as const) {
          if (
            answer.status === "rejected" &&
            (answer.reason instanceof AttachmentCommandCleanupError ||
              isDesktopStopUnconfirmed(answer.reason))
          ) {
            phase = step;
            throw answer.reason;
          }
        }
        phase = "shell_context";
        if (contextAnswer.status === "rejected") throw contextAnswer.reason;
        const { useBash, path, nativePath, escapePath, escapeValue } =
          contextAnswer.value;
        phase = "http_client";
        if (clientAnswer.status === "rejected") throw clientAnswer.reason;
        const httpClient = clientAnswer.value;
        const clientSelection = clientObservation.selection;
        phase = "prepare_command";
        const dir = this.parentDir(path);
        const fileName = getSandboxFileName(path, this.isWindows());

        const escapedPath = escapePath(path);
        const escapedUrl = escapeValue(url);
        const escapedDir = dir ? escapePath(dir) : "";
        let cleanupPowerShellScript: (() => Promise<void>) | undefined;

        // Combine mkdir + download into a single command to avoid separate
        // round-trips through the sandbox bridge (e.g. Tauri desktop app),
        // ensuring the directory exists in the same shell session as the download.
        // Skip mkdir entirely for root-level destinations (parentDir returns "")
        // to avoid `mkdir -p ''` / `mkdir "C:"` on valid drive-root paths.
        // Group cmd's IF so an existing directory cannot skip the download.
        const mkdirPart = !dir
          ? ""
          : useBash
            ? `mkdir -p ${escapedDir} &&`
            : `(if not exist ${escapedDir} mkdir ${escapedDir}) &&`;
        let downloadPart: string;
        // Windows Git Bash only: the body goes to -o, so stdout carries just
        // this static marker, read only for a terminal curl exit 28 or 23.
        const curlProgress =
          httpClient === "curl" && useBash && this.isWindows();
        if (httpClient === "curl") {
          phase = "curl_capabilities";
          if (capsAnswer.status === "rejected") throw capsAnswer.reason;
          const caps = (this.curlCaps = capsAnswer.value);
          phase = "prepare_command";
          const curlFlags = [
            "-fsSL",
            this.isWindows() && caps?.sslNoRevoke ? "--ssl-no-revoke" : "",
            "--retry 3",
            "--retry-delay 1",
            caps?.retryAllErrors ? "--retry-all-errors" : "",
            caps?.retryConnrefused ? "--retry-connrefused" : "",
            curlProgress ? `-w ${escapeValue(CURL_PROGRESS_WRITE_OUT)}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          downloadPart = `curl ${curlFlags} -o ${escapedPath} ${escapedUrl}`;
        } else if (httpClient === "wget") {
          downloadPart = `wget -q --tries=3 --waitretry=1 -O ${escapedPath} ${escapedUrl}`;
        } else {
          const powerShellScript = [
            "$ErrorActionPreference='Stop'",
            "$ProgressPreference='SilentlyContinue'",
            `$url=${CentrifugoSandbox.encodePowerShellValue(url)}`,
            `$destination=${CentrifugoSandbox.encodePowerShellValue(nativePath)}`,
            "$directory=[IO.Path]::GetDirectoryName($destination)",
            "if ($directory) { [IO.Directory]::CreateDirectory($directory) | Out-Null }",
            "Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $destination",
          ].join("; ");
          phase = "powershell_prepare";
          const prepared = await this.preparePowerShellCommand(
            powerShellScript,
            signal,
          );
          phase = "prepare_command";
          downloadPart = prepared.command;
          cleanupPowerShellScript = prepared.cleanup;
        }
        const command =
          httpClient === "powershell"
            ? downloadPart
            : `${mkdirPart} ${downloadPart}`;

        // JS-level retry safety net on top of curl's --retry, for transient
        // network/TLS errors that can survive curl's own retry loop:
        //   6  = temporary DNS resolution failure
        //   7  = couldn't connect
        //   18 = partial transfer
        //   23 = write error
        //   28 = operation timeout
        //   35 = TLS handshake/read error (e.g. S3 "unexpected eof")
        //   56 = failure receiving network data
        //   92 = HTTP/2 stream error
        //   124 = local command wrapper timeout
        const transientExitCodes =
          httpClient === "curl"
            ? new Set([6, 7, 18, 23, 28, 35, 56, 92, 124])
            : httpClient === "wget"
              ? new Set([4, 124])
              : new Set<number>();
        const MAX_ATTEMPTS = 3;

        try {
          let result: Awaited<ReturnType<typeof this.commands.run>> | null =
            null;
          // Always replaced together with `result`, so it describes only the
          // selected attempt. Diagnostic only; never read by the retry policy.
          let resultWait: AttachmentCommandWait | undefined;
          for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            diagnosticAttempt = attempt;
            resultState = "not_observed";
            phase = "download_command";
            signal?.throwIfAborted();
            try {
              const awaitStartedAt = performance.now();
              result = await runAttachmentCommand(this, command, signal, {
                displayName:
                  attempt === 1
                    ? `Downloading: ${fileName}`
                    : `Downloading: ${fileName} (retry ${attempt - 1})`,
                timeoutMs: FILE_DOWNLOAD_TIMEOUT_MS,
              });
              resultWait = classifyAttachmentCommandWait(
                performance.now() - awaitStartedAt,
                FILE_DOWNLOAD_TIMEOUT_MS,
              );
              resultState = result.exitCode === 0 ? "success" : "nonzero";
              phase = "check_result";
            } catch (error) {
              throwIfAttachmentAborted(signal, error);
              // Shares this loop's attempt budget with every other cause.
              const preconnectClosure = isPreconnectTransportClosure(error);
              if (
                attempt === MAX_ATTEMPTS ||
                (!preconnectClosure && !isTransientCommandTimeoutError(error))
              ) {
                throw error;
              }
              console.warn(
                preconnectClosure
                  ? // Closed marker only: no error text, URL or path.
                    `[centrifugo-download] relay transport closed before connecting on attempt ${attempt}/${MAX_ATTEMPTS}, retrying`
                  : `[centrifugo-download] command timeout on attempt ${attempt}/${MAX_ATTEMPTS}, retrying: ${redactTransferDetails(getErrorMessage(error), url, [rawPath, path])}`,
              );
              phase = "retry_delay";
              await abortableDelay(500 * attempt, signal);
              continue;
            }

            signal?.throwIfAborted();
            if (result.exitCode === 0) break;
            if (
              attempt === MAX_ATTEMPTS ||
              !transientExitCodes.has(result.exitCode) ||
              /getaddrinfo\(\) thread failed to start|cannot allocate memory|resource temporarily unavailable/i.test(
                result.stderr,
              )
            ) {
              break;
            }
            console.warn(
              `[centrifugo-download] ${httpClient} exit ${result.exitCode} on attempt ${attempt}/${MAX_ATTEMPTS}, retrying`,
            );
            phase = "retry_delay";
            await abortableDelay(500 * attempt, signal);
          }
          if (!result) {
            throw new Error(
              "Download command failed without returning a result",
            );
          }
          if (result.exitCode !== 0) {
            phase = "failure_diagnostics";
            // Gather diagnostic info to help debug write failures (e.g. curl exit 23).
            // Fall back to the target's own directory context when the destination
            // is a drive root and `dir` is empty. Avoid listing directory contents:
            // this can be a user's local machine in desktop dangerous mode.
            const diagDir = escapedDir || (useBash ? "/" : '"."');
            const platform = this.isWindows()
              ? "windows"
              : ["linux", "darwin", "freebsd", "openbsd"].includes(
                    this.connectionInfo.osInfo?.platform ?? "",
                  )
                ? "posix"
                : "unknown";
            // curl can report a directory destination as a generic write failure,
            // and the parent checks below cannot tell them apart.
            const probeDestination =
              this.connectionInfo.isDesktop === false &&
              platform === "posix" &&
              useBash &&
              httpClient === "curl" &&
              result.exitCode === 23;
            const destinationProbe = probeDestination
              ? `test -d ${escapedPath} && echo destination_is_directory=true || echo destination_is_directory=false; if test -f ${escapedPath}; then test -w ${escapedPath} && echo destination_file=writable || echo destination_file=not_writable; else echo destination_file=unconfirmed; fi; `
              : "";
            let destinationIsDirectory: boolean | undefined;
            let destinationFile: Parameters<
              typeof recordAttachmentDownloadFailure
            >[1]["destinationFile"];
            const diagCmd = useBash
              ? `${destinationProbe}test -d ${diagDir} && echo target_dir_exists=true || echo target_dir_exists=false; test -w ${diagDir} && echo target_dir_writable=true || echo target_dir_writable=false; df -h /tmp 2>&1 | sed -n '1,2p'`
              : `if exist ${diagDir} (echo target_dir_exists=true) else (echo target_dir_exists=false) & (pushd ${diagDir} >nul 2>nul && (copy /Y NUL .hackerai_write_probe.tmp >nul 2>nul && del /q .hackerai_write_probe.tmp >nul 2>nul && echo target_dir_writable=true || echo target_dir_writable=false) & popd >nul 2>nul) || echo target_dir_writable=false`;
            let diagnosticOutput = "unavailable";
            let directoryProbe: Parameters<
              typeof recordAttachmentDownloadFailure
            >[1]["directoryProbe"] = { state: "unavailable" };
            try {
              const diag = await this.commands.run(diagCmd, {
                displayName: "",
                timeoutMs: 5_000,
                signal,
              });
              // Only exact complete leading lines count. They are removed so the
              // existing output, its cap and the thrown error stay unchanged.
              const marker = probeDestination
                ? /^destination_is_directory=(true|false)\r?\n(?:destination_file=(writable|not_writable|unconfirmed)\r?\n)?/.exec(
                    diag.stdout,
                  )
                : null;
              if (marker) {
                destinationIsDirectory = marker[1] === "true";
                destinationFile = marker[2] as typeof destinationFile;
              }
              const offset = marker?.[0].length ?? 0;
              diagnosticOutput = diag.stdout.slice(offset, offset + 1024);
              directoryProbe = {
                state: "returned",
                output: diagnosticOutput,
                truncated: diag.stdout.length - offset > 1024,
              };
            } catch (error) {
              throwIfAttachmentAborted(signal, error);
            }
            signal?.throwIfAborted();
            const safeStderr = redactTransferDetails(result.stderr, url, [
              rawPath,
              path,
              nativePath,
            ]);
            const downloadError = new Error(
              `Failed to download file: ${safeStderr}\n` +
                `  source: [redacted-url]\n` +
                `  destination: [redacted-destination-path]\n` +
                `  command: ${httpClient}\n` +
                `  exitCode: ${result.exitCode}\n` +
                `  diagnostics: ${diagnosticOutput}`,
            );
            // Only the final attempt's own receipt.
            const commandReceipt = this.commandReceipts.get(result);
            const runId = this.triggerRunId;
            if (
              this.connectionInfo.isDesktop === true &&
              commandReceipt?.terminal.type === "error" &&
              typeof runId === "string" &&
              /^run_[a-z0-9]{20,40}$/.test(runId) &&
              /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
                commandReceipt.commandId,
              )
            ) {
              try {
                // Join this exact command to native ACKs by digest only.
                // Keep it out of the attachment error and its metadata.
                const receipt = {
                  diagnostic_version: 1,
                  trigger_run_id: runId,
                  command_sha256: createHash("sha256")
                    .update(commandReceipt.commandId)
                    .digest("hex"),
                  http_client: httpClient,
                };
                if (
                  commandReceipt.desktopNativeCommandTimedOut &&
                  this.isWindows()
                ) {
                  phLogger.info(
                    "windows_attachment_download_native_timeout_receipt",
                    receipt,
                  );
                } else {
                  // This command inherits the sandbox cwd. Presence does
                  // not establish whether the directory exists on Desktop.
                  phLogger.info(
                    "desktop_attachment_download_terminal_error_receipt",
                    {
                      ...receipt,
                      cwd_supplied_v1:
                        typeof this.workingDirectory === "string",
                      acknowledged_output: commandReceipt.acknowledgedOutput,
                      terminal_ack_published:
                        commandReceipt.terminalAckPublished,
                    },
                  );
                }
              } catch {
                // Correlation logging must not change the download failure.
              }
            }
            if (this.isDesktopStopUnconfirmedResult(result))
              markDesktopStopUnconfirmed(downloadError);
            throw recordAttachmentDownloadFailure(downloadError, {
              platform,
              shell: useBash ? "bash" : "cmd",
              httpClient,
              exitCode: result.exitCode,
              stderr: result.stderr,
              directoryProbe,
              destinationIsDirectory,
              destinationFile,
              clientSelection,
              ...(curlProgress && { curlProgressStdout: result.stdout }),
              terminal: commandReceipt?.terminal,
              ...(this.connectionInfo.isDesktop === false && {
                remoteCommandWait: resultWait,
              }),
              desktopNativeCommandTimedOut:
                commandReceipt?.desktopNativeCommandTimedOut,
            });
          }
        } finally {
          await cleanupPowerShellScript?.().catch(() => undefined);
        }
      } catch (error) {
        recordAttachmentDownloadBoundary(error, {
          phase,
          attempt: diagnosticAttempt,
          resultState,
          shellContextStage: shellContextObservation.stage,
          shellContextDetectResult: shellContextObservation.detectShellResult,
          shellContextDetectTerminal:
            shellContextObservation.detectShellTerminal,
        });
        throw error;
      }
    },

    uploadToUrl: async (
      rawPath: string,
      uploadUrl: string,
      contentType: string,
      signedContentLength?: number,
      /** Server-only, per call: told the selected route once, only when this
       * call's own Desktop result was settled by a delivered exit 0. */
      onDesktopDeliveredExit0?: (
        route: DesktopUploadExitRoute,
        http?: DesktopUploadHttp,
        responseBytesObserved?: boolean,
        redirected?: boolean,
        powerShellStatus?: DesktopPowerShellUploadStatus,
      ) => void,
    ): Promise<void> => {
      const { useBash, path, nativePath, escapePath, escapeValue } =
        await this.shellContext(rawPath);
      const httpClient = await this.detectHttpClient();

      if (httpClient === "wget") {
        const versionCheck = await this.runSetupCommand("wget 2>&1 | head -1", {
          setupProbe: "wget_version",
          displayName: "",
        });
        if (versionCheck.stdout.toLowerCase().includes("busybox")) {
          if (this.snapCurlFallbackSelected) {
            throw new Error(
              "File upload failed: Snap curl cannot safely access sandbox file paths, and BusyBox wget does not support PUT requests. Install GNU wget or a native curl package to enable file uploads.",
            );
          }
          throw new Error(
            "File upload failed: curl is not available and BusyBox wget does not support PUT requests. " +
              "Install curl to enable file uploads (e.g., 'apk add curl' on Alpine or 'apt install curl' on Debian).",
          );
        }
      }

      const fileName = getSandboxFileName(path, this.isWindows());
      // Both native Windows curl and MSYS curl accept C:/... paths. /c/...
      // depends on MSYS argument conversion, which a caller can disable.
      const uploadPath =
        this.isWindows() && useBash ? nativePath.replace(/\\/g, "/") : path;
      const escapedPath = escapePath(uploadPath);
      const escapedUrl = escapeValue(uploadUrl);
      const escapedContentType = escapeValue(`Content-Type: ${contentType}`);
      const curlUploadFlags =
        httpClient === "curl"
          ? [
              "-fsSL",
              this.isWindows() && (await this.detectCurlCaps()).sslNoRevoke
                ? "--ssl-no-revoke"
                : "",
            ]
              .filter(Boolean)
              .join(" ")
          : "";

      let command: string;
      let route: DesktopUploadExitRoute;
      let cleanupPowerShellScript: (() => Promise<void>) | undefined;
      if (httpClient === "curl") {
        const windows = this.isWindows();
        route = !windows
          ? "posix_curl"
          : useBash
            ? "windows_bash_curl"
            : "windows_cmd_curl";
        command =
          windows && !useBash
            ? `curl ${curlUploadFlags} -X PUT -H ${escapedContentType} --data-binary @${escapedPath} ${escapedUrl}`
            : buildPosixCurlUploadCommand(uploadPath, uploadUrl, contentType, {
                sslNoRevoke:
                  this.isWindows() && (await this.detectCurlCaps()).sslNoRevoke,
                signedContentLength,
                reportDesktopHttp:
                  !windows && this.connectionInfo.isDesktop === true,
                desktopWindowsBash:
                  windows && this.connectionInfo.isDesktop === true,
              });
        if (!windows && this.connectionInfo.isDesktop === true) {
          command = wrapDesktopPosixUpload(command);
        }
      } else if (httpClient === "wget") {
        route = "wget";
        command = `wget -q --method=PUT --header=${escapedContentType} --body-file=${escapedPath} -O - ${escapedUrl}`;
      } else {
        route = "powershell";
        const powerShellScript = [
          "$ErrorActionPreference='Stop'",
          "$ProgressPreference='SilentlyContinue'",
          `$url=${CentrifugoSandbox.encodePowerShellValue(uploadUrl)}`,
          `$source=${CentrifugoSandbox.encodePowerShellValue(nativePath)}`,
          `$contentType=${CentrifugoSandbox.encodePowerShellValue(contentType)}`,
          "Invoke-WebRequest -UseBasicParsing -Method Put -Uri $url -InFile $source -ContentType $contentType",
        ].join("; ");
        const prepared = await this.preparePowerShellCommand(powerShellScript);
        command = prepared.command;
        cleanupPowerShellScript = prepared.cleanup;
      }

      try {
        const result = await this.commands.run(command, {
          timeoutMs: 120000,
          displayName: `Uploading: ${fileName}`,
        });
        if (
          onDesktopDeliveredExit0 &&
          result.exitCode === 0 &&
          this.connectionInfo.isDesktop === true
        ) {
          try {
            // Only this relay's own result settled by an `exit` frame.
            if (this.commandReceipts.get(result)?.terminal.type === "exit") {
              if (route === "posix_curl")
                onDesktopDeliveredExit0(
                  route,
                  ...desktopUploadEvidence(result.stdout),
                );
              else if (route === "powershell")
                onDesktopDeliveredExit0(
                  route,
                  undefined,
                  undefined,
                  undefined,
                  desktopPowerShellUploadStatus(result.stdout),
                );
              else onDesktopDeliveredExit0(route);
            }
          } catch {
            // Optional diagnostics must not change the upload's outcome.
          }
        }
        if (result.exitCode !== 0) {
          if (
            result.exitCode === -1 &&
            httpClient === "curl" &&
            this.connectionInfo.isDesktop === true
          ) {
            const receipt = this.commandReceipts.get(result);
            const runId = this.triggerRunId;
            if (
              receipt?.terminal.type === "error" &&
              typeof runId === "string" &&
              /^run_[a-z0-9]{20,40}$/.test(runId) &&
              /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
                receipt.commandId,
              )
            ) {
              try {
                // Join only this upload attempt. ACK publication does not
                // prove delivery, and legacy timeouts have no ACK marker.
                phLogger.info("desktop_curl_upload_terminal_error_receipt", {
                  diagnostic_version: 1,
                  trigger_run_id: runId,
                  command_sha256: createHash("sha256")
                    .update(receipt.commandId)
                    .digest("hex"),
                  cwd_supplied_v1: typeof this.workingDirectory === "string",
                  acknowledged_output: receipt.acknowledgedOutput,
                  terminal_ack_published: receipt.terminalAckPublished,
                  native_timeout_ack_published:
                    receipt.desktopNativeCommandTimedOut === true,
                  stop_unconfirmed: receipt.desktopStopUnconfirmed === true,
                });
              } catch {
                // Diagnostics must not change upload failure or fallback.
              }
            }
          }
          // The thrown error retains the existing redacted message. Record the
          // command outcome separately without paths, signed URLs or output.
          const curlFailure =
            httpClient === "curl"
              ? getUploadFailureDiagnostics(uploadUrl, result.stderr)
              : undefined;
          const desktopWindowsCurl =
            this.connectionInfo.isDesktop === true &&
            (route === "windows_cmd_curl" || route === "windows_bash_curl");
          console.warn(
            "[centrifugo-http]",
            JSON.stringify({
              level: "warn",
              event: "sandbox_file_upload_command_failed",
              sandbox_type: this.connectionInfo.isDesktop ? "desktop" : "local",
              platform: this.isWindows() ? "windows" : "posix",
              http_client: httpClient,
              ...curlFailure,
              // cmd uses plain curl. Git Bash can report a storage code, but
              // its compatibility fallback can also return a bare 403. For
              // exit 26, no other field here separates the two routes.
              ...(desktopWindowsCurl &&
                (result.exitCode === 26 ||
                  (result.exitCode === 22 &&
                    curlFailure?.upload_reported_http_status === 403 &&
                    !curlFailure.upload_storage_diagnostic_present)) && {
                  desktop_upload_exit_route_v1: route,
                }),
              ...(result.exitCode === 7 && desktopWindowsCurl
                ? desktopUploadConnectEvidence(uploadUrl, result.stderr)
                : {}),
              // The failed PUT's own stderr, not the later HEAD probe's.
              ...(result.exitCode === 6 && desktopWindowsCurl
                ? desktopUploadResolveEvidence(uploadUrl, result.stderr)
                : {}),
              // The failed PUT's own timeout wording, on every curl route.
              ...(result.exitCode === 28 &&
                httpClient === "curl" &&
                this.connectionInfo.isDesktop === true && {
                  desktop_upload_curl28_hint_v1: uploadCurl28Hint(
                    result.stderr,
                  ),
                }),
              // The failed PUT's own TLS wording, not the later HEAD probe's.
              ...(result.exitCode === 35 &&
                desktopWindowsCurl && {
                  desktop_upload_curl35_hint_v1: curl35Hint(result.stderr),
                }),
              // Which command the shell reported missing, not why.
              ...(result.exitCode === 127 &&
                route === "posix_curl" &&
                this.connectionInfo.isDesktop === true && {
                  desktop_upload_command_hint_v1: curlCommandHint(
                    result.stderr,
                  ),
                }),
              exit_code: Number.isSafeInteger(result.exitCode)
                ? result.exitCode
                : null,
            }),
          );
          if (
            httpClient === "curl" &&
            (result.exitCode === 6 ||
              result.exitCode === 28 ||
              result.exitCode === 35 ||
              result.exitCode === 124 ||
              (result.exitCode === -1 &&
                result.stderr.trim() === "Command timed out"))
          ) {
            await this.diagnoseUploadNetworkFailure(
              uploadUrl,
              useBash,
              result.exitCode,
            );
          }
          if (
            result.exitCode === 26 &&
            httpClient === "curl" &&
            this.connectionInfo.isDesktop &&
            !this.isWindows()
          ) {
            await this.diagnoseUploadReadFailure(path);
          }
          const safeStderr = redactTransferDetails(result.stderr, uploadUrl, [
            rawPath,
            path,
            nativePath,
            uploadPath,
          ]);
          const uploadError = Object.assign(
            new Error(`Failed to upload file: ${safeStderr}`),
            {
              exitCode: Number.isSafeInteger(result.exitCode)
                ? result.exitCode
                : undefined,
            },
          );
          if (this.isDesktopStopUnconfirmedResult(result))
            markDesktopStopUnconfirmed(uploadError);
          if (
            route === "posix_curl" &&
            this.connectionInfo.isDesktop === true &&
            this.deliveredExitCategory(result) === "exit_127" &&
            isCurlLoaderFailure(result.stderr)
          )
            markDesktopCurlLoaderFailure(uploadError);
          throw uploadError;
        }
      } finally {
        await cleanupPowerShellScript?.().catch(() => undefined);
      }
    },
  };

  getHost(_port: number): string {
    return "";
  }

  async close(): Promise<void> {
    const clients = this.activeClients.splice(0);
    for (const client of clients) {
      disposeCentrifugeClient(client);
    }
    this.emit("close");
  }
}
