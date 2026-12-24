import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { FileContentViewer } from "../FileContentViewer";
import { readLocalPreviewFile } from "@/app/hooks/useTauri";

jest.mock("@/app/hooks/useTauri", () => ({ readLocalPreviewFile: jest.fn() }));

describe("FileContentViewer select all", () => {
  function makeFile(contents: string, name: string, type: string): File {
    const file = new File([contents], name, { type });
    Object.defineProperty(file, "slice", {
      configurable: true,
      value: jest.fn((start = 0, end = contents.length) => ({
        text: async () => contents.slice(start, end),
        arrayBuffer: async () =>
          new TextEncoder().encode(contents).slice(start, end).buffer,
      })),
    });
    return file;
  }

  function renderViewer(file: File) {
    return render(
      <>
        <p>Chat message behind the preview</p>
        <input aria-label="Chat input" defaultValue="draft" />
        <FileUrlCacheProvider
          getCachedUrl={() => null}
          setCachedUrl={() => undefined}
        >
          <FileContentViewer
            isOpen
            onClose={() => undefined}
            file={file}
            fileName={file.name}
          />
        </FileUrlCacheProvider>
      </>,
    );
  }

  beforeEach(() => {
    window.getSelection()?.removeAllRanges();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: jest.fn(() => "blob:preview-pdf"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: jest.fn(),
    });
  });

  it("selects only the previewed file text, not the page behind it", async () => {
    renderViewer(makeFile("line one\nline two", "notes.txt", "text/plain"));
    await screen.findByText(/line one/);

    const notPrevented = fireEvent.keyDown(document.body, {
      key: "a",
      ctrlKey: true,
    });

    expect(notPrevented).toBe(false);
    expect(window.getSelection()?.toString()).toBe("line one\nline two");
  });

  it("uses Command+A on Mac", async () => {
    const platform = jest
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("MacIntel");
    try {
      renderViewer(makeFile("mac text", "notes.txt", "text/plain"));
      await screen.findByText("mac text");

      expect(
        fireEvent.keyDown(document.body, { key: "a", metaKey: true }),
      ).toBe(false);
      expect(window.getSelection()?.toString()).toBe("mac text");
    } finally {
      platform.mockRestore();
    }
  });

  it("works on a non-Latin layout without claiming remapped Latin keys", async () => {
    renderViewer(makeFile("line one", "notes.txt", "text/plain"));
    await screen.findByText("line one");

    // Ctrl+Q on a French layout sits on the physical A key.
    expect(
      fireEvent.keyDown(document.body, {
        key: "q",
        code: "KeyA",
        ctrlKey: true,
      }),
    ).toBe(true);
    expect(
      fireEvent.keyDown(document.body, {
        key: "ф",
        code: "KeyA",
        ctrlKey: true,
      }),
    ).toBe(false);
    expect(window.getSelection()?.toString()).toBe("line one");
  });

  it("leaves select all to a focused text field", async () => {
    renderViewer(makeFile("line one", "notes.txt", "text/plain"));
    await screen.findByText("line one");

    const notPrevented = fireEvent.keyDown(
      screen.getByLabelText("Chat input"),
      {
        key: "a",
        ctrlKey: true,
      },
    );

    expect(notPrevented).toBe(true);
    expect(window.getSelection()?.toString()).toBe("");
  });

  it("does not intercept select all while no text preview is shown", async () => {
    let resolveFile: (file: File) => void = () => undefined;
    jest.mocked(readLocalPreviewFile).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFile = resolve;
      }),
    );
    const pdf = makeFile("%PDF-1.7\n", "doc.pdf", "application/pdf");
    const { container } = render(
      <FileUrlCacheProvider
        getCachedUrl={() => null}
        setCachedUrl={() => undefined}
      >
        <FileContentViewer
          isOpen
          onClose={() => undefined}
          file={pdf}
          fileName={pdf.name}
          localPath="/local/doc.pdf"
        />
      </FileUrlCacheProvider>,
    );

    // Loading state.
    expect(fireEvent.keyDown(document.body, { key: "a", ctrlKey: true })).toBe(
      true,
    );

    // PDF state.
    resolveFile(pdf);
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    expect(fireEvent.keyDown(document.body, { key: "a", ctrlKey: true })).toBe(
      true,
    );
    expect(window.getSelection()?.toString()).toBe("");
  });

  it("does not intercept select all on the error state", async () => {
    renderViewer(makeFile("binary", "image.png", "image/png"));
    await screen.findByText("Preview isn't available for this file type.");

    expect(fireEvent.keyDown(document.body, { key: "a", ctrlKey: true })).toBe(
      true,
    );
  });
});
