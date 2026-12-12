import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SubmitStopButton } from "../ChatInput/SubmitStopButton";
import { FileContentViewer } from "../FileContentViewer";
import { ImageViewer } from "../ImageViewer";

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ alt, ...props }: any) => <img alt={alt} {...props} />,
}));
jest.mock("@/app/hooks/useTauri", () => ({ readLocalPreviewFile: jest.fn() }));

function makeTextFile(contents: string): File {
  const file = new File([contents], "notes.txt", { type: "text/plain" });
  Object.defineProperty(file, "slice", {
    configurable: true,
    value: () => ({
      arrayBuffer: async () => new TextEncoder().encode(contents).buffer,
    }),
  });
  return file;
}

// The open state lives outside the composer, as in FileUploadPreview. In a
// browser, React commits the discrete update from one native keydown listener
// in the microtask checkpoint before the next listener runs; flushSync models
// that commit inside this synchronous test dispatch.
function ViewerHost({
  onClose,
  children,
}: {
  onClose: () => void;
  children: (isOpen: boolean, close: () => void) => ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(true);
  return children(isOpen, () => {
    onClose();
    flushSync(() => setIsOpen(false));
  });
}

const viewers = [
  {
    name: "image viewer",
    renderViewer: (isOpen: boolean, close: () => void) => (
      <ImageViewer
        isOpen={isOpen}
        onClose={close}
        imageSrc="https://files.example/screenshot.png"
        imageAlt="Screenshot"
      />
    ),
    waitUntilReady: async () => undefined,
  },
  {
    name: "file preview",
    renderViewer: (isOpen: boolean, close: () => void) => (
      <FileContentViewer
        isOpen={isOpen}
        onClose={close}
        file={makeTextFile("preview text")}
        fileName="notes.txt"
      />
    ),
    waitUntilReady: () => screen.findByText("preview text"),
  },
];

async function renderViewerWhileStreaming({
  renderViewer,
  waitUntilReady,
}: (typeof viewers)[number]) {
  const onClose = jest.fn();
  const onStop = jest.fn();
  render(<ViewerHost onClose={onClose}>{renderViewer}</ViewerHost>);
  await waitUntilReady();
  // While streaming, ChatInput's inline onStop re-registers the Stop listener
  // after the viewer's, so it runs second.
  render(
    <TooltipProvider>
      <SubmitStopButton
        isGenerating
        hideStop={false}
        onStop={onStop}
        onSubmit={jest.fn()}
        status="streaming"
        isUploadingFiles={false}
        input=""
        uploadedFiles={[]}
        chatMode="agent"
      />
    </TooltipProvider>,
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  return { onClose, onStop };
}

describe("Escape in an open viewer while a response is streaming", () => {
  it.each(viewers)(
    "closes the $name without stopping the response",
    async (viewer) => {
      const { onClose, onStop } = await renderViewerWhileStreaming(viewer);

      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(onStop).not.toHaveBeenCalled();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onStop).toHaveBeenCalledTimes(1);
    },
  );

  it.each(viewers)(
    "keeps the $name open when Escape dismisses IME composition",
    async (viewer) => {
      const { onClose, onStop } = await renderViewerWhileStreaming(viewer);

      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(onStop).not.toHaveBeenCalled();
    },
  );
});
