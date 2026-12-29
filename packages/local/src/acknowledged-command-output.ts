/** A bounded, connection-independent delivery window. Publishing is not receipt. */
export interface CommandOutputChunk {
  type: "stdout" | "stderr" | "exit" | "error";
  data?: string;
  exitCode?: number;
  message?: string;
  /** Only a background start: the detached process the exit reports. */
  pid?: number;
}

export interface AcknowledgedCommandFrame extends CommandOutputChunk {
  commandId: string;
  sequence: number;
  outputProtocol: "ack-v1";
}

/** Sender-side receipt evidence only; never command contents or execution success. */
export interface AcknowledgedCommandSettlement {
  outcome: "acknowledged" | "canceled" | "incomplete";
  reason:
    | "terminal_ack"
    | "canceled"
    | "buffer_limit"
    | "deadline_exceeded"
    | "ownership_lost"
    | "stopped";
  observedFrames: number;
  enqueuedFrames: number;
  acknowledgedFrames: number;
  publishAttempts: number;
  replayAttempts: number;
  publishFailures: number;
  resumeRequests: number;
  pendingFrames: number;
  pendingBytes: number;
  peakPendingBytes: number;
  terminalType: "exit" | "error" | null;
  terminalAcknowledged: boolean;
  durationMs: number;
  /** Ages at settlement, not command duration or proof of a stalled receiver. */
  oldestPendingAgeMs: number | null;
  lastAcknowledgementAgeMs: number | null;
  publishInFlightAgeMs: number | null;
}

const TEXT_ENCODER = new TextEncoder();
const INITIAL_REPLAY_DELAY_MS = 1_000;
const MAX_REPLAY_DELAY_MS = 10_000;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const MAX_WINDOW_FRAMES = 32;
const MAX_FRAME_BYTES = 16 * 1024;
/** A slower publish means the link is filling up; the client gives up at 5 s. */
const FAST_PUBLISH_MS = 1_000;

type PendingFrame = {
  frame: AcknowledgedCommandFrame;
  bytes: number;
  queuedAt: number;
  sentAt: number;
  nextRetryAt: number;
  attempts: number;
  backoffAttempts: number;
};

/**
 * Extra publishes that every command on one relay connection shares. Each
 * command may always have one in flight. The relay also sends each frame back
 * to this client and disconnects it when 1 MiB of unread data has queued.
 */
export class OverlappingPublishes {
  private used = 0;

  constructor(readonly limit = 16) {}

  take(): boolean {
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }

  release(): void {
    this.used--;
  }
}

/**
 * Halves long output until each piece fits one frame, keeping characters whole.
 * A process can hand over 64 KiB at once; sent as one frame, that is four relay
 * messages which must all arrive before the client's publish timeout.
 */
export function splitCommandOutput(data: string): string[] {
  // One UTF-16 unit is at most three UTF-8 bytes, so most chunks skip encoding.
  if (
    data.length * 3 <= MAX_FRAME_BYTES ||
    TEXT_ENCODER.encode(data).byteLength <= MAX_FRAME_BYTES
  )
    return [data];
  let middle = data.length >> 1;
  const code = data.charCodeAt(middle);
  if (code >= 0xdc00 && code <= 0xdfff) middle++;
  return [
    ...splitCommandOutput(data.slice(0, middle)),
    ...splitCommandOutput(data.slice(middle)),
  ];
}

export class AcknowledgedCommandOutput {
  private pending = new Map<number, PendingFrame>();
  private readonly startedAt = Date.now();
  private observedFrames = 0;
  private publishAttempts = 0;
  private replayAttempts = 0;
  private publishFailures = 0;
  private resumeRequests = 0;
  private peakPendingBytes = 0;
  private terminalType: "exit" | "error" | null = null;
  private bytes = 0;
  private nextSequence = 0;
  private highestSent = -1;
  private acknowledged = -1;
  private lastAcknowledgementAt: number | null = null;
  /** Start times of publishes the broker has not answered, oldest first. */
  private publishing = new Map<number, number>();
  /** Adapts to the link. Two lets a short command's exit follow its output. */
  private publishLimit = 2;
  private overlapAllowed = true;
  private terminalSequence: number | undefined;
  private pumping = false;
  private pumpNeeded = false;
  private resumePending = false;
  private wakePump: (() => void) | undefined;
  private publishFailed = false;
  private windowBlocked = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerWakeAt: number | null = null;
  private resolve!: () => void;
  private reject!: (error: Error) => void;
  readonly delivered: Promise<void>;
  canceled = false;

