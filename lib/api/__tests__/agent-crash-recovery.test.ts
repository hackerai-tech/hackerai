import { serialize, deserialize } from "node:v8";
import { ReadableStream } from "node:stream/web";
import { readUIMessageStream, UIMessageStreamError } from "ai";
import { recoverCrashedAgentRun } from "../agent-crash-recovery";
import { AgentCrashRecoveryReplayLimitError } from "../agent-crash-recovery-error";

const mockHistoryAccess = jest.fn();
jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: (...args: unknown[]) =>
    mockHistoryAccess(...args),
}));
const mockRead = jest.fn();
const mockSave = jest.fn();
jest.mock("@trigger.dev/sdk", () => ({
  streams: { read: (...args: unknown[]) => mockRead(...args) },
}));
jest.mock("@/lib/db/actions", () => ({
  saveMessage: (...args: unknown[]) => mockSave(...args),
}));

// Real SDK reducer; tests may only observe its finish outcome or interpose on
// its already reduced output chunks.
const mockReducerOutput: {
  wrap?: (output: ReadableStream<any>) => ReadableStream<any>;
} = {};
const mockFinishOutcomes: string[] = [];
jest.mock("ai", () => {
  const actual = jest.requireActual("ai");
  return {
    ...actual,
    createUIMessageStream: (options: any) => {
      const output = actual.createUIMessageStream({
        ...options,
        onFinish: (event: any) => {
          mockFinishOutcomes.push(event.outcome.status);
          return options.onFinish?.(event);
        },
      });
      return mockReducerOutput.wrap ? mockReducerOutput.wrap(output) : output;
    },
  };
});

globalThis.structuredClone = (value) => deserialize(serialize(value));

const input = {
  chatId: "chat",
  userId: "owner",
  runId: "run",
  metadata: { chatId: "chat", userId: "owner" },
};
const stream = (chunks: unknown[]) =>
  new ReadableStream({
    start(c) {
      chunks.forEach((x) => c.enqueue(x));
      c.close();
    },
  });
const text = (id: string, value: string) => [
  { type: "start", messageId: id },
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: value },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockSave.mockResolvedValue(null);
  mockReducerOutput.wrap = undefined;
  mockFinishOutcomes.length = 0;
});

it("recovers separate assistant IDs, completed tool results and interrupted progress without executing tools", async () => {
  mockRead.mockResolvedValue(
    stream([
      ...text("first", "Saved answer"),
      { type: "text-end", id: "text" },
      { type: "finish" },
      { type: "start", messageId: "second" },
      {
        type: "tool-input-available",
        toolCallId: "done",
        toolName: "terminal",
        input: { command: "fixture" },
      },
      {
        type: "tool-output-available",
        toolCallId: "done",
        output: "completed fixture",
      },
      {
        type: "tool-input-available",
        toolCallId: "unknown",
        toolName: "terminal",
        input: { command: "fixture2" },
      },
      { type: "data-agent-heartbeat", data: { timestamp: 1 } },
    ]),
  );
  expect(await recoverCrashedAgentRun(input)).toBe("recovered");
  expect(mockSave).toHaveBeenCalledTimes(2);
  expect(mockSave.mock.calls[0][0]).toMatchObject({
    message: { id: "first", parts: [{ type: "text", text: "Saved answer" }] },
    expectedActiveTriggerRunId: "run",
  });
  const second = mockSave.mock.calls[1][0];
  expect(second.message.parts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        toolCallId: "done",
        state: "output-available",
        output: "completed fixture",
      }),
      expect.objectContaining({
        toolCallId: "unknown",
        state: "input-available",
      }),
    ]),
  );
  expect(
    second.message.parts.some((p: any) => p.type === "data-agent-heartbeat"),
  ).toBe(false);
});

it("rejects wrong-owner metadata before reading or writing", async () => {
  await expect(
    recoverCrashedAgentRun({
      ...input,
      metadata: { chatId: "other", userId: "owner" },
    }),
  ).rejects.toThrow();
  expect(mockRead).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
});

it("does not persist a prefix when the retained stream fails", async () => {
  mockRead.mockResolvedValue(
    new ReadableStream({
      start(c) {
        text("first", "prefix").forEach((x) => c.enqueue(x));
        c.error(new Error("fixture read failure"));
      },
    }),
  );
  await expect(recoverCrashedAgentRun(input)).rejects.toThrow();
  expect(mockSave).not.toHaveBeenCalled();
});

