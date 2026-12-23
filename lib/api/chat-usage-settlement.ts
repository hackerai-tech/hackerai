import "server-only";

import type { PostHog } from "posthog-node";
import type { ModelName } from "@/lib/ai/providers";
import type { ExperimentAnalyticsContext } from "@/lib/analytics/experiment-context";
import { PAID_FUNNEL_EVENTS } from "@/lib/analytics/paid-funnel";
import type { ChatApiEndpoint } from "@/lib/api/agent-endpoints";
import type {
  AgentStreamContext,
  AgentStreamState,
} from "@/lib/api/agent-stream-runner";
import { captureUsageSettlement } from "@/lib/api/chat-logger";
import { resolveServedModelForCostAccounting } from "@/lib/api/chat-stream-helpers";
import { capturePaidDailyFreeAllowanceServerEvent } from "@/lib/api/paid-daily-free-allowance-rescue";
import { BUDGET_EXHAUSTION_FINISH_REASON } from "@/lib/chat/stop-conditions";
import type { UsageLogPersistence } from "@/lib/db/actions";
import { phLogger } from "@/lib/posthog/server";
import {
  addUsageDeductionDelta,
  deductUsage,
  deductUsageDelta,
  getUnsettledUsagePoints,
  getUsageSettlementInitialDeduction,
  recordFreeMonthlyCost,
  recordPaidDailyFreeAllowanceCost,
  replaceUsageSettlementState,
  shouldSettleUsageMidRun,
  type PaidDailyFreeAllowanceReservation,
  type UsageRefundTracker,
  type UsageSettlementState,
} from "@/lib/rate-limit";
import type { FreeAllowancePolicy } from "@/lib/rate-limit/free-allowance-period";
import type { UsageTracker } from "@/lib/usage-tracker";
import type {
  ChatMode,
  ExtraUsageConfig,
  RateLimitInfo,
  SelectedModel,
  SubscriptionTier,
} from "@/types";

export interface SettleFinalChatUsageParams {
  userId: string;
  organizationId: string | undefined;
  chatId: string;
  assistantMessageId: string;
  endpoint: ChatApiEndpoint;
  mode: ChatMode;
  subscription: SubscriptionTier;
  selectedModel: ModelName;
  selectedModelOverride: SelectedModel | undefined;
  configuredModelId: string;
  activeModelName: ModelName;
  estimatedInputTokens: number;
  extraUsageConfig: ExtraUsageConfig | undefined;
  rateLimitInfo: RateLimitInfo;
  usageTracker: UsageTracker;
  usageRefundTracker: UsageRefundTracker;
  usageSettlementState: UsageSettlementState | null;
  state: Pick<
    AgentStreamState,
    | "responseModel"
    | "usageModelFallback"
    | "stoppedDueToBudgetExhaustion"
    | "streamFinishReason"
  >;
  paidDailyFreeAllowanceReservation:
    PaidDailyFreeAllowanceReservation | undefined;
  freeUsageSubject: string;
  freeAllowance: FreeAllowancePolicy | undefined;
}

export interface SettleFinalChatUsageResult {
  usageCostRecord: ReturnType<UsageTracker["createUsageCostRecord"]>;
  usageLog: UsageLogPersistence | "not_applicable";
  paidDailyFreeAllowanceFinalized: boolean;
}

/**
 * Finalizes usage billing and persistence for both Ask (`chat-handler.ts`) and
 * Agent-Long (`trigger/agent-long.ts`) after a request completes with billable
 * usage. Handles paid daily free allowance rescue, free monthly cost tracking,
 * and paid token-bucket/extra-usage deduction identically across both paths.
 */
