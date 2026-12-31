import { tool } from "ai";
import type { AnySandbox, SandboxType, ToolContext } from "@/types";
import { phLogger } from "@/lib/posthog/server";
import { logger } from "@/lib/logger";
import { STOP_UNCONFIRMED_MESSAGE } from "@/lib/analytics/desktop-invocation-rejection-diagnostics";
import {
  uploadSandboxFileToConvex,
  type GeneratedFileUploadPhase,
  type GeneratedFileTransferAttemptFailure,
  type GeneratedFileSizeRefresh,
  type NativeStatFailureReason,
} from "./utils/sandbox-file-uploader";
import {
  getLocalFileRequestFailure,
  isDesktopStopUnconfirmed,
  isLocalCommandRelayUnsubscribedError,
} from "./utils/local-sandbox-errors";
import {
  getSandboxLogFields,
  isCentrifugoSandbox,
  isCloudSandbox,
} from "./utils/sandbox-types";
import { SandboxNotRunningError } from "./utils/e2b-errors";
import { CloudAcquisitionBudgetExhaustedError } from "./utils/cloud-acquisition-budget";
import { waitForForegroundCommands } from "./utils/foreground-commands";
import {
  SandboxFileNotFoundError,
  SandboxStorageLimitError,
} from "./utils/sandbox-file-errors";
import {
  getSandboxWithFallbackGuard,
  resolveToolErrorMessage,
} from "./utils/sandbox-fallback";
import {
  classifyHostPath,
  describeHostCommandRisks,
} from "./utils/host-command-guard";
import {
  createGetTerminalFilesToolSchema,
  getTerminalFilesTool,
} from "./schemas";

/** Cloud state after a spent budget, read only from the budget's typed error. */
const getCloudAvailabilityState = (
  error: unknown,
): "cooldown" | "disabled" | undefined => {
  try {
    if (!(error instanceof CloudAcquisitionBudgetExhaustedError))
      return undefined;
    const { retryAfterMs, disabledReason } = error;
    if (disabledReason === undefined)
      return Number.isFinite(retryAfterMs) ? "cooldown" : undefined;
    return retryAfterMs === undefined ? "disabled" : undefined;
  } catch {
    // An unreadable optional detail must not suppress the setup warning.
    return undefined;
  }
};

/** Coarse on purpose: exact sizes stay out of analytics. */
const getSizeGroup = (bytes: number) => {
  if (bytes <= 100 * 1024) return "lte_100_kib";
  if (bytes <= 1024 * 1024) return "gt_100_kib_lte_1_mib";
  if (bytes <= 10 * 1024 * 1024) return "gt_1_mib_lte_10_mib";
  return "gt_10_mib";
};

