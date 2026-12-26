import {
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessage,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from "ai";
import { WritableStream } from "node:stream/web";
import { setImmediate } from "node:timers";
import { deserialize, serialize } from "node:v8";
import { fetchWithErrorHandlers } from "@/lib/utils";
import { resumeAgentLongStream } from "../agent-long-transport";
import {
  AGENT_STREAM_END_PART_TYPE,
  withAgentStreamEnd,
} from "../agent-stream-end";
import { createAgentUiMessageStream } from "../agent-ui-message-stream";
import { optimizeUiStreamForWire } from "../ui-stream-wire-optimizer";

jest.mock("@/lib/utils", () => ({ fetchWithErrorHandlers: jest.fn() }));

const FALLBACK_MS = 2_000;

const { Response: FetchResponse } = jest.requireActual(
  "next/dist/compiled/@edge-runtime/primitives/fetch",
);
const overrides = {
  Response: FetchResponse,
  WritableStream,
  structuredClone: (value: unknown) => deserialize(serialize(value)),
  fetch: undefined,
};
const descriptors = Object.keys(overrides).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
beforeAll(() => {
  for (const [key, value] of Object.entries(overrides))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
});
afterAll(() => {
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask"] });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.mocked(fetchWithErrorHandlers).mockReset();
});

const answer: UIMessageChunk[] = [
  { type: "start", messageId: "answer-1" },
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: "All done." },
  { type: "text-end", id: "text" },
];
const finish: UIMessageChunk = { type: "finish" };
const metadata: UIMessageChunk = {
  type: "message-metadata",
  messageMetadata: { generationTimeMs: 1200 },
};
const fileMetadata: UIMessageChunk = {
  type: "data-file-metadata",
  data: { messageId: "answer-1", fileDetails: [{ fileId: "file-1" }] },
};
const autoContinue = {
  type: "data-auto-continue",
  data: {},
  transient: true,
} as UIMessageChunk;
const marker = {
  type: AGENT_STREAM_END_PART_TYPE,
  data: {},
  transient: true,
} as UIMessageChunk;

const types = (chunks: UIMessageChunk[]) => chunks.map(({ type }) => type);

const settle = async () => {
  for (let turn = 0; turn < 20; turn++)
    await new Promise((resolve) => setImmediate(resolve));
};

/** Trigger's durable stream: every connection replays from its cursor. */
function triggerStream() {
  const records: string[] = [];
  const connections = new Set<{
    send: () => void;
    close: () => void;
  }>();
  const cursors: Array<string | undefined> = [];
  const encoder = new TextEncoder();
  const fetchStream = jest.fn(async (_url: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    const lastEventId = headers["Last-Event-ID"];
    cursors.push(lastEventId);
    let sent = lastEventId === undefined ? 0 : Number(lastEventId);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const connection = {
          send: () => {
            if (sent >= records.length) return;
            const batch = records.slice(sent).map((record, index) => ({
              seq_num: sent + index + 1,
              body: record,
            }));
            sent = records.length;
            controller.enqueue(
              encoder.encode(
                `event: batch\ndata: ${JSON.stringify({ records: batch })}\n\n`,
              ),
            );
          },
          close: () => {
            connections.delete(connection);
            controller.close();
          },
        };
        connections.add(connection);
        init?.signal?.addEventListener("abort", () => {
          if (connections.delete(connection))
            controller.error(new DOMException("aborted", "AbortError"));
        });
        connection.send();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "X-Stream-Version": "v2" }),
      body,
    } as Response;
  });
  jest.mocked(globalThis).fetch = fetchStream as unknown as typeof fetch;
  return {
    write(...chunks: UIMessageChunk[]) {
      for (const data of chunks)
        records.push(JSON.stringify({ id: `part-${records.length}`, data }));
      for (const connection of connections) connection.send();
    },
    /** The network drops; the browser reader reconnects on its own. */
    drop: () => connections.forEach((connection) => connection.close()),
    openConnections: () => connections.size,
    cursors,
  };
}

