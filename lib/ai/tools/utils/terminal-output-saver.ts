import { parseDesktopFileFailure } from "@/lib/centrifugo/desktop-file-errors";
import { IncompleteFileWriteError } from "./incomplete-file-write";
import {
  getLocalFileRequestFailure,
  LocalFileRequestError,
} from "./local-sandbox-errors";
import {
  checkpointCloudErrorContext,
  checkpointFailureOrigin,
  classifyPersistenceFailure as classifyTerminalOutputPersistenceFailure,
  isDesktopTerminalWriteBlocked,
  persistenceCommandError,
  PersistenceError,
  type PersistenceFailureCategory as TerminalOutputPersistenceFailureCategory,
} from "./persistence-failure";
import { createHash } from "node:crypto";
import type { AnySandbox } from "@/types";
import type { createTerminalHandler } from "@/lib/utils/terminal-executor";
import { phLogger } from "@/lib/posthog/server";
import { FULL_OUTPUT_SAVED_MESSAGE } from "@/lib/token-utils";
import {
  asCommonSandbox,
  isCentrifugoSandbox,
  getSandboxArtifactDirectory,
} from "./sandbox-types";
import {
  listOwnerOnlyPosixFiles,
  removeOwnerOnlyPosixFile,
  usesOwnerOnlyPosixFileTransport,
  writeOwnerOnlyPosixFile,
} from "./owner-only-posix-file";
import { writeE2BTextFile } from "./e2b-file-transfer";

export const MAX_SAVED_TERMINAL_OUTPUT_FILES = 100;
/** One output is at most about 5 MB, so ten of the largest still fit. */
export const MAX_SAVED_TERMINAL_OUTPUT_BYTES = 50 * 1024 * 1024;
const UNKNOWN_SAVED_OUTPUT_BYTES = 5 * 1024 * 1024;
const PERSISTENCE_RETRY_DELAY_MS = 250;
export const FULL_OUTPUT_SAVE_FAILED_MESSAGE =
  "\n[Full terminal output could not be saved. The output below is truncated. Do not rerun the original command unchanged. If the omitted content is necessary, use a safe, read-only follow-up with narrower output, filters, or line ranges. Otherwise, explain the limitation and continue.]";

type TerminalOutputPersistenceProvider = "e2b" | "desktop" | "centrifugo";

export type TerminalOutputPersistenceTelemetry = {
  service: "agent-long" | "chat-handler";
  environment: string;
  requestId?: string | null;
  triggerRunId?: string | null;
  chatId?: string;
  userId?: string;
};

const getPersistenceProvider = (
  sandbox: AnySandbox,
): TerminalOutputPersistenceProvider => {
  if (isCentrifugoSandbox(sandbox)) {
    if (
      typeof sandbox.supportsNativeFileRelay === "function" &&
      sandbox.supportsNativeFileRelay()
    ) {
      return "desktop";
    }
    return "centrifugo";
  }
  return "e2b";
};

export { classifyPersistenceFailure as classifyTerminalOutputPersistenceFailure } from "./persistence-failure";

const canRetryPersistenceFailure = (
  provider: TerminalOutputPersistenceProvider,
  category: TerminalOutputPersistenceFailureCategory,
): boolean =>
  provider === "desktop" &&
  (category === "transport" ||
    category === "relay_unavailable" ||
    category === "unknown");

const getPersistenceSandboxFields = (
  provider: TerminalOutputPersistenceProvider,
): {
  sandbox_type: "cloud" | "desktop" | "remote-connection";
  sandbox_provider?: "e2b";
} => {
  if (provider === "e2b") {
    return { sandbox_type: "cloud", sandbox_provider: provider };
  }
  return {
    sandbox_type: provider === "desktop" ? "desktop" : "remote-connection",
  };
};

// Transport selection and client identity are different: an older Desktop
// bridge can fall back to the command transport. Never send host names or paths.
const getClientFields = (sandbox: AnySandbox) => {
  if (!isCentrifugoSandbox(sandbox)) return { client_surface: "cloud" };
  const info = sandbox.getConnectionInfo?.();
  const platform = info?.osInfo?.platform;
  return {
    client_surface:
      info?.isDesktop === true ? "desktop" : info ? "local" : "unknown",
    client_platform: ["win32", "darwin", "linux"].includes(platform ?? "")
      ? platform
      : "unknown",
    native_file_relay: sandbox.supportsNativeFileRelay?.() ?? null,
    command_stdin: sandbox.supportsCommandStdin?.() ?? null,
    operation_channels: info?.capabilities?.operationChannels === true,
  };
};

