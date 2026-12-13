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
  }: {
    variant?: "control" | "prepared";
    parentSignal?: AbortSignal;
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
