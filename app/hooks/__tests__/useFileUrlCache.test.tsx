import { act, renderHook, waitFor } from "@testing-library/react";
import type { ChatMessage } from "@/types";
import { MAX_CACHE_ENTRIES, useFileUrlCache } from "../useFileUrlCache";

const mockFetch = jest.fn();
const mockFetchOne = jest.fn();
let mockAuth: {
  isAuthenticated: boolean;
  isLoading: boolean;
  isRefreshing?: boolean;
} = { isAuthenticated: true, isLoading: false };
jest.mock("convex/react", () => ({
  useAction: (reference: string) =>
    reference === "get-urls" ? mockFetch : mockFetchOne,
  useConvexAuth: () => mockAuth,
}));
jest.mock("@/convex/_generated/api", () => ({
  api: {
    s3Actions: {
      getFileUrlsBatchAction: "get-urls",
      getFileUrlAction: "get-url",
    },
  },
}));
jest.mock("@/lib/utils/file-utils", () => ({
  isSupportedImageMediaType: (type: string) => type === "image/png",
}));

function images(count: number): ChatMessage[] {
  return [
    {
      id: "msg",
      role: "user",
      parts: Array.from({ length: count }, (_, i) => ({
        type: "file",
        fileId: `file-${i}`,
        s3Key: `key-${i}`,
        mediaType: "image/png",
      })),
    },
  ] as unknown as ChatMessage[];
}

const urlsFor = ({ fileIds }: { fileIds: string[] }, prefix: string) =>
  Object.fromEntries(fileIds.map((id) => [id, `${prefix}/${id}`]));

/** Lets requests made in the same tick leave together. */
const flush = () => act(async () => {});

describe("signed URL cache lifetime", () => {
  const receivedAt = Date.parse("2026-10-29T12:00:00Z");

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetchOne.mockReset();
    mockAuth = { isAuthenticated: true, isLoading: false };
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { query: "X-Amz-Expires=2400", minutes: 39 },
    { query: "X-Amz-Expires=3600", minutes: 50 },
    { query: "", minutes: 50 },
    { query: "X-Amz-Date=20261029T100000Z&X-Amz-Expires=2400", minutes: 39 },
  ])("expires at minute $minutes for $query", ({ query, minutes }) => {
    const now = jest.spyOn(Date, "now").mockReturnValue(receivedAt);
    const url = `https://files.example/object?${query}`;
    const { result } = renderHook(() => useFileUrlCache([]));
    result.current.setCachedUrl("file-0", url);
    now.mockReturnValue(receivedAt + minutes * 60_000 - 1);
    expect(result.current.getCachedUrl("file-0")).toBe(url);
    now.mockReturnValue(receivedAt + minutes * 60_000);
    expect(result.current.getCachedUrl("file-0")).toBeNull();
  });

  it("also expires loaded image URLs and permits refetching them", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(receivedAt);
    const url = "https://files.example/image?X-Amz-Expires=2400";
    mockFetch.mockResolvedValue({ "file-0": url });
    const { result } = renderHook(() => useFileUrlCache(images(1)));
    await act(async () => {
      await expect(result.current.loadImageUrl("file-0")).resolves.toBe(url);
    });
    expect(result.current.getCachedUrl("file-0")).toBe(url);
    now.mockReturnValue(receivedAt + 39 * 60_000);
    expect(result.current.getCachedUrl("file-0")).toBeNull();
    mockFetch.mockResolvedValue({
      "file-0": "https://files.example/refreshed",
    });
    await act(async () => {
      await expect(result.current.loadImageUrl("file-0")).resolves.toBe(
        "https://files.example/refreshed",
      );
    });
    expect(result.current.getCachedUrl("file-0")).toBe(
      "https://files.example/refreshed",
    );
  });

  it.each(["abc", "0", "-1", "2400oops", "2400&X-Amz-Expires=3600", "60"])(
    "does not retain unusable or too-short signed lifetimes: %s",
    (lifetime) => {
      const { result } = renderHook(() => useFileUrlCache([]));
      result.current.setCachedUrl(
        "file-0",
        `https://files.example/object?X-Amz-Expires=${lifetime}`,
      );
      expect(result.current.getCachedUrl("file-0")).toBeNull();
    },
  );

  it("does not schedule an idle cleanup interval and bounds entries lazily", () => {
    const intervalSpy = jest.spyOn(globalThis, "setInterval");
    const now = jest.spyOn(Date, "now").mockReturnValue(receivedAt);
    const { result } = renderHook(() => useFileUrlCache([]));

    expect(intervalSpy).not.toHaveBeenCalled();

    // Fill cache to capacity with entries expiring in 39 minutes.
    for (let i = 0; i < MAX_CACHE_ENTRIES; i += 1) {
      result.current.setCachedUrl(
        `file-${i}`,
        `https://files.example/object-${i}?X-Amz-Expires=2400`,
      );
    }

    // Touch file-0 so it is promoted above file-1 in LRU order.
    expect(result.current.getCachedUrl("file-0")).toContain("object-0");

    // Writing one more entry evicts the least-recently-used active entry (file-1).
    result.current.setCachedUrl(
      "file-overflow",
      "https://files.example/overflow?X-Amz-Expires=3600",
    );
    expect(result.current.getCachedUrl("file-1")).toBeNull();
    expect(result.current.getCachedUrl("file-0")).toContain("object-0");
    expect(result.current.getCachedUrl("file-overflow")).toContain("overflow");

    // After the 39-minute batch expires, writing a new entry lazily prunes
    // expired entries instead of evicting the still-valid overflow entry.
    now.mockReturnValue(receivedAt + 40 * 60_000);
    result.current.setCachedUrl(
      "file-fresh",
      "https://files.example/fresh?X-Amz-Expires=3600",
    );
    expect(result.current.getCachedUrl("file-0")).toBeNull();
    expect(result.current.getCachedUrl("file-overflow")).toContain("overflow");
    expect(result.current.getCachedUrl("file-fresh")).toContain("fresh");
  });
});