  constructor(
    private commandId: string,
    private deadline: number,
    private publish: (frame: AcknowledgedCommandFrame) => Promise<unknown>,
    private isActive: () => boolean,
    private onSettled?: (
      settlement: Readonly<AcknowledgedCommandSettlement>,
    ) => void,
    private overlapping = new OverlappingPublishes(),
  ) {
    this.delivered = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // Native callbacks may fill/expire the window before invocation returns.
    void this.delivered.catch(() => {});
    this.scheduleTimer(false);
  }

  /**
   * Whether this window can still replay output from a receiver's cursor.
   * False once closed for any reason (terminal ACK, cancellation, overflow,
   * deadline, lost ownership or stop), even while native execution continues,
   * and as soon as it is inactive or past its deadline.
   */
  get resumable(): boolean {
    if (this.closed) return false;
    // The pump closes an inactive or expired window only on its next tick;
    // read the same conditions now, without closing anything here.
    try {
      return this.isActive() && Date.now() < this.deadline;
    } catch {
      return false;
    }
  }

  append(chunk: CommandOutputChunk): void {
    if (this.closed || this.terminalSequence !== undefined) return;
    this.observedFrames++;
    if (chunk.type === "exit" || chunk.type === "error")
      this.terminalType = chunk.type;
    const bytes = TEXT_ENCODER.encode(
      chunk.data ?? chunk.message ?? "",
    ).byteLength;
    // Native pipe reads can arrive as thousands of tiny callbacks before the
    // broker replies. Combine only adjacent, never-published data so a small
    // burst doesn't consume the entire frame allowance. Sent sequence IDs and
    // their payloads stay immutable for receipt/replay deduplication.
    const tail = this.pending.get(this.nextSequence - 1);
    const canCombine =
      (chunk.type === "stdout" || chunk.type === "stderr") &&
      tail?.frame.type === chunk.type &&
      tail.attempts === 0 &&
      tail.bytes + bytes <= MAX_FRAME_BYTES;
    if (
      (!canCombine && this.pending.size >= 4096) ||
      this.bytes + bytes > 8 * 1024 * 1024
    ) {
      this.stop(
        new Error(
          "Command output recovery buffer exceeded; output completeness is unknown.",
        ),
        "buffer_limit",
      );
      return;
    }
    if (canCombine && tail) {
      tail.frame.data = (tail.frame.data ?? "") + (chunk.data ?? "");
      tail.bytes += bytes;
      this.bytes += bytes;
      this.peakPendingBytes = Math.max(this.peakPendingBytes, this.bytes);
      this.triggerPumpOnAppend();
      return;
    }
    const sequence = this.nextSequence++;
    if (chunk.type === "exit" || chunk.type === "error")
      this.terminalSequence = sequence;
    this.pending.set(sequence, {
      frame: {
        ...chunk,
        commandId: this.commandId,
        sequence,
        outputProtocol: "ack-v1",
      },
      bytes,
      queuedAt: Date.now(),
      sentAt: -Infinity,
      nextRetryAt: -Infinity,
      attempts: 0,
      backoffAttempts: 0,
    });
    this.bytes += bytes;
    this.peakPendingBytes = Math.max(this.peakPendingBytes, this.bytes);
    this.triggerPumpOnAppend();
  }

  /** Cumulative receipt; never allow a future/unpublished cursor to discard data. */
  acknowledge(sequence: number): void {
    if (this.applyAcknowledgement(sequence)) {
      this.triggerPump();
    }
  }

