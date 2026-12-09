import {
  hasRecentAgentLongStreamChunk,
  QUIET_STREAM_STATUS_POLL_AFTER_MS,
  QUIET_STREAM_STATUS_POLL_INTERVAL_MS,
  resumeAgentLongStream,
} from "../agent-long-transport";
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