/** The browser: actual realtime reader and transport, down to SSE frames. */
async function openBrowser(signal?: AbortSignal) {
  jest
    .mocked(fetchWithErrorHandlers)
    .mockResolvedValue(
      new Response(
        JSON.stringify({ runId: "owned-run", publicAccessToken: "token" }),
      ),
    );
  const response = await resumeAgentLongStream(
    "https://qa.invalid/api/agent/resume?chatId=owned-chat",
    signal ? { signal } : undefined,
  );
  const browser = { received: [] as UIMessageChunk[], closed: false };
  const decoder = new TextDecoder();
  void (async () => {
    const reader = response.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const frame of decoder.decode(value).split("\n\n").filter(Boolean))
        browser.received.push(JSON.parse(frame.slice(6)));
    }
    browser.closed = true;
  })();
  await settle();
  return browser;
}

/** How long the browser keeps the answer open after its last chunk. */
async function msUntilClosed(browser: { closed: boolean }) {
  await settle();
  for (let waited = 0; waited <= 10_000; waited += 50) {
    if (browser.closed) return waited;
    await jest.advanceTimersByTimeAsync(50);
    await settle();
  }
  throw new Error("The browser never closed the answer");
}

/** The AI SDK client parser behind useChat, in old and new browsers alike. */
async function parseAsUseChat(chunks: UIMessageChunk[]) {
  const errors: unknown[] = [];
  let message: UIMessage | undefined;
  for await (const snapshot of readUIMessageStream({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    onError: (error) => errors.push(error),
  }))
    message = snapshot;
  return { message, errors };
}

describe("worker", () => {
  /** The same stream stages agent-long.ts publishes. */
  function publish(
    execute: (writer: UIMessageStreamWriter) => void | Promise<void>,
    abortSignal = new AbortController().signal,
  ) {
    const chunks: UIMessageChunk[] = [];
    const publication = { chunks, done: false, error: undefined as unknown };
    void (async () => {
      const reader = withAgentStreamEnd(
        optimizeUiStreamForWire(
          createAgentUiMessageStream({
            abortSignal,
            execute: ({ writer }) => execute(writer),
            onError: () => "visible failure",
          }),
        ),
      ).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      publication.done = true;
    })().catch((error) => {
      publication.error = error;
    });
    return publication;
  }

  it("ends with one marker after late metadata, files, auto-continue and buffered text", async () => {
    const run = publish((writer) => {
      for (const chunk of [...answer, finish, metadata, fileMetadata])
        writer.write(chunk);
      writer.write(autoContinue);
      // The wire optimizer holds a trailing delta until its own flush.
      writer.write({ type: "text-delta", id: "text", delta: "held" });
    });
    await settle();
    expect(run.done).toBe(true);
    expect(types(run.chunks)).toEqual([
      ...types(answer),
      "finish",
      "message-metadata",
      "data-file-metadata",
      "data-auto-continue",
      "text-delta",
      AGENT_STREAM_END_PART_TYPE,
    ]);
    const parsed = await uiMessageChunkSchema().validate!(run.chunks.at(-1));
    expect(parsed.success).toBe(true);
  });

  it("does not mark a run that is paused for approval", async () => {
    let approve!: () => void;
    const approval = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const run = publish(async (writer) => {
      for (const chunk of answer) writer.write(chunk);
      await approval;
      writer.write(finish);
    });
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(types(run.chunks)).toEqual(types(answer));

    approve();
    await settle();
    expect(types(run.chunks)).toEqual([
      ...types(answer),
      "finish",
      AGENT_STREAM_END_PART_TYPE,
    ]);
  });

  it("does not mark a stream that breaks", async () => {
    let fail!: (error: Error) => void;
    const received: UIMessageChunk[] = [];
    const reader = withAgentStreamEnd(
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue(finish);
          fail = (error) => controller.error(error);
        },
      }),
    ).getReader();
    received.push((await reader.read()).value!);
    fail(new Error("broken"));
    await expect(reader.read()).rejects.toThrow("broken");
    expect(received).toEqual([finish]);
  });
});

