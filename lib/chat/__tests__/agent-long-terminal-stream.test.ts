import {
  hasRecentAgentLongStreamChunk,
  QUIET_STREAM_STATUS_POLL_AFTER_MS,
  QUIET_STREAM_STATUS_POLL_INTERVAL_MS,
  resumeAgentLongStream,
} from "../agent-long-transport";
import { AGENT_UI_STREAM_END_PART_TYPE } from "../agent-ui-stream-end";
import { fetchWithErrorHandlers } from "@/lib/utils";
import {
  readTriggerRunStream,
  retrieveTriggerRunStatus,
} from "../trigger-browser-realtime";

jest.mock("@/lib/utils", () => ({ fetchWithErrorHandlers: jest.fn() }));
jest.mock("../trigger-browser-realtime", () => ({
  readTriggerRunStream: jest.fn(),
  retrieveTriggerRunStatus: jest.fn(),
}));

const responseDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "Response",
);
const { Response: FetchResponse } = jest.requireActual(
  "next/dist/compiled/@edge-runtime/primitives/fetch",
);
beforeAll(() =>
  Object.defineProperty(globalThis, "Response", {
    configurable: true,
    value: FetchResponse,
  }),
);
afterAll(() => {
  if (responseDescriptor)
    Object.defineProperty(globalThis, "Response", responseDescriptor);
  else Reflect.deleteProperty(globalThis, "Response");
});

afterEach(() => {
  jest.useRealTimers();
  jest.resetAllMocks();
});

it.each(["abort", "error"])(
  "stops the actual browser transport at %s and preserves the preceding partial text",
  async (type) => {
    const terminal =
      type === "abort" ? { type } : { type, errorText: "visible failure" };
    const chunks = [
      { type: "start", messageId: "owned-message" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "partial" },
      terminal,
      { type: "text-delta", id: "text", delta: "late text must not publish" },
      { type: "finish" },
      { type: "data-late", data: "late metadata must not publish" },
    ];
    const next = jest.fn(async () => ({
      done: false as const,
      value: chunks.shift(),
    }));
    jest.mocked(readTriggerRunStream).mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next }),
    } as ReturnType<typeof readTriggerRunStream>);
    jest.mocked(retrieveTriggerRunStatus).mockResolvedValue("EXECUTING");
    jest.mocked(fetchWithErrorHandlers).mockResolvedValue(
      new Response(
        JSON.stringify({
          runId: "owned-run",
          publicAccessToken: "controlled-token",
        }),
      ),
    );
    const onClosed = jest.fn();
    const response = await resumeAgentLongStream(
      "https://qa.invalid/api/agent/resume?chatId=owned-chat",
      undefined,
      onClosed,
    );
    const frames = (await response.text())
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.slice(6)));
    expect(frames).toEqual([
      { type: "start", messageId: "owned-message" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "partial" },
      terminal,
    ]);
    expect(next).toHaveBeenCalledTimes(4);
    expect(onClosed).toHaveBeenCalledWith("owned-run");
    expect(retrieveTriggerRunStatus).not.toHaveBeenCalled();
  },
);

