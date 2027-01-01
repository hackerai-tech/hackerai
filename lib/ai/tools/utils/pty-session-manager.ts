/**
 * Per-chat terminal session store.
 *
 * Live handles belong to one assistant response. Cleanup closes those handles,
 * but bounded execution records survive in the owning sandbox for later turns.
 * Records are historical evidence, never authority to adopt or kill an old PID.
 * The Node-side object here is a per-chat cache with ring
 * buffer, idle/lifetime timers and bookkeeping to compute deltas for
 * `action=wait` / `action=view`.
 *
 * Most sessions are interactive PTYs. A foreground non-interactive command
 * that outlives its initial wait window is registered as `kind="command"` so
 * the model receives a real opaque session id instead of trying to derive one
 * from an OS PID.
 */

import { createHash } from "node:crypto";
import type { PtyHandle } from "./e2b-pty-adapter";
import { isExpectedAlreadyGoneCleanupError } from "@/lib/utils/cleanup-errors";
import type { AgentApprovalSandboxIdentity } from "@/types";
import type { TerminalExecutionRecord } from "./terminal-execution-record";

export const MAX_CONCURRENT_PTYS_PER_CHAT = 10;
export const SESSION_IDLE_TIMEOUT_MS = 10 * 60_000;
export const SESSION_MAX_LIFETIME_MS = 60 * 60_000;
export const MAX_BUFFER_BYTES = 256 * 1024;

/**
 * Fixed PTY geometry. We DO NOT let the AI model pick these — a terminal
 * size should match a real display, not a model-chosen value. UIs that
 * render the PTY elsewhere (xterm.js in the sidebar, a real TTY on the
 * Tauri side) can still call `PtyHandle.resize()` directly.
 */
export const DEFAULT_PTY_COLS = 120;
export const DEFAULT_PTY_ROWS = 30;

const CLOSE_EXIT_FALLBACK_MS = 2_000;
const FAILED_COMMAND_CLEANUP_RETRY_BASE_MS = 5_000;
const FAILED_COMMAND_CLEANUP_RETRY_MAX_MS = 30_000;
const MAX_FAILED_COMMAND_CLEANUP_ATTEMPTS = 6;
const RECORD_CHECKPOINT_INTERVAL_MS = 10_000;
const RECORD_CHECKPOINT_WAIT_MS = 2_000;
/** How long a slow save may hold back a request to the user. */
const RECORD_SUSPEND_WAIT_MS = 4_000;
/**
 * How long a save left open behind its result may hold back the next request.
 * The computer gives up on an unanswered subscription after 5 s, reconnects
 * and proves itself again: about 6 to 7 s in all.
 */
const LATE_SAVE_WAIT_MS = 10_000;
export const START_CHECKPOINT_DELAY_MS = 3_000;

type RecordCheckpointIssueReason =
  "save_unacknowledged" | "checkpoint_threw" | "wait_deadline";

export type RecordCheckpointIssue = {
  terminalSessionId: string;
  sessionKind: "pty" | "command";
  reason: RecordCheckpointIssueReason;
};

export interface PtySession {
  readonly sessionId: string;
  readonly chatId: string;
  readonly kind: "pty" | "command";
  readonly sandboxIdentity: AgentApprovalSandboxIdentity;
  /** Exact command that created the process represented by this session. */
  readonly originalCommand: string;
  /** Working directory used when the originating command was started. */
  readonly workingDirectory?: string;
  readonly pid: number;
  cols: number;
  rows: number;
  readonly createdAt: number;
  lastActivityAt: number;
  readonly handle: PtyHandle;
  /**
   * Appended raw bytes. Ring: when total size exceeds `MAX_BUFFER_BYTES`,
   * old chunks are dropped (FIFO).
   */
  buffer: Uint8Array[];
  /**
   * Byte offset of last model-visible read; used by wait/view to compute
   * deltas. Tracked relative to the *current* `buffer` contents — when the
   * ring drops bytes before the cursor, the cursor is clamped to `0` and
   * `bufferTruncated` is set to `true`.
   */
  readCursor: number;
  /**
   * Flipped once when any output is first missing: dropped by the ring, or
   * printed while the connection to the terminal was down. Never reset.
   */
  bufferTruncated: boolean;
  /** Output was missed while disconnected and no result has said so yet. */
  outputGapUnreported?: boolean;
  recordPath?: string;
  /** Latest checkpoint write; pending does not invalidate an earlier recordPath. */
  recordPersistenceStatus?: "pending" | "saved" | "failed";
  /** Compatibility flag: a bounded wait deadline is not a failed write. */
  readonly recordPersistenceFailed?: boolean;
  outputPath?: string;
}

/** Share checkpoint state across both terminal tools without treating delay as loss. */
export function terminalRecordPersistenceFields(session: PtySession) {
  return {
    ...(session.recordPersistenceStatus
      ? { recordPersistenceStatus: session.recordPersistenceStatus }
      : {}),
    ...(session.recordPersistenceFailed
      ? { recordPersistenceFailed: true }
      : {}),
  };
}

export interface CreateSessionOpts {
  /** Factory — called by the manager; allows tests to inject a fake handle. */
  createHandle: () => Promise<PtyHandle>;
  cols: number;
  rows: number;
  kind?: "pty" | "command";
  /** Sandbox/connection that owns the underlying process. */
  sandboxIdentity: AgentApprovalSandboxIdentity;
  /** Exact command that created the process represented by this session. */
  originalCommand: string;
  /** Working directory used when the originating command was started. */
  workingDirectory?: string;
  executionRecord?: {
    sandboxInstance: string;
    artifactPaths: string[];
    save: (record: TerminalExecutionRecord) => Promise<string | null>;
    /** Stop admitting retention I/O on shutdown; already sent operations settle normally. */
    prune: (signal?: AbortSignal) => Promise<void>;
    reportCheckpointIssue?: (issue: RecordCheckpointIssue) => void;
    /** High-overhead transports may persist only at lifecycle boundaries. */
    checkpointOnStart?: boolean;
    /** Defer initial start checkpoint so fast commands only write once on exit. */
    checkpointOnStartDelayMs?: number;
    checkpointOnOutput?: boolean;
    pruneOnStart?: boolean;
  };
}

