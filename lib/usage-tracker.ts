import { logUsageRecord, type UsageLogPersistence } from "@/lib/db/actions";
import { servingProviderCostProperties } from "@/lib/analytics/serving-cost";
import {
  getProviderUsageRawModelCost,
  isPositiveFiniteNumber,
} from "@/lib/provider-usage-cost";
import { calculateRawModelUsageCostDollars } from "@/lib/rate-limit";
import {
  usesCanonicalTokenBilling,
  type UsageRateCard,
} from "@/lib/rate-limit/usage-pricing";
import type { ModelBillingRateCap } from "@/lib/chat/paid-deepseek-recovery";
import { isValidTokenCount } from "@/lib/token-usage";
import type { UsageDeductionFailureReason } from "@/lib/rate-limit";
import type { ChatApiEndpoint } from "@/lib/api/agent-endpoints";
import type { ChatMode, RateLimitInfo, SubscriptionTier } from "@/types";
import { isSelectedModel } from "@/types/chat";
import type {
  ObservedModelFallback,
  UsageModelSelection,
} from "@/convex/lib/usageModelSelection";
import { v4 as uuidv4 } from "uuid";

/**
 * Ledger selection for a new write. Absent override means Auto; an
 * unrecognized override is omitted rather than guessed.
 */
export const createUsageModelSelection = ({
  selectedModelOverride,
  initialModel,
  fallbackModel,
}: {
  selectedModelOverride?: string | null;
  initialModel: string;
  fallbackModel?: string;
}): UsageModelSelection | undefined => {
  const selected = selectedModelOverride ?? "auto";
  if (!isSelectedModel(selected) || !initialModel) return undefined;
  return {
    selected,
    initial_model: initialModel,
    ...(fallbackModel && { fallback_model: fallbackModel }),
  };
};

interface StepUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  inputTokenDetails?: {
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  raw?: {
    cost?: number;
    is_byok?: boolean;
    cost_details?: {
      upstream_inference_cost?: number;
      upstreamInferenceCost?: number;
    };
    costDetails?: {
      upstream_inference_cost?: number;
      upstreamInferenceCost?: number;
    };
  };
}

/** Costs may be fractional, and an explicit zero is a known measurement. */
const isNonNegativeCost = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