describe("on-demand image URL loading", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockFetchOne.mockReset();
    mockAuth = { isAuthenticated: true, isLoading: false };
  });

  it("does not eagerly prefetch image URLs across chat history on mount", async () => {
    mockFetch.mockImplementation(async (args: { fileIds: string[] }) =>
      urlsFor(args, "https://example.com"),
    );
    renderHook(() => useFileUrlCache(images(101)));
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockFetchOne).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "waits for authentication across streaming renders (loading: %s)",
    async (isLoading) => {
      mockAuth = { isAuthenticated: false, isLoading };
      mockFetch.mockResolvedValue({ "file-0": "https://example.com/image" });
      const { result, rerender } = renderHook(
        ({ messages }) => useFileUrlCache(messages),
        {
          initialProps: { messages: images(1) },
        },
      );
      for (let i = 0; i < 20; i++) rerender({ messages: images(1) });
      await flush();
      expect(mockFetch).not.toHaveBeenCalled();
      await expect(result.current.loadImageUrl("file-0")).rejects.toThrow(
        expect.objectContaining({ name: "AbortError" }),
      );
      mockAuth = { isAuthenticated: true, isLoading: false };
      rerender({ messages: images(1) });
      await act(async () => {
        await expect(result.current.loadImageUrl("file-0")).resolves.toBe(
          "https://example.com/image",
        );
      });
      expect(result.current.getCachedUrl("file-0")).toBe(
        "https://example.com/image",
      );
    },
  );

  it("pauses reads while an authenticated session refreshes its rejected token", async () => {
    mockAuth = { isAuthenticated: true, isLoading: false, isRefreshing: true };
    const { result } = renderHook(() => useFileUrlCache(images(2)));
    await expect(result.current.loadImageUrl("file-0")).rejects.toThrow(
      expect.objectContaining({ name: "AbortError" }),
    );
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("requests each image once under StrictMode when loaded in the same tick", async () => {
    mockFetch.mockResolvedValue({ "file-0": "https://example.com/current" });
    const { result } = renderHook(() => useFileUrlCache(images(1)), {
      reactStrictMode: true,
    });
    await act(async () => {
      await Promise.all([
        result.current.loadImageUrl("file-0"),
        result.current.loadImageUrl("file-0"),
      ]);
    });
    expect(result.current.getCachedUrl("file-0")).toBe(
      "https://example.com/current",
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("discards an old auth scope's responses without releasing the new scope's requests", async () => {
    const held: Array<(urls: Record<string, string>) => void> = [];
    mockFetch.mockImplementation(
      () => new Promise((resolve) => held.push(resolve)),
    );
    const { result, rerender } = renderHook(
      ({ messages }) => useFileUrlCache(messages),
      { initialProps: { messages: images(101) } },
    );
    const requestAll = () => {
      for (let i = 0; i < 101; i++) {
        void result.current.loadImageUrl(`file-${i}`).catch(() => {});
      }
    };
    requestAll();
    await flush();
    expect(mockFetch).toHaveBeenCalledTimes(3);
    const old = mockFetch.mock.calls.map(([args]) => args);
    mockAuth = { isAuthenticated: false, isLoading: false };
    rerender({ messages: images(101) });
    mockAuth = { isAuthenticated: true, isLoading: false };
    rerender({ messages: images(101) });
    requestAll();
    await flush();
    expect(mockFetch).toHaveBeenCalledTimes(6);

    await act(async () =>
      old.forEach((args, i) => held[i](urlsFor(args, "https://old"))),
    );
    expect(result.current.getCachedUrl("file-0")).toBeNull();
    requestAll();
    await flush();
    expect(mockFetch).toHaveBeenCalledTimes(6);

    await act(async () =>
      mockFetch.mock.calls
        .slice(3)
        .forEach(([args], i) => held[3 + i](urlsFor(args, "https://new"))),
    );
    expect(result.current.getCachedUrl("file-0")).toBe("https://new/file-0");
    expect(result.current.getCachedUrl("file-100")).toBe(
      "https://new/file-100",
    );
    expect(mockFetchOne).not.toHaveBeenCalled();
  });

  it("drops requests that have not left yet when authentication is lost", async () => {
    const { result, rerender } = renderHook(
      ({ messages }) => useFileUrlCache(messages),
      { initialProps: { messages: images(3) } },
    );
    void result.current.loadImageUrl("file-0").catch(() => {});
    void result.current.loadImageUrl("file-1").catch(() => {});
    void result.current.loadImageUrl("file-2").catch(() => {});
    mockAuth = { isAuthenticated: false, isLoading: false };
    rerender({ messages: images(3) });
    await flush();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sends newly arriving IDs without waiting for a pending request", async () => {
    mockFetch
      .mockReturnValueOnce(new Promise(() => {}))
      .mockImplementation(async (args: { fileIds: string[] }) =>
        urlsFor(args, "https://example.com"),
      );
    const { result } = renderHook(() => useFileUrlCache(images(3)));
    void result.current.loadImageUrl("file-0").catch(() => {});
    await flush();
    for (const id of ["file-1", "file-2", "file-2"]) {
      void result.current.loadImageUrl(id).catch(() => {});
      await flush();
    }
    expect(mockFetch.mock.calls.map(([args]) => args.fileIds)).toEqual([
      ["file-0"],
      ["file-1"],
      ["file-2"],
    ]);
    expect(result.current.getCachedUrl("file-2")).toBe(
      "https://example.com/file-2",
    );
    expect(result.current.getCachedUrl("file-0")).toBeNull();
  });

  it("deduplicates pending images across repeated requests", async () => {
    let resolve!: (value: Record<string, string>) => void;
    mockFetch.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { result } = renderHook(() => useFileUrlCache(images(1)));
    void result.current.loadImageUrl("file-0").catch(() => {});
    await flush();
    for (let i = 0; i < 50; i++) {
      void result.current.loadImageUrl("file-0").catch(() => {});
    }
    await flush();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ "file-0": "https://example.com/image" }));
    expect(result.current.getCachedUrl("file-0")).toBe(
      "https://example.com/image",
    );
    void result.current.loadImageUrl("file-0").catch(() => {});
    await flush();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("splits large batches of 101 IDs into batches of 50 and recovers a failed batch file by file", async () => {
    mockFetch
      .mockImplementationOnce(async (args: { fileIds: string[] }) =>
        urlsFor(args, "https://batch"),
      )
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockImplementationOnce(async (args: { fileIds: string[] }) =>
        urlsFor(args, "https://batch"),
      );
    mockFetchOne.mockImplementation(
      async ({ fileId }: { fileId: string }) => `https://single/${fileId}`,
    );
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { result } = renderHook(() => useFileUrlCache(images(101)));
      for (let i = 0; i < 101; i++) {
        void result.current.loadImageUrl(`file-${i}`).catch(() => {});
      }
      await waitFor(() =>
        expect(result.current.getCachedUrl("file-99")).toBe(
          "https://single/file-99",
        ),
      );
      expect(mockFetch.mock.calls.map(([args]) => args.fileIds.length)).toEqual(
        [50, 50, 1],
      );
      expect(result.current.getCachedUrl("file-0")).toBe(
        "https://batch/file-0",
      );
      expect(result.current.getCachedUrl("file-100")).toBe(
        "https://batch/file-100",
      );
      expect(mockFetchOne.mock.calls.map(([args]) => args.fileId)).toEqual(
        Array.from({ length: 50 }, (_, i) => `file-${50 + i}`),
      );
      for (let i = 0; i < 101; i++) {
        void result.current.loadImageUrl(`file-${i}`).catch(() => {});
      }
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockFetchOne).toHaveBeenCalledTimes(50);
    } finally {
      log.mockRestore();
    }
  });

  it("caps fallback concurrency to 4 in-flight calls on transient batch failure and aborts fallback on Convex concurrency limit errors", async () => {
    // Part 1: transient batch failure caps peak concurrent single-file fallbacks to 4 (down from 50).
    let inFlight = 0;
    let peakInFlight = 0;
    mockFetch.mockRejectedValueOnce(new Error("transient gateway error"));
    mockFetchOne.mockImplementation(async ({ fileId }: { fileId: string }) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return `https://single/${fileId}`;
    });

    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { result, unmount } = renderHook(() => useFileUrlCache(images(20)));
      const promises = Array.from({ length: 20 }, (_, i) =>
        result.current.loadImageUrl(`file-${i}`),
      );
      await Promise.all(promises);
      expect(peakInFlight).toBeLessThanOrEqual(4);
      expect(peakInFlight).toBeGreaterThan(0);
      unmount();

      // Part 2: Convex concurrency-limit error rejects without launching a 50x single-file storm.
      mockFetch.mockReset();
      mockFetchOne.mockReset();
      mockFetch.mockRejectedValueOnce(
        new Error(
          "Too many concurrent requests in a short period of time. Spread your requests out over time.",
        ),
      );
      const second = renderHook(() => useFileUrlCache(images(25)));
      const settled = await Promise.allSettled(
        Array.from({ length: 25 }, (_, i) =>
          second.result.current.loadImageUrl(`file-${i}`),
        ),
      );
      expect(settled.every((r) => r.status === "rejected")).toBe(true);
      expect(mockFetchOne).not.toHaveBeenCalled();
      second.unmount();

      // Part 3: an individual fallback concurrency-limit failure stops queued
      // files from starting new actions while preserving already-resolved URLs.
      mockFetch.mockReset();
      mockFetchOne.mockReset();
      const pending = new Map<
        string,
        { resolve: (url: string) => void; reject: (error: Error) => void }
      >();
      mockFetch.mockRejectedValueOnce(new Error("transient gateway error"));
      mockFetchOne.mockImplementation(
        ({ fileId }: { fileId: string }) =>
          new Promise<string>((resolve, reject) => {
            pending.set(fileId, { resolve, reject });
          }),
      );

      const third = renderHook(() => useFileUrlCache(images(7)));
      const thirdPromises = Array.from({ length: 7 }, (_, i) =>
        third.result.current.loadImageUrl(`file-${i}`),
      );
      await waitFor(() => expect(pending.size).toBe(4));

      // Complete one individual fallback successfully so the queue advances normally.
      pending.get("file-0")!.resolve("https://single/file-0");
      await waitFor(() => expect(pending.has("file-4")).toBe(true));

      // Reject an in-flight fallback with Convex's concurrency limit error.
      const concurrencyError = new Error(
        "Too many concurrent requests in a short period of time.",
      );
      pending.get("file-1")!.reject(concurrencyError);
      await flush();

      // Finish the remaining already-started actions; queued file-5 and file-6 must not start.
      pending.get("file-2")!.resolve("https://single/file-2");
      pending.get("file-3")!.resolve("https://single/file-3");
      pending.get("file-4")!.resolve("https://single/file-4");

      const thirdSettled = await Promise.allSettled(thirdPromises);
      for (const idx of [0, 2, 3, 4]) {
        expect(thirdSettled[idx]).toEqual({
          status: "fulfilled",
          value: `https://single/file-${idx}`,
        });
        expect(third.result.current.getCachedUrl(`file-${idx}`)).toBe(
          `https://single/file-${idx}`,
        );
      }
      expect(thirdSettled[1].status).toBe("rejected");
      expect(thirdSettled[5]).toEqual({
        status: "rejected",
        reason: concurrencyError,
      });
      expect(thirdSettled[6]).toEqual({
        status: "rejected",
        reason: concurrencyError,
      });
      expect(mockFetchOne).toHaveBeenCalledTimes(5);
      expect(mockFetchOne.mock.calls.map(([args]) => args.fileId)).toEqual([
        "file-0",
        "file-1",
        "file-2",
        "file-3",
        "file-4",
      ]);
      third.unmount();
    } finally {
      log.mockRestore();
    }
  });
});
