import "server-only";

import { randomBytes } from "node:crypto";

import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import { Id } from "@/convex/_generated/dataModel";
import type { AnySandbox } from "@/types";
import type { DesktopUploadExitRoute } from "./centrifugo-sandbox";
import {
  getSandboxLogFields,
  isCentrifugoSandbox,
  isE2BSandbox,
  shouldUseWorkerFileRelayForSandbox,
} from "./sandbox-types";
import { getSandboxFileName } from "./platform-utils";
import { buildSandboxCommandOptions } from "./sandbox-command-options";
import { generateS3UploadUrl } from "@/convex/s3Utils";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  MAX_GENERATED_FILE_SIZE_BYTES,
  type S3StorageLocation,
  type S3StorageRegion,
} from "@/lib/constants/s3";
import { logger } from "@/lib/logger";
import {
  cloudUploadCurl35Hint,
  getAttachmentDownloadFailureContext,
} from "./attachment-download-diagnostics";
import {
  getLocalFileRequestFailure,
  isDesktopCurlLoaderFailure,
  isDesktopStopUnconfirmed,
} from "./local-sandbox-errors";
import {
  SandboxFileNotFoundError,
  SandboxStorageLimitError,
} from "./sandbox-file-errors";
import {
  buildGnuWgetUploadCommand,
  buildPosixCurlUploadCommand,
  wrapDesktopPosixUpload,
  isDesktopPowerShellUploadStatus,
  isDesktopUploadHttp,
  type DesktopPowerShellUploadStatus,
  type DesktopUploadHttp,
  getUploadFailureDiagnostics,
} from "./sandbox-upload-diagnostics";

const DEFAULT_MEDIA_TYPE = "application/octet-stream";
const MAX_GENERATED_FILE_SIZE_MB =
  MAX_GENERATED_FILE_SIZE_BYTES / (1024 * 1024);