describe("browser", () => {
  it("closes as soon as the marker arrives, after every late chunk", async () => {
    const stream = triggerStream();
    const browser = await openBrowser();
    stream.write(...answer, finish);
    await settle();
    // Late chunks can trail `finish` by most of the fallback window.
    await jest.advanceTimersByTimeAsync(1_500);
    stream.write(metadata, fileMetadata);
    await settle();
    await jest.advanceTimersByTimeAsync(1_500);
    await settle();
    expect(browser.closed).toBe(false);
    stream.write(autoContinue, marker);

    expect(await msUntilClosed(browser)).toBe(0);
    expect(browser.received).toEqual([
      ...answer,
      finish,
      metadata,
      fileMetadata,
      autoContinue,
    ]);
    // The realtime connection is released, not left streaming.
    expect(stream.openConnections()).toBe(0);
  });

  it("still closes on the fallback timer when no marker arrives", async () => {
    // An older worker, or a marker that was lost on the way.
    const stream = triggerStream();
    const browser = await openBrowser();
    stream.write(...answer, finish, metadata);
    expect(await msUntilClosed(browser)).toBe(FALLBACK_MS);
    expect(browser.received).toEqual([...answer, finish, metadata]);
    expect(stream.openConnections()).toBe(0);
  });

  it("closes at once when a reload replays a finished answer", async () => {
    const stream = triggerStream();
    stream.write(...answer, finish, metadata, marker);
    const browser = await openBrowser();
    expect(await msUntilClosed(browser)).toBe(0);
    expect(browser.received).toEqual([...answer, finish, metadata]);
  });

  it("receives the marker over a reconnect that follows finish", async () => {
    jest.spyOn(Math, "random").mockReturnValue(0);
    const stream = triggerStream();
    const browser = await openBrowser();
    stream.write(...answer, finish);
    await settle();
    stream.drop();
    stream.write(metadata, marker);
    // The reader's first reconnect waits 50 ms.
    expect(await msUntilClosed(browser)).toBe(50);
    expect(stream.cursors).toEqual([undefined, "5"]);
    expect(browser.received).toEqual([...answer, finish, metadata]);
  });

  it("ignores a marker before finish and keeps reading", async () => {
    const stream = triggerStream();
    const browser = await openBrowser();
    stream.write(...answer.slice(0, 3), marker);
    await settle();
    await jest.advanceTimersByTimeAsync(FALLBACK_MS + 500);
    await settle();
    expect(browser.closed).toBe(false);

    stream.write(answer[3], finish);
    expect(await msUntilClosed(browser)).toBe(FALLBACK_MS);
    expect(browser.received).toEqual([...answer, finish]);
  });

  it.each<[string, UIMessageChunk]>([
    ["abort", { type: "abort" }],
    ["error", { type: "error", errorText: "visible failure" }],
  ])("ends at %s without publishing the marker", async (_name, terminal) => {
    const stream = triggerStream();
    const browser = await openBrowser();
    stream.write(...answer, terminal, marker);
    expect(await msUntilClosed(browser)).toBe(0);
    expect(browser.received).toEqual([...answer, terminal]);
  });

  it("Stop still ends the answer as aborted", async () => {
    const stream = triggerStream();
    const stop = new AbortController();
    const browser = await openBrowser(stop.signal);
    stream.write(...answer);
    await settle();
    stop.abort();
    stream.write(marker);
    expect(await msUntilClosed(browser)).toBe(0);
    expect(browser.received).toEqual([...answer, { type: "abort" }]);
    expect(stream.openConnections()).toBe(0);
  });
});

it("an older browser parses the marker without keeping it in the message", async () => {
  const before = await parseAsUseChat([...answer, finish, metadata]);
  const after = await parseAsUseChat([...answer, finish, metadata, marker]);
  expect(after.errors).toEqual([]);
  expect(after.message).toEqual(before.message);
  expect(after.message?.parts).toEqual([
    expect.objectContaining({ type: "text", text: "All done." }),
  ]);
});
