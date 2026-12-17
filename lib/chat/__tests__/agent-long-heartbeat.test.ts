import { describe, expect, it, jest } from "@jest/globals";
import {
  AGENT_LONG_HEARTBEAT_INTERVAL_MS,
  AGENT_LONG_HEARTBEAT_PART_TYPE,
  createAgentLongHeartbeatStream,
  stripAgentLongHeartbeatParts,
  stripAgentLongHeartbeatPartsFromMessages,
} from "../agent-long-heartbeat";

describe("agent-long heartbeat helpers", () => {
  it("uses a heartbeat interval below the 300 second quiet window", () => {
    expect(AGENT_LONG_HEARTBEAT_INTERVAL_MS).toBeLessThan(300_000);
  });

  it("strips heartbeat parts without touching visible parts", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: AGENT_LONG_HEARTBEAT_PART_TYPE, data: { at: 1 } },
        { type: "data-terminal", data: { terminal: "done", toolCallId: "t1" } },
      ],
    };

    expect(stripAgentLongHeartbeatParts(message)).toEqual({
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "data-terminal", data: { terminal: "done", toolCallId: "t1" } },
      ],
    });
  });

  it("returns the original array when no heartbeat parts are present", () => {
    const messages = [{ parts: [{ type: "text", text: "hello" }] }];

    expect(stripAgentLongHeartbeatPartsFromMessages(messages)).toBe(messages);
  });

  it("enforces pull-based backpressure and suppresses interval heartbeats while downstream is full", async () => {
    jest.useFakeTimers();
    try {
      let pulled = 0;
      const source = new ReadableStream<number>({
        pull(controller) {
          if (pulled >= 50) {
            controller.close();
            return;
          }
          controller.enqueue(++pulled);
        },
      });
      const abortController = new AbortController();
      const heartbeats: string[] = [];

      const wrapped = createAgentLongHeartbeatStream<number, string>({
        source,
        signal: abortController.signal,
        intervalMs: 100,
        createHeartbeat: () => {
          const part = `hb-${heartbeats.length + 1}`;
          heartbeats.push(part);
          return part;
        },
        transformChunk: (n) => [`a-${n}`, `b-${n}`],
      });

      // Immediate fast-start heartbeat was enqueued before any source pull.
      expect(heartbeats).toEqual(["hb-1"]);
      expect(pulled).toBe(0);

      // While downstream has not read the initial heartbeat (desiredSize === 0),
      // neither interval heartbeats nor eager upstream pulls accumulate.
      jest.advanceTimersByTime(1_000);
      expect(heartbeats).toEqual(["hb-1"]);
      expect(pulled).toBe(0);

      const reader = wrapped.getReader();
      expect(await reader.read()).toEqual({ done: false, value: "hb-1" });
      expect(await reader.read()).toEqual({ done: false, value: "a-1" });

      // Downstream pauses again: source should not eagerly drain all 50 chunks.
      jest.advanceTimersByTime(1_000);
      expect(pulled).toBeLessThanOrEqual(2);
      expect(heartbeats).toEqual(["hb-1"]);

      expect(await reader.read()).toEqual({ done: false, value: "b-1" });
      await reader.cancel();
    } finally {
      jest.useRealTimers();
    }
  });

  it("emits periodic heartbeats while downstream waits on a quiet source and stops on abort", async () => {
    jest.useFakeTimers();
    try {
      let emitChunk!: (value: string) => void;
      let closeSource!: () => void;
      const source = new ReadableStream<string>({
        start(controller) {
          emitChunk = (value) => controller.enqueue(value);
          closeSource = () => controller.close();
        },
      });
      const abortController = new AbortController();
      let hbCount = 0;

      const wrapped = createAgentLongHeartbeatStream<string, string>({
        source,
        signal: abortController.signal,
        intervalMs: 100,
        createHeartbeat: () => `hb-${++hbCount}`,
        transformChunk: (chunk) => (chunk === "" ? [] : [chunk]),
      });

      const reader = wrapped.getReader();
      expect(await reader.read()).toEqual({ done: false, value: "hb-1" });

      // Consumer is now actively waiting (desiredSize > 0) while source is quiet.
      const waitingRead = reader.read();
      jest.advanceTimersByTime(100);
      expect(await waitingRead).toEqual({ done: false, value: "hb-2" });

      // Empty transformed chunks keep pulling until real output arrives.
      const nextRead = reader.read();
      emitChunk("");
      emitChunk("real-chunk");
      expect(await nextRead).toEqual({ done: false, value: "real-chunk" });

      // Aborting stops future heartbeats without closing the underlying stream.
      abortController.abort();
      const finalRead = reader.read();
      jest.advanceTimersByTime(500);
      expect(hbCount).toBe(2);

      closeSource();
      expect(await finalRead).toEqual({ done: true, value: undefined });
    } finally {
      jest.useRealTimers();
    }
  });
});
