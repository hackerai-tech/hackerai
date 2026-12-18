import { buildCompactedRollingBase } from "../rolling-context";
import type { ModelMessage, UIMessage } from "ai";

jest.mock("server-only", () => ({}));
jest.mock("@/lib/ai/tools/prompt-serialization", () => ({
  createPromptSerializationTools: () => ({}),
}));

const {
  CompactionForecast,
  isPreparedCompactionWindow,
  PreparedRollingCompaction,
  PREDICTIVE_COMPACTION_DEMAND_WAIT_MS,
  PREPARED_COMPACTION_DRAIN_MS,
}: typeof import("../prepared-compaction") = require("../prepared-compaction");

const THRESHOLD = 480_000;
const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 800 });

const toolTurn = (id: string, output: string): ModelMessage[] => [
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: id,
        toolName: "run_terminal_cmd",
        input: { command: `scan ${id}` },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: id,
        toolName: "run_terminal_cmd",
        output: { type: "text", value: output },
      },
    ],
  },
];

const checkpoint = { id: "checkpoint" };
const covered: ModelMessage[] = [
  { role: "user", content: "Audit api.example.test" },
  ...toolTurn("old", "old evidence ".repeat(20_000)),
];
const boundary = (projection: ModelMessage[], overrides = {}) => ({
  route: "model-deepseek-v4.1-flash-1017-pro",
  checkpoint,
  historyEnabled: false,
  projection,
  ...overrides,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const start = (
  generate: Parameters<typeof PreparedRollingCompaction.start>[0]["generate"],
  {
    variant = "prepared" as const,
    parentSignal = new AbortController().signal,
    predictive,
    defer,
  }: {
    variant?: "control" | "prepared";
    parentSignal?: AbortSignal;
    predictive?: boolean;
    defer?: boolean;
  } = {},
) => {
  const report = jest.fn();
  const opportunity = PreparedRollingCompaction.start({
    variant,
    cycle: 0,
    boundary: boundary(covered),
    parentSignal,
    report,
    generate,
    predictive,
    defer,
  })!;
  return { opportunity, report };
};

describe("isPreparedCompactionWindow", () => {
  it("uses a rising app estimate for pressure but measured usage for cache eligibility", () => {
    const measured = {
      inputTokens: 225_000,
      rollingTokens: 448_000,
      thresholdTokens: THRESHOLD,
    };
    expect(
      isPreparedCompactionWindow({ ...measured, cacheReadTokens: 210_000 }),
    ).toBe(true);
    expect(
      isPreparedCompactionWindow({ ...measured, cacheReadTokens: 190_000 }),
    ).toBe(false);
    expect(
      isPreparedCompactionWindow({ ...measured, cacheReadTokens: 250_000 }),
    ).toBe(false);
    expect(
      isPreparedCompactionWindow({
        ...measured,
        rollingTokens: 480_000,
        cacheReadTokens: 210_000,
      }),
    ).toBe(false);
  });
  it.each([
    [439_999, 439_999, false],
    [440_000, 396_000, true],
    [479_999, 432_000, true],
    [THRESHOLD, THRESHOLD, false],
    [460_000, 413_999, false],
    [460_000, undefined, false],
    [undefined, 460_000, false],
  ])(
    "input %p with cache read %p -> %p",
    (inputTokens, cacheReadTokens, expected) => {
      expect(
        isPreparedCompactionWindow({
          inputTokens,
          cacheReadTokens,
          thresholdTokens: THRESHOLD,
        }),
      ).toBe(expected);
    },
  );
});

describe("CompactionForecast", () => {
  const S = 1_000;
  const observeAll = (samples: Array<[number, number, number?]>) => {
    const forecast = new CompactionForecast();
    return samples.map(([tokens, nowMs, cycle = 0]) =>
      forecast.observe({ tokens, threshold: THRESHOLD, nowMs, cycle }),
    );
  };

  it("forecasts steady growth that reaches the threshold within 45 seconds", () => {
    // 1K tokens per second.
    expect(
      observeAll([
        [400_000, 0],
        [410_000, 10 * S],
        [420_000, 20 * S],
        [430_000, 30 * S],
        [435_000, 35 * S],
        [436_000, 36 * S],
      ]),
    ).toEqual([false, false, false, false, true, true]);
  });

  it("needs two consecutive increases before forecasting", () => {
    expect(
      observeAll([
        [430_000, 0],
        [440_000, 10 * S],
        [450_000, 20 * S],
      ]),
    ).toEqual([false, false, true]);
  });

  it("forecasts imminent pressure but never once the threshold is reached", () => {
    expect(
      observeAll([
        [470_000, 0],
        [475_000, 5 * S],
        [479_000, 9 * S],
        [THRESHOLD, 10 * S],
        [490_000, 20 * S],
      ]),
    ).toEqual([false, false, true, false, false]);
  });

  it("does not forecast from a single large result, but does from sustained large growth", () => {
    expect(
      observeAll([
        [400_000, 0],
        [401_000, 10 * S],
        [470_000, 20 * S],
        [471_000, 30 * S],
      ]),
    ).toEqual([false, false, false, false]);
    expect(
      observeAll([
        [400_000, 0],
        [430_000, 10 * S],
        [460_000, 20 * S],
      ]),
    ).toEqual([false, false, true]);
  });

  it.each<[string, Array<[number, number, number?]>, boolean[]]>([
    [
      "a new compaction cycle",
      [
        [440_000, 0, 0],
        [445_000, 5 * S, 0],
        [450_000, 10 * S, 0],
        [455_000, 15 * S, 1],
        [460_000, 20 * S, 1],
        [465_000, 25 * S, 1],
      ],
      [false, false, true, false, false, true],
    ],
    [
      "a shrinking context",
      [
        [440_000, 0],
        [445_000, 5 * S],
        [444_000, 10 * S],
        [449_000, 15 * S],
        [454_000, 20 * S],
      ],
      [false, false, false, false, true],
    ],
    [
      "a pause longer than three minutes",
      [
        [440_000, 0],
        [445_000, 5 * S],
        [450_000, 185_001],
        [455_000, 190_001],
        [460_000, 195_001],
      ],
      [false, false, false, false, true],
    ],
  ])("restarts the series after %s", (_name, samples, expected) => {
    expect(observeAll(samples)).toEqual(expected);
  });

  it("ignores invalid, repeated and out-of-order samples without breaking the series", () => {
    const forecast = new CompactionForecast();
    const observe = (tokens: number, nowMs: number, threshold = THRESHOLD) =>
      forecast.observe({ tokens, threshold, nowMs, cycle: 0 });
    expect(observe(440_000, 0)).toBe(false);
    expect(observe(445_000, 5 * S)).toBe(false);
    expect(observe(Number.NaN, 6 * S)).toBe(false);
    expect(observe(-1, 6 * S)).toBe(false);
    expect(observe(446_000, 6 * S, 0)).toBe(false);
    expect(observe(446_000, Number.NaN)).toBe(false);
    expect(observe(445_000, 7 * S)).toBe(false);
    expect(observe(450_000, 4 * S)).toBe(false);
    // Only the two 1K tokens/second increases remain.
    expect(observe(450_000, 10 * S)).toBe(true);
  });
});

describe("PreparedRollingCompaction", () => {
  afterEach(() => jest.useRealTimers());

  it("runs one request, adopts its summary and reports once with its usage", async () => {
    const generate = jest.fn(async () => ({
      text: "summary",
      usage: usage(450_000),
    }));
    const { opportunity, report } = start(generate);
    await expect(opportunity.take()).resolves.toEqual({
      summary: { text: "summary", usage: usage(450_000) },
    });
    await opportunity.take();
    await opportunity.finish("adopted", { required: true, blockingMs: 12.4 });
    await opportunity.close("finish");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      outcome: "adopted",
      required: true,
      blockingMs: 12,
      usage: usage(450_000),
      preparationMs: expect.any(Number),
    });
  });

  it("revalidates the covered prefix, route and checkpoint and exposes appended messages once", () => {
    const { opportunity } = start(async () => ({
      text: "summary",
      usage: usage(1),
    }));
    const appended = toolTurn("new", "new evidence");
    const current = [...covered, ...appended];
    expect(opportunity.matches(boundary(current))).toBe(true);
    expect(opportunity.newMessages(current)).toEqual(appended);

    // An earlier message changed in place after the snapshot.
    const edited = [
      { role: "user" as const, content: "Audit admin.example.test" },
      ...current.slice(1),
    ];
    expect(opportunity.matches(boundary(edited))).toBe(false);
    expect(opportunity.matches(boundary(current, { route: "other" }))).toBe(
      false,
    );
    expect(
      opportunity.matches(boundary(current, { checkpoint: { id: "x" } })),
    ).toBe(false);
    expect(
      opportunity.matches(boundary(current, { historyEnabled: true })),
    ).toBe(false);
    expect(opportunity.matches(boundary(covered.slice(1)))).toBe(false);
  });

  it("aborts a stale request and reports the late usage it returns", async () => {
    const pending = deferred<never>();
    let signal!: AbortSignal;
    const { opportunity, report } = start(async (abortSignal, discarded) => {
      signal = abortSignal;
      abortSignal.addEventListener("abort", () => {
        discarded(usage(445_000));
        pending.reject(new Error("aborted"));
      });
      return pending.promise;
    });
    opportunity.abort();
    expect(signal.aborted).toBe(true);
    await opportunity.finish("stale", { required: true, blockingMs: 900 });
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "stale",
        required: true,
        blockingMs: 900,
        usage: usage(445_000),
      }),
    );
  });

  it("reports a failed request without relaunching it", async () => {
    const generate = jest.fn(async (_signal: AbortSignal, discarded: any) => {
      discarded(usage(441_000));
      throw new Error("missing_sections");
    });
    const { opportunity, report } = start(generate);
    await expect(opportunity.take()).resolves.toEqual({ outcome: "failed" });
    await opportunity.close("finish");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        required: false,
        blockingMs: 0,
        usage: usage(441_000),
      }),
    );
  });

  it("cancels with the run and reports unknown usage when the response never returns", async () => {
    jest.useFakeTimers();
    const parent = new AbortController();
    const { opportunity, report } = start(() => new Promise(() => {}), {
      parentSignal: parent.signal,
    });
    const waiting = opportunity.take();
    parent.abort();
    await expect(waiting).resolves.toEqual({ outcome: "cancelled" });
    const closed = opportunity.close("finish");
    await jest.advanceTimersByTimeAsync(PREPARED_COMPACTION_DRAIN_MS - 1);
    expect(report).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await closed;
    expect(report).toHaveBeenCalledWith({
      outcome: "cancelled",
      required: false,
      blockingMs: 0,
    });
  });

  it("marks a completed but undemanded preparation unused", async () => {
    const { opportunity, report } = start(async () => ({
      text: "summary",
      usage: usage(450_000),
    }));
    await opportunity.take();
    await opportunity.close("finish");
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "unused", usage: usage(450_000) }),
    );
  });

  it("records the control arm without generating", async () => {
    const generate = jest.fn();
    const { opportunity, report } = start(generate as any, {
      variant: "control",
    });
    await opportunity.finish("failed", { required: true, blockingMs: 30_000 });
    expect(generate).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith({
      outcome: "control",
      required: true,
      blockingMs: 30_000,
    });
  });

  it("keeps waiting beyond the predictive bound when not predictive", async () => {
    jest.useFakeTimers();
    const pending = deferred<{
      text: string;
      usage: ReturnType<typeof usage>;
    }>();
    const { opportunity } = start(() => pending.promise);
    let result: unknown;
    void opportunity.take().then((value) => (result = value));
    await jest.advanceTimersByTimeAsync(
      PREDICTIVE_COMPACTION_DEMAND_WAIT_MS * 3,
    );
    expect(result).toBeUndefined();
    pending.resolve({ text: "summary", usage: usage(450_000) });
    await jest.advanceTimersByTimeAsync(0);
    expect(result).toEqual({
      summary: { text: "summary", usage: usage(450_000) },
    });
  });
});