const SANDBOX_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const SANDBOX_UPLOAD_STATUS_MARKER = "__HACKERAI_UPLOAD_EXIT_CODE__:";
const WINDOWS_FILE_SIZE_PATH_ENV_VAR = "HACKERAI_FILE_SIZE_PATH";
const UNSUPPORTED_WINDOWS_FILE_SIZE_PATH_CHARS = /[\0"!\r\n^]/;
// A file still growing after a rejected signature gets a short chance to finish
// before it is copied. A continuous writer never settles; it is copied anyway.
const UPLOAD_SNAPSHOT_SETTLE_INTERVAL_MS = 250;
const UPLOAD_SNAPSHOT_SETTLE_MAX_CHECKS = 4;
const UPLOAD_SNAPSHOT_MARKER = "__HACKERAI_UPLOAD_SNAPSHOT__:";
const UPLOAD_SNAPSHOT_DIRECTORY_PREFIX = "hackerai-upload-snapshot.";
const UPLOAD_SNAPSHOT_RESULT = new RegExp(
  `(?:^|\\n)${UPLOAD_SNAPSHOT_MARKER} *(\\d+) (/[^\\n]*)(?:\\n|$)`,
);
// Bounds removal of a copy whose upload already finished or failed.
const UPLOAD_SNAPSHOT_CLEANUP_TIMEOUT_MS = 30_000;
// Only an absolute TMPDIR yields a path the server can verify; both the copy
// and its removal resolve the root this way so removal never needs the output.
const UPLOAD_SNAPSHOT_ROOT_SHELL = `case "\${TMPDIR:-}" in /*) snapshot_root=$TMPDIR ;; *) snapshot_root=/tmp ;; esac`;

// Git Bash can reject chmod even on a new directory. Inherit the current
// user's local application data ACL instead of using an arbitrary temp mount.
function uploadSnapshotRootShell(sandbox: AnySandbox): string {
  if (!isCentrifugoSandbox(sandbox) || !sandbox.isWindows()) {
    return UPLOAD_SNAPSHOT_ROOT_SHELL;
  }
  // Validate the mount path we will actually use. Git Bash accepts both
  // native and MSYS paths here. Never fall back to a relative or UNC root.
  return [
    'snapshot_root=$(/usr/bin/cygpath -u -- "${LOCALAPPDATA:?}") || exit 1',
    'case "$snapshot_root" in /[!/]*) ;; *) exit 1 ;; esac',
  ].join("\n");
}

export type UploadedFileInfo = {
  url: string;
  fileId: Id<"files">;
  tokens: number;
  // Metadata for file accumulator (avoids re-querying DB)
  name: string;
  mediaType: string;
  s3Key?: string;
  sizeBytes: number;
};

export type GeneratedFileUploadPhase =
  "file_metadata" | "upload_url" | "transfer" | "file_registration";

export type NativeStatFailureReason =
  "stat_failed" | "file_missing" | "not_regular_file" | "invalid_file_size";

export type GeneratedFileTransferAttemptFailure = ReturnType<
  typeof getUploadFailureDiagnostics
> & {
  transfer_attempt_kind: "native" | "command";
  transfer_exit_code: number | null;
  sandbox_type: "cloud" | "desktop" | "remote-connection";
  /** Only for a Cloud command that exited 35: curl's own TLS wording as a
   * closed reason, not the proven cause. */
  cloud_upload_curl35_hint_v1?: ReturnType<typeof cloudUploadCurl35Hint>;
  /** Only for a native Desktop attempt rejected by a command receiver's
   * deadline: whether that command's publication had begun. The command may be
   * a setup probe. Delivery, execution and PUT outcomes remain unknown. */
  desktop_native_attempt_publication_started_v1?: boolean;
};

/** Only the exact rejection's own receiver record; anything else is absent. */
function deadlinePublicationStarted(
  error: unknown,
): Pick<
  GeneratedFileTransferAttemptFailure,
  "desktop_native_attempt_publication_started_v1"
> {
  const context = getAttachmentDownloadFailureContext(error);
  const started = context?.attachment_command_receiver_publication_started;
  return context?.attachment_command_receiver_version === 1 &&
    context.attachment_command_receiver_reason === "deadline" &&
    typeof started === "boolean"
    ? { desktop_native_attempt_publication_started_v1: started }
    : {};
}

/** The fresh stat taken after every transfer attempt reported a signature
 * rejection (HAC-147). Separates a file still changing from one whose stat and
 * upload disagree while it stays the same size. */
export type GeneratedFileSizeRefresh = {
  sandbox_type: GeneratedFileTransferAttemptFailure["sandbox_type"];
  size_refresh_result: "grew" | "shrank" | "unchanged" | "stat_failed";
  /** Only after a changed size: whether the re-signed upload succeeded. */
  size_refresh_retry?: "succeeded" | "failed";
  /** Only after a changed size: whether the size stopped changing during the
   * short wait before the retry. */
  size_refresh_settled?: boolean;
  /** Only after a changed size: whether the retry signed and sent a private
   * copy, so the signed length and the bytes sent cannot diverge. */
  size_refresh_snapshot?: "created" | "unavailable" | "failed";
};

type ChangedSizeRefresh = Omit<
  GeneratedFileSizeRefresh,
  "sandbox_type" | "size_refresh_retry"
> & { size_refresh_result: "grew" | "shrank" };

type UploadSnapshot = { directoryName: string; path: string; size: number };

/**
 * Mint a fresh, user-scoped download URL for a previously uploaded sandbox
 * file. Presigned S3 URLs are intentionally not persisted in tool output
 * because they expire; the stable file ID is persisted instead.
 */
export async function getSandboxUploadedFileUrl(args: {
  fileId: Id<"files">;
  userId: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  if (!process.env.NEXT_PUBLIC_CONVEX_URL) {
    throw new Error(
      "NEXT_PUBLIC_CONVEX_URL is required for sandbox file downloads",
    );
  }

  if (!process.env.CONVEX_SERVICE_ROLE_KEY) {
    throw new Error(
      "CONVEX_SERVICE_ROLE_KEY is required for sandbox file downloads. " +
        "This is a server-only secret and must never be exposed to the client.",
    );
  }

  const urls = await getConvexClient(args.signal).action(
    api.s3Actions.getFileUrlsByFileIdsAction,
    {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY,
      userId: args.userId,
      fileIds: [args.fileId],
    },
  );

  return urls[0] ?? undefined;
}

/**
 * Extract error message from ConvexError or regular Error
 * Ensures user-friendly error messages are properly displayed
 */
function extractErrorMessage(error: unknown): string {
  if (error instanceof ConvexError) {
    const errorData = error.data as { message?: string };
    return errorData?.message || error.message || "An error occurred";
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "An unexpected error occurred";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function shouldUseWindowsFileSizeCommand(
  sandbox: AnySandbox,
): Promise<boolean> {
  return (
    isCentrifugoSandbox(sandbox) &&
    (await sandbox.detectShell()) === "cmd" &&
    sandbox.isWindows()
  );
}

function formatUnsupportedWindowsPathCharacter(character: string): string {
  switch (character) {
    case "\0":
      return "\\0";
    case "\r":
      return "\\r";
    case "\n":
      return "\\n";
    default:
      return character;
  }
}

function assertWindowsFileSizeFallbackPathSafe(fullPath: string): void {
  const unsupportedCharacter = fullPath.match(
    UNSUPPORTED_WINDOWS_FILE_SIZE_PATH_CHARS,
  )?.[0];
  if (!unsupportedCharacter) return;

  throw new Error(
    `Cannot safely get file size for Windows path containing unsupported character ${formatUnsupportedWindowsPathCharacter(unsupportedCharacter)}.`,
  );
}

function formatFileSizeFailure(
  fullPath: string,
  statResult: SandboxCommandResult,
): Error {
  const details = [statResult.stderr, statResult.stdout]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join("; ");

  return new Error(
    `Failed to get file size for ${fullPath}: ${
      details || `stat command failed with exit code ${statResult.exitCode}`
    }`,
  );
}

async function getSandboxFileSize(
  sandbox: AnySandbox,
  fullPath: string,
  onNativeStatFailure?: (
    reason: NativeStatFailureReason,
  ) => void | Promise<void>,
): Promise<number> {
  if (isCentrifugoSandbox(sandbox) && sandbox.supportsNativeFileRelay?.()) {
    // Desktop already provides shell-independent metadata. A POSIX stat or
    // cmd.exe fallback can fail even when the native bridge can read the file.
    // Preserve native errors instead of bypassing them through another adapter.
    let failureReason: NativeStatFailureReason = "stat_failed";
    try {
      const metadata = await sandbox.files.stat(fullPath);
      if (metadata.kind === "missing") {
        failureReason = "file_missing";
        throw new SandboxFileNotFoundError(fullPath);
      }
      if (metadata.kind !== "file") {
        failureReason = "not_regular_file";
        throw new Error(`Cannot upload ${fullPath}: not a regular file`);
      }
      if (
        typeof metadata.sizeBytes !== "number" ||
        !Number.isSafeInteger(metadata.sizeBytes) ||
        metadata.sizeBytes < 0
      ) {
        failureReason = "invalid_file_size";
        throw new Error("Desktop file bridge returned an invalid file size");
      }
      return metadata.sizeBytes;
    } catch (error) {
      if (onNativeStatFailure) {
        try {
          void Promise.resolve(onNativeStatFailure(failureReason)).catch(
            () => {},
          );
        } catch {
          // Optional observers must preserve the original native failure.
        }
      }
      try {
        logger.warn("sandbox_generated_file_native_stat_failed", {
          event: "sandbox_generated_file_native_stat_failed",
          service: "chat-handler",
          ...getSandboxLogFields(sandbox),
          failure_reason: failureReason,
          ...(failureReason === "stat_failed" && {
            native_stat_error_category: getLocalFileRequestFailure(error),
          }),
        });
      } catch {
        // Diagnostics must preserve the original metadata failure.
      }
      throw error;
    }
  }

  if (await shouldUseWindowsFileSizeCommand(sandbox)) {
    return getWindowsSandboxFileSize(sandbox, fullPath);
  }

  const quotedPath = shellQuote(fullPath);
  const commandOptions = buildSandboxCommandOptions(sandbox);
  let statResult: SandboxCommandResult;
  try {
    statResult = await sandbox.commands.run(
      `if [ ! -e ${quotedPath} ]; then stat_error=$(LC_ALL=C stat -L ${quotedPath} 2>&1); stat_code=$?; if [ "$stat_code" -ne 0 ]; then printf '%s\\n' "$stat_error" >&2; case "$stat_error" in *': No such file or directory') exit 66;; esac; exit "$stat_code"; fi; fi; if [ ! -f ${quotedPath} ]; then exit 67; fi; stat -Lc%s ${quotedPath} 2>/dev/null || stat -Lf%z ${quotedPath}`,
      { ...commandOptions, displayName: "" } as typeof commandOptions & {
        displayName?: string;
      },
    );
  } catch (error) {
    const commandResult = commandErrorToResult(error);
    if (!commandResult) {
      logger.error(
        "sandbox_generated_file_size_command_threw",
        error instanceof Error ? error : undefined,
        {
          event: "sandbox_generated_file_size_command_threw",
          service: "chat-handler",
          ...getSandboxLogFields(sandbox),
          file_name: getFileNameFromPath(sandbox, fullPath),
          file_path: fullPath,
          error: errorToLog(error),
        },
      );
      throw error;
    }
    statResult = commandResult;
  }

  const fileSize = parseInt(statResult.stdout.trim(), 10);
  if (!isNaN(fileSize) && statResult.exitCode === 0) {
    return fileSize;
  }

  logger.error("sandbox_generated_file_size_failed", undefined, {
    event: "sandbox_generated_file_size_failed",
    service: "chat-handler",
    ...getSandboxLogFields(sandbox),
    file_name: getFileNameFromPath(sandbox, fullPath),
    file_path: fullPath,
    stat_exit_code: statResult.exitCode,
    stat_stderr: statResult.stderr?.slice(0, 500),
    stat_stdout: statResult.stdout?.slice(0, 500),
  });
  // The metadata command reserves 66 for stat's explicit ENOENT diagnostic and
  // 67 for existing non-regular files (directories, FIFOs, sockets, devices).
  // A false shell existence check alone can also mean an inaccessible parent.
  if (statResult.exitCode === 66) throw new SandboxFileNotFoundError(fullPath);
  if (statResult.exitCode === 67)
    throw new Error(`Cannot upload ${fullPath}: not a regular file`);
  throw formatFileSizeFailure(fullPath, statResult);
}

/** Keep cmd.exe metadata failures unclassified: they do not prove source absence. */
async function getWindowsSandboxFileSize(
  sandbox: AnySandbox,
  fullPath: string,
): Promise<number> {
  const commandOptions = buildSandboxCommandOptions(sandbox);

  assertWindowsFileSizeFallbackPathSafe(fullPath);

  // The relay may set env vars earlier in the same cmd.exe /C command.
  // Enable delayed expansion in a child: inline SETLOCAL has no effect outside
  // a batch file. Keep the path in env so shell metacharacters remain data.
  // Resolve the child interpreter from Windows itself. A bare `cmd` can run a
  // cmd.bat supplied by the project in the relay's working directory.
  const winCommand = `"%SystemRoot%\\System32\\cmd.exe" /d /v:on /s /c "for %I in ("!${WINDOWS_FILE_SIZE_PATH_ENV_VAR}!") do @echo %~zI"`;
  let winResult: SandboxCommandResult;
  try {
    winResult = await sandbox.commands.run(winCommand, {
      ...commandOptions,
      envVars: {
        ...(commandOptions.envVars ?? {}),
        [WINDOWS_FILE_SIZE_PATH_ENV_VAR]: fullPath,
      },
      displayName: "",
    } as typeof commandOptions & {
      displayName?: string;
    });
  } catch (error) {
    const commandResult = commandErrorToResult(error);
    if (!commandResult) {
      logger.error(
        "sandbox_generated_file_size_windows_command_threw",
        error instanceof Error ? error : undefined,
        {
          event: "sandbox_generated_file_size_windows_command_threw",
          service: "chat-handler",
          ...getSandboxLogFields(sandbox),
          file_name: getFileNameFromPath(sandbox, fullPath),
          file_path: fullPath,
          error: errorToLog(error),
        },
      );
      throw error;
    }
    winResult = commandResult;
  }
  const fileSize = parseInt(winResult.stdout.trim(), 10);
  if (!isNaN(fileSize) && winResult.exitCode === 0) {
    return fileSize;
  }

  logger.error("sandbox_generated_file_size_failed", undefined, {
    event: "sandbox_generated_file_size_failed",
    service: "chat-handler",
    ...getSandboxLogFields(sandbox),
    file_name: getFileNameFromPath(sandbox, fullPath),
    file_path: fullPath,
    windows_exit_code: winResult.exitCode,
    windows_stderr: winResult.stderr?.slice(0, 500),
    windows_stdout: winResult.stdout?.slice(0, 500),
  });
  throw formatFileSizeFailure(fullPath, winResult);
}

function assertSandboxFileSizeAllowed(fileName: string, size: number): void {
  if (size <= MAX_GENERATED_FILE_SIZE_BYTES) return;

  throw new Error(
    `File "${fileName}" exceeds the maximum generated file size limit of ${MAX_GENERATED_FILE_SIZE_MB} MB. Current size: ${(size / (1024 * 1024)).toFixed(2)} MB`,
  );
}

function errorToLog(error: unknown) {
  if (error instanceof Error) {
    const commandError = error as Error & {
      exitCode?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    };
    return {
      name: error.name,
      message: error.message,
      ...(typeof commandError.exitCode === "number"
        ? { exit_code: commandError.exitCode }
        : {}),
      ...(typeof commandError.stderr === "string" && commandError.stderr
        ? { stderr: commandError.stderr.slice(0, 500) }
        : {}),
      ...(typeof commandError.stdout === "string" && commandError.stdout
        ? { stdout: commandError.stdout.slice(0, 500) }
        : {}),
    };
  }
  return { message: String(error) };
}

function getFileNameFromPath(sandbox: AnySandbox, fullPath: string): string {
  return getSandboxFileName(
    fullPath,
    isCentrifugoSandbox(sandbox) && sandbox.isWindows(),
  );
}

type SandboxCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

function commandErrorToResult(error: unknown): SandboxCommandResult | null {
  if (!(error instanceof Error)) return null;

  const commandError = error as Error & {
    exitCode?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };

  if (typeof commandError.exitCode !== "number") return null;

  return {
    stdout:
      typeof commandError.stdout === "string"
        ? commandError.stdout
        : error.message,
    stderr: typeof commandError.stderr === "string" ? commandError.stderr : "",
    exitCode: commandError.exitCode,
  };
}

function parseUploadResult(result: SandboxCommandResult): SandboxCommandResult {
  const statusMatch = result.stdout.match(
    new RegExp(`(?:^|\\n)${SANDBOX_UPLOAD_STATUS_MARKER}(\\d+)(?:\\n|$)`),
  );

  if (!statusMatch) return result;

  return {
    stdout: result.stdout
      .replace(
        new RegExp(`(?:^|\\n)${SANDBOX_UPLOAD_STATUS_MARKER}\\d+(?:\\n|$)`),
        "\n",
      )
      .trim(),
    stderr: result.stderr,
    exitCode: Number(statusMatch[1]),
  };
}

const DESKTOP_UPLOAD_EXIT_ROUTES = new Set<DesktopUploadExitRoute>([
  "posix_curl",
  "windows_bash_curl",
  "windows_cmd_curl",
  "wget",
  "powershell",
]);

/** Only the exact typed storage-verification rejection for a HEAD 403. */
function isAccessDeniedVerificationFailure(error: unknown): boolean {
  try {
    if (!(error instanceof ConvexError)) return false;
    const data: unknown = error.data;
    if (typeof data !== "object" || data === null) return false;
    const fields = data as Record<string, unknown>;
    return (
      fields.code === "GENERATED_FILE_VERIFICATION_FAILED" &&
      fields.generated_file_verification_diagnostic_version === 1 &&
      fields.storage_failure_reason === "access_denied" &&
      fields.storage_http_status === 403
    );
  } catch {
    return false;
  }
}

function formatUploadFailure(
  fullPath: string,
  result: SandboxCommandResult,
): Error {
  return new Error(
    `Failed to upload file ${fullPath}: ${
      result.stderr ||
      result.stdout ||
      `upload command failed with exit code ${result.exitCode}`
    }`,
  );
}

type DesktopUploadExit = {
  route: DesktopUploadExitRoute;
  http?: DesktopUploadHttp;
  responseBytesObserved?: boolean;
  redirected?: boolean;
  powerShellStatus?: DesktopPowerShellUploadStatus;
};

async function uploadGeneratedFileFromSandboxToUrl(args: {
  sandbox: AnySandbox;
  fullPath: string;
  uploadUrl: string;
  mediaType: string;
  signedContentLength: number;
  onFailure?: (
    failure: GeneratedFileTransferAttemptFailure,
  ) => void | Promise<void>;
}): Promise<DesktopUploadExit | undefined> {
  const { sandbox, fullPath, uploadUrl, mediaType, signedContentLength } = args;
  const fileName = getFileNameFromPath(sandbox, fullPath);
  const sandboxType = getSandboxLogFields(sandbox).sandbox_type;
  const reportFailure = (
    kind: GeneratedFileTransferAttemptFailure["transfer_attempt_kind"],
    error: unknown,
    exitCode: number | null = null,
    curl35?: Pick<
      GeneratedFileTransferAttemptFailure,
      "cloud_upload_curl35_hint_v1"
    >,
  ) => {
    if (!args.onFailure) return;
    // A failed diagnostic getter must not hide an uncertain attempt from the
    // signature refresh decision. Still report it once with an unknown exit.
    try {
      if (
        exitCode === null &&
        error instanceof Error &&
        "exitCode" in error &&
        typeof error.exitCode === "number"
      ) {
        exitCode = error.exitCode;
      }
    } catch {
      exitCode = null;
    }
    try {
      void Promise.resolve(
        args.onFailure({
          transfer_attempt_kind: kind,
          sandbox_type: sandboxType,
          transfer_exit_code:
            typeof exitCode === "number" &&
            Number.isInteger(exitCode) &&
            exitCode >= 0 &&
            exitCode <= 255
              ? exitCode
              : null,
          ...getUploadFailureDiagnostics(uploadUrl, error),
          ...curl35,
          ...(kind === "native" &&
            sandboxType === "desktop" &&
            deadlinePublicationStarted(error)),
        }),
      ).catch(() => {
        // Optional analytics must not replace the upload's result or error.
      });
    } catch {
      // Preserve frozen/native errors and the existing fallback decision.
    }
  };

  let curlCannotLoad = false;
  if (
    !isE2BSandbox(sandbox) &&
    "uploadToUrl" in sandbox.files &&
    typeof sandbox.files.uploadToUrl === "function"
  ) {
    try {
      // Per call: only this resolved upload's own delivered exit 0 counts.
      const uploadArgs = [
        fullPath,
        uploadUrl,
        mediaType,
        signedContentLength,
      ] as const;
      if (sandboxType !== "desktop") {
        await sandbox.files.uploadToUrl(...uploadArgs);
        return undefined;
      }
      let exit: DesktopUploadExit | undefined;
      await sandbox.files.uploadToUrl(
        ...uploadArgs,
        (route, http, responseBytesObserved, redirected, powerShellStatus) => {
          if (DESKTOP_UPLOAD_EXIT_ROUTES.has(route)) {
            exit = {
              route,
              ...(route === "posix_curl" &&
                isDesktopUploadHttp(http) && { http }),
              ...(route === "posix_curl" &&
                http === "200" &&
                typeof responseBytesObserved === "boolean" && {
                  responseBytesObserved,
                }),
              ...(route === "posix_curl" &&
                http === "200" &&
                typeof redirected === "boolean" && { redirected }),
              ...(route === "powershell" &&
                isDesktopPowerShellUploadStatus(powerShellStatus) && {
                  powerShellStatus,
                }),
            };
          }
        },
      );
      return exit;
    } catch (error) {
      reportFailure("native", error);
      logger.warn("sandbox_generated_file_native_upload_failed", {
        event: "sandbox_generated_file_native_upload_failed",
        service: "chat-handler",
        ...getSandboxLogFields(sandbox),
        file_name: fileName,
        file_path: fullPath,
        media_type: mediaType,
        ...getUploadFailureDiagnostics(uploadUrl, error),
        error: errorToLog(error),
      });
      // A second command cannot recover this transfer while Desktop blocks
      // launches. Keep the receipt scoped to the failed attempt.
      if (sandboxType === "desktop" && isDesktopStopUnconfirmed(error))
        throw error;
      // The Windows adapter already selected its available HTTP client. The
      // fallback below requires a POSIX shell and cannot recover that failure.
      if (isCentrifugoSandbox(sandbox) && sandbox.isWindows()) throw error;
      curlCannotLoad = isDesktopCurlLoaderFailure(error);
    }
  }

  let result: SandboxCommandResult;
  const desktopPosix =
    sandboxType === "desktop" &&
    isCentrifugoSandbox(sandbox) &&
    !sandbox.isWindows();
  let uploadCommand = buildPosixCurlUploadCommand(
    fullPath,
    uploadUrl,
    mediaType,
    { signedContentLength },
  );
  // The same curl would only fail to load its library again.
  if (desktopPosix && curlCannotLoad) {
    uploadCommand = buildGnuWgetUploadCommand(
      fullPath,
      uploadUrl,
      mediaType,
      uploadCommand,
    );
  }
  const program = `${uploadCommand}; status=$?; printf '\\n${SANDBOX_UPLOAD_STATUS_MARKER}%s\\n' "$status"; exit 0`;
  try {
    result = await sandbox.commands.run(
      desktopPosix ? wrapDesktopPosixUpload(program) : program,
      {
        ...buildSandboxCommandOptions(sandbox),
        timeoutMs: SANDBOX_UPLOAD_TIMEOUT_MS,
      } as ReturnType<typeof buildSandboxCommandOptions>,
    );
  } catch (error) {
    const commandResult = commandErrorToResult(error);
    if (commandResult) {
      result = commandResult;
    } else {
      reportFailure("command", error);
      logger.error(
        "sandbox_generated_file_upload_failed",
        error instanceof Error ? error : undefined,
        {
          event: "sandbox_generated_file_upload_failed",
          service: "chat-handler",
          ...getSandboxLogFields(sandbox),
          file_name: fileName,
          file_path: fullPath,
          media_type: mediaType,
          ...getUploadFailureDiagnostics(uploadUrl, error),
          error: errorToLog(error),
        },
      );
      throw error;
    }
  }

  result = parseUploadResult(result);

  if (result.exitCode !== 0) {
    const curl35 =
      sandboxType === "cloud" && result.exitCode === 35
        ? { cloud_upload_curl35_hint_v1: cloudUploadCurl35Hint(result.stderr) }
        : undefined;
    reportFailure(
      "command",
      result.stderr || result.stdout,
      result.exitCode,
      curl35,
    );
    logger.error("sandbox_generated_file_upload_failed", undefined, {
      event: "sandbox_generated_file_upload_failed",
      service: "chat-handler",
      ...getSandboxLogFields(sandbox),
      file_name: fileName,
      file_path: fullPath,
      media_type: mediaType,
      exit_code: result.exitCode,
      ...getUploadFailureDiagnostics(uploadUrl, result.stderr || result.stdout),
      ...curl35,
      stderr: result.stderr?.slice(0, 500),
      stdout: result.stdout?.slice(0, 500),
    });
    throw formatUploadFailure(fullPath, result);
  }
  // The POSIX fallback has no route receipt.
  return undefined;
}

/**
 * Upload bytes already held by the server, so the stored object is exactly
 * what the caller read and validated rather than the path's current content.
 */
async function uploadContentToUrl(args: {
  content: Uint8Array<ArrayBuffer>;
  uploadUrl: string;
  mediaType: string;
}): Promise<void> {
  const response = await fetch(args.uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": args.mediaType },
    body: args.content,
    signal: AbortSignal.timeout(SANDBOX_UPLOAD_TIMEOUT_MS),
  });
  // The URL is signed; keep it and the response body out of the error.
  if (!response.ok) {
    throw new Error(`Failed to upload file content: HTTP ${response.status}`);
  }
}

function isReadableByteStream(
  value: unknown,
): value is ReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ReadableStream<Uint8Array>).getReader === "function" &&
    typeof (value as ReadableStream<Uint8Array>).pipeThrough === "function"
  );
}

