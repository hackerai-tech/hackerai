import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useAction } from "convex/react";
import { toast } from "sonner";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { FileContentViewer } from "../FileContentViewer";
import {
  isTauriEnvironment,
  readLocalPreviewFile,
  saveBinaryFileToLocal,
} from "@/app/hooks/useTauri";
import type { LocalDesktopFile } from "@/types/file";

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: jest.fn(),
  readLocalPreviewFile: jest.fn(),
  revealFileInDir: jest.fn(),
  saveBinaryFileToLocal: jest.fn(),
  saveFileToLocal: jest.fn(),
}));
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));

// BOM, a non-UTF-8 byte and NUL: a text round trip would alter these bytes.
const ORIGINAL_BYTES = Uint8Array.of(0xef, 0xbb, 0xbf, 0x68, 0x69, 0xff, 0, 10);

/** A File whose bytes jsdom can read, as the native preview read returns. */
function fileWithBytes(bytes: Uint8Array, name: string, type = "text/plain") {
  const file = new File([bytes], name, { type });
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => bytes.slice().buffer,
  });
  Object.defineProperty(file, "slice", {
    value: () => ({ arrayBuffer: async () => bytes.slice().buffer }),
  });
  return file;
}

const savedBytes = (call = 0) =>
  Array.from(jest.mocked(saveBinaryFileToLocal).mock.calls[call][1]);

