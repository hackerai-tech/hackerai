import "server-only";

import {
  CURL_PROGRESS_WRITE_OUT,
  copyAttachmentDownloadFailureContext,
  recordAttachmentDownloadDnsFallback,
  recordAttachmentDownloadFailure,
  recordAttachmentDownloadRoute,
  type AttachmentDownloadDnsFallback,
  type AttachmentDownloadRoute,
  getAttachmentDownloadFailureContext,
  type AttachmentDownloadFailureContext,
} from "@/lib/ai/tools/utils/attachment-download-diagnostics";

import {
  CloudAcquisitionBudgetExhaustedError,
  CloudAcquisitionTimeoutError,
  classifyPermanentCloudFailure,
  isCloudAcquisitionBudgetSpent,
  parseCloudAcquisitionStage,
  type CloudAcquisitionStage,
} from "@/lib/ai/tools/utils/cloud-acquisition-budget";

import {
  checkAttachmentReadiness,
  sampleAttachmentFailureMetrics,
} from "./sandbox-upload-readiness";
import { probeSandboxUploadWrite } from "./sandbox-upload-diagnostics";
import {
  CLOUD_SANDBOX_UPLOAD_ROOT,
  LOCAL_SANDBOX_UPLOAD_ROOT,
} from "./sandbox-upload-paths";
import { reserveCloudUploadFallbackPath } from "./cloud-upload-path-recovery";
import { resolveCloudAttachmentDnsPin } from "./cloud-attachment-dns";
import { abortableDelay as delay } from "./abortable-delay";
import {
  runAttachmentCommand,
  throwIfAttachmentAborted,
  AttachmentCommandCleanupError,
  AttachmentLocalCopySetupDeadlineError,
  getAttachmentCommandFailureContext,
  copyAttachmentCommandFailureContext,
  type AttachmentCommandFailureContext,
} from "@/lib/ai/tools/utils/attachment-command";
import {
  copyLocalCopyFailureContext,
  getLocalCopyFailureContext,
  type LocalCopyFailureContext,
} from "@/lib/ai/tools/utils/local-copy-failure-context";
import {
  hasUnknownExecutionOutcome,
  isDesktopStopUnconfirmed,
  isWindowsPathConversionError,
  isWindowsProjectFolderError,
  markDesktopStopUnconfirmed,
  markWindowsPathConversionError,
  markWindowsProjectFolderError,
} from "@/lib/ai/tools/utils/local-sandbox-errors";

import { createHash, randomUUID } from "node:crypto";
import { UIMessage } from "ai";
import type { SandboxPreference, SandboxReadinessFailureReason } from "@/types";
import { validateDownloadUrl } from "@/lib/ai/tools/utils/path-validation";
import {
  classifyE2BTimeoutOwnMessage,
  type E2BTimeoutOrigin,
} from "@/lib/ai/tools/utils/e2b-timeout-message";
import { classifySandboxReadinessFailureSignal } from "@/lib/ai/tools/utils/sandbox-readiness-failure";
import {
  getSandboxLogFields,
  isE2BSandbox,
  shouldUseWorkerFileRelayForSandbox,
} from "@/lib/ai/tools/utils/sandbox-types";
import { recordGroupedSpikeAlert } from "@/lib/observability/grouped-spike-alert";
import { phLogger } from "@/lib/posthog/server";
import type { LocalDesktopAttachmentTag } from "./local-desktop-attachment-overlay";

export type SandboxFile = {
  localPath: string;
} & (
  | {
      kind: "url";
      url: string;
    }
  | {
      kind: "localPath";
      path: string;
    }
);

export type SandboxFilePathRewrite = {
  from: string;
  to: string;
};

export type SandboxUploadResult = {
  failedCount: number;
  pathRewrites: SandboxFilePathRewrite[];
  failureDetails?: SandboxUploadFailureDetail[];
  retriedAfterReconnect?: boolean;
};

export type SandboxUploadFailureReason =
  | "desktop_stop_unconfirmed"
  | "local_command_no_response"
  | "local_command_unavailable"
  | "local_file_prepare_failed"
  | "windows_command_syntax"
  | "attachment_client_unavailable"
  | "attachment_client_not_executable"
  | "attachment_dns_failure"
  | "attachment_resource_exhausted"
  | "sandbox_placement_failure"
  | "sandbox_operation_timeout"
  | "attachment_download_timeout"
  | "attachment_disk_full"
  | "attachment_permission_denied"
  | "attachment_write_failed"
  | "attachment_transfer_failed"
  | "command_channel_failure"
  | "unknown";

type SandboxCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: string;
  stderrFromErrorMessage?: true;
  exitCodeFromErrorMessage?: true;
  /** The SDK supplied no stdout string; `stdout` is only a placeholder. */
  stdoutUnreported?: true;
};

type LocalCopyFailureReason =
  | "permission_denied"
  | "path_missing"
  | "same_file"
  | "destination_invalid"
  | "disk_full"
  | "unclassified";

// Combined fallback errors retain both messages for existing reporting, but
// terminal diagnostics describe the last attempt only.
const finalLocalCopyReasons = new WeakMap<Error, LocalCopyFailureReason>();
const finalUrlTransferReasons = new WeakMap<
  Error,
  SandboxUploadFailureReason
>();

// Diagnostic only: do not change retries or forward local paths/stderr.
const classifyLocalCopyFailure = (error: unknown): LocalCopyFailureReason => {
  const finalReason =
    error instanceof Error ? finalLocalCopyReasons.get(error) : undefined;
  if (finalReason) return finalReason;
  const message = errorMessage(error);
  if (
    /permission denied|operation not permitted|access is denied|read-only file system/i.test(
      message,
    )
  )
    return "permission_denied";
  if (/are identical|are the same file/i.test(message)) return "same_file";
  if (/no space left on device|disk quota exceeded/i.test(message))
    return "disk_full";
  if (/not a directory|is a directory/i.test(message))
    return "destination_invalid";
  if (
    /no such file or directory|cannot stat|cannot find the file/i.test(message)
  )
    return "path_missing";
  return "unclassified";
};

type SandboxUploadReadinessProbeReason =
  SandboxReadinessFailureReason | "process_start_missing_path";

type SandboxUploadFailureDetail = {
  kind: SandboxFile["kind"];
  phase?: "acquisition" | "readiness" | "transfer";
  error: string;
  exitCode: number | null;
  reason: SandboxUploadFailureReason;
  localCopyFailureReason?: LocalCopyFailureReason;
  transientSandboxCommand: boolean;
  /** Published, and it may still run: staging again could duplicate it. */
  executionOutcome?: "unknown";
  sandboxReadinessReason: SandboxReadinessFailureReason;
  readinessProbeReason?: SandboxUploadReadinessProbeReason;
  commandFailureContext?: AttachmentCommandFailureContext;
  downloadFailureContext?: AttachmentDownloadFailureContext;
  localCopyFailureContext?: LocalCopyFailureContext;
  sandboxProvider?: "e2b";
  errorName?: string;
  acquisitionStage?: CloudAcquisitionStage;
  /** Retrying cannot connect this workspace; it needs the recovery flow. */
  workspaceRecoveryRequired?: true;
  windowsProjectFolderHint?: true;
  windowsPathConversionHint?: true;
  /** User guidance only: E2B could not open the null device to start the
   * readiness probe, so retrying the same workspace does not help. */
  readinessStartNullDeviceMissing?: true;
  errorCode?: string;
  errorHttpStatus?: number;
  errorRequestId?: string;
  errorRetryable?: boolean;
  validationFields?: string[];
  urlLength?: number;
  protocol?: string;
};

type SandboxRefreshOptions = {
  refresh?: boolean;
  reason?: string;
  excludeConnectionId?: string;
};

type EnsureSandboxForUpload = (options?: SandboxRefreshOptions) => Promise<any>;

type UploadSandboxFilesOptions = {
  signal?: AbortSignal;
  /** Absolute epoch ms shared by every local copy's read-only setup in this
   * call, including fallbacks; never reset per file or attempt. A copy whose
   * write already started is not interrupted. */
  localCopySetupDeadlineAt?: number;
  retryAfterReconnectOnTransientFailure?: boolean | (() => boolean);
  logContext?: {
    service: "agent-long" | "chat-handler" | "hackerai-web";
    requestId?: string;
    userId: string;
    chatId: string;
    environment?: string;
    release?: string;
  };
};

type ProviderVisibleImageFallbackOptions = {
  service: "agent-long" | "chat-handler";
  requestId?: string;
  userId: string;
  chatId: string;
};

type SandboxAttachmentTagKind = "attachment" | "inline-image";

type CollectSandboxFilesOptions = {
  allowLocalDesktopFiles?: boolean;
  getAttachmentTagKind?: (part: any) => SandboxAttachmentTagKind;
};

const MAX_UPLOAD_FAILURE_CAUSE_LENGTH = 1000;
const ACQUISITION_ERROR_NAMES = new Set([
  "CloudAcquisitionTimeoutError",
  "CloudAcquisitionBudgetExhaustedError",
  "E2BAcquisitionError",
  "CloudWorkspaceUnavailableError",
]);

const logLocalAttachmentDebug = (
  event: string,
  data: Record<string, unknown> | (() => Record<string, unknown>),
) => {
  if (process.env.NODE_ENV !== "development") return;
  console.info(
    `[local-attachments] ${event}`,
    typeof data === "function" ? data() : data,
  );
};

const readReportedCommandExitCode = (error: unknown): number | null => {
  if (typeof error !== "object" || error === null) return null;
  const exitCode = (error as { exitCode?: unknown }).exitCode;
  return typeof exitCode === "number" ? exitCode : null;
};

const extractCommandExitCode = (
  error: unknown,
  reportedExitCode = readReportedCommandExitCode(error),
): number | null => {
  if (reportedExitCode !== null) return reportedExitCode;
  const message = error instanceof Error ? error.message : String(error);
  const match =
    message.match(/\b(?:exit status|exitCode:|curl exit)\s*(\d+)\b/i) ??
    message.match(/\bcurl:\s*\((\d+)\)/i);
  if (!match) return null;

  return Number.parseInt(match[1], 10);
};

const commandErrorToResult = (error: unknown): SandboxCommandResult | null => {
  const reportedExitCode = readReportedCommandExitCode(error);
  const exitCode = extractCommandExitCode(error, reportedExitCode);
  if (exitCode === null) return null;

  const commandError =
    typeof error === "object" && error !== null
      ? (error as { stdout?: unknown; stderr?: unknown })
      : {};
  const message = error instanceof Error ? error.message : String(error);
  const stdout = commandError.stdout;
  const stderr = commandError.stderr;
  const hasReportedStdout = typeof stdout === "string";
  const hasReportedStderr = typeof stderr === "string" && stderr.length > 0;

  return copyAttachmentCommandFailureContext(error, {
    stdout: hasReportedStdout ? stdout : "",
    stderr: hasReportedStderr ? stderr : message,
    exitCode,
    error: message,
    ...(!hasReportedStderr && { stderrFromErrorMessage: true as const }),
    ...(!hasReportedStdout && { stdoutUnreported: true as const }),
    ...(reportedExitCode === null && {
      exitCodeFromErrorMessage: true as const,
    }),
  });
};