class WorkerRelayContentLengthMismatchError extends Error {
  constructor(
    readonly expectedBytes: number,
    readonly observedBytes: number,
  ) {
    super(
      `Worker relay stream length (${observedBytes} bytes) differed from signed Content-Length (${expectedBytes} bytes)`,
    );
    this.name = "WorkerRelayContentLengthMismatchError";
  }
}

/**
 * Stream a file from an isolated E2B sandbox directly to the presigned S3 PUT
 * URL without buffering the full payload in worker memory (supports files up
 * to the 250 MB limit without OOM).
 */
async function uploadGeneratedFileViaWorkerRelay(args: {
  sandbox: AnySandbox;
  fullPath: string;
  fileName: string;
  uploadUrl: string;
  mediaType: string;
  signedContentLength: number;
  onFailure?: (
    failure: GeneratedFileTransferAttemptFailure,
  ) => void | Promise<void>;
}): Promise<void> {
  const {
    sandbox,
    fullPath,
    fileName,
    uploadUrl,
    mediaType,
    signedContentLength,
  } = args;
  if (!isE2BSandbox(sandbox) || typeof sandbox.files?.read !== "function") {
    throw new Error("Worker file relay requires an E2B sandbox file client");
  }
  const raw = await sandbox.files.read(fullPath, {
    format: "stream",
    streamIdleTimeoutMs: 60_000,
    requestTimeoutMs: SANDBOX_UPLOAD_TIMEOUT_MS,
  });

  const reportFailure = (
    error: unknown,
    extra?: Partial<GeneratedFileTransferAttemptFailure>,
  ) => {
    if (!args.onFailure) return;
    try {
      void Promise.resolve(
        args.onFailure({
          transfer_attempt_kind: "native",
          sandbox_type: getSandboxLogFields(sandbox).sandbox_type,
          transfer_exit_code: null,
          ...getUploadFailureDiagnostics(uploadUrl, error),
          ...extra,
        }),
      ).catch(() => {});
    } catch {
      // Ignore observer errors.
    }
  };

  const uploadAbortController = new AbortController();
  let lengthMismatchError: WorkerRelayContentLengthMismatchError | null = null;
  let body: BodyInit;
  let headers: Record<string, string>;
  let needsDuplex = false;

  if (isReadableByteStream(raw)) {
    let streamedBytes = 0;
    const boundedStream = raw.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          streamedBytes += chunk.byteLength;
          if (streamedBytes > MAX_GENERATED_FILE_SIZE_BYTES) {
            try {
              assertSandboxFileSizeAllowed(fileName, streamedBytes);
            } catch (limitError) {
              controller.error(limitError);
              uploadAbortController.abort(limitError);
            }
            return;
          }
          if (streamedBytes > signedContentLength) {
            // Fail fast instead of sending more bytes than the signed
            // Content-Length (which stalls fetch until the 5-minute timeout),
            // so the caller immediately retries from an immutable snapshot.
            const mismatch = new WorkerRelayContentLengthMismatchError(
              signedContentLength,
              streamedBytes,
            );
            lengthMismatchError = mismatch;
            controller.error(mismatch);
            uploadAbortController.abort(mismatch);
            return;
          }
          controller.enqueue(chunk);
        },
        flush(controller) {
          if (streamedBytes !== signedContentLength) {
            const mismatch = new WorkerRelayContentLengthMismatchError(
              signedContentLength,
              streamedBytes,
            );
            lengthMismatchError = mismatch;
            controller.error(mismatch);
            uploadAbortController.abort(mismatch);
          }
        },
      }),
    );
    body = boundedStream;
    headers = {
      "Content-Type": mediaType,
      "Content-Length": String(signedContentLength),
    };
    needsDuplex = true;
  } else {
    // Fallback for test doubles returning raw Uint8Array without copying twice.
    const bytes = raw as Uint8Array;
    assertSandboxFileSizeAllowed(fileName, bytes.byteLength);
    if (bytes.byteLength !== signedContentLength) {
      const mismatch = new WorkerRelayContentLengthMismatchError(
        signedContentLength,
        bytes.byteLength,
      );
      reportFailure(mismatch, {
        upload_reported_http_status: 403,
        upload_reported_storage_code: "SignatureDoesNotMatch",
        upload_canonical_length_check: "mismatch",
      });
      throw mismatch;
    }
    body = bytes as unknown as BodyInit;
    headers = {
      "Content-Type": mediaType,
      "Content-Length": String(bytes.byteLength),
    };
  }

  const timeoutSignal = AbortSignal.timeout(SANDBOX_UPLOAD_TIMEOUT_MS);
  const signal =
    typeof AbortSignal.any === "function"
      ? AbortSignal.any([timeoutSignal, uploadAbortController.signal])
      : uploadAbortController.signal;

  const init: RequestInit & { duplex?: "half" } = {
    method: "PUT",
    headers,
    body,
    signal,
    ...(needsDuplex ? { duplex: "half" } : {}),
  };

  let response: Response;
  try {
    response = await fetch(uploadUrl, init);
  } catch (error) {
    const effectiveError = lengthMismatchError ?? error;
    const isLengthMismatch =
      effectiveError instanceof WorkerRelayContentLengthMismatchError;
    reportFailure(
      effectiveError,
      isLengthMismatch
        ? {
            upload_reported_http_status: 403,
            upload_reported_storage_code: "SignatureDoesNotMatch",
            upload_canonical_length_check: "mismatch",
          }
        : undefined,
    );
    throw effectiveError;
  }

  if (lengthMismatchError) {
    reportFailure(lengthMismatchError, {
      upload_reported_http_status: 403,
      upload_reported_storage_code: "SignatureDoesNotMatch",
      upload_canonical_length_check: "mismatch",
    });
    throw lengthMismatchError;
  }

  if (!response.ok) {
    const responseText = await response.text().catch(() => "");
    const isSigMismatch =
      response.status === 403 && /SignatureDoesNotMatch/i.test(responseText);
    const error = new Error(
      `Failed to upload file content: HTTP ${response.status}`,
    );
    reportFailure(error, {
      upload_reported_http_status: response.status,
      ...(isSigMismatch
        ? { upload_reported_storage_code: "SignatureDoesNotMatch" }
        : {}),
    });
    throw error;
  }
}