const serializedBytes = (records: unknown[]) =>
  records.reduce<number>(
    (sum, record) =>
      record === undefined
        ? sum
        : sum + Buffer.byteLength(JSON.stringify(record), "utf8"),
    0,
  );

it("does not save a partial replay when its request-wide byte budget is exceeded", async () => {
  // Valid UI control/error records count toward the cap even though the
  // reducer discards them; the diagnostic must attribute those bytes.
  const discarded = [
    { type: "data-agent-heartbeat", data: { timestamp: 1 } },
    // Non-ASCII so UTF-8 bytes differ from JavaScript string length.
    { type: "error", errorText: "private provider échec" },
  ];
  expect(serializedBytes(discarded)).toBeGreaterThan(
    JSON.stringify(discarded[0]).length + JSON.stringify(discarded[1]).length,
  );
  const prefix = [
    undefined,
    ...discarded,
    ...text("first", "x".repeat(4 * 1024 * 1024)),
    { type: "start", messageId: "second" },
    { type: "text-start", id: "text" },
  ];
  const crossing = {
    type: "text-delta",
    id: "text",
    delta: "private" + "x".repeat(4 * 1024 * 1024),
  };
  mockRead.mockResolvedValue(stream([...prefix, crossing]));
  const error = await recoverCrashedAgentRun(input).catch((e) => e);
  expect(error).toBeInstanceOf(AgentCrashRecoveryReplayLimitError);
  expect(error.message).toBe("Agent crash recovery replay budget exceeded");
  expect(error.reason).toBe("replay_byte_limit");
  expect(error.context).toEqual({
    replay_limit_diagnostic_version: 1,
    replay_prefix_bytes: serializedBytes(prefix),
    replay_discarded_prefix_bytes: serializedBytes(discarded),
    replay_prefix_record_count: prefix.length,
    replay_crossing_record_bytes: serializedBytes([crossing]),
  });
  expect(error.context.replay_prefix_bytes).toBeLessThanOrEqual(
    8 * 1024 * 1024,
  );
  expect(JSON.stringify(error.context)).not.toContain("private");
  expect(mockSave).not.toHaveBeenCalled();
});

it("rejects one oversized boundary record before validating it, reporting only its saturated size", async () => {
  const start = { type: "start", messageId: "first" };
  // Schema-invalid on purpose: the byte cap must win before validation, and
  // the unvalidated record's type/content must not reach the diagnostic.
  const crossing = {
    type: "private-unvalidated",
    payload: "x".repeat(8 * 1024 * 1024 + 64),
  };
  mockRead.mockResolvedValue(stream([start, crossing]));
  const error = await recoverCrashedAgentRun(input).catch((e) => e);
  expect(error).toBeInstanceOf(AgentCrashRecoveryReplayLimitError);
  expect(error.context).toEqual({
    replay_limit_diagnostic_version: 1,
    replay_prefix_bytes: serializedBytes([start]),
    replay_discarded_prefix_bytes: 0,
    replay_prefix_record_count: 1,
    replay_crossing_record_bytes: 8 * 1024 * 1024 + 1,
  });
  expect(JSON.stringify(error.context)).not.toContain("private");
  expect(mockSave).not.toHaveBeenCalled();
});

it("stops at the coalesced chunk cap with a typed, payload-free limit error", async () => {
  // 4,097 non-coalescing chunks (alternating text part IDs) plus one discarded
  // control record. The cap must stop the immutable replay before reduction.
  const records = [
    { type: "data-agent-heartbeat", data: { timestamp: 1 } },
    { type: "start", messageId: "private-message-id" },
    ...Array.from({ length: 4096 }, (_, n) => ({
      type: "text-delta",
      id: `private-part-${n % 2}`,
      delta: "private",
    })),
  ];
  mockRead.mockResolvedValue(stream(records));
  const error = await recoverCrashedAgentRun(input).catch((e) => e);
  expect(error).toBeInstanceOf(AgentCrashRecoveryReplayLimitError);
  expect(error.message).toBe("Agent crash recovery chunk budget exceeded");
  expect(error.reason).toBe("replay_chunk_limit");
  expect(error.context).toEqual({
    replay_limit_diagnostic_version: 1,
    replay_accepted_chunk_count: 4096,
    replay_record_count: records.length,
    replay_bytes: serializedBytes(records),
    replay_discarded_prefix_bytes: serializedBytes([records[0]]),
    replay_message_count: 1,
    // The crossing text delta is not accepted: 4,095 deltas plus `start`.
    replay_accepted_tool_chunks_v1: 0,
    replay_accepted_tool_input_deltas_v1: 0,
    replay_accepted_step_boundaries_v1: 0,
    replay_accepted_content_deltas_v1: 4095,
  });
  expect(JSON.stringify(error.context)).not.toContain("private");
  expect(mockSave).not.toHaveBeenCalled();
});

