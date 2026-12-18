import { buildCompactedRollingBase } from "../rolling-context";
import type { ModelMessage, UIMessage } from "ai";

jest.mock("server-only", () => ({}));
jest.mock("@/lib/ai/tools/prompt-serialization", () => ({
  createPromptSerializationTools: () => ({}),
}));

const {
  isPreparedCompactionWindow,
  PreparedRollingCompaction,
  PREPARED_COMPACTION_DRAIN_MS,
}: typeof import("../prepared-compaction") = require("../prepared-compaction");

const { InvalidCompactionSummaryError } =
  require("../startup-compaction") as typeof import("../startup-compaction");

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
    parentSignal = new AbortController().signal,
    promptVariant,
  }: {
    parentSignal?: AbortSignal;
    promptVariant?: "control" | "concise";
  } = {},
) => {
  const report = jest.fn();
  const opportunity = PreparedRollingCompaction.start({
    cycle: 0,
    boundary: boundary(covered),
    parentSignal,
    report,
    generate,
    promptVariant,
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
    // An arbitrary error message never becomes a validation reason.
    expect(report).toHaveBeenCalledWith({
      outcome: "failed",
      failureReason: "error",
      required: false,
      blockingMs: 0,
      usage: usage(441_000),
      preparationMs: expect.any(Number),
    });
  });

  it("attributes a rejected checkpoint only when the preparation itself failed", async () => {
    const reject = (error: unknown) =>
      start(async (_signal, discarded) => {
        discarded(usage(442_000));
        throw error;
      });
    const missing = reject(
      new InvalidCompactionSummaryError("missing_sections", undefined, 3),
    );
    await expect(missing.opportunity.take()).resolves.toEqual({
      outcome: "failed",
    });
    await missing.opportunity.finish("failed", {
      required: true,
      blockingMs: 4,
    });
    expect(missing.report).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        failureReason: "missing_sections",
        missingHeadingCount: 3,
        usage: usage(442_000),
      }),
    );

    const truncated = reject(
      new InvalidCompactionSummaryError("non_stop_finish"),
    );
    await truncated.opportunity.take();
    await truncated.opportunity.close("finish");
    const receipt = truncated.report.mock.calls[0][0];
    expect(receipt).toMatchObject({
      outcome: "failed",
      failureReason: "non_stop_finish",
    });
    expect(receipt).not.toHaveProperty("missingHeadingCount");

    // A failed preparation later superseded at demand is not a failed receipt.
    const stale = reject(
      new InvalidCompactionSummaryError("missing_sections", undefined, 3),
    );
    await stale.opportunity.take();
    await stale.opportunity.finish("stale", { required: true, blockingMs: 0 });
    // The foreground's own failure is not attributed to a running preparation.
    const pending = deferred<never>();
    const running = start(() => pending.promise);
    const finished = running.opportunity.finish("failed", {
      required: true,
      blockingMs: 0,
    });
    pending.reject(new InvalidCompactionSummaryError("empty_summary"));
    await finished;
    for (const { report } of [stale, running]) {
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0][0]).not.toHaveProperty("failureReason");
      expect(report.mock.calls[0][0]).not.toHaveProperty("missingHeadingCount");
    }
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

  it("passes its prompt assignment to the one generation and reports it", async () => {
    const generate = jest.fn(async () => ({
      text: "summary",
      usage: usage(450_000),
    }));
    const { opportunity, report } = start(generate, {
      promptVariant: "concise",
    });
    await opportunity.take();
    await opportunity.close("finish");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.any(Function),
      "concise",
    );
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "unused", promptVariant: "concise" }),
    );
  });

  it("starts no generation and reports no prompt exposure for an already-cancelled run", async () => {
    const parent = new AbortController();
    parent.abort();
    const generate = jest.fn();
    const { opportunity, report } = start(generate as any, {
      parentSignal: parent.signal,
      promptVariant: "concise",
    });
    await expect(opportunity.take()).resolves.toEqual({ outcome: "cancelled" });
    await opportunity.close("finish");
    expect(generate).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ outcome: "cancelled" });
    expect(report.mock.calls[0][0]).not.toHaveProperty("promptVariant");
  });

  it("starts nothing for a boundary it cannot fingerprint", () => {
    const generate = jest.fn();
    const circular: Record<string, unknown> = { role: "user", content: "x" };
    circular.providerOptions = { self: circular };
    const unserializable = [circular] as unknown as ModelMessage[];
    expect(
      PreparedRollingCompaction.start({
        cycle: 0,
        boundary: boundary(unserializable),
        parentSignal: new AbortController().signal,
        report: jest.fn(),
        generate,
      }),
    ).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
  });

  it("reports a provider deadline as a failure with a provider timeout source", async () => {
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
      expect.objectContaining({
        outcome: "failed",
        timeoutSource: "provider",
        failureReason: "timeout",
      }),
    );

    // A failure that never reached demand is reported through close().
    const unused = start(nestedDeadline);
    await unused.opportunity.take();
    await unused.opportunity.close("finish");
    expect(unused.report).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        timeoutSource: "provider",
        failureReason: "timeout",
      }),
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
    expect(rejected.report.mock.calls[0][0].failureReason).toBe("error");
    for (const { report } of [stale, cancelled])
      expect(report.mock.calls[0][0]).not.toHaveProperty("failureReason");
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