function isSignatureRejection(
  failure: GeneratedFileTransferAttemptFailure,
): boolean {
  return (
    failure.upload_reported_http_status === 403 &&
    failure.upload_reported_storage_code === "SignatureDoesNotMatch"
  );
}

/**
 * Content-Length is signed before the sandbox reads the file. Re-sign only when
 * the failed attempts establish that storage rejected the signature: either
 * every attempt was a signature rejection, or storage observed a different
 * length than was signed. That proof stands even when another attempt failed
 * differently, such as a fallback that exited before any HTTP status.
 */
function shouldRefreshSignedSize(
  failures: GeneratedFileTransferAttemptFailure[],
): boolean {
  if (failures.length === 0) return false;
  return (
    failures.every(isSignatureRejection) ||
    failures.some(
      (failure) =>
        isSignatureRejection(failure) &&
        failure.upload_canonical_length_check === "mismatch",
    )
  );
}

/** Poll briefly for a changing file to stop growing. Returns the last size seen. */
async function waitForSettledFileSize(
  sandbox: AnySandbox,
  fullPath: string,
  size: number,
): Promise<{ size: number; settled: boolean }> {
  let current = size;
  for (let check = 0; check < UPLOAD_SNAPSHOT_SETTLE_MAX_CHECKS; check++) {
    await new Promise((resolve) =>
      setTimeout(resolve, UPLOAD_SNAPSHOT_SETTLE_INTERVAL_MS),
    );
    const next = await getSandboxFileSize(sandbox, fullPath).catch(() => null);
    if (next === null) break;
    if (next === current) return { size: current, settled: true };
    current = next;
  }
  return { size: current, settled: false };
}

