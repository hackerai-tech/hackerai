import { historyDigest } from "../model-history";
import type { ModelMessage } from "ai";
import type { InRunModelCompactionResult } from "./index";

type Job = {
  route: string;
  /** Snapshot of the rolling projection the summary covers. */
  digest: string;
  cursor: number;
  controller: AbortController;
  /** Resolves null on failure, null result, or abort; never rejects. */
  outcome: Promise<InRunModelCompactionResult | null>;
  claimed: boolean;
  detachParent: () => void;
};

/**
 * Single-flight background rolling summary for one stream. `start` snapshots
 * the projected history cut and runs `generate` off the critical path; `take`
 * hands the result to the caller only if the live history still begins with
 * that cut on the same route. A finished, failed or null job stays occupied
 * until `take` or `close`, so a failing summarizer cannot be restarted every step.
 */
export class BackgroundCompaction {
  private job: Job | undefined;
  private readonly inflight = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;

  constructor(private readonly parentSignal: AbortSignal) {}

  get active(): boolean {
    return this.job !== undefined;
  }

  start(
    raw: ModelMessage[],
    route: string,
    generate: (
      signal: AbortSignal,
      snapshot: ModelMessage[],
    ) => Promise<InRunModelCompactionResult | null>,
  ): boolean {
    if (this.job || this.closing || this.parentSignal.aborted) return false;

    // Bind the exact projection without holding a second context window in memory.
    const digest = projectionDigest(raw);
    if (!digest) return false;
    const prefix = raw.slice();
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(this.parentSignal.reason);
    this.parentSignal.addEventListener("abort", onParentAbort, { once: true });

    let work: Promise<InRunModelCompactionResult | null>;
    try {
      work = Promise.resolve(generate(controller.signal, prefix));
    } catch {
      work = Promise.resolve(null);
    }
    const settled = work.then(
      (result) => (controller.signal.aborted ? null : result),
      () => null,
    );
    this.inflight.add(settled);
    void settled.then(() => this.inflight.delete(settled));

    // Abort wins even when generate ignores its signal and resolves later.
    const aborted = new Promise<null>((resolve) => {
      if (controller.signal.aborted) resolve(null);
      else
        controller.signal.addEventListener("abort", () => resolve(null), {
          once: true,
        });
    });

    this.job = {
      route,
      digest,
      cursor: prefix.length,
      controller,
      outcome: Promise.race([settled, aborted]),
      claimed: false,
      detachParent: () =>
        this.parentSignal.removeEventListener("abort", onParentAbort),
    };
    return true;
  }

  /**
   * Call only when compaction is due. Waits for the in-flight summary and
   * returns it with the projection cursor it covers, or null when the job is stale,
   * failed or aborted. Always clears the job.
   */
  async take(
    raw: ModelMessage[],
    route: string,
  ): Promise<{ result: InRunModelCompactionResult; cursor: number } | null> {
    const job = this.job;
    if (!job || job.claimed || this.closing) return null;
    job.claimed = true;
    try {
      if (
        job.route !== route ||
        raw.length < job.cursor ||
        projectionDigest(raw.slice(0, job.cursor)) !== job.digest
      ) {
        job.controller.abort();
        return null;
      }
      const result = await job.outcome;
      if (!result || job.controller.signal.aborted) return null;
      return { result, cursor: job.cursor };
    } finally {
      this.clear(job);
    }
  }

  /** Idempotently aborts the job and waits for its work and any take to settle. */
  close(): Promise<void> {
    if (!this.closing) {
      const job = this.job;
      job?.controller.abort();
      this.closing = (async () => {
        await Promise.all([...this.inflight, job?.outcome]);
        if (job) this.clear(job);
      })();
    }
    return this.closing;
  }

  private clear(job: Job): void {
    job.detachParent();
    if (this.job === job) this.job = undefined;
  }
}

function projectionDigest(messages: ModelMessage[]) {
  try {
    return historyDigest(messages);
  } catch {
    // Non-serializable input is ineligible for speculative reuse.
    return undefined;
  }
}
