import type { ModelMessage } from "ai";
import { historyDigest } from "@/lib/chat/model-history";
import { isValidTokenCount } from "@/lib/token-usage";
import type { SummarizationUsage } from "./helpers";

/** Prepare only in the last stretch before the paid 480K rolling threshold. */
export const PREPARED_COMPACTION_MIN_INPUT_TOKENS = 440_000;
/** The preceding request must have been served from the warm prompt cache. */
export const PREPARED_COMPACTION_MIN_CACHE_READ_RATIO = 0.9;
/** Bound on waiting for an aborted request to return its late usage. */
export const PREPARED_COMPACTION_DRAIN_MS = 5_000;

export type PreparedCompactionVariant = "control" | "prepared";
export type PreparedCompactionOutcome =
  | "control"
  | "adopted"
  | "unused"
  | "failed"
  | "stale"
  | "ineffective"
  | "cancelled";
export type PreparedSummary = { text: string; usage: SummarizationUsage };
export type PreparedCompactionReceipt = {
  outcome: PreparedCompactionOutcome;
  required: boolean;
  blockingMs: number;
  usage?: SummarizationUsage;
  preparationMs?: number;
};
type GeneratePreparedSummary = (
  signal: AbortSignal,
  onDiscardedUsage: (usage: SummarizationUsage) => void,
) => Promise<PreparedSummary>;

/** Mirror both demand triggers. Only the measured provider step establishes cache reuse. */
export const isPreparedCompactionWindow = ({
  inputTokens,
  cacheReadTokens,
  thresholdTokens,
  rollingTokens = 0,
}: {
  inputTokens: unknown;
  cacheReadTokens: unknown;
  thresholdTokens: number;
  rollingTokens?: number;
}): boolean =>
  isValidTokenCount(inputTokens) &&
  isValidTokenCount(cacheReadTokens) &&
  inputTokens > 0 &&
  cacheReadTokens <= inputTokens &&
  Math.max(rollingTokens, inputTokens) >=
    PREPARED_COMPACTION_MIN_INPUT_TOKENS &&
  Math.max(rollingTokens, inputTokens) < thresholdTokens &&
  cacheReadTokens >= inputTokens * PREPARED_COMPACTION_MIN_CACHE_READ_RATIO;

/** The rolling projection a preparation covers, before per-request notes. */
export type PreparedCompactionBoundary = {
  route: string;
  /** Identity of the rolling checkpoint the projection was built from. */
  checkpoint: unknown;
  historyEnabled: boolean;
  projection: ModelMessage[];
};

type Snapshot = Omit<PreparedCompactionBoundary, "projection"> & {
  length: number;
  digest: string;
};

const digestOf = (messages: ModelMessage[]): string | undefined => {
  try {
    return historyDigest(messages);
  } catch {
    return undefined;
  }
};

type TakeResult =
  { summary: PreparedSummary } | { outcome: "failed" | "cancelled" };

/**
 * One run-local, single-flight preparation for one compaction cycle. The
 * control arm records the same opportunity without generating anything.
 * Holds only a digest of the covered projection, never a second copy of it;
 * the summary is adopted only at ordinary demand after `matches`. Every
 * opportunity is reported exactly once, after its request has drained, so
 * rejected and late usage reaches only the experiment report.
 */
export class PreparedRollingCompaction {
  private readonly controller = new AbortController();
  private readonly settled: Promise<void>;
  private summary: PreparedSummary | undefined;
  private usage: SummarizationUsage | undefined;
  private failed = false;
  private readonly startedAt = Date.now();
  private preparationMs: number | undefined;
  private finished: Promise<void> | undefined;

