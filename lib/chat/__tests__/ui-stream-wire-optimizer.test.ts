/** @jest-environment node */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
  JsonToSseTransformStream,
  readUIMessageStream,
  type UIMessageChunk,
} from "ai";
import zlib from "node:zlib";
import {
  createUiStreamWireOptimizer,
  optimizeUiStreamForWire,
  stripUiStreamProviderMetadata,
} from "../ui-stream-wire-optimizer";
import { createGzipSyncFlushTransformStream } from "@/lib/api/sse-compression";

const streamFromChunks = <T>(chunks: T[]): ReadableStream<T> =>
  new ReadableStream<T>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });

const collectStream = async <T>(stream: ReadableStream<T>): Promise<T[]> => {
  const output: T[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      output.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return output;
};

describe("stripUiStreamProviderMetadata", () => {
  it("strips providerMetadata, callProviderMetadata, and resultProviderMetadata without mutating input or dropping other fields", () => {
    const reasoningMeta = {
      openrouter: {
        reasoning_details: [
          { type: "reasoning.text", text: "sensitive chain of thought" },
        ],
      },
    };
    const original = {
      type: "tool-input-available",
      toolCallId: "call_1",
      toolName: "run_terminal_cmd",
      input: { command: "id" },
      providerExecuted: false,
      dynamic: true,
      title: "Run command",
      toolMetadata: { source: "sandbox" },
      providerMetadata: reasoningMeta,
      callProviderMetadata: reasoningMeta,
      resultProviderMetadata: reasoningMeta,
    };
    const snapshot = structuredClone(original);

    const stripped = stripUiStreamProviderMetadata(original);

    expect(original).toEqual(snapshot);
    expect(stripped).toEqual({
      type: "tool-input-available",
      toolCallId: "call_1",
      toolName: "run_terminal_cmd",
      input: { command: "id" },
      providerExecuted: false,
      dynamic: true,
      title: "Run command",
      toolMetadata: { source: "sandbox" },
    });
    expect("providerMetadata" in stripped).toBe(false);
    expect("callProviderMetadata" in stripped).toBe(false);
    expect("resultProviderMetadata" in stripped).toBe(false);
  });

  it("returns the same reference when no provider metadata keys exist", () => {
    const chunk = { type: "text-delta", id: "t1", delta: "hi" } as const;
    expect(stripUiStreamProviderMetadata(chunk)).toBe(chunk);
  });
});

describe("createUiStreamWireOptimizer", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("coalesces consecutive text-delta, reasoning-delta, tool-input-delta, and data-terminal chunks and flushes immediately on boundaries", async () => {
    const firstText = { type: "text-delta", id: "txt-1", delta: "Hel" };
    const firstTerminal = {
      type: "data-terminal",
      id: "pty-call1-100-aaa",
      data: {
        terminal: "line 1\n",
        toolCallId: "call_1",
        action: "exec",
        session: "sess_1",
      },
    };
    const chunks = [
      { type: "start", messageId: "msg_1" },
      { type: "reasoning-start", id: "r-1" },
      {
        type: "reasoning-delta",
        id: "r-1",
        delta: "Think ",
        providerMetadata: { openrouter: { reasoning_details: ["dup"] } },
      },
      { type: "reasoning-delta", id: "r-1", delta: "deeply." },
      {
        type: "reasoning-end",
        id: "r-1",
        providerMetadata: { openrouter: { reasoning_details: ["full copy"] } },
      },
      { type: "tool-input-start", toolCallId: "call_1", toolName: "shell" },
      { type: "tool-input-delta", toolCallId: "call_1", inputTextDelta: '{"c' },
      {
        type: "tool-input-delta",
        toolCallId: "call_1",
        inputTextDelta: 'md":"ls"}',
      },
      {
        type: "tool-input-delta",
        toolCallId: "call_2",
        inputTextDelta: '{"x":1}',
      },
      {
        type: "tool-input-available",
        toolCallId: "call_1",
        toolName: "shell",
        input: { cmd: "ls" },
        providerMetadata: { openrouter: { reasoning_details: ["dup2"] } },
      },
      firstTerminal,
      {
        type: "data-terminal",
        id: "pty-call1-105-bbb",
        data: {
          terminal: "line 2\n",
          toolCallId: "call_1",
          action: "exec",
          session: "sess_1",
        },
      },
      // Different action -> must flush before emitting
      {
        type: "data-terminal",
        id: "pty-call1-110-ccc",
        data: {
          terminal: "wait output\n",
          toolCallId: "call_1",
          action: "wait",
          session: "sess_1",
        },
      },
      // Different session -> must flush before emitting
      {
        type: "data-terminal",
        id: "pty-call1-115-ddd",
        data: {
          terminal: "other session\n",
          toolCallId: "call_1",
          action: "wait",
          session: "sess_2",
        },
      },
      { type: "text-start", id: "txt-1" },
      firstText,
      { type: "text-delta", id: "txt-1", delta: "lo " },
      { type: "text-delta", id: "txt-1", delta: "world" },
      { type: "text-delta", id: "txt-2", delta: "next" },
      { type: "text-end", id: "txt-1" },
      { type: "finish", finishReason: "stop" },
    ] as unknown as UIMessageChunk[];

    const result = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(chunks), {
        flushIntervalMs: 60,
        maxBufferedChars: 2048,
      }),
    );

    // Caller chunks must not be mutated during coalescing.
    expect(firstText.delta).toBe("Hel");
    expect(firstTerminal.data.terminal).toBe("line 1\n");

    expect(result).toEqual([
      { type: "start", messageId: "msg_1" },
      { type: "reasoning-start", id: "r-1" },
      { type: "reasoning-delta", id: "r-1", delta: "Think deeply." },
      { type: "reasoning-end", id: "r-1" },
      { type: "tool-input-start", toolCallId: "call_1", toolName: "shell" },
      {
        type: "tool-input-delta",
        toolCallId: "call_1",
        inputTextDelta: '{"cmd":"ls"}',
      },
      {
        type: "tool-input-delta",
        toolCallId: "call_2",
        inputTextDelta: '{"x":1}',
      },
      {
        type: "tool-input-available",
        toolCallId: "call_1",
        toolName: "shell",
        input: { cmd: "ls" },
      },
      {
        type: "data-terminal",
        id: expect.stringMatching(/^dt-c-[a-z0-9-]+-1$/),
        data: {
          terminal: "line 1\nline 2\n",
          toolCallId: "call_1",
          action: "exec",
          session: "sess_1",
        },
      },
      {
        type: "data-terminal",
        id: "pty-call1-110-ccc",
        data: {
          terminal: "wait output\n",
          toolCallId: "call_1",
          action: "wait",
          session: "sess_1",
        },
      },
      {
        type: "data-terminal",
        id: "pty-call1-115-ddd",
        data: {
          terminal: "other session\n",
          toolCallId: "call_1",
          action: "wait",
          session: "sess_2",
        },
      },
      { type: "text-start", id: "txt-1" },
      { type: "text-delta", id: "txt-1", delta: "Hello world" },
      { type: "text-delta", id: "txt-2", delta: "next" },
      { type: "text-end", id: "txt-1" },
      { type: "finish", finishReason: "stop" },
    ]);
  });

  it("does not merge data-terminal chunks that share the exact same id (preserves AI SDK replacement semantics)", async () => {
    const chunks = [
      {
        type: "data-terminal",
        id: "same-id",
        data: { terminal: "first", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "same-id",
        data: { terminal: "replacement", toolCallId: "call_1" },
      },
    ] as unknown as UIMessageChunk[];

    const result = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(chunks)),
    );

    expect(result).toEqual(chunks);
  });

  it("never drops absorbed data-terminal output when an earlier id repeats in an A, B, A sequence", async () => {
    const readTerminalText = async (chunks: UIMessageChunk[]) => {
      let latest: any;
      for await (const msg of readUIMessageStream({
        stream: streamFromChunks(chunks),
        terminateOnError: true,
      })) {
        latest = msg;
      }
      return (latest?.parts ?? [])
        .filter((p: any) => p.type === "data-terminal")
        .map((p: any) => p.data?.terminal ?? "")
        .join("");
    };

    // Case 1: A, B, A within the same coalescing window
    const sameWindowChunks = [
      { type: "start", messageId: "m1" },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "from-A-1\n", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "B",
        data: { terminal: "from-B\n", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "from-A-2\n", toolCallId: "call_1" },
      },
      { type: "finish", finishReason: "stop" },
    ] as unknown as UIMessageChunk[];

    const sameWindowOptimized = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(sameWindowChunks)),
    );
    const mergedTerminal = sameWindowOptimized.find(
      (c) => c.type === "data-terminal",
    ) as { id?: string; data?: { terminal?: string } } | undefined;
    expect(mergedTerminal?.id).not.toBe("A");
    expect(mergedTerminal?.id).not.toBe("B");
    expect(mergedTerminal?.data?.terminal).toBe("from-A-1\nfrom-B\n");

    const sameWindowText = await readTerminalText(sameWindowOptimized);
    expect(sameWindowText).toContain("from-B\n");
    expect(sameWindowText).toContain("from-A-2\n");

    // Case 2: A, B flushed first (boundary between B and second A), then A repeats later
    const crossFlushChunks = [
      { type: "start", messageId: "m2" },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "from-A-1\n", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "B",
        data: { terminal: "from-B\n", toolCallId: "call_1" },
      },
      { type: "text-start", id: "t1" },
      { type: "text-end", id: "t1" },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "from-A-2\n", toolCallId: "call_1" },
      },
      { type: "finish", finishReason: "stop" },
    ] as unknown as UIMessageChunk[];

    const crossFlushOptimized = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(crossFlushChunks)),
    );
    const crossFlushText = await readTerminalText(crossFlushOptimized);
    expect(crossFlushText).toContain("from-B\n");
    expect(crossFlushText).toContain("from-A-2\n");

    // Case 3: Single unmerged chunk preserves its original id so direct A -> A replacement still replaces
    const directReplaceChunks = [
      { type: "start", messageId: "m3" },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "old-A\n", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "new-A\n", toolCallId: "call_1" },
      },
      { type: "finish", finishReason: "stop" },
    ] as unknown as UIMessageChunk[];

    const directReplaceOptimized = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(directReplaceChunks)),
    );
    expect(await readTerminalText(directReplaceOptimized)).toBe("new-A\n");

    // Case 4: A("old"), A("new"), B("tail") in one window: the replacement A keeps
    // its id (so it replaces "old") and B is not absorbed into it.
    const replaceThenAppendChunks = [
      { type: "start", messageId: "m4" },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "old", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "A",
        data: { terminal: "new", toolCallId: "call_1" },
      },
      {
        type: "data-terminal",
        id: "B",
        data: { terminal: "tail", toolCallId: "call_1" },
      },
      { type: "finish", finishReason: "stop" },
    ] as unknown as UIMessageChunk[];

    const replaceThenAppendOptimized = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(replaceThenAppendChunks)),
    );
    expect(await readTerminalText(replaceThenAppendOptimized)).toBe("newtail");
    expect(await readTerminalText(replaceThenAppendOptimized)).toBe(
      await readTerminalText(replaceThenAppendChunks),
    );
  });

  it("flushes immediately when maxBufferedChars is reached and never enlarges already-oversized chunks", async () => {
    const chunks = [
      { type: "text-delta", id: "t1", delta: "a".repeat(60) },
      { type: "text-delta", id: "t1", delta: "b".repeat(50) }, // crosses 100 -> flushes 110
      { type: "text-delta", id: "t1", delta: "c".repeat(20) },
      { type: "text-delta", id: "t1", delta: "d".repeat(150) }, // >= 100 -> flushes 'c' first, emits 'd' unmerged
      { type: "text-delta", id: "t1", delta: "e".repeat(10) },
    ] as unknown as UIMessageChunk[];

    const result = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(chunks), {
        flushIntervalMs: 60_000,
        maxBufferedChars: 100,
      }),
    );

    expect(result).toEqual([
      {
        type: "text-delta",
        id: "t1",
        delta: "a".repeat(60) + "b".repeat(50),
      },
      { type: "text-delta", id: "t1", delta: "c".repeat(20) },
      { type: "text-delta", id: "t1", delta: "d".repeat(150) },
      { type: "text-delta", id: "t1", delta: "e".repeat(10) },
    ]);
  });

  it("flushes buffered deltas after flushIntervalMs and cleans up all timers on close, cancel, and error", async () => {
    jest.useFakeTimers();

    // 1. Timer flush + normal close (awaiting writer.write guarantees transform()
    // completed before asserting timer state, independent of Node stream pipe timing)
    const optimizer = createUiStreamWireOptimizer({
      flushIntervalMs: 50,
      maxBufferedChars: 2048,
    });
    const writer = optimizer.writable.getWriter();
    const reader = optimizer.readable.getReader();

    const firstRead = reader.read();
    await writer.write({ type: "text-delta", id: "t1", delta: "hi " });
    await writer.write({ type: "text-delta", id: "t1", delta: "there" });
    expect(jest.getTimerCount()).toBe(1);

    jest.advanceTimersByTime(50);
    await expect(firstRead).resolves.toEqual({
      done: false,
      value: { type: "text-delta", id: "t1", delta: "hi there" },
    });
    expect(jest.getTimerCount()).toBe(0);

    // Enqueue another delta and close immediately: flush() must emit it and clear timer.
    const secondRead = reader.read();
    await writer.write({ type: "text-delta", id: "t1", delta: "!" });
    expect(jest.getTimerCount()).toBe(1);
    await writer.close();
    await expect(secondRead).resolves.toEqual({
      done: false,
      value: { type: "text-delta", id: "t1", delta: "!" },
    });
    await expect(reader.read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(jest.getTimerCount()).toBe(0);

    // 2. Consumer cancel clears armed timer without throwing
    const cancelOptimizer = createUiStreamWireOptimizer({
      flushIntervalMs: 50,
    });
    const cancelWriter = cancelOptimizer.writable.getWriter();
    const cancelReader = cancelOptimizer.readable.getReader();
    const canceledRead = cancelReader.read();
    await cancelWriter.write({
      type: "text-delta",
      id: "t2",
      delta: "pending",
    });
    expect(jest.getTimerCount()).toBe(1);
    await cancelReader.cancel("user stopped");
    await expect(canceledRead).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(jest.getTimerCount()).toBe(0);

    // 3. Upstream abort/error clears armed timer cleanly
    const errOptimizer = createUiStreamWireOptimizer({
      flushIntervalMs: 50,
    });
    const errWriter = errOptimizer.writable.getWriter();
    const errReader = errOptimizer.readable.getReader();
    const erroredRead = errReader.read();
    await errWriter.write({
      type: "reasoning-delta",
      id: "r2",
      delta: "partial",
    });
    expect(jest.getTimerCount()).toBe(1);
    await errWriter.abort(new Error("upstream disconnect"));
    await expect(erroredRead).rejects.toThrow("upstream disconnect");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("reconstructs identical UIMessage content through AI SDK readUIMessageStream", async () => {
    const rawChunks = [
      { type: "start", messageId: "assistant_1" },
      { type: "start-step" },
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "Check " },
      { type: "reasoning-delta", id: "r1", delta: "target " },
      { type: "reasoning-delta", id: "r1", delta: "headers." },
      {
        type: "reasoning-end",
        id: "r1",
        providerMetadata: {
          openrouter: {
            reasoning_details: [{ text: "Check target headers." }],
          },
        },
      },
      { type: "tool-input-start", toolCallId: "tc1", toolName: "http_request" },
      {
        type: "tool-input-delta",
        toolCallId: "tc1",
        inputTextDelta: '{"url":',
      },
      {
        type: "tool-input-delta",
        toolCallId: "tc1",
        inputTextDelta: '"https://example.test"}',
      },
      {
        type: "tool-input-available",
        toolCallId: "tc1",
        toolName: "http_request",
        input: { url: "https://example.test" },
        providerMetadata: {
          openrouter: {
            reasoning_details: [{ text: "Check target headers." }],
          },
        },
      },
      {
        type: "tool-output-available",
        toolCallId: "tc1",
        output: { status: 200, headers: { server: "nginx" } },
      },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Server " },
      { type: "text-delta", id: "t1", delta: "responded " },
      { type: "text-delta", id: "t1", delta: "with 200 OK." },
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ] as unknown as UIMessageChunk[];

    let reconstructedRaw: unknown;
    for await (const msg of readUIMessageStream({
      stream: streamFromChunks(rawChunks),
      terminateOnError: true,
    })) {
      reconstructedRaw = msg;
    }

    let reconstructedOptimized: unknown;
    for await (const msg of readUIMessageStream({
      stream: optimizeUiStreamForWire(streamFromChunks(rawChunks)),
      terminateOnError: true,
    })) {
      reconstructedOptimized = msg;
    }

    // Strip providerMetadata/callProviderMetadata from raw reconstruction to confirm
    // every user-visible part (reasoning, tool input/output, text) matches exactly.
    const stripPartMeta = (msg: any) => ({
      ...msg,
      parts: msg.parts.map((part: Record<string, unknown>) => {
        const clone = { ...part };
        delete clone.providerMetadata;
        delete clone.callProviderMetadata;
        delete clone.resultProviderMetadata;
        return clone;
      }),
    });

    expect(reconstructedOptimized).toEqual(stripPartMeta(reconstructedRaw));
  });

  it("achieves >=75% wire-byte reduction on simulated Agent S2 + Ask SSE streams and >=90% with gzip", async () => {
    const encoder = new TextEncoder();

    // Use real non-repeating repo source files so gzip and coalescing numbers
    // reflect genuine entropy rather than artificial repeated strings.
    const uniqueCorpus = [
      fs.readFileSync(
        path.resolve(__dirname, "../ui-stream-wire-optimizer.ts"),
        "utf8",
      ),
      fs.readFileSync(
        path.resolve(__dirname, "../agent-long-realtime-sanitizer.ts"),
        "utf8",
      ),
      fs.readFileSync(
        path.resolve(__dirname, "../../api/agent-crash-recovery.ts"),
        "utf8",
      ),
      fs.readFileSync(
        path.resolve(__dirname, "../../api/sse-compression.ts"),
        "utf8",
      ),
    ].join("\n\n");

    const splitIntoTokens = (text: string): string[] => {
      const tokens: string[] = [];
      let i = 0;
      while (i < text.length) {
        const len = 3 + (tokens.length % 4); // 3-6 chars/token (~4.5 avg)
        tokens.push(text.slice(i, i + len));
        i += len;
      }
      return tokens;
    };

    // 1. Simulated Ask stream (3,600 B unique reasoning + 5,400 B unique text + providerMetadata)
    const fullAskReasoning = uniqueCorpus.slice(0, 3600);
    const fullAskText = uniqueCorpus.slice(3600, 9000);
    const askReasoningTokens = splitIntoTokens(fullAskReasoning);
    const askTextTokens = splitIntoTokens(fullAskText);
    const askChunks: UIMessageChunk[] = [
      { type: "start", messageId: "ask_msg_1" },
      { type: "start-step" },
      { type: "reasoning-start", id: "r_ask" },
      ...askReasoningTokens.map(
        (delta) =>
          ({ type: "reasoning-delta", id: "r_ask", delta }) as UIMessageChunk,
      ),
      {
        type: "reasoning-end",
        id: "r_ask",
        providerMetadata: {
          openrouter: {
            reasoning_details: [
              { type: "reasoning.text", text: fullAskReasoning },
            ],
          },
        },
      } as UIMessageChunk,
      { type: "text-start", id: "t_ask" },
      ...askTextTokens.map(
        (delta) =>
          ({ type: "text-delta", id: "t_ask", delta }) as UIMessageChunk,
      ),
      { type: "text-end", id: "t_ask" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ];

    const serializeSseBytes = async (
      stream: ReadableStream<UIMessageChunk>,
    ): Promise<number> => {
      const sseFrames = await collectStream(
        stream.pipeThrough(new JsonToSseTransformStream()),
      );
      return sseFrames.reduce(
        (sum, frame) => sum + encoder.encode(frame).byteLength,
        0,
      );
    };

    const serializeGzipSseBytes = async (
      stream: ReadableStream<UIMessageChunk>,
    ): Promise<number> => {
      const gzippedChunks = await collectStream(
        stream
          .pipeThrough(new JsonToSseTransformStream())
          .pipeThrough(createGzipSyncFlushTransformStream()),
      );
      const total = Buffer.concat(gzippedChunks.map((u) => Buffer.from(u)));
      // Verify output is genuinely valid gzip!
      expect(zlib.gunzipSync(total).toString("utf8")).toContain(
        '"type":"finish"',
      );
      return total.byteLength;
    };

    const rawAskSseBytes = await serializeSseBytes(streamFromChunks(askChunks));
    // Simulate a conservative live 60ms streaming flush window (~60 chars/window)
    const optimizedAskSseBytes = await serializeSseBytes(
      optimizeUiStreamForWire(streamFromChunks(askChunks), {
        maxBufferedChars: 60,
      }),
    );
    const gzippedAskSseBytes = await serializeGzipSseBytes(
      optimizeUiStreamForWire(streamFromChunks(askChunks), {
        maxBufferedChars: 60,
      }),
    );

    const askCoalescedReduction = 1 - optimizedAskSseBytes / rawAskSseBytes;
    const askGzipReduction = 1 - gzippedAskSseBytes / rawAskSseBytes;

    expect(askCoalescedReduction).toBeGreaterThanOrEqual(0.75);
    expect(askGzipReduction).toBeGreaterThanOrEqual(0.9);

    // 2. Simulated 6-step Agent Trigger S2 stream using unique non-repeating slices
    const agentChunks: UIMessageChunk[] = [
      { type: "start", messageId: "agent_1" },
    ];
    let offset = 9000;
    for (let step = 0; step < 6; step++) {
      const rId = `r_${step}`;
      const tcId = `call_${step}`;
      const stepReasoningFull = uniqueCorpus.slice(offset, offset + 1200);
      offset += 1200;
      const stepReasoning = splitIntoTokens(stepReasoningFull);
      const termFull = uniqueCorpus.slice(offset, offset + 1400);
      offset += 1400;
      const terminalLines = termFull.split("\n").filter(Boolean);
      const commandText = `curl -sS -D - https://target-${step}.example.test/api/v1/health`;
      const toolInputTokens = splitIntoTokens(
        JSON.stringify({ command: commandText, timeout: 30 }),
      );

      agentChunks.push(
        { type: "start-step" },
        { type: "reasoning-start", id: rId },
        ...stepReasoning.map(
          (delta) =>
            ({ type: "reasoning-delta", id: rId, delta }) as UIMessageChunk,
        ),
        {
          type: "reasoning-end",
          id: rId,
          providerMetadata: {
            openrouter: {
              reasoning_details: [
                { type: "reasoning.text", text: stepReasoningFull },
              ],
            },
          },
        } as UIMessageChunk,
        {
          type: "tool-input-start",
          toolCallId: tcId,
          toolName: "run_terminal_cmd",
        },
        ...toolInputTokens.map(
          (inputTextDelta) =>
            ({
              type: "tool-input-delta",
              toolCallId: tcId,
              inputTextDelta,
            }) as UIMessageChunk,
        ),
        {
          type: "tool-input-available",
          toolCallId: tcId,
          toolName: "run_terminal_cmd",
          input: { command: commandText, timeout: 30 },
          providerMetadata: {
            openrouter: {
              reasoning_details: [
                { type: "reasoning.text", text: stepReasoningFull },
              ],
            },
          },
        } as UIMessageChunk,
      );

      for (let lineIdx = 0; lineIdx < terminalLines.length; lineIdx++) {
        agentChunks.push({
          type: "data-terminal",
          id: `pty-${tcId}-${1700000000000 + lineIdx}-abc${lineIdx}`,
          data: {
            terminal: `${terminalLines[lineIdx]}\n`,
            toolCallId: tcId,
            action: "exec",
            session: `sess_${step}`,
          },
        } as unknown as UIMessageChunk);
      }

      agentChunks.push(
        {
          type: "tool-output-available",
          toolCallId: tcId,
          output: { exitCode: 0, output: termFull },
        } as UIMessageChunk,
        { type: "finish-step" },
      );
    }

    const finalTextTokens = splitIntoTokens(
      uniqueCorpus.slice(offset, offset + 2000),
    );
    agentChunks.push(
      { type: "start-step" },
      { type: "text-start", id: "t_final" },
      ...finalTextTokens.map(
        (delta) =>
          ({ type: "text-delta", id: "t_final", delta }) as UIMessageChunk,
      ),
      { type: "text-end", id: "t_final" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    );

    // Measure Trigger S2 framing:
    // - Worker -> S2: AppendRecord JSON (`{"data":<chunk>,"id":"nanoid7"}`)
    // - S2 -> Browser SSE: TriggerBatchEvent with double-escaped `record.body`
    const measureTriggerS2Bytes = (chunks: UIMessageChunk[]) => {
      let workerToS2 = 0;
      let s2ToBrowser = 0;
      for (let i = 0; i < chunks.length; i++) {
        const appendRecord = JSON.stringify({ data: chunks[i], id: "a1b2c3d" });
        workerToS2 += encoder.encode(appendRecord).byteLength;
        const sseEvent = `event: batch\ndata: ${JSON.stringify({
          records: [
            { seq_num: i + 1, timestamp: 1700000000000, body: appendRecord },
          ],
        })}\n\n`;
        s2ToBrowser += encoder.encode(sseEvent).byteLength;
      }
      return { workerToS2, s2ToBrowser, combined: workerToS2 + s2ToBrowser };
    };

    const optimizedAgentChunks = await collectStream(
      optimizeUiStreamForWire(streamFromChunks(agentChunks), {
        maxBufferedChars: 60,
      }),
    );

    const beforeS2 = measureTriggerS2Bytes(agentChunks);
    const afterS2 = measureTriggerS2Bytes(optimizedAgentChunks);
    const s2CombinedReduction = 1 - afterS2.combined / beforeS2.combined;

    expect(afterS2.s2ToBrowser).toBeLessThan(beforeS2.s2ToBrowser * 0.25);
    expect(s2CombinedReduction).toBeGreaterThanOrEqual(0.75);
    expect(optimizedAgentChunks.length).toBeLessThan(agentChunks.length * 0.2);

    // Sanity check that the wire optimizer TransformStream factory is directly reusable
    const directOptimized = await collectStream(
      streamFromChunks(askChunks.slice(0, 5)).pipeThrough(
        createUiStreamWireOptimizer(),
      ),
    );
    expect(directOptimized.length).toBeLessThan(5);
  });
});
