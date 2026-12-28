import { describe, expect, it } from "@jest/globals";
import {
  AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
  sanitizeAgentLongRealtimeChunk,
} from "../agent-long-realtime-sanitizer";

const getBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("sanitizeAgentLongRealtimeChunk", () => {
  it.each([
    { type: "text-delta", delta: "hello" },
    { type: "reasoning-delta", delta: "hello" },
    { type: "tool-input-delta", inputTextDelta: "hello" },
    { type: "data-terminal", data: { terminal: "hello" } },
  ])("measures a small $type once and keeps its identity", (fields) => {
    let serializations = 0;
    const chunk = {
      ...fields,
      id: "t1",
      metadata: {
        toJSON() {
          serializations++;
          return "metadata";
        },
      },
    };
    const result = sanitizeAgentLongRealtimeChunk(chunk);
    expect(serializations).toBe(1);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(chunk);
  });

  it("splits only beyond the serialized UTF-8 limit", () => {
    const chunk = { type: "text-delta", id: "t1", delta: "é\n" };
    chunk.delta += "x".repeat(
      AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES - getBytes(chunk),
    );
    expect(sanitizeAgentLongRealtimeChunk(chunk)[0]).toBe(chunk);
    const oversized = { ...chunk, delta: chunk.delta + "x" };
    const parts = sanitizeAgentLongRealtimeChunk(oversized);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.delta).join("")).toBe(oversized.delta);
    for (const part of parts) {
      expect(getBytes(part)).toBeLessThanOrEqual(
        AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
      );
    }
  });

  it("falls back to compaction instead of dropping an oversized chunk with an empty delta", () => {
    const oversizedEmpty = {
      type: "text-delta",
      id: "t1",
      delta: "",
      metadata: "x".repeat(AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES + 1_024),
    };
    const result = sanitizeAgentLongRealtimeChunk(oversizedEmpty);
    expect(result.length).toBeGreaterThan(0);
    for (const part of result) {
      expect(getBytes(part)).toBeLessThanOrEqual(
        AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
      );
    }
  });

  it("compacts oversized tool-input-error chunks", () => {
    const command = "curl https://example.test ".repeat(70_000);
    const chunk = {
      type: "tool-input-error",
      toolCallId: "call_1",
      toolName: "run_terminal_cmd",
      input: {
        command,
        interactive: false,
        is_background: false,
      },
      errorText: `Invalid input for tool run_terminal_cmd: ${command}`,
    };

    expect(getBytes(chunk)).toBeGreaterThan(
      AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
    );

    const [sanitized] = sanitizeAgentLongRealtimeChunk(chunk);

    expect(sanitized.type).toBe("tool-input-error");
    expect(getBytes(sanitized)).toBeLessThan(
      AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
    );
    expect(
      ((sanitized.input as Record<string, unknown>).command as string).length,
    ).toBeLessThan(command.length);
    expect((sanitized.errorText as string).length).toBeLessThan(
      chunk.errorText.length,
    );
  });

  it("compacts oversized tool outputs", () => {
    const html = "<main>payload</main>".repeat(90_000);
    const chunk = {
      type: "tool-output-available",
      toolCallId: "call_2",
      output: {
        html,
        status: 200,
      },
    };

    const [sanitized] = sanitizeAgentLongRealtimeChunk(chunk);

    expect(sanitized.type).toBe("tool-output-available");
    expect(getBytes(sanitized)).toBeLessThan(
      AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
    );
    expect(
      ((sanitized.output as Record<string, unknown>).html as string).length,
    ).toBeLessThan(html.length);
  });

  it("splits oversized terminal data chunks", () => {
    const terminal = "a".repeat(1_100_000);
    const chunk = {
      type: "data-terminal",
      id: "terminal-1",
      data: {
        terminal,
        toolCallId: "call_3",
      },
    };

    const sanitized = sanitizeAgentLongRealtimeChunk(chunk);

    expect(sanitized.length).toBeGreaterThan(1);
    expect(
      sanitized.every(
        (part) => getBytes(part) < AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
      ),
    ).toBe(true);
    expect(
      sanitized
        .map((part) => (part.data as { terminal: string }).terminal)
        .join(""),
    ).toBe(terminal);
  });

  it("accounts for JSON escaping when splitting terminal data", () => {
    const terminal = "\x1b".repeat(200_000);
    const chunk = {
      type: "data-terminal",
      id: "terminal-escape",
      data: {
        terminal,
        toolCallId: "call_4",
      },
    };

    expect(getBytes(chunk)).toBeGreaterThan(
      AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
    );

    const sanitized = sanitizeAgentLongRealtimeChunk(chunk);

    expect(sanitized.length).toBeGreaterThan(1);
    expect(
      sanitized.every(
        (part) => getBytes(part) < AGENT_LONG_REALTIME_SAFE_CHUNK_BYTES,
      ),
    ).toBe(true);
    expect(
      sanitized
        .map((part) => (part.data as { terminal: string }).terminal)
        .join(""),
    ).toBe(terminal);
  });
});
