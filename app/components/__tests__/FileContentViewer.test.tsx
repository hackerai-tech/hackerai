import { render, screen, waitFor } from "@testing-library/react";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { FileContentViewer } from "../FileContentViewer";
import { readLocalPreviewFile } from "@/app/hooks/useTauri";
import type { LocalDesktopFile } from "@/types/file";

jest.mock("@/app/hooks/useTauri", () => ({ readLocalPreviewFile: jest.fn() }));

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
