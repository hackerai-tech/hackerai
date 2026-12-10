import { render } from "@testing-library/react";
import { XtermRenderer } from "../XtermRenderer";

const mockTerminalOpen = jest.fn();
const mockTerminalLoadAddon = jest.fn();
const mockTerminalWrite = jest.fn();
const mockTerminalReset = jest.fn();
const mockTerminalClear = jest.fn();
const mockTerminalDispose = jest.fn();
const mockFit = jest.fn();

jest.mock("@xterm/xterm", () => ({
  Terminal: jest.fn().mockImplementation(() => ({
    open: mockTerminalOpen,
    loadAddon: mockTerminalLoadAddon,
    write: mockTerminalWrite,
    reset: mockTerminalReset,
    clear: mockTerminalClear,
    dispose: mockTerminalDispose,
  })),
}));

jest.mock("@xterm/addon-fit", () => ({
  FitAddon: jest.fn().mockImplementation(() => ({
    fit: mockFit,
  })),
}));

jest.mock("@xterm/xterm/css/xterm.css", () => ({}));

describe("XtermRenderer lifecycle and streaming transitions", () => {
  const originalResizeObserver = Object.getOwnPropertyDescriptor(
    globalThis,
    "ResizeObserver",
  );
  let resizeCallback: ResizeObserverCallback | null = null;
  const disconnectSpy = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    resizeCallback = null;
    class ResizeObserverMock implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = jest.fn();
      unobserve = jest.fn();
      disconnect = disconnectSpy;
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: ResizeObserverMock,
    });
  });

  afterEach(() => {
    if (originalResizeObserver) {
      Object.defineProperty(
        globalThis,
        "ResizeObserver",
        originalResizeObserver,
      );
    } else {
      Reflect.deleteProperty(globalThis, "ResizeObserver");
    }
  });

  it("cancels pending fit animation frames on unmount and guards against late RAF execution", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      });
    const cancelSpy = jest
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id: number) => {
        callbacks.delete(id);
      });

    try {
      const { unmount } = render(<XtermRenderer bytes="hello" />);
      expect(rafSpy).toHaveBeenCalledTimes(1);

      // Rapid resize coalesces previous frame before scheduling a new one.
      resizeCallback?.([], {} as ResizeObserver);
      expect(cancelSpy).toHaveBeenCalledWith(1);
      const pendingCallback = callbacks.get(2);
      expect(pendingCallback).toBeDefined();

      unmount();

      expect(cancelSpy).toHaveBeenCalledWith(2);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(mockTerminalDispose).toHaveBeenCalledTimes(1);

      // Even if a stale frame callback fires after unmount, fitAddon.fit is skipped.
      pendingCallback?.(16);
      expect(mockFit).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("skips redundant rewrite when streaming settles with unchanged bytes and resets on replacement", () => {
    const { rerender } = render(
      <XtermRenderer bytes={"line 1\n"} isStreaming />,
    );
    expect(mockTerminalWrite).toHaveBeenCalledTimes(1);
    expect(mockTerminalWrite).toHaveBeenLastCalledWith("line 1\n");

    // Incremental streaming chunk writes only the delta.
    rerender(<XtermRenderer bytes={"line 1\nline 2\n"} isStreaming />);
    expect(mockTerminalWrite).toHaveBeenCalledTimes(2);
    expect(mockTerminalWrite).toHaveBeenLastCalledWith("line 2\n");
    expect(mockTerminalReset).not.toHaveBeenCalled();

    // Settling with identical bytes skips redundant reset + rewrite.
    rerender(<XtermRenderer bytes={"line 1\nline 2\n"} isStreaming={false} />);
    expect(mockTerminalWrite).toHaveBeenCalledTimes(2);
    expect(mockTerminalReset).not.toHaveBeenCalled();
    expect(mockTerminalClear).not.toHaveBeenCalled();

    // Replacing with different settled bytes uses terminal.reset() before writing.
    rerender(<XtermRenderer bytes={"fresh output\n"} isStreaming={false} />);
    expect(mockTerminalReset).toHaveBeenCalledTimes(1);
    expect(mockTerminalClear).not.toHaveBeenCalled();
    expect(mockTerminalWrite).toHaveBeenCalledTimes(3);
    expect(mockTerminalWrite).toHaveBeenLastCalledWith("fresh output\n");
  });

  it("resets and rewrites when streaming switches to non-prefix bytes of equal or greater length", () => {
    const { rerender } = render(
      <XtermRenderer bytes={"\r\x1b[0mA"} isStreaming />,
    );
    expect(mockTerminalReset).not.toHaveBeenCalled();
    expect(mockTerminalWrite).toHaveBeenCalledTimes(1);
    expect(mockTerminalWrite).toHaveBeenLastCalledWith("\r\x1b[0mA");

    // Switching to another executing terminal with identical byte length must
    // reset and write B rather than keeping stale A.
    rerender(<XtermRenderer bytes={"\r\x1b[0mB"} isStreaming />);
    expect(mockTerminalReset).toHaveBeenCalledTimes(1);
    expect(mockTerminalWrite).toHaveBeenCalledTimes(2);
    expect(mockTerminalWrite).toHaveBeenLastCalledWith("\r\x1b[0mB");

    // Switching to a longer non-prefix terminal also resets and writes full bytes.
    rerender(<XtermRenderer bytes={"\r\x1b[0mC extended"} isStreaming />);
    expect(mockTerminalReset).toHaveBeenCalledTimes(2);
    expect(mockTerminalWrite).toHaveBeenCalledTimes(3);
    expect(mockTerminalWrite).toHaveBeenLastCalledWith("\r\x1b[0mC extended");

    // Settling with the already-rendered snapshot skips redundant rewrite.
    rerender(
      <XtermRenderer bytes={"\r\x1b[0mC extended"} isStreaming={false} />,
    );
    expect(mockTerminalReset).toHaveBeenCalledTimes(2);
    expect(mockTerminalWrite).toHaveBeenCalledTimes(3);
  });
});
