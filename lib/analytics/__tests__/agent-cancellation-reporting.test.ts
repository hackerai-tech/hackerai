/** @jest-environment node */
import type { PostHog } from "posthog-node";
import {
  agentRunEventUuid,
  createAgentRunReporting,
} from "@/lib/analytics/agent-run-reporting";
import {
  createAgentCancellationReporting,
  type AgentCancellationReporting,
} from "@/lib/analytics/agent-cancellation-reporting";

import {
  captureAgentCompletionAnalytics,
  captureUsageCost,
} from "@/lib/api/chat-logger";

const RUN_ID = "run_cancel_synthetic";
const USER_ID = "user_synthetic";
const CHAT_ID = "chat_synthetic";
const GRACE_MS = 5_000;
const DRAIN_MS = 2_000;

type Message = {
  event: string;
  uuid?: string;
  properties: Record<string, unknown>;
};

/** Holds captures until flush/shutdown, like posthog-node with flushInterval 0. */
function bufferedPostHog() {
  const queue: Message[] = [];
  const batches: Message[][] = [];
  let request: () => Promise<void> = () => Promise.resolve();
  const send = () => {
    if (queue.length > 0) batches.push(queue.splice(0));
  };
  const posthog = {
    capture: jest.fn((message: Message) => {
      queue.push(message);
    }),
    flush: jest.fn(() => {
      send();
      return request();
    }),
    shutdown: jest.fn(async () => send()),
  };
  return {
    posthog,
    batches,
    sent: (event?: string) =>
      batches.flat().filter((message) => !event || message.event === event),
    failFlushWith(next: () => Promise<void>) {
      request = next;
    },
  };
}

function setup() {
  const transport = bufferedPostHog();
  const posthog = transport.posthog as unknown as PostHog;
  let cancellation: AgentCancellationReporting | undefined;
  const reporting = createAgentRunReporting({
    posthog,
    runId: RUN_ID,
    userId: USER_ID,
    chatId: CHAT_ID,
    subscription: "free",
    endpoint: "/api/agent",
    onCaptured: () => cancellation?.captured(),
  });
  cancellation = createAgentCancellationReporting({
    posthog: transport.posthog,
    reporting,
  });
  const shared = {
    posthog,
    userId: USER_ID,
    chatId: CHAT_ID,
    endpoint: "/api/agent",
    mode: "agent",
    subscription: "free",
    triggerRunId: RUN_ID,
  } as const;
  return {
    ...transport,
    reporting,
    cancellation,
    /** The authoritative capture made after settleFinalChatUsage. */
    settleCost(costDollars: number) {
      reporting.captureCost(captureUsageCost, {
        ...shared,
        usageSettlementId: "settlement_synthetic",
        usage: {
          model: "auto",
          type: "included",
          costDollars,
          modelCostDollars: costDollars,
          nonModelCostDollars: 0,
          includedCostDollars: 0,
          extraUsageCostDollars: 0,
          uncoveredCostDollars: 0,
          includedPointsDeducted: 0,
          extraUsagePointsDeducted: 0,
          uncoveredPoints: 0,
          usageDeductionFailed: false,
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 7,
          costSource: "provider",
        },
      });
    },
    completeStream(outcome: "aborted" | "success") {
      reporting.captureTerminal(captureAgentCompletionAnalytics, {
        ...shared,
        outcome,
        abortSource: outcome === "aborted" ? "request_cancel" : undefined,
        finishReason: "stop",
        hasResponseContent: false,
        sandboxInfo: null,
        chatLogger: undefined,
        selectedModel: "auto",
        configuredModelId: "synthetic/model",
        abliteratedProviderSummary: undefined,
      });
    },
  };
}

const stalled = () => new Promise<never>(() => {});

