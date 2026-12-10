import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import { useTypingAnimation } from "../useTypingAnimation";
import {
  __resetVisualActivityForTests,
  __setDesktopWindowVisibleForTests,
} from "@/lib/utils/visual-activity";

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => state === "hidden",
  });
}

function TypingProbe({
  phrases = ["scan target", "audit auth"],
  enabled = true,
}: {
  phrases?: string[];
  enabled?: boolean;
}) {
  const text = useTypingAnimation({
    phrases,
    enabled,
    startDelayMs: 100,
    typingSpeedMs: 50,
    deletingSpeedMs: 25,
    pauseAfterTypeMs: 500,
    pauseAfterDeleteMs: 100,
    variance: 0,
  });
  return <span data-testid="typed">{text}</span>;
}

describe("useTypingAnimation", () => {
  const originalVisibilityState = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState",
  );
  const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    jest.useFakeTimers();
    __resetVisualActivityForTests();
    setDocumentVisibility("visible");
  });

  afterEach(() => {
    __resetVisualActivityForTests();
    window.matchMedia = originalMatchMedia;
    if (originalVisibilityState) {
      Object.defineProperty(
        document,
        "visibilityState",
        originalVisibilityState,
      );
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    if (originalHidden) {
      Object.defineProperty(document, "hidden", originalHidden);
    } else {
      delete (document as unknown as Record<string, unknown>).hidden;
    }
    jest.useRealTimers();
  });

  it("stops all timers and updates while the document is hidden and resumes when visible", async () => {
    render(<TypingProbe />);

    // Start delay (100ms) + 3 characters (3 * 50ms) = 250ms -> "sca"
    await act(async () => {
      await jest.advanceTimersByTimeAsync(250);
    });
    expect(screen.getByTestId("typed")).toHaveTextContent("sca");
    expect(jest.getTimerCount()).toBe(1);

    // Hiding the document clears the pending timer immediately.
    act(() => {
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(jest.getTimerCount()).toBe(0);

    // Advancing 10 seconds while hidden fires zero timers and performs zero DOM mutations.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByTestId("typed")).toHaveTextContent("sca");
    expect(jest.getTimerCount()).toBe(0);

    // Becoming visible again resumes typing seamlessly.
    act(() => {
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(jest.getTimerCount()).toBe(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(350);
    });
    expect(screen.getByTestId("typed")).toHaveTextContent("scan");
  });

  it("pauses all timers when the native Desktop window is hidden/occluded", async () => {
    render(<TypingProbe />);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByTestId("typed")).toHaveTextContent("sc");

    act(() => {
      __setDesktopWindowVisibleForTests(false);
    });
    expect(jest.getTimerCount()).toBe(0);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTestId("typed")).toHaveTextContent("sc");
    expect(jest.getTimerCount()).toBe(0);

    act(() => {
      __setDesktopWindowVisibleForTests(true);
    });
    expect(jest.getTimerCount()).toBe(1);
  });

  it("renders the first phrase statically without timers when prefers-reduced-motion is enabled", () => {
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }));

    render(<TypingProbe />);
    expect(screen.getByTestId("typed")).toHaveTextContent("scan target");
    expect(jest.getTimerCount()).toBe(0);
  });
});
