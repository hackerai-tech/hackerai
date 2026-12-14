import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import {
  resetMockConvexAuth,
  setMockConvexAuth,
  useAction,
} from "convex/react";
import type { ComponentProps } from "react";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { useFileUrlCache } from "@/app/hooks/useFileUrlCache";
import { startBlobDownload } from "@/lib/utils/file-download";
import { toast } from "sonner";
import { FilePartRenderer } from "../FilePartRenderer";

jest.mock("@/lib/utils/file-download", () => ({
  startBlobDownload: jest.fn(),
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ alt, src, ...props }: any) => {
    const React = require("react");
    return React.createElement("img", { alt, src, ...props });
  },
}));

describe("FilePartRenderer", () => {
  let mockGetFileUrlAction: jest.Mock;
  let cache: Map<string, string>;

  beforeEach(() => {
    mockGetFileUrlAction = useAction({} as any) as unknown as jest.Mock;
    mockGetFileUrlAction.mockReset();
    cache = new Map();
  });

  function renderWithCache(
    part: ComponentProps<typeof FilePartRenderer>["part"],
  ) {
    return render(withCache(part));
  }

  function withCache(part: ComponentProps<typeof FilePartRenderer>["part"]) {
    return (
      <FileUrlCacheProvider
        getCachedUrl={(fileId) => cache.get(fileId) ?? null}
        setCachedUrl={(fileId, url) => cache.set(fileId, url)}
      >
        <FilePartRenderer
          part={part}
          partIndex={0}
          messageId="message-1"
          totalFileParts={1}
        />
      </FileUrlCacheProvider>
    );
  }

  it("shows a loading image tile instead of a transient unavailable error while fetching a file URL", async () => {
    let resolveUrl: (url: string) => void = () => {};
    mockGetFileUrlAction.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveUrl = resolve;
      }),
    );

    renderWithCache({
      fileId: "file-1" as any,
      name: "screenshot.png",
      mediaType: "image/png",
      s3Key: "uploads/screenshot.png",
    });

    expect(
      screen.queryByText("Image URL not available"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("status", { name: "Loading screenshot.png" }),
    ).toBeInTheDocument();

    await act(async () => {
      resolveUrl("https://files.example/screenshot.png");
    });

    expect(await screen.findByAltText("screenshot.png")).toHaveAttribute(
      "src",
      "https://files.example/screenshot.png",
    );
    expect(cache.get("file-1")).toBe("https://files.example/screenshot.png");
  });

  it("keeps an unsupported raw-image original available as a named download", () => {
    renderWithCache({
      name: "camera-original.dng",
      mediaType: "image/x-adobe-dng",
      url: "https://files.example/camera-original.dng",
    });

    expect(screen.getByText("camera-original.dng")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /View .* in full size/ }),
    ).not.toBeInTheDocument();
  });

  describe("document downloads", () => {
    const originalFetch = global.fetch;
    const oldUrl = "https://files.example/old-signed-url";
    const freshUrl = "https://files.example/fresh-signed-url";
    const part = {
      fileId: "file-1" as NonNullable<
        ComponentProps<typeof FilePartRenderer>["part"]["fileId"]
      >,
      name: "report.txt",
      mediaType: "text/plain",
      url: oldUrl,
    };
    const blob = new Blob(["download fixture"]);
    let fetchMock: jest.Mock;

    beforeEach(() => {
      fetchMock = jest
        .fn()
        .mockResolvedValue({ ok: true, blob: async () => blob });
      global.fetch = fetchMock;
      jest.mocked(startBlobDownload).mockClear();
      jest.mocked(toast.error).mockClear();
      mockGetFileUrlAction.mockResolvedValue(freshUrl);
    });

    afterEach(() => {
      global.fetch = originalFetch;
      resetMockConvexAuth();
      jest.restoreAllMocks();
    });

    async function clickDownload() {
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Download report.txt" }),
        );
      });
    }

    it.each([
      { cachedUrl: oldUrl, elapsedMinutes: 51 },
      {
        cachedUrl: "https://files.example/short-lived?X-Amz-Expires=2400",
        elapsedMinutes: 41,
      },
    ])(
      "refreshes after $elapsedMinutes minutes without remounting, then reuses the cache",
      async ({ cachedUrl, elapsedMinutes }) => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
        const { result } = renderHook(() => useFileUrlCache([]));
        result.current.setCachedUrl("file-1", cachedUrl);
        render(
          <FileUrlCacheProvider {...result.current}>
            <FilePartRenderer
              part={{ ...part, url: cachedUrl }}
              partIndex={0}
              messageId="message-1"
            />
          </FileUrlCacheProvider>,
        );
        now.mockReturnValue(1_000 + elapsedMinutes * 60 * 1_000);

        await clickDownload();

        expect(mockGetFileUrlAction).toHaveBeenCalledWith({ fileId: "file-1" });
        expect(fetchMock).toHaveBeenCalledWith(freshUrl);
        expect(fetchMock).not.toHaveBeenCalledWith(cachedUrl);
        expect(startBlobDownload).toHaveBeenCalledWith(blob, "report.txt");
        expect(result.current.getCachedUrl("file-1")).toBe(freshUrl);

        mockGetFileUrlAction.mockClear();
        await clickDownload();
        expect(mockGetFileUrlAction).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenLastCalledWith(freshUrl);
        expect(startBlobDownload).toHaveBeenCalledTimes(2);
      },
    );

    it("prefers a current cached URL over the URL stored on the attachment", async () => {
      cache.set("file-1", freshUrl);
      renderWithCache(part);
      await clickDownload();
      expect(mockGetFileUrlAction).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(freshUrl);
    });

    it("resolves file IDs on each click when no cache provider is available", async () => {
      render(
        <FilePartRenderer part={part} partIndex={0} messageId="message-1" />,
      );
      await clickDownload();
      mockGetFileUrlAction.mockResolvedValue("https://files.example/newer-url");
      await clickDownload();
      expect(fetchMock).toHaveBeenLastCalledWith(
        "https://files.example/newer-url",
      );
      expect(fetchMock).not.toHaveBeenCalledWith(oldUrl);
    });

    it("downloads a direct URL when the attachment has no file ID", async () => {
      renderWithCache({ ...part, fileId: undefined });
      await clickDownload();
      expect(mockGetFileUrlAction).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(oldUrl);
      expect(startBlobDownload).toHaveBeenCalledWith(blob, "report.txt");
    });

    it("shows an unavailable error instead of downloading a stale fallback URL", async () => {
      mockGetFileUrlAction.mockResolvedValue(null);
      renderWithCache(part);
      await clickDownload();
      expect(
        screen.getByText("Failed to get download URL"),
      ).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(startBlobDownload).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "Download report.txt" }),
      ).not.toBeInTheDocument();
    });

    it("keeps a stored file's card usable while the session loads", async () => {
      setMockConvexAuth({ isLoading: true });
      renderWithCache(part);

      await clickDownload();

      expect(mockGetFileUrlAction).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(
        "Reconnecting. Try the download again in a moment.",
      );
      expect(
        screen.queryByText("Failed to get download URL"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Download report.txt" }),
      ).toBeEnabled();
    });

    it.each([
      { name: "a cached URL", cached: true, fileId: part.fileId },
      { name: "a direct URL", cached: false, fileId: undefined },
    ])(
      "downloads $name while the session loads",
      async ({ cached, fileId }) => {
        if (cached) cache.set("file-1", freshUrl);
        setMockConvexAuth({ isLoading: true });
        renderWithCache({ ...part, fileId });

        await clickDownload();

        expect(mockGetFileUrlAction).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledWith(cached ? freshUrl : oldUrl);
        expect(startBlobDownload).toHaveBeenCalledWith(blob, "report.txt");
      },
    );

    it("downloads a stored DNG original through the file card without fetching an inline preview", async () => {
      const original = new Blob(["raw sensor bytes"], {
        type: "image/x-adobe-dng",
      });
      fetchMock.mockResolvedValue({ ok: true, blob: async () => original });
      renderWithCache({
        fileId: part.fileId,
        name: "camera-original.dng",
        mediaType: "image/x-adobe-dng",
        s3Key: "uploads/camera-original.dng",
      });

      expect(mockGetFileUrlAction).not.toHaveBeenCalled();
      expect(screen.queryByRole("img")).not.toBeInTheDocument();

      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Download camera-original.dng" }),
        );
      });

      expect(mockGetFileUrlAction).toHaveBeenCalledWith({ fileId: "file-1" });
      expect(fetchMock).toHaveBeenCalledWith(freshUrl);
      expect(startBlobDownload).toHaveBeenCalledWith(
        original,
        "camera-original.dng",
      );
    });

    it("allows retry after a temporary URL-resolution failure without remounting", async () => {
      jest.spyOn(console, "error").mockImplementation(() => {});
      mockGetFileUrlAction.mockRejectedValueOnce(
        new Error("Connection interrupted"),
      );
      renderWithCache(part);

      await clickDownload();

      expect(toast.error).toHaveBeenCalledWith("Connection interrupted");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "Download report.txt" }),
      ).toBeEnabled();

      await clickDownload();

      expect(fetchMock).toHaveBeenCalledWith(freshUrl);
      expect(fetchMock).not.toHaveBeenCalledWith(oldUrl);
      expect(startBlobDownload).toHaveBeenCalledWith(blob, "report.txt");
    });

    it.each([
      { source: "a stored", fileId: part.fileId, url: undefined },
      { source: "a direct", fileId: undefined, url: oldUrl },
    ])(
      "keeps $source image downloadable through its file card when it fails to load",
      async ({ fileId, url }) => {
        if (fileId) cache.set(fileId, oldUrl);
        renderWithCache({
          fileId,
          url,
          name: "capture.png",
          mediaType: "image/png",
        });

        fireEvent.error(await screen.findByAltText("capture.png"));

        expect(screen.queryByRole("img")).not.toBeInTheDocument();
        expect(screen.getByText("Document")).toBeInTheDocument();
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", { name: "Download capture.png" }),
          );
        });
        expect(fetchMock).toHaveBeenCalledWith(oldUrl);
        expect(startBlobDownload).toHaveBeenCalledWith(blob, "capture.png");
      },
    );

    it("shows a replacement URL inline again after an image failure", async () => {
      const image = { name: "capture.png", mediaType: "image/png" };
      const { rerender } = renderWithCache({ ...image, url: oldUrl });
      fireEvent.error(screen.getByAltText("capture.png"));
      expect(
        screen.getByRole("button", { name: "Download capture.png" }),
      ).toBeInTheDocument();

      rerender(withCache({ ...image, url: freshUrl }));

      expect(await screen.findByAltText("capture.png")).toHaveAttribute(
        "src",
        freshUrl,
      );
      expect(
        screen.queryByRole("button", { name: "Download capture.png" }),
      ).not.toBeInTheDocument();
    });

    it("does not spin a loader icon while an off-screen image placeholder is deferred", () => {
      let observerCallback: IntersectionObserverCallback | undefined;
      const OriginalIntersectionObserver = globalThis.IntersectionObserver;
      class MockIntersectionObserver implements IntersectionObserver {
        readonly root = null;
        readonly rootMargin = "";
        readonly thresholds = [];
        constructor(callback: IntersectionObserverCallback) {
          observerCallback = callback;
        }
        disconnect() {}
        observe() {}
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
        unobserve() {}
      }
      globalThis.IntersectionObserver = MockIntersectionObserver;

      try {
        mockGetFileUrlAction.mockReturnValueOnce(new Promise(() => {}));
        const { container } = renderWithCache({
          fileId: "file-offscreen" as FilePart["fileId"],
          name: "capture.png",
          mediaType: "image/png",
        });

        expect(
          screen.getByRole("status", { name: "Loading capture.png" }),
        ).toBeInTheDocument();
        expect(container.querySelector(".animate-spin")).toBeNull();

        act(() => {
          observerCallback?.(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            {} as IntersectionObserver,
          );
        });

        expect(container.querySelector(".animate-spin")).not.toBeNull();
      } finally {
        globalThis.IntersectionObserver = OriginalIntersectionObserver;
      }
    });
  });
});
