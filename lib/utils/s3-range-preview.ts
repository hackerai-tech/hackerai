/**
 * Bounded HTTP Range preview fetcher for S3 presigned URLs.
 *
 * Sends a `Range: bytes=0-<maxBytes - 1>` header so large text/log previews
 * download only the preview prefix instead of the full object, while still
 * handling servers that return `200 OK`, empty `416 Range Not Satisfiable`
 * objects, CORS preflight fallback, and multi-byte UTF-8 boundary cuts.
 */

export const FILE_CONTENT_VIEWER_RANGE_BYTES = 512 * 1024;
export const CHAT_FILES_PANEL_RANGE_BYTES = 256 * 1024;

export class RangePreviewHttpError extends Error {
  constructor(readonly status: number) {
    super(`Failed to fetch file (${status})`);
    this.name = "RangePreviewHttpError";
  }
}

export type RangePreviewResult = {
  bytes: Uint8Array<ArrayBuffer>;
  truncated: boolean;
  status: number;
};

function discardStream(stream: { cancel(): Promise<void> } | null | undefined) {
  void Promise.resolve()
    .then(() => stream?.cancel())
    .catch(() => {});
}

function parseFiniteNonNegativeInt(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Parse total object size from an HTTP `Content-Range` header (e.g. `bytes 0-524287/10485760`). */
export function parseContentRangeTotal(value: string | null): number | null {
  if (!value) return null;
  const match = value.trim().match(/^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Drop an incomplete trailing UTF-8 character created by slicing a byte stream
 * at a fixed byte limit. Only call this when the byte slice was truncated so
 * genuinely invalid trailing bytes in complete files remain detectable.
 */
export function trimTrailingIncompleteUtf8(
  bytes: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  if (bytes.length === 0) return bytes;

  let index = bytes.length - 1;
  let continuationCount = 0;
  while (
    index >= 0 &&
    continuationCount < 3 &&
    (bytes[index] & 0xc0) === 0x80
  ) {
    index -= 1;
    continuationCount += 1;
  }

  if (index < 0) return bytes;

  const lead = bytes[index];
  let expectedLength = 0;
  if (lead >= 0xc2 && lead <= 0xdf) {
    expectedLength = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expectedLength = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expectedLength = 4;
  } else {
    return bytes;
  }

  if (1 + continuationCount < expectedLength) {
    return bytes.slice(0, index);
  }

  return bytes;
}

function utf16BomEncoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

/**
 * Decode preview bytes as UTF-16 when they start with a UTF-16 BOM, otherwise
 * UTF-8. For truncated prefixes, streaming omits an incomplete final character.
 */
export function decodePreviewText(bytes: Uint8Array, truncated: boolean) {
  return new TextDecoder(utf16BomEncoding(bytes) ?? "utf-8").decode(bytes, {
    stream: truncated,
  });
}

async function readUpToBytes(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; exceededLimit: boolean }> {
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let collected = 0;
    let exceededLimit = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        const remaining = maxBytes - collected;
        if (value.length > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            collected += remaining;
          }
          exceededLimit = true;
          break;
        }
        chunks.push(value);
        collected += value.length;
      }
    } finally {
      discardStream(reader);
    }

    const bytes = new Uint8Array(new ArrayBuffer(collected));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { bytes, exceededLimit };
  }

  if (typeof response.arrayBuffer === "function") {
    const raw = new Uint8Array(await response.arrayBuffer());
    if (raw.byteLength > maxBytes) {
      return { bytes: raw.slice(0, maxBytes), exceededLimit: true };
    }
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    return { bytes: copy, exceededLimit: false };
  }

  if (typeof response.text === "function") {
    const encoded = new TextEncoder().encode(await response.text());
    if (encoded.byteLength > maxBytes) {
      return { bytes: encoded.slice(0, maxBytes), exceededLimit: true };
    }
    const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    copy.set(encoded);
    return { bytes: copy, exceededLimit: false };
  }

  return { bytes: new Uint8Array(new ArrayBuffer(0)), exceededLimit: false };
}

/**
 * Fetch at most `maxBytes` bytes of a remote text preview using an HTTP Range
 * request (`bytes=0-<maxBytes - 1>`). Falls back to a bounded plain GET if a
 * CORS preflight rejects the `Range` header.
 */
export async function fetchRangePreviewBytes(
  url: string,
  maxBytes: number,
  options?: {
    signal?: AbortSignal;
    knownSizeBytes?: number;
  },
): Promise<RangePreviewResult> {
  const signal = options?.signal;
  const rangeHeader = `bytes=0-${Math.max(0, maxBytes - 1)}`;

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Range: rangeHeader },
      signal,
    });
  } catch (error) {
    // If CORS preflight rejects the Range header (browser surfaces a TypeError),
    // retry once without Range and still bound bytes read from the stream.
    if (error instanceof TypeError && !signal?.aborted) {
      response = await fetch(url, { signal });
    } else {
      throw error;
    }
  }

  const status = typeof response.status === "number" ? response.status : 200;

  // S3 returns 416 Range Not Satisfiable for 0-byte objects when Range starts at 0.
  if (status === 416) {
    discardStream(response.body);
    return {
      bytes: new Uint8Array(new ArrayBuffer(0)),
      truncated: false,
      status,
    };
  }

  if (!response.ok) {
    discardStream(response.body);
    throw new RangePreviewHttpError(status);
  }

  const { bytes: rawBytes, exceededLimit } = await readUpToBytes(
    response,
    maxBytes,
  );

  const contentRangeTotal = parseContentRangeTotal(
    response.headers?.get("content-range") ?? null,
  );
  const contentLength = parseFiniteNonNegativeInt(
    response.headers?.get("content-length") ?? null,
  );

  let truncated: boolean;
  if (status === 206) {
    if (contentRangeTotal !== null) {
      truncated = contentRangeTotal > rawBytes.byteLength;
    } else if (
      typeof options?.knownSizeBytes === "number" &&
      Number.isFinite(options.knownSizeBytes) &&
      options.knownSizeBytes >= 0
    ) {
      truncated = options.knownSizeBytes > rawBytes.byteLength;
    } else {
      truncated = exceededLimit || rawBytes.byteLength >= maxBytes;
    }
  } else {
    truncated =
      exceededLimit || (contentLength !== null && contentLength > maxBytes);
  }

  // UTF-8 trimming would drop valid UTF-16 bytes such as a final 0xe9.
  const bytes =
    truncated && !utf16BomEncoding(rawBytes)
      ? trimTrailingIncompleteUtf8(rawBytes)
      : rawBytes;
  return { bytes, truncated, status };
}
