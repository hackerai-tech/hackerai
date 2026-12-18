import type { ModelMessage } from "ai";
import { historyDigest } from "@/lib/chat/model-history";
import { isValidTokenCount } from "@/lib/token-usage";
import type { SummarizationUsage } from "./helpers";
import {
  compactionFailureReason,
  InvalidCompactionSummaryError,
  type CompactionFailureReason,
} from "./startup-compaction";

/** Prepare only in the last stretch before the paid 480K rolling threshold. */
export const PREPARED_COMPACTION_MIN_INPUT_TOKENS = 440_000;
/** The preceding request must have been served from the warm prompt cache. */
export const PREPARED_COMPACTION_MIN_CACHE_READ_RATIO = 0.9;
/** Bound on waiting for an aborted request to return its late usage. */
export const PREPARED_COMPACTION_DRAIN_MS = 5_000;
/** Checkpoint instruction for an actual prepared Agent generation. */
export type PreparedPromptVariant = "control" | "concise";
export type PreparedCompactionOutcome =
  "adopted" | "unused" | "failed" | "stale" | "ineffective" | "cancelled";
export type PreparedSummary = { text: string; usage: SummarizationUsage };
export type PreparedCompactionReceipt = {
  outcome: PreparedCompactionOutcome;
  promptVariant?: PreparedPromptVariant;
  required: boolean;
  blockingMs: number;
  usage?: SummarizationUsage;
  preparationMs?: number;
  /** The failed request hit its provider deadline. */
  timeoutSource?: "provider";
  failureReason?: CompactionFailureReason;
  /** Only with missing_sections. */
  missingHeadingCount?: number;
};
export type GeneratePreparedSummary = (
  signal: AbortSignal,
  onDiscardedUsage: (usage: SummarizationUsage) => void,
  promptVariant?: PreparedPromptVariant,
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

const fingerprint = ({
  projection,
  ...identity
}: PreparedCompactionBoundary): Snapshot | undefined => {
  const digest = digestOf(projection);
  return digest === undefined
    ? undefined
    : Object.freeze({ ...identity, length: projection.length, digest });
};

type TakeResult =
  { summary: PreparedSummary } | { outcome: "failed" | "cancelled" };

/**
 * One run-local, single-flight preparation for one compaction cycle, started
 * immediately. Holds only a digest of the covered projection, never a second
 * copy of it; the summary is adopted only at ordinary demand after `matches`.
 * Every opportunity is reported exactly once, after its request has drained,
 * so rejected and late usage reaches only the operational receipt. A provider
 * deadline is an ordinary failure: demand falls back to the full foreground
 * compaction chain.
 */
export class PreparedRollingCompaction {
  private readonly controller = new AbortController();
  private settled: Promise<void> = Promise.resolve();
  private summary: PreparedSummary | undefined;
  private usage: SummarizationUsage | undefined;
  private failure?: {
    failureReason: CompactionFailureReason;
    missingHeadingCount?: number;
  };
  /** `generate` was invoked, so its prompt assignment was exposed. */
  private generated = false;
  private preparationMs: number | undefined;
  private finished: Promise<void> | undefined;

  private constructor(
    readonly cycle: number,
    private readonly snapshot: Snapshot,
    private readonly parentSignal: AbortSignal,
    private readonly report: (receipt: PreparedCompactionReceipt) => void,
    private readonly promptVariant?: PreparedPromptVariant,
  ) {}

  private run(generate: GeneratePreparedSummary): void {
    const { controller, parentSignal } = this;
    const onParentAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    const startedAt = Date.now();
    this.settled = (async () => {
      try {
        controller.signal.throwIfAborted();
        this.generated = true;
        const result = await generate(
          controller.signal,
          (usage) => {
            this.usage = usage;
          },
          this.promptVariant,
        );
        this.usage = result.usage;
        if (!controller.signal.aborted) this.summary = result;
      } catch (error) {
        if (!controller.signal.aborted) {
          const failureReason = compactionFailureReason(error);
          this.failure = {
            failureReason,
            ...(failureReason === "missing_sections" &&
              error instanceof InvalidCompactionSummaryError &&
              error.missingHeadingCount !== undefined && {
                missingHeadingCount: error.missingHeadingCount,
              }),
          };
        }
      } finally {
        this.preparationMs = Date.now() - startedAt;
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    })();
  }

  /**
   * Starts the single request now. Returns undefined, starting nothing, when
   * the boundary cannot be fingerprinted safely.
   */
  static start(args: {
    cycle: number;
    boundary: PreparedCompactionBoundary;
    parentSignal: AbortSignal;
    report: (receipt: PreparedCompactionReceipt) => void;
    generate: GeneratePreparedSummary;
    /** Checkpoint instruction assignment, passed to `generate`. */
    promptVariant?: PreparedPromptVariant;
  }): PreparedRollingCompaction | undefined {
    const snapshot = fingerprint(args.boundary);
    if (!snapshot) return undefined;
    const opportunity = new PreparedRollingCompaction(
      args.cycle,
      snapshot,
      args.parentSignal,
      args.report,
      args.promptVariant,
    );
    opportunity.run(args.generate);
    return opportunity;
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
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    signal.addEventListener("abort", release, { once: true });
    try {
      await Promise.race([this.settled, released]);
    } finally {
      signal.removeEventListener("abort", release);
    }
    if (this.parentSignal.aborted || signal.aborted)
      return { outcome: "cancelled" };
    if (this.summary) return { summary: this.summary };
    return { outcome: this.failure ? "failed" : "cancelled" };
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
          outcome,
          ...(this.generated &&
            this.promptVariant && { promptVariant: this.promptVariant }),
          ...(outcome === "failed" &&
            this.failure?.failureReason === "timeout" && {
              timeoutSource: "provider" as const,
            }),
          ...(outcome === "failed" && this.failure),
          required,
          blockingMs: Math.max(0, Math.round(blockingMs)),
          ...(this.usage && { usage: this.usage }),
          ...(this.preparationMs !== undefined && {
            preparationMs: this.preparationMs,
          }),
        });
      } catch {
        // Telemetry must never affect the Agent run.
      }
    })();
    return this.finished;
  }

  /** Ends an opportunity that never reached demand. */
  close(reason: "finish" | "cancel"): Promise<void> {
    return this.finish(
      reason === "cancel" || this.parentSignal.aborted
        ? "cancelled"
        : this.failure
          ? "failed"
          : "unused",
      { required: false, blockingMs: 0 },
    );
  }
}
