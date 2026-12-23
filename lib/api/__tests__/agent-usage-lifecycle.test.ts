/** @jest-environment node */
import type { PostHog } from "posthog-node";
import { createAgentUsageLifecycle } from "../agent-usage-lifecycle";
import { captureUsageCost } from "../chat-logger";
import {
  agentRunEventUuid,
  createAgentRunReporting,
} from "@/lib/analytics/agent-run-reporting";
import {
  createMidRunUsageSettler,
  settleFinalChatUsage,
  type SettleFinalChatUsageParams,
} from "../chat-usage-settlement";
import { UsageTracker } from "@/lib/usage-tracker";
import {
  UsageRefundTracker,
  createUsageSettlementState,
  deductUsage,
  deductUsageDelta,
  recordFreeMonthlyCost,
  billableCostDollarsToPoints,
} from "@/lib/rate-limit";
import { logUsageRecord } from "@/lib/db/actions";
import { saveAgentUsageCheckpoint } from "@/lib/analytics/agent-usage-checkpoint";

jest.mock("@/lib/db/actions", () => ({ logUsageRecord: jest.fn() }));
jest.mock("@/lib/analytics/agent-usage-checkpoint", () => ({
  saveAgentUsageCheckpoint: jest.fn(),
}));
jest.mock("@/lib/rate-limit", () => ({
  ...jest.requireActual("@/lib/rate-limit"),
  deductUsage: jest.fn(),
  deductUsageDelta: jest.fn(),
  recordFreeMonthlyCost: jest.fn(),
}));

const save = jest.mocked(saveAgentUsageCheckpoint);
const deduction = (points: number) => ({
  includedPointsDeducted: points,
  extraUsagePointsDeducted: 0,
  uncoveredPoints: 0,
  usageDeductionFailed: false,
});
function setup(free = false) {
  const tracker = new UsageTracker();
  const runId = "run_test";
  const rateLimitInfo = {
    pointsDeducted: 0,
  } as SettleFinalChatUsageParams["rateLimitInfo"];
  const state = free ? null : createUsageSettlementState(rateLimitInfo);
  const model =
    "synthetic-model" as SettleFinalChatUsageParams["selectedModel"];
  const shared = {
    userId: "owner",
    chatId: "chat",
    organizationId: undefined,
    mode: "agent",
    endpoint: "/api/agent",
    subscription: free ? "free" : "pro",
    extraUsageConfig: undefined,
    usageRefundTracker: new UsageRefundTracker(),
    usageSettlementState: state,
    state: { stoppedDueToBudgetExhaustion: false },
  } as const;
  const mid = createMidRunUsageSettler({
    ...shared,
    isUsageRecorded: () => false,
    getSelectedModel: () => model,
    requestId: runId,
    usageTracker: tracker,
    posthog: null,
    routingExperimentContext: undefined,
    onBudgetExhausted: jest.fn(),
  });
  const posthog = { capture: jest.fn() };
  const reporting = createAgentRunReporting({
    posthog: posthog as unknown as PostHog,
    runId,
    userId: shared.userId,
    chatId: shared.chatId,
    subscription: shared.subscription,
    endpoint: shared.endpoint,
  });
  const settleFinal = jest.fn(async (usageTracker: UsageTracker) => {
    const result = await settleFinalChatUsage({
      ...shared,
      assistantMessageId: runId,
      usageTracker,
      selectedModel: model,
      selectedModelOverride: undefined,
      configuredModelId: model,
      activeModelName: model,
      estimatedInputTokens: 0,
      rateLimitInfo,
      paidDailyFreeAllowanceReservation: undefined,
      freeUsageSubject: "quota-owner",
      freeAllowance: undefined,
    });
    // The worker records the authoritative cost after its debit.
    if (result.usageCostRecord)
      reporting.captureCost(captureUsageCost, {
        ...shared,
        posthog: posthog as unknown as PostHog,
        triggerRunId: runId,
        usageSettlementId: usageTracker.usageSettlementId,
        usage: result.usageCostRecord,
      });
    return result.usageCostRecord;
  });
  const warn = jest.fn();
  const lifecycle = createAgentUsageLifecycle({
    runId,
    tracker,
    deductions: state,
    midRunCount: mid.getMidRunCount,
    settleStep: mid.settleUsageAfterStep,
    settleFinal,
    warn,
  });
  const step = (cost: number) => {
    tracker.accumulateStep(
      { inputTokens: 20, outputTokens: 10, raw: { cost } },
      model,
    );
    return lifecycle.afterStep({
      model,
      currentCostDollars: tracker.computeCostDollars(model),
      sandboxCostDollars: 0,
      triggerRunCostDollars: 0,
      force: false,
    });
  };
  const events = (event: string) =>
    posthog.capture.mock.calls
      .map(([message]) => message)
      .filter((message) => message.event === event);
  return { tracker, step, settleFinal, warn, reporting, events, ...lifecycle };
}
beforeEach(() => {
  save.mockResolvedValue(undefined);
  jest
    .mocked(deductUsageDelta)
    .mockImplementation(async (_, __, points) => deduction(points));
  jest
    .mocked(deductUsage)
    .mockImplementation(async (...args) =>
      deduction(args[10]?.pointsDeducted ?? 0),
    );
});
afterEach(() => {
  jest.useRealTimers();
});