it("attributes the accepted chunk-cap prefix to tools, steps and content deltas across messages", async () => {
  // Coalesced runs count once, discarded records and the crossing tool input
  // delta not at all, and both message groups contribute.
  const first = [
    { type: "start", messageId: "private-first" },
    { type: "start-step" }, // step 1
    { type: "reasoning-start", id: "private-reasoning" },
    { type: "reasoning-delta", id: "private-reasoning", delta: "private" }, // delta 1
    { type: "reasoning-delta", id: "private-reasoning", delta: "private" },
    { type: "text-start", id: "private-text" },
    { type: "text-delta", id: "private-text", delta: "private" }, // delta 2
    { type: "text-delta", id: "private-text", delta: "private" },
    {
      type: "tool-input-start",
      toolCallId: "private-call",
      toolName: "private-tool",
    }, // tool 1
    ...Array.from({ length: 3 }, () => ({
      type: "tool-input-delta",
      toolCallId: "private-call",
      inputTextDelta: "private",
    })), // tool 2, input delta 1 (three raw deltas)
    {
      type: "tool-input-available",
      toolCallId: "private-call",
      toolName: "private-tool",
      input: { command: "private" },
    }, // tool 3
    {
      type: "tool-output-available",
      toolCallId: "private-call",
      output: "private",
    }, // tool 4
    { type: "finish-step" }, // step 2
    { type: "finish" },
  ];
  const discarded = { type: "data-agent-heartbeat", data: { timestamp: 1 } };
  const secondStart = [
    { type: "start", messageId: "private-second" },
    { type: "start-step" }, // step 3
    // Interleaved parallel calls fragment into separate retained deltas; only
    // the adjacent repeat coalesces, and an empty fragment still takes a chunk.
    ...[
      ["private-a", "private"], // tool 5, input delta 2
      ["private-a", "private"],
      ["private-b", ""], // tool 6, input delta 3
      ["private-a", "private"], // tool 7, input delta 4
    ].map(([toolCallId, inputTextDelta]) => ({
      type: "tool-input-delta",
      toolCallId,
      inputTextDelta,
    })),
  ];
  // Accepted so far: 12 coalesced chunks in the first message, 5 in the second.
  const filler = Array.from({ length: 4096 - 17 }, (_, n) => ({
    type: "text-delta",
    id: `private-filler-${n % 2}`,
    delta: "private",
  }));
  const crossing = {
    type: "tool-input-delta",
    toolCallId: "private-crossing",
    inputTextDelta: "private",
  };
  const records = [...first, discarded, ...secondStart, ...filler, crossing];
  mockRead.mockResolvedValue(stream(records));
  const error = await recoverCrashedAgentRun(input).catch((e) => e);
  expect(error).toBeInstanceOf(AgentCrashRecoveryReplayLimitError);
  expect(error.reason).toBe("replay_chunk_limit");
  expect(error.context).toEqual({
    replay_limit_diagnostic_version: 1,
    replay_accepted_chunk_count: 4096,
    replay_record_count: records.length,
    replay_bytes: serializedBytes(records),
    replay_discarded_prefix_bytes: serializedBytes([discarded]),
    replay_message_count: 2,
    replay_accepted_tool_chunks_v1: 7,
    replay_accepted_tool_input_deltas_v1: 4,
    replay_accepted_step_boundaries_v1: 3,
    replay_accepted_content_deltas_v1: 2 + filler.length,
  });
  expect(JSON.stringify(error.context)).not.toContain("private");
  expect(mockSave).not.toHaveBeenCalled();
});