type TokenReceipt = {
  inputReported: boolean;
  cacheReadReported: boolean;
  cacheTelemetryReported: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

/**
 * Normalizes one provider usage receipt before it reaches counters, model step
 * records or measurement. Malformed fields are ignored independently rather
 * than coerced, so they cannot reduce or poison accumulated usage. Cache reads
 * and writes are subsets of input: each counts only when it is bounded by this
 * receipt's reported input, otherwise the input is priced uncached.
 */
const normalizeTokenReceipt = (usage: {
  inputTokens?: unknown;
  inputTokensReported?: boolean;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
}): TokenReceipt => {
  const reportedInput =
    isValidTokenCount(usage.inputTokens) && usage.inputTokensReported !== false
      ? usage.inputTokens
      : undefined;
  const cacheSubset = (value: unknown): number | undefined =>
    reportedInput !== undefined &&
    isValidTokenCount(value) &&
    value <= reportedInput
      ? value
      : undefined;
  const cacheReadTokens = cacheSubset(usage.cacheReadTokens);
  const cacheWriteTokens = cacheSubset(usage.cacheWriteTokens);
  return {
    inputReported: reportedInput !== undefined,
    cacheReadReported: cacheReadTokens !== undefined,
    cacheTelemetryReported:
      cacheReadTokens !== undefined || cacheWriteTokens !== undefined,
    inputTokens: isValidTokenCount(usage.inputTokens) ? usage.inputTokens : 0,
    outputTokens: isValidTokenCount(usage.outputTokens)
      ? usage.outputTokens
      : 0,
    cacheReadTokens: cacheReadTokens ?? 0,
    cacheWriteTokens: cacheWriteTokens ?? 0,
  };
};

type ModelStepCost = {
  measurementCost?: number;
  inputReported: boolean;
  cacheReadReported: boolean;
  rawCost: number;
  reportedCost?: number;
  reportedIsByok?: boolean;
  authoritativeCost?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Model steps only: the total added to totalTokens, which may differ from input + output. */
  totalTokens?: number;
  modelName?: string;
};

export type UsageBillingType = "included" | "extra" | "mixed";
export type UsageCostSource =
  "provider" | "hybrid" | "token_estimate" | "raw_token_estimate";

export interface UsageBillingBreakdown {
  includedPointsDeducted: number;
  extraUsagePointsDeducted: number;
  uncoveredPoints?: number;
  usageDeductionFailed?: boolean;
  usageDeductionFailureReason?: UsageDeductionFailureReason;
  usageDeductionOutcomeUnknown?: boolean;
}

interface ResolvedUsageBillingBreakdown extends UsageBillingBreakdown {
  includedPointsDeducted: number;
  extraUsagePointsDeducted: number;
  uncoveredPoints: number;
  usageDeductionFailed: boolean;
  usageDeductionFailureReason?: UsageDeductionFailureReason;
}

export interface UsageCostRecord {
  model: string;
  type: UsageBillingType;
  includedCostDollars: number;
  extraUsageCostDollars: number;
  uncoveredCostDollars: number;
  includedPointsDeducted: number;
  extraUsagePointsDeducted: number;
  uncoveredPoints: number;
  usageDeductionFailed: boolean;
  usageDeductionFailureReason?: UsageDeductionFailureReason;
  usageDeductionOutcomeUnknown?: boolean;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Actual incurred serving cost (observed provider + non-model COGS). */
  costDollars: number;
  modelCostDollars: number;
  nonModelCostDollars: number;
  /** Customer-billed cost base before tier multipliers (canonical rate card when applicable). */
  billedCostDollars?: number;
  billedModelCostDollars?: number;
  costSource: UsageCostSource;
}

/**
 * Tracks accumulated token usage across stream steps and handles logging.
 * Shared between chat-handler.ts and agent-task.ts to avoid duplication.
 */
export class UsageTracker {
  /** Correlates this run's usage record with downstream settlement logs. */
  readonly usageSettlementId = uuidv4();
  inputTokens = 0;
  outputTokens = 0;
  totalTokens = 0;
  cacheReadTokens = 0;
  cacheWriteTokens = 0;
  providerCost = 0;
  /**
   * Provider cost for the streamed model leg only. Summarization is tracked
   * separately because it survives prepareModelRetry() during a fallback retry.
   */
  modelProviderCost = 0;
  private modelStepCosts: ModelStepCost[] = [];
  private summarizationStepCosts: ModelStepCost[] = [];
  // Measurement only: retries may replace billable usage, but incurred model work
  // must not disappear from experiment cost. Never include this in deductions.
  private discardedModelSteps: ModelStepCost[] = [];
  private modelCallsStarted = 0;
  private retryResets = 0;
  /** First model step of the current leg, set by beginModelLeg(). */
  private modelLegStartStep?: number;
  /** Billing only: measurement and provider cost keep the actual spend. */
  private modelBillingRateCap?: ModelBillingRateCap;
  /** Billing only, like the cap above. */
  private rateCard: UsageRateCard = "standard";

  // Jina Reader requests actually sent by this run's own tools. Measurement
  // only: no rate is known, so these never enter cost or deductions, and model
  // retries do not reset them because the provider work already happened.
  private readerProviderCalls = 0;
  private readerUnreportedCalls = 0;
  private readerReportedTokens = 0;

  recordModelCall(): void {
    this.modelCallsStarted++;
  }

  recordReaderUsage({ usageTokens }: { usageTokens: number | undefined }) {
    this.readerProviderCalls++;
    if (
      typeof usageTokens === "number" &&
      Number.isSafeInteger(usageTokens) &&
      usageTokens >= 0
    ) {
      this.readerReportedTokens += usageTokens;
    } else {
      this.readerUnreportedCalls++;
    }
  }

  get hasReaderMeasurement(): boolean {
    return this.readerProviderCalls > 0;
  }

  /** Costs from sandbox sessions and tool usage (always accurate, even on non-clean streams) */
  nonModelCost = 0;
  /**
   * Parallel chat-title generation cost already included in nonModelCost.
   * Excluded from `hasUsage` so a new chat canceled or failed before any
   * model/tool work still refunds preflight and releases its rescue lease.
   */
  titleGenerationCostDollars = 0;
  /**
   * Trigger.dev compute already included in nonModelCost. Measurement replaces
   * this settlement snapshot with a later one instead of adding both.
   */
  triggerRunCostDollars = 0;

  /**
   * Adds parallel title-generation cost to billable non-model cost without
   * marking an otherwise empty run as having observed billable work.
   */
  addTitleGenerationCost(costDollars: number): void {
    if (!isPositiveFiniteNumber(costDollars)) return;
    this.providerCost += costDollars;
    this.nonModelCost += costDollars;
    this.titleGenerationCostDollars += costDollars;
  }

  /** Adds Trigger compute to billable non-model cost; billing is unchanged. */
  addTriggerRunCost(costDollars: number): void {
    if (!isPositiveFiniteNumber(costDollars)) return;
    this.providerCost += costDollars;
    this.nonModelCost += costDollars;
    this.triggerRunCostDollars += costDollars;
  }
  lastStepInputTokens = 0;
  /** Input tokens from summarization requests, preserved across model fallback. */
  summarizationInputTokens = 0;
  /** Output tokens from summarization (not from assistant responses) */
  summarizationOutputTokens = 0;
  /** Cache tokens from summarization requests, preserved across model fallback. */
  summarizationCacheReadTokens = 0;
  summarizationCacheWriteTokens = 0;
  private modelCacheTelemetryObserved = false;
  private summarizationCacheTelemetryObserved = false;

  /**
   * Prepare accounting before a fallback retry. Loop recovery retains recorded
   * work: user-influenced repetition must not refund earlier model output.
   * preserveIncurredUsage retains a leg the provider completed and charged,
   * such as one that spent its output allowance without durable output.
   * Ordinary provider failures discard the failed model leg's usage.
   * Keeps nonModelCost (sandbox/tool spend already incurred) and all
   * summarization usage, so the final deduction only replaces the streamed
   * model leg with the fallback model.
   */
  prepareModelRetry({
    isLoopRecovery = false,
    preserveIncurredUsage = false,
  }: { isLoopRecovery?: boolean; preserveIncurredUsage?: boolean } = {}) {
    if (isLoopRecovery || preserveIncurredUsage) return;

    this.modelLegStartStep = undefined;
    this.discardedModelSteps.push(...this.modelStepCosts);
    this.retryResets++;
    this.providerCost -= this.modelProviderCost;
    this.modelProviderCost = 0;
    this.inputTokens = this.summarizationInputTokens;
    this.outputTokens = this.summarizationOutputTokens;
    this.totalTokens = this.inputTokens + this.outputTokens;
    this.lastStepInputTokens = 0;
    this.cacheReadTokens = this.summarizationCacheReadTokens;
    this.cacheWriteTokens = this.summarizationCacheWriteTokens;
    this.modelCacheTelemetryObserved = false;
    this.modelStepCosts = [];
  }

  /**
   * Bills each model step served by a capped model at no more than the same
   * tokens at the cap's rates. Summarization and non-model costs are unchanged.
   */
  setModelBillingRateCap(cap: ModelBillingRateCap | undefined): void {
    this.modelBillingRateCap = cap;
  }

  /** Selects the rates that price billed usage. Measured cost is unchanged. */
  setRateCard(rateCard: UsageRateCard): void {
    this.rateCard = rateCard;
  }

  /** Starts a model leg whose usage discardModelLeg() can remove on its own. */
  beginModelLeg(): void {
    this.modelLegStartStep = this.modelStepCosts.length;
  }

  /**
   * Discards only the current model leg's usage: the steps recorded since
   * beginModelLeg(). Earlier legs, summarization and non-model costs stay
   * billed. Without a started leg, every model step is discarded.
   */
  discardModelLeg(): void {
    const discarded = this.modelStepCosts.splice(this.modelLegStartStep ?? 0);
    this.modelLegStartStep = undefined;
    this.discardedModelSteps.push(...discarded);
    this.retryResets++;
    for (const step of discarded) {
      const cost = step.authoritativeCost ?? step.rawCost;
      if (isPositiveFiniteNumber(cost)) {
        this.providerCost -= cost;
        this.modelProviderCost -= cost;
      }
      this.inputTokens -= step.inputTokens;
      this.outputTokens -= step.outputTokens;
      this.cacheReadTokens -= step.cacheReadTokens;
      this.cacheWriteTokens -= step.cacheWriteTokens;
      this.totalTokens -=
        step.totalTokens ?? step.inputTokens + step.outputTokens;
    }
    this.lastStepInputTokens = 0;
  }

  accumulateStep(usage: StepUsage, modelName?: string): number {
    const receipt = normalizeTokenReceipt({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens,
      cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens,
    });
    if (receipt.cacheTelemetryReported) {
      this.modelCacheTelemetryObserved = true;
    }
    const stepTotalTokens = isValidTokenCount(usage.totalTokens)
      ? usage.totalTokens
      : receipt.inputTokens + receipt.outputTokens;
    this.inputTokens += receipt.inputTokens;
    this.outputTokens += receipt.outputTokens;
    this.totalTokens += stepTotalTokens;
    this.lastStepInputTokens = receipt.inputTokens;
    this.cacheReadTokens += receipt.cacheReadTokens;
    this.cacheWriteTokens += receipt.cacheWriteTokens;
    const stepCost = getProviderUsageRawModelCost(usage.raw);
    const rawCost = isPositiveFiniteNumber(stepCost) ? stepCost : 0;
    const reportedCost = isPositiveFiniteNumber(usage.raw?.cost)
      ? usage.raw.cost
      : undefined;
    const stepCostIndex =
      this.modelStepCosts.push({
        measurementCost: isPositiveFiniteNumber(stepCost)
          ? stepCost
          : [
              usage.raw?.cost_details?.upstream_inference_cost,
              usage.raw?.cost_details?.upstreamInferenceCost,
              usage.raw?.costDetails?.upstream_inference_cost,
              usage.raw?.costDetails?.upstreamInferenceCost,
              usage.raw?.cost,
            ].find(isNonNegativeCost),
        inputReported: receipt.inputReported,
        cacheReadReported: receipt.cacheReadReported,
        rawCost,
        reportedCost,
        reportedIsByok: usage.raw?.is_byok,
        inputTokens: receipt.inputTokens,
        outputTokens: receipt.outputTokens,
        cacheReadTokens: receipt.cacheReadTokens,
        cacheWriteTokens: receipt.cacheWriteTokens,
        totalTokens: stepTotalTokens,
        modelName,
      }) - 1;
    if (isPositiveFiniteNumber(stepCost)) {
      this.providerCost += stepCost;
      this.modelProviderCost += stepCost;
    }
    return stepCostIndex;
  }

  accumulateSummarization(usage: {
    inputTokens: number;
    inputTokensReported?: boolean;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cost?: number;
    model?: string;
  }): void {
    const receipt = normalizeTokenReceipt(usage);
    if (receipt.cacheTelemetryReported) {
      this.summarizationCacheTelemetryObserved = true;
    }
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } =
      receipt;
    const rawCost = isPositiveFiniteNumber(usage.cost) ? usage.cost : 0;

    this.inputTokens += inputTokens;
    this.summarizationInputTokens += inputTokens;
    this.outputTokens += outputTokens;
    this.summarizationOutputTokens += outputTokens;
    this.totalTokens += inputTokens + outputTokens;
    this.cacheReadTokens += cacheReadTokens;
    this.summarizationCacheReadTokens += cacheReadTokens;
    this.cacheWriteTokens += cacheWriteTokens;
    this.summarizationCacheWriteTokens += cacheWriteTokens;
    this.summarizationStepCosts.push({
      measurementCost: isNonNegativeCost(usage.cost) ? usage.cost : undefined,
      inputReported: receipt.inputReported,
      cacheReadReported: receipt.cacheReadReported,
      rawCost,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      modelName: usage.model,
    });
    if (rawCost > 0) {
      // Summarization survives prepareModelRetry(), so do not include it in
      // modelProviderCost (the amount removed for a streamed-model retry).
      this.providerCost += rawCost;
    }
  }

  setAuthoritativeModelCostForStep(
    stepCostIndex: number | undefined,
    costDollars: number | undefined,
    openRouter?: { isByok?: boolean; chargedCost?: number },
  ) {
    if (stepCostIndex === undefined) {
      return;
    }

    const stepCost = this.modelStepCosts[stepCostIndex];
    if (!stepCost) return;
    const resolvedCost =
      openRouter && isPositiveFiniteNumber(costDollars)
        ? getProviderUsageRawModelCost(
            {
              cost: stepCost.reportedCost ?? openRouter.chargedCost,
              is_byok: stepCost.reportedIsByok,
              cost_details: { upstream_inference_cost: costDollars },
            },
            openRouter.isByok,
          )
        : costDollars;
    if (isNonNegativeCost(resolvedCost)) {
      stepCost.measurementCost = resolvedCost;
    }
    if (!isPositiveFiniteNumber(resolvedCost)) return;

    const previousCost = stepCost.authoritativeCost ?? stepCost.rawCost;
    stepCost.authoritativeCost = resolvedCost;
    this.providerCost += resolvedCost - previousCost;
    this.modelProviderCost += resolvedCost - previousCost;
  }

  private get allModelSteps(): ModelStepCost[] {
    return [...this.modelStepCosts, ...this.summarizationStepCosts];
  }

  get hasAuthoritativeModelCost(): boolean {
    const modelSteps = this.allModelSteps;
    return (
      modelSteps.length > 0 &&
      modelSteps.every((stepCost) =>
        isPositiveFiniteNumber(stepCost.authoritativeCost ?? stepCost.rawCost),
      )
    );
  }

  get hasAnyAuthoritativeModelCost(): boolean {
    return this.allModelSteps.some((stepCost) =>
      isPositiveFiniteNumber(stepCost.authoritativeCost ?? stepCost.rawCost),
    );
  }

  /** Output tokens from the streamed response only (excludes summarization) */
  get streamOutputTokens(): number {
    return this.outputTokens - this.summarizationOutputTokens;
  }

  /** Whether any cache token data was reported by the provider */
  get hasCacheData(): boolean {
    return (
      this.modelCacheTelemetryObserved ||
      this.summarizationCacheTelemetryObserved
    );
  }

  /** Cache hit rate: proportion of all input tokens served from cache (0–1). */
  get cacheHitRate(): number | null {
    if (!this.hasCacheData || this.inputTokens <= 0) return null;
    return Math.min(1, Math.max(0, this.cacheReadTokens / this.inputTokens));
  }

  /** Isolate cancellation from late model callbacks while retaining the settlement ID. */
  snapshotForSettlement(): UsageTracker {
    return Object.assign(
      Object.create(UsageTracker.prototype),
      structuredClone(this),
    );
  }

  get hasUsage(): boolean {
    return (
      this.inputTokens > 0 ||
      this.outputTokens > 0 ||
      this.providerCost - this.titleGenerationCostDollars > 1e-12
    );
  }

  /**
   * Measurement only: true when a model call started, a model record (including
   * a discarded retry), non-model cost or Reader usage was observed.
   * Never decide billing here.
   */
  get hasIncurredMeasurement(): boolean {
    return (
      this.modelCallsStarted > 0 ||
      this.discardedModelSteps.length > 0 ||
      this.modelStepCosts.length > 0 ||
      this.summarizationStepCosts.length > 0 ||
      this.nonModelCost > 0 ||
      this.hasReaderMeasurement
    );
  }

  private stepMeasurementCost(
    step: ModelStepCost,
    fallbackModel: string,
  ): number {
    const reported = step.measurementCost;
    return reported !== undefined
      ? reported
      : calculateRawModelUsageCostDollars({
          inputTokens: step.inputTokens,
          outputTokens: step.outputTokens,
          cacheReadTokens: step.cacheReadTokens,
          cacheWriteTokens: step.cacheWriteTokens,
          modelName: step.modelName ?? fallbackModel,
        });
  }

  /** Observed costs, not billing. Missing/failed unreported calls are not zero. */
  measurementProperties(fallbackModel: string) {
    const modelSteps = [...this.discardedModelSteps, ...this.modelStepCosts];
    const steps = [...modelSteps, ...this.summarizationStepCosts];
    const sumCost = (values: ModelStepCost[]) =>
      values.reduce(
        (sum, step) => sum + this.stepMeasurementCost(step, fallbackModel),
        0,
      );
    const covered = steps.filter(
      (step) => step.inputReported && step.cacheReadReported,
    );
    const stepCosts = steps.map((step) => ({
      modelName: step.modelName ?? fallbackModel,
      costDollars: this.stepMeasurementCost(step, fallbackModel),
    }));
    const observedModelCost = stepCosts.reduce(
      (sum, step) => sum + step.costDollars,
      0,
    );
    return {
      usage_measurement_version: 2,
      usage_model_calls_started: this.modelCallsStarted,
      usage_model_records: modelSteps.length,
      usage_summary_records: this.summarizationStepCosts.length,
      usage_retry_resets: this.retryResets,
      usage_input_reported_records: steps.filter((step) => step.inputReported)
        .length,
      usage_cache_read_reported_records: covered.length,
      usage_provider_cost_records: steps.filter(
        (step) => step.measurementCost !== undefined,
      ).length,
      // Missing input usage without a provider cost leaves unknown spend,
      // even if output tokens permit a partial estimate.
      usage_unreported_model_records: steps.filter(
        (step) => !step.inputReported && step.measurementCost === undefined,
      ).length,
      usage_token_estimated_model_records: steps.filter(
        (step) => step.measurementCost === undefined,
      ).length,
      usage_observed_model_cost_dollars: observedModelCost,
      usage_discarded_retry_cost_dollars: sumCost(this.discardedModelSteps),
      usage_summary_cost_dollars: sumCost(this.summarizationStepCosts),
      ...servingProviderCostProperties(stepCosts),
      // Includes tool/auxiliary-vision costs plus any sandbox and Trigger run
      // costs already added at settlement. Do not add their separate fields
      // again. Missing unreported calls still remain unknown.
      usage_observed_non_model_cost_dollars: this.nonModelCost,
      usage_trigger_run_cost_dollars: this.triggerRunCostDollars,
      // Incurred, not billable: includes discarded retries and estimated steps.
      // A lower bound while any record or started call remains unreported.
      usage_known_incurred_cost_dollars: observedModelCost + this.nonModelCost,
      usage_observed_input_tokens: steps.reduce(
        (sum, step) => sum + step.inputTokens,
        0,
      ),
      usage_observed_cache_read_tokens: steps.reduce(
        (sum, step) => sum + step.cacheReadTokens,
        0,
      ),
      usage_cache_covered_input_tokens: covered.reduce(
        (sum, step) => sum + step.inputTokens,
        0,
      ),
      usage_cache_covered_read_tokens: covered.reduce(
        (sum, step) => sum + step.cacheReadTokens,
        0,
      ),
      usage_reader_provider_calls: this.readerProviderCalls,
      usage_reader_reported_tokens: this.readerReportedTokens,
      usage_reader_unreported_calls: this.readerUnreportedCalls,
    };
  }

  computeModelCostDollars(
    selectedModel: string,
    accountingModel?: string,
  ): number {
    const modelSteps = this.allModelSteps;
    if (modelSteps.length === 0) {
      return calculateRawModelUsageCostDollars({
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        cacheReadTokens: this.cacheReadTokens,
        cacheWriteTokens: this.cacheWriteTokens,
        modelName: accountingModel ?? selectedModel,
        rateCard: this.rateCard,
      });
    }

    const cap = this.modelBillingRateCap;
    const tokenCost = (stepCost: ModelStepCost, modelName: string) =>
      calculateRawModelUsageCostDollars({
        inputTokens: stepCost.inputTokens,
        outputTokens: stepCost.outputTokens,
        cacheReadTokens: stepCost.cacheReadTokens,
        cacheWriteTokens: stepCost.cacheWriteTokens,
        modelName,
        rateCard: this.rateCard,
      });
    const cappedModelSteps = new Set(this.modelStepCosts);
    return modelSteps.reduce((totalCost, stepCost) => {
      const stepModel = stepCost.modelName ?? accountingModel ?? selectedModel;
      const authoritativeCost = stepCost.authoritativeCost ?? stepCost.rawCost;
      const hasBillableTokens =
        stepCost.inputReported &&
        (stepCost.inputTokens > 0 || stepCost.outputTokens > 0);
      const cost =
        usesCanonicalTokenBilling(stepModel) && hasBillableTokens
          ? tokenCost(stepCost, stepModel)
          : isPositiveFiniteNumber(authoritativeCost)
            ? authoritativeCost
            : tokenCost(stepCost, stepModel);
      return (
        totalCost +
        (cap && cappedModelSteps.has(stepCost) && cap.appliesTo.has(stepModel)
          ? Math.min(cost, tokenCost(stepCost, cap.rateModel))
          : cost)
      );
    }, 0);
  }

  computeCostDollars(selectedModel: string, accountingModel?: string): number {
    return (
      this.computeModelCostDollars(selectedModel, accountingModel) +
      this.nonModelCost
    );
  }

  /**
   * Actual incurred model serving cost for non-discarded steps (provider
   * invoices where reported, token estimates otherwise). Unlike
   * `computeModelCostDollars`, this never substitutes canonical customer-billed
   * rates or billing caps, so unit economics and cost telemetry track real COGS.
   */
  computeObservedModelCostDollars(
    selectedModel: string,
    accountingModel?: string,
  ): number {
    const modelSteps = this.allModelSteps;
    const fallbackModel = accountingModel ?? selectedModel;
    if (modelSteps.length === 0) {
      return calculateRawModelUsageCostDollars({
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        cacheReadTokens: this.cacheReadTokens,
        cacheWriteTokens: this.cacheWriteTokens,
        modelName: fallbackModel,
      });
    }
    return modelSteps.reduce(
      (totalCost, stepCost) =>
        totalCost + this.stepMeasurementCost(stepCost, fallbackModel),
      0,
    );
  }

  computeObservedCostDollars(
    selectedModel: string,
    accountingModel?: string,
  ): number {
    return (
      this.computeObservedModelCostDollars(selectedModel, accountingModel) +
      this.nonModelCost
    );
  }

  getBillingBreakdown(
    rateLimitInfo: RateLimitInfo,
    billingBreakdown?: UsageBillingBreakdown,
  ): ResolvedUsageBillingBreakdown {
    return {
      includedPointsDeducted: Math.max(
        0,
        billingBreakdown?.includedPointsDeducted ??
          rateLimitInfo.pointsDeducted ??
          0,
      ),
      extraUsagePointsDeducted: Math.max(
        0,
        billingBreakdown?.extraUsagePointsDeducted ??
          rateLimitInfo.extraUsagePointsDeducted ??
          0,
      ),
      uncoveredPoints: Math.max(0, billingBreakdown?.uncoveredPoints ?? 0),
      usageDeductionFailed:
        billingBreakdown?.usageDeductionFailed === true ||
        billingBreakdown?.usageDeductionOutcomeUnknown === true ||
        (billingBreakdown?.uncoveredPoints ?? 0) > 0,
      usageDeductionFailureReason:
        billingBreakdown?.usageDeductionFailureReason,
      ...(billingBreakdown?.usageDeductionOutcomeUnknown && {
        usageDeductionOutcomeUnknown: true,
      }),
    };
  }

  resolveUsageType(
    rateLimitInfo: RateLimitInfo,
    billingBreakdown?: UsageBillingBreakdown,
  ): UsageBillingType {
    const {
      includedPointsDeducted,
      extraUsagePointsDeducted,
      uncoveredPoints,
    } = this.getBillingBreakdown(rateLimitInfo, billingBreakdown);
    if (includedPointsDeducted > 0 && extraUsagePointsDeducted > 0) {
      return "mixed";
    }
    if (includedPointsDeducted > 0 && uncoveredPoints > 0) {
      return "mixed";
    }
    return extraUsagePointsDeducted > 0 || uncoveredPoints > 0
      ? "extra"
      : "included";
  }

  resolveCostBreakdown(
    costDollars: number,
    rateLimitInfo: RateLimitInfo,
    billingBreakdown?: UsageBillingBreakdown,
  ): Pick<
    UsageCostRecord,
    | "includedCostDollars"
    | "extraUsageCostDollars"
    | "uncoveredCostDollars"
    | "includedPointsDeducted"
    | "extraUsagePointsDeducted"
    | "uncoveredPoints"
    | "usageDeductionFailed"
    | "usageDeductionFailureReason"
    | "usageDeductionOutcomeUnknown"
  > {
    const {
      includedPointsDeducted,
      extraUsagePointsDeducted,
      uncoveredPoints,
      usageDeductionFailed,
      usageDeductionFailureReason,
      usageDeductionOutcomeUnknown,
    } = this.getBillingBreakdown(rateLimitInfo, billingBreakdown);
    const totalPoints =
      includedPointsDeducted + extraUsagePointsDeducted + uncoveredPoints;

    if (totalPoints <= 0) {
      return {
        includedCostDollars: costDollars,
        extraUsageCostDollars: 0,
        uncoveredCostDollars: 0,
        includedPointsDeducted,
        extraUsagePointsDeducted,
        uncoveredPoints,
        usageDeductionFailed,
        usageDeductionFailureReason,
        ...(usageDeductionOutcomeUnknown && {
          usageDeductionOutcomeUnknown: true,
        }),
      };
    }

    const includedCostDollars =
      costDollars * (includedPointsDeducted / totalPoints);
    const extraUsageCostDollars =
      costDollars * (extraUsagePointsDeducted / totalPoints);
    const uncoveredCostDollars =
      costDollars - includedCostDollars - extraUsageCostDollars;
    return {
      includedCostDollars,
      extraUsageCostDollars,
      uncoveredCostDollars,
      includedPointsDeducted,
      extraUsagePointsDeducted,
      uncoveredPoints,
      usageDeductionFailed,
      usageDeductionFailureReason,
      ...(usageDeductionOutcomeUnknown && {
        usageDeductionOutcomeUnknown: true,
      }),
    };
  }

  resolveModelName({
    selectedModelOverride,
    responseModel,
    configuredModelId,
    selectedModel,
  }: {
    selectedModelOverride?: string | null;
    responseModel?: string;
    configuredModelId: string;
    selectedModel: string;
  }): string {
    if (!selectedModelOverride || selectedModelOverride === "auto") {
      return "auto";
    }
    return responseModel || configuredModelId || selectedModel;
  }

  createUsageCostRecord({
    selectedModel,
    selectedModelOverride,
    responseModel,
    configuredModelId,
    accountingModel,
    rateLimitInfo,
    billingBreakdown,
  }: {
    selectedModel: string;
    selectedModelOverride?: string | null;
    responseModel?: string;
    configuredModelId: string;
    accountingModel?: string;
    rateLimitInfo: RateLimitInfo;
    billingBreakdown?: UsageBillingBreakdown;
  }): UsageCostRecord {
    const model = this.resolveModelName({
      selectedModelOverride,
      responseModel,
      configuredModelId,
      selectedModel,
    });
    const modelCostDollars = this.computeObservedModelCostDollars(
      selectedModel,
      accountingModel,
    );
    const costDollars = modelCostDollars + this.nonModelCost;
    const billedModelCostDollars = this.computeModelCostDollars(
      selectedModel,
      accountingModel,
    );
    const billedCostDollars = billedModelCostDollars + this.nonModelCost;
    const costBreakdown = this.resolveCostBreakdown(
      costDollars,
      rateLimitInfo,
      billingBreakdown,
    );
    return {
      model,
      type: this.resolveUsageType(rateLimitInfo, billingBreakdown),
      ...costBreakdown,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens || this.inputTokens + this.outputTokens,
      cacheReadTokens: this.cacheReadTokens || undefined,
      cacheWriteTokens: this.cacheWriteTokens || undefined,
      costDollars,
      modelCostDollars,
      nonModelCostDollars: this.nonModelCost,
      billedCostDollars,
      billedModelCostDollars,
      costSource: this.hasAuthoritativeModelCost
        ? "provider"
        : this.hasAnyAuthoritativeModelCost
          ? "hybrid"
          : "raw_token_estimate",
    };
  }

  log(args: {
    userId: string;
    organizationId?: string;
    chatId?: string;
    assistantMessageId?: string;
    endpoint?: ChatApiEndpoint;
    mode?: ChatMode;
    subscription?: SubscriptionTier;
    selectedModel: string;
    selectedModelOverride?: string | null;
    responseModel?: string;
    configuredModelId: string;
    accountingModel?: string;
    rateLimitInfo: RateLimitInfo;
    billingBreakdown?: UsageBillingBreakdown;
    /** Sticky fallback observed by the shared runner for this run. */
    modelFallback?: ObservedModelFallback;
  }): Promise<UsageLogPersistence> {
    const usage = this.createUsageCostRecord(args);
    const modelSelection = createUsageModelSelection({
      selectedModelOverride: args.selectedModelOverride,
      initialModel: args.configuredModelId || args.selectedModel,
      fallbackModel: args.modelFallback?.model,
    });
    // Callers await this so the ledger row is not abandoned when the request
    // or worker ends. It resolves with a failure status instead of throwing.
    return logUsageRecord({
      usageSettlementId: this.usageSettlementId,
      admissionOperationId: args.rateLimitInfo.extraUsageAdmissionOperationId,
      userId: args.userId,
      organizationId: args.organizationId,
      chatId: args.chatId,
      assistantMessageId: args.assistantMessageId,
      endpoint: args.endpoint,
      mode: args.mode,
      subscription: args.subscription,
      model: usage.model,
      type: usage.type,
      includedCostDollars: usage.includedCostDollars,
      extraUsageCostDollars: usage.extraUsageCostDollars,
      includedPointsDeducted: usage.includedPointsDeducted,
      extraUsagePointsDeducted: usage.extraUsagePointsDeducted,
      uncoveredCostDollars: usage.uncoveredCostDollars,
      uncoveredPoints: usage.uncoveredPoints,
      usageDeductionFailureReason: usage.usageDeductionFailureReason,
      usageDeductionOutcomeUnknown: usage.usageDeductionOutcomeUnknown,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      costDollars: usage.costDollars,
      modelCostDollars: usage.modelCostDollars,
      nonModelCostDollars: usage.nonModelCostDollars,
      costSource: usage.costSource,
      ...(modelSelection && { modelSelection }),
    });
  }
}
