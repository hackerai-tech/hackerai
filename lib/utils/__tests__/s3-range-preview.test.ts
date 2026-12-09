import {
  CHAT_FILES_PANEL_RANGE_BYTES,
  fetchRangePreviewBytes,
  FILE_CONTENT_VIEWER_RANGE_BYTES,
  parseContentRangeTotal,
  RangePreviewHttpError,
  trimTrailingIncompleteUtf8,
} from "../s3-range-preview";

const streamOf = (...chunks: Uint8Array[]) => {
  const cancel = jest.fn(async () => {});
  let index = 0;
  return {
    cancel,
    body: {
      cancel,
      getReader: () => ({
        read: async () =>
          index < chunks.length
            ? { done: false, value: chunks[index++] }
            : { done: true, value: undefined },
        cancel,
      }),
    },
  };
};

describe("s3-range-preview", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("parses valid Content-Range totals and rejects unknown or malformed headers", () => {
    expect(parseContentRangeTotal("bytes 0-524287/10485760")).toBe(10485760);
    expect(parseContentRangeTotal("bytes */0")).toBe(0);
    expect(parseContentRangeTotal("bytes 0-10/*")).toBeNull();
    expect(parseContentRangeTotal("invalid")).toBeNull();
    expect(parseContentRangeTotal(null)).toBeNull();
  });

  it("trims split trailing 2-, 3-, and 4-byte UTF-8 sequences without corrupting valid endings", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8", { fatal: true });

    // Complete UTF-8 endings stay intact.
    const valid = encoder.encode("ok café € 😀");
    expect(decoder.decode(trimTrailingIncompleteUtf8(valid))).toBe(
      "ok café € 😀",
    );

    // Split 2-byte character (é = 0xc3 0xa9).
    const split2 = encoder.encode("café").slice(0, -1);
    expect(decoder.decode(trimTrailingIncompleteUtf8(split2))).toBe("caf");

    // Split 3-byte character (€ = 0xe2 0x82 0xac).
    const split3 = encoder.encode("10€").slice(0, -1);
    expect(decoder.decode(trimTrailingIncompleteUtf8(split3))).toBe("10");

    // Split 4-byte character (😀 = 0xf0 0x9f 0x98 0x80).
    const split4 = encoder.encode("hi😀").slice(0, -2);
    expect(decoder.decode(trimTrailingIncompleteUtf8(split4))).toBe("hi");
  });

  it("sends exact Range headers and handles 206 Partial Content with UTF-8 boundary trimming", async () => {
    const encoder = new TextEncoder();
    const payload = encoder.encode("hello😀");
    // Slice through the middle of the 4-byte emoji (bytes 0..6 out of 9 total).
    const partial = payload.slice(0, 7);
    const { body } = streamOf(partial);

    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 206,
      headers: new Headers({
        "content-range": `bytes 0-${partial.byteLength - 1}/10485760`,
        "content-length": String(partial.byteLength),
      }),
      body,
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await fetchRangePreviewBytes(
      "https://s3.example/big.log",
      FILE_CONTENT_VIEWER_RANGE_BYTES,
    );

    expect(fetchMock).toHaveBeenCalledWith("https://s3.example/big.log", {
      headers: { Range: "bytes=0-524287" },
      signal: undefined,
    });
    expect(result.status).toBe(206);
    expect(result.truncated).toBe(true);
    expect(new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)).toBe(
      "hello",
    );
  });

  it("bounds and cancels oversized 200 OK responses when a server ignores Range", async () => {
    const chunkA = new TextEncoder().encode("A".repeat(16));
    const chunkB = new TextEncoder().encode("B".repeat(16));
    const { body, cancel } = streamOf(chunkA, chunkB);

    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": "32" }),
      body,
    })) as unknown as typeof fetch;

    const result = await fetchRangePreviewBytes(
      "https://s3.example/log.txt",
      20,
    );
    expect(result.status).toBe(200);
    expect(result.truncated).toBe(true);
    expect(new TextDecoder().decode(result.bytes)).toBe(
      "A".repeat(16) + "BBBB",
    );
    expect(cancel).toHaveBeenCalled();
  });

  it("treats 416 Range Not Satisfiable as an empty non-truncated file", async () => {
    const { body, cancel } = streamOf();
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 416,
      headers: new Headers({ "content-range": "bytes */0" }),
      body,
    })) as unknown as typeof fetch;

    const result = await fetchRangePreviewBytes(
      "https://s3.example/empty.txt",
      CHAT_FILES_PANEL_RANGE_BYTES,
    );
    expect(result.status).toBe(416);
    expect(result.truncated).toBe(false);
    expect(result.bytes.byteLength).toBe(0);
    expect(cancel).toHaveBeenCalled();
  });

  it("falls back to bounded GET when CORS preflight rejects the Range header", async () => {
    const fullText = new TextEncoder().encode("fallback preview");
    const { body } = streamOf(fullText);
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": String(fullText.byteLength) }),
        body,
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await fetchRangePreviewBytes(
      "https://s3.example/notes.txt",
      CHAT_FILES_PANEL_RANGE_BYTES,
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://s3.example/notes.txt",
      {
        headers: { Range: "bytes=0-262143" },
        signal: undefined,
      },
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://s3.example/notes.txt",
      {
        signal: undefined,
      },
    );
    expect(result.truncated).toBe(false);
    expect(new TextDecoder().decode(result.bytes)).toBe("fallback preview");
  });

  it("throws RangePreviewHttpError on non-OK HTTP responses", async () => {
    const { body, cancel } = streamOf();
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 403,
      headers: new Headers(),
      body,
    })) as unknown as typeof fetch;

    await expect(
      fetchRangePreviewBytes("https://s3.example/expired.txt", 1024),
    ).rejects.toEqual(expect.any(RangePreviewHttpError));
    expect(cancel).toHaveBeenCalled();
  });
});
