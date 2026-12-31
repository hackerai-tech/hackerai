import type { AnySandbox } from "@/types";
import type { AttachmentLocalCopyOwnerStage } from "@/lib/centrifugo/receiver-diagnostics";
import type {
  DesktopCommandOrigin,
  DesktopSetupProbe,
  DesktopShellCaller,
} from "./centrifugo-sandbox";
import { isCentrifugoSandbox, isE2BSandbox } from "./sandbox-types";

export type AttachmentCommandFailureContext = {
  attachment_command_diagnostic_version: 1;
  attachment_command_stage:
    "foreground" | "start" | "wait" | "cancel" | "disconnect";
  // Foreground calls do not expose a handle to this adapter.
  attachment_command_handle_acquired: boolean;
  attachment_command_error_kind:
    "timeout" | "abort" | "command_exit" | "rpc" | "other";
  attachment_command_exit_observed?: boolean;
  attachment_command_cleanup_outcome?:
    "killed" | "not_found" | "failed" | "invalid_receipt";
};

const commandFailures = new WeakMap<object, AttachmentCommandFailureContext>();

/** Keep SDK boundary evidence without changing or serializing its rejection. */
function recordCommandFailure(
  error: unknown,
  stage: AttachmentCommandFailureContext["attachment_command_stage"],
  handleAcquired: boolean,
  details?: Pick<
    AttachmentCommandFailureContext,
    "attachment_command_exit_observed" | "attachment_command_cleanup_outcome"
  >,
) {
  if (
    (typeof error !== "object" || error === null) &&
    typeof error !== "function"
  )
    return;
  let kind: AttachmentCommandFailureContext["attachment_command_error_kind"] =
    "other";
  try {
    // Never invoke an error's optional getter or copy its private name/message.
    const name = Object.getOwnPropertyDescriptor(error, "name")?.value;
    if (name === "TimeoutError") kind = "timeout";
    else if (name === "AbortError") kind = "abort";
    else if (name === "CommandExitError") kind = "command_exit";
    else if (name === "ConnectError") kind = "rpc";
  } catch {
    /* Optional diagnostics cannot replace the original error. */
  }
  commandFailures.set(error, {
    attachment_command_diagnostic_version: 1,
    attachment_command_stage: stage,
    attachment_command_handle_acquired: handleAcquired,
    attachment_command_error_kind: kind,
    ...details,
  });
}

/** Read only the finite evidence recorded at this adapter's failure boundary. */
export function getAttachmentCommandFailureContext(
  error: unknown,
): AttachmentCommandFailureContext | undefined {
  if (
    (typeof error !== "object" || error === null) &&
    typeof error !== "function"
  )
    return;
  const context = commandFailures.get(error);
  return context && { ...context };
}

/** Carry recorded fields to an adapter-created result or error, returning it. */
export function copyAttachmentCommandFailureContext<T extends object>(
  from: unknown,
  to: T,
): T {
  const context = getAttachmentCommandFailureContext(from);
  if (context) commandFailures.set(to, context);
  return to;
}

export class AttachmentCommandCleanupError extends Error {
  constructor(cause: unknown) {
    super("Attachment command cancellation could not be confirmed", { cause });
    this.name = "AttachmentCommandCleanupError";
  }
}

/** A local copy's read-only setup outlived its caller's absolute deadline.
 * Raised before the copy's write starts; carries no path, output or cause. */
export class AttachmentLocalCopySetupDeadlineError extends Error {
  constructor() {
    super("Local attachment setup did not finish in time");
    this.name = "AttachmentLocalCopySetupDeadlineError";
  }
}

export function throwIfAttachmentAborted(
  signal?: AbortSignal,
  error?: unknown,
) {
  if (error instanceof AttachmentCommandCleanupError) throw error;
  signal?.throwIfAborted();
  // Only an optional caller deadline creates this error: never retry, fall
  // back or reconnect past it.
  if (error instanceof AttachmentLocalCopySetupDeadlineError) throw error;
}

/** Run only this attachment's command; cancellation must not kill a shared sandbox.
 * `copyOwnerStage`, `commandOrigin` and `setupProbe` are server-internal and
 * reach only the Centrifugo receiver; provider SDK options keep their exact
 * shape. `setupProbe` is forwarded only with a `sandbox_setup` origin. */