/**
 * Copy a changing file into a new private temporary directory, keeping its
 * name for the transfer's display, and report the copy's size. Signing and
 * sending that copy keeps the signed length equal to the bytes sent even while
 * the source keeps changing (HAC-147). Returns null if the copy is unavailable,
 * after removing anything a lost or failed command may have left behind.
 */
async function createUploadSnapshot(
  sandbox: AnySandbox,
  fullPath: string,
): Promise<UploadSnapshot | null> {
  const baseName = getFileNameFromPath(sandbox, fullPath);
  const snapshotName =
    baseName === "" || baseName === "." || baseName === ".."
      ? "file"
      : baseName.replace(/[/\0]/g, "_");
  // Named before dispatch, so a lost result can still be removed by name.
  const directoryName = `${UPLOAD_SNAPSHOT_DIRECTORY_PREFIX}${randomBytes(16).toString("hex")}`;
  // One byte past the limit is enough for the size check to reject a file
  // that grew too large, without copying all of it.
  const windows = isCentrifugoSandbox(sandbox) && sandbox.isWindows();
  const source = shellQuote(fullPath);
  const command = [
    uploadSnapshotRootShell(sandbox),
    // MSYS can open a sibling .exe if the original disappeared after stat.
    ...(windows
      ? [`[ -f ${source} ] && ! [ ${source} -ef ${source}.exe ] || exit 1`]
      : []),
    `snapshot_dir="$snapshot_root"/${directoryName}`,
    windows
      ? `umask 077 && mkdir -- "$snapshot_dir" || exit 1`
      : `mkdir -m 700 -- "$snapshot_dir" || exit 1`,
    `snapshot_path="$snapshot_dir"/${shellQuote(snapshotName)}`,
    `if ! head -c ${MAX_GENERATED_FILE_SIZE_BYTES + 1} < ${source} > "$snapshot_path" || ! snapshot_size=$(wc -c < "$snapshot_path"); then rm -rf -- "$snapshot_dir"; exit 1; fi`,
    `printf '${UPLOAD_SNAPSHOT_MARKER}%s %s\\n' "$snapshot_size" "$snapshot_dir"`,
  ].join("\n");
  let result: SandboxCommandResult | null = null;
  let failure: unknown;
  try {
    result = await sandbox.commands.run(command, {
      ...buildSandboxCommandOptions(sandbox),
      displayName: "",
    } as ReturnType<typeof buildSandboxCommandOptions> & {
      displayName?: string;
    });
  } catch (error) {
    result = commandErrorToResult(error);
    if (!result) failure = error;
  }
  const match =
    result?.exitCode === 0 ? result.stdout.match(UPLOAD_SNAPSHOT_RESULT) : null;
  const size = match ? Number(match[1]) : NaN;
  const directory = match?.[2];
  if (
    !directory?.endsWith(`/${directoryName}`) ||
    !Number.isSafeInteger(size)
  ) {
    logger.warn("sandbox_generated_file_snapshot_failed", {
      event: "sandbox_generated_file_snapshot_failed",
      service: "chat-handler",
      ...getSandboxLogFields(sandbox),
      file_name: baseName,
      ...(result && {
        exit_code: result.exitCode,
        stderr: result.stderr?.slice(0, 500),
      }),
      ...(failure !== undefined && { error: errorToLog(failure) }),
    });
    await removeUploadSnapshot(sandbox, directoryName);
    return null;
  }
  return { directoryName, path: `${directory}/${snapshotName}`, size };
}