/** The three waits of closeAll, in order. Content-free and closed. */
export type PtyCloseWaitPhase =
  "pending_creations" | "session_close" | "record_drain";

/** How a save call settled: with a path, with null, or by throwing. */
export type PtyRecordSaveOutcome = "acknowledged" | "unacknowledged" | "thrown";

/** Operations one closeAll's record drain still waits for. Content-free. */
export type PtyRecordDrainCounts = {
  pendingCheckpoints: number;
  /** Retention work. Shutdown already canceled it, but it has not settled. */
  pendingPrunes: number;
  /** Save calls not yet settled. A checkpoint can be pending without one. */
  openSaves?: number;
  /**
   * Open saves behind which another checkpoint was requested. An unchanged
   * record can settle it without a second save.
   */
  openSavesWithQueuedCheckpoint?: number;
  /** Absent if no save is open. Above drainElapsedMs: opened before the drain. */
  oldestOpenSaveAgeMs?: number;
  /** Absent once the drain is over. */
  drainElapsedMs?: number;
  /**
   * The part of this drain taken by the save right before the open one, on the
   * same record. Both fields are absent unless exactly one save is open and
   * the one before it settled during this drain.
   */
  precedingSaveDrainOverlapMs?: number;
  precedingSaveOutcome?: PtyRecordSaveOutcome;
};

/** Stop came before the request was sent, so nothing ran. */
export class StoppedBeforeRequestError extends Error {
  constructor() {
    super("The request was not sent because the run was stopped.");
    this.name = "StoppedBeforeRequestError";
  }
}

type RecordWork = {
  sessionId: string;
  pending: Set<Promise<void>>;
  checkpoints: Set<Promise<void>>;
  checkpointWaiters: Set<() => void>;
  retention: Set<AbortController>;
  /** A checkpoint was requested that no record snapshot covers yet. */
  dirty: boolean;
  /** Monotonic start of the save call now open; a session has at most one. */
  saveStartedAt?: number;
  /** Latest settled save, on the same clock. Diagnostics only. */
  settledSave?: {
    startedAt: number;
    settledAt: number;
    outcome: PtyRecordSaveOutcome;
  };
  /** Aborted once the computer is gone: these writes can only time out. */
  computerGone: AbortController;
  /** The removed command whose last save is still open, for a later read. */
  finished?: PtySession;
  finishedAt?: number;
};

interface InternalSession extends PtySession {
  recordWork: RecordWork;
  /** Total bytes dropped from the front of the ring since session start. */
  droppedBytes: number;
  /** Cumulative owned-chunk bytes received through onData. */
  receivedBytes: number;
  /** Cumulative onData callbacks, including zero-length chunks. */
  receivedChunks: number;
  /** idle-timeout timer — reset on every input/output byte. */
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Approvals now waiting on this session; it is not idle meanwhile. */
  idleHolds: number;
  /** hard cap timer — set at create, never reset. */
  lifetimeTimer: ReturnType<typeof setTimeout> | null;
  /** bounded retry timer after command transport termination fails. */
  cleanupRetryTimer: ReturnType<typeof setTimeout> | null;
  /** consecutive unexpected command cleanup failures. */
  cleanupFailureCount: number;
  /** onData unsubscribe function. */
  unsubscribe: (() => void) | null;
  /** True once close() has been initiated — prevents re-entry. */
  closing: boolean;
  /** Set when the process exits naturally — session stays around for view/wait. */
  exitedNaturally: {
    exitCode: number | null;
    /** Kept for the saved record once the live handle is gone. */
    outputIncomplete?: true;
  } | null;
  /** A rejected transport observation is not proof the process exited. */
  processExitConfirmed: boolean;
  executionRecord?: CreateSessionOpts["executionRecord"];
  recordQueue: Promise<void>;
  recordWriting: boolean;
  reportedRecordCheckpointIssues: Set<RecordCheckpointIssueReason>;
  persistedRecordFingerprint?: string;
  persistedRecordAt?: number;
  startRecordTimer: ReturnType<typeof setTimeout> | null;
  recordTimer: ReturnType<typeof setTimeout> | null;
  exitReason: string | null;
}

/**
 * 8 hex chars = 32 bits of entropy. With MAX_CONCURRENT_PTYS_PER_CHAT
 * collisions are negligible (~10^-8 per chat at the cap), but we still
 * retry a handful of times on the off chance.
 *
 * Short ids matter because the agent has to copy this value into every
 * `interact_terminal_session` call — full UUIDs cost tokens and make
 * tool args more error-prone.
 */
function shortSessionId(
  taken: ReadonlyMap<string, unknown> | undefined,
): string {
  for (let i = 0; i < 5; i++) {
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    if (!taken || !taken.has(id)) return id;
  }
  throw new Error("Failed to generate unique session id after 5 attempts");
}

export class PtySessionManager {
  private chats = new Map<string, Map<string, InternalSession>>();
  private pendingCreates = new Map<string, Set<Promise<PtySession>>>();
  // Record work can outlive a tool's short checkpoint wait and a forgotten
  // foreground session. Keep ownership until the underlying transport settles.
  private recordWork = new Map<string, Set<RecordWork>>();