describe("FileContentViewer", () => {
  let createObjectURL: jest.Mock;
  let revokeObjectURL: jest.Mock;

  function makeFile(contents: string, name: string, type: string): File {
    const file = new File([contents], name, { type });

    Object.defineProperty(file, "text", {
      configurable: true,
      value: jest.fn(async () => contents),
    });
    Object.defineProperty(file, "slice", {
      configurable: true,
      value: jest.fn((start = 0, end = contents.length) => ({
        text: jest.fn(async () => contents.slice(start, end)),
        arrayBuffer: async () =>
          new TextEncoder().encode(contents.slice(start, end)).buffer,
      })),
    });

    return file;
  }

  beforeEach(() => {
    jest.mocked(isTauriEnvironment).mockReset().mockReturnValue(false);
    jest.mocked(saveBinaryFileToLocal).mockReset();
    jest.mocked(useAction({} as never)).mockClear();
    jest.mocked(toast.error).mockClear();
    jest.mocked(toast.success).mockClear();
    createObjectURL = jest.fn(() => "blob:preview-pdf");
    revokeObjectURL = jest.fn();

    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
  });

  function renderViewer(file: File | LocalDesktopFile, localPath?: string) {
    return render(
      <FileUrlCacheProvider
        getCachedUrl={() => null}
        setCachedUrl={() => undefined}
      >
        <FileContentViewer
          isOpen
          onClose={() => undefined}
          file={file}
          fileName={file.name}
          localPath={localPath}
        />
      </FileUrlCacheProvider>,
    );
  }

  it("lets a right-to-left preview title determine its own direction", async () => {
    const file = makeFile("sample", "تقرير 42.txt", "text/plain");
    renderViewer(file);
    expect(await screen.findByText("sample")).toBeVisible();
    expect(screen.getByText(file.name)).toHaveAttribute("dir", "auto");
  });

  it("fits the visible screen while a phone shows its address bar", async () => {
    renderViewer(makeFile("sample", "notes.txt", "text/plain"));
    expect(await screen.findByText("sample")).toBeVisible();
    // 100vh ignores the address bar and would push Close off the screen.
    expect(screen.getByRole("dialog", { name: /notes\.txt/ })).toHaveClass(
      "h-[calc(100dvh-32px)]",
      "md:h-[calc(100dvh-80px)]",
    );
  });

  it("reads a metadata-only Desktop attachment locally and escapes its text", async () => {
    const file = makeFile(
      "Local café <script>alert(1)</script>",
      "notes.txt",
      "text/plain",
    );
    jest.mocked(readLocalPreviewFile).mockResolvedValueOnce(file);
    const { container } = renderViewer(
      { name: file.name, type: file.type, size: file.size, lastModified: 0 },
      "/local/notes.txt",
    );
    expect(
      await screen.findByText("Local café <script>alert(1)</script>"),
    ).toBeVisible();
    expect(readLocalPreviewFile).toHaveBeenCalledWith("/local/notes.txt");
    expect(container.querySelector("script")).toBeNull();
  });

  it("loads a local PDF and releases its blob when the preview closes", async () => {
    const file = makeFile("%PDF-1.7\n", "local.pdf", "application/pdf");
    jest.mocked(readLocalPreviewFile).mockResolvedValueOnce(file);
    const { container, unmount } = renderViewer(
      { name: file.name, type: file.type, size: file.size, lastModified: 0 },
      "/local/local.pdf",
    );
    await waitFor(() =>
      expect(container.querySelector("iframe")).toHaveAttribute(
        "src",
        "blob:preview-pdf",
      ),
    );
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-pdf");
  });

  it.each([
    "Command read_local_preview_file not found",
    "Command read_local_preview_file not allowed by ACL",
    "READ_LOCAL_PREVIEW_FILE Not Allowed",
  ])(
    "requests a Desktop update for an unsupported preview command: %s",
    async (error) => {
      jest.mocked(readLocalPreviewFile).mockRejectedValueOnce(new Error(error));
      renderViewer(
        { name: "notes.txt", type: "text/plain", size: 10, lastModified: 0 },
        "/local/notes.txt",
      );
      expect(
        await screen.findByText(
          "Update HackerAI Desktop to preview local files.",
        ),
      ).toBeVisible();
    },
  );

  it("reports a missing local file without falling back to a cloud URL", async () => {
    jest
      .mocked(readLocalPreviewFile)
      .mockRejectedValueOnce(new Error("not found"));
    renderViewer(
      { name: "missing.txt", type: "text/plain", size: 10, lastModified: 0 },
      "/local/missing.txt",
    );
    expect(await screen.findByText(/Check that it still exists/)).toBeVisible();
    expect(createObjectURL).not.toHaveBeenCalled();
    // Nothing was read, so there is nothing Download may save.
    expect(
      screen.queryByRole("button", { name: /download/i }),
    ).not.toBeInTheDocument();
  });

  it("saves only the bytes read for the current local path when the selection changes", async () => {
    jest.mocked(isTauriEnvironment).mockReturnValue(true);
    jest.mocked(saveBinaryFileToLocal).mockResolvedValue("/Saved/b.txt");
    const oldBytes = new TextEncoder().encode("old a\n");
    jest
      .mocked(readLocalPreviewFile)
      .mockResolvedValueOnce(fileWithBytes(oldBytes, "a.txt"));
    let finishNewRead: (file: File) => void = () => undefined;
    jest.mocked(readLocalPreviewFile).mockReturnValueOnce(
      new Promise((resolve) => {
        finishNewRead = resolve;
      }),
    );
    const viewer = (name: string, path: string) => (
      <FileUrlCacheProvider
        getCachedUrl={() => null}
        setCachedUrl={() => undefined}
      >
        <FileContentViewer
          isOpen
          onClose={() => undefined}
          file={{ name, type: "text/plain", size: 8, lastModified: 0 }}
          fileName={name}
          localPath={path}
        />
      </FileUrlCacheProvider>
    );
    const { rerender } = render(viewer("a.txt", "/local/a.txt"));
    expect(await screen.findByText("old a")).toBeVisible();

    rerender(viewer("b.txt", "/local/b.txt"));
    expect(readLocalPreviewFile).toHaveBeenLastCalledWith("/local/b.txt");
    expect(
      screen.queryByRole("button", { name: "Download file" }),
    ).not.toBeInTheDocument();

    await act(async () => {
      finishNewRead(fileWithBytes(ORIGINAL_BYTES, "b.txt"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Download file" }));
    });

    expect(saveBinaryFileToLocal).toHaveBeenCalledTimes(1);
    expect(jest.mocked(saveBinaryFileToLocal).mock.calls[0][0]).toBe("b.txt");
    expect(savedBytes()).toEqual(Array.from(ORIGINAL_BYTES));
    expect(toast.success).toHaveBeenCalledWith(
      "File saved successfully",
      expect.anything(),
    );
  });

  it("saves a browser File through the Desktop dialog instead of an anchor", async () => {
    jest.mocked(isTauriEnvironment).mockReturnValue(true);
    jest.mocked(saveBinaryFileToLocal).mockResolvedValue("/Saved/notes.txt");
    renderViewer(fileWithBytes(ORIGINAL_BYTES, "notes.txt"));
    await screen.findByText(/hi/);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Download file" }));
    });

    expect(savedBytes()).toEqual(Array.from(ORIGINAL_BYTES));
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("keeps browser anchor downloads on the web", async () => {
    const click = jest
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    try {
      const file = fileWithBytes(ORIGINAL_BYTES, "notes.txt");
      renderViewer(file);
      await screen.findByText(/hi/);

      fireEvent.click(screen.getByRole("button", { name: "Download file" }));

      expect(createObjectURL).toHaveBeenCalledWith(file);
      expect(click).toHaveBeenCalledTimes(1);
      expect(saveBinaryFileToLocal).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });

  it("rejects a known oversized restored file before downloading it", async () => {
    jest.mocked(isTauriEnvironment).mockReturnValue(true);
    const originalFetch = global.fetch;
    global.fetch = jest.fn();
    try {
      render(
        <FileUrlCacheProvider
          getCachedUrl={() => "https://s3.example/a.zip"}
          setCachedUrl={() => undefined}
        >
          <FileContentViewer
            isOpen
            onClose={() => undefined}
            file={{
              name: "a.zip",
              type: "application/zip",
              size: 19 * 1024 * 1024,
              lastModified: 0,
            }}
            fileName="a.zip"
            fileId="file-1"
          />
        </FileUrlCacheProvider>,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "Download file" }),
      );
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("18 MB"),
      );
      expect(global.fetch).not.toHaveBeenCalled();
      expect(saveBinaryFileToLocal).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("saves a restored remote file natively without opening a browser tab after a failed fetch", async () => {
    jest.mocked(isTauriEnvironment).mockReturnValue(true);
    jest.mocked(saveBinaryFileToLocal).mockResolvedValue("/Saved/a.zip");
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const open = jest.spyOn(window, "open").mockImplementation(() => null);
    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: jest
              .fn()
              .mockResolvedValueOnce({ value: ORIGINAL_BYTES, done: false })
              .mockResolvedValue({ done: true }),
            cancel: jest.fn(),
          }),
        },
      });
    global.fetch = fetchMock;
    try {
      render(
        <FileUrlCacheProvider
          getCachedUrl={(id) =>
            id === "file-1" ? "https://s3.example/a.zip?sig=1" : null
          }
          setCachedUrl={() => undefined}
        >
          <FileContentViewer
            isOpen
            onClose={() => undefined}
            file={{
              name: "a.zip",
              type: "application/zip",
              size: 8,
              lastModified: 0,
            }}
            fileName="a.zip"
            fileId="file-1"
          />
        </FileUrlCacheProvider>,
      );
      const download = await screen.findByRole("button", {
        name: "Download file",
      });

      await act(async () => {
        fireEvent.click(download);
      });
      expect(toast.error).toHaveBeenCalledWith("Failed to download file");
      expect(saveBinaryFileToLocal).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(download);
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        "https://s3.example/a.zip?sig=1",
      );
      expect(savedBytes()).toEqual(Array.from(ORIGINAL_BYTES));
      expect(open).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
      open.mockRestore();
      jest.mocked(console.error).mockRestore();
    }
  });

  it("shows that a restored file is being fetched, reports a failure and allows a retry", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const open = jest.spyOn(window, "open").mockImplementation(() => null);
    const getFileUrl = jest.mocked(useAction({} as never));
    let failLink: (error: Error) => void = () => undefined;
    getFileUrl
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failLink = reject;
        }),
      )
      .mockResolvedValueOnce("https://s3.example/a.zip?sig=2");
    try {
      render(
        <FileContentViewer
          isOpen
          onClose={() => undefined}
          file={{
            name: "a.zip",
            type: "application/zip",
            size: 8,
            lastModified: 0,
          }}
          fileName="a.zip"
          fileId="file-1"
        />,
      );
      const download = await screen.findByRole("button", {
        name: "Download file",
      });
      expect(download).not.toHaveAttribute("aria-busy");

      fireEvent.click(download);
      expect(download).toHaveAttribute("aria-busy", "true");
      expect(download).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(download);
      expect(getFileUrl).toHaveBeenCalledTimes(1);

      await act(async () => failLink(new Error("offline")));
      expect(toast.error).toHaveBeenCalledWith("Failed to download file");
      expect(open).not.toHaveBeenCalled();
      expect(download).not.toHaveAttribute("aria-busy");

      await act(async () => {
        fireEvent.click(download);
      });
      expect(open).toHaveBeenCalledWith(
        "https://s3.example/a.zip?sig=2",
        "_blank",
        "noopener,noreferrer",
      );
      expect(download).not.toHaveAttribute("aria-busy");
    } finally {
      open.mockRestore();
      jest.mocked(console.error).mockRestore();
    }
  });

  it("renders valid in-memory PDFs in the native PDF iframe", async () => {
    const file = makeFile("%PDF-1.7\n1 0 obj\n", "safe.pdf", "application/pdf");

    const { container } = renderViewer(file);

    await waitFor(() => {
      expect(container.querySelector("iframe")).toBeInTheDocument();
    });

    const iframe = container.querySelector("iframe");
    expect(createObjectURL).toHaveBeenCalledWith(file);
    expect(iframe).toHaveAttribute("src", "blob:preview-pdf");
    expect(iframe).not.toHaveAttribute("sandbox");
  });

  it("shows crafted HTML .pdf files as escaped text instead of iframe PDFs", async () => {
    const file = makeFile(
      "<script>window.__attachmentPreviewPoc = true;</script>",
      "poc.pdf",
      "text/html",
    );

    const { container } = renderViewer(file);

    expect(
      await screen.findByText(
        "<script>window.__attachmentPreviewPoc = true;</script>",
      ),
    ).toBeInTheDocument();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).not.toBeInTheDocument();
  });

  it("rejects application/pdf browser files without a PDF signature", async () => {
    const file = makeFile(
      "<html><script>alert(1)</script></html>",
      "poc.pdf",
      "application/pdf",
    );

    const { container } = renderViewer(file);

    expect(
      await screen.findByText("Failed to read file content."),
    ).toBeInTheDocument();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).not.toBeInTheDocument();
  });

  it("reads a PowerShell file with a UTF-16LE byte order mark", async () => {
    const bytes = Uint8Array.of(0xff, 0xfe, 0x23, 0, 0x20, 0, 0xe9, 0);
    const file = new File([bytes], "setup.ps1");
    // jsdom lacks the browser's Blob reading methods.
    jest.spyOn(file, "slice").mockReturnValue(
      Object.assign(new Blob([bytes]), {
        text: async () => new TextDecoder().decode(bytes),
        arrayBuffer: async () => bytes.buffer,
      }),
    );
    renderViewer(file);
    expect(await screen.findByText("# é")).toBeVisible();
  });

  it("keeps the final UTF-16BE character in a partial PowerShell draft", async () => {
    const originalFetch = global.fetch;
    const bytes = Uint8Array.of(0xfe, 0xff, 0, 0x23, 0, 0x20, 0, 0xe9);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 206,
      headers: new Headers({ "content-range": "bytes 0-7/20" }),
      arrayBuffer: async () => bytes.buffer,
    });
    try {
      const file = { name: "draft.ps1", type: "", size: 20, lastModified: 0 };
      render(
        <FileUrlCacheProvider
          getCachedUrl={() => "https://example.com/draft"}
          setCachedUrl={() => undefined}
        >
          <FileContentViewer
            isOpen
            onClose={() => undefined}
            file={file}
            fileName={file.name}
            fileId="draft"
          />
        </FileUrlCacheProvider>,
      );
      expect(await screen.findByText("# é")).toBeVisible();
      expect(screen.getByText(/Preview truncated/)).toBeVisible();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("fetches restored S3 text drafts with Range: bytes=0-524287 and marks 206 Partial Content truncated", async () => {
    const originalFetch = global.fetch;
    const raw = new TextEncoder().encode("prefix café");
    const splitPrefix = raw.slice(0, raw.byteLength - 1); // Split trailing 2-byte é
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 206,
      headers: new Headers({
        "content-range": `bytes 0-${splitPrefix.byteLength - 1}/10485760`,
        "content-length": String(splitPrefix.byteLength),
      }),
      arrayBuffer: async () => splitPrefix.slice().buffer,
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    try {
      render(
        <FileUrlCacheProvider
          getCachedUrl={(id) =>
            id === "file-s3-1" ? "https://s3.example/draft.log?sig=1" : null
          }
          setCachedUrl={() => undefined}
        >
          <FileContentViewer
            isOpen
            onClose={() => undefined}
            file={{
              name: "draft.log",
              type: "text/plain",
              size: 10 * 1024 * 1024,
              lastModified: 0,
            }}
            fileName="draft.log"
            fileId="file-s3-1"
          />
        </FileUrlCacheProvider>,
      );

      expect(await screen.findByText("prefix caf")).toBeVisible();
      expect(
        screen.getByText(
          /Preview truncated\. Open the original file to view its full contents\./,
        ),
      ).toBeVisible();
      expect(fetchMock).toHaveBeenCalledWith(
        "https://s3.example/draft.log?sig=1",
        expect.objectContaining({
          headers: { Range: "bytes=0-524287" },
        }),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});