it("recovers completed steps while a tool is parked and reuses the debit identity on late completion", async () => {
  const run = setup();
  await run.step(0.02);
  await run.step(0.03);
  expect(
    save.mock.calls.map(([, s]) => [s.phase, s.sequence, s.costDollars]),
  ).toEqual([
    ["step", 1, 0.02],
    ["step", 2, 0.05],
  ]);
  const id = run.tracker.usageSettlementId;
  const points = billableCostDollarsToPoints(0.05);
  expect(
    jest.mocked(deductUsageDelta).mock.calls.map((a) => [a[5], a[6]]),
  ).toEqual([
    [id, 1],
    [id, 2],
  ]);
  await Promise.all([run.cancel(), run.cancel(), run.finish()]);
  await run.step(0.01);
  expect(deductUsageDelta).toHaveBeenCalledTimes(2);
  expect(deductUsage).toHaveBeenCalledTimes(1);
  const debit = jest.mocked(deductUsage).mock.calls[0];
  expect(debit[6]).toBe(0.05);
  expect(debit[10]).toMatchObject({ pointsDeducted: points });
  expect(debit[12]).toBe(id);
  expect(logUsageRecord).toHaveBeenCalledTimes(1);
  expect(logUsageRecord).toHaveBeenCalledWith(
    expect.objectContaining({
      usageSettlementId: id,
      assistantMessageId: "run_test",
      costDollars: 0.05,
    }),
  );
  expect(save).toHaveBeenLastCalledWith(
    "run_test",
    expect.objectContaining({
      sequence: 3,
      phase: "canceled",
      settlementId: id,
      includedPoints: points,
      midRunCount: 2,
    }),
  );
});

it("freezes usage at cancellation and waits for the outstanding wallet delta", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof deduction>>();
  jest.mocked(deductUsageDelta).mockReturnValueOnce(pending.promise);
  const run = setup();
  const step = run.step(0.05);
  const canceled = run.cancel();
  await Promise.resolve();
  expect(deductUsage).not.toHaveBeenCalled();
  run.tracker.prepareModelRetry();
  pending.resolve(deduction(17));
  await Promise.all([step, canceled]);
  expect(jest.mocked(deductUsage).mock.calls[0][10]?.pointsDeducted).toBe(17);
  expect(jest.mocked(deductUsage).mock.calls[0][6]).toBe(0.05);
});

it("does not let a late callback change the amount logged after a canceled debit started", async () => {
  const run = setup();
  await run.step(0.02);
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<ReturnType<typeof deduction>>();
  jest.mocked(deductUsage).mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  });
  const cancel = run.cancel();
  await entered.promise;
  run.tracker.prepareModelRetry();
  pending.resolve(deduction(10));
  await cancel;
  expect(logUsageRecord).toHaveBeenCalledWith(
    expect.objectContaining({ costDollars: 0.02, inputTokens: 20 }),
  );
});

it("records Free spend once when normal completion and the cancel hook overlap", async () => {
  const run = setup(true);
  await run.step(0.02);
  await Promise.all([run.finish(), run.cancel()]);
  expect(recordFreeMonthlyCost).toHaveBeenCalledTimes(1);
  expect(recordFreeMonthlyCost).toHaveBeenCalledWith(
    "quota-owner",
    0.02,
    undefined,
  );
  expect(deductUsage).not.toHaveBeenCalled();
  expect(logUsageRecord).not.toHaveBeenCalled();
});