it("stops persistence if a newer run acquired the chat", async () => {
  mockRead.mockResolvedValue(
    stream([...text("first", "one"), ...text("second", "two")]),
  );
  mockSave.mockResolvedValueOnce("stale_run");
  expect(await recoverCrashedAgentRun(input)).toBe("stale");
  expect(mockSave).toHaveBeenCalledTimes(1);
});

it("propagates failed persistence so callers retain the run association", async () => {
  mockRead.mockResolvedValue(stream(text("first", "progress")));
  mockSave.mockRejectedValueOnce(new Error("fixture persistence failure"));
  await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
    "fixture persistence failure",
  );
});

it("does not read or persist progress when history access is blocked", async () => {
  mockHistoryAccess.mockRejectedValueOnce(new Error("fixture history blocked"));
  await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
    "fixture history blocked",
  );
  expect(mockRead).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
});

it("drains control records and coalesced token deltas without retaining UI control events", async () => {
  mockRead.mockResolvedValue(
    stream([
      undefined,
      { type: "data-agent-run-correlation", data: { token: "fixture" } },
      { type: "start", messageId: "first" },
      { type: "text-start", id: "text" },
      ...Array.from({ length: 5000 }, () => ({
        type: "text-delta",
        id: "text",
        delta: "a",
      })),
    ]),
  );
  await recoverCrashedAgentRun(input);
  expect(mockSave.mock.calls[0][0].message.parts).toEqual([
    expect.objectContaining({ type: "text", text: "a".repeat(5000) }),
  ]);
});

it("rejects a truncated message prefix without writing any progress", async () => {
  mockRead.mockResolvedValue(
    stream([
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "missing start" },
    ]),
  );
  await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
    "message boundary",
  );
  expect(mockSave).not.toHaveBeenCalled();
});

it.each([
  { type: "text-delta", id: "private-part-id", delta: "private transcript" },
  {
    type: "tool-output-available",
    toolCallId: "private-tool-id",
    output: "private transcript",
  },
])(
  "diagnoses invalid $type ordering without leaking stream material",
  async (chunk) => {
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockRead.mockResolvedValue(
        stream([{ type: "start", messageId: "private-message-id" }, chunk]),
      );
      await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
        "Agent crash recovery message reconstruction failed",
      );
      expect(mockSave).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledTimes(1);
      const diagnostic = JSON.parse(warning.mock.calls[0][0]);
      expect(diagnostic).toMatchObject({
        event: "agent_crash_reconstruction_failed",
        reason: "invalid_stream_state",
        chunk_type:
          chunk.type === "text-delta" ? "text-delta" : "tool-invocation",
        trigger_run_id: "run",
        record_count: 2,
        message_count: 1,
        coalesced_chunk_count: 2,
      });
      expect(diagnostic.replay_bytes).toBeGreaterThan(0);
      expect(JSON.stringify(diagnostic)).not.toContain("private");
    } finally {
      warning.mockRestore();
    }
  },
);

it("distinguishes the replay deadline during reconstruction without writing", async () => {
  let now = 0;
  const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  const clone = jest
    .spyOn(globalThis, "structuredClone")
    .mockImplementation((value) => {
      now = 15001;
      return deserialize(serialize(value));
    });
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mockRead.mockResolvedValue(stream(text("first", "private transcript")));
    await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    expect(mockSave).not.toHaveBeenCalled();
    expect(JSON.parse(warning.mock.calls[0][0])).toMatchObject({
      reason: "deadline_exceeded",
      chunk_type: null,
      elapsed_ms: 15001,
    });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
  } finally {
    clock.mockRestore();
    clone.mockRestore();
    warning.mockRestore();
  }
});

it("keeps unknown reducer errors private even when diagnostics fail", async () => {
  const clone = jest
    .spyOn(globalThis, "structuredClone")
    .mockImplementation(() => {
      throw new Error("private reducer failure");
    });
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {
    throw new Error("private logger failure");
  });
  try {
    mockRead.mockResolvedValue(stream(text("first", "private transcript")));
    await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    expect(mockSave).not.toHaveBeenCalled();
    expect(JSON.parse(warning.mock.calls[0][0])).toMatchObject({
      reason: "unknown",
      chunk_type: null,
    });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
  } finally {
    clone.mockRestore();
    warning.mockRestore();
  }
});

