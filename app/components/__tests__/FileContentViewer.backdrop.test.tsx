import { fireEvent, render, screen } from "@testing-library/react";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { FileContentViewer } from "../FileContentViewer";

jest.mock("@/app/hooks/useTauri", () => ({ readLocalPreviewFile: jest.fn() }));

describe("FileContentViewer backdrop dismissal", () => {
  function makeTextFile(contents: string): File {
    const file = new File([contents], "notes.txt", { type: "text/plain" });
    Object.defineProperty(file, "slice", {
      configurable: true,
      value: jest.fn((start = 0, end = contents.length) => ({
        arrayBuffer: async () =>
          new TextEncoder().encode(contents).slice(start, end).buffer,
      })),
    });
    return file;
  }

  async function renderOpenPreview() {
    const onClose = jest.fn();
    render(
      <FileUrlCacheProvider
        getCachedUrl={() => null}
        setCachedUrl={() => undefined}
      >
        <FileContentViewer
          isOpen
          onClose={onClose}
          file={makeTextFile("selectable preview text")}
          fileName="notes.txt"
        />
      </FileUrlCacheProvider>,
    );
    const content = await screen.findByText("selectable preview text");
    const backdrop = screen.getByRole("presentation");
    return { onClose, content, backdrop };
  }

  it("stays open when a text selection starts in the preview and ends on the backdrop", async () => {
    const { onClose, content, backdrop } = await renderOpenPreview();

    // Browsers dispatch the click to the common ancestor (the backdrop) when
    // the press starts inside the dialog and is released outside it.
    fireEvent.pointerDown(content);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes when the press and release both happen on the backdrop", async () => {
    const { onClose, backdrop } = await renderOpenPreview();

    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a backdrop click after an earlier drag that ended outside", async () => {
    const { onClose, content, backdrop } = await renderOpenPreview();

    fireEvent.pointerDown(content);
    fireEvent.click(backdrop);
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape", async () => {
    const { onClose } = await renderOpenPreview();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
