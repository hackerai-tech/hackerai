import type { ModelMessage } from "ai";
import { historyDigest } from "@/lib/chat/model-history";
import { isValidTokenCount } from "@/lib/token-usage";
import type { SummarizationUsage } from "./helpers";
import { isCompactionTimeout } from "./startup-compaction";

/** Prepare only in the last stretch before the paid 480K rolling threshold. */
export const PREPARED_COMPACTION_MIN_INPUT_TOKENS = 440_000;
/** The preceding request must have been served from the warm prompt cache. */
export const PREPARED_COMPACTION_MIN_CACHE_READ_RATIO = 0.9;
/** Bound on waiting for an aborted request to return its late usage. */
export const PREPARED_COMPACTION_DRAIN_MS = 5_000;
/** Forecast lead time: roughly one prepared summary's generation time. */
export const COMPACTION_FORECAST_HORIZON_MS = 45_000;
/** Longest a predictive preparation may block demand before fallback. */
export const PREDICTIVE_COMPACTION_DEMAND_WAIT_MS = 10_000;
/** Growth across a longer pause (approval, slow tool) is not the current pace. */
const FORECAST_MAX_SAMPLE_GAP_MS = 3 * 60_000;
/** Recent growth rates retained; older steps do not describe the current pace. */
const FORECAST_MAX_RATES = 4;

export type PreparedCompactionVariant = "control" | "prepared";
/** Checkpoint instruction for an actual prepared Agent generation. */
export type PreparedPromptVariant = "control" | "concise";
export type PreparedCompactionOutcome =
  | "control"
  | "adopted"
  | "unused"
  | "failed"
  | "timeout"
  | "stale"
  | "ineffective"
  | "cancelled"
  | "skipped";