it("does not log an unrecognized SDK chunk category or its private error fields", async () => {
  const clone = jest
    .spyOn(globalThis, "structuredClone")
    .mockImplementation(() => {
      throw new UIMessageStreamError({
        chunkType: "private-category",
        chunkId: "private-part-id",
        message: "private reducer failure",
      });
    });
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mockRead.mockResolvedValue(stream(text("first", "private transcript")));
    await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    expect(mockSave).not.toHaveBeenCalled();
    expect(JSON.parse(warning.mock.calls[0][0])).toMatchObject({
      reason: "invalid_stream_state",
      chunk_type: "other",
    });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
  } finally {
    clone.mockRestore();
    warning.mockRestore();
  }
});

it("does not treat the global deadline's clean abort as a successful replay", async () => {
  jest.useFakeTimers();
  try {
    mockRead.mockImplementation(
      async (_run, _key, options) =>
        new ReadableStream({
          start(c) {
            text("first", "prefix").forEach((x) => c.enqueue(x));
            options.signal.addEventListener("abort", () => c.close(), {
              once: true,
            });
          },
        }),
    );
    const pending = recoverCrashedAgentRun(input);
    const assertion = expect(pending).rejects.toThrow("timed out");
    await jest.advanceTimersByTimeAsync(15000);
    await assertion;
    expect(mockSave).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it("enforces the message budget across the whole replay", async () => {
  mockRead.mockResolvedValue(
    stream(
      Array.from({ length: 17 }, (_, n) =>
        text("message-" + n, "fixture"),
      ).flat(),
    ),
  );
  await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
    "message boundary",
  );
  expect(mockSave).not.toHaveBeenCalled();
});

it("emits a bounded recovery receipt without transcript content", async () => {
  const log = jest.spyOn(console, "info").mockImplementation(() => {});
  try {
    mockRead.mockResolvedValue(
      stream(text("first", "private fixture content")),
    );
    await recoverCrashedAgentRun(input);
    expect(log).toHaveBeenCalledTimes(1);
    const receipt = JSON.parse(log.mock.calls[0][0]);
    expect(receipt).toMatchObject({
      event: "agent_crash_progress_recovered",
      trigger_run_id: "run",
      message_count: 1,
      record_count: 3,
    });
    expect(JSON.stringify(receipt)).not.toContain("private fixture content");
  } finally {
    log.mockRestore();
  }
});

it("propagates the request deadline into a pending save without a success receipt", async () => {
  jest.useFakeTimers();
  const log = jest.spyOn(console, "info").mockImplementation(() => {});
  try {
    mockRead.mockResolvedValue(stream(text("first", "progress")));
    mockSave.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        ),
    );
    const pending = recoverCrashedAgentRun(input);
    const rejected = expect(pending).rejects.toBeDefined();
    await jest.advanceTimersByTimeAsync(15000);
    await rejected;
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    jest.useRealTimers();
  }
});

