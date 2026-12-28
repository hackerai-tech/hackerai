import type { SummarizationUsage } from "./helpers";
import {
  compactionFailureReason,
  type CompactionFailureReason,
} from "./startup-compaction";

/** The first attempt is recorded as timed out here, and the next model starts. */
// TEST ONLY, reverted before merge: 3 seconds on Preview.
export const STARTUP_PRIMARY_LIMIT_MS =
  process.env.NODE_ENV === "production" ? 3_000 : 60_000;
/**
 * One more minute: a typical second attempt (median 49 s) has answered by then,
 * and if first attempts keep finishing at the rate measured just before the
 * limit (17-25% every 5 s), about nine in ten have too.
 */
export const STARTUP_PRIMARY_HARD_STOP_MS = 120_000;

type Summary = { text: string; usage: SummarizationUsage };

export type LatePrimaryReceipt = {
  /** "canceled" means it was still running when the compaction ended. */
  outcome: "completed" | CompactionFailureReason | "canceled";
  durationMs: number;
  usage?: SummarizationUsage;
};

/**
 * One of the startup summary requests that can run at the same time. Stop
 * reaches all of them through the run's signal; `cancel` ends only this one.
 */
export class StartupSummaryAttempt {
  readonly signal: AbortSignal;
  /**
   * Whether rejected output may still be charged to the customer. False past
   * the limit, where an attempt has never been charged, and once cancelled,
   * because a provider can return usage after cancellation.
   */
  chargeable = true;
  /** Set at the limit. Resolves to a valid summary or undefined; never rejects. */
  late?: Promise<Summary | undefined>;

  private readonly controller = new AbortController();
  private readonly startedAt = Date.now();
  private timer?: ReturnType<typeof setTimeout>;
  private onLimit?: () => void;
  private settled?: LatePrimaryReceipt;

  constructor(private readonly runSignal?: AbortSignal) {
    this.signal = runSignal
      ? AbortSignal.any([runSignal, this.controller.signal])
      : this.controller.signal;
  }

  /** Call on dispatch, where the provider deadline has always started. */
  startLimit = () => {
    this.timer = setTimeout(() => {
      if (!this.runSignal?.aborted) this.onLimit?.();
    }, STARTUP_PRIMARY_LIMIT_MS);
  };

  /** Settles like `request`, or times out at the limit and leaves it running. */
  async untilLimit(request: Promise<Summary>): Promise<Summary> {
    try {
      return await new Promise<Summary>((resolve, reject) => {
        this.onLimit = () => {
          this.chargeable = false;
          this.late = this.follow(request);
          reject(
            new DOMException(
              "Startup summary passed its limit",
              "TimeoutError",
            ),
          );
        };
        request.then(resolve, reject);
      });
    } finally {
      clearTimeout(this.timer);
    }
  }

  cancel() {
    this.chargeable = false;
    this.controller.abort(
      new DOMException("Another summary was used", "AbortError"),
    );
  }

  lateReceipt(): LatePrimaryReceipt | undefined {
    if (!this.late) return undefined;
    return (
      this.settled ?? { outcome: "canceled", durationMs: this.elapsedMs() }
    );
  }

  private elapsedMs() {
    return Date.now() - this.startedAt;
  }

  private follow(request: Promise<Summary>) {
    return request.then(
      (summary) => {
        this.settled = {
          outcome: "completed",
          durationMs: this.elapsedMs(),
          usage: summary.usage,
        };
        return summary;
      },
      (error) => {
        if (!this.signal.aborted)
          this.settled = {
            outcome: compactionFailureReason(error),
            durationMs: this.elapsedMs(),
          };
        return undefined;
      },
    );
  }
}