export type PreparedSummary = { text: string; usage: SummarizationUsage };
export type PreparedCompactionReceipt = {
  outcome: PreparedCompactionOutcome;
  promptVariant?: PreparedPromptVariant;
  required: boolean;
  blockingMs: number;
  usage?: SummarizationUsage;
  preparationMs?: number;
  timeoutSource?: "provider" | "demand_wait";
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

/**
 * Predicts, per compaction cycle, whether context growth reaches the
 * threshold within the forecast horizon. The pace is the lower median of the
 * recent per-step growth rates, so one large tool result cannot trigger a
 * forecast on its own. Requires two consecutive increases; a shrink, cycle
 * change or long pause restarts the series, and repeated or out-of-order
 * samples are ignored.
 */
export class CompactionForecast {
  private cycle: number | undefined;
  private samples: { tokens: number; nowMs: number }[] = [];

  observe({
    tokens,
    threshold,
    nowMs,
    cycle,
  }: {
    tokens: number;
    threshold: number;
    nowMs: number;
    cycle: number;
  }): boolean {
    if (
      !isValidTokenCount(tokens) ||
      !isValidTokenCount(threshold) ||
      threshold === 0 ||
      !Number.isFinite(nowMs)
    )
      return false;
    const last = this.samples.at(-1);
    if (
      !last ||
      cycle !== this.cycle ||
      tokens < last.tokens ||
      nowMs - last.nowMs > FORECAST_MAX_SAMPLE_GAP_MS
    ) {
      this.cycle = cycle;
      this.samples = [{ tokens, nowMs }];
      return false;
    }
    if (tokens === last.tokens || nowMs <= last.nowMs) return false;
    this.samples.push({ tokens, nowMs });
    if (this.samples.length > FORECAST_MAX_RATES + 1) this.samples.shift();
    if (tokens >= threshold || this.samples.length < 3) return false;
    const rates = this.samples
      .slice(1)
      .map(
        (sample, index) =>
          (sample.tokens - this.samples[index].tokens) /
          (sample.nowMs - this.samples[index].nowMs),
      )
      .sort((a, b) => a - b);
    const rate = rates[Math.floor((rates.length - 1) / 2)];
    return threshold - tokens <= rate * COMPACTION_FORECAST_HORIZON_MS;
  }
}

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
  | { summary: PreparedSummary }
  | { outcome: "failed" | "timeout" | "cancelled" };

/**
 * One run-local, single-flight preparation for one compaction cycle. The
 * control arm records the same opportunity without generating anything.
 * Holds only a digest of the covered projection, never a second copy of it;
 * the summary is adopted only at ordinary demand after `matches`. Every
 * opportunity is reported exactly once, after its request has drained, so
 * rejected and late usage reaches only the experiment report.
 *
 * A predictive opportunity bounds demand waiting and may be deferred: it then
 * holds nothing until `launch` fingerprints the next eligible step's boundary,
 * and is reported as skipped if it never starts.
 */
export class PreparedRollingCompaction {
  private readonly controller = new AbortController();
  private settled: Promise<void> = Promise.resolve();
  private summary: PreparedSummary | undefined;
  private usage: SummarizationUsage | undefined;
  private failure: "failed" | "timeout" | undefined;
  /** The provider request itself hit its deadline, even when reported as failed. */
  private providerTimedOut = false;
  private started = false;
  private preparationMs: number | undefined;
  private finished: Promise<void> | undefined;

  private constructor(
    readonly variant: PreparedCompactionVariant,
    readonly cycle: number,
    readonly predictive: boolean,
    private snapshot: Snapshot | undefined,
    private pendingLaunch: boolean,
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
    this.started = true;
    this.settled = (async () => {
      try {
        controller.signal.throwIfAborted();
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
          this.providerTimedOut = isCompactionTimeout(error);
          this.failure =
            this.predictive && this.providerTimedOut ? "timeout" : "failed";
        }
      } finally {
        this.preparationMs = Date.now() - startedAt;
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    })();
  }

  /**
   * Returns undefined when the boundary cannot be fingerprinted safely. A
   * deferred predictive preparation ignores `boundary` and `generate`; its
   * `launch` supplies both.
   */
  static start(args: {
    variant: PreparedCompactionVariant;
    cycle: number;
    boundary: PreparedCompactionBoundary;
    parentSignal: AbortSignal;
    report: (receipt: PreparedCompactionReceipt) => void;
    generate: GeneratePreparedSummary;
    /** Retain assignment until launch, including for deferred work. */
    promptVariant?: PreparedPromptVariant;
    /** Forecast-started: demand waits at most PREDICTIVE_COMPACTION_DEMAND_WAIT_MS. */
    predictive?: boolean;
    /** Predictive prepared arm only: start no work until `launch`. */
    defer?: boolean;
  }): PreparedRollingCompaction | undefined {
    const predictive = args.predictive === true;
    const prepared = args.variant === "prepared";
    const deferred = predictive && prepared && args.defer === true;
    const snapshot = deferred ? undefined : fingerprint(args.boundary);
    if (!deferred && !snapshot) return undefined;
    const opportunity = new PreparedRollingCompaction(
      args.variant,
      args.cycle,
      predictive,
      snapshot,
      deferred,
      args.parentSignal,
      args.report,
      args.promptVariant,
    );
    if (prepared && !deferred) opportunity.run(args.generate);
    return opportunity;
  }

  /** A predictive preparation still waiting for its `launch`. */
  get deferred(): boolean {
    return (
      this.pendingLaunch &&
      !this.finished &&
      !this.controller.signal.aborted &&
      !this.parentSignal.aborted
    );
  }

  /**
   * Starts a deferred preparation from the current boundary. Only the first
   * call while still deferred has any effect; an unfingerprintable boundary
   * leaves the opportunity unstarted.
   */
  launch(
    boundary: PreparedCompactionBoundary,
    generate: GeneratePreparedSummary,
  ): void {
    if (!this.deferred) return;
    this.pendingLaunch = false;
    this.snapshot = fingerprint(boundary);
    if (this.snapshot) this.run(generate);
  }

  /** Revalidates the covered prefix and route against the current projection. */
  matches(current: PreparedCompactionBoundary): boolean {
    const { snapshot } = this;
    if (!snapshot) return false;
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
    return projection.slice(this.snapshot?.length ?? 0);
  }

  /**
   * Waits for the single in-flight request; never starts another one. A
   * predictive wait is bounded from demand, then aborts the request.
   */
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
    let timedOut = false;
    const timer = this.predictive
      ? setTimeout(() => {
          timedOut = true;
          this.controller.abort();
        }, PREDICTIVE_COMPACTION_DEMAND_WAIT_MS)
      : undefined;
    signal.addEventListener("abort", release, { once: true });
    try {
      await Promise.race([this.settled, released]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", release);
    }
    if (this.parentSignal.aborted) return { outcome: "cancelled" };
    if (timedOut) return { outcome: "timeout" };
    if (signal.aborted) return { outcome: "cancelled" };
    if (this.summary) return { summary: this.summary };
    return { outcome: this.failure ?? "cancelled" };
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
        const reported =
          this.variant === "control"
            ? "control"
            : !this.started
              ? "skipped"
              : outcome;
        // Only predictive timeouts change foreground recovery. Immediate
        // timeouts still report a failed preparation with a provider cause.
        const timeoutSource =
          (reported === "failed" || reported === "timeout") &&
          this.providerTimedOut
            ? "provider"
            : reported === "timeout"
              ? "demand_wait"
              : undefined;
        this.report({
          outcome: reported,
          ...(this.started &&
            this.promptVariant && { promptVariant: this.promptVariant }),
          ...(timeoutSource && { timeoutSource }),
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
        : (this.failure ?? "unused"),
      { required: false, blockingMs: 0 },
    );
  }
}
