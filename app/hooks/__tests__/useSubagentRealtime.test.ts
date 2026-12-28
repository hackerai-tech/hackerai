/**
 * @jest-environment jsdom
 */
import { describe, expect, it, beforeEach, afterEach } from "@jest/globals";
import { act, renderHook } from "@testing-library/react";
import type { UIMessage } from "ai";

let emittedMessages: UIMessage[] = [];
let streamControl: {
  push: (msg: UIMessage) => void;
  close: () => void;
  fail: (err: Error) => void;
} | null = null;

jest.mock("@/lib/chat/trigger-browser-realtime", () => ({
  readTriggerRunStream: () =>
    (async function* () {
      yield { type: "noop" };
    })(),
}));

jest.mock("ai", () => ({
  readUIMessageStream: () =>
    (async function* () {
      for (const msg of emittedMessages) {
        yield msg;
      }
      const queue: Array<
        | { kind: "msg"; msg: UIMessage }
        | { kind: "close" }
        | { kind: "err"; err: Error }
      > = [];
      let notify: (() => void) | null = null;
      streamControl = {
        push: (msg: UIMessage) => {
          queue.push({ kind: "msg", msg });
          notify?.();
          notify = null;
        },
        close: () => {
          queue.push({ kind: "close" });
          notify?.();
          notify = null;
        },
        fail: (err: Error) => {
          queue.push({ kind: "err", err });
          notify?.();
          notify = null;
        },
      };
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
        const next = queue.shift();
        if (!next || next.kind === "close") break;
        if (next.kind === "err") throw next.err;
        yield next.msg;
      }
    })(),
}));

const { useSubagentRealtime } =
  require("../useSubagentRealtime") as typeof import("../useSubagentRealtime");

describe("useSubagentRealtime throttling", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
    emittedMessages = [];
    streamControl = null;
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        accessToken: "tok",
        runId: "run_1",
        streamId: "stream_1",
      }),
    })) as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
  });

  it("throttles rapid streaming bursts to 150ms and flushes the final message before completion", async () => {
    const renderedIds: string[] = [];
    const { result } = renderHook(() => {
      const hook = useSubagentRealtime({ subagentId: "sa_1", enabled: true });
      if (hook.message) renderedIds.push(hook.message.id);
      return hook;
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(streamControl).not.toBeNull();

    // Emit 10 rapid chunks within a single tick.
    await act(async () => {
      for (let i = 1; i <= 10; i++) {
        streamControl!.push({
          id: `chunk-${i}`,
          role: "assistant",
          parts: [{ type: "text", text: `delta ${i}` }],
        });
        await Promise.resolve();
      }
    });

    // Leading chunk commits immediately; intermediate bursts wait for the 150ms window.
    expect(result.current.message?.id).toBe("chunk-1");
    expect(renderedIds.length).toBeLessThan(10);

    // Advancing 150ms flushes the latest coalesced chunk.
    await act(async () => {
      jest.advanceTimersByTime(150);
    });
    expect(result.current.message?.id).toBe("chunk-10");

    // A final chunk right before stream end flushes immediately before state becomes complete.
    await act(async () => {
      streamControl!.push({
        id: "chunk-final",
        role: "assistant",
        parts: [{ type: "text", text: "done" }],
      });
      streamControl!.close();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.message?.id).toBe("chunk-final");
    expect(result.current.state).toBe("complete");
  });

  it("flushes a pending throttled snapshot before transitioning to error state", async () => {
    const { result } = renderHook(() =>
      useSubagentRealtime({ subagentId: "sa_2", enabled: true }),
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(streamControl).not.toBeNull();

    // Commit leading snapshot, then queue a second snapshot inside the 150ms window
    // and fail the stream before the throttle timer fires.
    await act(async () => {
      streamControl!.push({
        id: "chunk-1",
        role: "assistant",
        parts: [{ type: "text", text: "first" }],
      });
      await Promise.resolve();
      streamControl!.push({
        id: "chunk-2-pending",
        role: "assistant",
        parts: [{ type: "text", text: "second before disconnect" }],
      });
      await Promise.resolve();
    });

    expect(result.current.message?.id).toBe("chunk-1");

    await act(async () => {
      streamControl!.fail(new Error("stream dropped"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.message?.id).toBe("chunk-2-pending");
    expect(result.current.state).toBe("error");
  });
});
