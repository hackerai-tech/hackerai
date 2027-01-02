import {
  isDesktopTerminalWriteBlocked,
  classifyPersistenceFailure,
  checkpointFailureOrigin,
  checkpointCommandContext,
  checkpointCloudErrorContext,
  checkpointLocalFileTimeoutContext,
  checkpointNativeFilesystemErrorContext,
  type CheckpointFailureOrigin,
  type PersistenceFailureCategory,
} from "./persistence-failure";
import { recordTerminalMaintenance } from "@/lib/centrifugo/terminal-maintenance-metrics";
import {
  parseDesktopFileFailure,
  DesktopFileBridgeError,
  type DesktopFileFailure,
} from "@/lib/centrifugo/desktop-file-errors";
import {
  LocalFileRequestError,
  NativePathResolutionError,
} from "./local-sandbox-errors";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AnySandbox } from "@/types";
import { localEnvironmentIdentity } from "@/lib/sandbox/environment";
import {
  asCommonSandbox,
  getSandboxArtifactDirectory,
  isCentrifugoSandbox,
} from "./sandbox-types";
import { writeE2BTextFile } from "./e2b-file-transfer";
import {
  listOwnerOnlyPosixFiles,
  readOwnerOnlyPosixFile,
  removeOwnerOnlyPosixFile,
  usesOwnerOnlyPosixFileTransport,
  writeOwnerOnlyPosixFile,
} from "./owner-only-posix-file";
import { pruneLocalTerminalRecords } from "./local-terminal-retention";
import { phLogger } from "@/lib/posthog/server";
import type { RecordCheckpointIssue } from "./pty-session-manager";

/** Read already-held metadata without allowing optional context to lose a receipt. */
function nativeFilesystemReportedPlatform(sandbox: AnySandbox): unknown {
  try {
    if (!isCentrifugoSandbox(sandbox)) return undefined;
    const connection = sandbox.getConnectionInfo();
    const osInfo = Object.getOwnPropertyDescriptor(connection, "osInfo")?.value;
    if (!osInfo || typeof osInfo !== "object") return undefined;
    return Object.getOwnPropertyDescriptor(osInfo, "platform")?.value;
  } catch {
    return undefined;
  }
}

/** Only a relay-marked error from a host that identifies itself as Desktop. */
function desktopStopUnconfirmedFailure(
  sandbox: AnySandbox,
  error: unknown,
): boolean {
  try {
    if (!isDesktopTerminalWriteBlocked(error) || !isCentrifugoSandbox(sandbox))
      return false;
    const connection = sandbox.getConnectionInfo();
    return (
      !!connection &&
      typeof connection === "object" &&
      Object.getOwnPropertyDescriptor(connection, "isDesktop")?.value === true
    );
  } catch {
    return false;
  }
}

// Local to one fallback scan. Join the first failed conversion to the relay
// receipt without recording a file path, session, or error message.
type RetentionScan = {
  firstCommandId?: string;
  pathFailures: number;
  laterReads: number;
  laterValidRecords: number;
  stopReads: AbortController;
  afterStopRefusal?: { reads: number; validRecords: number };
  /** Set by the first stop-refused removal. Measures only; never gates work. */
  removeStop?: {
    firstCommandId: string;
    laterRemovals: number;
    laterResolved: number;
  };
};

function desktopPathFailureId(sandbox: AnySandbox, error: unknown) {
  try {
    if (
      !(error instanceof NativePathResolutionError) ||
      Object.getOwnPropertyDescriptor(error, "failure")?.value !==
        "command_failed" ||
      !isCentrifugoSandbox(sandbox)
    )
      return;
    const context = checkpointCommandContext(error);
    if (
      context.native_path_receiver_mode === "desktop_isolated" ||
      context.native_path_receiver_mode === "desktop_shared"
    )
      return context.native_path_command_id;
  } catch {
    // Unreadable diagnostic context is not evidence of a path failure.
  }
}