/** Lets the hook's grace expire while the run's finally never returns. */
async function expireGrace(cancellation: AgentCancellationReporting) {
  const waited = cancellation.waitForRun(stalled());
  await jest.advanceTimersByTimeAsync(GRACE_MS);
  return waited;
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("Agent cancellation reporting", () => {
  it("sends an already-settled cost and other queued events at cancel entry", () => {
    const run = setup();
    run.posthog.capture({
      event: "synthetic_exposure",
      properties: { exposed: true },
    });
    run.settleCost(0.42);
    run.completeStream("aborted");
    expect(run.sent()).toHaveLength(0);

    run.cancellation.begin();

    expect(run.sent("synthetic_exposure")).toHaveLength(1);
    expect(run.sent("hackerai-usage_cost")).toEqual([
      expect.objectContaining({
        uuid: agentRunEventUuid(RUN_ID, "hackerai-usage_cost"),
        properties: expect.objectContaining({
          cost_dollars: 0.42,
          cost_accounting_status: "recorded",
        }),
      }),
    ]);
    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
  });

  it("sends the real cost and terminal if settlement finishes after the grace but during cleanup", async () => {
    const run = setup();
    run.cancellation.begin();
    await expect(expireGrace(run.cancellation)).resolves.toBe(false);
    expect(run.sent()).toEqual([]);
    run.settleCost(0.37);
    run.completeStream("aborted");
    await run.cancellation.finish();
    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
    expect(
      run.sent("hackerai-agent_run")[0].properties.terminal_reporting_source,
    ).toBeUndefined();
    expect(run.sent("hackerai-usage_cost")).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({
          cost_accounting_status: "recorded",
          cost_dollars: 0.37,
        }),
      }),
    ]);
    run.reporting.finalize({ canceled: true });
    await run.posthog.shutdown();
    expect(run.sent()).toHaveLength(2);
  });

  it("reports a stuck cancellation once, reserving the cost UUID for real settlement", async () => {
    const run = setup();
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    await run.cancellation.finish();
    expect(run.sent()).toEqual([
      expect.objectContaining({
        event: "hackerai-agent_run",
        uuid: agentRunEventUuid(RUN_ID, "hackerai-agent_run"),
        properties: expect.objectContaining({
          terminal_reporting_source: "on_cancel",
          outcome: "aborted",
          abort_source: "request_cancel",
        }),
      }),
    ]);
    run.settleCost(0.1);
    run.completeStream("aborted");
    run.reporting.finalize({ canceled: true });
    await run.posthog.shutdown();
    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
    expect(run.sent("hackerai-usage_cost")).toEqual([
      expect.objectContaining({
        uuid: agentRunEventUuid(RUN_ID, "hackerai-usage_cost"),
        properties: expect.objectContaining({ cost_dollars: 0.1 }),
      }),
    ]);
  });

  it("waits for a cost that arrives while the hook is sending the terminal", async () => {
    const run = setup();
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    run.failFlushWith(() =>
      run.sent("hackerai-usage_cost").length ? second.promise : first.promise,
    );
    const done = jest.fn();
    const finishing = run.cancellation.finish().then(done);
    await jest.advanceTimersByTimeAsync(1);
    run.settleCost(0.17);
    first.resolve();
    await jest.advanceTimersByTimeAsync(1);
    expect(done).not.toHaveBeenCalled();
    second.resolve();
    await finishing;
    expect(run.sent("hackerai-usage_cost")).toHaveLength(1);
    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
  });

  it("retains an earlier failure and leaves missing costs to normal finalization", async () => {
    const run = setup();
    run.reporting.setStage("model_stream");
    run.reporting.fail(new TypeError("synthetic"));
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    await run.cancellation.finish();
    expect(run.sent("hackerai-agent_run")[0].properties).toMatchObject({
      outcome: "error",
      failure_kind: "error",
      failure_stage: "model_stream",
    });
    run.reporting.finalize({ canceled: true });
    await run.posthog.shutdown();
    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
    expect(run.sent("hackerai-usage_cost")).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({
          cost_accounting_status: "incomplete",
          cost_dollars: null,
        }),
      }),
    ]);
  });

  it("adds no cancel fallback when normal finalization won the race", async () => {
    const run = setup();
    run.cancellation.begin();
    // finally reached finalize but is stuck before its shutdown completes.
    run.reporting.finalize({ canceled: true });

    await expireGrace(run.cancellation);
    await run.cancellation.finish();

    expect(run.sent("hackerai-agent_run")).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({
          terminal_reporting_source: "run_finally",
        }),
      }),
    ]);
    expect(run.sent("hackerai-usage_cost")).toHaveLength(1);
    // Both fallbacks leave in one request, not one per event.
    expect(run.batches).toHaveLength(1);
  });

  it.each([
    ["resolves", () => Promise.resolve()],
    ["rejects", () => Promise.reject(new Error("run failed"))],
  ])(
    "leaves delivery to normal shutdown when the run %s within the grace",
    async (_, settle) => {
      const run = setup();
      run.cancellation.begin();
      // The normal finally, as written: finalize, then the single shutdown.
      run.reporting.finalize({ canceled: true });
      await run.posthog.shutdown();
      const flushesBeforeSettle = run.posthog.flush.mock.calls.length;

      await expect(run.cancellation.waitForRun(settle())).resolves.toBe(true);
      await run.cancellation.finish();

      expect(run.posthog.flush).toHaveBeenCalledTimes(flushesBeforeSettle);
      expect(run.posthog.shutdown).toHaveBeenCalledTimes(1);
      expect(run.batches).toEqual([
        [
          expect.objectContaining({ event: "hackerai-agent_run" }),
          expect.objectContaining({ event: "hackerai-usage_cost" }),
        ],
      ]);
    },
  );

  it("sends the cancel fallback once across repeated cancellation calls", async () => {
    const run = setup();
    run.cancellation.begin();
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    await expireGrace(run.cancellation);
    await run.cancellation.finish();

    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
  });

  it("does not flush a normal run's captures before its shutdown", () => {
    const run = setup();
    run.settleCost(0.1);
    run.completeStream("success");

    expect(run.posthog.flush).not.toHaveBeenCalled();
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("synthetic flush failure");
      },
    ],
    ["rejects", () => Promise.reject(new Error("synthetic network failure"))],
    ["hangs", stalled],
  ])("bounds cancellation when the PostHog flush %s", async (_, failure) => {
    const run = setup();
    run.failFlushWith(failure as () => Promise<void>);

    expect(() => run.cancellation.begin()).not.toThrow();
    await expect(expireGrace(run.cancellation)).resolves.toBe(false);
    run.settleCost(0.2);

    let finished = false;
    void run.cancellation.finish().then(() => {
      finished = true;
    });
    await jest.advanceTimersByTimeAsync(DRAIN_MS);
    expect(finished).toBe(true);
  });

  it("leaves the terminal slot to finalize when the cancel fallback enqueue fails", async () => {
    const run = setup();
    run.posthog.capture.mockImplementationOnce(() => {
      throw new Error("synthetic enqueue failure");
    });
    run.cancellation.begin();

    await expect(expireGrace(run.cancellation)).resolves.toBe(false);
    await run.cancellation.finish();
    expect(run.sent("hackerai-agent_run")).toHaveLength(0);

    run.reporting.finalize({ canceled: true });
    await run.posthog.shutdown();
    expect(run.sent("hackerai-agent_run")).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({
          terminal_reporting_source: "run_finally",
          outcome: "aborted",
        }),
      }),
    ]);
  });
});