export const createGetTerminalFiles = (context: ToolContext) => {
  const { sandboxManager, backgroundProcessTracker } = context;

  return tool({
    ...getTerminalFilesTool,
    inputSchema: createGetTerminalFilesToolSchema({
      modelName: context.getCurrentModelName?.() ?? context.modelName,
    }).inputSchema,
    execute: async (
      { files }: { files: string[] },
      { abortSignal, toolCallId },
    ) => {
      const startedAt = performance.now();
      let filesStartedAt: number | undefined;
      let uploadStartedAt: number | undefined;
      let uploadDurationMs = 0;
      const deliveredSizes: number[] = [];
      const timeUpload = (uploading: boolean) => {
        const now = performance.now();
        if (uploadStartedAt !== undefined)
          uploadDurationMs += now - uploadStartedAt;
        uploadStartedAt = uploading ? now : undefined;
      };
      let relayRecoveryAttempted = false;
      let relayRecoverySucceeded = false;
      let streamNotificationFailures = 0;
      let storageLimitExceededCount = 0;
      let desktopStopUnconfirmedMetadataCount = 0;
      let desktopStopUnconfirmedTransferCount = 0;
      // Both stay inside the "unknown" phase count. They record when the signal
      // was observed, not that cancellation caused a caught failure.
      let abortObservedSkippedCount = 0;
      let abortObservedCaughtFailureCount = 0;
      let foregroundCommandsWaited = 0;
      const observedSandboxTypes = new Set<
        "cloud" | "desktop" | "remote-connection"
      >();
      const observeSandboxType = (sandbox: AnySandbox) => {
        try {
          const type = getSandboxLogFields(sandbox).sandbox_type;
          switch (type) {
            case "cloud":
            case "desktop":
            case "remote-connection":
              observedSandboxTypes.add(type);
          }
        } catch {
          // Optional identity observation must not fail a delivery.
        }
      };
      const recordTransferAttemptFailure = (
        failure: GeneratedFileTransferAttemptFailure,
      ) => {
        // A native failure can precede a successful command fallback. These
        // bounded attempt observations are separate from final delivery counts.
        phLogger.event("agent_file_transfer_attempt_failed", {
          userId: context.userID,
          chat_id: context.chatId,
          trigger_run_id: context.triggerRunId ?? null,
          transfer_attempt_diagnostic_version: 3,
          ...failure,
        });
      };
      const recordSizeRefresh = (refresh: GeneratedFileSizeRefresh) => {
        // Joins a signature rejection to whether the file was still changing.
        phLogger.event("agent_file_transfer_size_refresh", {
          userId: context.userID,
          chat_id: context.chatId,
          trigger_run_id: context.triggerRunId ?? null,
          ...refresh,
        });
      };
      type FailurePhase =
        | GeneratedFileUploadPhase
        | "sandbox_setup"
        | "background_process"
        | "relay_recovery"
        | "finalization"
        | "approval_refused"
        | "unknown";
      let currentPhase: FailurePhase = "sandbox_setup";
      let setupStage:
        | "initial_acquisition"
        | "foreground_wait"
        | "reacquisition"
        | "path_preparation"
        | null = "initial_acquisition";
      let completedDeliveryCount = 0;
      const failurePhaseCounts: Partial<Record<FailurePhase, number>> = {};
      type TransferFailureReason = ReturnType<
        typeof getLocalFileRequestFailure
      >;
      const transferFailureReasonCounts: Partial<
        Record<TransferFailureReason, number>
      > = {};
      type MetadataFailureReason =
        | `native_${NativeStatFailureReason}`
        | "cloud_sandbox_not_running"
        | "cloud_file_missing"
        | "unclassified";
      let currentMetadataFailureReason: MetadataFailureReason = "unclassified";
      const metadataFailureCounts: Partial<
        Record<Exclude<MetadataFailureReason, "unclassified">, number>
      > = {};
      const observeNativeStatFailure = (reason: NativeStatFailureReason) => {
        // Keep even malformed adapter/test values out of analytics.
        switch (reason) {
          case "stat_failed":
          case "file_missing":
          case "not_regular_file":
          case "invalid_file_size":
            currentMetadataFailureReason = `native_${reason}`;
            break;
          default:
            currentMetadataFailureReason = "unclassified";
        }
      };
      const countFailure = (phase: FailurePhase, count = 1) => {
        if (count > 0) {
          failurePhaseCounts[phase] = (failurePhaseCounts[phase] ?? 0) + count;
        }
      };
      const countMetadataFailure = (
        phase: FailurePhase,
        reason: MetadataFailureReason,
      ) => {
        if (phase === "file_metadata" && reason !== "unclassified") {
          metadataFailureCounts[reason] =
            (metadataFailureCounts[reason] ?? 0) + 1;
        }
      };
      const recordOutcome = (delivered: number, failed: number) => {
        try {
          const knownMetadataFailures = Object.values(
            metadataFailureCounts,
          ).reduce((total, count) => total + count, 0);
          const unclassifiedMetadataFailures =
            (failurePhaseCounts.file_metadata ?? 0) - knownMetadataFailures;
          const now = performance.now();
          const filesDurationMs = now - (filesStartedAt ?? now);
          const [largestSizeGroup, totalSizeGroup] =
            deliveredSizes.length > 0
              ? [
                  getSizeGroup(Math.max(...deliveredSizes)),
                  getSizeGroup(deliveredSizes.reduce((a, b) => a + b, 0)),
                ]
              : ["none", "none"];
          phLogger.event("agent_file_delivery_completed", {
            userId: context.userID,
            chat_id: context.chatId,
            trigger_run_id: context.triggerRunId ?? null,
            foreground_commands_waited: foregroundCommandsWaited,
            stream_notification_failed_count: streamNotificationFailures,
            requested_file_count: files.length,
            delivered_file_count: delivered,
            failed_file_count: failed,
            abort_signal_aborted: abortSignal?.aborted ?? null,
            file_delivery_diagnostic_version: 1,
            failure_phase_counts: failurePhaseCounts,
            storage_limit_exceeded_count: storageLimitExceededCount,
            transfer_failure_diagnostic_version: 1,
            transfer_failure_reason_counts: transferFailureReasonCounts,
            metadata_failure_diagnostic_version: 1,
            metadata_failure_reason_counts: {
              ...metadataFailureCounts,
              ...(unclassifiedMetadataFailures > 0 && {
                unclassified: unclassifiedMetadataFailures,
              }),
            },
            desktop_stop_unconfirmed_metadata_count_v1:
              desktopStopUnconfirmedMetadataCount,
            desktop_stop_unconfirmed_transfer_count_v1:
              desktopStopUnconfirmedTransferCount,
            ...(abortObservedSkippedCount > 0 && {
              abort_observed_skipped_file_count: abortObservedSkippedCount,
            }),
            ...(abortObservedCaughtFailureCount > 0 && {
              abort_observed_caught_failure_file_count:
                abortObservedCaughtFailureCount,
            }),
            relay_recovery_attempted: relayRecoveryAttempted,
            relay_recovery_succeeded: relayRecoverySucceeded,
            sandbox_type: sandboxManager.getSandboxInfo()?.type ?? "unknown",
            // Manager state can change while an earlier adapter is still used.
            // These are acquired candidates, not per-file execution attribution.
            observed_sandbox_type_version: 1,
            observed_sandbox_types: [...observedSandboxTypes],
            // The whole call. Beyond the two parts below it is waiting before
            // the first file: setup, running commands and approval.
            duration_ms: Math.round(now - startedAt),
            // Failed attempts included; sizes are known only once delivered.
            upload_duration_ms: Math.round(uploadDurationMs),
            file_overhead_duration_ms: Math.round(
              filesDurationMs - uploadDurationMs,
            ),
            largest_delivered_size_group: largestSizeGroup,
            total_delivered_size_group: totalSizeGroup,
          });
        } catch {
          // Analytics cannot turn a stored artifact into a failed delivery.
        }
      };
      try {
        abortSignal?.throwIfAborted();
        let { sandbox } = await getSandboxWithFallbackGuard({
          sandboxManager,
        });
        observeSandboxType(sandbox);

        // SDK tool calls in one model step execute concurrently. A file may
        // still be being created by another foreground call in this context.
        // Acquire first so immediately scheduled sibling calls can register.
        setupStage = "foreground_wait";
        foregroundCommandsWaited = await waitForForegroundCommands(
          context,
          abortSignal,
        );
        await context.ptySessionManager.waitForLateSaves(
          context.ptyScopeId ?? context.chatId,
          abortSignal,
        );
        // A pending command can recover/reconnect the selected sandbox.
        if (foregroundCommandsWaited > 0) {
          setupStage = "reacquisition";
          ({ sandbox } = await getSandboxWithFallbackGuard({ sandboxManager }));
          observeSandboxType(sandbox);
        }
        setupStage = null;
        currentPhase = "unknown";

        // On a user's machine, reading credential, startup or /etc paths
        // needs a person's approval in every permission mode, as a terminal
        // command reading them would.
        const refusedFiles = new Map<number, string>();
        let approvalDenied = false;
        if (isCentrifugoSandbox(sandbox)) {
          const workingDirectory = sandbox.getWorkingDirectory?.();
          const flagged = files
            .map((path, index) => ({
              index,
              path,
              risks: classifyHostPath(path, {
                access: "read",
                workingDirectory,
              }),
            }))
            .filter((file) => file.risks.length > 0);
          if (flagged.length > 0) {
            const hostCommandGuard = describeHostCommandRisks(
              flagged.flatMap((file) => file.risks),
              "file read",
            );
            const requestApproval =
              context.requestHostCommandApproval ?? context.requestToolApproval;
            const approval = requestApproval
              ? await requestApproval({
                  toolCallId,
                  toolName: "get_terminal_files",
                  operation: "file_read",
                  target: flagged.map((file) => file.path).join("\n"),
                  hostCommandGuard,
                  hostRiskCategory: flagged[0].risks[0].category,
                })
              : undefined;
            if (!approval?.approved) {
              approvalDenied = true;
              const reason = approval
                ? approval.reason
                : `${hostCommandGuard} Approval is unavailable in this run, so the file was not read.`;
              for (const file of flagged) refusedFiles.set(file.index, reason);
            } else {
              // Read from the machine the user approved, never a successor.
              ({ sandbox } = await getSandboxWithFallbackGuard({
                sandboxManager,
                expectedSandboxIdentity: approval.sandboxIdentity,
              }));
            }
          }
        }

        const uploadWithRelayRecovery = async (filePath: string) => {
          currentMetadataFailureReason = "unclassified";
          try {
            return await uploadSandboxFileToConvex({
              sandbox,
              userId: context.userID,
              fullPath: filePath,
              storageRegion: context.triggerRegion,
              onPhase: (phase) => {
                currentPhase = phase;
                timeUpload(phase === "transfer");
              },
              onNativeStatFailure: observeNativeStatFailure,
              onTransferAttemptFailure: recordTransferAttemptFailure,
              onSizeRefresh: recordSizeRefresh,
            });
          } catch (error) {
            const nativeMetadataRelayRejected =
              currentPhase === "file_metadata" &&
              getLocalFileRequestFailure(error) === "relay_unsubscribed";
            if (
              abortSignal?.aborted ||
              relayRecoveryAttempted ||
              !isCentrifugoSandbox(sandbox) ||
              (!isLocalCommandRelayUnsubscribedError(error) &&
                !nativeMetadataRelayRejected) ||
              !sandboxManager.recoverLocalConnection
            ) {
              throw error;
            }

            // One recovery budget covers every file and candidate path in
            // this call, including a failed reconnect.
            relayRecoveryAttempted = true;
            currentPhase = "relay_recovery";
            timeUpload(false);
            await sandboxManager.recoverLocalConnection(
              sandbox.getConnectionId(),
              "command_relay_unsubscribed",
            );
            abortSignal?.throwIfAborted();
            const { sandbox: recoveredSandbox } =
              await getSandboxWithFallbackGuard({ sandboxManager });
            observeSandboxType(recoveredSandbox);
            if (!isCentrifugoSandbox(recoveredSandbox)) {
              throw new Error(
                "The selected local sandbox changed during file recovery. Reconnect it and try again.",
              );
            }
            abortSignal?.throwIfAborted();
            sandbox = recoveredSandbox;
            relayRecoverySucceeded = true;
            // Relay presence rejected the first command before publication.
            // The manager only selects a live successor on the same machine.
            currentMetadataFailureReason = "unclassified";
            return uploadSandboxFileToConvex({
              sandbox,
              userId: context.userID,
              fullPath: filePath,
              storageRegion: context.triggerRegion,
              onPhase: (phase) => {
                currentPhase = phase;
                timeUpload(phase === "transfer");
              },
              onNativeStatFailure: observeNativeStatFailure,
              onTransferAttemptFailure: recordTransferAttemptFailure,
              onSizeRefresh: recordSizeRefresh,
            });
          }
        };

        const providedFiles: Array<{ path: string }> = [];
        const deliveryReceipts: Array<{
          fileId: string;
          sourcePath: string;
          name: string;
          sizeBytes: number;
          sourceEnvironment: SandboxType | "unknown";
          storageStatus: "stored";
          validation: "not_performed_by_delivery_tool";
        }> = [];
        const blockedFiles: Array<{ path: string; reason: string }> = [];

        filesStartedAt = performance.now();
        for (let i = 0; i < files.length; i++) {
          if (abortSignal?.aborted) {
            const remainingFiles = files.slice(i);
            countFailure("unknown", remainingFiles.length);
            abortObservedSkippedCount = remainingFiles.length;
            blockedFiles.push(
              ...remainingFiles.map((path) => ({
                path,
                reason: "File delivery canceled before this file was retrieved",
              })),
            );
            break;
          }
          const refusedReason = refusedFiles.get(i);
          if (refusedReason !== undefined) {
            // Kept apart from upload failures in the delivery diagnostics.
            countFailure("approval_refused");
            blockedFiles.push({ path: files[i], reason: refusedReason });
            continue;
          }
          currentPhase = "sandbox_setup";
          setupStage = "path_preparation";
          const originalPath = files[i];
          const pathsToTry: string[] = [];

          // Build list of paths to try
          if (
            originalPath.startsWith("/") ||
            /^[A-Za-z]:[\\/]/.test(originalPath) ||
            originalPath.startsWith("\\\\")
          ) {
            // Already absolute, try as-is
            pathsToTry.push(originalPath);
          } else {
            // Only Cloud has the conventional /home/user fallback. A connected
            // computer resolves relative paths using its own execution context.
            if (sandboxManager.getSandboxInfo()?.type === "cloud") {
              pathsToTry.push(`/home/user/${originalPath}`);
            }
            pathsToTry.push(originalPath);
          }

          setupStage = null;
          let fileProcessed = false;
          let lastError: Error | string = "";
          let lastFailurePhase: FailurePhase = "unknown";
          let lastFailureAbortObserved = false;
          let lastTransferFailureReason: TransferFailureReason = "unknown";
          let lastMetadataFailureReason: MetadataFailureReason = "unclassified";

          for (const filePath of pathsToTry) {
            // Check if this specific file is being written to by a background process
            try {
              const { active, processes } =
                await backgroundProcessTracker.hasActiveProcessesForFiles(
                  sandbox,
                  [filePath],
                );

              if (active) {
                const processDetails = processes
                  .map((p) => `PID ${p.pid}: ${p.command}`)
                  .join(", ");

                blockedFiles.push({
                  path: originalPath,
                  reason: `Background process still running: [${processDetails}]`,
                });
                countFailure("background_process");
                fileProcessed = true;
                break;
              }
            } catch {
              // Continue anyway - don't block on this check
            }

            try {
              abortSignal?.throwIfAborted();
              currentPhase = "unknown";
              const saved = await uploadWithRelayRecovery(filePath);
              // A returned upload has already been durably registered. Keep its
              // receipt even if cancellation arrived in flight; the outer loop
              // stops subsequent files without hiding the completed side effect.
              currentPhase = "finalization";

              context.fileAccumulator.add({
                fileId: saved.fileId,
                name: saved.name,
                mediaType: saved.mediaType,
                s3Key: saved.s3Key,
                sizeBytes: saved.sizeBytes,
              });

              // Stream file metadata immediately so the client can show the file card
              // while the rest of the response is still streaming
              if (context.assistantMessageId) {
                try {
                  context.writer.write({
                    type: "data-file-metadata" as const,
                    data: {
                      messageId: context.assistantMessageId,
                      fileDetails: [
                        {
                          fileId: saved.fileId,
                          name: saved.name,
                          mediaType: saved.mediaType,
                          s3Key: saved.s3Key,
                          sizeBytes: saved.sizeBytes,
                        },
                      ],
                    },
                  });
                } catch {
                  // The verified file is already in the accumulator. Final message
                  // persistence owns it even when the live stream has disconnected.
                  // Do not retry an upload or select another path for a UI failure.
                  streamNotificationFailures += 1;
                }
              }

              providedFiles.push({ path: originalPath });
              deliveryReceipts.push({
                fileId: saved.fileId,
                sourcePath: filePath,
                name: saved.name,
                sizeBytes: saved.sizeBytes,
                sourceEnvironment:
                  sandboxManager.getSandboxInfo()?.type ?? "unknown",
                storageStatus: "stored",
                validation: "not_performed_by_delivery_tool",
              });
              completedDeliveryCount += 1;
              deliveredSizes.push(saved.sizeBytes);
              fileProcessed = true;
              break; // Success! No need to try other paths
            } catch (e) {
              timeUpload(false);
              lastError = e instanceof Error ? e : String(e);
              // Upload observers update the phase across async callbacks.
              lastFailureAbortObserved = abortSignal?.aborted ?? false;
              lastFailurePhase = lastFailureAbortObserved
                ? "unknown"
                : (currentPhase as FailurePhase);
              lastMetadataFailureReason = currentMetadataFailureReason;
              if (
                lastFailurePhase === "file_metadata" &&
                lastMetadataFailureReason === "unclassified"
              ) {
                try {
                  if (isCloudSandbox(sandbox)) {
                    if (e instanceof SandboxFileNotFoundError) {
                      lastMetadataFailureReason = "cloud_file_missing";
                    } else if (
                      typeof SandboxNotRunningError === "function" &&
                      e instanceof SandboxNotRunningError
                    ) {
                      lastMetadataFailureReason = "cloud_sandbox_not_running";
                    }
                  }
                } catch {
                  // Optional diagnostics must preserve the original path decision.
                }
              }
              lastTransferFailureReason = "unknown";
              if (lastFailurePhase === "transfer") {
                try {
                  lastTransferFailureReason =
                    isLocalCommandRelayUnsubscribedError(e)
                      ? "relay_unsubscribed"
                      : getLocalFileRequestFailure(e);
                } catch {
                  // Optional classification must preserve the original failure.
                }
              }
              // Once a source exists, changing paths after an upload/signing or
              // registration failure can silently deliver a different file with
              // the same name. Only a confirmed missing source permits fallback.
              if (
                abortSignal?.aborted ||
                !(e instanceof SandboxFileNotFoundError)
              ) {
                break;
              }
            }
          }

          // If none of the paths worked, add to blocked files
          if (!fileProcessed) {
            // Count the terminal outcome once per requested file, after all
            // candidate paths/recovery. Successful alternate paths add no failure.
            countFailure(lastFailurePhase);
            if (lastFailureAbortObserved) abortObservedCaughtFailureCount++;
            countMetadataFailure(lastFailurePhase, lastMetadataFailureReason);
            if (lastFailurePhase === "transfer") {
              // Match the terminal phase count, not candidate paths or retries.
              transferFailureReasonCounts[lastTransferFailureReason] =
                (transferFailureReasonCounts[lastTransferFailureReason] ?? 0) +
                1;
            }
            // Typed receipt identity on the final error, never its text.
            if (
              (lastFailurePhase === "file_metadata" ||
                lastFailurePhase === "transfer") &&
              isDesktopStopUnconfirmed(lastError)
            ) {
              if (lastFailurePhase === "file_metadata") {
                desktopStopUnconfirmedMetadataCount++;
              } else {
                desktopStopUnconfirmedTransferCount++;
              }
              blockedFiles.push({
                path: originalPath,
                reason: STOP_UNCONFIRMED_MESSAGE,
              });
              continue;
            }
            const quotaExceeded =
              lastFailurePhase === "file_registration" &&
              lastError instanceof SandboxStorageLimitError;
            if (quotaExceeded) storageLimitExceededCount++;
            const message =
              lastError instanceof Error ? lastError.message : lastError;
            blockedFiles.push({
              path: originalPath,
              reason: quotaExceeded
                ? "This file would exceed the HackerAI storage limit. Ask the user to free up space before retrying"
                : `File not found or upload failed: ${message || "Unknown error"}`,
            });
          }
        }

        let result = "";
        if (blockedFiles.length > 0) {
          const blockedDetails = blockedFiles.map(
            (f) => `${f.path}: ${f.reason}`,
          );
          const partial = providedFiles.length > 0;
          const summary = partial
            ? `Partially provided ${providedFiles.length} of ${files.length} file(s) to the user. ${blockedFiles.length} file(s) could not be retrieved`
            : `Failed to provide ${blockedFiles.length} file(s) to the user`;
          if (
            desktopStopUnconfirmedMetadataCount ||
            desktopStopUnconfirmedTransferCount
          ) {
            result = [
              summary,
              ...blockedDetails,
              "Do not tell the user failed files were sent. Explain why Desktop blocked delivery and do not retry those files until Desktop is reopened.",
            ].join("\n");
          } else {
            const guidance = partial
              ? "Do not tell the user failed files were sent; retry only the failed file paths if the error is transient, otherwise explain the upload problem."
              : "Do not tell the user these files were sent; verify the paths or explain the upload problem before retrying.";
            result = `${summary}: ${blockedDetails.join("; ")}. ${guidance}`;
          }
        } else if (providedFiles.length > 0) {
          result = `Successfully provided ${providedFiles.length} file(s) to the user`;
        }

        recordOutcome(providedFiles.length, blockedFiles.length);
        return {
          result: result || "No files were retrieved",
          files: providedFiles,
          deliveryReceipts,
          failedFiles: blockedFiles,
          ...(approvalDenied ? { approvalDenied: true } : {}),
        };
      } catch (error) {
        if (setupStage !== null) {
          const cloudAvailabilityState =
            setupStage === "initial_acquisition"
              ? getCloudAvailabilityState(error)
              : undefined;
          try {
            // Record the interrupted step, not a guessed cause. Errors and file
            // paths can contain private content; cancellation is presence only.
            logger.warn("agent_file_delivery_setup_failed", {
              setup_stage: setupStage,
              abort_signal_aborted: abortSignal?.aborted ?? false,
              chat_id: context.chatId.slice(0, 128),
              trigger_run_id: context.triggerRunId?.slice(0, 128) ?? null,
              requested_file_count: files.length,
              ...(cloudAvailabilityState && {
                cloud_availability_state: cloudAvailabilityState,
              }),
            });
          } catch {
            // Diagnostics must preserve the original failed-batch result.
          }
        }
        const errorMsg = resolveToolErrorMessage(error);
        // The existing outer error returns the whole batch as failed. Retain
        // observed failures; stored files whose results were discarded have no
        // known upload failure phase. Only the remaining files inherit this phase.
        const countedFailures = Object.values(failurePhaseCounts).reduce(
          (total, count) => total + count,
          0,
        );
        countFailure("unknown", completedDeliveryCount);
        countFailure(
          currentPhase,
          files.length - countedFailures - completedDeliveryCount,
        );
        recordOutcome(0, files.length);
        return {
          result: `Failed to provide files to the user: ${errorMsg}. Do not tell the user these files were sent; explain the upload problem before retrying.`,
          files: [],
          deliveryReceipts: [],
          failedFiles: files.map((path) => ({
            path,
            reason: errorMsg,
          })),
        };
      }
    },
  });
};