const TRANSIENT_SANDBOX_COMMAND_ERROR_PATTERN =
  /\b(?:request handshake timed out(?: after \d+ms)?|sandbox command(?: request| channel| transport)? timed out|command (?:channel|transport) timed out|deadline_exceeded|operation timed out:.*\btimeoutMs\b|exceeding ['"]?timeoutMs['"]?|Command timeout after \d+ms|is not subscribed to the command relay)\b/i;
const WRAPPED_FILE_TRANSFER_ERROR_PATTERN =
  /\bfailed to (?:download|copy) file:|curl:\s*\(|\bexitCode:\s*\d+\b/i;
const LOCAL_COMMAND_NO_RESPONSE_PATTERN =
  /\bCommand timeout after \d+ms\b[^\n]*\bpublished:\s*\d+ms\b[^\n]*\bfirstMsg:\s*no\b[^\n]*\bconnectionId=/i;
const LOCAL_COMMAND_UNAVAILABLE_PATTERN =
  /\blocal sandbox connection\b.*\bis not subscribed to the command relay\b|\bthe selected computer is disconnected\b|\bselected connection is unavailable\b/i;
const LOCAL_FILE_PREPARE_FAILURE_PATTERN = /\bFailed to prepare local file\b/i;
const WINDOWS_COMMAND_SYNTAX_PATTERN =
  /\bthe syntax of the command is incorrect\b|\bis not recognized as an internal or external command\b/i;
const FILE_TRANSFER_TIMEOUT_PATTERN =
  /\bcommand timed out\b|\bwas terminated\b|\bcurl exit (?:28|124)\b|\bcurl:\s*\((?:28|124)\)|\boperation timed out\b/i;
const SANDBOX_COMMAND_MAX_ATTEMPTS = 3;
const SANDBOX_COMMAND_RETRY_BASE_DELAY_MS = 750;
const RETRYABLE_SANDBOX_ACQUISITION_FAILURES =
  new Set<SandboxReadinessFailureReason>([
    "operation_timeout",
    "placement_failure",
  ]);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isTransientSandboxCommandError = (error: unknown): boolean => {
  const message = errorMessage(error);
  if (WRAPPED_FILE_TRANSFER_ERROR_PATTERN.test(message)) return false;
  return TRANSIENT_SANDBOX_COMMAND_ERROR_PATTERN.test(message);
};

const classifySandboxUploadReadinessFailure = (
  error: unknown,
): SandboxReadinessFailureReason =>
  classifySandboxReadinessFailureSignal(error) ?? "unknown";

const PROCESS_START_OPEN_SEPARATOR = ": open ";
const PROCESS_START_MISSING_SUFFIX = ": no such file or directory";

const isProcessStartMissingPathMessage = (message: string): boolean =>
  message.startsWith("[invalid_argument] error starting process ") &&
  message.includes(PROCESS_START_OPEN_SEPARATOR) &&
  message.endsWith(PROCESS_START_MISSING_SUFFIX) &&
  !/[\r\n]/.test(message);

// Diagnostic only: acquisition/retry policy keeps the shared classification.
const classifySandboxUploadReadinessProbeFailure = (
  error: unknown,
): SandboxUploadReadinessProbeReason => {
  const reason = classifySandboxUploadReadinessFailure(error);
  if (reason !== "unknown") return reason;
  return isProcessStartMissingPathMessage(errorMessage(error))
    ? "process_start_missing_path"
    : "unknown";
};

/** Which operand the E2B start rejection could not open. Callers pass only
 * the object the adapter recorded as the SDK's `start` rejection; like
 * classifyE2BReadinessStartError, identity is the SDK's own name, since loading
 * the SDK here is not needed. Only the error's own one-line message is read;
 * the path and message never leave this function, and anything ambiguous,
 * wrapped or foreign is omitted rather than guessed. */
function classifyE2BReadinessMissingPath(
  error: unknown,
): "dev_null" | "other_path" | undefined {
  try {
    if (
      !(error instanceof Error) ||
      Object.getOwnPropertyDescriptor(error, "name")?.value !==
        "InvalidArgumentError"
    )
      return;
    const message = Object.getOwnPropertyDescriptor(error, "message")?.value;
    if (
      typeof message !== "string" ||
      !isProcessStartMissingPathMessage(message) ||
      /[\u0000-\u001f\u007f]/.test(message)
    )
      return;

    const openSeparatorAt = message.indexOf(PROCESS_START_OPEN_SEPARATOR);
    const operandStart = openSeparatorAt + PROCESS_START_OPEN_SEPARATOR.length;
    // Another separator or suffix can come from the embedded command text.
    if (
      message.indexOf(PROCESS_START_OPEN_SEPARATOR, operandStart) !== -1 ||
      message.indexOf(PROCESS_START_MISSING_SUFFIX) !==
        message.lastIndexOf(PROCESS_START_MISSING_SUFFIX)
    )
      return;

    const operand = message.slice(
      operandStart,
      -PROCESS_START_MISSING_SUFFIX.length,
    );
    if (!operand || operand.trim() !== operand) return;
    return operand === "/dev/null" ? "dev_null" : "other_path";
  } catch {
    return;
  }
}

/** Which pinned-SDK TimeoutError text ends the E2B start rejection. Callers
 * pass only the object the adapter recorded as the SDK's `start` timeout. The
 * SDK is not loaded here, so identity is the shape its TimeoutError
 * constructor gives: an Error with its own `name` and base-class `statusCode`
 * fields and no `cause`. Wrappers and foreign errors are omitted; unsupported
 * text is unclassified. No getter is called and no text is returned. */
function classifyE2BReadinessStartTimeoutOrigin(
  error: unknown,
): E2BTimeoutOrigin | undefined {
  try {
    if (
      !(error instanceof Error) ||
      Object.getOwnPropertyDescriptor(error, "name")?.value !==
        "TimeoutError" ||
      !Object.prototype.hasOwnProperty.call(error, "statusCode") ||
      Object.prototype.hasOwnProperty.call(error, "cause")
    )
      return;
  } catch {
    return;
  }
  return classifyE2BTimeoutOwnMessage(error);
}

/** E2B maps envd RPC errors to these own names before rejecting the command. */
function classifyE2BReadinessStartError(error: unknown) {
  if (typeof error !== "object" || error === null) return "other_error";
  try {
    switch (Object.getOwnPropertyDescriptor(error, "name")?.value) {
      case "AuthenticationError":
        return "authentication";
      case "InvalidArgumentError":
        return "invalid_argument";
      case "NotFoundError":
      case "SandboxNotFoundError":
        return "not_found";
      case "RateLimitError":
        return "rate_limit";
      case "NotEnoughSpaceError":
        return "disk_space";
      case "SandboxError":
        return "sandbox";
      default:
        return "other_error";
    }
  } catch {
    return "unreadable";
  }
}

const classifySandboxUploadFailureReason = (
  file: SandboxFile,
  error: unknown,
  sandboxReadinessReason: SandboxReadinessFailureReason,
): SandboxUploadFailureReason => {
  // Relay receipt provenance only; matching error prose is never enough.
  if (isDesktopStopUnconfirmed(error)) return "desktop_stop_unconfirmed";
  const finalReason =
    file.kind === "url" && error instanceof Error
      ? finalUrlTransferReasons.get(error)
      : undefined;
  if (finalReason) return finalReason;
  const message = errorMessage(error);

  if (LOCAL_COMMAND_NO_RESPONSE_PATTERN.test(message)) {
    return "local_command_no_response";
  }
  if (LOCAL_COMMAND_UNAVAILABLE_PATTERN.test(message)) {
    return "local_command_unavailable";
  }
  if (
    /No supported Windows attachment transfer client is available/i.test(
      message,
    )
  ) {
    return "attachment_client_unavailable";
  }
  if (
    file.kind === "url" &&
    extractCommandExitCode(error) === 127 &&
    /\bcurl:\s*inaccessible or not found\b/i.test(message)
  ) {
    return "attachment_client_not_executable";
  }
  if (
    /getaddrinfo\(\) thread failed to start|cannot allocate memory|resource temporarily unavailable/i.test(
      message,
    )
  ) {
    return "attachment_resource_exhausted";
  }
  if (
    file.kind === "url" &&
    /curl:\s*\(6\)|could not resolve host|unable to resolve host address/i.test(
      message,
    )
  ) {
    return "attachment_dns_failure";
  }
  if (WINDOWS_COMMAND_SYNTAX_PATTERN.test(message)) {
    return "windows_command_syntax";
  }
  if (/no space left on device|disk quota exceeded/i.test(message)) {
    return "attachment_disk_full";
  }
  if (LOCAL_FILE_PREPARE_FAILURE_PATTERN.test(message)) {
    return "local_file_prepare_failed";
  }
  if (sandboxReadinessReason === "placement_failure") {
    return "sandbox_placement_failure";
  }
  if (sandboxReadinessReason === "operation_timeout") {
    return "sandbox_operation_timeout";
  }
  if (
    file.kind === "url" &&
    WRAPPED_FILE_TRANSFER_ERROR_PATTERN.test(message) &&
    FILE_TRANSFER_TIMEOUT_PATTERN.test(message)
  ) {
    return "attachment_download_timeout";
  }
  if (
    file.kind === "url" &&
    WRAPPED_FILE_TRANSFER_ERROR_PATTERN.test(message)
  ) {
    if (/permission denied|read-only file system/i.test(message)) {
      return "attachment_permission_denied";
    }
    if (extractCommandExitCode(error) === 23) {
      return "attachment_write_failed";
    }
    return "attachment_transfer_failed";
  }
  if (isTransientSandboxCommandError(error)) {
    return "command_channel_failure";
  }
  return "unknown";
};

const logSandboxAcquisitionRecovery = (
  options: UploadSandboxFilesOptions | undefined,
  event:
    | "sandbox_attachment_acquisition_retry_skipped"
    | "sandbox_attachment_acquisition_retry_scheduled"
    | "sandbox_attachment_acquisition_recovered"
    | "sandbox_attachment_acquisition_retry_failed",
  level: "info" | "warn",
  initialFailureReason: SandboxReadinessFailureReason,
  finalFailureReason?: SandboxReadinessFailureReason,
  recoveryStrategy?: "reconnect",
  skipReason?: "budget_exhausted",
): void => {
  const payload = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    service: options?.logContext?.service ?? "chat-handler",
    environment:
      process.env.TRIGGER_ENV ??
      process.env.VERCEL_ENV ??
      process.env.NODE_ENV ??
      "unknown",
    request_id:
      options?.logContext?.requestId ?? process.env.VERCEL_REQUEST_ID ?? null,
    user_id: options?.logContext?.userId ?? null,
    chat_id: options?.logContext?.chatId ?? null,
    initial_failure_reason: initialFailureReason,
    final_failure_reason: finalFailureReason ?? null,
    recovery_strategy: recoveryStrategy ?? null,
    ...(skipReason ? { skip_reason: skipReason } : {}),
  });

  if (level === "warn") console.warn(payload);
  else console.info(payload);
};

const runSandboxCommand = async (
  sandbox: any,
  command: string,
  signal?: AbortSignal,
  options?: { timeoutMs: number },
  maxAttempts = SANDBOX_COMMAND_MAX_ATTEMPTS,
): Promise<SandboxCommandResult> => {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      signal?.throwIfAborted();
      const result = await runAttachmentCommand(
        sandbox,
        command,
        signal,
        options,
      );
      signal?.throwIfAborted();
      const stdout = result?.stdout;
      return {
        stdout: stdout ?? "",
        stderr: result?.stderr ?? "",
        exitCode: typeof result?.exitCode === "number" ? result.exitCode : 0,
        ...(typeof stdout !== "string" && {
          stdoutUnreported: true as const,
        }),
      };
    } catch (error) {
      throwIfAttachmentAborted(signal, error);
      const commandResult = commandErrorToResult(error);
      if (commandResult) return commandResult;

      if (attempt === maxAttempts || !isTransientSandboxCommandError(error)) {
        throw error;
      }

      console.warn(
        `[sandbox-command] transient command channel failure on attempt ${attempt}/${maxAttempts}, retrying: ${errorMessage(error)}`,
      );
      await delay(SANDBOX_COMMAND_RETRY_BASE_DELAY_MS * attempt, signal);
    }
  }

  throw new Error("Sandbox command failed without returning a result");
};

/** E2B uses the cloud upload root; any local connection uses the local root. */
export const getUploadBasePath = (
  sandboxPreference: SandboxPreference | undefined,
): string =>
  sandboxPreference === "e2b" || !sandboxPreference
    ? CLOUD_SANDBOX_UPLOAD_ROOT
    : LOCAL_SANDBOX_UPLOAD_ROOT;

const getLastUserMessageIndex = (messages: UIMessage[]): number => {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return i;
  }
  return -1;
};

type AttachmentStaging = "requested_this_run" | "not_requested_this_run";

const formatSandboxAttachmentTag = (
  sanitizedName: string,
  localPath: string,
  staging: AttachmentStaging,
  legacyFallbackPath?: string,
): string =>
  `<attachment filename="${sanitizedName}" local_path="${localPath}" staging="${staging}"${
    legacyFallbackPath
      ? ` legacy_fallback_path="${legacyFallbackPath}" use_legacy_fallback_only_if_primary_missing="true"`
      : ""
  } />`;

const formatInlineImageAttachmentTag = (
  sanitizedName: string,
  localPath: string,
  staging: AttachmentStaging,
  legacyFallbackPath?: string,
): string =>
  `<inline_image_attachment filename="${sanitizedName}" sandbox_path="${localPath}" staging="${staging}"${
    legacyFallbackPath
      ? ` legacy_fallback_path="${legacyFallbackPath}" use_legacy_fallback_only_if_primary_missing="true"`
      : ""
  } already_visible_to_model="true" use_sandbox_path_for="file_operations_only" />`;