  private trackRecordWork(
    chatId: string,
    work: RecordWork,
    operation: Promise<void>,
    checkpoint = false,
  ): void {
    let groups = this.recordWork.get(chatId);
    if (!groups) this.recordWork.set(chatId, (groups = new Set()));
    groups.add(work);
    const pending = operation
      .catch(() => undefined)
      .finally(() => {
        work.pending.delete(pending);
        work.checkpoints.delete(pending);
        if (!work.pending.size && !work.retention.size) {
          const groups = this.recordWork.get(chatId);
          groups?.delete(work);
          if (groups?.size === 0) this.recordWork.delete(chatId);
        }
        for (const notify of work.checkpointWaiters) notify();
      });
    work.pending.add(pending);
    if (checkpoint) work.checkpoints.add(pending);
  }

  /** Wait only for this record's writes; a slow transport must remain pending. */
  async waitForPendingRecord(
    chatId: string,
    sessionId: string,
  ): Promise<boolean> {
    return this.waitForCheckpoints(
      [...(this.recordWork.get(chatId) ?? [])].filter(
        (work) => work.sessionId === sessionId,
      ),
      RECORD_CHECKPOINT_WAIT_MS,
    );
  }

  /**
   * The user's computer is gone for the rest of this run, so an open record
   * write ends only at its transport deadline, about a minute later. Let
   * closeAll stop waiting for them. They are neither canceled nor sent again.
   */
  stopWaitingForRecords(chatId: string): void {
    for (const work of [
      ...(this.recordWork.get(chatId) ?? []),
      ...[...(this.chats.get(chatId)?.values() ?? [])].map(
        (session) => session.recordWork,
      ),
    ])
      work.computerGone.abort();
  }

  /**
   * A command that finished and was removed while its last save is still open.
   * Its record cannot be read yet, but its output and exit are still here.
   */
  finishedWhileSaving(
    chatId: string,
    sessionId: string,
  ): PtySession | undefined {
    return [...(this.recordWork.get(chatId) ?? [])].find(
      (work) => work.sessionId === sessionId && work.checkpoints.size > 0,
    )?.finished;
  }

  /**
   * Let saves that were left open behind their results settle. Call it before
   * anything new is sent to the computer. If the network drops while that
   * computer is still unsubscribing from the finished command, it drops its
   * whole connection 5 s later, and with it a request sent in the meantime:
   * it never runs, and its outcome is unknown. A settled save shows that the
   * computer answers again.
   *
   * Throws StoppedBeforeRequestError after Stop, so that no caller can send
   * its request by forgetting to check.
   */
  async waitForLateSaves(chatId: string, signal?: AbortSignal): Promise<void> {
    const limit = Date.now() + LATE_SAVE_WAIT_MS;
    const deadline = (work: RecordWork) =>
      Math.min(limit, (work.finishedAt ?? 0) + LATE_SAVE_WAIT_MS);
    // A parallel command can open its save while earlier ones are landing.
    for (;;) {
      if (signal?.aborted) throw new StoppedBeforeRequestError();
      const now = Date.now();
      const late = [...(this.recordWork.get(chatId) ?? [])].filter(
        (work) => work.checkpoints.size > 0 && deadline(work) > now,
      );
      if (!late.length) return;
      await this.waitForCheckpoints(
        late,
        Math.max(...late.map(deadline)) - now,
        signal,
      );
    }
  }

  /**
   * Let the open record writes land before the run suspends. A suspension
   * cuts their connections, which leaves a finished command without a record
   * or recorded as "running". Stop ends the wait; closeAll still drains.
   */
  async finishRecordsBeforeSuspend(
    chatId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + RECORD_SUSPEND_WAIT_MS;
    // A parallel command can open its save while earlier ones are landing.
    for (;;) {
      const open = [...(this.recordWork.get(chatId) ?? [])].filter(
        (work) => work.checkpoints.size > 0,
      );
      if (!open.length) return;
      if (await this.waitForCheckpoints(open, deadline - Date.now(), signal))
        return;
    }
  }