describe("predictive PreparedRollingCompaction", () => {
  afterEach(() => jest.useRealTimers());

  const appended = toolTurn("new", "new evidence");
  const current = [...covered, ...appended];
  const summary = { text: "summary", usage: usage(450_000) };

  it("defers work until launch, then covers the launch boundary exactly once", async () => {
    const startGenerate = jest.fn(async () => summary);
    const { opportunity, report } = start(startGenerate, {
      predictive: true,
      defer: true,
    });
    expect(opportunity.predictive).toBe(true);
    expect(opportunity.deferred).toBe(true);
    expect(opportunity.matches(boundary(covered))).toBe(false);

    const generate = jest.fn(async () => summary);
    opportunity.launch(boundary(current), generate);
    const relaunch = jest.fn(async () => summary);
    opportunity.launch(boundary(covered), relaunch);

    expect(opportunity.deferred).toBe(false);
    expect(startGenerate).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(relaunch).not.toHaveBeenCalled();
    // The fingerprint is the launch boundary, not the forecast-time one.
    const later = toolTurn("later", "later evidence");
    expect(opportunity.matches(boundary([...current, ...later]))).toBe(true);
    expect(opportunity.newMessages([...current, ...later])).toEqual(later);
    await expect(opportunity.take()).resolves.toEqual({ summary });
    await opportunity.finish("adopted", { required: true, blockingMs: 5 });
    expect(report).toHaveBeenCalledWith({
      outcome: "adopted",
      required: true,
      blockingMs: 5,
      usage: summary.usage,
      preparationMs: expect.any(Number),
    });
  });

  it.each([
    [
      "closed before demand",
      (o: InstanceType<typeof PreparedRollingCompaction>) => o.close("finish"),
    ],
    [
      "finished at demand",
      (o: InstanceType<typeof PreparedRollingCompaction>) =>
        o.finish("stale", { required: true, blockingMs: 40 }),
    ],
  ])(
    "reports a never-launched preparation as skipped when %s",
    async (_name, end) => {
      const generate = jest.fn(async () => summary);
      const { opportunity, report } = start(generate, {
        predictive: true,
        defer: true,
      });
      await end(opportunity);
      expect(opportunity.deferred).toBe(false);
      opportunity.launch(boundary(current), generate);
      expect(generate).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0][0]).toEqual({
        outcome: "skipped",
        required: expect.any(Boolean),
        blockingMs: expect.any(Number),
      });
    },
  );

  it("never launches after an abort or run cancellation", () => {
    const generate = jest.fn(async () => summary);
    const aborted = start(generate, { predictive: true, defer: true });
    aborted.opportunity.abort();
    aborted.opportunity.launch(boundary(current), generate);

    const parent = new AbortController();
    const cancelled = start(generate, {
      predictive: true,
      defer: true,
      parentSignal: parent.signal,
    });
    parent.abort();
    expect(cancelled.opportunity.deferred).toBe(false);
    cancelled.opportunity.launch(boundary(current), generate);
    expect(generate).not.toHaveBeenCalled();
  });

  it("defers only the predictive prepared arm", async () => {
    const generate = jest.fn(async () => summary);
    const ordinary = start(generate, { defer: true });
    expect(ordinary.opportunity.deferred).toBe(false);
    expect(generate).toHaveBeenCalledTimes(1);

    const control = start(generate, {
      variant: "control",
      predictive: true,
      defer: true,
    });
    expect(control.opportunity.deferred).toBe(false);
    await control.opportunity.close("finish");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(control.report).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "control" }),
    );
  });

  it("releases demand after the bound, aborts the request and reports its late usage", async () => {
    jest.useFakeTimers();
    const pending = deferred<{
      text: string;
      usage: ReturnType<typeof usage>;
    }>();
    let signal!: AbortSignal;
    // A transport that ignores abort.
    const { opportunity, report } = start(
      (abortSignal) => {
        signal = abortSignal;
        return pending.promise;
      },
      { predictive: true },
    );
    let result: unknown;
    void opportunity.take().then((value) => (result = value));
    await jest.advanceTimersByTimeAsync(
      PREDICTIVE_COMPACTION_DEMAND_WAIT_MS - 1,
    );
    expect(result).toBeUndefined();
    expect(signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ outcome: "timeout" });
    expect(signal.aborted).toBe(true);

    const finished = opportunity.finish("timeout", {
      required: true,
      blockingMs: PREDICTIVE_COMPACTION_DEMAND_WAIT_MS,
    });
    await jest.advanceTimersByTimeAsync(1_000);
    pending.resolve(summary);
    await finished;
    expect(report).toHaveBeenCalledWith({
      outcome: "timeout",
      timeoutSource: "demand_wait",
      required: true,
      blockingMs: PREDICTIVE_COMPACTION_DEMAND_WAIT_MS,
      usage: summary.usage,
      preparationMs: expect.any(Number),
    });
  });

  it("returns cancelled when the run stops during a bounded wait", async () => {
    jest.useFakeTimers();
    const parent = new AbortController();
    const { opportunity } = start(() => new Promise(() => {}), {
      predictive: true,
      parentSignal: parent.signal,
    });
    const waiting = opportunity.take();
    await jest.advanceTimersByTimeAsync(2_000);
    parent.abort();
    await expect(waiting).resolves.toEqual({ outcome: "cancelled" });
  });

  it("classifies a provider deadline as timeout only for predictive preparations", async () => {
    const deadline = () =>
      Promise.reject(
        Object.assign(new Error("request failed"), {
          cause: Object.assign(new Error("deadline"), { name: "TimeoutError" }),
        }),
      );
    const predictive = start(deadline, { predictive: true });
    await expect(predictive.opportunity.take()).resolves.toEqual({
      outcome: "timeout",
    });
    const ordinary = start(deadline);
    await expect(ordinary.opportunity.take()).resolves.toEqual({
      outcome: "failed",
    });
  });

  it("attributes an immediate preparation's failure to a provider deadline without changing its outcome", async () => {
    const nestedDeadline = () =>
      Promise.reject(
        new AggregateError([
          new Error("connection reset"),
          Object.assign(new Error("request failed"), {
            cause: Object.assign(new Error("deadline"), {
              name: "TimeoutError",
            }),
          }),
        ]),
      );
    const timedOut = start(nestedDeadline);
    await expect(timedOut.opportunity.take()).resolves.toEqual({
      outcome: "failed",
    });
    await timedOut.opportunity.finish("failed", {
      required: true,
      blockingMs: 12,
    });
    expect(timedOut.report).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed", timeoutSource: "provider" }),
    );

    // A failure that never reached demand is reported through close().
    const unused = start(nestedDeadline);
    await unused.opportunity.take();
    await unused.opportunity.close("finish");
    expect(unused.report).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed", timeoutSource: "provider" }),
    );

    // Other provider failures, and stale or cancelled demand after a
    // deadline, carry no timeout source.
    const rejected = start(() =>
      Promise.reject(Object.assign(new Error("bad request"), { status: 400 })),
    );
    await rejected.opportunity.take();
    await rejected.opportunity.finish("failed", {
      required: true,
      blockingMs: 0,
    });
    const stale = start(nestedDeadline);
    await stale.opportunity.take();
    await stale.opportunity.finish("stale", { required: true, blockingMs: 0 });
    const cancelled = start(nestedDeadline);
    await cancelled.opportunity.take();
    await cancelled.opportunity.close("cancel");
    for (const { report } of [rejected, stale, cancelled]) {
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0][0]).not.toHaveProperty("timeoutSource");
    }
    expect(stale.report.mock.calls[0][0].outcome).toBe("stale");
    expect(cancelled.report.mock.calls[0][0].outcome).toBe("cancelled");
  });
});