it("preserves the zero-work refund path even when a title has a cost", async () => {
  const run = setup();
  run.tracker.addTitleGenerationCost(0.01);
  await run.cancel();
  expect(run.settleFinal).not.toHaveBeenCalled();
});

it("does not replay a timed-out debit even if cancellation is repeated", async () => {
  jest.useFakeTimers();
  const run = setup();
  await run.step(0.03);
  const pending = Promise.withResolvers<ReturnType<typeof deduction>>();
  jest.mocked(deductUsage).mockReturnValueOnce(pending.promise);
  const cancel = run.cancel();
  await jest.advanceTimersByTimeAsync(2000);
  await cancel;
  expect(run.warn).toHaveBeenCalledWith("cancel_settlement");
  pending.resolve(deduction(10));
  await Promise.all([run.finish(), run.cancel()]);
  expect(deductUsage).toHaveBeenCalledTimes(1);
  expect(logUsageRecord).toHaveBeenCalledTimes(1);
});

it("a slow or failed checkpoint cannot prevent final settlement", async () => {
  jest.useFakeTimers();
  save
    .mockReturnValueOnce(new Promise(() => {}))
    .mockRejectedValueOnce(new Error("offline"));
  const run = setup();
  await run.step(0.04);
  await run.cancel();
  await jest.advanceTimersByTimeAsync(300);
  expect(logUsageRecord).toHaveBeenCalledTimes(1);
  expect(run.warn).toHaveBeenCalledWith("checkpoint");
});

it("does not retry an uncertain final debit on late completion", async () => {
  const run = setup();
  await run.step(0.02);
  jest.mocked(deductUsage).mockRejectedValueOnce(new Error("unknown outcome"));
  await run.cancel();
  await expect(run.finish()).rejects.toThrow("unknown outcome");
  expect(deductUsage).toHaveBeenCalledTimes(1);
  expect(logUsageRecord).not.toHaveBeenCalled();
  expect(run.warn).toHaveBeenCalledWith("cancel_settlement");
  expect(save).toHaveBeenCalledTimes(1);
});

type Debit = (
  ...args: Parameters<typeof deductUsage>
) => ReturnType<typeof deductUsage>;
const debitAfter =
  (ms: number): Debit =>
  (...args) =>
    new Promise((resolve) =>
      setTimeout(() => resolve(deduction(args[10]?.pointsDeducted ?? 0)), ms),
    );

it.each<{ debit: string; settle: Debit; cost: number | null; warned: boolean }>(
  [
    { debit: "at 400ms", settle: debitAfter(400), cost: 0.03, warned: false },
    {
      debit: "at 2200ms, after the cancel timeout",
      settle: debitAfter(2_200),
      cost: 0.03,
      warned: true,
    },
    {
      debit: "never",
      settle: () => new Promise(() => {}),
      cost: null,
      warned: true,
    },
    {
      debit: "with a rejection",
      settle: () => Promise.reject(new Error("unknown outcome")),
      cost: null,
      warned: true,
    },
  ],
)(
  "reports one cost for a canceled run whose debit settles $debit",
  async ({ settle, cost, warned }) => {
    jest.useFakeTimers();
    const run = setup();
    await run.step(0.03);
    const id = run.tracker.usageSettlementId;
    jest.mocked(deductUsage).mockImplementationOnce(settle);
    // The worker's finally: cancel settlement, report, ~300ms of analytics
    // cleanup, then the last drain before PostHog shutdown.
    const settled = run.cancel();
    await jest.advanceTimersByTimeAsync(2_000);
    const drainCost = run.reporting.finalize({
      canceled: true,
      drainSettlement: await settled,
    });
    expect(run.events("hackerai-agent_run")).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({ outcome: "aborted" }),
      }),
    ]);
    await jest.advanceTimersByTimeAsync(300);
    const drained = drainCost?.();
    await jest.advanceTimersByTimeAsync(1_000);
    await drained;

    expect(run.events("hackerai-usage_cost")).toEqual([
      expect.objectContaining({
        uuid: agentRunEventUuid("run_test", "hackerai-usage_cost"),
        properties: expect.objectContaining({
          trigger_run_id: "run_test",
          cost_accounting_status: cost === null ? "incomplete" : "recorded",
          cost_dollars: cost,
        }),
      }),
    ]);
    expect(deductUsage).toHaveBeenCalledTimes(1);
    expect(jest.mocked(deductUsage).mock.calls[0][12]).toBe(id);
    expect(run.warn.mock.calls).toEqual(warned ? [["cancel_settlement"]] : []);
    const receipts = save.mock.calls.filter(([, s]) => s.phase === "canceled");
    expect(receipts.map(([, s]) => s.settlementId)).toEqual(
      cost === null ? [] : [id],
    );
    expect(logUsageRecord).toHaveBeenCalledTimes(cost === null ? 0 : 1);
  },
);