  /** Resolves true if a write is still open at the deadline or on abort. */
  private async waitForCheckpoints(
    groups: RecordWork[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const pending = () => groups.some((work) => work.checkpoints.size > 0);
    if (!pending()) return false;
    if (signal?.aborted) return true;
    return new Promise<boolean>((resolve) => {
      const finish = (stillPending: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        for (const work of groups) work.checkpointWaiters.delete(notify);
        resolve(stillPending);
      };
      const giveUp = () => finish(true);
      const notify = () => {
        // Coalesced writes stay owned by the same group until its final save.
        if (!pending()) finish(false);
      };
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener("abort", giveUp, { once: true });
      for (const work of groups) work.checkpointWaiters.add(notify);
      // Timeout removes observers even if the underlying transport never settles.
      notify();
    });
  }

  async create(chatId: string, opts: CreateSessionOpts): Promise<PtySession> {
    const chat = this.chats.get(chatId);
    const count =
      [...(chat?.values() ?? [])].filter(
        (session) => !session.processExitConfirmed,
      ).length + (this.pendingCreates.get(chatId)?.size ?? 0);
    if (count >= MAX_CONCURRENT_PTYS_PER_CHAT) {
      throw new Error(
        `MAX_CONCURRENT_PTYS_PER_CHAT reached (limit=${MAX_CONCURRENT_PTYS_PER_CHAT}) for chatId=${chatId}`,
      );
    }

    // Reserve synchronously, before any asynchronous factory can spawn. The
    // same promise is owned by closeAll if shutdown starts during creation.
    let pending = this.pendingCreates.get(chatId);
    if (!pending) this.pendingCreates.set(chatId, (pending = new Set()));
    const creation = Promise.resolve().then(() =>
      this.createSession(chatId, opts),
    );
    pending.add(creation);
    try {
      return await creation;
    } finally {
      pending.delete(creation);
      if (!pending.size) this.pendingCreates.delete(chatId);
    }
  }

  private async createSession(
    chatId: string,
    opts: CreateSessionOpts,
  ): Promise<PtySession> {
    // The factory is invoked BY the manager so that concurrency cap rejection
    // above happens without spawning anything. If the factory itself throws,
    // nothing leaks — there is no handle to clean up. If wiring the handle
    // *after* it's spawned throws, we best-effort kill the orphan so it
    // doesn't leak in the sandbox.
    const handle = await opts.createHandle();
    const sessionId = shortSessionId(this.chats.get(chatId));
    const now = Date.now();

    try {
      const session: InternalSession = {
        sessionId,
        chatId,
        kind: opts.kind ?? "pty",
        // Keep a defensive Cloud default for untyped legacy callers while
        // requiring all current typed call sites to provide the identity.
        sandboxIdentity: opts.sandboxIdentity ?? "e2b",
        originalCommand: opts.originalCommand,
        ...(opts.workingDirectory
          ? { workingDirectory: opts.workingDirectory }
          : {}),
        get pid() {
          return handle.pid;
        },
        cols: opts.cols,
        rows: opts.rows,
        createdAt: now,
        lastActivityAt: now,
        handle,
        buffer: [],
        readCursor: 0,
        bufferTruncated: false,
        get recordPersistenceFailed() {
          return this.recordPersistenceStatus === "failed";
        },
        droppedBytes: 0,
        receivedBytes: 0,
        receivedChunks: 0,
        idleTimer: null,
        idleHolds: 0,
        lifetimeTimer: null,
        cleanupRetryTimer: null,
        cleanupFailureCount: 0,
        unsubscribe: null,
        closing: false,
        exitedNaturally: null,
        processExitConfirmed: false,
        executionRecord: opts.executionRecord,
        recordWork: {
          sessionId,
          pending: new Set(),
          checkpoints: new Set(),
          checkpointWaiters: new Set(),
          retention: new Set(),
          dirty: false,
          computerGone: new AbortController(),
        },
        recordQueue: Promise.resolve(),
        recordWriting: false,
        reportedRecordCheckpointIssues: new Set(),
        startRecordTimer: null,
        recordTimer: null,
        exitReason: null,
      };

      // Subscribe to handle output
      const unsubscribeData = handle.onData((bytes) => {
        this.onData(session, bytes);
      });
      const unsubscribeMissed = handle.onOutputMissed?.(() => {
        session.bufferTruncated = true;
        session.outputGapUnreported = true;
      });
      session.unsubscribe = () => {
        unsubscribeData();
        unsubscribeMissed?.();
      };

      // idle + lifetime timers
      this.armIdleTimer(session);
      session.lifetimeTimer = setTimeout(() => {
        void this.killAndRemove(session, "lifetime").catch(() => {});
      }, SESSION_MAX_LIFETIME_MS);

      // Natural exit — mark as exited but keep session around so the model
      // can still call view/wait to read the final output. closeAll() or
      // kill will do the actual cleanup.
      handle.exited
        .then(
          (info) => {
            if (!this.chats.get(chatId)?.has(sessionId)) return;
            session.exitedNaturally = {
              exitCode: info.exitCode,
              ...(info.outputIncomplete && { outputIncomplete: true }),
            };
            session.processExitConfirmed = info.observationFailed !== true;
            // It may still be running: record that, over any cleanup reason.
            if (info.outcomeUnknown) session.exitReason = "outcome_unknown";
            else if (info.observationFailed)
              session.exitReason ??= "transport_error";
            void this.checkpoint(session).finally(() =>
              this.pruneCompleted(chatId),
            );
          },
          () => {
            if (!this.chats.get(chatId)?.has(sessionId)) return;
            session.exitedNaturally = { exitCode: null };
            session.exitReason ??= "transport_error";
            void this.checkpoint(session);
          },
        )
        .catch((err) =>
          console.error("[pty-session-manager] exited handler failed:", err),
        );

      // Register
      let chatMap = this.chats.get(chatId);
      if (!chatMap) {
        chatMap = new Map();
        this.chats.set(chatId, chatMap);
      }
      chatMap.set(sessionId, session);
      if (opts.executionRecord?.checkpointOnStart !== false) {
        const delayMs =
          opts.executionRecord?.checkpointOnStartDelayMs ??
          (session.kind === "command" ? START_CHECKPOINT_DELAY_MS : 0);
        if (delayMs > 0) {
          session.startRecordTimer = setTimeout(() => {
            session.startRecordTimer = null;
            if (!session.closing && !session.exitedNaturally) {
              void this.checkpoint(session);
            }
          }, delayMs);
          (
            session.startRecordTimer as ReturnType<typeof setTimeout> & {
              unref?: () => void;
            }
          ).unref?.();
        } else {
          void this.checkpoint(session);
        }
      }
      // Keep retention outside the critical command launch path. Some file
      // transports expand one scan into many remote exec/file requests, so
      // they defer retention instead of doing it for every command.
      if (opts.executionRecord && opts.executionRecord.pruneOnStart !== false) {
        const controller = new AbortController();
        const work = session.recordWork;
        work.retention.add(controller);
        this.trackRecordWork(
          chatId,
          work,
          Promise.resolve()
            .then(() => opts.executionRecord!.prune(controller.signal))
            .finally(() => {
              work.retention.delete(controller);
            }),
        );
      }

      return session;
    } catch (wiringErr) {
      // Handle was spawned but we failed to wire it up — kill it to avoid
      // leaking a live PTY in the sandbox.
      try {
        await handle.kill();
      } catch (killErr) {
        if (isExpectedAlreadyGoneCleanupError(killErr)) {
          console.debug(
            "[pty-session-manager] orphan already gone pid=" + handle.pid + ":",
            killErr,
          );
          throw wiringErr;
        }
        console.error(
          "[pty-session-manager] orphan kill failed pid=" + handle.pid + ":",
          killErr,
        );
      }
      throw wiringErr;
    }
  }

  get(chatId: string, sessionId: string): PtySession | undefined {
    return this.chats.get(chatId)?.get(sessionId);
  }

  list(chatId: string): PtySession[] {
    const chat = this.chats.get(chatId);
    if (!chat) return [];
    return Array.from(chat.values());
  }

  /**
   * Aggregate output counters for sessions currently registered in this chat,
   * including exited sessions still retained. Pending creations and removed
   * sessions are excluded. Reads counters only; never touches buffer contents.
   */
  terminalOutputStats(chatId: string): {
    command_sessions: number;
    pty_sessions: number;
    received_bytes: number;
    received_chunks: number;
    buffered_chunks: number;
    dropped_bytes: number;
  } {
    const stats = {
      command_sessions: 0,
      pty_sessions: 0,
      received_bytes: 0,
      received_chunks: 0,
      buffered_chunks: 0,
      dropped_bytes: 0,
    };
    for (const session of this.chats.get(chatId)?.values() ?? []) {
      if (session.kind === "command") stats.command_sessions += 1;
      else stats.pty_sessions += 1;
      stats.received_bytes += session.receivedBytes;
      stats.received_chunks += session.receivedChunks;
      stats.buffered_chunks += session.buffer.length;
      stats.dropped_bytes += session.droppedBytes;
    }
    return stats;
  }

  /**
   * Returns bytes currently available starting at `session.readCursor`.
   * Does not advance the cursor.
   */
  peekBufferSize(session: PtySession): number {
    const total = this.totalBufferBytes(session);
    return Math.max(0, total - session.readCursor);
  }

  /**
   * Returns (and copies) bytes since `readCursor`, then advances the cursor.
   */
  consumeDelta(session: PtySession): Uint8Array {
    const total = this.totalBufferBytes(session);
    const start = Math.min(session.readCursor, total);
    const out = this.sliceBuffer(session, start, total);
    session.readCursor = total;
    return out;
  }

  /**
   * Returns the full accumulated buffer without advancing `readCursor`.
   * Intended for `action=view`.
   */
  snapshot(session: PtySession): Uint8Array {
    const total = this.totalBufferBytes(session);
    return this.sliceBuffer(session, 0, total);
  }

  async close(chatId: string, sessionId: string): Promise<void> {
    const chat = this.chats.get(chatId);
    const session = chat?.get(sessionId);
    if (!session) return;
    await this.killAndRemove(session, "close");
  }

  /**
   * Close every terminal and wait for its record writes.
   *
   * `waitForLateSaves: false` leaves saves behind an already returned result
   * open. They stay owned here, so only a caller that has a later closeAll
   * before its process can stop may pass it.
   *
   * `onWait` is called synchronously right before each wait of this call, even
   * if that wait has nothing to do. It only observes: its errors are ignored.
   * For `record_drain` it also receives a synchronous reader of what this drain
   * is waiting for at the time of the read; afterwards the reader returns zero
   * pending counts only.
   */
  async closeAll(
    chatId: string,
    options?: {
      waitForLateSaves?: boolean;
      onWait?: (
        phase: PtyCloseWaitPhase,
        readRecordDrain?: () => PtyRecordDrainCounts,
      ) => void;
    },
  ): Promise<void> {
    const observeWait = (
      phase: PtyCloseWaitPhase,
      readRecordDrain?: () => PtyRecordDrainCounts,
    ) => {
      try {
        options?.onWait?.(phase, readRecordDrain);
      } catch {
        // Diagnostics must not change shutdown.
      }
    };
    const sessions = Array.from(this.chats.get(chatId)?.values() ?? []);
    const pending = [...(this.pendingCreates.get(chatId) ?? [])];
    const groups = new Set([
      ...(this.recordWork.get(chatId) ?? []),
      ...sessions.map((session) => session.recordWork),
    ]);
    // Include only factories admitted before this drain. Later responses own
    // their own creations, even if those factories finish first.
    observeWait("pending_creations");
    const created = await Promise.allSettled(pending);
    for (const result of created) {
      if (result.status === "fulfilled") {
        const session = result.value as InternalSession;
        if (!sessions.includes(session)) sessions.push(session);
        groups.add(session.recordWork);
      }
    }
    // Capture only work owned at shutdown. A later response on this chat
    // must not be canceled or included in this response's drain.
    for (const work of groups) {
      for (const controller of work.retention) controller.abort();
    }
    observeWait("session_close");
    const results = await Promise.allSettled(
      sessions.map((s) => this.killAndRemove(s, "closeAll")),
    );
    let draining: Iterable<RecordWork> | undefined =
      options?.waitForLateSaves === false
        ? [...groups].filter((work) => !work.finished)
        : groups;
    const drainStartedAt = performance.now();
    observeWait("record_drain", () => {
      if (!draining) return { pendingCheckpoints: 0, pendingPrunes: 0 };
      const now = performance.now();
      let pendingCheckpoints = 0;
      let pendingPrunes = 0;
      let openSaves = 0;
      let openSavesWithQueuedCheckpoint = 0;
      let oldestSaveStartedAt = Infinity;
      let precedingSave: RecordWork["settledSave"];
      for (const work of draining) {
        if (work.computerGone.signal.aborted) continue;
        pendingCheckpoints += work.checkpoints.size;
        pendingPrunes += work.pending.size - work.checkpoints.size;
        if (work.saveStartedAt === undefined) continue;
        openSaves += 1;
        if (work.dirty) openSavesWithQueuedCheckpoint += 1;
        oldestSaveStartedAt = Math.min(oldestSaveStartedAt, work.saveStartedAt);
        precedingSave = work.settledSave;
      }
      return {
        pendingCheckpoints,
        pendingPrunes,
        openSaves,
        openSavesWithQueuedCheckpoint,
        ...(openSaves
          ? { oldestOpenSaveAgeMs: now - oldestSaveStartedAt }
          : {}),
        drainElapsedMs: now - drainStartedAt,
        // With several open saves it would be unclear which one this precedes.
        ...(openSaves === 1 &&
        precedingSave &&
        precedingSave.settledAt > drainStartedAt
          ? {
              precedingSaveDrainOverlapMs:
                precedingSave.settledAt -
                Math.max(precedingSave.startedAt, drainStartedAt),
              precedingSaveOutcome: precedingSave.outcome,
            }
          : {}),
      };
    });
    try {
      await this.drainRecordWork(draining);
    } finally {
      // A kept reader must not keep finished sessions and their output alive.
      draining = undefined;
    }
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  /**
   * Resolves once the saves left open behind their results have landed or the
   * computer is gone. Undefined if none is open.
   */
  lateSaves(chatId: string): Promise<void> | undefined {
    const late = [...(this.recordWork.get(chatId) ?? [])].filter(
      (work) => work.finished,
    );
    return late.length ? this.drainRecordWork(late) : undefined;
  }

  /**
   * The short checkpoint wait bounds a tool call, not receiver lifetime.
   * Await actual transports, including coalesced final writes, under their
   * existing deadlines. Already dispatched native work is never replayed.
   * Only a computer that is gone ends the wait early, even midway.
   */
  private async drainRecordWork(groups: Iterable<RecordWork>): Promise<void> {
    for (const work of groups) {
      const { signal } = work.computerGone;
      const gone = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      while (work.pending.size && !signal.aborted)
        await Promise.race([Promise.allSettled([...work.pending]), gone]);
    }
  }

  /** At most three observations per session; a wait deadline is not a failed write. */
  private reportRecordCheckpointIssue(
    session: InternalSession,
    reason: RecordCheckpointIssueReason,
  ): void {
    if (session.reportedRecordCheckpointIssues.has(reason)) return;
    session.reportedRecordCheckpointIssues.add(reason);
    try {
      session.executionRecord?.reportCheckpointIssue?.({
        terminalSessionId: session.sessionId,
        sessionKind: session.kind,
        reason,
      });
    } catch {
      // Diagnostics must not change persistence, coalescing, or cancellation.
    }
  }

  /** Persist bounded evidence before a tool yields or live handles are removed. */
  async checkpoint(session: PtySession, reason?: string): Promise<void> {
    const internal = session as InternalSession;
    if (internal.startRecordTimer) {
      clearTimeout(internal.startRecordTimer);
      internal.startRecordTimer = null;
    }
    if (reason) internal.exitReason = reason;
    if (!internal.executionRecord) return;
    const work = internal.recordWork;
    work.dirty = true;
    if (!internal.recordWriting) {
      internal.recordWriting = true;
      internal.recordQueue = (async () => {
        // Coalesce updates while the sandbox file transport is slow. Writes
        // remain ordered, so a late running snapshot cannot replace a stop.
        while (work.dirty) {
          work.dirty = false;
          const exit = internal.exitedNaturally;
          const status =
            internal.exitReason === "termination_unconfirmed" ||
            internal.exitReason === "outcome_unknown"
              ? "unknown"
              : internal.exitReason && internal.exitReason !== "transport_error"
                ? "stopped"
                : exit
                  ? exit.exitCode === 0
                    ? "completed"
                    : "failed"
                  : "running";
          const record: TerminalExecutionRecord = {
            version: 1,
            session: session.sessionId,
            sandboxInstance: internal.executionRecord!.sandboxInstance,
            command: (session.originalCommand ?? "").slice(0, 32_768),
            workingDirectory: session.workingDirectory,
            pid: session.pid,
            status,
            exitCode: exit?.exitCode ?? null,
            exitReason: internal.exitReason ?? (exit ? "process_exit" : null),
            createdAt: session.createdAt,
            // Ignore observation time when deciding whether a poll changed evidence.
            updatedAt: 0,
            output: new TextDecoder().decode(this.snapshot(session)),
            outputTruncated: session.bufferTruncated,
            ...(exit?.outputIncomplete && { outputIncomplete: true as const }),
            artifactPaths: [
              ...new Set([
                ...(session.outputPath ? [session.outputPath] : []),
                ...internal.executionRecord!.artifactPaths,
              ]),
            ]
              .filter((path) => path.length <= 4096)
              .slice(0, 32),
          };
          const fingerprint = createHash("sha256")
            .update(JSON.stringify(record))
            .digest("hex");
          // Retention can remove an older running record while other commands
          // finish. Refresh quiet sessions at most once a minute when polled.
          if (
            fingerprint === internal.persistedRecordFingerprint &&
            Date.now() - (internal.persistedRecordAt ?? 0) < 60_000
          )
            continue;
          record.updatedAt = Date.now();
          session.recordPersistenceStatus = "pending";
          let path: string | null;
          const startedAt = performance.now();
          let outcome: PtyRecordSaveOutcome = "thrown";
          work.saveStartedAt = startedAt;
          try {
            path = await internal.executionRecord!.save(record);
            outcome = path ? "acknowledged" : "unacknowledged";
          } finally {
            work.saveStartedAt = undefined;
            work.settledSave = {
              startedAt,
              settledAt: performance.now(),
              outcome,
            };
          }
          session.recordPersistenceStatus = path ? "saved" : "failed";
          if (!path)
            this.reportRecordCheckpointIssue(internal, "save_unacknowledged");
          if (path) {
            session.recordPath = path;
            // Only acknowledge successful writes; unchanged failed snapshots retry.
            internal.persistedRecordFingerprint = fingerprint;
            internal.persistedRecordAt = record.updatedAt;
          }
        }
      })()
        .catch(() => {
          session.recordPersistenceStatus = "failed";
          this.reportRecordCheckpointIssue(internal, "checkpoint_threw");
        })
        .finally(async () => {
          internal.recordWriting = false;
          if (work.dirty) await this.checkpoint(session);
        });
      this.trackRecordWork(session.chatId, work, internal.recordQueue, true);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      internal.recordQueue,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.reportRecordCheckpointIssue(internal, "wait_deadline");
          resolve();
        }, RECORD_CHECKPOINT_WAIT_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Remove a completed, unexposed session without sending a redundant kill.
   * Used for ordinary non-interactive commands that finish inside the initial
   * run_terminal_cmd wait window.
   *
   * `waitForRecord: false` returns while the final save is still open. It stays
   * owned here: closeAll, finishRecordsBeforeSuspend and waitForLateSaves wait
   * for it, and until it lands finishedWhileSaving answers a later read.
   */
  async forget(
    chatId: string,
    sessionId: string,
    options?: { skipCheckpoint?: boolean; waitForRecord?: boolean },
  ): Promise<void> {
    const session = this.chats.get(chatId)?.get(sessionId);
    if (!session) return;
    if (!options?.skipCheckpoint) {
      // create() records an exit one microtask after the handle reports it.
      // Snapshot after that, or a finished command is saved as "running", and
      // removing the session below would drop the write that corrects it.
      await Promise.resolve();
      const saved = this.checkpoint(session);
      if (options?.waitForRecord !== false) await saved;
      else {
        session.recordWork.finished = session;
        session.recordWork.finishedAt = Date.now();
      }
    }
    this.removeSession(session);
  }

  // ─── internals ──────────────────────────────────────────────────────────

  private pruneCompleted(chatId: string): void {
    // Retain a bounded in-memory history independently of the live-process cap.
    // Persisted records and outstanding writes retain their separate ownership.
    const completed = [...(this.chats.get(chatId)?.values() ?? [])].filter(
      (session) => session.processExitConfirmed && !session.closing,
    );
    for (const session of completed.slice(0, -MAX_CONCURRENT_PTYS_PER_CHAT)) {
      this.removeSession(session);
    }
  }

  private onData(session: InternalSession, bytes: Uint8Array): void {
    // Copy into an owned Uint8Array so callers can recycle buffers
    const chunk = new Uint8Array(bytes);
    session.receivedBytes += chunk.byteLength;
    session.receivedChunks += 1;
    session.buffer.push(chunk);
    session.lastActivityAt = Date.now();
    this.enforceRing(session);
    if (!session.closing) this.armIdleTimer(session);
    if (
      !session.closing &&
      session.executionRecord &&
      session.executionRecord.checkpointOnOutput !== false &&
      !session.recordTimer
    ) {
      session.recordTimer = setTimeout(() => {
        session.recordTimer = null;
        void this.checkpoint(session);
      }, RECORD_CHECKPOINT_INTERVAL_MS);
    }
  }

  /**
   * Keep a terminal open while the user decides about it: closing it as idle
   * would discard the very action they are about to approve. The idle period
   * starts again afterwards; the lifetime cap still applies.
   */
  async holdOpenWhile<T>(
    session: PtySession,
    wait: () => Promise<T>,
  ): Promise<T> {
    const internal = session as InternalSession;
    internal.idleHolds++;
    if (internal.idleTimer) clearTimeout(internal.idleTimer);
    try {
      return await wait();
    } finally {
      internal.idleHolds--;
      if (
        !internal.closing &&
        this.get(internal.chatId, internal.sessionId) === internal
      )
        this.armIdleTimer(internal);
    }
  }

  private armIdleTimer(session: InternalSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.idleHolds > 0) return;
    session.idleTimer = setTimeout(() => {
      void this.killAndRemove(session, "idle").catch(() => {});
    }, SESSION_IDLE_TIMEOUT_MS);
  }

  private enforceRing(session: InternalSession): void {
    // Reading advances the cursor. Only eviction removes bytes from the ring.
    let total = session.receivedBytes - session.droppedBytes;
    while (total > MAX_BUFFER_BYTES && session.buffer.length > 0) {
      const first = session.buffer[0];
      const dropCount = Math.min(first.byteLength, total - MAX_BUFFER_BYTES);
      if (dropCount === first.byteLength) session.buffer.shift();
      else session.buffer[0] = first.slice(dropCount);
      total -= dropCount;
      session.droppedBytes += dropCount;
      session.bufferTruncated = true;
      // Adjust readCursor — if bytes we had not yet shown were dropped,
      // clamp to 0 relative to the new buffer start.
      if (session.readCursor >= dropCount) {
        session.readCursor -= dropCount;
      } else {
        session.readCursor = 0;
      }
    }
  }

  private totalBufferBytes(session: PtySession): number {
    let n = 0;
    for (const chunk of session.buffer) n += chunk.byteLength;
    return n;
  }

  private sliceBuffer(
    session: PtySession,
    start: number,
    end: number,
  ): Uint8Array {
    if (end <= start) return new Uint8Array(0);
    const out = new Uint8Array(end - start);
    let outOffset = 0;
    let cursor = 0;
    for (const chunk of session.buffer) {
      const chunkStart = cursor;
      const chunkEnd = cursor + chunk.byteLength;
      if (chunkEnd <= start) {
        cursor = chunkEnd;
        continue;
      }
      if (chunkStart >= end) break;
      const sliceStart = Math.max(0, start - chunkStart);
      const sliceEnd = Math.min(chunk.byteLength, end - chunkStart);
      out.set(chunk.subarray(sliceStart, sliceEnd), outOffset);
      outOffset += sliceEnd - sliceStart;
      cursor = chunkEnd;
    }
    return out;
  }

  private async killAndRemove(
    session: InternalSession,
    reason: "close" | "closeAll" | "idle" | "lifetime",
  ): Promise<void> {
    if (session.closing) {
      // Another caller is already closing — wait for removal to finish.
      const chat = this.chats.get(session.chatId);
      if (!chat || !chat.has(session.sessionId)) return;
      // Best-effort: await the handle's exited promise (still safe).
      await Promise.race([
        session.handle.exited.catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, CLOSE_EXIT_FALLBACK_MS)),
      ]);
      return;
    }
    session.closing = true;
    if (!session.exitedNaturally) {
      if (
        !session.exitReason ||
        session.exitReason === "termination_unconfirmed"
      )
        session.exitReason =
          reason === "closeAll"
            ? "response_cleanup"
            : reason === "close"
              ? "user_cancelled"
              : `${reason}_limit`;
    }

    // Stop timers before kicking kill — avoids the timer re-entering kill.
    if (session.startRecordTimer) {
      clearTimeout(session.startRecordTimer);
      session.startRecordTimer = null;
    }
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.lifetimeTimer) {
      clearTimeout(session.lifetimeTimer);
      session.lifetimeTimer = null;
    }
    if (session.cleanupRetryTimer) {
      clearTimeout(session.cleanupRetryTimer);
      session.cleanupRetryTimer = null;
    }