describe("agent-long-transport status polling consolidation", () => {
  function createPushStream() {
    let pendingResolve:
      ((result: IteratorResult<unknown, undefined>) => void) | null = null;
    const queue: Array<IteratorResult<unknown, undefined>> = [];
    const push = (value: unknown) => {
      const item: IteratorResult<unknown, undefined> = { done: false, value };
      if (pendingResolve) {
        const resolve = pendingResolve;
        pendingResolve = null;
        resolve(item);
      } else {
        queue.push(item);
      }
    };
    const end = () => {
      const item: IteratorResult<unknown, undefined> = {
        done: true,
        value: undefined,
      };
      if (pendingResolve) {
        const resolve = pendingResolve;
        pendingResolve = null;
        resolve(item);
      } else {
        queue.push(item);
      }
    };
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const queued = queue.shift();
          if (queued) return Promise.resolve(queued);
          return new Promise<IteratorResult<unknown, undefined>>((resolve) => {
            pendingResolve = resolve;
          });
        },
        return: async () => {
          end();
          return { done: true as const, value: undefined };
        },
      }),
    };
    return { iterable, push, end };
  }

  const setupResume = (runId: string) => {
    jest.mocked(fetchWithErrorHandlers).mockResolvedValue(
      new Response(
        JSON.stringify({
          runId,
          publicAccessToken: "controlled-token",
        }),
      ),
    );
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  function resumePending(chunks: unknown[], signal?: AbortSignal) {
    setupResume("run-pending");
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    let rejectRead!: (error: Error) => void;
    const pending = new Promise<IteratorResult<unknown>>((_, reject) => {
      rejectRead = reject;
    });
    const release = jest.fn(async () => ({ done: true, value: undefined }));
    jest.mocked(readTriggerRunStream).mockReturnValue({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (chunks.length)
            return Promise.resolve({ done: false, value: chunks.shift() });
          markWaiting();
          return pending;
        },
        // A transport closing does not necessarily settle its in-flight read.
        return: release,
      }),
    } as ReturnType<typeof readTriggerRunStream>);
    const closed = jest.fn();
    const response = resumeAgentLongStream(
      "https://qa.invalid/api/agent/resume?chatId=pending",
      { signal },
      closed,
    );
    return { response, closed, release, rejectRead, waiting, pending };
  }

  it("keeps reactions on long-lived promises bounded across 4096 reads", async () => {
    const controller = new AbortController();
    const chunks = Array.from({ length: 4096 }, () => null);
    const stream = resumePending(chunks, controller.signal);
    const response = await stream.response;
    const then = jest.spyOn(Promise.prototype, "then");
    try {
      // Observe repeated registrations on the same promise, not elapsed time
      // or heap size. The iterator creates a fresh promise for each chunk.
      await stream.waiting;
      expect(chunks).toHaveLength(0);
      const counts = new Map<unknown, number>();
      for (const promise of then.mock.contexts) {
        counts.set(promise, (counts.get(promise) ?? 0) + 1);
      }
      expect(Math.max(...counts.values())).toBe(1);
    } finally {
      then.mockRestore();
      controller.abort();
      await response.text();
    }
  });

  it.each(["stop", "cancel", "drain"])(
    "cleans up a pending step on %s and observes a late read rejection",
    async (reason) => {
      jest.useFakeTimers({
        doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
      });
      jest.mocked(retrieveTriggerRunStatus).mockResolvedValue("COMPLETED");
      const controller = new AbortController();
      const add = jest.spyOn(controller.signal, "addEventListener");
      const remove = jest.spyOn(controller.signal, "removeEventListener");
      const stream = resumePending([{ type: "start" }], controller.signal);
      const response = await stream.response;
      await stream.waiting;
      expect(hasRecentAgentLongStreamChunk("run-pending")).toBe(true);
      if (reason === "cancel") {
        await response.body!.cancel();
      } else {
        const body = response.text();
        if (reason === "stop") controller.abort();
        else await jest.advanceTimersByTimeAsync(35_000);
        expect(await body).toContain(
          reason === "stop" ? '"type":"abort"' : '"type":"finish"',
        );
      }
      await flushMicrotasks();
      expect(stream.closed).toHaveBeenCalledTimes(1);
      expect(stream.release).toHaveBeenCalledTimes(1);
      expect(hasRecentAgentLongStreamChunk("run-pending", 60_000)).toBe(false);
      for (const [event, listener] of add.mock.calls) {
        expect(remove).toHaveBeenCalledWith(event, listener);
      }
      stream.rejectRead(new Error("late read failure"));
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it("closes at the finish deadline even when return waits behind next", async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    const stream = resumePending([{ type: "finish" }]);
    stream.release.mockImplementation(async () => {
      await stream.pending;
      return { done: true, value: undefined };
    });
    const response = await stream.response;
    await stream.waiting;
    await jest.advanceTimersByTimeAsync(2000);
    expect(stream.closed).toHaveBeenCalledTimes(1);
    expect(stream.release).toHaveBeenCalledTimes(1);
    stream.rejectRead(new Error("late tail failure"));
    await jest.advanceTimersByTimeAsync(0);
    expect(await response.text()).toBe('data: {"type":"finish"}\n\n');
    expect(jest.getTimerCount()).toBe(0);
  });

  it("keeps the finish tail when a completion deadline would expire during metadata", async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    const stream = createPushStream();
    jest
      .mocked(readTriggerRunStream)
      .mockReturnValue(
        stream.iterable as ReturnType<typeof readTriggerRunStream>,
      );
    jest.mocked(retrieveTriggerRunStatus).mockResolvedValue("COMPLETED");
    setupResume("run-tail");
    const closed = jest.fn();
    const response = await resumeAgentLongStream(
      "https://qa.invalid/api/agent/resume?chatId=tail",
      undefined,
      closed,
    );
    const text = response.text();
    await jest.advanceTimersByTimeAsync(
      QUIET_STREAM_STATUS_POLL_INTERVAL_MS + 4000,
    );
    expect(retrieveTriggerRunStatus).toHaveBeenCalledTimes(1);
    stream.push({ type: "finish" });
    await jest.advanceTimersByTimeAsync(1500);
    const metadata = {
      type: "message-metadata",
      messageMetadata: { final: true },
    };
    stream.push(metadata);
    await jest.advanceTimersByTimeAsync(1999);
    expect(closed).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(await text).toBe(
      'data: {"type":"finish"}\n\ndata: ' + JSON.stringify(metadata) + "\n\n",
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it("clears the completion deadline when the active read fails", async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    jest.mocked(retrieveTriggerRunStatus).mockResolvedValue("COMPLETED");
    const stream = resumePending([]);
    const response = await stream.response;
    await jest.advanceTimersByTimeAsync(QUIET_STREAM_STATUS_POLL_INTERVAL_MS);
    stream.rejectRead(new Error("read failure"));
    expect(await response.text()).toContain('"type":"abort"');
    expect(stream.closed).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("skips the t=0 status poll and pauses status polling while SSE chunks flow within 25s", async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    const stream = createPushStream();
    jest
      .mocked(readTriggerRunStream)
      .mockReturnValue(
        stream.iterable as ReturnType<typeof readTriggerRunStream>,
      );
    jest.mocked(retrieveTriggerRunStatus).mockResolvedValue("EXECUTING");
    setupResume("run-healthy");

    const response = await resumeAgentLongStream(
      "https://qa.invalid/api/agent/resume?chatId=chat-healthy",
    );
    const textPromise = response.text();
    await flushMicrotasks();

    // No immediate t=0 status poll when stream opens.
    expect(retrieveTriggerRunStatus).not.toHaveBeenCalled();
    expect(hasRecentAgentLongStreamChunk("run-healthy")).toBe(false);

    // First chunk marks the stream live within 2s.
    await jest.advanceTimersByTimeAsync(2_000);
    stream.push({ type: "start", messageId: "run-healthy" });
    await flushMicrotasks();
    expect(hasRecentAgentLongStreamChunk("run-healthy")).toBe(true);
    expect(retrieveTriggerRunStatus).not.toHaveBeenCalled();

    // Simulate a 5-minute run delivering chunks/heartbeats every 20s (< 25s).
    for (let i = 0; i < 15; i += 1) {
      await jest.advanceTimersByTimeAsync(20_000);
      stream.push({
        type: "data-agent-heartbeat",
        data: { timestamp: Date.now() },
      });
      await flushMicrotasks();
    }

    expect(retrieveTriggerRunStatus).not.toHaveBeenCalled();
    expect(hasRecentAgentLongStreamChunk("run-healthy")).toBe(true);

    stream.push({ type: "finish" });
    stream.end();
    await flushMicrotasks();
    await textPromise;

    // Liveness clears immediately when the stream closes.
    expect(hasRecentAgentLongStreamChunk("run-healthy")).toBe(false);
    expect(retrieveTriggerRunStatus).not.toHaveBeenCalled();
  });

  it("closes at the worker's end chunk, with the data written after the finish", async () => {
    // Trigger keeps the stream open once the run is done, so the next read
    // never settles. Timers never advance: a fixed wait would hang here.
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    const stream = resumePending([
      { type: "start", messageId: "answer" },
      { type: "finish" },
      { type: "message-metadata", messageMetadata: { mode: "agent" } },
      { type: "data-auto-continue", data: {} },
      { type: AGENT_UI_STREAM_END_PART_TYPE, data: {}, transient: true },
    ]);
    const body = await (await stream.response).text();

    expect(
      body
        .split("\n\n")
        .filter(Boolean)
        .map((frame) => JSON.parse(frame.slice(6)).type),
    ).toEqual(["start", "finish", "message-metadata", "data-auto-continue"]);
    expect(stream.closed).toHaveBeenCalledWith("run-pending");
    expect(stream.release).toHaveBeenCalled();
  });

  it("does not cut off an answer whose end chunk came without a finish", async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    jest.mocked(retrieveTriggerRunStatus).mockResolvedValue("COMPLETED");
    const stream = resumePending([
      { type: "start", messageId: "answer" },
      { type: AGENT_UI_STREAM_END_PART_TYPE, data: {}, transient: true },
    ]);
    const text = (await stream.response).text();
    await stream.waiting;
    expect(stream.closed).not.toHaveBeenCalled();

    // The completed run supplies the finish; an abort would mark it stopped.
    await jest.advanceTimersByTimeAsync(
      QUIET_STREAM_STATUS_POLL_AFTER_MS +
        QUIET_STREAM_STATUS_POLL_INTERVAL_MS +
        5_500,
    );
    const body = await text;
    expect(body).toContain('"type":"finish"');
    expect(body).not.toContain('"type":"abort"');
  });

  it("still polls on silent stall (before first event and mid-stream >= 25s) and recovers terminal runs", async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    const stream = createPushStream();
    jest
      .mocked(readTriggerRunStream)
      .mockReturnValue(
        stream.iterable as ReturnType<typeof readTriggerRunStream>,
      );
    jest
      .mocked(retrieveTriggerRunStatus)
      .mockResolvedValueOnce("EXECUTING")
      .mockResolvedValueOnce("COMPLETED");
    setupResume("run-stalled");

    const response = await resumeAgentLongStream(
      "https://qa.invalid/api/agent/resume?chatId=chat-stalled",
    );
    const textPromise = response.text();
    await flushMicrotasks();

    // No t=0 poll, but silent pre-first-event monitor still fires at 10s.
    expect(retrieveTriggerRunStatus).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(QUIET_STREAM_STATUS_POLL_INTERVAL_MS);
    await flushMicrotasks();
    expect(retrieveTriggerRunStatus).toHaveBeenCalledTimes(1);

    // Chunk arrives, then stream goes completely silent past 25s.
    stream.push({ type: "start", messageId: "run-stalled" });
    await flushMicrotasks();
    expect(hasRecentAgentLongStreamChunk("run-stalled")).toBe(true);

    await jest.advanceTimersByTimeAsync(QUIET_STREAM_STATUS_POLL_AFTER_MS);
    expect(hasRecentAgentLongStreamChunk("run-stalled")).toBe(false);

    // Next 10s tick detects COMPLETED and triggers synthetic finish after 5s drain.
    await jest.advanceTimersByTimeAsync(QUIET_STREAM_STATUS_POLL_INTERVAL_MS);
    await flushMicrotasks();
    expect(retrieveTriggerRunStatus).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(5_500);
    await flushMicrotasks();

    const body = await textPromise;
    expect(body).toContain('"type":"finish"');
    expect(hasRecentAgentLongStreamChunk("run-stalled")).toBe(false);
  });
});
