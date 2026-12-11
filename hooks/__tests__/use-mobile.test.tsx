import { act, render, screen } from "@testing-library/react";
import { useIsMobile } from "../use-mobile";

function ViewportProbe() {
  const isMobile = useIsMobile();
  return <div data-testid="viewport">{String(isMobile)}</div>;
}

describe("useIsMobile", () => {
  const originalMatchMedia = window.matchMedia;
  const originalInnerWidth = window.innerWidth;

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: originalInnerWidth,
    });
  });

  it("returns the current viewport boolean synchronously on client mount and reacts to media changes", () => {
    let matches = false;
    const listeners = new Set<() => void>();

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    window.matchMedia = jest.fn(() => ({
      get matches() {
        return matches;
      },
      media: "(max-width: 767px)",
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      dispatchEvent: jest.fn(),
      addEventListener: (_event: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        listeners.delete(listener);
      },
    })) as unknown as typeof window.matchMedia;

    const seenDuringRender: Array<boolean | undefined> = [];
    function RecordingProbe() {
      const value = useIsMobile();
      seenDuringRender.push(value);
      return <div data-testid="viewport">{String(value)}</div>;
    }

    render(<RecordingProbe />);
    expect(seenDuringRender[0]).toBe(false);
    expect(screen.getByTestId("viewport")).toHaveTextContent("false");

    act(() => {
      matches = true;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 390,
      });
      listeners.forEach((listener) => listener());
    });

    expect(screen.getByTestId("viewport")).toHaveTextContent("true");
  });

  it("starts true on a narrow client viewport without flashing desktop", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 375,
    });
    window.matchMedia = jest.fn(() => ({
      matches: true,
      media: "(max-width: 767px)",
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      dispatchEvent: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    })) as unknown as typeof window.matchMedia;

    render(<ViewportProbe />);
    expect(screen.getByTestId("viewport")).toHaveTextContent("true");
  });
});