// Records are sandbox artifacts, not a second process registry. In particular,
// a persisted PID must never be used to reconnect to or kill a process.
export const TERMINAL_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 64;
const RETENTION_IO_CONCURRENCY = 4;
const PRUNE_INTERVAL_MS = 60_000;
// Windows has no in-sandbox scan, so each pass downloads every record in full.
const WINDOWS_PRUNE_INTERVAL_MS = 30 * 60_000;
const nextPruneAt = new Map<string, number>();
const pruningDirectories = new Set<string>();
let activeRetentionOperations = 0;
const retentionWaiters: Array<() => void> = [];

/** Share four retention I/O slots across all stores in this worker process. */
async function withRetentionIo<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (activeRetentionOperations >= RETENTION_IO_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        signal?.removeEventListener("abort", aborted);
        resolve();
      };
      const aborted = () => {
        const index = retentionWaiters.indexOf(ready);
        if (index !== -1) retentionWaiters.splice(index, 1);
        reject(signal!.reason);
      };
      retentionWaiters.push(ready);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  } else {
    activeRetentionOperations++;
  }
  try {
    signal?.throwIfAborted();
    return await operation();
  } finally {
    const next = retentionWaiters.shift();
    // Transfer the reserved slot directly so another store cannot overtake it.
    if (next) next();
    else activeRetentionOperations--;
  }
}
/** Bound queued work and finish independent batches even if one file fails. */
async function mapRetentionIo<T, R>(
  items: T[],
  operation: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results: R[] = [];
  let failure: { reason: unknown } | undefined;
  for (let start = 0; start < items.length; start += RETENTION_IO_CONCURRENCY) {
    signal?.throwIfAborted();
    const batch = await Promise.allSettled(
      items
        .slice(start, start + RETENTION_IO_CONCURRENCY)
        .map((item) => withRetentionIo(() => operation(item), signal)),
    );
    for (const result of batch) {
      if (result.status === "rejected") failure ??= { reason: result.reason };
      else results.push(result.value);
    }
  }
  // Keep the directory guarded until every batch settles, and preserve the
  // failed maintenance outcome without starving later independent removals.
  if (failure) throw failure.reason;
  return results;
}

const recordSchema = z.object({
  version: z.literal(1),
  session: z.string().regex(/^[a-f0-9]{8}$/),
  sandboxInstance: z.string().max(256),
  command: z.string().max(32_768),
  workingDirectory: z.string().max(4096).optional(),
  pid: z.number().int().nonnegative(),
  status: z.enum(["running", "completed", "failed", "stopped", "unknown"]),
  exitCode: z.number().nullable(),
  exitReason: z.string().max(128).nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  output: z.string().max(262_144),
  outputTruncated: z.boolean(),
  /** The process exited while its host was unverified: output may be missing. */
  outputIncomplete: z.literal(true).optional(),
  artifactPaths: z.array(z.string().max(4096)).max(32),
});
export type TerminalExecutionRecord = z.infer<typeof recordSchema>;
const RECORD_JSON_SCHEMA = z.toJSONSchema(recordSchema);

export function terminalSandboxInstance(sandbox: AnySandbox): string {
  if (isCentrifugoSandbox(sandbox)) {
    const connection =
      typeof sandbox.getConnectionInfo === "function"
        ? sandbox.getConnectionInfo()
        : { connectionId: sandbox.getConnectionId() };
    return `connection:${localEnvironmentIdentity(connection)}`;
  }
  return `e2b:${sandbox.sandboxId}`;
}

/**
 * Digest the evidence in a validated snapshot, ignoring observation time as
 * the session manager does. Optional context: undefined when unavailable.
 */
