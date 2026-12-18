/** @jest-environment node */
import { createAgentUsageLifecycle } from "../agent-usage-lifecycle";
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
  return { tracker, step, settleFinal, warn, ...lifecycle };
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