type TimeoutVerification =
  "matched_size" | "size_mismatch" | "probe_failed" | "unavailable";

// E2B rejects on nonzero exit. Resolved failures already have a
// PersistenceError with an exit code. Keep both paths' retry decisions intact.
function directoryFailureContext(error: unknown) {
  if (error instanceof PersistenceError) return;
  try {
    if (error && typeof error === "object") {
      const name = Object.getOwnPropertyDescriptor(error, "name")?.value;
      if (name === "CommandExitError") {
        // The SDK exposes stderr via a getter over its own result object.
        const result = Object.getOwnPropertyDescriptor(error, "result")?.value;
        const stderr =
          result && typeof result === "object"
            ? Object.getOwnPropertyDescriptor(result, "stderr")?.value
            : undefined;
        return {
          directory_error_kind_v1: "command_exit",
          ...(typeof stderr === "string" && {
            directory_exit_category_v1:
              classifyTerminalOutputPersistenceFailure(stderr),
          }),
        };
      }
      if (name === "SandboxNotRunningError")
        return { directory_error_kind_v1: "sandbox_not_running" };
      if (name === "SandboxUnreachableError")
        return { directory_error_kind_v1: "sandbox_unreachable" };
    }
    const context = checkpointCloudErrorContext(error);
    return {
      directory_error_kind_v1:
        context.cloud_type_error_signal ?? context.cloud_error_kind,
    };
  } catch {
    return { directory_error_kind_v1: "unreadable_error" };
  }
}

// A chunked write wraps the relay error once. Its cause can explain the
// failure, but cannot tell us how much of the file reached disk.
function desktopWriteFailureContext(error: unknown) {
  try {
    const chunked = error instanceof IncompleteFileWriteError;
    let source = error;
    if (chunked) {
      const cause = Object.getOwnPropertyDescriptor(error, "cause");
      if (!cause || !("value" in cause)) return;
      source = cause.value;
    }
    const fileFailure =
      source instanceof LocalFileRequestError &&
      source.failure === "native_error"
        ? parseDesktopFileFailure(source.fileFailure)
        : undefined;
    return {
      desktop_output_chunked_v1: chunked,
      desktop_output_write_origin_v1: checkpointFailureOrigin(source),
      ...(fileFailure && { desktop_output_file_failure_v1: fileFailure }),
    };
  } catch {
    return undefined;
  }
}

type CloudSaveFailure = "directory_permission" | "no_space";

const emitPersistenceFailure = (args: {
  sandbox: AnySandbox;
  error?: unknown;
  timeoutVerification?: TimeoutVerification;
  verificationError?: unknown;
  provider: TerminalOutputPersistenceProvider;
  attemptCount: number;
  result: "recovered" | "failed";
  failureCategory: TerminalOutputPersistenceFailureCategory;
  retryDecision:
    "retried" | "verified_after_timeout" | "skipped_timeout" | "not_retryable";
  telemetry?: TerminalOutputPersistenceTelemetry;
  failureStage?: "ensure_directory" | "write_output";
  desktopStopUnconfirmed?: true;
}): CloudSaveFailure | undefined => {
  const cloudContext =
    args.provider === "e2b" &&
    args.failureStage === "write_output" &&
    args.failureCategory === "unknown"
      ? checkpointCloudErrorContext(args.error)
      : undefined;
  const fields = {
    ...getPersistenceSandboxFields(args.provider),
    ...getClientFields(args.sandbox),
    local_file_failure: getLocalFileRequestFailure(args.error),
    command_exit_code:
      args.error instanceof PersistenceError ? args.error.exitCode : undefined,
    timeout_verification: args.timeoutVerification,
    verification_failure_category:
      args.verificationError === undefined
        ? undefined
        : classifyTerminalOutputPersistenceFailure(args.verificationError),
    // Retained for existing dashboards; use sandbox_provider for cloud backend.
    provider: args.provider,
    attempt_count: args.attemptCount,
    result: args.result,
    // The SDK can signal a full disk without ENOSPC in the message. Refine
    // reporting only, keeping the original SDK fields and retry decision.
    failure_category:
      cloudContext?.cloud_error_kind === "no_space"
        ? "no_space"
        : args.failureCategory,
    failure_stage: args.failureStage,
    ...cloudContext,
    ...(args.provider === "desktop" &&
      args.result === "failed" &&
      args.retryDecision === "retried" &&
      args.failureStage === "write_output" &&
      args.failureCategory === "unknown" &&
      desktopWriteFailureContext(args.error)),
    ...(args.provider === "e2b" &&
      args.failureStage === "ensure_directory" &&
      args.failureCategory === "unknown" &&
      directoryFailureContext(args.error)),
    retry_decision: args.retryDecision,
    ...(args.desktopStopUnconfirmed && { desktop_stop_unconfirmed: true }),
    service: args.telemetry?.service ?? "unknown",
    environment: args.telemetry?.environment ?? "unknown",
    request_id: args.telemetry?.requestId ?? null,
    trace_id: args.telemetry?.triggerRunId ?? null,
    trigger_run_id: args.telemetry?.triggerRunId ?? null,
    chat_id: args.telemetry?.chatId ?? null,
    user_id: args.telemetry?.userId ?? null,
  };

  const payload = JSON.stringify({
    timestamp: new Date().toISOString(),
    level: args.result === "recovered" ? "info" : "warn",
    event: "terminal_output_persistence_failure",
    ...fields,
  });
  if (args.result === "recovered") console.info(payload);
  else console.warn(payload);

  // Exactly one result event per eligible save, including retry recovery.
  phLogger.event("terminal_output_persistence_result", {
    ...(args.telemetry?.userId && { userId: args.telemetry.userId }),
    ...fields,
  });

  // Only return the closed distinctions we can explain without exposing stderr.
  if (args.provider !== "e2b" || args.result !== "failed") return;
  if (
    args.failureStage === "write_output" &&
    fields.failure_category === "no_space"
  )
    return "no_space";
  if (fields.directory_exit_category_v1 === "permission")
    return "directory_permission";
};

