import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { toast } from "sonner";
import { ImageViewer } from "../ImageViewer";

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ alt, ...props }: any) => <img alt={alt} {...props} />,
}));

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
  },
}));

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: jest.fn(() => false),
  revealFileInDir: jest.fn(),
  saveFileToLocal: jest.fn(),
  saveBinaryFileToLocal: jest.fn(),
}));

describe("ImageViewer downloads", () => {
  const imageSrc = "https://files.example/screenshot.png";
  const originalFetch = global.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let fetchMock: jest.Mock;
  let downloaded: Array<{ href: string; name: string }>;
  let rerender: ReturnType<typeof render>["rerender"];
  let unmount: ReturnType<typeof render>["unmount"];

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
    URL.createObjectURL = jest.fn(() => "blob:image-fixture");
    URL.revokeObjectURL = jest.fn();
    downloaded = [];
    jest.spyOn(window, "open").mockReturnValue(null);
    jest
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloaded.push({ href: this.href, name: this.download });
      });
    ({ rerender, unmount } = render(
      <ImageViewer
        isOpen
        onClose={jest.fn()}
        imageSrc={imageSrc}
        imageAlt="Screenshot"
        fileName="screenshot.png"
      />,
    ));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    jest.restoreAllMocks();
  });

  async function download() {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Download image" }));
    });
  }

  it.each([403, 500])(
    "does not save an HTTP %s error body and permits a successful retry",
    async (status) => {
      const errorBlob = jest.fn(
        async () => new Blob(["<Error>Denied</Error>"]),
      );
      const imageBlob = new Blob(["image fixture"], { type: "image/png" });
      fetchMock
        .mockResolvedValueOnce({ ok: false, status, blob: errorBlob })
        .mockResolvedValueOnce({ ok: true, blob: async () => imageBlob });

      await download();

      expect(errorBlob).not.toHaveBeenCalled();
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(downloaded).toEqual([]);
      expect(screen.getByRole("alert")).toHaveTextContent("Download failed.");
      const fallback = within(screen.getByRole("dialog")).getByRole("link", {
        name: "Open image",
      });
      expect(fallback).toHaveAttribute("href", imageSrc);
      expect(fallback).toHaveAttribute("target", "_blank");
      expect(fallback).toHaveAttribute("rel", "noopener noreferrer");
      expect(window.open).toHaveBeenCalledWith(
        imageSrc,
        "_blank",
        "noopener,noreferrer",
      );
      expect(
        screen.getByRole("button", { name: "Download image" }),
      ).toBeEnabled();

      await download();

      expect(URL.createObjectURL).toHaveBeenCalledWith(imageBlob);
      expect(downloaded).toEqual([
        { href: "blob:image-fixture", name: "screenshot.png" },
      ]);
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("defers revoking the blob URL until the browser has started saving", async () => {
    jest.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        blob: async () => new Blob(["image fixture"], { type: "image/png" }),
      });

      await download();

      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      jest.advanceTimersByTime(60_000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image-fixture");
    } finally {
      jest.useRealTimers();
    }
  });

  it("uses the native save dialog on Desktop and treats cancel separately from failure", async () => {
    const { isTauriEnvironment, saveBinaryFileToLocal } = jest.requireMock(
      "@/app/hooks/useTauri",
    ) as {
      isTauriEnvironment: jest.Mock;
      saveBinaryFileToLocal: jest.Mock;
    };
    isTauriEnvironment.mockReturnValue(true);
    try {
      fetchMock.mockResolvedValue({
        ok: true,
        blob: async () => new Blob(["png-bytes"], { type: "image/png" }),
      });

      // Cancel: no alert, no popup, no fake success toast.
      saveBinaryFileToLocal.mockResolvedValueOnce(null);
      await download();
      await waitFor(() =>
        expect(saveBinaryFileToLocal).toHaveBeenCalledWith(
          "screenshot.png",
          expect.any(Uint8Array),
        ),
      );
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(window.open).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(toast.success).not.toHaveBeenCalled();

      // Save succeeded.
      saveBinaryFileToLocal.mockResolvedValueOnce("/tmp/screenshot.png");
      await download();
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "File saved successfully",
          expect.objectContaining({
            action: expect.objectContaining({ label: "Show in Finder" }),
          }),
        ),
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // Native save failure surfaces inline recovery without spawning a blank popup.
      saveBinaryFileToLocal.mockRejectedValueOnce(new Error("disk full"));
      await download();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Download failed.",
      );
      expect(window.open).not.toHaveBeenCalled();

      // Derived names truncated before the extension regain an extension from blob.type on Desktop.
      showImage(`${"a".repeat(81)}.png`);
      fetchMock.mockResolvedValueOnce({
        ok: true,
        blob: async () => new Blob(["png-bytes"], { type: "image/png" }),
      });
      saveBinaryFileToLocal.mockResolvedValueOnce("/tmp/long.png");
      await download();
      await waitFor(() =>
        expect(saveBinaryFileToLocal).toHaveBeenLastCalledWith(
          `${"a".repeat(80)}.png`,
          expect.any(Uint8Array),
        ),
      );

      // Fallback labels passed through fileName also receive an extension from blob.type on Desktop.
      showImage("Uploaded image 1", "Uploaded image 1");
      fetchMock.mockResolvedValueOnce({
        ok: true,
        blob: async () => new Blob(["png-bytes"], { type: "image/png" }),
      });
      saveBinaryFileToLocal.mockResolvedValueOnce("/tmp/Uploaded image 1.png");
      await download();
      await waitFor(() =>
        expect(saveBinaryFileToLocal).toHaveBeenLastCalledWith(
          "Uploaded image 1.png",
          expect.any(Uint8Array),
        ),
      );
    } finally {
      isTauriEnvironment.mockReturnValue(false);
    }
  });

  function showImage(imageAlt: string, fileName?: string) {
    rerender(
      <ImageViewer
        isOpen
        onClose={jest.fn()}
        imageSrc={imageSrc}
        imageAlt={imageAlt}
        fileName={fileName}
      />,
    );
    fetchMock.mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["x"]),
    });
  }

  it.each([
    ["accented Latin", "  Café crème — résumé  ", "Café-crème-résumé"],
    [
      "Cyrillic, CJK and combining marks",
      "Снимок экрана Cafe\u0301 東京 हिन्दी.png",
      "Снимок-экрана-Cafe\u0301-東京-हिन्दी.png",
    ],
    [
      "path, control and bidi characters",
      "C:\\Users/Отчёт\u0000\u202Egnp.exe",
      "CUsersОтчётgnp.exe",
    ],
    ["no usable letters", "🔥/\u202E🔥", "image"],
    [
      "a mark that would be split from its letter",
      `x${"a\u0301".repeat(50)}`,
      `x${"a\u0301".repeat(39)}`,
    ],
    [
      "astral letters beyond the UTF-8 byte cap",
      "\u{2000B}".repeat(100),
      "\u{2000B}".repeat(63),
    ],
  ])(
    "derives a download name from alt text with %s",
    async (_case, imageAlt, expected) => {
      showImage(imageAlt);

      await download();

      expect(downloaded).toEqual([
        { href: "blob:image-fixture", name: expected },
      ]);
      expect(downloaded[0].name).toMatch(/^[^\\/\p{C}]+$/u);
      expect(Buffer.byteLength(downloaded[0].name)).toBeLessThanOrEqual(255);
    },
  );

  it("uses an explicit file name verbatim", async () => {
    showImage("Ignored alt", "Отчёт — 東京 (1).png");

    await download();

    expect(downloaded).toEqual([
      { href: "blob:image-fixture", name: "Отчёт — 東京 (1).png" },
    ]);
  });

  it("preserves the direct-open fallback for a rejected network request", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await download();

    expect(window.open).toHaveBeenCalledWith(
      imageSrc,
      "_blank",
      "noopener,noreferrer",
    );
    expect(downloaded).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Open image" })).toHaveAttribute(
      "href",
      imageSrc,
    );
  });

  it.each([true, false])(
    "keeps the latest download recovery state when an older attempt succeeds: %s",
    async (olderSucceeds) => {
      let settleOlder!: (response: unknown) => void;
      fetchMock.mockReturnValueOnce(
        new Promise((resolve) => {
          settleOlder = resolve;
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Download image" }));
      const success = { ok: true, blob: async () => new Blob(["image"]) };
      const failure = { ok: false, status: 403 };
      fetchMock.mockResolvedValueOnce(olderSucceeds ? failure : success);
      await download();
      const popupCount = olderSucceeds ? 1 : 0;

      await act(async () => {
        settleOlder(olderSucceeds ? success : failure);
      });

      expect(window.open).toHaveBeenCalledTimes(popupCount);
      if (olderSucceeds) {
        expect(screen.getByRole("alert")).toHaveTextContent("Download failed.");
      } else {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      }
      expect(downloaded).toHaveLength(1);
    },
  );

  it("does not open a failed download after the viewer unmounts", async () => {
    let rejectDownload!: (error: Error) => void;
    fetchMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectDownload = reject;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Download image" }));
    unmount();

    await act(async () => {
      rejectDownload(new Error("offline"));
    });

    expect(window.open).not.toHaveBeenCalled();
    expect(downloaded).toEqual([]);
  });

  it("keeps the current image's recovery link when an older download fails later", async () => {
    let rejectDownload!: (error: Error) => void;
    fetchMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectDownload = reject;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Download image" }));
    rerender(
      <ImageViewer
        isOpen
        onClose={jest.fn()}
        imageSrc="https://files.example/other.png"
        imageAlt="Other image"
      />,
    );

    fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
    await download();

    await act(async () => {
      rejectDownload(new Error("offline"));
    });

    expect(
      within(screen.getByRole("dialog")).getByRole("link", {
        name: "Open image",
      }),
    ).toHaveAttribute("href", "https://files.example/other.png");
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(window.open).toHaveBeenCalledWith(
      "https://files.example/other.png",
      "_blank",
      "noopener,noreferrer",
    );
    expect(downloaded).toEqual([]);
  });
});

describe("ImageViewer wheel zoom", () => {
  beforeEach(() => {
    render(
      <ImageViewer
        isOpen
        onClose={jest.fn()}
        imageSrc="https://files.example/screenshot.png"
        imageAlt="Screenshot"
      />,
    );
  });

  function wheelOverImage(init: WheelEventInit) {
    fireEvent.wheel(screen.getByRole("img", { name: "Screenshot" }), init);
  }

  function zoomLabel() {
    return within(screen.getByRole("dialog")).getByText(/^\d+%$/);
  }

  it.each([
    ["purely sideways", { deltaX: 60, deltaY: 0 }],
    ["mostly sideways", { deltaX: 60, deltaY: 4 }],
  ])("does not zoom on a %s swipe", (_name, init) => {
    wheelOverImage(init);

    expect(zoomLabel()).toHaveTextContent("100%");
  });

  it("zooms on vertical scrolls and pinch gestures", () => {
    wheelOverImage({ deltaY: 100 });
    expect(zoomLabel()).toHaveTextContent("75%");

    wheelOverImage({ deltaY: -100 });
    wheelOverImage({ deltaY: -100 });
    expect(zoomLabel()).toHaveTextContent("125%");

    wheelOverImage({ ctrlKey: true, deltaX: 0, deltaY: -2 });
    expect(zoomLabel()).toHaveTextContent("150%");
  });
});

describe("ImageViewer focus", () => {
  function Gallery({ showOpener = true }: { showOpener?: boolean }) {
    const [isOpen, setIsOpen] = useState(false);
    return (
      <>
        {showOpener && (
          <button type="button" onClick={() => setIsOpen(true)}>
            View screenshot
          </button>
        )}
        <input aria-label="Message" />
        <ImageViewer
          isOpen={isOpen}
          onClose={() => setIsOpen(false)}
          imageSrc="https://files.example/screenshot.png"
          imageAlt="Screenshot"
        />
      </>
    );
  }

  function openPreview() {
    const view = render(<Gallery />);
    const opener = screen.getByRole("button", { name: "View screenshot" });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole("dialog")).toHaveFocus();
    return { ...view, opener };
  }

  it("returns focus to the image after Escape", () => {
    const { opener } = openPreview();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("returns focus to the image after the close button", () => {
    const { opener } = openPreview();
    const close = screen.getByRole("button", { name: /close/i });
    close.focus();
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("leaves focus where the user already moved it", () => {
    openPreview();
    const message = screen.getByRole("textbox", { name: "Message" });
    message.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(message).toHaveFocus();
  });

  it("closes cleanly when the opener is gone", () => {
    const { rerender } = openPreview();
    rerender(<Gallery showOpener={false} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});