describe("prepared rolling tail", () => {
  const summaryMessage: UIMessage = {
    id: "summary",
    role: "user",
    parts: [{ type: "text", text: "<context_summary>done</context_summary>" }],
  };
  const continuation: ModelMessage = { role: "user", content: "Continue" };

  it("appends every new tool interaction verbatim exactly once after the summary", async () => {
    const newMessages = [
      ...toolTurn("new-1", `NEW_ONE ${"a".repeat(20_000)}`),
      { role: "user" as const, content: "steer: also check /admin" },
      ...toolTurn("new-2", "NEW_TWO"),
    ];
    const projection = [...covered, ...newMessages];
    const result = await buildCompactedRollingBase({
      compaction: { summaryMessage, userMessageContextTokens: 0 },
      sourceMessages: projection.slice(
        0,
        projection.length - newMessages.length,
      ),
      uncoveredMessages: newMessages,
      comparisonMessages: projection,
      tools: {},
      trailingMessages: [continuation],
    });
    expect(result.effective).toBe(true);
    expect(result.summaryMessageCount).toBe(1);
    expect(result.baseMessages.slice(-newMessages.length - 1)).toEqual([
      ...newMessages,
      continuation,
    ]);
    const serialized = JSON.stringify(result.baseMessages);
    expect(serialized.split("NEW_ONE").length - 1).toBe(1);
    expect(serialized.split("NEW_TWO").length - 1).toBe(1);
  });

  it("keeps a bounded covered tail when the new work is small", async () => {
    const recent = toolTurn("recent", "recent evidence");
    const projection = [...covered, ...recent];
    const newMessages = toolTurn("new", "NEW");
    const result = await buildCompactedRollingBase({
      compaction: { summaryMessage, userMessageContextTokens: 0 },
      sourceMessages: projection,
      uncoveredMessages: newMessages,
      comparisonMessages: [...projection, ...newMessages],
      tools: {},
      trailingMessages: [],
    });
    expect(result.retainedTail.slice(-newMessages.length)).toEqual(newMessages);
    expect(JSON.stringify(result.retainedTail)).toContain("recent evidence");
  });

  it("is ineffective when the new tail alone keeps the context large", async () => {
    const newMessages = toolTurn("huge", "z".repeat(1_000_000));
    const projection = [
      { role: "user" as const, content: "x" },
      ...newMessages,
    ];
    const result = await buildCompactedRollingBase({
      compaction: { summaryMessage, userMessageContextTokens: 0 },
      sourceMessages: projection.slice(
        0,
        projection.length - newMessages.length,
      ),
      uncoveredMessages: newMessages,
      comparisonMessages: projection,
      tools: {},
      trailingMessages: [continuation],
    });
    expect(result.effective).toBe(false);
  });
});