const formatSandboxFileTag = (
  kind: SandboxAttachmentTagKind,
  sanitizedName: string,
  localPath: string,
  staging: AttachmentStaging,
  legacyFallbackPath?: string,
): string =>
  kind === "inline-image"
    ? formatInlineImageAttachmentTag(
        sanitizedName,
        localPath,
        staging,
        legacyFallbackPath,
      )
    : formatSandboxAttachmentTag(
        sanitizedName,
        localPath,
        staging,
        legacyFallbackPath,
      );

const getSandboxAttachmentIdentity = (part: any): string => {
  if (part?.storage === "local-desktop") {
    const localId =
      part.localAttachmentId ||
      part.generatedTextAttachmentId ||
      "local-attachment";
    return `${String(localId)}:${String(part.localPath || "unknown-path")}`;
  }

  return String(part?.fileId || "stored-attachment");
};

const getSandboxAttachmentLocalPath = (
  uploadBasePath: string,
  sanitizedName: string,
  part: any,
): string => {
  const storageKind =
    part?.storage === "local-desktop" ? "local-desktop" : "stored";
  const attachmentNamespace = createHash("sha256")
    .update(`${storageKind}:${getSandboxAttachmentIdentity(part)}`)
    .digest("hex");
  return `${uploadBasePath.replace(/\/+$/, "")}/${attachmentNamespace}/${sanitizedName}`;
};

const getLegacySandboxAttachmentLocalPath = (
  uploadBasePath: string,
  sanitizedName: string,
): string => `${uploadBasePath.replace(/\/+$/, "")}/${sanitizedName}`;

export const sanitizeFilenameForTerminal = (filename: string): string => {
  const basename = filename.split(/[/\\]/g).pop() ?? "file";
  const lastDotIndex = basename.lastIndexOf(".");
  const hasExtension = lastDotIndex > 0;
  const name = hasExtension ? basename.substring(0, lastDotIndex) : basename;
  const ext = hasExtension ? basename.substring(lastDotIndex) : "";

  let sanitized =
    name
      .replace(/\s+/g, "_")
      .replace(/[^\w.-]/g, "")
      .replace(/_{2,}/g, "_")
      .replace(/^[._-]+|[._-]+$/g, "") || "file";

  // Truncate long filenames to stay within Windows MAX_PATH (260 chars).
  // Upload base path + separator ≈ 30 chars, so cap the name portion.
  // Append a short hash of the full name to avoid collisions between
  // different long filenames that share the same prefix.
  const MAX_NAME_LEN = 80;
  if (sanitized.length > MAX_NAME_LEN) {
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
    sanitized = sanitized.slice(0, MAX_NAME_LEN - 9) + "_" + hash;
  }

  return sanitized + ext.replace(/[^\w.]/g, "");
};

/**
 * Collects sandbox files from message parts and appends attachment tags
 * - Sanitizes filenames for terminal compatibility
 * - Adds attachment tags to user messages
 * - Only queues files from the last user message for upload
 */
export const collectSandboxFiles = (
  updatedMessages: UIMessage[],
  sandboxFiles: SandboxFile[],
  uploadBasePath: string = getUploadBasePath(undefined),
  options: CollectSandboxFilesOptions = {},
): void => {
  const lastUserIdx = getLastUserMessageIndex(updatedMessages);
  if (lastUserIdx === -1) return;
  const queuedPaths = new Set(sandboxFiles.map((file) => file.localPath));

  updatedMessages.forEach((msg, i) => {
    if (msg.role !== "user" || !msg.parts) return;

    const staging: AttachmentStaging =
      i === lastUserIdx ? "requested_this_run" : "not_requested_this_run";
    const tags: string[] = [];
    (msg.parts as any[]).forEach((part) => {
      if (part?.type !== "file") return;

      if (part?.storage === "local-desktop") {
        if (!part.localPath) return;
        if (!options.allowLocalDesktopFiles) {
          throw new Error(
            "Desktop-local attachments can only be used with the desktop sandbox.",
          );
        }
        const sanitizedName = sanitizeFilenameForTerminal(
          part.name || part.filename || "file",
        );
        const localPath = getSandboxAttachmentLocalPath(
          uploadBasePath,
          sanitizedName,
          part,
        );
        if (i === lastUserIdx && !queuedPaths.has(localPath)) {
          queuedPaths.add(localPath);
          sandboxFiles.push({
            kind: "localPath",
            path: part.localPath,
            localPath,
          });
        }
        tags.push(
          formatSandboxAttachmentTag(
            sanitizedName,
            localPath,
            staging,
            i === lastUserIdx
              ? undefined
              : getLegacySandboxAttachmentLocalPath(
                  uploadBasePath,
                  sanitizedName,
                ),
          ),
        );
        return;
      }

      if (part?.fileId && part?.url) {
        const sanitizedName = sanitizeFilenameForTerminal(
          part.name || part.filename || "file",
        );
        const localPath = getSandboxAttachmentLocalPath(
          uploadBasePath,
          sanitizedName,
          part,
        );

        if (i === lastUserIdx && !queuedPaths.has(localPath)) {
          queuedPaths.add(localPath);
          sandboxFiles.push({ kind: "url", url: part.url, localPath });
        }
        tags.push(
          formatSandboxFileTag(
            options.getAttachmentTagKind?.(part) ?? "attachment",
            sanitizedName,
            localPath,
            staging,
            i === lastUserIdx
              ? undefined
              : getLegacySandboxAttachmentLocalPath(
                  uploadBasePath,
                  sanitizedName,
                ),
          ),
        );
      }
    });

    if (tags.length > 0) {
      (msg.parts as any[]).push({ type: "text", text: tags.join("\n") });
    }
  });
};

export const stripLocalDesktopSourcePaths = <T extends { parts?: any[] }>(
  messages: T[],
): T[] =>
  messages.map((message) => {
    if (!message.parts) return message;
    return {
      ...message,
      parts: message.parts.map((part) => {
        if (part?.type !== "file" || part.storage !== "local-desktop") {
          return part;
        }
        const { localPath: _localPath, ...safePart } = part;
        return safePart;
      }),
    };
  });

export const hasLocalDesktopSourcePaths = (
  messages: Array<{ parts?: any[] }>,
): boolean =>
  messages.some((message) =>
    message.parts?.some(
      (part) =>
        part?.type === "file" &&
        part.storage === "local-desktop" &&
        typeof part.localPath === "string" &&
        part.localPath.length > 0,
    ),
  );

const replaceAllPathOccurrences = (
  value: string,
  rewrites: SandboxFilePathRewrite[],
): string =>
  rewrites.reduce(
    (text, rewrite) => text.split(rewrite.from).join(rewrite.to),
    value,
  );

export const rewriteSandboxFilePathsInText = (
  text: string,
  rewrites: SandboxFilePathRewrite[],
): string => replaceAllPathOccurrences(text, rewrites);

export const rewriteSandboxFilePathsInMessages = <T extends { parts?: any[] }>(
  messages: T[],
  rewrites: SandboxFilePathRewrite[],
): T[] => {
  if (rewrites.length === 0) return messages;

  return messages.map((message) => {
    if (!message.parts) return message;
    return {
      ...message,
      parts: message.parts.map((part) => {
        if (typeof part?.text !== "string") return part;
        return {
          ...part,
          text: replaceAllPathOccurrences(part.text, rewrites),
        };
      }),
    };
  });
};

/**
 * Preserve an Agent request when every failed sandbox upload is an image that
 * remains visible to the model through its owner-checked signed URL. The
 * sandbox-only path hints are removed so the model does not try to read files
 * that were never staged. Non-image, local, and partial failures still fail
 * closed because the provider cannot safely replace sandbox file access.
 */
export const recoverProviderVisibleImagesAfterSandboxUploadFailure = (
  messages: UIMessage[],
  sandboxFiles: SandboxFile[],
  uploadResult: SandboxUploadResult,
  options: ProviderVisibleImageFallbackOptions,
): UIMessage[] | null => {
  if (
    sandboxFiles.length === 0 ||
    uploadResult.failedCount !== sandboxFiles.length ||
    sandboxFiles.some((file) => file.kind !== "url")
  ) {
    return null;
  }

  const providerVisibleImageUrls = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (
        part?.type === "file" &&
        typeof part.url === "string" &&
        part.mediaType?.startsWith("image/")
      ) {
        providerVisibleImageUrls.add(part.url);
      }
    }
  }

  const failedImageFiles = sandboxFiles as Array<
    Extract<SandboxFile, { kind: "url" }>
  >;
  if (
    failedImageFiles.some((file) => !providerVisibleImageUrls.has(file.url))
  ) {
    return null;
  }

  const failedPaths = new Set(failedImageFiles.map((file) => file.localPath));
  const recoveredMessages = messages.map((message) => {
    if (!message.parts) return message;
    const parts = message.parts.flatMap((part) => {
      if (!("text" in part) || typeof part.text !== "string") return [part];
      const remainingLines = part.text.split("\n").filter((line) => {
        if (!line.startsWith("<inline_image_attachment ")) return true;
        return !Array.from(failedPaths).some((path) =>
          line.includes(`sandbox_path="${path}"`),
        );
      });
      const text = remainingLines.join("\n").trim();
      return text ? [{ ...part, text }] : [];
    });
    return { ...message, parts } as UIMessage;
  });

  const lastUserIndex = getLastUserMessageIndex(recoveredMessages);
  if (lastUserIndex >= 0) {
    recoveredMessages[lastUserIndex].parts ??= [];
    recoveredMessages[lastUserIndex].parts!.push({
      type: "text",
      text: '<attachment_staging_status cloud_computer="unavailable" images_visible_inline="true">The image attachments are still visible inline. Answer from the images and user text; do not claim the files exist in the cloud computer.</attachment_staging_status>',
    });
  }

  const failure = uploadResult.failureDetails?.[0];
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: "sandbox_image_attachment_staging_bypassed",
      service: options.service,
      environment:
        process.env.TRIGGER_ENV ??
        process.env.VERCEL_ENV ??
        process.env.NODE_ENV ??
        "unknown",
      request_id: options.requestId ?? null,
      user_id: options.userId,
      chat_id: options.chatId,
      failed_image_count: failedImageFiles.length,
      ...failure?.downloadFailureContext,
      failure_reason: failure?.reason ?? "unknown",
      sandbox_readiness_reason: failure?.sandboxReadinessReason ?? "unknown",
      retried_after_reconnect: uploadResult.retriedAfterReconnect ?? false,
    }),
  );

  return recoveredMessages;
};

export const prepareLocalDesktopAttachmentsForTrigger = (
  messages: UIMessage[],
  uploadBasePath: string = getUploadBasePath("desktop"),
): {
  messages: UIMessage[];
  sandboxFiles: SandboxFile[];
  /** The tag text appended to each user message, for a compact transfer. */
  attachmentTags: LocalDesktopAttachmentTag[];
} => {
  const sandboxFiles: SandboxFile[] = [];
  const attachmentTags: LocalDesktopAttachmentTag[] = [];
  const lastUserIdx = getLastUserMessageIndex(messages);
  const queuedPaths = new Set<string>();

  const preparedMessages = messages.map((message, messageIndex) => {
    const parts = message.parts as any[] | undefined;
    if (!parts || parts.length === 0) return message;

    let hasLocalDesktopPart = false;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part?.type === "file" && part.storage === "local-desktop") {
        hasLocalDesktopPart = true;
        break;
      }
    }
    if (!hasLocalDesktopPart) return message;

    const tags: string[] = [];
    const fileIndexes: number[] = [];
    let desktopFileIndex = 0;
    const nextParts: any[] = new Array(parts.length);

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part?.type !== "file" || part.storage !== "local-desktop") {
        nextParts[i] = part;
        continue;
      }

      if (message.role === "user") {
        const fileIndex = desktopFileIndex++;
        if (part.localPath) {
          fileIndexes.push(fileIndex);
          const sanitizedName = sanitizeFilenameForTerminal(
            part.name || part.filename || "file",
          );
          const localPath = getSandboxAttachmentLocalPath(
            uploadBasePath,
            sanitizedName,
            part,
          );
          if (messageIndex === lastUserIdx && !queuedPaths.has(localPath)) {
            queuedPaths.add(localPath);
            sandboxFiles.push({
              kind: "localPath",
              path: part.localPath,
              localPath,
            });
          }
          tags.push(
            formatSandboxAttachmentTag(
              sanitizedName,
              localPath,
              messageIndex === lastUserIdx
                ? "requested_this_run"
                : "not_requested_this_run",
              messageIndex === lastUserIdx
                ? undefined
                : getLegacySandboxAttachmentLocalPath(
                    uploadBasePath,
                    sanitizedName,
                  ),
            ),
          );
        }
      }

      const { localPath: _localPath, ...safePart } = part;
      nextParts[i] = safePart;
    }

    if (tags.length > 0) {
      const text = tags.join("\n");
      nextParts.push({
        type: "text",
        text,
      });
      attachmentTags.push({
        messageId: message.id,
        text,
        fileIndexes,
        requestedThisRun: messageIndex === lastUserIdx,
      });
    }

    return {
      ...message,
      parts: nextParts,
    } as UIMessage;
  });

  logLocalAttachmentDebug("prepared-trigger-local-files", () => ({
    fileCount: sandboxFiles.length,
    scrubbedHasLocalPath:
      JSON.stringify(preparedMessages).includes("localPath"),
  }));

  return { messages: preparedMessages, sandboxFiles, attachmentTags };
};