/** Best effort: a leftover private copy must not change the delivery result. */
async function removeUploadSnapshot(
  sandbox: AnySandbox,
  directoryName: string,
): Promise<void> {
  let exitCode: number | null = null;
  let failure: unknown;
  try {
    // Only the directory this upload named; never anything else.
    const result = await sandbox.commands.run(
      `${uploadSnapshotRootShell(sandbox)}\nrm -rf -- "$snapshot_root"/${directoryName}`,
      {
        ...buildSandboxCommandOptions(sandbox),
        timeoutMs: UPLOAD_SNAPSHOT_CLEANUP_TIMEOUT_MS,
        displayName: "",
      } as ReturnType<typeof buildSandboxCommandOptions> & {
        displayName?: string;
      },
    );
    if (result.exitCode === 0) return;
    exitCode = result.exitCode;
  } catch (error) {
    failure = error;
  }
  logger.warn("sandbox_generated_file_snapshot_cleanup_failed", {
    event: "sandbox_generated_file_snapshot_cleanup_failed",
    service: "chat-handler",
    ...getSandboxLogFields(sandbox),
    ...(exitCode !== null && { exit_code: exitCode }),
    ...(failure !== undefined && { error: errorToLog(failure) }),
  });
}

export async function uploadSandboxFileToConvex(args: {
  sandbox: AnySandbox;
  userId: string;
  fullPath: string;
  /**
   * Exact bytes read from fullPath and validated by the caller. When present,
   * the sandbox path is neither stated nor read again; fullPath only names
   * the file.
   */
  content?: Uint8Array<ArrayBuffer>;
  mediaType?: string;
  name?: string;
  storageRegion?: S3StorageRegion;
  onPhase?: (phase: GeneratedFileUploadPhase) => void | Promise<void>;
  onNativeStatFailure?: (
    reason: NativeStatFailureReason,
  ) => void | Promise<void>;
  onTransferAttemptFailure?: (
    failure: GeneratedFileTransferAttemptFailure,
  ) => void | Promise<void>;
  onSizeRefresh?: (refresh: GeneratedFileSizeRefresh) => void | Promise<void>;
}): Promise<UploadedFileInfo> {
  const recordPhase = (phase: GeneratedFileUploadPhase) => {
    try {
      if (args.onPhase) {
        void Promise.resolve(args.onPhase(phase)).catch(() => {
          // An async observer must not create an unhandled rejection either.
        });
      }
    } catch {
      // Optional diagnostics must not affect the upload or its original error.
    }
  };
  if (!process.env.NEXT_PUBLIC_CONVEX_URL) {
    throw new Error(
      "NEXT_PUBLIC_CONVEX_URL is required for sandbox file uploads",
    );
  }

  if (!process.env.CONVEX_SERVICE_ROLE_KEY) {
    throw new Error(
      "CONVEX_SERVICE_ROLE_KEY is required for sandbox file uploads. " +
        "This is a server-only secret and must never be exposed to the client.",
    );
  }

  const { sandbox, userId, fullPath, content } = args;
  const mediaType = args.mediaType || DEFAULT_MEDIA_TYPE;
  recordPhase("file_metadata");
  let fileSize = content
    ? content.byteLength
    : await getSandboxFileSize(sandbox, fullPath, args.onNativeStatFailure);
  // Metadata discovery also resolves legacy relays that omit their platform.
  const name = args.name || getFileNameFromPath(sandbox, fullPath);
  if (fileSize > MAX_GENERATED_FILE_SIZE_BYTES) {
    logger.warn("sandbox_generated_file_too_large", {
      event: "sandbox_generated_file_too_large",
      service: "chat-handler",
      user_id: userId,
      file_name: name,
      media_type: mediaType,
      size_bytes: fileSize,
      limit_bytes: MAX_GENERATED_FILE_SIZE_BYTES,
      ...getSandboxLogFields(sandbox),
    });
  }
  assertSandboxFileSizeAllowed(name, fileSize);
  const useWorkerFileRelay =
    !content &&
    isE2BSandbox(sandbox) &&
    shouldUseWorkerFileRelayForSandbox(sandbox) &&
    typeof sandbox.files?.read === "function";
  const convex = getConvexClient();

  let uploadUrl: string;
  let s3Key: string;
  let storageLocation: S3StorageLocation;
  const reportSizeRefresh = (
    refresh: Omit<GeneratedFileSizeRefresh, "sandbox_type">,
  ) => {
    try {
      if (args.onSizeRefresh) {
        const sandbox_type = getSandboxLogFields(args.sandbox).sandbox_type;
        void Promise.resolve(
          args.onSizeRefresh({ sandbox_type, ...refresh }),
        ).catch(() => {
          // An async observer must not create an unhandled rejection either.
        });
      }
    } catch {
      // Optional diagnostics must not affect the upload or its original error.
    }
  };
  const rejectOversizedRetry = (size: number, refresh: ChangedSizeRefresh) => {
    if (size <= MAX_GENERATED_FILE_SIZE_BYTES) return;
    logger.warn("sandbox_generated_file_too_large", {
      event: "sandbox_generated_file_too_large",
      service: "chat-handler",
      user_id: userId,
      file_name: name,
      media_type: mediaType,
      size_bytes: size,
      limit_bytes: MAX_GENERATED_FILE_SIZE_BYTES,
      ...getSandboxLogFields(sandbox),
    });
    reportSizeRefresh(refresh);
    assertSandboxFileSizeAllowed(name, size);
  };
  let refreshedSize = false;
  let changedSizeRefresh: ChangedSizeRefresh | undefined;
  // The retry may send a private copy instead of the live path. The source
  // path still names the file and is the only path stated for its size.
  let transferPath = fullPath;
  let snapshot: UploadSnapshot | null = null;
  // Set only by the transfer attempt that succeeded.
  let desktopUploadExit: DesktopUploadExit | undefined;
  try {
    while (true) {
      try {
        recordPhase("upload_url");
        const generatedUrl = args.storageRegion
          ? await generateS3UploadUrl(
              name,
              mediaType,
              userId,
              fileSize,
              args.storageRegion,
            )
          : await generateS3UploadUrl(name, mediaType, userId, fileSize);
        uploadUrl = generatedUrl.uploadUrl;
        s3Key = generatedUrl.s3Key;
        storageLocation = generatedUrl.storageLocation;
      } catch (error) {
        if (changedSizeRefresh) {
          reportSizeRefresh({
            ...changedSizeRefresh,
            size_refresh_retry: "failed",
          });
        }
        logger.error(
          "sandbox_generated_file_upload_url_failed",
          error instanceof Error ? error : undefined,
          {
            event: "sandbox_generated_file_upload_url_failed",
            service: "chat-handler",
            user_id: userId,
            file_name: name,
            file_path: fullPath,
            media_type: mediaType,
            size_bytes: fileSize,
            ...getSandboxLogFields(sandbox),
            error: errorToLog(error),
          },
        );
        throw error;
      }

      const transferFailures: GeneratedFileTransferAttemptFailure[] = [];
      try {
        recordPhase("transfer");
        if (content) {
          await uploadContentToUrl({
            content,
            uploadUrl,
            mediaType,
          });
        } else if (useWorkerFileRelay) {
          await uploadGeneratedFileViaWorkerRelay({
            sandbox,
            fullPath: transferPath,
            fileName: name,
            uploadUrl,
            mediaType,
            signedContentLength: fileSize,
            onFailure: (failure) => {
              transferFailures.push(failure);
              return args.onTransferAttemptFailure?.(failure);
            },
          });
        } else {
          desktopUploadExit = await uploadGeneratedFileFromSandboxToUrl({
            sandbox,
            fullPath: transferPath,
            uploadUrl,
            mediaType,
            signedContentLength: fileSize,
            onFailure: (failure) => {
              transferFailures.push(failure);
              return args.onTransferAttemptFailure?.(failure);
            },
          });
        }
        if (changedSizeRefresh) {
          reportSizeRefresh({
            ...changedSizeRefresh,
            size_refresh_retry: "succeeded",
          });
        }
        break;
      } catch (error) {
        if (changedSizeRefresh) {
          reportSizeRefresh({
            ...changedSizeRefresh,
            size_refresh_retry: "failed",
          });
          changedSizeRefresh = undefined;
        }
        // A file still being written can invalidate the signed Content-Length.
        // Re-sign once, from a private copy where possible, so a source that
        // keeps growing cannot invalidate the retry too.
        if (!refreshedSize && shouldRefreshSignedSize(transferFailures)) {
          const latestSize = await getSandboxFileSize(sandbox, fullPath).catch(
            () => null,
          );
          const relayMismatch =
            error instanceof WorkerRelayContentLengthMismatchError
              ? error
              : null;
          if (latestSize === null) {
            reportSizeRefresh({ size_refresh_result: "stat_failed" });
          } else if (latestSize === fileSize && !relayMismatch) {
            reportSizeRefresh({ size_refresh_result: "unchanged" });
          }
          if (
            latestSize !== null &&
            (latestSize !== fileSize || relayMismatch)
          ) {
            recordPhase("file_metadata");
            const direction =
              latestSize !== fileSize
                ? latestSize > fileSize
                  ? "grew"
                  : "shrank"
                : relayMismatch!.observedBytes > relayMismatch!.expectedBytes
                  ? "grew"
                  : "shrank";
            rejectOversizedRetry(latestSize, {
              size_refresh_result: direction,
            });
            const settled = await waitForSettledFileSize(
              sandbox,
              fullPath,
              latestSize,
            );
            let retrySize = settled.size;
            let snapshotOutcome: ChangedSizeRefresh["size_refresh_snapshot"] =
              "unavailable";
            const snapshotSource =
              isCentrifugoSandbox(sandbox) && sandbox.isWindows()
                ? sandbox.windowsUploadSnapshotSource(fullPath)
                : fullPath;
            if (snapshotSource) {
              snapshot = await createUploadSnapshot(sandbox, snapshotSource);
              snapshotOutcome = snapshot ? "created" : "failed";
              if (snapshot) {
                transferPath = snapshot.path;
                retrySize = snapshot.size;
              }
            }
            const refresh: ChangedSizeRefresh = {
              size_refresh_result: direction,
              size_refresh_settled: settled.settled,
              size_refresh_snapshot: snapshotOutcome,
            };
            rejectOversizedRetry(retrySize, refresh);
            changedSizeRefresh = refresh;
            fileSize = retrySize;
            refreshedSize = true;
            continue;
          }
        }
        logger.error(
          "sandbox_generated_file_upload_to_url_failed",
          error instanceof Error ? error : undefined,
          {
            event: "sandbox_generated_file_upload_to_url_failed",
            service: "chat-handler",
            user_id: userId,
            file_name: name,
            file_path: fullPath,
            media_type: mediaType,
            size_bytes: fileSize,
            s3_key: s3Key,
            ...getSandboxLogFields(sandbox),
            error: errorToLog(error),
          },
        );
        throw error;
      }
    }
  } finally {
    if (snapshot) await removeUploadSnapshot(sandbox, snapshot.directoryName);
  }

  try {
    recordPhase("file_registration");
    const saved = await convex.action(
      api.fileActions.saveSandboxGeneratedFile,
      {
        s3Key,
        name,
        mediaType,
        size: fileSize,
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId,
        s3Region: storageLocation.region,
        s3Bucket: storageLocation.bucket,
      },
    );

    return {
      ...saved,
      name,
      mediaType,
      s3Key,
      sizeBytes: fileSize,
    } as UploadedFileInfo;
  } catch (error) {
    const sandboxLogFields = getSandboxLogFields(sandbox);
    logger.error(
      "sandbox_generated_file_metadata_save_failed",
      error instanceof Error ? error : undefined,
      {
        event: "sandbox_generated_file_metadata_save_failed",
        service: "chat-handler",
        user_id: userId,
        file_name: name,
        media_type: mediaType,
        size_bytes: fileSize,
        ...sandboxLogFields,
        error: errorToLog(error),
        ...(desktopUploadExit &&
          sandboxLogFields.sandbox_type === "desktop" &&
          isAccessDeniedVerificationFailure(error) && {
            desktop_upload_exit_route_v1: desktopUploadExit.route,
            ...(desktopUploadExit.http && {
              desktop_upload_http_v1: desktopUploadExit.http,
            }),
            ...(desktopUploadExit.responseBytesObserved !== undefined && {
              desktop_upload_response_bytes_observed_v1:
                desktopUploadExit.responseBytesObserved,
            }),
            ...(desktopUploadExit.redirected !== undefined && {
              desktop_upload_redirected_v1: desktopUploadExit.redirected,
            }),
            ...(desktopUploadExit.powerShellStatus && {
              desktop_upload_powershell_status_v1:
                desktopUploadExit.powerShellStatus,
            }),
          }),
      },
    );
    const message = extractErrorMessage(error);
    if (
      error instanceof ConvexError &&
      error.data?.code === "STORAGE_LIMIT_EXCEEDED"
    ) {
      throw new SandboxStorageLimitError(message);
    }
    throw new Error(message);
  }
}