/** Builds a stable, non-identifying output directory for one chat scope. */
const getOutputDirectory = (sandbox: AnySandbox, scopeId?: string): string => {
  const baseDirectory = getSandboxArtifactDirectory(
    sandbox,
    "terminal_full_output",
  );
  const scopeKey = scopeId
    ? createHash("sha256").update(scopeId).digest("hex").slice(0, 16)
    : "unscoped";

  return `${baseDirectory}/chat-${scopeKey}`;
};

/**
 * The size is part of the file name because the local file transports list
 * names only. Older files without it count as the largest possible output.
 */
const savedOutputBytes = (name: string): number => {
  const size = /_(\d+)b\.txt$/.exec(name)?.[1];
  return size ? Number(size) : UNKNOWN_SAVED_OUTPUT_BYTES;
};

/** Keeps the newest outputs within the per-chat count and size limits. */
const pruneOldSavedOutputs = async (
  sandbox: AnySandbox,
  root: string,
  directory: string,
  justSavedPath: string,
): Promise<void> => {
  const files = asCommonSandbox(sandbox).files;
  const ownerOnlyPosix = usesOwnerOnlyPosixFileTransport(sandbox);
  const names = (
    ownerOnlyPosix
      ? await listOwnerOnlyPosixFiles(sandbox, root, directory)
      : await files.list(directory)
  )
    .map((entry) => entry.name)
    .filter((name) => name.endsWith(".txt"))
    .sort()
    .reverse();

  // The model is about to be given this path, so it is kept first. Its name can
  // be older than others when saves overlap, because names hold the start time.
  const isJustSaved = (name: string) =>
    name.slice(name.lastIndexOf("/") + 1) ===
    justSavedPath.slice(directory.length + 1);
  const savedOutputs = [
    ...names.filter(isJustSaved),
    ...names.filter((name) => !isJustSaved(name)),
  ];
  let keptCount = 0;
  let keptBytes = 0;
  for (const name of savedOutputs) {
    keptBytes += savedOutputBytes(name);
    if (
      keptCount > 0 &&
      (keptCount >= MAX_SAVED_TERMINAL_OUTPUT_FILES ||
        keptBytes > MAX_SAVED_TERMINAL_OUTPUT_BYTES)
    )
      break;
    keptCount++;
  }

  for (const staleName of savedOutputs.slice(keptCount)) {
    const stalePath = staleName.startsWith("/")
      ? staleName
      : `${directory}/${staleName}`;
    if (ownerOnlyPosix) {
      await removeOwnerOnlyPosixFile(sandbox, root, directory, stalePath);
    } else {
      await files.remove(stalePath);
    }
  }
};

/**
 * Save full terminal output to a file in the sandbox when it exceeds token limits.
 * Native Desktop saves within the selected project. Other local sandboxes
 * use /tmp/terminal_full_output/. Each chat gets an isolated
 * retained directory.
 * Returns the file path if saved, or null if saving failed.
 */