type ObservedCurlFailure = Parameters<
  typeof recordAttachmentDownloadFailure
>[1];

/**
 * A message-derived exit may preserve existing control flow without proving a
 * process result. Only a confirmed E2B command exit is evidence, and only SDK
 * stderr is evidence of what curl printed. Its own SDK stdout carries only the
 * command's static progress marker, read by the diagnostic for exit 28 or 35.
 * The confirmed-exit flag scopes cloud-only exit 60 wording to this caller.
 */
const observedCloudCurlFailure = (
  sandbox: any,
  result: SandboxCommandResult,
): ObservedCurlFailure | undefined => {
  try {
    const commandFailure = getAttachmentCommandFailureContext(result);
    const observedExit =
      result.error === undefined ||
      (commandFailure?.attachment_command_error_kind === "command_exit" &&
        (commandFailure.attachment_command_stage === "foreground" ||
          (commandFailure.attachment_command_stage === "wait" &&
            commandFailure.attachment_command_exit_observed === true)));
    if (
      observedExit &&
      !result.exitCodeFromErrorMessage &&
      isE2BSandbox(sandbox) &&
      Number.isInteger(result.exitCode) &&
      result.exitCode > 0 &&
      result.exitCode <= 255
    ) {
      return {
        platform: "unknown",
        shell: "bash",
        httpClient: "curl",
        exitCode: result.exitCode,
        // The legacy error keeps its fallback text; it is not SDK stderr.
        stderr: result.stderrFromErrorMessage ? "" : result.stderr,
        ...(!result.stdoutUnreported && {
          cloudCurlProgressStdout: result.stdout,
        }),
        cloudCurlExitObserved: true,
      };
    }
  } catch {
    // An optional diagnostic must not replace the transfer failure.
  }
  return undefined;
};

/** curl exit 6, or exit 28 whose own wording names only name resolution. */
const isNameResolutionFailure = (failure: ObservedCurlFailure): boolean =>
  failure.exitCode === 6 ||
  (failure.exitCode === 28 &&
    getAttachmentDownloadFailureContext(
      recordAttachmentDownloadFailure({}, failure),
    )?.attachment_download_timeout_hint === "resolving");

const WORKER_ATTACHMENT_RELAY_TIMEOUT_MS = 120_000;
const WORKER_ATTACHMENT_RELAY_MAX_ATTEMPTS = 3;
const WORKER_ATTACHMENT_RELAY_MAX_REDIRECTS = 3;

const redactSignedDownloadUrl = (url: string): string => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split("?")[0];
  }
};

const relayAttachmentFromWorkerToSandbox = async (
  sandbox: any,
  url: string,
  localPath: string,
  signal?: AbortSignal,
): Promise<void> => {
  let lastError: unknown;
  for (
    let attempt = 1;
    attempt <= WORKER_ATTACHMENT_RELAY_MAX_ATTEMPTS;
    attempt++
  ) {
    signal?.throwIfAborted();
    const attemptController = new AbortController();
    const timeoutId = setTimeout(
      () => attemptController.abort(new Error("Attachment download timed out")),
      WORKER_ATTACHMENT_RELAY_TIMEOUT_MS,
    );
    const onCallerAbort = () => attemptController.abort(signal?.reason);
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    let activeBody: ReadableStream<Uint8Array> | null = null;
    try {
      let currentUrl = url;
      let response: Response | null = null;
      for (let hop = 0; hop <= WORKER_ATTACHMENT_RELAY_MAX_REDIRECTS; hop++) {
        validateDownloadUrl(currentUrl);
        response = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: attemptController.signal,
        });
        if (
          response.status >= 300 &&
          response.status < 400 &&
          response.headers.get("location")
        ) {
          const nextUrl = new URL(
            response.headers.get("location")!,
            currentUrl,
          ).toString();
          await response.body?.cancel().catch(() => undefined);
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!response) {
        throw new Error("Attachment relay did not receive a response");
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("Too many redirects while fetching attachment");
      }
      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel().catch(() => undefined);
        const retryable = status === 408 || status === 429 || status >= 500;
        const err = new Error(
          `Attachment relay HTTP ${status} for ${redactSignedDownloadUrl(currentUrl)}`,
        );
        if (!retryable || attempt === WORKER_ATTACHMENT_RELAY_MAX_ATTEMPTS) {
          throw err;
        }
        lastError = err;
        await delay(500 * attempt, signal);
        continue;
      }
      // Stream response.body directly into E2B's filesystem API so concurrent
      // attachments do not buffer full payloads in worker RAM, and propagate
      // the abort signal into files.write so Stop cancels immediately.
      const payload = response.body ?? (await response.arrayBuffer());
      activeBody = response.body ?? null;
      await sandbox.files.write(localPath, payload, {
        requestTimeoutMs: WORKER_ATTACHMENT_RELAY_TIMEOUT_MS,
        signal: attemptController.signal,
      });
      activeBody = null;
      signal?.throwIfAborted();
      return;
    } catch (error) {
      await activeBody?.cancel().catch(() => undefined);
      throwIfAttachmentAborted(signal, error);
      // Policy rejections (blocked/invalid URLs or redirect caps) are never retryable.
      if (
        error instanceof Error &&
        (error.message.startsWith("Download URL") ||
          error.message.startsWith("Invalid download URL") ||
          error.message.startsWith("Too many redirects"))
      ) {
        throw error;
      }
      lastError = error;
      if (attempt === WORKER_ATTACHMENT_RELAY_MAX_ATTEMPTS) {
        throw error;
      }
      await delay(500 * attempt, signal);
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to relay attachment to Cloud sandbox");
};

/**
 * Downloads a file from URL to sandbox path
 * Works with both E2B and CentrifugoSandbox
 */
const downloadFileToSandbox = async (
  sandbox: any,
  url: string,
  localPath: string,
  signal?: AbortSignal,
): Promise<void> => {
  let route: AttachmentDownloadRoute = "selection";
  try {
    signal?.throwIfAborted();
    validateDownloadUrl(url);

    // CentrifugoSandbox has downloadFromUrl method
    if (sandbox.files?.downloadFromUrl) {
      route = "native_method";
      await sandbox.files.downloadFromUrl(
        url,
        localPath,
        ...(signal ? [{ signal }] : []),
      );
      signal?.throwIfAborted();
      return;
    }

    // Restricted/offline isolated Cloud sandboxes block direct outbound S3
    // downloads inside the VM, so stream from the worker via E2B's filesystem
    // API (which also creates parent directories automatically).
    if (
      isE2BSandbox(sandbox) &&
      shouldUseWorkerFileRelayForSandbox(sandbox) &&
      typeof sandbox.files?.write === "function"
    ) {
      route = "native_method";
      await relayAttachmentFromWorkerToSandbox(sandbox, url, localPath, signal);
      return;
    }

    route = "generic_command";
    // E2B sandbox - use curl with --create-dirs to avoid a separate mkdir race
    const escapedUrl = url.replace(/'/g, "'\\''");
    const escapedLocalPath = localPath.replace(/'/g, "'\\''");

    // Transient curl exit codes worth retrying at the JS layer as a safety net
    // on top of curl's own --retry. Covers post-resume filesystem hiccups and
    // flaky network recv:
    //   6  = could not resolve host (DNS lag after sandbox resume)
    //   7  = couldn't connect
    //   18 = partial transfer
    //   56 = failure receiving network data
    // Write failures go straight to the writable-path fallback. Repeating the
    // same destination cannot repair permissions or a full filesystem.
    const TRANSIENT_CURL_EXIT_CODES = new Set([6, 7, 18, 56]);
    const MAX_ATTEMPTS = 3;

    // The body goes to -o, so stdout carries only each invocation's static
    // progress marker, read only from its own observed failing result.
    const buildCurlCommand = (dnsPin?: string) =>
      `curl -fsSL --connect-timeout 10 --max-time 120 ` +
      `--retry 3 --retry-max-time 120 --retry-connrefused --retry-delay 1 --create-dirs ` +
      `-w ${shellQuote(CURL_PROGRESS_WRITE_OUT)} ` +
      (dnsPin ? `--resolve ${shellQuote(dnsPin)} ` : "") +
      `-o '${escapedLocalPath}' '${escapedUrl}'`;
    const curlCmd = buildCurlCommand();

    // --retry-max-time bounds when another attempt may start, not its duration.
    // The last attempt can consume another --max-time. Keep the SDK stream open
    // beyond both budgets so curl reports its exit instead of replaying a healthy
    // slow transfer after the SDK's default 60-second timeout. Stop still kills
    // only the owned command through runAttachmentCommand.
    const commandOptions = { timeoutMs: 250_000 };
    let result = await runSandboxCommand(
      sandbox,
      curlCmd,
      signal,
      commandOptions,
    );
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (result.exitCode === 0) return;
      if (
        attempt === MAX_ATTEMPTS ||
        !TRANSIENT_CURL_EXIT_CODES.has(result.exitCode)
      ) {
        break;
      }
      console.warn(
        `[sandbox-download] curl exit ${result.exitCode} on attempt ${attempt}/${MAX_ATTEMPTS}, retrying`,
      );
      await delay(500 * attempt, signal);
      result = await runSandboxCommand(
        sandbox,
        curlCmd,
        signal,
        commandOptions,
      );
    }

    // The workspace could not resolve the host. When its egress is
    // unrestricted, give curl one worker-resolved address for the same HTTPS
    // request. Anything short of an observed result keeps the original failure.
    const resolutionFailure = observedCloudCurlFailure(sandbox, result);
    let dnsFallback: AttachmentDownloadDnsFallback | undefined;
    if (resolutionFailure && isNameResolutionFailure(resolutionFailure)) {
      const fallback: AttachmentDownloadDnsFallback = {
        decision: "unavailable",
        retryResult: "not_attempted",
      };
      dnsFallback = fallback;
      let dnsPin: string | null = null;
      try {
        dnsPin = await resolveCloudAttachmentDnsPin(
          sandbox,
          url,
          signal,
          (decision, networkReason, egressListShape) => {
            fallback.decision = decision;
            fallback.networkReason = networkReason;
            fallback.egressListShape = egressListShape;
          },
        );
      } catch (error) {
        throwIfAttachmentAborted(signal, error);
      }
      signal?.throwIfAborted();
      if (dnsPin) {
        console.info(
          "[sandbox-download] retrying once with a worker-resolved address",
        );
        let pinned: SandboxCommandResult | undefined;
        try {
          pinned = await runSandboxCommand(
            sandbox,
            buildCurlCommand(dnsPin),
            signal,
            commandOptions,
            1,
          );
        } catch (error) {
          throwIfAttachmentAborted(signal, error);
          fallback.retryResult = "threw";
        }
        if (pinned?.exitCode === 0) return;
        if (pinned && observedCloudCurlFailure(sandbox, pinned)) {
          result = pinned;
          fallback.retryResult = "nonzero";
        } else if (pinned) fallback.retryResult = "unobserved";
      }
    }

    // Redact signed query params (e.g. S3 X-Amz-Signature) before logging.
    let safeUrl = url;
    try {
      const parsed = new URL(url);
      safeUrl = `${parsed.origin}${parsed.pathname}`;
    } catch {
      safeUrl = url.split("?")[0];
    }

    const error = copyAttachmentCommandFailureContext(
      result,
      new Error(
        `Failed to download file: ${result.stderr}\n` +
          `  url: ${safeUrl}\n` +
          `  path: ${localPath}\n` +
          `  exitCode: ${result.exitCode}`,
      ),
    );
    const observedFailure = observedCloudCurlFailure(sandbox, result);
    if (observedFailure) {
      recordAttachmentDownloadFailure(error, observedFailure);
      if (dnsFallback) recordAttachmentDownloadDnsFallback(error, dnsFallback);
    }
    throw error;
  } catch (error) {
    recordAttachmentDownloadRoute(error, route);
    throw error;
  }
};

const copyLocalFileToSandbox = async (
  sandbox: any,
  sourcePath: string,
  localPath: string,
  signal?: AbortSignal,
  setupDeadlineAt?: number,
): Promise<void> => {
  signal?.throwIfAborted();
  if (!sandbox.files?.copyLocal) {
    throw new Error(
      "Desktop-local attachments require a desktop local sandbox.",
    );
  }

  await sandbox.files.copyLocal(
    sourcePath,
    localPath,
    ...(setupDeadlineAt !== undefined
      ? [{ ...(signal && { signal }), setupDeadlineAt }]
      : signal
        ? [{ signal }]
        : []),
  );
  signal?.throwIfAborted();
};

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, "'\\''")}'`;