it("keeps the Trigger compute share in step receipts so a fallback cannot count it twice", async () => {
  const run = setup();
  run.tracker.accumulateStep(
    { inputTokens: 20, outputTokens: 10, raw: { cost: 0.02 } },
    "synthetic-model",
  );
  await run.afterStep({
    model: "synthetic-model",
    currentCostDollars: 0.03,
    sandboxCostDollars: 0,
    triggerRunCostDollars: 0.01,
    force: false,
  });
  expect(save).toHaveBeenLastCalledWith(
    "run_test",
    expect.objectContaining({
      phase: "step",
      costDollars: 0.03,
      nonModelCostDollars: 0.01,
      triggerRunCostDollars: 0.01,
    }),
  );
});

it("settles canonical-billed DeepSeek at canonical points while recording actual provider COGS in checkpoints, ledger, and PostHog", async () => {
  const canonicalModel = "model-deepseek-v4.1-flash-1017-pro";
  const run = setup();
  // 1M uncached input + 500K output => $0.90 canonical base ($1.08 included credits at 1.2x),
  // while Morph wholesale invoice is $0.25 (+ $0.10 Trigger/E2B non-model = $0.35 incurred).
  run.tracker.accumulateStep(
    { inputTokens: 1_000_000, outputTokens: 500_000, raw: { cost: 0.25 } },
    canonicalModel,
  );
  const canonicalPoints = billableCostDollarsToPoints(1.0);
  await run.afterStep({
    model: canonicalModel,
    currentCostDollars: run.tracker.computeCostDollars(canonicalModel) + 0.1,
    sandboxCostDollars: 0.05,
    triggerRunCostDollars: 0.05,
    force: true,
  });

  // Mid-run wallet deduction uses canonical rate ($1.00 -> 12,000 pts),
  // while Redis checkpoint records actual incurred serving cost ($0.35).
  expect(jest.mocked(deductUsageDelta)).toHaveBeenCalledWith(
    "owner",
    "pro",
    canonicalPoints,
    undefined,
    undefined,
    run.tracker.usageSettlementId,
    1,
  );
  expect(save).toHaveBeenLastCalledWith(
    "run_test",
    expect.objectContaining({
      phase: "step",
      costDollars: expect.closeTo(0.35, 8),
      modelCostDollars: expect.closeTo(0.25, 8),
      nonModelCostDollars: expect.closeTo(0.1, 8),
    }),
  );

  run.tracker.nonModelCost = 0.1;
  await run.finish();

  // Final deductUsage settles canonical $1.00 base, while logUsageRecord and
  // PostHog hackerai-usage_cost record actual incurred COGS ($0.35) and true margin.
  expect(jest.mocked(deductUsage).mock.calls[0][6]).toBeCloseTo(1.0, 8);
  expect(logUsageRecord).toHaveBeenCalledWith(
    expect.objectContaining({
      costDollars: expect.closeTo(0.35, 8),
      modelCostDollars: expect.closeTo(0.25, 8),
      nonModelCostDollars: expect.closeTo(0.1, 8),
      includedCostDollars: expect.closeTo(0.35, 8),
      includedPointsDeducted: canonicalPoints,
    }),
  );
  const costEvent = run.events("hackerai-usage_cost")[0]?.properties;
  expect(costEvent).toMatchObject({
    cost_dollars: expect.closeTo(0.35, 8),
    model_cost_dollars: expect.closeTo(0.25, 8),
    billed_cost_dollars: expect.closeTo(1.0, 8),
    billed_model_cost_dollars: expect.closeTo(0.9, 8),
    included_usage_value_dollars: expect.closeTo(1.2, 8),
    covered_usage_cost_dollars: expect.closeTo(0.35, 8),
    covered_usage_contribution_dollars: expect.closeTo(0.85, 8),
    covered_usage_margin_ratio: expect.closeTo(0.85 / 1.2, 8),
  });
});