it("fails closed when the access preflight never settles", async () => {
  jest.useFakeTimers();
  try {
    mockHistoryAccess.mockImplementationOnce(() => new Promise(() => {}));
    const pending = recoverCrashedAgentRun(input);
    const rejected = expect(pending).rejects.toThrow("timed out");
    await jest.advanceTimersByTimeAsync(15000);
    await rejected;
    expect(mockRead).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

// Tool-heavy, interrupted turn near the coalesced chunk budget: every tool
// call is its own step, with its input and output, and the last call crashed.
const toolHeavy = (tools: number) => [
  { type: "start", messageId: "tool-heavy" },
  ...Array.from({ length: tools }, (_, n) => [
    { type: "start-step" },
    {
      type: "tool-input-available",
      toolCallId: "call-" + n,
      toolName: "terminal",
      input: { command: "fixture " + n },
    },
    {
      type: "tool-output-available",
      toolCallId: "call-" + n,
      output: "fixture output " + n,
    },
  ]).flat(),
  { type: "start-step" },
  {
    type: "tool-input-available",
    toolCallId: "call-crashed",
    toolName: "terminal",
    input: { command: "fixture crashed" },
  },
];

it("reconstructs a tool-heavy replay without cloning the message per chunk", async () => {
  // Deterministic clone cost proportional to the parts being cloned. The
  // per-chunk snapshot reducer is quadratic here and crosses the 15s deadline
  // (about 35 simulated seconds); one final copy costs a few milliseconds.
  const CLONE_MS_PER_PART = 0.01;
  const records = toolHeavy(1329);
  expect(records.length).toBe(3990);
  let now = 0;
  const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  const clone = jest
    .spyOn(globalThis, "structuredClone")
    .mockImplementation((value: any) => {
      now += CLONE_MS_PER_PART * (value?.parts?.length ?? 1);
      return deserialize(serialize(value));
    });
  const log = jest.spyOn(console, "info").mockImplementation(() => {});
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mockRead.mockResolvedValue(stream(records));
    expect(await recoverCrashedAgentRun(input)).toBe("recovered");
    expect(warning).not.toHaveBeenCalled();
    expect(mockSave).toHaveBeenCalledTimes(1);
    const { message } = mockSave.mock.calls[0][0];
    expect(message.id).toBe("tool-heavy");
    expect(message.parts).toHaveLength(2 * 1330);
    expect(message.parts.at(-1)).toMatchObject({
      toolCallId: "call-crashed",
      state: "input-available",
    });
    expect(
      message.parts.filter((p: any) => p.state === "output-available"),
    ).toHaveLength(1329);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      record_count: 3990,
      message_count: 1,
    });
    expect(now).toBeLessThan(1000);
  } finally {
    clock.mockRestore();
    clone.mockRestore();
    log.mockRestore();
    warning.mockRestore();
  }
});

// The previous reconstruction: the last snapshot from readUIMessageStream.
const snapshotOracle = async (records: unknown[]) => {
  const groups: unknown[][] = [];
  for (const record of structuredClone(records)) {
    const type = (record as { type?: string } | undefined)?.type;
    if (!type || type.startsWith("data-") || type === "error") continue;
    if (type === "start") groups.push([]);
    groups.at(-1)!.push(record);
  }
  const messages = [];
  for (const group of groups) {
    let latest;
    for await (const message of readUIMessageStream({
      stream: stream(group) as any,
      terminateOnError: true,
    }))
      latest = message;
    messages.push(latest);
  }
  return messages;
};

it.each([
  {
    name: "mixed parts with a trailing unpublished step",
    records: [
      undefined,
      { type: "start", messageId: "mixed", messageMetadata: { a: 1 } },
      { type: "start-step" },
      { type: "reasoning-start", id: "r" },
      { type: "reasoning-delta", id: "r", delta: "think " },
      { type: "reasoning-delta", id: "r", delta: "more" },
      { type: "reasoning-end", id: "r" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "Hello" },
      { type: "data-agent-heartbeat", data: { timestamp: 1 } },
      { type: "text-delta", id: "t", delta: " world" },
      { type: "text-end", id: "t" },
      { type: "tool-input-start", toolCallId: "a", toolName: "terminal" },
      { type: "tool-input-delta", toolCallId: "a", inputTextDelta: '{"comm' },
      {
        type: "tool-input-delta",
        toolCallId: "a",
        inputTextDelta: 'and":"x"}',
      },
      {
        type: "tool-input-available",
        toolCallId: "a",
        toolName: "terminal",
        input: { command: "x" },
      },
      { type: "tool-output-available", toolCallId: "a", output: { ok: 1 } },
      { type: "source-url", sourceId: "s", url: "https://example.test/" },
      {
        type: "file",
        url: "https://example.test/f.png",
        mediaType: "image/png",
      },
      { type: "finish-step" },
      { type: "start-step" },
      {
        type: "tool-input-available",
        toolCallId: "b",
        toolName: "fixture_dynamic",
        input: {},
        dynamic: true,
      },
      { type: "tool-output-error", toolCallId: "b", errorText: "fixture" },
      { type: "error", errorText: "provider retry" },
      { type: "message-metadata", messageMetadata: { b: 2 } },
      { type: "text-start", id: "u" },
      { type: "text-delta", id: "u", delta: "interrupted" },
      { type: "finish-step" },
      { type: "start-step" },
    ],
  },
  {
    name: "a valid abort after a completed and an interrupted message",
    records: [
      ...text("done", "complete"),
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
      { type: "start", messageId: "aborted" },
      { type: "start-step" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "partial" },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "abort" },
    ],
  },
  {
    name: "a published step boundary followed by an earlier active part",
    records: [
      ...text("published", "before"),
      { type: "start-step" },
      { type: "text-delta", id: "text", delta: " after" },
      { type: "start-step" },
    ],
  },
])(
  "persists exactly the former final snapshot for $name",
  async ({ records }) => {
    const expected = await snapshotOracle(records);
    mockRead.mockResolvedValue(stream(structuredClone(records)));
    expect(await recoverCrashedAgentRun(input)).toBe("recovered");
    expect(mockSave.mock.calls.map(([call]) => call.message)).toStrictEqual(
      expected,
    );
    expect(mockSave.mock.calls.map(([call]) => call.wasAborted)).toEqual(
      expected.map(() => true),
    );
    expect(
      mockFinishOutcomes.every((s) => s === "unknown" || s === "aborted"),
    ).toBe(true);
  },
);

