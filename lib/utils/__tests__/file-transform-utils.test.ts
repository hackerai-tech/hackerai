import { processMessageFiles } from "../file-transform-utils";

jest.mock("server-only", () => ({}));
const mockConvexAction = jest.fn();
const mockConvexQuery = jest.fn();
const mockConvexMutation = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(() => ({
    action: mockConvexAction,
    query: mockConvexQuery,
    mutation: mockConvexMutation,
  })),
}));

const makeMessage = (part: Record<string, unknown>) =>
  [
    {
      id: "m1",
      role: "user",
      parts: [{ type: "text", text: "what is this?" }, part],
    },
  ] as any;

const VALID_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
    "base64",
  ),
);

const MINIMAL_JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01,
  0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xff, 0xda, 0x00, 0x0c, 0x03,
  0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
]);

const responseLike = ({
  status = 200,
  headers = {},
  body = null,
}: {
  status?: number;
  headers?: Record<string, string>;
  body?: {
    getReader: () => { read: () => Promise<any> };
    cancel?: () => Promise<unknown>;
  } | null;
}) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    body,
  }) as Response;

const streamBody = (...chunks: Uint8Array[]) => ({
  getReader: () => {
    let index = 0;
    return {
      read: async () =>
        index < chunks.length
          ? { done: false, value: chunks[index++] }
          : { done: true },
    };
  },
});

// A download whose headers arrived but whose body never ends. Like native
// fetch, the connection is released only when the body is cancelled or the
// request's AbortSignal fires; pending reads then reject.
const neverEndingDownload = (
  status: number,
  headers: Record<string, string>,
) => {
  const download = { closed: false, reads: 0 };
  const pendingReads: Array<(error: Error) => void> = [];
  const close = () => {
    download.closed = true;
    pendingReads
      .splice(0)
      .forEach((reject) => reject(new DOMException("closed", "AbortError")));
  };
  const read = () => {
    download.reads += 1;
    return download.closed
      ? Promise.reject(new DOMException("closed", "AbortError"))
      : new Promise<never>((_resolve, reject) => pendingReads.push(reject));
  };
  const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", close, { once: true });
    return responseLike({
      status,
      headers,
      body: {
        cancel: async () => close(),
        getReader: () => ({ read, cancel: async () => close() }),
      },
    });
  });
  return { download, fetchImpl };
};

const fileUrlInfo = (
  url: string,
  overrides: Partial<{
    sizeBytes: number;
    mediaType: string;
    name: string;
    auxiliaryVisionDescription: string;
    auxiliaryVisionModel: string;
    imageValidated: boolean;
    validatedMediaType: string;
  }> = {},
) => ({
  url,
  sizeBytes: overrides.sizeBytes ?? 2 * 1024 * 1024,
  mediaType: overrides.mediaType ?? "image/png",
  name: overrides.name ?? "image.png",
  ...(overrides.auxiliaryVisionDescription && {
    auxiliaryVisionDescription: overrides.auxiliaryVisionDescription,
  }),
  ...(overrides.auxiliaryVisionModel && {
    auxiliaryVisionModel: overrides.auxiliaryVisionModel,
  }),
  ...(overrides.imageValidated !== undefined && {
    imageValidated: overrides.imageValidated,
  }),
  ...(overrides.validatedMediaType !== undefined && {
    validatedMediaType: overrides.validatedMediaType,
  }),
});