    let unexpectedKillError: unknown;
    try {
      await session.handle.kill();
    } catch (err) {
      if (isExpectedAlreadyGoneCleanupError(err)) {
        console.debug(
          "[pty-session-manager] session already gone pid=" + session.pid + ":",
          err,
        );
      } else {
        console.error(
          "[pty-session-manager] kill failed pid=" + session.pid + ":",
          err,
        );
        unexpectedKillError = err;
      }
    }

    // A command session represents a still-running foreground execution. If
    // its transport could not confirm termination, keep the handle and output
    // buffer registered rather than claiming success and losing the only safe
    // way to retry cleanup. Natural exit or a later cleanup attempt can still
    // settle and remove it.
    if (unexpectedKillError && session.kind === "command") {
      await this.checkpoint(session, "termination_unconfirmed");
      session.closing = false;
      session.cleanupFailureCount += 1;
      const lifetimeRemaining =
        session.createdAt + SESSION_MAX_LIFETIME_MS - Date.now();
      const cleanupExhausted =
        session.cleanupFailureCount >= MAX_FAILED_COMMAND_CLEANUP_ATTEMPTS ||
        lifetimeRemaining <= 0;

      if (cleanupExhausted) {
        // The transport repeatedly failed to terminate a command. Drop only
        // the local bookkeeping at the bounded retry/lifetime cap so one
        // broken handle cannot permanently consume a per-chat session slot.
        this.removeSession(session);
        throw unexpectedKillError;
      }

      const retryDelayMs = Math.min(
        FAILED_COMMAND_CLEANUP_RETRY_BASE_MS *
          2 ** (session.cleanupFailureCount - 1),
        FAILED_COMMAND_CLEANUP_RETRY_MAX_MS,
      );
      session.cleanupRetryTimer = setTimeout(() => {
        void this.killAndRemove(session, "idle").catch(() => {});
      }, retryDelayMs);
      session.lifetimeTimer = setTimeout(() => {
        void this.killAndRemove(session, "lifetime").catch(() => {});
      }, lifetimeRemaining);
      throw unexpectedKillError;
    }