// Pass reduced chunks through, with a hook after each one.
const interpose =
  (afterChunk: (count: number) => "continue" | "end" | "stall") =>
  (output: ReadableStream<any>) => {
    const reader = output.getReader();
    let count = 0;
    return new ReadableStream(
      {
        async pull(c) {
          const next = await reader.read();
          if (next.done) return c.close();
          c.enqueue(next.value);
          const action = afterChunk(++count);
          if (action === "end") {
            // Cancels the SDK reducer, which still reports a finish.
            await reader.cancel();
            c.close();
          } else if (action === "stall") await new Promise(() => {});
        },
        cancel: () => reader.cancel(),
      },
      { highWaterMark: 0 },
    );
  };

it("checks the deadline after each reduced chunk and stops reducing", async () => {
  let now = 0;
  let reduced = 0;
  const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mockReducerOutput.wrap = interpose((count) => {
      reduced = count;
      if (count === 3) now = 15001;
      return "continue";
    });
    mockRead.mockResolvedValue(stream(toolHeavy(500)));
    await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    expect(reduced).toBe(3);
    expect(mockSave).not.toHaveBeenCalled();
    expect(JSON.parse(warning.mock.calls[0][0])).toMatchObject({
      reason: "deadline_exceeded",
      chunk_type: null,
      elapsed_ms: 15001,
    });
  } finally {
    clock.mockRestore();
    warning.mockRestore();
  }
});

it("does not accept a canceled reduction's finish as a complete message", async () => {
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mockReducerOutput.wrap = interpose((count) =>
      count === 2 ? "end" : "continue",
    );
    mockRead.mockResolvedValue(stream(text("first", "private transcript")));
    await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    // The SDK did report a non-failed finish for the canceled reduction.
    expect(mockFinishOutcomes).toEqual(["unknown"]);
    expect(mockSave).not.toHaveBeenCalled();
    expect(JSON.parse(warning.mock.calls[0][0])).toMatchObject({
      reason: "incomplete_reconstruction",
      chunk_type: null,
    });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private");
  } finally {
    warning.mockRestore();
  }
});

it("cancels a stalled reduction at the request deadline without saving", async () => {
  jest.useFakeTimers();
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  const log = jest.spyOn(console, "info").mockImplementation(() => {});
  try {
    mockReducerOutput.wrap = interpose((count) =>
      count === 2 ? "stall" : "continue",
    );
    mockRead.mockResolvedValue(stream(text("first", "progress")));
    const pending = recoverCrashedAgentRun(input);
    const rejected = expect(pending).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    await jest.advanceTimersByTimeAsync(15000);
    await rejected;
    expect(mockSave).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(JSON.parse(warning.mock.calls[0][0])).toMatchObject({
      reason: "deadline_exceeded",
    });
  } finally {
    warning.mockRestore();
    log.mockRestore();
    jest.useRealTimers();
  }
});

it("reports a reducer failure as a failed outcome and never as success", async () => {
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mockRead.mockResolvedValue(
      stream([
        ...text("first", "progress"),
        { type: "tool-output-available", toolCallId: "missing", output: "x" },
      ]),
    );
    await expect(recoverCrashedAgentRun(input)).rejects.toThrow(
      "Agent crash recovery message reconstruction failed",
    );
    expect(mockFinishOutcomes).not.toContain("unknown");
    expect(mockSave).not.toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});
