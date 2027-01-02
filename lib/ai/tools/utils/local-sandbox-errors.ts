import type {
  DesktopFileFailure,
  DesktopFileReceiverDiagnostic,
} from "@/lib/centrifugo/desktop-file-errors";

export type NativePathResolutionFailure =
  | "missing_utility"
  | "shell_syntax"
  | "permission"
  | "command_failed"
  | "empty_output"
  | "output_control"
  | "non_absolute_output";

export type NativePathReceiverMode =
  `${"desktop" | "local" | "unknown"}_${"isolated" | "shared"}`;

/** Retain only a finite conversion hint; the original public message is stable. */
export class NativePathResolutionError extends Error {
  constructor(
    readonly failure: NativePathResolutionFailure,
    readonly commandContext?: {
      commandId?: string;
      receiverMode: NativePathReceiverMode;
    },
  ) {
    super("Failed to resolve the Windows file path through Git Bash");
  }
}

export const LOCAL_COMMAND_RELAY_UNSUBSCRIBED_ERROR_CODE =
  "LOCAL_COMMAND_RELAY_UNSUBSCRIBED" as const;

export type LocalFileRequestFailure =
  | "unavailable"
  | "aborted"
  | "timeout"
  | "native_error"
  | "subscription_error"
  | "relay_unsubscribed"
  | "readiness_timeout"
  // A dispatch error does not establish whether the client received the request.
  | "dispatch_error";

/**
 * This server's own dispatch state when a published change reached its request
 * deadline. None of these says the client received or applied the change.
 * - dispatch_pending: the dispatch call had not returned.
 * - publish_unacknowledged: a publish had an uncertain outcome (a timeout or
 *   lost reply), so the original request was kept waiting.
 * - result_after_ready: the isolated dispatch saw the readiness reply.
 * - result_after_shared_publish: the shared-channel publish call resolved.
 */
export const LOCAL_FILE_DISPATCH_WAITS = [
  "dispatch_pending",
  "publish_unacknowledged",
  "result_after_ready",
  "result_after_shared_publish",
] as const;
export type LocalFileDispatchWait = (typeof LOCAL_FILE_DISPATCH_WAITS)[number];

/**
 * What left a "publish_unacknowledged" change uncertain. The Server API stages
 * are CentrifugoUncertainStage; "non_server_api" is any other code 1 error and
 * does not name its transport. None says whether the change was delivered.
 */
export const LOCAL_FILE_PUBLISH_UNCERTAINTIES = [
  "request_timeout",
  "request_transport",
  "http_5xx",
  "response_timeout",
  "response_unreadable",
  "non_server_api",
] as const;
export type LocalFilePublishUncertainty =
  (typeof LOCAL_FILE_PUBLISH_UNCERTAINTIES)[number];

/** Records the local failure origin without classifying private error text. */
export class LocalFileRequestError extends Error {
  /** A change was sent, but no reply says whether it was made. */
  changeUnconfirmed = false;
  /** Only for an unconfirmed change's "timeout"; never a decision input. */
  dispatchWait?: LocalFileDispatchWait;
  /** Only with a "publish_unacknowledged" wait; never a decision input. */
  publishUncertainty?: LocalFilePublishUncertainty;
  /** Only with an "http_5xx" uncertainty; never a decision input. */
  publishHttpStatus?: number;

  constructor(
    readonly failure: LocalFileRequestFailure,
    message: string,
    readonly fileFailure?: DesktopFileFailure,
    // Only from a matched same-request file_error; diagnostics, not a decision input.
    readonly receiverDiagnostic?: DesktopFileReceiverDiagnostic,
  ) {
    super(message);
  }
}

export function getLocalFileRequestFailure(
  error: unknown,
): LocalFileRequestFailure | "unknown" {
  if (error instanceof LocalFileRequestError) {
    switch (error.failure) {
      case "unavailable":
      case "aborted":
      case "timeout":
      case "native_error":
      case "subscription_error":
      case "relay_unsubscribed":
      case "readiness_timeout":
      case "dispatch_error":
        return error.failure;
    }
  }
  return "unknown";
}