export async function saveFullOutputToFile(
  sandbox: AnySandbox,
  fullOutput: string,
  scopeId?: string,
  telemetry?: TerminalOutputPersistenceTelemetry,
): Promise<string | null> {
  return (await persistFullOutput(sandbox, fullOutput, scopeId, telemetry))
    .path;
}

async function persistFullOutput(
  sandbox: AnySandbox,
  fullOutput: string,
  scopeId?: string,
  telemetry?: TerminalOutputPersistenceTelemetry,
): Promise<{ path: string | null; failure?: CloudSaveFailure }> {
  const provider = getPersistenceProvider(sandbox);
  const now = new Date();
  const timestamp = now
    .toISOString()
    .replace(/[T]/g, "_")
    .replace(/[:]/g, "-")
    .replace(/\./, "_");
  const sizeBytes = Buffer.byteLength(fullOutput, "utf8");

  const dir = getOutputDirectory(sandbox, scopeId);
  const root = dir.slice(0, dir.lastIndexOf("/"));
  // e.g. 2026-02-17_16-54-34_442Z_18342b.txt
  const filePath = `${dir}/${timestamp}_${sizeBytes}b.txt`;
  let failureStage: "ensure_directory" | "write_output" = "ensure_directory";
  const save = async (): Promise<string> => {
    failureStage = "ensure_directory";
    if (usesOwnerOnlyPosixFileTransport(sandbox)) {
      failureStage = "write_output";
      await writeOwnerOnlyPosixFile(sandbox, root, dir, filePath, fullOutput);
    } else {
      // Local file adapters already create parents using their platform-aware
      // path handling; native writes also enforce the project boundary.
      if (!isCentrifugoSandbox(sandbox)) {
        const mkdirResult = await sandbox.commands.run(`mkdir -p ${dir}`, {
          timeoutMs: 5000,
        });
        if (mkdirResult.exitCode !== 0)
          throw persistenceCommandError(
            "Output directory creation failed",
            mkdirResult,
          );
      }
      failureStage = "write_output";
      await writeE2BTextFile(sandbox, filePath, fullOutput);
    }

    try {
      await pruneOldSavedOutputs(sandbox, root, dir, filePath);
    } catch (err) {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "terminal_output_retention_prune_failed",
          service: telemetry?.service ?? "unknown",
          environment: telemetry?.environment ?? "unknown",
          request_id: telemetry?.requestId ?? null,
          trace_id: telemetry?.triggerRunId ?? null,
          ...getPersistenceSandboxFields(provider),
          provider,
          failure_category: classifyTerminalOutputPersistenceFailure(err),
        }),
      );
    }

    return filePath;
  };

  let attemptCount = 1;
  try {
    const savedPath = await save();
    phLogger.event("terminal_output_persistence_result", {
      ...(telemetry?.userId && { userId: telemetry.userId }),
      ...getPersistenceSandboxFields(provider),
      ...getClientFields(sandbox),
      provider,
      result: "saved",
      attempt_count: attemptCount,
      service: telemetry?.service ?? "unknown",
      environment: telemetry?.environment ?? "unknown",
      request_id: telemetry?.requestId ?? null,
      trigger_run_id: telemetry?.triggerRunId ?? null,
    });
    return { path: savedPath };
  } catch (firstError) {
    const firstStage = failureStage;
    const firstCategory = classifyTerminalOutputPersistenceFailure(firstError);
    if (provider === "desktop" && firstCategory === "timeout") {
      const stat = (
        sandbox.files as unknown as {
          stat?: (path: string) => Promise<{ sizeBytes?: number }>;
        }
      ).stat;
      if (stat) {
        let timeoutVerification: TimeoutVerification = "size_mismatch";
        let verificationError: unknown;
        try {
          const metadata = await stat.call(sandbox.files, filePath);
          if (metadata.sizeBytes === sizeBytes) {
            emitPersistenceFailure({
              sandbox,
              error: firstError,
              timeoutVerification: "matched_size",
              provider,
              attemptCount,
              result: "recovered",
              failureCategory: firstCategory,
              retryDecision: "verified_after_timeout",
              failureStage: firstStage,
              telemetry,
            });
            return { path: filePath };
          }
        } catch (error) {
          timeoutVerification = "probe_failed";
          verificationError = error;
          // A bounded metadata probe is only a fallback for a lost write ack.
        }
        emitPersistenceFailure({
          sandbox,
          error: firstError,
          timeoutVerification,
          verificationError,
          provider,
          attemptCount,
          result: "failed",
          failureCategory: firstCategory,
          retryDecision: "verified_after_timeout",
          failureStage: firstStage,
          telemetry,
        });
        return { path: null };
      }
    }
    // The native process blocks further streamed commands after this receipt.
    // Retrying the same save would repeat the blocked setup command.
    const stopUnconfirmed =
      provider === "desktop" && isDesktopTerminalWriteBlocked(firstError);
    if (
      stopUnconfirmed ||
      !canRetryPersistenceFailure(provider, firstCategory)
    ) {
      const failure = emitPersistenceFailure({
        sandbox,
        error: firstError,
        timeoutVerification:
          provider === "desktop" && firstCategory === "timeout"
            ? "unavailable"
            : undefined,
        provider,
        attemptCount,
        result: "failed",
        failureCategory: firstCategory,
        retryDecision:
          firstCategory === "timeout" ? "skipped_timeout" : "not_retryable",
        telemetry,
        failureStage: firstStage,
        ...(stopUnconfirmed && { desktopStopUnconfirmed: true }),
      });
      return { path: null, failure };
    }

    await new Promise((resolve) =>
      setTimeout(resolve, PERSISTENCE_RETRY_DELAY_MS),
    );
    attemptCount += 1;
    try {
      const savedPath = await save();
      emitPersistenceFailure({
        sandbox,
        error: firstError,
        provider,
        attemptCount,
        result: "recovered",
        failureCategory: firstCategory,
        retryDecision: "retried",
        telemetry,
        failureStage: firstStage,
      });
      return { path: savedPath };
    } catch (retryError) {
      emitPersistenceFailure({
        sandbox,
        error: retryError,
        provider,
        attemptCount,
        result: "failed",
        failureCategory: classifyTerminalOutputPersistenceFailure(retryError),
        retryDecision: "retried",
        telemetry,
        failureStage,
      });
      return { path: null };
    }
  }
}