export async function settleFinalChatUsage({
  userId,
  organizationId,
  chatId,
  assistantMessageId,
  endpoint,
  mode,
  subscription,
  selectedModel,
  selectedModelOverride,
  configuredModelId,
  activeModelName,
  estimatedInputTokens,
  extraUsageConfig,
  rateLimitInfo,
  usageTracker,
  usageRefundTracker,
  usageSettlementState,
  state,
  paidDailyFreeAllowanceReservation,
  freeUsageSubject,
  freeAllowance,
}: SettleFinalChatUsageParams): Promise<SettleFinalChatUsageResult> {
  const usageRecordArgs = {
    selectedModel,
    selectedModelOverride,
    responseModel: state.responseModel,
    configuredModelId,
    accountingModel: resolveServedModelForCostAccounting({
      modelName: activeModelName,
      responseModel: state.responseModel,
      mode,
    }),
    rateLimitInfo,
  };
  let usageCostRecord = usageTracker.createUsageCostRecord(usageRecordArgs);
  // Use the same billable total (canonical rate card when applicable) that
  // powers mid-run settlement and BudgetMonitor; `usageCostRecord.costDollars`
  // keeps actual incurred provider COGS for unit economics and cost telemetry.
  const settledCostDollars =
    usageCostRecord.billedCostDollars ?? usageCostRecord.costDollars;
  let usageLog: UsageLogPersistence | "not_applicable" = "not_applicable";
  let paidDailyFreeAllowanceFinalized = false;

  if (paidDailyFreeAllowanceReservation) {
    const allowanceCostRecord = await recordPaidDailyFreeAllowanceCost(
      userId,
      settledCostDollars,
      paidDailyFreeAllowanceReservation,
    );
    paidDailyFreeAllowanceFinalized = allowanceCostRecord.recorded;
    if (!allowanceCostRecord.recorded) {
      phLogger.warn("Paid daily free allowance cost recording failed", {
        userId,
        chatId,
        endpoint,
        mode,
        subscription,
        selected_model: selectedModel,
        cost_dollars: usageCostRecord.costDollars,
        billed_cost_dollars: settledCostDollars,
        cost_record_failure_reason: allowanceCostRecord.unavailableReason,
      });
    }
    usageLog = await usageTracker.log({
      userId,
      organizationId,
      chatId,
      assistantMessageId,
      endpoint,
      mode,
      subscription,
      selectedModel,
      selectedModelOverride,
      responseModel: state.responseModel,
      configuredModelId,
      accountingModel: usageRecordArgs.accountingModel,
      rateLimitInfo,
      modelFallback: state.usageModelFallback,
    });
    const cutOff = state.stoppedDueToBudgetExhaustion;
    capturePaidDailyFreeAllowanceServerEvent({
      event: cutOff
        ? PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceCutOff
        : PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceSucceeded,
      userId,
      subscription,
      mode,
      chatId,
      endpoint,
      reservation: paidDailyFreeAllowanceReservation,
      extra: {
        cost_dollars: usageCostRecord.costDollars,
        model_cost_dollars: usageCostRecord.modelCostDollars,
        non_model_cost_dollars: usageCostRecord.nonModelCostDollars,
        billed_cost_dollars: settledCostDollars,
        selected_model: selectedModel,
        response_model: state.responseModel,
        cost_source: usageCostRecord.costSource,
        paid_daily_free_allowance_cost_recorded: allowanceCostRecord.recorded,
        paid_daily_free_allowance_cost_record_failure_reason:
          allowanceCostRecord.recorded
            ? undefined
            : allowanceCostRecord.unavailableReason,
        paid_daily_free_allowance_cost_record_next_dollars:
          allowanceCostRecord.recorded
            ? allowanceCostRecord.nextCostDollars
            : undefined,
      },
    });
  } else if (subscription === "free") {
    await recordFreeMonthlyCost(
      freeUsageSubject,
      settledCostDollars,
      freeAllowance,
    );
  } else {
    const deductionResult = await deductUsage(
      userId,
      subscription,
      estimatedInputTokens,
      usageTracker.inputTokens,
      usageTracker.outputTokens,
      extraUsageConfig,
      settledCostDollars,
      selectedModel,
      usageTracker.nonModelCost,
      organizationId,
      usageSettlementState
        ? getUsageSettlementInitialDeduction(usageSettlementState)
        : rateLimitInfo,
      usageRecordArgs.accountingModel,
      usageTracker.usageSettlementId,
    );
    if (usageSettlementState) {
      usageRefundTracker.recordDeductions({
        ...rateLimitInfo,
        pointsDeducted: deductionResult.includedPointsDeducted,
        includedUsageDebit: deductionResult.includedUsageDebit,
        extraUsagePointsDeducted: deductionResult.extraUsagePointsDeducted,
        extraUsageDebits: deductionResult.extraUsageDebits,
      });
      replaceUsageSettlementState(usageSettlementState, deductionResult);
    }
    if (deductionResult.uncoveredPoints > 0) {
      state.stoppedDueToBudgetExhaustion = true;
      if (state.streamFinishReason !== "error") {
        state.streamFinishReason = BUDGET_EXHAUSTION_FINISH_REASON;
      }
      phLogger.warn("Usage deduction left uncovered cost", {
        chatId,
        endpoint,
        mode,
        userId,
        organizationId,
        subscription,
        selectedModel,
        uncoveredPoints: deductionResult.uncoveredPoints,
        usageDeductionFailureReason:
          deductionResult.usageDeductionFailureReason,
      });
    }
    const billingBreakdown =
      deductionResult.includedPointsDeducted > 0 ||
      deductionResult.extraUsagePointsDeducted > 0 ||
      deductionResult.uncoveredPoints > 0 ||
      deductionResult.usageDeductionFailed ||
      !!deductionResult.usageDeductionFailureReason
        ? deductionResult
        : undefined;
    usageCostRecord = usageTracker.createUsageCostRecord({
      ...usageRecordArgs,
      billingBreakdown,
    });
    usageLog = await usageTracker.log({
      userId,
      organizationId,
      chatId,
      assistantMessageId,
      endpoint,
      mode,
      subscription,
      selectedModel,
      selectedModelOverride,
      responseModel: state.responseModel,
      configuredModelId,
      accountingModel: usageRecordArgs.accountingModel,
      rateLimitInfo,
      billingBreakdown,
      modelFallback: state.usageModelFallback,
    });
  }

  return {
    usageCostRecord,
    usageLog,
    paidDailyFreeAllowanceFinalized,
  };
}