/** Transport evidence used to retry only commands that never reached publication. */
export class LocalCommandDispatchError extends Error {
  readonly code = "LOCAL_COMMAND_DISPATCH_ERROR";
  /** Published, and the run continues past it: it may already have run. */
  readonly executionOutcome?: "unknown";

  constructor(
    cause: unknown,
    readonly dispatched: boolean,
    readonly retryable: boolean = false,
    outcomeUnknown = false,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LocalCommandDispatchError";
    if (outcomeUnknown) this.executionOutcome = "unknown";
  }
}

/**
 * The execution may already have happened. No caller may send it again
 * automatically, whatever its error text says.
 */
export const hasUnknownExecutionOutcome = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "executionOutcome" in error &&
  error.executionOutcome === "unknown";

// Set only by the relay from its own command receipt, never from error text.
const desktopStopUnconfirmedErrors = new WeakSet<object>();

/** This error's own final command ended in a Desktop receiver's exact native
 * stop-unconfirmed `error` frame. Returns the same error. */
export const markDesktopStopUnconfirmed = <T extends object>(error: T): T => {
  desktopStopUnconfirmedErrors.add(error);
  return error;
};

export const isDesktopStopUnconfirmed = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  desktopStopUnconfirmedErrors.has(error);

// Set only by the relay from its own delivered exit, never from error text.
const desktopCurlLoaderErrors = new WeakSet<object>();

/** This error's own Desktop POSIX curl upload was settled by a delivered exit
 * 127 whose entire stderr was the libcurl loader line. */
export const markDesktopCurlLoaderFailure = (error: object): void => {
  desktopCurlLoaderErrors.add(error);
};

export const isDesktopCurlLoaderFailure = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  desktopCurlLoaderErrors.has(error);

// Guidance only. Never infer this from arbitrary stderr or expose the cwd.
const windowsProjectFolderErrors = new WeakSet<object>();

export function markWindowsProjectFolderError(error: Error): void {
  windowsProjectFolderErrors.add(error);
}

export const isWindowsProjectFolderError = (error: unknown): boolean =>
  error instanceof Error && windowsProjectFolderErrors.has(error);

// Only a real Desktop conversion exit qualifies, never a message containing 127.
const windowsPathConversionErrors = new WeakSet<Error>();

export function markWindowsPathConversionError(error: Error): void {
  windowsPathConversionErrors.add(error);
}

export const isWindowsPathConversionError = (error: unknown): boolean =>
  error instanceof Error && windowsPathConversionErrors.has(error);

export const isLocalCommandDispatchError = (
  error: unknown,
): error is LocalCommandDispatchError =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "LOCAL_COMMAND_DISPATCH_ERROR" &&
  "dispatched" in error &&
  typeof error.dispatched === "boolean" &&
  "retryable" in error &&
  typeof error.retryable === "boolean";

/** Signals that relay presence rejected a command before it was published. */
export class LocalCommandRelayUnsubscribedError extends Error {
  readonly code = LOCAL_COMMAND_RELAY_UNSUBSCRIBED_ERROR_CODE;

  constructor(readonly connectionId: string) {
    super(
      `Local sandbox connection ${connectionId} is not subscribed to the command relay. Reconnect the local runner or Desktop app, wait until it is ready, then try again.`,
    );
    this.name = "LocalCommandRelayUnsubscribedError";
  }
}

/** Classifies the stable relay error across module or serialization boundaries. */
export const isLocalCommandRelayUnsubscribedError = (
  error: unknown,
): error is LocalCommandRelayUnsubscribedError =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === LOCAL_COMMAND_RELAY_UNSUBSCRIBED_ERROR_CODE &&
  "connectionId" in error &&
  typeof error.connectionId === "string";