const CLOUD_SAVE_GUIDANCE: Record<CloudSaveFailure, string> = {
  directory_permission:
    "\n[Cloud workspace permissions blocked creation of the output folder. Tell the user. Do not change permissions or ownership to work around this.]",
  no_space:
    "\n[The Cloud workspace is out of storage space. Tell the user before attempting more writes. Do not delete files without their permission.]",
};

/**
 * If the terminal handler's output was truncated, saves the full output to a file
 * in the sandbox and returns the notification message. Also streams the message
 * to the terminal writer for real-time UI feedback.
 *
 * Returns the save message string to append to the tool result, or empty string if
 * no save was needed/possible.
 */
export async function saveTruncatedOutput(opts: {
  handler: ReturnType<typeof createTerminalHandler>;
  sandbox: AnySandbox;
  terminalWriter: (output: string) => Promise<void>;
  scopeId?: string;
  telemetry?: TerminalOutputPersistenceTelemetry;
  onSavedPath?: (path: string) => void;
}): Promise<string> {
  const { handler, sandbox, terminalWriter, scopeId, telemetry } = opts;

  if (!handler.wasTruncated()) {
    return "";
  }

  const fullOutput = handler.getFullOutput();
  const { path: savedPath, failure } = await persistFullOutput(
    sandbox,
    fullOutput,
    scopeId,
    telemetry,
  );

  if (!savedPath) {
    const missingPrivateTransport =
      usesOwnerOnlyPosixFileTransport(sandbox) &&
      isCentrifugoSandbox(sandbox) &&
      sandbox.supportsCommandStdin?.() === false;
    const recovery = missingPrivateTransport
      ? sandbox.getConnectionInfo?.()?.capabilities?.commandStdin === false
        ? "\n[Private artifact storage preparation failed. Check the local client's startup storage diagnostics, resolve the reported ownership or filesystem problem, then restart and reconnect the client. Do not use sudo or remove another user's files to bypass the checks.]"
        : sandbox.getConnectionInfo?.()?.isDesktop
          ? "\n[Desktop file access is unavailable. Ask the user to restart or update the Desktop app and reconnect this computer. Do not work around the private-storage guard.]"
          : "\n[The local client has not enabled private artifact storage. Ask the user to reconnect an up-to-date local client; if it persists, check the local client's private-storage startup error. Do not bypass the ownership checks.]"
      : "";
    const message =
      FULL_OUTPUT_SAVE_FAILED_MESSAGE +
      (failure ? CLOUD_SAVE_GUIDANCE[failure] : recovery);
    await terminalWriter(message);
    return message;
  }
  opts.onSavedPath?.(savedPath);

  const saveMsg = FULL_OUTPUT_SAVED_MESSAGE(
    savedPath,
    fullOutput.length,
    handler.wasFullOutputCapped(),
  );
  await terminalWriter(saveMsg);
  return saveMsg;
}