export interface CreateMidRunUsageSettlerParams {
  isUsageRecorded: () => boolean;
  usageSettlementState: UsageSettlementState | null;
  userId: string;
  organizationId: string | undefined;
  chatId: string;
  endpoint: ChatApiEndpoint;
  warningEndpoint?: ChatApiEndpoint;
  mode: ChatMode;
  subscription: SubscriptionTier;
  getSelectedModel: () => ModelName;
  requestId: string;
  extraUsageConfig: ExtraUsageConfig | undefined;
  usageTracker: UsageTracker;
  usageRefundTracker: UsageRefundTracker;
  posthog: PostHog | null;
  routingExperimentContext: ExperimentAnalyticsContext | undefined;
  state: Pick<
    AgentStreamState,
    "stoppedDueToBudgetExhaustion" | "streamFinishReason"
  >;
  onBudgetExhausted: () => void;
}

/**
 * Builds the `settleUsageAfterStep` callback shared between Ask and Agent-Long,
 * tracking the mid-run settlement sequence count in one place.
 */
export function createMidRunUsageSettler({
  isUsageRecorded,
  usageSettlementState,
  userId,
  organizationId,
  chatId,
  endpoint,
  warningEndpoint,
  mode,
  subscription,
  getSelectedModel,
  requestId,
  extraUsageConfig,
  usageTracker,
  usageRefundTracker,
  posthog,
  routingExperimentContext,
  state,
  onBudgetExhausted,
}: CreateMidRunUsageSettlerParams): {
  settleUsageAfterStep: NonNullable<AgentStreamContext["settleUsageAfterStep"]>;
  getMidRunCount: () => number;
} {
  let settlementSequence = 0;
  const logEndpoint = warningEndpoint ?? endpoint;

  const settleUsageAfterStep: NonNullable<
    AgentStreamContext["settleUsageAfterStep"]
  > = async ({
    currentCostDollars,
    sandboxCostDollars,
    triggerRunCostDollars,
    force,
    model,
  }) => {
    if (isUsageRecorded()) return;
    if (!usageSettlementState) return;
    if (
      !shouldSettleUsageMidRun({
        state: usageSettlementState,
        currentCostDollars,
        force,
      })
    ) {
      return;
    }

    const additionalCostPoints = getUnsettledUsagePoints(
      usageSettlementState,
      currentCostDollars,
    );
    if (additionalCostPoints <= 0) return;
    settlementSequence += 1;

    const selectedModel = getSelectedModel();
    let deductionResult: Awaited<ReturnType<typeof deductUsageDelta>>;
    try {
      deductionResult = await deductUsageDelta(
        userId,
        subscription,
        additionalCostPoints,
        extraUsageConfig,
        organizationId,
        usageTracker.usageSettlementId,
        settlementSequence,
      );
    } catch (error) {
      phLogger.warn("Mid-run usage settlement failed", {
        event: "mid_run_usage_settlement_failed",
        chat_id: chatId,
        endpoint: logEndpoint,
        mode,
        user_id: userId,
        organization_id: organizationId,
        subscription,
        selected_model: selectedModel,
        additional_cost_points: additionalCostPoints,
        usage_settlement_id: usageTracker.usageSettlementId,
        current_cost_dollars: currentCostDollars,
        sandbox_cost_dollars: sandboxCostDollars,
        ...(triggerRunCostDollars !== undefined && {
          trigger_run_cost_dollars: triggerRunCostDollars,
        }),
        force,
        error_name: error instanceof Error ? error.name : "UnknownError",
      });
      deductionResult = {
        includedPointsDeducted: 0,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: additionalCostPoints,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "deduction_failed",
      };
    }

    captureUsageSettlement({
      posthog,
      userId,
      subscription,
      organizationId,
      chatId,
      endpoint,
      mode,
      model,
      requestId,
      usageSettlementId: usageTracker.usageSettlementId,
      settlementSequence,
      currentCostDollars,
      sandboxCostDollars,
      ...(triggerRunCostDollars !== undefined && { triggerRunCostDollars }),
      requestedDeltaPoints: additionalCostPoints,
      deduction: deductionResult,
      forced: force,
      experiment: routingExperimentContext,
    });

    usageRefundTracker.addDeductions(deductionResult);
    const cumulativeDeduction = addUsageDeductionDelta(
      usageSettlementState,
      deductionResult,
    );
    if (cumulativeDeduction.uncoveredPoints <= 0) return;

    state.stoppedDueToBudgetExhaustion = true;
    if (state.streamFinishReason !== "error") {
      state.streamFinishReason = BUDGET_EXHAUSTION_FINISH_REASON;
    }
    phLogger.warn("Mid-run usage settlement left uncovered cost", {
      event: "mid_run_usage_settlement_uncovered",
      chat_id: chatId,
      endpoint: logEndpoint,
      mode,
      user_id: userId,
      organization_id: organizationId,
      subscription,
      selected_model: selectedModel,
      additional_cost_points: additionalCostPoints,
      current_cost_dollars: currentCostDollars,
      sandbox_cost_dollars: sandboxCostDollars,
      included_points_deducted: cumulativeDeduction.includedPointsDeducted,
      extra_usage_points_deducted: cumulativeDeduction.extraUsagePointsDeducted,
      uncovered_points: cumulativeDeduction.uncoveredPoints,
      usage_deduction_failure_reason:
        cumulativeDeduction.usageDeductionFailureReason,
      force,
    });
    onBudgetExhausted();
  };

  return {
    settleUsageAfterStep,
    getMidRunCount: () => settlementSequence,
  };
}