export async function runAttachmentCommand(
  sandbox: AnySandbox,
  command: string,
  signal?: AbortSignal,
  options?: {
    displayName?: string;
    timeoutMs?: number;
    requestTimeoutMs?: number;
    stdin?: string | Buffer;
  },
  copyOwnerStage?: AttachmentLocalCopyOwnerStage,
  commandOrigin?: DesktopCommandOrigin,
  setupProbe?: DesktopSetupProbe,
  shellCaller?: DesktopShellCaller,
) {
  signal?.throwIfAborted();
  // A tuple keeps every unaffected call at its exact arity.
  const setupMarker: [DesktopSetupProbe?, DesktopShellCaller?] =
    commandOrigin !== "sandbox_setup" || setupProbe === undefined
      ? []
      : setupProbe === "shell_detection" && shellCaller !== undefined
        ? [setupProbe, shellCaller]
        : [setupProbe];
  if (!signal) {
    try {
      if (isCentrifugoSandbox(sandbox)) {
        if (commandOrigin) {
          return await sandbox.commands.run(
            command,
            options,
            copyOwnerStage,
            commandOrigin,
            ...setupMarker,
          );
        }
        if (copyOwnerStage) {
          return await sandbox.commands.run(command, options, copyOwnerStage);
        }
        return await (options
          ? sandbox.commands.run(command, options)
          : sandbox.commands.run(command));
      }
      if (options?.stdin !== undefined) {
        throw new Error("E2B sandbox commands do not support stdin");
      }
      const e2bOptions = options
        ? (({ stdin: _stdin, ...rest }) => rest)(options)
        : undefined;
      return await (e2bOptions
        ? sandbox.commands.run(command, e2bOptions)
        : sandbox.commands.run(command));
    } catch (error) {
      try {
        if (isE2BSandbox(sandbox))
          recordCommandFailure(error, "foreground", false);
      } catch {
        /* Preserve rejection even if optional sandbox detection fails. */
      }
      throw error;
    }
  }
  if (!isE2BSandbox(sandbox)) {
    try {
      const runOptions = { ...options, signal };
      if (commandOrigin) {
        return await sandbox.commands.run(
          command,
          runOptions,
          copyOwnerStage,
          commandOrigin,
          ...setupMarker,
        );
      }
      return await (copyOwnerStage
        ? sandbox.commands.run(command, runOptions, copyOwnerStage)
        : sandbox.commands.run(command, runOptions));
    } catch (error) {
      if (
        signal.aborted &&
        error !== signal.reason &&
        !(error instanceof Error && error.name === "AbortError")
      ) {
        throw new AttachmentCommandCleanupError(error);
      }
      throw error;
    }
  }

  if (options?.stdin !== undefined) {
    throw new Error("E2B sandbox commands do not support stdin");
  }
  // Keep the start request alive until it yields a PID, even if Stop arrives
  // meanwhile. Aborting that request would lose the handle needed for cleanup.
  const e2bOptions = options
    ? (({ stdin: _stdin, ...rest }) => rest)(options)
    : undefined;
  let handle;
  try {
    handle = await sandbox.commands.run(command, {
      ...e2bOptions,
      background: true,
      requestTimeoutMs: e2bOptions?.requestTimeoutMs ?? 10_000,
    });
  } catch (error) {
    recordCommandFailure(error, "start", false);
    throw error;
  }
  let cancellation: Promise<void> | undefined;
  let cleanupOutcome: AttachmentCommandFailureContext["attachment_command_cleanup_outcome"];
  // One acknowledgement for this handle, shared by Stop and failed-wait cleanup.
  const cancelCommand = () => {
    if (
      !cancellation &&
      (!Number.isSafeInteger(handle.pid) || handle.pid <= 0)
    ) {
      cleanupOutcome = "invalid_receipt";
      cancellation = Promise.reject(
        new AttachmentCommandCleanupError(
          new Error("Invalid attachment command process receipt"),
        ),
      );
    }
    cancellation ??= sandbox.commands
      .kill(handle.pid, { requestTimeoutMs: 5_000 })
      .then(
        (killed) => {
          // false is the SDK's authoritative "process not found" receipt.
          if (typeof killed !== "boolean") {
            cleanupOutcome = "invalid_receipt";
            throw new AttachmentCommandCleanupError(
              new Error("Invalid attachment command cancellation receipt"),
            );
          }
          cleanupOutcome = killed ? "killed" : "not_found";
        },
        (error) => {
          cleanupOutcome = "failed";
          throw new AttachmentCommandCleanupError(error);
        },
      );
    return cancellation;
  };
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void cancelCommand().then(
        () => reject(signal.reason),
        (error) => reject(error),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  try {
    return await Promise.race([handle.wait(), aborted]);
  } catch (error) {
    // E2B records the process end before waiting for the transport's EOF.
    // A later stream deadline must not turn an acknowledged successful exit
    // into a failed readiness probe or replay a completed download. Stop still
    // wins, even when it races with the end event.
    signal.throwIfAborted();
    if (!cancellation && handle.exitCode === 0) {
      return {
        exitCode: 0,
        stdout: handle.stdout,
        stderr: handle.stderr,
      };
    }
    const stage = cancellation ? "cancel" : "wait";
    const exitObserved = handle.exitCode !== undefined;
    // An SDK stream timeout does not prove process exit. Disconnect alone
    // leaves it running, so do not allow a retry until its cleanup is known.
    try {
      if (!cancellation && !exitObserved) await cancelCommand();
    } finally {
      recordCommandFailure(error, stage, true, {
        attachment_command_exit_observed: exitObserved,
        ...(cleanupOutcome && {
          attachment_command_cleanup_outcome: cleanupOutcome,
        }),
      });
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    let cancellationFailed = false;
    try {
      // A killed process can settle wait() before the kill acknowledgement.
      await cancellation;
    } catch (error) {
      cancellationFailed = true;
      recordCommandFailure(error, "cancel", true, {
        ...(cleanupOutcome && {
          attachment_command_cleanup_outcome: cleanupOutcome,
        }),
      });
      throw error;
    } finally {
      try {
        await handle.disconnect();
      } catch (error) {
        recordCommandFailure(error, "disconnect", true);
        // A transport disconnect must not make unconfirmed cleanup retryable.
        if (!cancellationFailed) throw error;
      }
    }
  }
}