describe("processMessageFiles image size guards", () => {
  const originalFetch = global.fetch;
  let consoleWarnSpy: jest.SpyInstance;
  let consoleInfoSpy: jest.SpyInstance;

  beforeEach(() => {
    mockConvexAction.mockReset().mockResolvedValue([]);
    mockConvexQuery.mockReset().mockResolvedValue([]);
    mockConvexMutation.mockReset().mockResolvedValue(null);
    consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    consoleInfoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    consoleWarnSpy.mockRestore();
    consoleInfoSpy.mockRestore();
  });

  it("does not preserve client auxiliary metadata on URL-only images", async () => {
    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        name: "legacy.png",
        url: "https://example.com/legacy.png",
        auxiliaryVisionDescription: "Client-supplied description",
        auxiliaryVisionModel: "google/gemini-3.6-flash",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "legacy.png" omitted: URL-backed image attachments must be reattached before they can be sent to the model]',
    });
    expect(result.messages[0].parts[1]).not.toHaveProperty(
      "auxiliaryVisionDescription",
    );
    expect(result.messages[0].parts[1]).not.toHaveProperty(
      "auxiliaryVisionModel",
    );
  });

  it("omits stored images when trusted file size is over the provider download limit", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/huge.png", {
        sizeBytes: 40 * 1024 * 1024,
        name: "huge.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      throw new Error("Trusted file size should avoid network probes");
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_huge",
        name: "huge.png",
        url: "https://example.com/huge.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      {
        type: "text",
        text: '[Image "huge.png" omitted: 40.0 MB exceeds the 30 MB per-image limit]',
      },
    ]);
  });

  it("omits images when trusted file size exceeds stale message metadata", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/stale-metadata.png", {
        sizeBytes: 40 * 1024 * 1024,
        name: "stale-metadata.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      throw new Error("Trusted file size should avoid network probes");
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_stale",
        name: "stale-metadata.png",
        size: 1024,
        url: "https://example.com/stale-metadata.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "stale-metadata.png" omitted: 40.0 MB exceeds the 30 MB per-image limit]',
    });
  });

  it("keeps stored images when resolved storage size is within limit despite stale oversized metadata", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/actually-small.png", {
        sizeBytes: 2 * 1024 * 1024,
        name: "actually-small.png",
        auxiliaryVisionDescription: "Cached trusted description",
        auxiliaryVisionModel: "google/gemini-3.6-flash",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      return responseLike({
        headers: { "content-length": String(VALID_PNG_BYTES.byteLength) },
        body: streamBody(VALID_PNG_BYTES),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_actually_small",
        name: "actually-small.png",
        size: 40 * 1024 * 1024,
        url: "https://example.com/actually-small.png",
        auxiliaryVisionDescription: "Client-supplied description",
        auxiliaryVisionModel: "google/gemini-3.6-flash",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
      false,
      {
        chatId: "chat-1",
        triggerRunId: "run-1",
        requestId: "run-1",
      },
    );

    expect(result.messages[0].parts[1]).toMatchObject({
      type: "file",
      mediaType: "image/png",
      name: "actually-small.png",
      url: "https://storage.example/actually-small.png",
      auxiliaryVisionDescription: "Cached trusted description",
      auxiliaryVisionModel: "google/gemini-3.6-flash",
    });
    const successEvent = consoleInfoSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find((payload) => payload.event === "persisted_image_reload_succeeded");
    expect(successEvent).toMatchObject({
      service: "agent-long",
      request_id: "run-1",
      user_id: "user123",
      chat_id: "chat-1",
      trigger_run_id: "run-1",
      mode: "ask",
      subscription_tier: "pro",
      reload_stage: "owner_checked_storage_lookup",
      image_count: 1,
      metadata_lookup_image_count: 1,
      legacy_fallback_image_count: 0,
    });
  });

  it("omits URL-backed images when headers are inconclusive but the range probe exceeds 5 MB", async () => {
    mockConvexAction.mockResolvedValue([
      {
        url: "https://storage.example/unknown-size.png",
        mediaType: "image/png",
        name: "unknown-size.png",
      },
    ]);
    global.fetch = jest.fn(async (_url, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return responseLike({});
      }

      return responseLike({
        status: 206,
        body: streamBody(new Uint8Array(5 * 1024 * 1024 + 1)),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_unknown",
        name: "unknown-size.png",
        url: "https://example.com/unknown-size.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "unknown-size.png" omitted: 5.0 MB exceeds the 5 MB per-image limit]',
    });
  });

  it("omits stored images when trusted size is missing and probing is inconclusive", async () => {
    mockConvexAction.mockResolvedValue([
      {
        url: "https://storage.example/no-size.png",
        mediaType: "image/png",
        name: "no-size.png",
      },
    ]);
    global.fetch = jest.fn(async (_url, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return responseLike({});
      }

      return responseLike({ status: 200 });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_no_size",
        name: "no-size.png",
        url: "https://example.com/no-size.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(JSON.stringify(result.messages)).not.toContain(
      "https://storage.example/no-size.png",
    );
    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "no-size.png" omitted: could not verify the image size before sending it to the model. Please reattach a smaller image or use Agent mode for large images.]',
    });
  });

  it("keeps stored images when trusted file size is within the image limit", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/small.png", {
        sizeBytes: 2 * 1024 * 1024,
        name: "small.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      return responseLike({
        headers: { "content-length": String(VALID_PNG_BYTES.byteLength) },
        body: streamBody(VALID_PNG_BYTES),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_small",
        name: "small.png",
        url: "https://example.com/small.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(result.messages[0].parts[1]).toMatchObject({
      type: "file",
      mediaType: "image/png",
      name: "small.png",
      url: "https://storage.example/small.png",
    });
  });

  it("marks small Agent images as already visible while still staging a sandbox copy", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/small.png", {
        sizeBytes: 2 * 1024 * 1024,
        name: "small.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      return responseLike({
        headers: { "content-length": String(VALID_PNG_BYTES.byteLength) },
        body: streamBody(VALID_PNG_BYTES),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_small",
        name: "small.png",
        url: "https://example.com/small.png",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.sandboxFiles[0]).toMatchObject({
      kind: "url",
      url: "https://storage.example/small.png",
    });
    expect(result.sandboxFiles[0].localPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/small\.png$/,
    );
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      expect.objectContaining({
        type: "file",
        mediaType: "image/png",
        name: "small.png",
        url: "https://storage.example/small.png",
        size: 2 * 1024 * 1024,
      }),
      {
        type: "text",
        text: `<inline_image_attachment filename="small.png" sandbox_path="${result.sandboxFiles[0].localPath}" staging="requested_this_run" already_visible_to_model="true" use_sandbox_path_for="file_operations_only" />`,
      },
    ]);
  });

  it("keeps Agent PDFs provider-visible while still staging a sandbox copy", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/report.pdf", {
        sizeBytes: 1024,
        mediaType: "application/pdf",
        name: "report.pdf",
      }),
    ]);

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "application/pdf",
        fileId: "file_pdf",
        name: "report.pdf",
        url: "https://client.example/report.pdf",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.sandboxFiles[0]).toMatchObject({
      kind: "url",
      url: "https://storage.example/report.pdf",
    });
    expect(result.sandboxFiles[0].localPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/report\.pdf$/,
    );
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      expect.objectContaining({
        type: "file",
        mediaType: "application/pdf",
        name: "report.pdf",
        url: "https://storage.example/report.pdf",
        size: 1024,
      }),
      {
        type: "text",
        text: `<attachment filename="report.pdf" local_path="${result.sandboxFiles[0].localPath}" staging="requested_this_run" />`,
      },
    ]);
    expect(result.containsPdfFiles).toBe(true);
  });

  it("keeps oversized Agent PDFs sandbox-only", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/large.pdf", {
        sizeBytes: 21 * 1024 * 1024,
        mediaType: "application/pdf",
        name: "large.pdf",
      }),
    ]);

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "application/pdf",
        fileId: "file_large_pdf",
        name: "large.pdf",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      {
        type: "text",
        text: `<attachment filename="large.pdf" local_path="${result.sandboxFiles[0].localPath}" staging="requested_this_run" />`,
      },
    ]);
    expect(result.containsPdfFiles).toBe(false);
  });

  it("omits stored images whose storage URL does not return valid image bytes", async () => {
    const notImageBytes = new TextEncoder().encode("<html>not an image</html>");
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/not-image.png", {
        sizeBytes: notImageBytes.byteLength,
        name: "not-image.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      return responseLike({
        headers: { "content-length": String(notImageBytes.byteLength) },
        body: streamBody(notImageBytes),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_not_image",
        name: "not-image.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(JSON.stringify(result.messages)).not.toContain(
      "https://storage.example/not-image.png",
    );
    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "not-image.png" omitted: could not verify valid image bytes before sending it to the model. Please reattach or regenerate the image.]',
    });
  });

  it.each([
    {
      label: "an oversized Content-Length",
      status: 200,
      headers: { "content-length": String(40 * 1024 * 1024) },
    },
    { label: "a 503 status", status: 503, headers: {} },
  ])(
    "closes an Ask image download rejected by $label without reading its body",
    async ({ status, headers }) => {
      mockConvexAction.mockResolvedValue([
        fileUrlInfo("https://storage.example/rejected.png", {
          sizeBytes: 2 * 1024 * 1024,
          name: "rejected.png",
        }),
      ]);
      const { download, fetchImpl } = neverEndingDownload(status, headers);
      global.fetch = fetchImpl as any;

      const result = await processMessageFiles(
        makeMessage({
          type: "file",
          mediaType: "image/png",
          fileId: "file_rejected",
          name: "rejected.png",
        }),
        "ask",
        "user123",
        undefined,
        "pro",
      );

      expect(result.messages[0].parts[1]).toEqual({
        type: "text",
        text: '[Image "rejected.png" omitted: could not verify valid image bytes before sending it to the model. Please reattach or regenerate the image.]',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(download).toEqual({ closed: true, reads: 0 });
    },
  );

  it("closes a rejected Agent image download while keeping the image sandbox-only", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/rejected.png", {
        sizeBytes: 2 * 1024 * 1024,
        name: "rejected.png",
      }),
    ]);
    const { download, fetchImpl } = neverEndingDownload(200, {
      "content-length": String(40 * 1024 * 1024),
    });
    global.fetch = fetchImpl as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_rejected",
        name: "rejected.png",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      {
        type: "text",
        text: `<attachment filename="rejected.png" local_path="${result.sandboxFiles[0].localPath}" staging="requested_this_run" />`,
      },
    ]);
    expect(download).toEqual({ closed: true, reads: 0 });
  });

  it("omits non-streaming image responses without a content length before reading bytes", async () => {
    const arrayBuffer = jest.fn(async () => VALID_PNG_BYTES.buffer);
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/no-length.png", {
        name: "no-length.png",
      }),
    ]);
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: {
        get: () => null,
      },
      body: null,
      arrayBuffer,
    })) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_no_length",
        name: "no-length.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "no-length.png" omitted: could not verify valid image bytes before sending it to the model. Please reattach or regenerate the image.]',
    });
  });

  it("corrects stored image media type when storage bytes disagree with stale metadata", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/photo.jpg", {
        sizeBytes: MINIMAL_JPEG_BYTES.byteLength,
        mediaType: "image/png",
        name: "photo.jpg",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      return responseLike({
        headers: { "content-length": String(MINIMAL_JPEG_BYTES.byteLength) },
        body: streamBody(MINIMAL_JPEG_BYTES),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        fileId: "file_jpeg",
        name: "photo.jpg",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(result.messages[0].parts[1]).toMatchObject({
      type: "file",
      mediaType: "image/jpeg",
      url: "https://storage.example/photo.jpg",
    });
  });

  it("stages invalid Agent images into the sandbox without sending them inline to the provider", async () => {
    const notImageBytes = new TextEncoder().encode("not a png");
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/broken.png", {
        sizeBytes: notImageBytes.byteLength,
        name: "broken.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      return responseLike({
        headers: { "content-length": String(notImageBytes.byteLength) },
        body: streamBody(notImageBytes),
      });
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_broken",
        mediaType: "image/png",
        name: "broken.png",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.sandboxFiles[0]).toMatchObject({
      kind: "url",
      url: "https://storage.example/broken.png",
    });
    expect(result.sandboxFiles[0].localPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/broken\.png$/,
    );
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      {
        type: "text",
        text: `<attachment filename="broken.png" local_path="${result.sandboxFiles[0].localPath}" staging="requested_this_run" />`,
      },
    ]);
  });

  it("does not probe or convert inline URL file parts without fileId", async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "application/pdf",
        name: "inline.pdf",
        url: "https://example.com/inline.pdf",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.messages[0].parts[1]).toMatchObject({
      type: "file",
      mediaType: "application/pdf",
      url: "https://example.com/inline.pdf",
    });
  });

  it("omits inline URL image file parts without fileId before provider use", async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        mediaType: "image/png",
        name: "legacy-huge.png",
        url: "https://example.com/legacy-huge.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(result.messages)).not.toContain(
      "https://example.com/legacy-huge.png",
    );
    expect(result.messages[0].parts[1]).toEqual({
      type: "text",
      text: '[Image "legacy-huge.png" omitted: URL-backed image attachments must be reattached before they can be sent to the model]',
    });
  });

  it("stages oversized Agent images into the sandbox instead of sending them inline", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/large.png", {
        sizeBytes: 8 * 1024 * 1024,
        name: "large.png",
      }),
    ]);
    global.fetch = jest.fn(async () => {
      throw new Error("Agent image with declared size should not be probed");
    }) as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_large",
        mediaType: "image/png",
        name: "large.png",
        size: 8 * 1024 * 1024,
        url: "https://example.com/large.png",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.sandboxFiles[0]).toMatchObject({
      kind: "url",
      url: "https://storage.example/large.png",
    });
    expect(result.sandboxFiles[0].localPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/large\.png$/,
    );
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      {
        type: "text",
        text: `<attachment filename="large.png" local_path="${result.sandboxFiles[0].localPath}" staging="requested_this_run" />`,
      },
    ]);
  });

  it("probes legacy Agent images without trusted size before provider use", async () => {
    mockConvexAction.mockResolvedValue([
      {
        url: "https://storage.example/legacy-large.png",
        mediaType: "image/png",
        name: "legacy-large.png",
      },
    ]);
    const cancelRangeBody = jest.fn(async () => undefined);
    const fetchSpy = jest.fn(async (_url, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return responseLike({});
      }
      return responseLike({
        status: 206,
        headers: {
          "content-range": `bytes 0-${5 * 1024 * 1024}/${40 * 1024 * 1024}`,
        },
        body: {
          cancel: cancelRangeBody,
          getReader: () => {
            throw new Error("Known range total should avoid reading the body");
          },
        },
      });
    });
    global.fetch = fetchSpy as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_legacy_large",
        mediaType: "image/png",
        name: "legacy-large.png",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cancelRangeBody).toHaveBeenCalledTimes(1);
    expect(result.sandboxFiles).toHaveLength(1);
    const localPath = result.sandboxFiles[0].localPath;
    expect(localPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/legacy-large\.png$/,
    );
    expect(result.sandboxFiles[0]).toMatchObject({
      kind: "url",
      url: "https://storage.example/legacy-large.png",
    });
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
      {
        type: "text",
        text: `<attachment filename="legacy-large.png" local_path="${localPath}" staging="requested_this_run" />`,
      },
    ]);
  });

  it("falls back to legacy file URL action when metadata-aware action is not deployed", async () => {
    mockConvexAction
      .mockRejectedValueOnce(
        new Error(
          "Could not find public function for 's3Actions:getFileUrlInfosByFileIdsAction'.",
        ),
      )
      .mockResolvedValueOnce(["https://storage.example/secret.txt"]);

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_secret",
        mediaType: "text/plain",
        name: "secret.txt",
        size: 100,
        url: "https://client.example/secret.txt",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(mockConvexAction).toHaveBeenCalledTimes(2);
    expect(result.sandboxFiles).toHaveLength(1);
    expect(result.sandboxFiles[0]).toMatchObject({
      kind: "url",
      url: "https://storage.example/secret.txt",
    });
    expect(result.sandboxFiles[0].localPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/secret\.txt$/,
    );
    expect(JSON.stringify(result.messages)).not.toContain(
      "https://client.example/secret.txt",
    );
  });

  it("reports renewal provenance only for owner-checked user images it keeps provider-visible", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/user.png", { sizeBytes: 100 }),
      fileUrlInfo("https://storage.example/report.pdf", {
        mediaType: "application/pdf",
        name: "report.pdf",
        sizeBytes: 100,
      }),
      null,
      fileUrlInfo("https://storage.example/broken.png", { sizeBytes: 100 }),
      fileUrlInfo("https://storage.example/assistant.png", { sizeBytes: 100 }),
    ]);
    global.fetch = jest.fn(async (url: string) =>
      responseLike({
        body: streamBody(
          String(url).includes("broken")
            ? new TextEncoder().encode("not a png")
            : VALID_PNG_BYTES,
        ),
      }),
    ) as any;

    const result = await processMessageFiles(
      [
        {
          id: "m1",
          role: "user",
          parts: [
            {
              type: "file",
              mediaType: "image/png",
              fileId: "file_user",
              name: "user.png",
              // A client URL is never provenance; storage's URL replaces it.
              url: "https://client.example/user.png",
            },
            {
              type: "file",
              mediaType: "application/pdf",
              fileId: "file_pdf",
              name: "report.pdf",
            },
            {
              type: "file",
              mediaType: "image/png",
              fileId: "file_unowned",
              name: "other.png",
              url: "https://client.example/other.png",
            },
            {
              type: "file",
              mediaType: "image/png",
              fileId: "file_broken",
              name: "broken.png",
            },
            {
              type: "file",
              mediaType: "image/png",
              url: "data:image/png;base64,AA",
            },
          ],
        },
        {
          id: "m2",
          role: "assistant",
          parts: [
            {
              type: "file",
              mediaType: "image/png",
              fileId: "file_assistant",
              name: "assistant.png",
            },
          ],
        },
      ] as any,
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(mockConvexAction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: "user123",
        fileIds: [
          "file_user",
          "file_pdf",
          "file_unowned",
          "file_broken",
          "file_assistant",
        ],
      }),
    );
    expect(result.ownerCheckedUserImageUrls).toEqual([
      { fileId: "file_user", url: "https://storage.example/user.png" },
    ]);
  });

  it("does not stage a client-supplied URL when storage resolution fails", async () => {
    mockConvexAction.mockResolvedValue([null]);

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_unowned",
        mediaType: "text/plain",
        name: "notes.txt",
        size: 100,
        url: "http://169.254.169.254/latest/meta-data",
      }),
      "agent",
      "user123",
      "/home/user/upload",
      "pro",
    );

    expect(result.sandboxFiles).toEqual([]);
    expect(JSON.stringify(result.messages)).not.toContain("169.254.169.254");
  });

  it("passes ask-mode HTTPS PDFs by storage-resolved signed URL without downloading or trusting the client URL", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/trusted.pdf?X-Amz-Signature=sig", {
        sizeBytes: 3 * 1024 * 1024,
        mediaType: "application/pdf",
        name: "trusted.pdf",
      }),
    ]);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_pdf",
        mediaType: "application/pdf",
        name: "trusted.pdf",
        size: 3 * 1024 * 1024,
        url: "http://169.254.169.254/latest/meta-data",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.containsPdfFiles).toBe(true);
    expect(result.messages[0].parts[1]).toMatchObject({
      type: "file",
      url: "https://storage.example/trusted.pdf?X-Amz-Signature=sig",
    });
    expect(JSON.stringify(result.messages)).not.toContain("169.254.169.254");
  });

  it("supports inlineAskPdfs base64 fallback from the storage-resolved URL, never the client URL", async () => {
    mockConvexAction.mockResolvedValue([
      fileUrlInfo("https://storage.example/trusted.pdf", {
        sizeBytes: 100,
        mediaType: "application/pdf",
        name: "trusted.pdf",
      }),
    ]);
    const fetchSpy = jest.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }));
    global.fetch = fetchSpy as any;

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_pdf",
        mediaType: "application/pdf",
        name: "trusted.pdf",
        size: 100,
        url: "http://169.254.169.254/latest/meta-data",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
      false,
      undefined,
      { inlineAskPdfs: true },
    );

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://storage.example/trusted.pdf",
      expect.any(Object),
    );
    expect(
      fetchSpy.mock.calls.some(([url]) =>
        String(url).includes("169.254.169.254"),
      ),
    ).toBe(false);
    expect(result.messages[0].parts[1]).toMatchObject({
      type: "file",
      url: "data:application/pdf;base64,AQID",
    });
  });

  it("validates unvalidated S3 images once, persists image_validated, and skips S3 downloads on repeat turns", async () => {
    const previousServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
    try {
      let downloadedBytes = 0;
      const fetchSpy = jest.fn(async () => {
        downloadedBytes += VALID_PNG_BYTES.byteLength;
        return responseLike({ body: streamBody(VALID_PNG_BYTES) });
      });
      global.fetch = fetchSpy as any;

      // Turn 1: image has not yet been validated in Convex; must download once and persist flag.
      mockConvexAction.mockResolvedValueOnce([
        fileUrlInfo("https://storage.example/photo.jpg", {
          sizeBytes: 2 * 1024 * 1024,
          mediaType: "image/jpeg",
          name: "photo.jpg",
        }),
      ]);

      const turn1 = await processMessageFiles(
        makeMessage({
          type: "file",
          fileId: "file_img_1",
          mediaType: "image/jpeg",
          name: "photo.jpg",
          // Client-supplied flag must never bypass server validation.
          imageValidated: true,
          validatedMediaType: "image/png",
        }),
        "agent",
        "user123",
        "/home/user/upload",
        "pro",
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(downloadedBytes).toBe(VALID_PNG_BYTES.byteLength);
      expect(turn1.messages[0].parts[1]).toMatchObject({
        type: "file",
        mediaType: "image/png",
        url: "https://storage.example/photo.jpg",
      });
      expect(mockConvexMutation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          serviceKey: "test-service-key",
          userId: "user123",
          fileId: "file_img_1",
          validatedMediaType: "image/png",
        }),
      );

      // Turn 2: Convex record now reports imageValidated === true; skip S3 download (0 bytes).
      fetchSpy.mockClear();
      mockConvexMutation.mockClear();
      downloadedBytes = 0;
      mockConvexAction.mockResolvedValueOnce([
        fileUrlInfo("https://storage.example/photo.jpg", {
          sizeBytes: 2 * 1024 * 1024,
          mediaType: "image/jpeg",
          name: "photo.jpg",
          imageValidated: true,
          validatedMediaType: "image/png",
        }),
      ]);

      const turn2 = await processMessageFiles(
        makeMessage({
          type: "file",
          fileId: "file_img_1",
          mediaType: "image/jpeg",
          name: "photo.jpg",
        }),
        "agent",
        "user123",
        "/home/user/upload",
        "pro",
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(downloadedBytes).toBe(0);
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(turn2.messages[0].parts[1]).toMatchObject({
        type: "file",
        mediaType: "image/png",
        url: "https://storage.example/photo.jpg",
      });
      expect(turn2.ownerCheckedUserImageUrls).toEqual([
        { fileId: "file_img_1", url: "https://storage.example/photo.jpg" },
      ]);
    } finally {
      if (previousServiceKey === undefined) {
        delete process.env.CONVEX_SERVICE_ROLE_KEY;
      } else {
        process.env.CONVEX_SERVICE_ROLE_KEY = previousServiceKey;
      }
    }
  });

  it("never skips image validation for oversized files or unsupported validatedMediaType", async () => {
    const fetchSpy = jest.fn(async () =>
      responseLike({ body: streamBody(new TextEncoder().encode("not image")) }),
    );
    global.fetch = fetchSpy as any;

    // Oversized image is still omitted in Ask mode even when imageValidated is true.
    mockConvexAction.mockResolvedValueOnce([
      fileUrlInfo("https://storage.example/huge.png", {
        sizeBytes: 6 * 1024 * 1024,
        mediaType: "image/png",
        name: "huge.png",
        imageValidated: true,
        validatedMediaType: "image/png",
      }),
    ]);
    const oversized = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_huge",
        mediaType: "image/png",
        name: "huge.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );
    expect(oversized.messages[0].parts[1]).toMatchObject({
      type: "text",
      text: expect.stringContaining("omitted"),
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Unsupported validatedMediaType forces re-validation and rejects invalid bytes.
    mockConvexAction.mockResolvedValueOnce([
      fileUrlInfo("https://storage.example/bad.png", {
        sizeBytes: 1024,
        mediaType: "image/png",
        name: "bad.png",
        imageValidated: true,
        validatedMediaType: "text/html",
      }),
    ]);
    const unsupported = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_bad",
        mediaType: "image/png",
        name: "bad.png",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(unsupported.messages[0].parts[1]).toMatchObject({
      type: "text",
      text: expect.stringContaining("could not verify valid image bytes"),
    });
  });

  it("rejects structurally invalid image bytes even when declared media type disagrees with magic bytes", async () => {
    const previousServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
    try {
      // PNG magic signature followed by truncated garbage (no IHDR/IDAT/IEND chunks),
      // misdeclared as image/jpeg to exercise the declared_media_type_mismatch recovery path.
      const truncatedPng = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
      ]);
      mockConvexAction.mockResolvedValueOnce([
        fileUrlInfo("https://storage.example/corrupt.jpg", {
          sizeBytes: truncatedPng.byteLength,
          mediaType: "image/jpeg",
          name: "corrupt.jpg",
        }),
      ]);
      global.fetch = jest.fn(async () =>
        responseLike({
          headers: { "content-length": String(truncatedPng.byteLength) },
          body: streamBody(truncatedPng),
        }),
      ) as any;

      const result = await processMessageFiles(
        makeMessage({
          type: "file",
          fileId: "file_corrupt_mislabeled",
          mediaType: "image/jpeg",
          name: "corrupt.jpg",
        }),
        "ask",
        "user123",
        undefined,
        "pro",
      );

      expect(result.messages[0].parts[1]).toEqual({
        type: "text",
        text: '[Image "corrupt.jpg" omitted: could not verify valid image bytes before sending it to the model. Please reattach or regenerate the image.]',
      });
      expect(mockConvexMutation).not.toHaveBeenCalled();
    } finally {
      if (previousServiceKey === undefined) {
        delete process.env.CONVEX_SERVICE_ROLE_KEY;
      } else {
        process.env.CONVEX_SERVICE_ROLE_KEY = previousServiceKey;
      }
    }
  });

  it("strips client URLs from stored ask-mode non-media file parts", async () => {
    mockConvexQuery.mockResolvedValue([]);

    const result = await processMessageFiles(
      makeMessage({
        type: "file",
        fileId: "file_text",
        mediaType: "text/plain",
        name: "notes.txt",
        size: 100,
        url: "http://169.254.169.254/latest/meta-data",
      }),
      "ask",
      "user123",
      undefined,
      "pro",
    );

    expect(JSON.stringify(result.messages)).not.toContain("169.254.169.254");
    expect(result.messages[0].parts).toEqual([
      { type: "text", text: "what is this?" },
    ]);
  });
});
