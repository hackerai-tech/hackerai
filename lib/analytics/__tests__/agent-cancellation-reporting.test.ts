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
  resolveAgentAbortSource,
} from "@/lib/api/chat-logger";
import type { AgentStopSignalSource } from "@/lib/chat/agent-stop-signal";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";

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

function setup(
  observeUsage?: Parameters<
    typeof createAgentCancellationReporting
  >[0]["observeUsage"],
  getCompactionRunId?: () => string | undefined,
) {
  const transport = bufferedPostHog();
  const posthog = transport.posthog as unknown as PostHog;
  let cancellation: AgentCancellationReporting | undefined;
  const metadata: Record<string, unknown> = {};
  const reporting = createAgentRunReporting({
    posthog,
    runId: RUN_ID,
    userId: USER_ID,
    chatId: CHAT_ID,
    subscription: "free",
    endpoint: "/api/agent",
    getCompactionRunId,
    setRunMetadata: (key, value) => {
      metadata[key] = value;
    },
    onCaptured: () => cancellation?.captured(),
  });
  cancellation = createAgentCancellationReporting({
    posthog: transport.posthog,
    reporting,
    observeUsage,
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
    metadata,
    /**
     * One Agent completion leg as its terminal capture is wired: the SDK's
     * abort flag is read when the stream finishes, then async finish work
     * (drain and usage reconciliation) runs before outcome and capture.
     * Content and recovery success are derived from the decided outcome.
     */
    async finishLeg({
      finishWork = Promise.resolve(),
      streamAborted = false,
      terminalError = false,
      triggerAborted = () => false,
      stopSource,
      stoppedDueToBudgetExhaustion,
      finishReason = "stop",
    }: {
      finishWork?: Promise<void>;
      streamAborted?: boolean;
      terminalError?: boolean;
      triggerAborted?: () => boolean;
      stopSource?: AgentStopSignalSource;
      stoppedDueToBudgetExhaustion?: boolean;
      finishReason?: string;
    }) {
      await finishWork;
      const { outcome, requestCancelled } = cancellation!.terminalOutcome({
        streamAborted,
        terminalError,
        triggerAborted: triggerAborted(),
      });
      reporting.captureTerminal(captureAgentCompletionAnalytics, {
        ...shared,
        outcome,
        abortSource: resolveAgentAbortSource({
          outcome,
          stopSource,
          stoppedDueToBudgetExhaustion,
          requestCancelled,
        }),
        finishReason,
        hasResponseContent: outcome === "success",
        providerRecoveryAttempts: 1,
        providerRecoverySucceeded: outcome === "success",
        sandboxInfo: null,
        chatLogger: undefined,
        selectedModel: "auto",
        configuredModelId: "synthetic/model",
        abliteratedProviderSummary: undefined,
      });
    },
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
    // The shared runner assigns the ID on mutable stream state after setup.
    let streamState: { compactionRunId?: string } | undefined;
    const run = setup(
      async () => ({
        usage_canceled_call_source: "provider_finish",
        usage_canceled_call_provider_cost_dollars: 0.03,
      }),
      () => streamState?.compactionRunId,
    );
    streamState = {};
    streamState.compactionRunId = "compaction_run_synthetic";
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    await run.cancellation.finish();
    expect(run.sent()).toEqual([
      expect.objectContaining({
        event: "hackerai-agent_run",
        uuid: agentRunEventUuid(RUN_ID, "hackerai-agent_run"),
        properties: expect.objectContaining({
          terminal_reporting_source: "on_cancel",
          // Joins the terminal to the run's compaction events.
          compaction_run_id: "compaction_run_synthetic",
          usage_canceled_call_provider_cost_dollars: 0.03,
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

  it("omits the compaction run ID when cancellation arrives before stream setup", async () => {
    // No stream state exists yet, so no ID has been assigned.
    const run = setup(undefined, () => undefined);
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    await run.cancellation.finish();
    const [terminal] = run.sent("hackerai-agent_run");
    expect(terminal.properties.terminal_reporting_source).toBe("on_cancel");
    expect(terminal.properties).not.toHaveProperty("compaction_run_id");
  });

  it("keeps the hook alive for an outstanding debit even if the terminal flush returns immediately", async () => {
    const run = setup();
    run.cancellation.begin();
    await expireGrace(run.cancellation);
    const pending = Promise.withResolvers<void>();
    const returned = jest.fn();
    const done = run.cancellation.finish(() => pending.promise).then(returned);
    await jest.advanceTimersByTimeAsync(200);
    expect(returned).not.toHaveBeenCalled();
    expect(run.sent("hackerai-agent_run")).toHaveLength(1);
    run.settleCost(0.02);
    pending.resolve();
    await done;
    expect(run.sent("hackerai-usage_cost")).toHaveLength(1);
    expect(run.sent("hackerai-usage_cost")[0].properties.cost_dollars).toBe(
      0.02,
    );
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

describe("Agent terminal outcome when cancellation races completion", () => {
  /** onCancel's ordering: begin reporting, then wait for the run's finally. */
  function cancel(run: ReturnType<typeof setup>, finishing: Promise<void>) {
    run.cancellation.begin();
    return run.cancellation.waitForRun(finishing);
  }

  /** The run's own finally after a canceled completion. */
  async function runFinally(run: ReturnType<typeof setup>) {
    run.reporting.finalize({ canceled: true });
    await run.posthog.shutdown();
  }

  it.each([
    ["onCancel has begun but the Trigger signal has not fired", false],
    ["the Trigger signal has fired", true],
  ])(
    "reports an abort, not success, when cancellation arrives during finish work and %s",
    async (_, signalFired) => {
      const run = setup();
      run.reporting.recordModelRecovery({
        reason: "provider_api_error",
        retryModel: "synthetic/fallback",
      });
      const finishWork = Promise.withResolvers<void>();
      let triggerAborted = false;
      // The SDK finished without an abort; finish work is still pending.
      const finishing = run.finishLeg({
        finishWork: finishWork.promise,
        streamAborted: false,
        triggerAborted: () => triggerAborted,
      });
      let settled: Promise<boolean> | undefined;
      if (signalFired) triggerAborted = true;
      else settled = cancel(run, finishing);
      finishWork.resolve();
      await finishing;
      if (settled) await expect(settled).resolves.toBe(true);
      await runFinally(run);

      expect(run.sent("hackerai-agent_run")).toEqual([
        expect.objectContaining({
          properties: expect.objectContaining({
            outcome: "aborted",
            abort_source: "request_cancel",
            provider_recovery_succeeded: false,
            model_recovery_succeeded: false,
          }),
        }),
      ]);
      // A canceled reply is not a completed response for activation.
      expect(run.sent("chat_response_completed")).toEqual([]);
      expect(run.metadata).toMatchObject({
        agentOutcome: "aborted",
        agentOutcomeSource: "completion",
        agentAbortSource: "request_cancel",
        agentRecoverySucceeded: false,
      });
    },
  );

  it("keeps a success already captured when cancellation arrives afterwards", async () => {
    const run = setup();
    run.reporting.recordModelRecovery({
      reason: "provider_api_error",
      retryModel: "synthetic/fallback",
    });
    const finishing = run.finishLeg({});
    await finishing;

    await expect(cancel(run, finishing)).resolves.toBe(true);
    await run.cancellation.finish();
    await runFinally(run);

    expect(run.sent("hackerai-agent_run")).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({
          outcome: "success",
          provider_recovery_succeeded: true,
          model_recovery_succeeded: true,
        }),
      }),
    ]);
    expect(
      run.sent("hackerai-agent_run")[0].properties.abort_source,
    ).toBeUndefined();
    expect(run.sent("chat_response_completed")).toHaveLength(1);
    expect(run.metadata).toMatchObject({
      agentOutcome: "success",
      agentOutcomeSource: "completion",
      agentRecoverySucceeded: true,
    });
    expect(run.metadata.agentAbortSource).toBeUndefined();
  });

  it("keeps a definitive provider error when cancellation arrives during finish work", async () => {
    const run = setup();
    const finishWork = Promise.withResolvers<void>();
    const finishing = run.finishLeg({
      finishWork: finishWork.promise,
      terminalError: true,
      finishReason: "error",
    });
    const settled = cancel(run, finishing);
    finishWork.resolve();
    await finishing;
    await settled;
    await runFinally(run);

    const [event] = run.sent("hackerai-agent_run");
    expect(event.properties).toMatchObject({
      outcome: "error",
      finish_reason: "error",
    });
    expect(event.properties.abort_source).toBeUndefined();
    expect(run.metadata).toMatchObject({
      agentOutcome: "error",
      agentFinishReason: "error",
    });
    expect(run.metadata.agentAbortSource).toBeUndefined();
  });

  it.each([
    [
      "a budget stop",
      { stoppedDueToBudgetExhaustion: true },
      "budget_exhausted",
      "stop",
    ],
    [
      "a manual-resume local connection stop",
      {
        stopSource: "local_connection_lost" as const,
        finishReason: LOCAL_CONNECTION_LOST_FINISH_REASON,
      },
      "unknown",
      LOCAL_CONNECTION_LOST_FINISH_REASON,
    ],
  ])(
    "keeps the abort source of %s when cancellation arrives during finish work",
    async (_, leg, abortSource, finishReason) => {
      const run = setup();
      const finishWork = Promise.withResolvers<void>();
      const finishing = run.finishLeg({
        ...leg,
        finishWork: finishWork.promise,
        streamAborted: true,
      });
      const settled = cancel(run, finishing);
      finishWork.resolve();
      await finishing;
      await settled;
      await runFinally(run);

      expect(run.sent("hackerai-agent_run")[0].properties).toMatchObject({
        outcome: "aborted",
        abort_source: abortSource,
        finish_reason: finishReason,
      });
      expect(run.metadata).toMatchObject({
        agentOutcome: "aborted",
        agentAbortSource: abortSource,
        agentFinishReason: finishReason,
      });
    },
  );
});