const UPLOAD_PATH_FALLBACK_PREFIXES = [
  `${LOCAL_SANDBOX_UPLOAD_ROOT}/`,
  `${CLOUD_SANDBOX_UPLOAD_ROOT}/`,
];

const UPLOAD_PATH_FALLBACK_ERROR_PATTERN =
  /permission denied|read-only file system|cannot create directory|failed to create directory|exitCode:\s*23|exit status 23|curl:\s*\(23\)|write error|failed writing body|failure writing output|no space left on device/i;

const shouldTryUploadPathFallback = (
  localPath: string,
  error: unknown,
): boolean => {
  if (
    !UPLOAD_PATH_FALLBACK_PREFIXES.some((prefix) =>
      localPath.startsWith(prefix),
    )
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return UPLOAD_PATH_FALLBACK_ERROR_PATTERN.test(message);
};

const resolveWritableUploadFallbackPath = async (
  sandbox: any,
  originalLocalPath: string,
  signal?: AbortSignal,
  requireFreeSpace = false,
): Promise<string | null> => {
  signal?.throwIfAborted();
  const fileName = originalLocalPath.split(/[/\\]/).pop();
  if (!fileName || !sandbox.commands?.run) return null;
  const fallbackDirectory = `fallback-${randomUUID()}`;

  const script = [
    `filename=${shellQuote(fileName)}`,
    `for base in "\${TMPDIR:-/tmp}" /var/tmp "\${HOME:-}" "\${PWD:-.}"; do`,
    `  [ -n "$base" ] || continue`,
    ...(requireFreeSpace
      ? [
          `  df -Pk "$base" 2>/dev/null | awk 'NR > 1 && $4 > 0 { free = 1 } END { exit !free }' || continue`,
        ]
      : []),
    `  root="$base/hackerai-upload"`,
    `  mkdir -p "$root" 2>/dev/null && [ -w "$root" ] || continue`,
    `  root="$(cd "$root" 2>/dev/null && pwd -P)" || continue`,
    // A reused sandbox can contain a stale root-owned file with the same
    // basename. Reserve a fresh directory so the fallback destination cannot
    // collide with an existing file that the sandbox user cannot overwrite.
    `  dir="$root/${fallbackDirectory}"`,
    `  mkdir "$dir" 2>/dev/null || continue`,
    `  printf '%s/%s' "$dir" "$filename"`,
    `  exit 0`,
    `done`,
    `exit 1`,
  ].join("\n");

  const result = await runAttachmentCommand(sandbox, script, signal, {
    displayName: "",
  });
  signal?.throwIfAborted();
  if (result.exitCode !== 0) return null;
  const fallbackPath = result.stdout.trim();
  return fallbackPath ? fallbackPath : null;
};

type FallbackWriteProbeResult =
  | "writable"
  | "permission_denied"
  | "disk_full"
  | "quota_exceeded"
  | "read_only"
  | "other_error";
// Closed values only; never the probe's errno, ids, modes or sizes.
const FALLBACK_WRITE_PROBE_RESULTS: ReadonlySet<unknown> = new Set([
  "writable",
  "permission_denied",
  "disk_full",
  "quota_exceeded",
  "read_only",
  "other_error",
] satisfies FallbackWriteProbeResult[]);
type FallbackWriteProbeFields = {
  fallback_write_probe_version: 1;
  fallback_write_probe_state:
    "returned" | "parent_unconfirmed" | "unavailable" | "budget_exhausted";
  fallback_write_probe_result?: FallbackWriteProbeResult;
};
const FALLBACK_WRITE_PROBE_WAIT_MS = 5_000;

/**
 * On the generic E2B route, downloadFileToSandbox records a result context only
 * for its own observed curl exit, so this proves curl reported its local write
 * failure and exited rather than relying on message text.
 */
const isObservedCloudCurlWriteFailure = (error: unknown): boolean => {
  try {
    const context = getAttachmentDownloadFailureContext(error);
    return (
      context?.attachment_download_route === "generic_command" &&
      context.attachment_download_diagnostic_version === 1 &&
      context.attachment_download_platform === "unknown" &&
      context.attachment_download_shell === "bash" &&
      context.attachment_download_http_client === "curl" &&
      context.attachment_download_exit_code === 23 &&
      !hasUnknownExecutionOutcome(error)
    );
  } catch {
    return false;
  }
};

/**
 * Probe the exact reserved fallback path once, as the transfer's own user,
 * from the shared per-attempt cap. Stop and the deadline also signal the
 * adapter to clean up an owned probe, including when its PID arrives late.
 */
const probeCloudFallbackWrite = async (
  sandbox: any,
  fallbackPath: string,
  signal: AbortSignal | undefined,
  probeBudget: { remaining: number },
): Promise<FallbackWriteProbeFields> => {
  const state = (
    fallback_write_probe_state: FallbackWriteProbeFields["fallback_write_probe_state"],
  ): FallbackWriteProbeFields => ({
    fallback_write_probe_version: 1,
    fallback_write_probe_state,
  });
  if (probeBudget.remaining <= 0) return state("budget_exhausted");
  probeBudget.remaining--;
  const deadline = new AbortController();
  const probeSignal = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal;
  const stopped = Promise.withResolvers<undefined>();
  const onAbort = () => stopped.resolve(undefined);
  const timer = setTimeout(
    () => deadline.abort(),
    FALLBACK_WRITE_PROBE_WAIT_MS,
  );
  probeSignal.addEventListener("abort", onAbort, { once: true });
  try {
    probeSignal.throwIfAborted();
    // The attachment can settle while the adapter waits for a late process
    // receipt or cleanup. An expired measurement cannot emit a late result.
    const diagnostics = await Promise.race([
      probeSandboxUploadWrite(sandbox, fallbackPath, probeSignal),
      stopped.promise,
    ]);
    if (probeSignal.aborted || diagnostics?.probe_status !== "ok")
      return state("unavailable");
    const result = diagnostics.write_probe_result;
    if (!FALLBACK_WRITE_PROBE_RESULTS.has(result)) return state("unavailable");
    // A missing reserved directory makes the probe write in an ancestor.
    if (diagnostics.probe_directory_is_parent !== true)
      return state("parent_unconfirmed");
    return {
      ...state("returned"),
      fallback_write_probe_result: result as FallbackWriteProbeResult,
    };
  } catch {
    // A diagnostic rejection cannot replace the transfer failure.
    return state("unavailable");
  } finally {
    clearTimeout(timer);
    probeSignal.removeEventListener("abort", onAbort);
  }
};

const stageSandboxFile = async (
  sandbox: any,
  file: SandboxFile,
  options: UploadSandboxFilesOptions | undefined,
  probeBudget: { remaining: number },
  stagingAttempt: "initial" | "reconnect_retry",
): Promise<SandboxFilePathRewrite | null> => {
  const signal = options?.signal;
  const setupDeadlineAt = options?.localCopySetupDeadlineAt;
  signal?.throwIfAborted();
  try {
    if (file.kind === "url") {
      await downloadFileToSandbox(sandbox, file.url, file.localPath, signal);
    } else {
      await copyLocalFileToSandbox(
        sandbox,
        file.path,
        file.localPath,
        signal,
        setupDeadlineAt,
      );
    }
    return null;
  } catch (error) {
    throwIfAttachmentAborted(signal, error);
    if (!shouldTryUploadPathFallback(file.localPath, error)) {
      throw error;
    }
    const sandboxFields = getSandboxLogFields(sandbox);
    const diagnostics =
      sandboxFields.sandbox_provider === "e2b" && probeBudget.remaining-- > 0
        ? await probeSandboxUploadWrite(sandbox, file.localPath, signal)
        : {
            probe_status:
              sandboxFields.sandbox_provider === "e2b"
                ? "budget_exhausted"
                : "not_e2b",
          };
    const initialReason = classifySandboxUploadFailureReason(
      file,
      error,
      classifySandboxUploadReadinessFailure(error),
    );
    const recordOutcome = (
      outcome: "retrying" | "recovered" | "failed" | "unavailable",
      finalError?: unknown,
      fallbackWriteProbe?: FallbackWriteProbeFields,
    ) => {
      const fields = {
        ...sandboxFields,
        staging_attempt: stagingAttempt,
        failure_kind: file.kind,
        initial_failure_reason: initialReason,
        initial_failure_exit_code: extractCommandExitCode(error),
        fallback_outcome: outcome,
        ...(finalError !== undefined && {
          final_failure_reason: classifySandboxUploadFailureReason(
            file,
            finalError,
            classifySandboxUploadReadinessFailure(finalError),
          ),
          final_failure_exit_code: extractCommandExitCode(finalError),
        }),
        ...Object.fromEntries(
          Object.entries(diagnostics).map(([key, value]) => [
            `diagnostics_${key}`,
            value,
          ]),
        ),
        ...fallbackWriteProbe,
      };
      logSandboxUploadEvent(
        "sandbox_attachment_staging_fallback",
        sandbox,
        options,
        fields,
        outcome === "recovered" ? "info" : "warn",
      );
    };
    // curl's exit 23 hides ENOSPC. A one-byte probe can succeed even when
    // no blocks remain. Allow a fallback on another filesystem, but avoid
    // transferring again to a destination that also has no free blocks.
    const diskFull =
      diagnostics.probe_status === "ok" &&
      (diagnostics.available_bytes === 0 ||
        diagnostics.write_probe_result === "disk_full" ||
        diagnostics.write_probe_result === "quota_exceeded");
    const transferError = diskFull
      ? copyAttachmentCommandFailureContext(
          error,
          Object.assign(
            new Error("No space left on device while staging attachment", {
              cause: error,
            }),
            { exitCode: extractCommandExitCode(error) },
          ),
        )
      : error;
    // Cloud curl transfers reserve a private directory: a shared root left
    // unwritable in a reused workspace must not disqualify every base. Native
    // transfers keep their existing shared-root fallback.
    const reserveFallbackPath =
      file.kind === "url" &&
      !sandbox.files?.downloadFromUrl &&
      isE2BSandbox(sandbox)
        ? reserveCloudUploadFallbackPath
        : resolveWritableUploadFallbackPath;
    // Reserving a fallback writes a directory; never start it past the budget.
    if (
      file.kind === "localPath" &&
      setupDeadlineAt !== undefined &&
      Date.now() >= setupDeadlineAt
    )
      throw new AttachmentLocalCopySetupDeadlineError();

    let fallbackPath: string | null;
    try {
      fallbackPath = await reserveFallbackPath(
        sandbox,
        file.localPath,
        signal,
        diskFull,
      );
    } catch (fallbackError) {
      throwIfAttachmentAborted(signal, fallbackError);
      recordOutcome("unavailable", transferError);
      // E2B throws for a nonzero exit instead of returning it. A failed
      // best-effort directory probe must not replace the transfer cause.
      throw transferError;
    }
    if (!fallbackPath || fallbackPath === file.localPath) {
      recordOutcome("unavailable", transferError);
      throw transferError;
    }

    recordOutcome("retrying");

    const fallbackFile = { ...file, localPath: fallbackPath } as SandboxFile;
    try {
      if (fallbackFile.kind === "url") {
        await downloadFileToSandbox(
          sandbox,
          fallbackFile.url,
          fallbackFile.localPath,
          signal,
        );
      } else {
        await copyLocalFileToSandbox(
          sandbox,
          fallbackFile.path,
          fallbackFile.localPath,
          signal,
          setupDeadlineAt,
        );
      }
    } catch (fallbackError) {
      throwIfAttachmentAborted(signal, fallbackError);
      const fallbackWriteProbe =
        reserveFallbackPath === reserveCloudUploadFallbackPath &&
        isObservedCloudCurlWriteFailure(fallbackError) &&
        !hasUnknownExecutionOutcome(transferError)
          ? await probeCloudFallbackWrite(
              sandbox,
              fallbackPath,
              signal,
              probeBudget,
            )
          : undefined;
      recordOutcome("failed", fallbackError, fallbackWriteProbe);
      const originalMessage =
        transferError instanceof Error
          ? transferError.message
          : String(transferError);
      const fallbackMessage =
        fallbackError instanceof Error
          ? fallbackError.message
          : String(fallbackError);
      const combinedError = Object.assign(
        new Error(
          `${originalMessage}\nFallback upload path also failed: ${fallbackMessage}`,
        ),
        {
          exitCode: extractCommandExitCode(fallbackError),
          // Either transfer may still be writing: staging must not repeat.
          ...([transferError, fallbackError].some(
            hasUnknownExecutionOutcome,
          ) && { executionOutcome: "unknown" as const }),
        },
      );
      copyAttachmentCommandFailureContext(fallbackError, combinedError);
      copyAttachmentDownloadFailureContext(fallbackError, combinedError);
      // Final attempt only: the first transfer's cause never carries over.
      if (isDesktopStopUnconfirmed(fallbackError))
        markDesktopStopUnconfirmed(combinedError);
      if (isWindowsPathConversionError(fallbackError))
        markWindowsPathConversionError(combinedError);
      if (isWindowsProjectFolderError(fallbackError))
        markWindowsProjectFolderError(combinedError);
      if (file.kind === "localPath") {
        // Final attempt only: a thrown retry has no returned-copy context.
        copyLocalCopyFailureContext(fallbackError, combinedError);
        finalLocalCopyReasons.set(
          combinedError,
          classifyLocalCopyFailure(fallbackError),
        );
      } else {
        // The combined message keeps both attempts, but the final diagnostic
        // must not mistake an earlier path failure for the terminal cause.
        finalUrlTransferReasons.set(
          combinedError,
          classifySandboxUploadFailureReason(
            file,
            fallbackError,
            classifySandboxUploadReadinessFailure(fallbackError),
          ),
        );
      }
      throw combinedError;
    }

    recordOutcome("recovered");
    return { from: file.localPath, to: fallbackPath };
  }
};

const getUrlWithoutQuery = (url: string): string => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split("?")[0];
  }
};

