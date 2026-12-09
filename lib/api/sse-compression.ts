import zlib from "node:zlib";

export const DEFAULT_SSE_GZIP_LEVEL = 6;

export const SSE_STREAM_BASE_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-vercel-ai-ui-message-stream": "v1",
  "x-accel-buffering": "no",
  vary: "Accept-Encoding",
};

const parseQValue = (params: string[]): number | null => {
  for (const param of params) {
    const eqIndex = param.indexOf("=");
    if (eqIndex === -1) continue;
    const name = param.slice(0, eqIndex).trim().toLowerCase();
    if (name !== "q") continue;
    const rawValue = param.slice(eqIndex + 1).trim();
    if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawValue)) {
      return 0;
    }
    return Number.parseFloat(rawValue);
  }
  return null;
};

/**
 * RFC 9110 Accept-Encoding negotiation for gzip. Explicit `gzip` / `x-gzip`
 * entries take precedence over wildcard `*`; `q=0` explicitly rejects gzip.
 */
export function acceptsGzipEncoding(
  acceptEncodingHeader: string | null | undefined,
): boolean {
  if (!acceptEncodingHeader) return false;

  let explicitGzipQ: number | null = null;
  let wildcardQ: number | null = null;

  for (const rawItem of acceptEncodingHeader.split(",")) {
    const trimmed = rawItem.trim();
    if (!trimmed) continue;

    const [codingPart, ...params] = trimmed.split(";");
    const coding = codingPart.trim().toLowerCase();
    if (!coding) continue;

    const parsedQ = parseQValue(params);
    const q = parsedQ ?? 1;

    if (coding === "gzip" || coding === "x-gzip") {
      explicitGzipQ = explicitGzipQ === null ? q : Math.max(explicitGzipQ, q);
    } else if (coding === "*") {
      wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q);
    }
  }

  if (explicitGzipQ !== null) {
    return explicitGzipQ > 0;
  }
  return wildcardQ !== null && wildcardQ > 0;
}

type CancelableTransformer<I, O> = Transformer<I, O> & {
  cancel?: (reason?: unknown) => void | PromiseLike<void>;
};

const toUtf8Bytes = (
  chunk: string | Uint8Array,
  encoder: TextEncoder,
): Uint8Array => (typeof chunk === "string" ? encoder.encode(chunk) : chunk);

/**
 * Streaming gzip transform that flushes every input chunk with `Z_SYNC_FLUSH`
 * so SSE events arrive immediately on the wire while keeping the LZ77 sliding
 * dictionary warm across frames.
 */
export function createGzipSyncFlushTransformStream(options?: {
  level?: number;
}): TransformStream<string | Uint8Array, Uint8Array> {
  const level = options?.level ?? DEFAULT_SSE_GZIP_LEVEL;
  const encoder = new TextEncoder();
  const gzip = zlib.createGzip({ level });

  const pendingBuffers: Buffer[] = [];
  let destroyed = false;
  let streamError: unknown = null;
  let resolvePending: (() => void) | null = null;
  let rejectPending: ((error: unknown) => void) | null = null;

  const clearPendingCallbacks = () => {
    resolvePending = null;
    rejectPending = null;
  };

  gzip.on("data", (chunk: Buffer) => {
    if (!destroyed) {
      pendingBuffers.push(chunk);
    }
  });

  gzip.on("error", (error) => {
    streamError = error;
    const reject = rejectPending;
    clearPendingCallbacks();
    reject?.(error);
  });

  const drainPending = (
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    if (pendingBuffers.length === 0) return;
    const combined =
      pendingBuffers.length === 1
        ? pendingBuffers[0]
        : Buffer.concat(pendingBuffers);
    pendingBuffers.length = 0;
    controller.enqueue(new Uint8Array(combined));
  };

  const transformer: CancelableTransformer<string | Uint8Array, Uint8Array> = {
    async transform(chunk, controller) {
      if (destroyed) return;
      if (streamError) throw streamError;

      const bytes = toUtf8Bytes(chunk, encoder);
      if (bytes.byteLength === 0) return;

      await new Promise<void>((resolve, reject) => {
        if (destroyed) {
          resolve();
          return;
        }
        if (streamError) {
          reject(streamError);
          return;
        }
        resolvePending = resolve;
        rejectPending = reject;
        gzip.write(bytes, (writeError) => {
          if (destroyed) {
            clearPendingCallbacks();
            resolve();
            return;
          }
          if (writeError) {
            clearPendingCallbacks();
            reject(writeError);
            return;
          }
          gzip.flush(zlib.constants.Z_SYNC_FLUSH, () => {
            clearPendingCallbacks();
            if (streamError) {
              reject(streamError);
              return;
            }
            resolve();
          });
        });
      });

      if (!destroyed) {
        drainPending(controller);
      }
    },
    async flush(controller) {
      if (destroyed) return;
      if (streamError) throw streamError;

      await new Promise<void>((resolve, reject) => {
        if (destroyed) {
          resolve();
          return;
        }
        if (streamError) {
          reject(streamError);
          return;
        }
        resolvePending = resolve;
        rejectPending = reject;
        gzip.once("end", () => {
          clearPendingCallbacks();
          if (streamError) {
            reject(streamError);
            return;
          }
          resolve();
        });
        gzip.end();
      });

      if (!destroyed) {
        drainPending(controller);
      }
    },
    cancel() {
      destroyed = true;
      pendingBuffers.length = 0;
      const resolve = resolvePending;
      clearPendingCallbacks();
      resolve?.();
      gzip.destroy();
    },
  };

  return new TransformStream<string | Uint8Array, Uint8Array>(transformer);
}

function createUtf8ByteTransformStream(): TransformStream<
  string | Uint8Array,
  Uint8Array
> {
  const encoder = new TextEncoder();
  return new TransformStream<string | Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const bytes = toUtf8Bytes(chunk, encoder);
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }
    },
  });
}

/**
 * Builds an SSE `Response` with optional streaming gzip (`Z_SYNC_FLUSH`) based
 * on the request's `Accept-Encoding` header. Never sets hop-by-hop
 * `Transfer-Encoding: chunked`.
 */
export function createSseStreamResponse({
  stream,
  acceptEncoding,
  status = 200,
  statusText,
  headers: extraHeaders,
  gzipLevel = DEFAULT_SSE_GZIP_LEVEL,
}: {
  stream: ReadableStream<string | Uint8Array>;
  acceptEncoding?: string | null;
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
  gzipLevel?: number;
}): Response {
  const useGzip = acceptsGzipEncoding(acceptEncoding);
  const headers = new Headers(SSE_STREAM_BASE_HEADERS);

  if (extraHeaders) {
    new Headers(extraHeaders).forEach((value, key) => {
      if (key.toLowerCase() === "transfer-encoding") return;
      headers.set(key, value);
    });
  }

  headers.set("cache-control", "no-cache, no-transform");
  headers.set("vary", "Accept-Encoding");
  if (useGzip) {
    headers.set("content-encoding", "gzip");
  } else {
    headers.delete("content-encoding");
  }

  const body = useGzip
    ? stream.pipeThrough(
        createGzipSyncFlushTransformStream({ level: gzipLevel }),
      )
    : stream.pipeThrough(createUtf8ByteTransformStream());

  return new Response(body, {
    status,
    statusText,
    headers,
  });
}