  private constructor(
    readonly variant: PreparedCompactionVariant,
    readonly cycle: number,
    private readonly snapshot: Snapshot,
    private readonly parentSignal: AbortSignal,
    private readonly report: (receipt: PreparedCompactionReceipt) => void,
    generate: GeneratePreparedSummary | undefined,
  ) {
    if (!generate) {
      this.settled = Promise.resolve();
      return;
    }
    const onParentAbort = () => this.controller.abort(parentSignal.reason);
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    this.settled = (async () => {
      try {
        this.controller.signal.throwIfAborted();
        const result = await generate(this.controller.signal, (usage) => {
          this.usage = usage;
        });
        this.usage = result.usage;
        if (!this.controller.signal.aborted) this.summary = result;
      } catch {
        if (!this.controller.signal.aborted) this.failed = true;
      } finally {
        this.preparationMs = Date.now() - this.startedAt;
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    })();
  }

  /** Returns undefined when the boundary cannot be fingerprinted safely. */
  static start(args: {
    variant: PreparedCompactionVariant;
    cycle: number;
    boundary: PreparedCompactionBoundary;
    parentSignal: AbortSignal;
    report: (receipt: PreparedCompactionReceipt) => void;
    generate: GeneratePreparedSummary;
  }): PreparedRollingCompaction | undefined {
    const { projection, ...identity } = args.boundary;
    const digest = digestOf(projection);
    if (!digest) return undefined;
    return new PreparedRollingCompaction(
      args.variant,
      args.cycle,
      Object.freeze({ ...identity, length: projection.length, digest }),
      args.parentSignal,
      args.report,
      args.variant === "prepared" ? args.generate : undefined,
    );
  }

  /** Revalidates the covered prefix and route against the current projection. */
  matches(current: PreparedCompactionBoundary): boolean {
    const { snapshot } = this;
    return (
      current.route === snapshot.route &&
      current.checkpoint === snapshot.checkpoint &&
      current.historyEnabled === snapshot.historyEnabled &&
      current.projection.length >= snapshot.length &&
      digestOf(current.projection.slice(0, snapshot.length)) === snapshot.digest
    );
  }

  /** Messages appended to the projection after the covered boundary. */
  newMessages(projection: ModelMessage[]): ModelMessage[] {
    return projection.slice(this.snapshot.length);
  }

  /** Waits for the single in-flight request; never starts another one. */
  async take(): Promise<TakeResult> {
    // Stop must release the foreground even if the transport takes longer to
    // settle. finish() owns the bounded wait for a late cost receipt.
    const signal = this.controller.signal;
    if (this.parentSignal.aborted || signal.aborted)
      return { outcome: "cancelled" };
    let release!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      release = resolve;
    });
    signal.addEventListener("abort", release, { once: true });
    try {
      await Promise.race([this.settled, cancelled]);
    } finally {
      signal.removeEventListener("abort", release);
    }
    if (this.parentSignal.aborted || signal.aborted)
      return { outcome: "cancelled" };
    if (this.summary) return { summary: this.summary };
    return {
      outcome:
        this.parentSignal.aborted || !this.failed ? "cancelled" : "failed",
    };
  }

  /** Stops an unneeded request before foreground work starts. */
  abort(): void {
    if (!this.summary) this.controller.abort();
  }

  /** Aborts, drains and reports once. Never rejects. */
  finish(
    outcome: PreparedCompactionOutcome,
    { required, blockingMs }: { required: boolean; blockingMs: number },
  ): Promise<void> {
    if (this.finished) return this.finished;
    if (outcome !== "adopted") this.controller.abort();
    this.finished = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PREPARED_COMPACTION_DRAIN_MS);
        }),
      ]);
      clearTimeout(timer);
      try {
        this.report({
          outcome: this.variant === "control" ? "control" : outcome,
          required,
          blockingMs: Math.max(0, Math.round(blockingMs)),
          ...(this.usage && { usage: this.usage }),
          ...(this.variant === "prepared" &&
            this.preparationMs !== undefined && {
              preparationMs: this.preparationMs,
            }),
        });
      } catch {
        // Experiment reporting must never affect the Agent run.
      }
    })();
    return this.finished;
  }

  /** Ends an opportunity that never reached demand. */
  close(reason: "finish" | "cancel"): Promise<void> {
    return this.finish(
      reason === "cancel" || this.parentSignal.aborted
        ? "cancelled"
        : this.failed
          ? "failed"
          : "unused",
      { required: false, blockingMs: 0 },
    );
  }
}