const getUrlPathname = (url: string): string | undefined => {
  try {
    const pathname = new URL(url).pathname;
    return pathname && pathname !== "/" ? pathname : undefined;
  } catch {
    return undefined;
  }
};

const getPathBasename = (path: string): string | undefined => {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1];
};

const redactSensitiveValues = (
  message: string,
  values: Array<string | undefined>,
  replacement: string,
): string => {
  const orderedValues = [...new Set(values.filter(Boolean) as string[])].sort(
    (left, right) => right.length - left.length,
  );
  for (const value of orderedValues) {
    message = message.split(value).join(replacement);
  }
  return message;
};

const summarizeSandboxUploadFailure = (
  file: SandboxFile,
  error: unknown,
  phase: "acquisition" | "readiness" | "transfer" = "transfer",
  sandbox?: any,
): SandboxUploadFailureDetail => {
  const sandboxReadinessReason =
    phase === "acquisition"
      ? classifySandboxUploadReadinessFailure(error)
      : "unknown";
  const sandboxFields = sandbox ? getSandboxLogFields(sandbox) : undefined;
  // Acquisition has no sandbox instance yet. Preserve only known wrapper names
  // for terminal diagnostics, independently of the retry-driving classifier.
  const errorName =
    phase === "acquisition" &&
    error instanceof Error &&
    ACQUISITION_ERROR_NAMES.has(error.name)
      ? error.name
      : undefined;
  const acquisitionError =
    error instanceof CloudAcquisitionBudgetExhaustedError ? error.cause : error;
  const acquisitionStage =
    phase === "acquisition" &&
    acquisitionError instanceof CloudAcquisitionTimeoutError
      ? parseCloudAcquisitionStage(acquisitionError.acquisitionStage)
      : undefined;
  const commandFailureContext = getAttachmentCommandFailureContext(error);
  const downloadFailureContext = getAttachmentDownloadFailureContext(error);
  const localCopyFailureContext =
    file.kind === "localPath" && phase === "transfer"
      ? getLocalCopyFailureContext(error)
      : undefined;
  const summary: SandboxUploadFailureDetail = {
    kind: file.kind,
    phase,
    error: redactSandboxUploadError(file, error),
    // Native terminal errors use -1 rather than a process exit status. Retain
    // that sentinel in diagnostics without changing command retry parsing.
    exitCode:
      extractCommandExitCode(error) ??
      (/^[ \t]*exitCode:[ \t]*-1[ \t\r]*$/im.test(errorMessage(error))
        ? -1
        : null),
    reason: classifySandboxUploadFailureReason(
      file,
      error,
      sandboxReadinessReason,
    ),
    ...(file.kind === "localPath" &&
      phase === "transfer" && {
        localCopyFailureReason: classifyLocalCopyFailure(error),
      }),
    transientSandboxCommand: isTransientSandboxCommandError(error),
    ...(hasUnknownExecutionOutcome(error) && {
      executionOutcome: "unknown" as const,
    }),
    sandboxReadinessReason,
    // Probe attribution is diagnostic only; acquisition and retry policy keep
    // their existing classification and budget.
    ...(phase === "readiness" && {
      readinessProbeReason: classifySandboxUploadReadinessProbeFailure(error),
    }),
    ...(commandFailureContext && { commandFailureContext }),
    ...(downloadFailureContext && { downloadFailureContext }),
    ...(localCopyFailureContext && { localCopyFailureContext }),
    ...(sandboxFields?.sandbox_provider && {
      sandboxProvider: sandboxFields.sandbox_provider,
    }),
    ...(errorName && {
      errorName,
    }),
    ...(acquisitionStage && { acquisitionStage }),
    // A blocked later acquisition carries the original failure as its cause.
    ...(phase === "acquisition" &&
      classifyPermanentCloudFailure(acquisitionError) ===
        "workspace_recovery_required" && {
        workspaceRecoveryRequired: true as const,
      }),
  };

  if (phase === "transfer" && isWindowsPathConversionError(error))
    summary.windowsPathConversionHint = true;
  if (file.kind === "url") {
    if (phase === "transfer" && isWindowsProjectFolderError(error))
      summary.windowsProjectFolderHint = true;
    summary.urlLength = file.url.length;
    summary.protocol = file.url.split("://")[0];
  }

  return summary;
};

const shouldRetryAfterReconnect = (
  options: UploadSandboxFilesOptions | undefined,
): boolean => {
  const value = options?.retryAfterReconnectOnTransientFailure;
  if (typeof value === "function") return value();
  return value === true;
};

/** Sandbox IDs stay in operational logs, never product analytics. */
const logSandboxUploadEvent = (
  event: string,
  sandbox: any,
  options: UploadSandboxFilesOptions | undefined,
  fields: Record<string, unknown>,
  level: "info" | "warn",
) => {
  try {
    const context = options?.logContext;
    const release =
      context?.release ??
      process.env.VERCEL_GIT_COMMIT_SHA ??
      process.env.GITHUB_SHA;
    const common = {
      ...fields,
      service: context?.service ?? "chat-handler",
      environment:
        context?.environment ??
        process.env.TRIGGER_ENV ??
        process.env.VERCEL_ENV ??
        process.env.NODE_ENV ??
        "unknown",
      request_id: context?.requestId ?? null,
      chat_id: context?.chatId ?? null,
      release:
        typeof release === "string" && /^[\w.-]{1,128}$/.test(release)
          ? release
          : "unknown",
      ...(context?.service === "agent-long" && {
        trigger_run_id: context.requestId ?? null,
      }),
      sandbox_attachment_diagnostics_version: 1,
    };
    const sandboxId =
      typeof sandbox.sandboxId === "string" &&
      /^[\w-]{1,128}$/.test(sandbox.sandboxId)
        ? sandbox.sandboxId
        : undefined;
    const payload = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      ...common,
      ...(sandboxId && { sandbox_id: sandboxId }),
    });
    if (level === "warn") console.warn(payload);
    else console.info(payload);
    if (context?.userId)
      phLogger.event(event, { userId: context.userId, ...common });
  } catch {
    // Diagnostics must never turn a recovered attachment into a chat failure.
  }
};

const getSandboxUploadFailureReasonCounts = (
  result: SandboxUploadResult,
): Record<string, number> =>
  (result.failureDetails ?? []).reduce<Record<string, number>>(
    (counts, failure) => {
      counts[failure.reason] = (counts[failure.reason] ?? 0) + 1;
      return counts;
    },
    {},
  );