  /** Resume only an existing stream. This operation never invokes execution. */
  resume(sequence: number): void {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < -1 ||
      sequence > this.highestSent ||
      this.closed
    )
      return;
    // An older resume may overtake an ACK in transit. It must not fail the
    // live stream or move its cursor backwards. Process restarts require the
    // persisted execution record, not a fresh execution request.
    if (sequence < this.acknowledged) return;
    this.resumeRequests++;
    if (!this.applyAcknowledgement(sequence)) return;
    for (const entry of this.pending.values()) {
      entry.sentAt = -Infinity;
      entry.nextRetryAt = -Infinity;
      entry.backoffAttempts = 0;
    }
    this.windowBlocked = false;
    this.publishOneAtATime();
    this.triggerPump(true);
  }

  /** After a loss, a gap or a failure, finish this command the cautious way. */
  private publishOneAtATime(): void {
    this.publishLimit = 1;
    this.overlapAllowed = false;
  }

  private applyAcknowledgement(sequence: number): boolean {
    if (
      this.closed ||
      !Number.isSafeInteger(sequence) ||
      sequence < -1 ||
      sequence > this.highestSent ||
      sequence < this.acknowledged
    )
      return false;
    // Duplicate, stale and future controls must not make receipt look recent.
    if (sequence > this.acknowledged) this.lastAcknowledgementAt = Date.now();
    this.acknowledged = sequence;
    for (const [id, entry] of this.pending) {
      if (id > sequence) break;
      this.bytes -= entry.bytes;
      this.pending.delete(id);
      this.windowBlocked = false;
    }
    if (
      this.terminalSequence !== undefined &&
      sequence === this.terminalSequence
    ) {
      this.close("terminal_ack");
      this.resolve();
      return false;
    }
    return true;
  }

  cancel(): void {
    this.canceled = true;
    this.stop(new Error("Command output delivery canceled."), "canceled");
  }

  stop(
    error = new Error(
      "Command output delivery stopped; completion is unknown.",
    ),
    reason: Exclude<
      AcknowledgedCommandSettlement["reason"],
      "terminal_ack"
    > = "stopped",
  ): void {
    if (this.closed) return;
    this.close(reason);
    this.reject(error);
  }

  private close(reason: AcknowledgedCommandSettlement["reason"]): void {
    const now = Date.now();
    const age = (since: number | null | undefined) =>
      since == null ? null : Math.max(0, now - since);
    const settlement: Readonly<AcknowledgedCommandSettlement> = Object.freeze({
      outcome:
        reason === "terminal_ack"
          ? "acknowledged"
          : reason === "canceled"
            ? "canceled"
            : "incomplete",
      reason,
      observedFrames: this.observedFrames,
      enqueuedFrames: this.nextSequence,
      acknowledgedFrames: this.acknowledged + 1,
      publishAttempts: this.publishAttempts,
      replayAttempts: this.replayAttempts,
      publishFailures: this.publishFailures,
      resumeRequests: this.resumeRequests,
      pendingFrames: this.pending.size,
      pendingBytes: this.bytes,
      peakPendingBytes: this.peakPendingBytes,
      terminalType: this.terminalType,
      terminalAcknowledged: reason === "terminal_ack",
      durationMs: Math.max(0, now - this.startedAt),
      // Map order follows sequence order. Combining an unsent tail preserves
      // its original queue time; cumulative ACKs remove only the oldest prefix.
      oldestPendingAgeMs: age(this.pending.values().next().value?.queuedAt),
      lastAcknowledgementAgeMs: age(this.lastAcknowledgementAt),
      publishInFlightAgeMs: age(this.publishing.values().next().value),
    });
    this.closed = true;
    this.wakePump?.();
    this.windowBlocked = false;
    this.clearTimer();
    this.pending.clear();
    this.bytes = 0;
    // Telemetry must neither retain output nor affect delivery or rejection.
    try {
      this.onSettled?.(settlement);
    } catch {
      /* Best effort observer. */
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.timerWakeAt = null;
    }
  }

  private scheduleTimer(afterFailure: boolean): void {
    if (this.closed) {
      this.windowBlocked = false;
      this.clearTimer();
      return;
    }
    const now = Date.now();
    let wakeAt = this.deadline;
    let windowSaturatedInBackoff = false;
    if (!this.pumping) {
      let count = 0;
      let allInBackoff = true;
      for (const entry of this.pending.values()) {
        if (count >= MAX_WINDOW_FRAMES) break;
        count++;
        if (entry.nextRetryAt > now) {
          if (entry.nextRetryAt < wakeAt) wakeAt = entry.nextRetryAt;
        } else {
          allInBackoff = false;
          if (!afterFailure) {
            wakeAt = now;
            break;
          }
        }
      }
      windowSaturatedInBackoff =
        !afterFailure && count === MAX_WINDOW_FRAMES && allInBackoff;
    }
    this.windowBlocked = windowSaturatedInBackoff;
    if (this.timer !== undefined && this.timerWakeAt === wakeAt) return;
    this.clearTimer();
    const delay = Math.min(MAX_TIMEOUT_DELAY_MS, Math.max(0, wakeAt - now));
    this.timerWakeAt = wakeAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerWakeAt = null;
      this.windowBlocked = false;
      void this.pump();
    }, delay);
  }

  private triggerPumpOnAppend(): void {
    if (this.closed) return;
    if (
      !this.pumping &&
      this.windowBlocked &&
      this.timerWakeAt !== null &&
      Date.now() < this.timerWakeAt
    ) {
      if (!this.isActive()) {
        this.stop(
          new Error(
            "Command output acknowledgement deadline exceeded; completion is unknown.",
          ),
          "ownership_lost",
        );
      }
      return;
    }
    this.triggerPump();
  }

  private triggerPump(fromResume = false): void {
    if (this.closed) return;
    if (this.pumping) {
      if (fromResume) this.resumePending = true;
      else this.pumpNeeded = true;
      this.wakePump?.();
      return;
    }
    void this.pump();
  }

  /** Whether this frame may be published now, given what is in flight. */
  private canPublish(sequence: number, entry: PendingFrame): boolean {
    if (this.publishing.size === 0) return true;
    // The receiver is waiting for the oldest frame: its retry never waits.
    if (sequence === this.acknowledged + 1 && entry.attempts > 0) return true;
    // More output can still join the newest frame. Hold it while another is in
    // flight, so a chatty command does not become many messages.
    const canGrow =
      entry.attempts === 0 &&
      sequence === this.nextSequence - 1 &&
      this.terminalSequence === undefined;
    return !canGrow && this.publishing.size < this.publishLimit;
  }

  private async publishFrame(
    sequence: number,
    entry: PendingFrame,
    overlaps: boolean,
  ): Promise<void> {
    const startedAt = Date.now();
    this.highestSent = Math.max(this.highestSent, sequence);
    this.publishAttempts++;
    if (entry.attempts++ > 0) this.replayAttempts++;
    entry.backoffAttempts++;
    this.publishing.set(sequence, startedAt);
    try {
      await this.publish(entry.frame);
      const step = Date.now() - startedAt < FAST_PUBLISH_MS ? 1 : -1;
      if (this.overlapAllowed)
        this.publishLimit = Math.min(
          this.overlapping.limit + 1,
          Math.max(1, this.publishLimit + step),
        );
    } catch {
      if (!this.closed) this.publishFailures++;
      this.publishOneAtATime();
      // Back off, unless the frame was acknowledged or a resume asked for it again
      // while this publish was in flight: neither should wait for a retry.
      if (this.pending.has(sequence) && entry.backoffAttempts > 0)
        this.publishFailed = true;
    } finally {
      this.publishing.delete(sequence);
      if (overlaps) this.overlapping.release();
      const settledAt = Date.now();
      entry.sentAt = settledAt;
      if (entry.backoffAttempts > 0) {
        const delay = Math.min(
          MAX_REPLAY_DELAY_MS,
          INITIAL_REPLAY_DELAY_MS * 2 ** Math.min(entry.backoffAttempts - 1, 4),
        );
        entry.nextRetryAt = settledAt + delay;
      }
      this.pumpNeeded = true;
      this.wakePump?.();
    } // Retain on uncertain transport outcomes until receipt/deadline.
  }

  private async pump(): Promise<void> {
    if (this.closed) return;
    const active = this.isActive();
    if (!active || Date.now() >= this.deadline) {
      this.stop(
        new Error(
          "Command output acknowledgement deadline exceeded; completion is unknown.",
        ),
        active ? "deadline_exceeded" : "ownership_lost",
      );
      return;
    }
    if (this.pumping) return;
    this.pumping = true;
    this.windowBlocked = false;
    let watchdogArmed = false;
    this.publishFailed = false;
    try {
      // A sliding window bounds unacknowledged traffic. Lost ACKs and messages
      // both cause idempotent output replay; neither causes command replay.
      do {
        if (this.resumePending) this.publishFailed = false;
        this.pumpNeeded = false;
        this.resumePending = false;
        let count = 0;
        for (const [sequence, entry] of this.pending) {
          if (
            this.publishFailed ||
            this.closed ||
            !this.isActive() ||
            Date.now() >= this.deadline ||
            count++ >= MAX_WINDOW_FRAMES
          )
            break;
          if (this.publishing.has(sequence) || Date.now() < entry.nextRetryAt)
            continue;
          if (!this.canPublish(sequence, entry)) break;
          const overlaps = this.publishing.size > 0;
          if (overlaps && !this.overlapping.take()) break;
          if (!watchdogArmed) {
            watchdogArmed = true;
            // Keep the deadline watchdog armed while a publish is awaited.
            this.scheduleTimer(false);
          }
          void this.publishFrame(sequence, entry, overlaps);
        }
        // After a failure, leave the next step to the retry timer.
        if (this.publishing.size > 0 && !this.publishFailed && !this.closed) {
          await new Promise<void>((resolve) => {
            this.wakePump = resolve;
          });
          this.wakePump = undefined;
        }
      } while (
        !this.closed &&
        this.isActive() &&
        Date.now() < this.deadline &&
        (this.resumePending ||
          (!this.publishFailed &&
            (this.publishing.size > 0 || this.pumpNeeded)))
      );
    } finally {
      this.pumping = false;
      if (!this.closed) {
        const stillActive = this.isActive();
        if (!stillActive || Date.now() >= this.deadline) {
          this.stop(
            new Error(
              "Command output acknowledgement deadline exceeded; completion is unknown.",
            ),
            stillActive ? "deadline_exceeded" : "ownership_lost",
          );
        } else {
          this.scheduleTimer(this.publishFailed);
        }
      }
    }
  }
}