function snapshotEvidenceDigest(
  snapshot: TerminalExecutionRecord,
): string | undefined {
  try {
    return createHash("sha256")
      .update(JSON.stringify({ ...snapshot, updatedAt: 0 }))
      .digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * Persist best-effort terminal recovery artifacts within one user/sandbox scope.
 * Keep failed-write diagnostics bounded and attributable to the same session.
 */
export function createTerminalRecordStore(
  sandbox: AnySandbox,
  userId: string,
  scopeId: string,
  ownerTriggerRunId?: string,
) {
  // Caller-supplied server context identifies the store owner, not necessarily
  // the request interacting with a retained terminal. Keep storage scope hashes
  // and provider sandbox identities out of this additional correlation field.
  const ownerContext: Record<string, string | number> =
    typeof ownerTriggerRunId === "string" &&
    /^run_[a-z0-9]{20,40}$/.test(ownerTriggerRunId)
      ? {
          checkpoint_owner_diagnostic_version: 1,
          checkpoint_owner_run_status: "recorded",
          checkpoint_owner_trigger_run_id: ownerTriggerRunId,
        }
      : {
          checkpoint_owner_diagnostic_version: 1,
          checkpoint_owner_run_status: "unavailable",
        };
  const scope = createHash("sha256")
    .update(JSON.stringify([userId, scopeId, terminalSandboxInstance(sandbox)]))
    .digest("hex");
  const root = getSandboxArtifactDirectory(
    sandbox,
    "terminal_execution_records",
  );
  const directory = `${root}/${scope}`;
  const files = asCommonSandbox(sandbox).files;
  const ownerOnlyPosix = usesOwnerOnlyPosixFileTransport(sandbox);
  // One completed failure, not an unbounded per-session cache. If another
  // session overtakes it, omit context rather than attributing the wrong write.
  let lastSaveFailure:
    | {
        session: string;
        fields: Record<string, string | number | boolean>;
      }
    | undefined;
  // One fixed slot: the first session whose failed save carried Desktop's
  // stop-unconfirmed receipt. Only saves begun after that failure settled
  // count, and measuring ends at its first success. Never reset or reassigned.
  type StopObservation = {
    session: string;
    markedAt: number;
    /** Compared in memory only; never log it or keep the snapshot itself. */
    evidenceDigest: string | undefined;
    blockedReported: boolean;
    finished: boolean;
  };
  let afterDesktopStop: StopObservation | undefined;
  const reportAfterDesktopStop = (
    prior: StopObservation | undefined,
    snapshot: TerminalExecutionRecord,
    startedAt: number,
    outcome: "blocked_again" | "saved",
  ) => {
    if (!prior || prior.finished || prior.session !== snapshot.session) return;
    if (outcome === "saved") prior.finished = true;
    else if (prior.blockedReported) return;
    else prior.blockedReported = true;
    const digest = prior.evidenceDigest && snapshotEvidenceDigest(snapshot);
    try {
      phLogger.info("terminal_record_after_desktop_stop", {
        diagnostic_version: 1,
        outcome,
        snapshot_status_v1: snapshot.status,
        started_within_60s_v1: startedAt - prior.markedAt < 60_000,
        ...(digest && {
          snapshot_changed_since_stop_v1: digest !== prior.evidenceDigest,
        }),
      });
    } catch {
      // Optional diagnostics must not change a best-effort save result.
    }
  };
  const pathFor = (session: string) => {
    if (!/^[a-f0-9]{8}$/.test(session))
      throw new Error("Invalid terminal session ID");
    return `${directory}/${session}.json`;
  };
  const readRecord = async (
    session: string,
    scan?: RetentionScan,
  ): Promise<TerminalExecutionRecord | null> => {
    // Other reads in the same batch may already be in flight when a path
    // fails. Count only reads started after observing the first failure.
    const later = scan?.firstCommandId !== undefined;
    if (later) scan.laterReads++;
    // The first failed conversion can precede the first marked refusal.
    // Snapshot at read start so an in-flight peer cannot count as later work.
    const afterStop = scan?.afterStopRefusal;
    if (afterStop) afterStop.reads++;
    let payloadBytes = 0;
    let outcome: "success" | "failure" | "rejected" = "failure";
    try {
      const recordPath = pathFor(session);
      const raw = ownerOnlyPosix
        ? await readOwnerOnlyPosixFile(
            sandbox,
            root,
            directory,
            recordPath,
            2_000_001,
          )
        : await files.read(recordPath);
      payloadBytes = Buffer.byteLength(raw, "utf8");
      outcome = "rejected";
      if (raw.length > 2_000_000) return null;
      const record = recordSchema.parse(JSON.parse(raw));
      if (
        record.session !== session ||
        record.sandboxInstance !== terminalSandboxInstance(sandbox)
      )
        return null;
      outcome = "success";
      if (later) scan.laterValidRecords++;
      if (afterStop) afterStop.validRecords++;
      return record;
    } catch (error) {
      if (scan && !ownerOnlyPosix && outcome === "failure") {
        const id = desktopPathFailureId(sandbox, error);
        if (id) {
          scan.firstCommandId ??= id;
          scan.pathFailures++;
          if (
            !scan.afterStopRefusal &&
            desktopStopUnconfirmedFailure(sandbox, error)
          ) {
            scan.afterStopRefusal = { reads: 0, validRecords: 0 };
            // Only cancel admission to this scan. Sent reads settle normally.
            scan.stopReads.abort();
          }
        }
      }
      return null;
    } finally {
      recordTerminalMaintenance(sandbox, {
        operation: scan ? "retention_read" : "recovery_read",
        outcome,
        payloadBytes,
        transport: ownerOnlyPosix ? "posix_command" : "native_file",
      });
    }
  };

  const removeNativeRecord = async (
    session: string,
    scan: RetentionScan,
  ): Promise<void> => {
    // Snapshot at removal start so an in-flight peer cannot count as later work.
    const priorStop = scan.removeStop;
    if (priorStop) priorStop.laterRemovals++;
    try {
      await files.remove(pathFor(session));
      if (priorStop) priorStop.laterResolved++;
    } catch (error) {
      if (!scan.removeStop && desktopStopUnconfirmedFailure(sandbox, error)) {
        const firstCommandId = desktopPathFailureId(sandbox, error);
        if (firstCommandId)
          scan.removeStop = {
            firstCommandId,
            laterRemovals: 0,
            laterResolved: 0,
          };
      }
      throw error;
    }
  };

  return {
    /** Keep server logging behind the adapter used by the shared session manager. */
    reportCheckpointIssue(issue: RecordCheckpointIssue): void {
      phLogger.info("terminal_record_checkpoint_unconfirmed", {
        // Scope IDs can be client-controlled; reuse the store's opaque digest.
        terminal_scope_fingerprint: scope,
        terminal_session_id: issue.terminalSessionId,
        session_kind: issue.sessionKind,
        reason: issue.reason,
        diagnostic_version: 1,
        diagnostic_scope: "first_reason_per_terminal_session",
        ...(issue.reason === "save_unacknowledged" &&
        lastSaveFailure?.session === issue.terminalSessionId
          ? lastSaveFailure.fields
          : {}),
      });
    },
    checkpointOnStart: true,
    checkpointOnOutput: true,
    pruneOnStart: true,
    pathFor,
    /** Save a recovery snapshot, returning null without replaying failed writes. */
    async save(record: TerminalExecutionRecord): Promise<string | null> {
      let payloadBytes = 0;
      let outcome: "success" | "failure" = "failure";
      let failureCategory: PersistenceFailureCategory | undefined;
      let fileFailure: DesktopFileFailure | undefined;
      let failureOrigin: CheckpointFailureOrigin | undefined;
      const priorStop = afterDesktopStop;
      // Measure when the follow-up starts. A slow write may finish well
      // after the session manager's 60-second refresh window.
      const startedAt = priorStop ? performance.now() : 0;
      let writeSnapshot: TerminalExecutionRecord | undefined;
      try {
        const validated = recordSchema.parse(record);
        const path = pathFor(record.session);
        writeSnapshot = validated;
        const content = JSON.stringify(validated);
        payloadBytes = Buffer.byteLength(content, "utf8");
        if (ownerOnlyPosix) {
          await writeOwnerOnlyPosixFile(
            sandbox,
            root,
            directory,
            path,
            content,
          );
        } else {
          // Native and cloud file APIs create parents without exposing the
          // record in a shell command. A torn write is rejected by read().
          // writeE2BTextFile compresses >=1 KiB E2B checkpoint JSON with gzip
          // and passes through directly for non-E2B sandboxes.
          await writeE2BTextFile(sandbox, path, content);
        }
        outcome = "success";
        if (lastSaveFailure?.session === record.session)
          lastSaveFailure = undefined;
        reportAfterDesktopStop(priorStop, validated, startedAt, "saved");
        return path;
      } catch (error) {
        failureOrigin = checkpointFailureOrigin(error);
        failureCategory = classifyPersistenceFailure(error);
        try {
          if (
            error instanceof LocalFileRequestError ||
            error instanceof DesktopFileBridgeError
          )
            fileFailure = parseDesktopFileFailure(error.fileFailure);
        } catch {
          // Optional adapter context must not change a best-effort save result.
        }
        const stopUnconfirmed = desktopStopUnconfirmedFailure(sandbox, error);
        if (stopUnconfirmed && writeSnapshot) {
          afterDesktopStop ??= {
            session: writeSnapshot.session,
            markedAt: performance.now(),
            evidenceDigest: snapshotEvidenceDigest(writeSnapshot),
            blockedReported: false,
            finished: false,
          };
          reportAfterDesktopStop(
            priorStop,
            writeSnapshot,
            startedAt,
            "blocked_again",
          );
        }
        try {
          const local = isCentrifugoSandbox(sandbox);
          const cloudContext = !local
            ? checkpointCloudErrorContext(error)
            : undefined;
          const nativeFilesystemFailure =
            local &&
            !ownerOnlyPosix &&
            failureOrigin === "local_file_request" &&
            fileFailure === "filesystem" &&
            failureCategory === "unknown";
          const session = Object.getOwnPropertyDescriptor(
            record,
            "session",
          )?.value;
          lastSaveFailure =
            typeof session === "string" && /^[a-f0-9]{8}$/.test(session)
              ? {
                  session,
                  fields: {
                    failure_category: failureCategory,
                    checkpoint_failure_origin: failureOrigin,
                    file_failure: fileFailure ?? "none",
                    checkpoint_transport: ownerOnlyPosix
                      ? "posix_command"
                      : "native_file",
                    checkpoint_backend: local ? "local" : "cloud",
                    ...checkpointCommandContext(error),
                    ...(local && !ownerOnlyPosix
                      ? checkpointLocalFileTimeoutContext(error, payloadBytes)
                      : {}),
                    ...(nativeFilesystemFailure
                      ? checkpointNativeFilesystemErrorContext(
                          error,
                          nativeFilesystemReportedPlatform(sandbox),
                        )
                      : {}),
                    ...cloudContext,
                    ...(nativeFilesystemFailure ||
                    cloudContext?.cloud_error_kind === "no_space"
                      ? ownerContext
                      : {}),
                    ...(stopUnconfirmed &&
                      session === writeSnapshot?.session && {
                        desktop_stop_unconfirmed: true,
                      }),
                  },
                }
              : undefined;
        } catch {
          lastSaveFailure = undefined;
        }
        return null; // Persistence failure must not interrupt or replay a command.
      } finally {
        recordTerminalMaintenance(sandbox, {
          operation: "checkpoint_write",
          outcome,
          failureCategory,
          fileFailure,
          checkpointFailureOrigin: failureOrigin,
          payloadBytes,
          transport: ownerOnlyPosix ? "posix_command" : "native_file",
        });
      }
    },
    async read(session: string): Promise<TerminalExecutionRecord | null> {
      const record = await readRecord(session);
      return record &&
        record.updatedAt >= Date.now() - TERMINAL_RECORD_RETENTION_MS
        ? record
        : null;
    },
    async prune(signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return;
      // Avoid rereading every retained record on every command. This cache
      // bounds only retention work; it is never used for record retrieval.
      if (
        pruningDirectories.has(directory) ||
        Date.now() < (nextPruneAt.get(directory) ?? 0)
      ) {
        recordTerminalMaintenance(sandbox, {
          operation: "prune_route",
          outcome: "throttled",
          transport: ownerOnlyPosix ? "posix_command" : "native_file",
        });
        return;
      }
      const startedAt = Date.now();
      nextPruneAt.set(directory, startedAt + PRUNE_INTERVAL_MS);
      if (nextPruneAt.size > 256)
        nextPruneAt.delete(nextPruneAt.keys().next().value!);
      pruningDirectories.add(directory);
      const scan: RetentionScan = {
        stopReads: new AbortController(),
        pathFailures: 0,
        laterReads: 0,
        laterValidRecords: 0,
      };
      let fallbackStarted = false;
      let fallbackOutcome: "success" | "failure" | "incomplete" = "failure";
      try {
        if (
          await withRetentionIo(
            () =>
              pruneLocalTerminalRecords(
                sandbox,
                {
                  root,
                  directory,
                  sandboxInstance: terminalSandboxInstance(sandbox),
                  schema: RECORD_JSON_SCHEMA,
                  cutoff: Date.now() - TERMINAL_RECORD_RETENTION_MS,
                  maxRecords: MAX_RECORDS,
                },
                signal,
              ),
            signal,
          )
        )
          return;
        fallbackStarted = true;
        const entries = await withRetentionIo(
          () =>
            ownerOnlyPosix
              ? listOwnerOnlyPosixFiles(sandbox, root, directory)
              : files.list(directory),
          signal,
        );
        const readSignal = signal
          ? AbortSignal.any([signal, scan.stopReads.signal])
          : scan.stopReads.signal;
        const records = await mapRetentionIo(
          entries,
          async ({ name }) => {
            // Never trust paths from a sandbox directory listing.
            const match = /^([a-f0-9]{8})\.json$/.exec(
              name.split(/[\\/]/).pop() ?? "",
            );
            if (!match) return null;
            const record = await readRecord(match[1], scan);
            // A concurrent write or transport error is not proof of expiry.
            return record
              ? { session: match[1], updatedAt: record.updatedAt }
              : null;
          },
          readSignal,
        );
        // A refusal in the last batch leaves no next batch to check the signal.
        // Never remove records using an incomplete scan.
        readSignal.throwIfAborted();
        const sorted = records
          .filter((r) => r !== null)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        await mapRetentionIo(
          sorted.filter(
            (r, i) =>
              i >= MAX_RECORDS ||
              r.updatedAt < Date.now() - TERMINAL_RECORD_RETENTION_MS,
          ),
          (r) =>
            ownerOnlyPosix
              ? removeOwnerOnlyPosixFile(
                  sandbox,
                  root,
                  directory,
                  pathFor(r.session),
                )
              : removeNativeRecord(r.session, scan),
          signal,
        );
        fallbackOutcome = "success";
        // Decide here, not at the gate: isWindows() can turn true only after a
        // shell probe, and an unfinished scan should still retry in a minute.
        if (isCentrifugoSandbox(sandbox) && sandbox.isWindows())
          nextPruneAt.set(directory, startedAt + WINDOWS_PRUNE_INTERVAL_MS);
      } catch {
        // Retention is best effort when the sandbox disconnects.
        if (scan.stopReads.signal.aborted) fallbackOutcome = "incomplete";
      } finally {
        pruningDirectories.delete(directory);
        if (scan.firstCommandId) {
          try {
            phLogger.info("terminal_retention_path_failures", {
              diagnostic_version: 1,
              first_command_id: scan.firstCommandId,
              path_failures: scan.pathFailures,
              later_reads: scan.laterReads,
              later_valid_records: scan.laterValidRecords,
              ...(scan.afterStopRefusal && {
                reads_after_stop_refusal_v1: scan.afterStopRefusal.reads,
                valid_records_after_stop_refusal_v1:
                  scan.afterStopRefusal.validRecords,
              }),
            });
          } catch {
            // Optional summary must not affect cleanup or its existing metrics.
          }
        }
        if (scan.removeStop) {
          try {
            phLogger.info("terminal_retention_remove_stop", {
              diagnostic_version: 1,
              first_command_id: scan.removeStop.firstCommandId,
              later_removals: scan.removeStop.laterRemovals,
              later_resolved: scan.removeStop.laterResolved,
            });
          } catch {
            // Optional summary must not affect cleanup or its existing metrics.
          }
        }
        if (fallbackStarted)
          recordTerminalMaintenance(sandbox, {
            operation: "prune_fallback",
            outcome: fallbackOutcome,
            transport: ownerOnlyPosix ? "posix_command" : "native_file",
          });
      }
    },
  };
}