const uploadSandboxFilesOnce = async (
  sandboxFiles: SandboxFile[],
  sandbox: any,
  options?: UploadSandboxFilesOptions,
  stagingAttempt: "initial" | "reconnect_retry" = "initial",
): Promise<SandboxUploadResult> => {
  // Unconfirmed cleanup must escape before normal staging diagnostics or
  // retries. Only the Cloud adapter records a cancellation receipt. For a
  // concurrent batch report the one error we propagate, once.
  const reportCleanup = (error: unknown, phase: "readiness" | "transfer") => {
    const receipt = getAttachmentCommandFailureContext(error);
    const outcome = receipt?.attachment_command_cleanup_outcome;
    if (
      receipt?.attachment_command_stage !== "cancel" ||
      (outcome !== "failed" && outcome !== "invalid_receipt")
    )
      return;
    logSandboxUploadEvent(
      "sandbox_attachment_cleanup_unconfirmed",
      sandbox,
      options,
      {
        staging_attempt: stagingAttempt,
        cleanup_phase: phase,
        attachment_command_cleanup_outcome: outcome,
        cancellation_requested: options?.signal?.aborted === true,
      },
      "warn",
    );
  };

  // Concurrent attachments share a cap; diagnostics must not amplify a failure.
  const probeBudget = { remaining: 3 };
  let readinessFailure: unknown;
  let readinessFailed = false;
  try {
    await checkAttachmentReadiness(sandbox, options?.signal);
  } catch (error) {
    if (error instanceof AttachmentCommandCleanupError)
      reportCleanup(error, "readiness");
    throwIfAttachmentAborted(options?.signal, error);
    readinessFailure = error;
    readinessFailed = true;
  }
  const results: PromiseSettledResult<SandboxFilePathRewrite | null>[] =
    readinessFailed
      ? sandboxFiles.map(() => ({
          status: "rejected",
          reason: readinessFailure,
        }))
      : await Promise.allSettled(
          sandboxFiles.map((file) =>
            stageSandboxFile(
              sandbox,
              file,
              options,
              probeBudget,
              stagingAttempt,
            ),
          ),
        );

  const cleanupFailure = results.find(
    (result) =>
      result.status === "rejected" &&
      result.reason instanceof AttachmentCommandCleanupError,
  );
  if (cleanupFailure?.status === "rejected") {
    reportCleanup(cleanupFailure.reason, "transfer");
    throw cleanupFailure.reason;
  }
  options?.signal?.throwIfAborted();
  // The caller's budget ends this admission; it is not a per-file failure to
  // report, fall back from or retry after reconnecting.
  const setupDeadline = results.find(
    (result) =>
      result.status === "rejected" &&
      result.reason instanceof AttachmentLocalCopySetupDeadlineError,
  );
  if (setupDeadline?.status === "rejected") throw setupDeadline.reason;

  const failedIndices = results
    .map((r, i) => (r.status === "rejected" ? i : -1))
    .filter((i) => i !== -1);

  const pathRewrites = results.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
  const failureDetails = failedIndices.map((i) =>
    summarizeSandboxUploadFailure(
      sandboxFiles[i],
      (results[i] as PromiseRejectedResult).reason,
      readinessFailed ? "readiness" : "transfer",
      sandbox,
    ),
  );

  logSandboxUploadEvent(
    "sandbox_attachment_staging_completed",
    sandbox,
    options,
    {
      ...getSandboxLogFields(sandbox),
      staging_attempt: stagingAttempt,
      total_count: sandboxFiles.length,
      failed_count: failedIndices.length,
      recovered_count: pathRewrites.length,
      direct_success_count:
        sandboxFiles.length - failedIndices.length - pathRewrites.length,
    },
    "info",
  );

  if (failureDetails.length > 0) {
    const primaryFailure = failureDetails[0];
    const commandFailure = primaryFailure.commandFailureContext;
    const readinessStartDiagnostics =
      primaryFailure.readinessProbeReason === "unknown" &&
      primaryFailure.sandboxProvider === "e2b" &&
      commandFailure?.attachment_command_stage === "start" &&
      commandFailure.attachment_command_error_kind === "other"
        ? {
            e2b_readiness_start_error_kind:
              classifyE2BReadinessStartError(readinessFailure),
          }
        : {};
    const readinessMissingPath =
      readinessFailed &&
      primaryFailure.readinessProbeReason === "process_start_missing_path" &&
      primaryFailure.sandboxProvider === "e2b" &&
      commandFailure?.attachment_command_stage === "start" &&
      commandFailure.attachment_command_error_kind === "other"
        ? classifyE2BReadinessMissingPath(readinessFailure)
        : undefined;
    if (
      readinessMissingPath === "dev_null" &&
      commandFailure?.attachment_command_handle_acquired === false
    )
      primaryFailure.readinessStartNullDeviceMissing = true;
    // Only the readiness probe's own SDK start timeout: no PID, so no exit.
    const readinessStartTimeoutOrigin =
      readinessFailed &&
      primaryFailure.readinessProbeReason === "operation_timeout" &&
      primaryFailure.sandboxProvider === "e2b" &&
      commandFailure?.attachment_command_stage === "start" &&
      commandFailure.attachment_command_handle_acquired === false &&
      commandFailure.attachment_command_error_kind === "timeout" &&
      commandFailure.attachment_command_exit_observed === undefined
        ? classifyE2BReadinessStartTimeoutOrigin(readinessFailure)
        : undefined;
    logSandboxUploadEvent(
      "sandbox_attachment_failure_diagnostics",
      sandbox,
      options,
      {
        ...getSandboxLogFields(sandbox),
        staging_attempt: stagingAttempt,
        failure_phase: readinessFailed ? "readiness" : "transfer",
        failure_reason: primaryFailure.reason,
        failure_exit_code: primaryFailure.exitCode,
        local_copy_failure_reason:
          primaryFailure.localCopyFailureReason ?? null,
        readiness_probe_reason: primaryFailure.readinessProbeReason ?? null,
        ...readinessStartDiagnostics,
        ...(readinessMissingPath && {
          e2b_readiness_missing_path_v1: readinessMissingPath,
        }),
        ...(readinessStartTimeoutOrigin && {
          e2b_readiness_start_timeout_origin_v1: readinessStartTimeoutOrigin,
        }),
        ...primaryFailure.commandFailureContext,
        ...primaryFailure.downloadFailureContext,
        ...primaryFailure.localCopyFailureContext,
        ...(await sampleAttachmentFailureMetrics(sandbox)),
      },
      "warn",
    );
    options?.signal?.throwIfAborted();
    const failureReasonCounts = failureDetails.reduce<Record<string, number>>(
      (counts, failure) => {
        counts[failure.reason] = (counts[failure.reason] ?? 0) + 1;
        return counts;
      },
      {},
    );
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "sandbox_attachment_staging_failed",
        service: options?.logContext?.service ?? "chat-handler",
        environment:
          process.env.TRIGGER_ENV ??
          process.env.VERCEL_ENV ??
          process.env.NODE_ENV ??
          "unknown",
        request_id: options?.logContext?.requestId ?? null,
        user_id: options?.logContext?.userId ?? null,
        chat_id: options?.logContext?.chatId ?? null,
        failed_count: failureDetails.length,
        total_count: sandboxFiles.length,
        failure_reason: primaryFailure.reason,
        failure_reason_counts: failureReasonCounts,
        failure_kind: primaryFailure.kind,
        ...(primaryFailure.kind === "localPath"
          ? { source_path: "[redacted-local-path]" }
          : {}),
        failure_exit_code: primaryFailure.exitCode,
        local_copy_failure_reason:
          primaryFailure.localCopyFailureReason ?? null,
        transient_sandbox_command: primaryFailure.transientSandboxCommand,
        sandbox_readiness_reason: primaryFailure.sandboxReadinessReason,
        readiness_probe_reason: primaryFailure.readinessProbeReason ?? null,
        ...readinessStartDiagnostics,
        sandbox_provider: primaryFailure.sandboxProvider ?? null,
        ...primaryFailure.commandFailureContext,
        ...primaryFailure.downloadFailureContext,
        ...primaryFailure.localCopyFailureContext,
        error_name: primaryFailure.errorName ?? null,
        error_code: primaryFailure.errorCode ?? null,
        error_http_status: primaryFailure.errorHttpStatus ?? null,
        error_request_id: primaryFailure.errorRequestId ?? null,
        error_retryable: primaryFailure.errorRetryable ?? null,
        validation_fields: primaryFailure.validationFields,
        failure_stage: readinessFailed ? "readiness" : "transfer",
        transfer_operation:
          primaryFailure.kind === "url" ? "download_url" : "copy_local_file",
        protocol: primaryFailure.protocol ?? null,
      }),
    );
    if (options?.logContext?.userId) {
      phLogger.event("sandbox_attachment_staging_failed", {
        userId: options.logContext.userId,
        chat_id: options.logContext.chatId,
        request_id: options.logContext.requestId ?? null,
        ...(options.logContext.service === "agent-long" &&
          options.logContext.requestId && {
            trigger_run_id: options.logContext.requestId,
          }),
        service: options.logContext.service,
        environment:
          process.env.TRIGGER_ENV ??
          process.env.VERCEL_ENV ??
          process.env.NODE_ENV ??
          "unknown",
        failed_count: failureDetails.length,
        total_count: sandboxFiles.length,
        failure_reason: primaryFailure.reason,
        failure_reason_counts: failureReasonCounts,
        failure_kind: primaryFailure.kind,
        failure_exit_code: primaryFailure.exitCode,
        local_copy_failure_reason:
          primaryFailure.localCopyFailureReason ?? null,
        transient_sandbox_command: primaryFailure.transientSandboxCommand,
        sandbox_readiness_reason: primaryFailure.sandboxReadinessReason,
        readiness_probe_reason: primaryFailure.readinessProbeReason ?? null,
        ...readinessStartDiagnostics,
        sandbox_provider: primaryFailure.sandboxProvider ?? null,
        sandbox_type: getSandboxLogFields(sandbox).sandbox_type,
        ...primaryFailure.commandFailureContext,
        ...primaryFailure.downloadFailureContext,
        ...primaryFailure.localCopyFailureContext,
        error_name: primaryFailure.errorName ?? null,
        error_code: primaryFailure.errorCode ?? null,
        error_http_status: primaryFailure.errorHttpStatus ?? null,
        error_request_id: primaryFailure.errorRequestId ?? null,
        error_retryable: primaryFailure.errorRetryable ?? null,
        validation_fields: primaryFailure.validationFields,
        failure_stage: readinessFailed ? "readiness" : "transfer",
        transfer_operation:
          primaryFailure.kind === "url" ? "download_url" : "copy_local_file",
        protocol: primaryFailure.protocol ?? null,
        sandbox_attachment_staging_failed_event_version: 1,
      });
    }
  }

  return {
    failedCount: failedIndices.length,
    pathRewrites,
    ...(failureDetails.length > 0 ? { failureDetails } : {}),
  };
};

// Staging again re-sends every attachment, so one operation whose outcome is
// unknown rules out the whole retry.
const hasTransientSandboxCommandFailure = (
  result: SandboxUploadResult,
): boolean =>
  !result.failureDetails?.some(
    (detail) => detail.executionOutcome === "unknown",
  ) &&
  (result.failureDetails?.some((detail) => detail.transientSandboxCommand) ??
    false);

export const getSandboxUploadFailureMetadata = (
  result: SandboxUploadResult,
): Record<string, unknown> | undefined => {
  const failure = result.failureDetails?.[0];
  if (!failure && !result.retriedAfterReconnect) return undefined;

  const cause = failure?.error
    ? failure.error.length > MAX_UPLOAD_FAILURE_CAUSE_LENGTH
      ? `${failure.error.slice(0, MAX_UPLOAD_FAILURE_CAUSE_LENGTH)}...`
      : failure.error
    : undefined;
  const acquisitionStage =
    failure?.phase === "acquisition"
      ? parseCloudAcquisitionStage(failure.acquisitionStage)
      : undefined;

  return {
    ...failure?.commandFailureContext,
    ...failure?.downloadFailureContext,
    ...failure?.localCopyFailureContext,
    ...(failure?.kind ? { upload_failure_kind: failure.kind } : {}),
    ...(failure?.phase ? { upload_failure_phase: failure.phase } : {}),
    ...(acquisitionStage
      ? { upload_failure_acquisition_stage: acquisitionStage }
      : {}),
    ...(failure?.readinessProbeReason
      ? { upload_failure_readiness_probe_reason: failure.readinessProbeReason }
      : {}),
    ...(failure?.reason ? { upload_failure_reason: failure.reason } : {}),
    ...(failure?.localCopyFailureReason
      ? { upload_failure_local_copy_reason: failure.localCopyFailureReason }
      : {}),
    ...(cause ? { upload_failure_cause: cause } : {}),
    ...(failure?.transientSandboxCommand !== undefined
      ? {
          upload_failure_transient_sandbox_command:
            failure.transientSandboxCommand,
        }
      : {}),
    ...(failure?.sandboxReadinessReason
      ? {
          upload_failure_sandbox_readiness_reason:
            failure.sandboxReadinessReason,
        }
      : {}),
    ...(failure?.sandboxProvider
      ? { upload_failure_sandbox_provider: failure.sandboxProvider }
      : {}),
    ...(failure?.errorName
      ? { upload_failure_error_name: failure.errorName }
      : {}),
    ...(failure?.errorCode
      ? { upload_failure_error_code: failure.errorCode }
      : {}),
    ...(failure?.errorHttpStatus !== undefined
      ? { upload_failure_error_http_status: failure.errorHttpStatus }
      : {}),
    ...(failure?.errorRequestId
      ? { upload_failure_error_request_id: failure.errorRequestId }
      : {}),
    ...(failure?.errorRetryable !== undefined
      ? { upload_failure_error_retryable: failure.errorRetryable }
      : {}),
    ...(failure?.validationFields
      ? { upload_failure_validation_fields: failure.validationFields }
      : {}),
    ...(failure?.protocol ? { upload_failure_protocol: failure.protocol } : {}),
    ...(typeof failure?.urlLength === "number"
      ? { upload_failure_url_length: failure.urlLength }
      : {}),
    ...(result.retriedAfterReconnect !== undefined
      ? {
          upload_retried_after_reconnect: result.retriedAfterReconnect,
        }
      : {}),
  };
};

