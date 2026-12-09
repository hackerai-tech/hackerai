/** @jest-environment node */
import { describe, expect, it } from "@jest/globals";
import zlib from "node:zlib";
import {
  acceptsGzipEncoding,
  createGzipSyncFlushTransformStream,
  createSseStreamResponse,
} from "../sse-compression";

const collectBytes = async (
  stream: ReadableStream<Uint8Array>,
): Promise<Buffer> => {
  const parts: Buffer[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts);
};

const streamFromStrings = (values: string[]): ReadableStream<string> =>
  new ReadableStream<string>({
    start(controller) {
      for (const value of values) {
        controller.enqueue(value);
      }
      controller.close();
    },
  });

describe("acceptsGzipEncoding", () => {
  it.each([
    ["gzip", true],
    ["GZIP", true],
    ["br, gzip, deflate", true],
    ["br;q=1.0, gzip;q=0.8, *;q=0.1", true],
    ["x-gzip", true],
    ["gzip; level=6; q=0.5", true],
    ["*", true],
    ["deflate, *;q=0.5", true],
    [null, false],
    [undefined, false],
    ["", false],
    ["br, deflate", false],
    ["identity", false],
    ["gzip;q=0", false],
    ["gzip;q=0.000", false],
    ["gzip;q=0, *;q=1", false],
    ["x-gzip;q=0, *", false],
    ["*;q=0", false],
    ["gzip;q=not-a-number", false],
  ])("negotiates %p -> %s", (header, expected) => {
    expect(acceptsGzipEncoding(header)).toBe(expected);
  });
});

describe("createGzipSyncFlushTransformStream", () => {
  it("flushes each SSE frame immediately via Z_SYNC_FLUSH before stream close and round-trips UTF-8 losslessly", async () => {
    let sourceController!: ReadableStreamDefaultController<string>;
    const source = new ReadableStream<string>({
      start(controller) {
        sourceController = controller;
      },
    });

    const compressed = source.pipeThrough(createGzipSyncFlushTransformStream());
    const reader = compressed.getReader();

    const frame1 =
      'data: {"type":"text-delta","id":"1","delta":"Hello — 日本語 🚀"}\n\n';
    const frame2 = 'data: {"type":"finish","finishReason":"stop"}\n\n';

    // Enqueue ONLY frame 1 without closing the stream.
    sourceController.enqueue(frame1);
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(firstChunk.value).toBeInstanceOf(Uint8Array);

    // Feed just frame 1's compressed bytes to an incremental gunzipper:
    // Z_SYNC_FLUSH guarantees frame 1 is immediately decompressible in real time.
    const gunzip = zlib.createGunzip();
    let incrementalOutput = "";
    gunzip.on("data", (chunk: Buffer) => {
      incrementalOutput += chunk.toString("utf8");
    });
    await new Promise<void>((resolve, reject) => {
      gunzip.once("error", reject);
      gunzip.write(Buffer.from(firstChunk.value!), (err) => {
        if (err) return reject(err);
        gunzip.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve());
      });
    });
    expect(incrementalOutput).toBe(frame1);

    // Enqueue frame 2 and close; collect full gzip stream and gunzipSync.
    sourceController.enqueue(frame2);
    sourceController.close();

    const allParts: Buffer[] = [Buffer.from(firstChunk.value!)];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      allParts.push(Buffer.from(next.value));
    }

    const decompressed = zlib
      .gunzipSync(Buffer.concat(allParts))
      .toString("utf8");
    expect(decompressed).toBe(frame1 + frame2);
  });

  it("produces a valid empty gzip stream when zero chunks are emitted and cleans up on cancel", async () => {
    const emptyBytes = await collectBytes(
      streamFromStrings([]).pipeThrough(createGzipSyncFlushTransformStream()),
    );
    expect(zlib.gunzipSync(emptyBytes).toString("utf8")).toBe("");

    let cancelController!: ReadableStreamDefaultController<string>;
    const openSource = new ReadableStream<string>({
      start(controller) {
        cancelController = controller;
      },
    });
    const reader = openSource
      .pipeThrough(createGzipSyncFlushTransformStream())
      .getReader();
    cancelController.enqueue('data: {"type":"start"}\n\n');
    await reader.read();
    await expect(reader.cancel("client disconnected")).resolves.toBeUndefined();
  });
});

describe("createSseStreamResponse", () => {
  const sseFrames = [
    'data: {"type":"start","messageId":"m1"}\n\n',
    'data: {"type":"text-delta","id":"t1","delta":"Hello compressed SSE"}\n\n',
    'data: {"type":"finish","finishReason":"stop"}\n\n',
    "data: [DONE]\n\n",
  ];

  it("emits gzipped SSE without Transfer-Encoding while leaving a pre-gzip resumable tee in plain UTF-8", async () => {
    const [responseBranch, resumableBranch] =
      streamFromStrings(sseFrames).tee();

    const response = createSseStreamResponse({
      stream: responseBranch,
      acceptEncoding: "br, gzip, deflate",
      headers: {
        "Transfer-Encoding": "chunked",
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(response.headers.get("cache-control")).toBe(
      "no-cache, no-transform",
    );
    expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
    expect(response.headers.get("transfer-encoding")).toBeNull();

    const [compressedBody, resumableChunks] = await Promise.all([
      collectBytes(response.body!),
      (async () => {
        const out: string[] = [];
        const reader = resumableBranch.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out.push(value);
        }
        return out;
      })(),
    ]);

    expect(zlib.gunzipSync(compressedBody).toString("utf8")).toBe(
      sseFrames.join(""),
    );
    // Resumable-stream branch receives plain UTF-8 frames, never gzip bytes.
    expect(resumableChunks).toEqual(sseFrames);
  });

  it("serves plain UTF-8 SSE when Accept-Encoding rejects gzip or is absent", async () => {
    for (const acceptEncoding of [null, "gzip;q=0", "identity"]) {
      const response = createSseStreamResponse({
        stream: streamFromStrings(sseFrames),
        acceptEncoding,
      });

      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("vary")).toBe("Accept-Encoding");
      expect(response.headers.get("cache-control")).toBe(
        "no-cache, no-transform",
      );
      expect(response.headers.get("transfer-encoding")).toBeNull();

      const rawBytes = await collectBytes(response.body!);
      expect(rawBytes.toString("utf8")).toBe(sseFrames.join(""));
    }
  });
});