    await Promise.race([
      session.handle.exited.catch(() => undefined),
      new Promise<void>((resolve) =>
        setTimeout(resolve, CLOSE_EXIT_FALLBACK_MS),
      ),
    ]);
    await this.checkpoint(session);
    this.removeSession(session);
  }

  private removeSession(session: InternalSession): void {
    if (session.startRecordTimer) {
      clearTimeout(session.startRecordTimer);
      session.startRecordTimer = null;
    }
    if (session.recordTimer) clearTimeout(session.recordTimer);
    if (session.unsubscribe) {
      try {
        session.unsubscribe();
      } catch (err) {
        console.error("[pty-session-manager] unsubscribe failed:", err);
      }
      session.unsubscribe = null;
    }
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.lifetimeTimer) {
      clearTimeout(session.lifetimeTimer);
      session.lifetimeTimer = null;
    }
    if (session.cleanupRetryTimer) {
      clearTimeout(session.cleanupRetryTimer);
      session.cleanupRetryTimer = null;
    }
    const chat = this.chats.get(session.chatId);
    if (chat) {
      chat.delete(session.sessionId);
      if (chat.size === 0) this.chats.delete(session.chatId);
    }
  }
}

/** Process-wide singleton used by `run_terminal_cmd` and `chat-handler`. */
export const ptySessionManager = new PtySessionManager();