export const getSandboxUploadUserMessage = (
  result: SandboxUploadResult,
): string => {
  // The Desktop fence blocks every attachment on this connection, even when
  // an earlier file in the batch failed for a different reason.
  if (
    result.failureDetails?.some(
      ({ reason }) => reason === "desktop_stop_unconfirmed",
    )
  ) {
    return "Desktop could not confirm an earlier command stopped. Quit and reopen HackerAI Desktop, then try the attachment again.";
  }

  const primaryFailure = result.failureDetails?.[0];
  if (primaryFailure?.windowsProjectFolderHint) {
    return "Windows could not start the attachment command. In HackerAI Desktop, check that the linked project folder is available on this computer, then try again.";
  }
  if (primaryFailure?.windowsPathConversionHint) {
    return "HackerAI Desktop could not convert the Windows attachment path. Check that Git Bash can run /usr/bin/cygpath, then try again.";
  }
  const downloadFailure = primaryFailure?.downloadFailureContext;
  if (
    primaryFailure?.kind === "url" &&
    primaryFailure.phase === "transfer" &&
    downloadFailure &&
    "attachment_download_runner_spawn_error" in downloadFailure &&
    downloadFailure.attachment_download_runner_spawn_error === "spawn_enoent"
  ) {
    return "The local connector could not start the attachment command. Check that its shell is installed, restart the connector from an existing folder, and try the attachment again.";
  }
  // No file claim here: the same state covers a pinned workspace that is gone.
  if (primaryFailure?.workspaceRecoveryRequired)
    return "Your cloud workspace needs recovery before attachments can be prepared, and trying again will not help. Use the workspace recovery prompt if one is shown, or contact HackerAI support.";
  // Only a few E2B URL failures can probe disk space. Another file in the
  // same batch can confirm disk exhaustion even when the first write could not.
  const reason =
    primaryFailure?.reason === "attachment_write_failed" &&
    primaryFailure.kind === "url" &&
    primaryFailure.phase === "transfer" &&
    primaryFailure.sandboxProvider === "e2b" &&
    result.failureDetails?.some(
      (failure) =>
        failure.reason === "attachment_disk_full" &&
        failure.kind === "url" &&
        failure.phase === "transfer" &&
        failure.sandboxProvider === "e2b",
    )
      ? "attachment_disk_full"
      : primaryFailure?.reason;
  switch (reason) {
    case "local_command_no_response":
      return "The selected computer stopped responding while preparing the attachment. Reconnect it in Remote Control, then try again.";
    case "local_command_unavailable":
      return "The selected computer disconnected while preparing the attachment. Reconnect it in Remote Control, then try again.";
    case "attachment_client_unavailable":
      return "The selected Windows computer needs curl or PowerShell to transfer attachments. Install one or restore it to PATH, then try again.";
    case "attachment_client_not_executable":
      return "The selected computer could not run the attachment transfer tool. Check its installation, execution permissions, and PATH, then try again.";
    case "attachment_resource_exhausted":
      return "The selected computer could not start the attachment download because system resources are unavailable. Stop unnecessary processes or free memory, then try again.";
    case "attachment_dns_failure":
      return "The selected computer could not resolve the attachment server. Check its DNS and network connection, then try again.";
    case "command_channel_failure":
      return "The computer is not responding to attachment commands. Wait for it to recover, then try again. Your workspace has been preserved.";
    case "windows_command_syntax":
      return "The selected Windows computer could not prepare the attachment. Reconnect it and try again.";
    case "sandbox_placement_failure":
      return "The Cloud sandbox could not start to receive the attachment. Please try again.";
    case "sandbox_operation_timeout":
      if (
        result.failureDetails?.[0]?.phase === "acquisition" &&
        [
          "CloudAcquisitionTimeoutError",
          "CloudAcquisitionBudgetExhaustedError",
          "E2BAcquisitionError",
        ].includes(result.failureDetails[0].errorName ?? "")
      ) {
        return "Cloud connection timed out before preparing your attachment. Your workspace is preserved. Try again shortly.";
      }
      return "The computer took too long to become ready for the attachment. Please try again.";
    case "attachment_download_timeout":
      return "The attachment download timed out on the selected computer. Check its network connection and try again.";
    case "attachment_disk_full":
      return "The computer has no space available for the attachment. Free some disk space and try again.";
    case "attachment_permission_denied":
      return "The computer could not write the attachment because its upload locations are not writable. Check filesystem permissions and try again.";
    case "attachment_write_failed":
      return "The computer could not save the attachment. Check available disk space and filesystem permissions, then try again.";
    default: {
      if (primaryFailure?.readinessStartNullDeviceMissing)
        return "Your Cloud workspace couldn’t start the attachment check. Contact HackerAI support and include the chat link.";
      if (
        result.failureDetails?.[0]?.phase === "acquisition" &&
        result.failureDetails[0].sandboxReadinessReason === "connection_error"
      ) {
        return "Cloud connection failed before preparing your attachment. Your workspace is preserved. Try again shortly.";
      }
      const noun = result.failedCount === 1 ? "attachment" : "attachments";
      return `Failed to upload ${result.failedCount} ${noun} to the computer. Please try again.`;
    }
  }
};

const getSandboxConnectionId = (sandbox: any): string | undefined => {
  if (typeof sandbox?.getConnectionId !== "function") return undefined;
  const connectionId = sandbox.getConnectionId();
  return typeof connectionId === "string" && connectionId
    ? connectionId
    : undefined;
};

const redactSandboxUploadError = (
  file: SandboxFile,
  error: unknown,
): string => {
  let message = error instanceof Error ? error.message : String(error);
  if (file.kind === "url") {
    const urlPathname = getUrlPathname(file.url);
    message = redactSensitiveValues(
      message,
      [file.url, getUrlWithoutQuery(file.url), urlPathname],
      "[redacted-url]",
    );
    message = redactSensitiveValues(
      message,
      [file.localPath, getPathBasename(file.localPath)],
      "[redacted-destination-path]",
    );
    return redactSensitiveValues(
      message,
      [urlPathname ? getPathBasename(urlPathname) : undefined],
      "[redacted-url]",
    );
  }
  message = redactSensitiveValues(
    message,
    [file.path],
    "[redacted-local-path]",
  );
  message = redactSensitiveValues(
    message,
    [file.localPath, getPathBasename(file.localPath)],
    "[redacted-destination-path]",
  );
  return redactSensitiveValues(
    message,
    [getPathBasename(file.path)],
    "[redacted-local-path]",
  );
};

/**
 * Uploads files to the sandbox environment in parallel
 * - Downloads files directly from S3 URLs using curl in the sandbox
 * - Avoids Convex size limits by not piping data through mutations
 * - Returns the exact count of failed uploads; sandbox-acquisition failures
 *   count as all-files-failed since nothing can be downloaded
 */
export const uploadSandboxFiles = async (
  sandboxFiles: SandboxFile[],
  ensureSandbox: EnsureSandboxForUpload,
  options?: UploadSandboxFilesOptions,
): Promise<SandboxUploadResult> => {
  const signal = options?.signal;
  signal?.throwIfAborted();
  if (sandboxFiles.length === 0) return { failedCount: 0, pathRewrites: [] };

  logLocalAttachmentDebug("sandbox-staging-start", {
    totalCount: sandboxFiles.length,
    localPathCount: sandboxFiles.filter((file) => file.kind === "localPath")
      .length,
    urlCount: sandboxFiles.filter((file) => file.kind === "url").length,
  });

  let sandbox: any;
  let retriedAfterReconnect = false;
  try {
    sandbox = await ensureSandbox();
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    const initialFailureReason = classifySandboxUploadReadinessFailure(error);
    const shouldRetryAcquisition =
      !isCloudAcquisitionBudgetSpent(error) &&
      RETRYABLE_SANDBOX_ACQUISITION_FAILURES.has(initialFailureReason) &&
      shouldRetryAfterReconnect(options);

    if (!shouldRetryAcquisition) {
      if (isCloudAcquisitionBudgetSpent(error)) {
        logSandboxAcquisitionRecovery(
          options,
          "sandbox_attachment_acquisition_retry_skipped",
          "warn",
          initialFailureReason,
          undefined,
          undefined,
          "budget_exhausted",
        );
      }
      console.error("Failed to acquire sandbox for upload:", error);
      return {
        failedCount: sandboxFiles.length,
        pathRewrites: [],
        failureDetails: sandboxFiles.map((file) =>
          summarizeSandboxUploadFailure(file, error, "acquisition"),
        ),
      };
    }

    retriedAfterReconnect = true;
    const recoveryStrategy = "reconnect" as const;
    logSandboxAcquisitionRecovery(
      options,
      "sandbox_attachment_acquisition_retry_scheduled",
      "warn",
      initialFailureReason,
      undefined,
      recoveryStrategy,
    );
    try {
      signal?.throwIfAborted();
      sandbox = await ensureSandbox({
        refresh: true,
        reason: "attachment_staging_sandbox_acquisition_failure",
      });
      signal?.throwIfAborted();
      logSandboxAcquisitionRecovery(
        options,
        "sandbox_attachment_acquisition_recovered",
        "info",
        initialFailureReason,
        undefined,
        recoveryStrategy,
      );
    } catch (retryError) {
      signal?.throwIfAborted();
      const finalFailureReason =
        classifySandboxUploadReadinessFailure(retryError);
      logSandboxAcquisitionRecovery(
        options,
        "sandbox_attachment_acquisition_retry_failed",
        "warn",
        initialFailureReason,
        finalFailureReason,
        recoveryStrategy,
      );
      await recordGroupedSpikeAlert({
        spikeKey: `sandbox_attachment_acquisition:${finalFailureReason}`,
        sourceEvent: "sandbox_attachment_acquisition_retry_failed",
        attributes: {
          component: options?.logContext?.service ?? "chat-handler",
          request_id: options?.logContext?.requestId ?? null,
          initial_failure_reason: initialFailureReason,
          final_failure_reason: finalFailureReason,
          recovery_strategy: recoveryStrategy,
        },
      });
      return {
        failedCount: sandboxFiles.length,
        pathRewrites: [],
        failureDetails: sandboxFiles.map((file) =>
          summarizeSandboxUploadFailure(file, retryError, "acquisition"),
        ),
        retriedAfterReconnect: true,
      };
    }
  }

  const firstResult = await uploadSandboxFilesOnce(
    sandboxFiles,
    sandbox,
    options,
    retriedAfterReconnect ? "reconnect_retry" : "initial",
  );

  if (
    firstResult.failedCount > 0 &&
    hasTransientSandboxCommandFailure(firstResult) &&
    !retriedAfterReconnect &&
    shouldRetryAfterReconnect(options)
  ) {
    const shouldQuarantineConnection = firstResult.failureDetails?.some(
      (failure) => failure.reason === "local_command_no_response",
    );
    const excludeConnectionId = shouldQuarantineConnection
      ? getSandboxConnectionId(sandbox)
      : undefined;
    console.warn(
      "[sandbox-upload] transient command channel failure while staging attachments; refreshing sandbox and retrying all attachments",
    );
    try {
      signal?.throwIfAborted();
      const refreshedSandbox = await ensureSandbox({
        refresh: true,
        reason: "attachment_staging_transient_command_failure",
        ...(excludeConnectionId ? { excludeConnectionId } : {}),
      });
      signal?.throwIfAborted();
      const previousId = sandbox.sandboxId ?? getSandboxConnectionId(sandbox);
      const nextId =
        refreshedSandbox.sandboxId ?? getSandboxConnectionId(refreshedSandbox);
      logSandboxUploadEvent(
        "sandbox_attachment_reconnect",
        refreshedSandbox,
        options,
        {
          ...getSandboxLogFields(refreshedSandbox),
          recovery_strategy: "reconnect",
          same_sandbox:
            typeof previousId === "string" && typeof nextId === "string"
              ? previousId === nextId
              : null,
        },
        "info",
      );
      const retryResult = await uploadSandboxFilesOnce(
        sandboxFiles,
        refreshedSandbox,
        options,
        "reconnect_retry",
      );
      logSandboxUploadEvent(
        "sandbox_attachment_reconnect_retry_completed",
        refreshedSandbox,
        options,
        {
          ...getSandboxLogFields(refreshedSandbox),
          recovery_strategy: "reconnect",
          initial_failure_reason:
            firstResult.failureDetails?.[0]?.reason ?? "unknown",
          initial_failure_reason_counts:
            getSandboxUploadFailureReasonCounts(firstResult),
          retry_outcome: retryResult.failedCount === 0 ? "succeeded" : "failed",
          retry_total_count: sandboxFiles.length,
          retry_failed_count: retryResult.failedCount,
          retry_failure_reason_counts:
            getSandboxUploadFailureReasonCounts(retryResult),
          retry_same_sandbox:
            typeof previousId === "string" && typeof nextId === "string"
              ? previousId === nextId
              : null,
        },
        retryResult.failedCount === 0 ? "info" : "warn",
      );
      return { ...retryResult, retriedAfterReconnect: true };
    } catch (error) {
      throwIfAttachmentAborted(signal, error);
      logSandboxUploadEvent(
        "sandbox_attachment_reconnect_refresh_failed",
        sandbox,
        options,
        {
          ...getSandboxLogFields(sandbox),
          recovery_strategy: "reconnect",
          initial_failure_reason:
            firstResult.failureDetails?.[0]?.reason ?? "unknown",
          initial_failure_reason_counts:
            getSandboxUploadFailureReasonCounts(firstResult),
          retry_outcome: "refresh_failed",
          retry_total_count: 0,
          retry_failed_count: 0,
          retry_failure_reason_counts: {},
          refresh_failure_reason: classifySandboxUploadReadinessFailure(error),
        },
        "warn",
      );
      console.error("Failed to refresh sandbox for upload retry:", error);
      return { ...firstResult, retriedAfterReconnect: true };
    }
  }

  return retriedAfterReconnect
    ? { ...firstResult, retriedAfterReconnect: true }
    : firstResult;
};
