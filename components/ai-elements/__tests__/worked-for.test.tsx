import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  WorkedFor,
  WorkedForContent,
  WorkedForTrigger,
  formatDuration,
} from "../worked-for";
import { STICKY_BOTTOM_ESCAPE_EVENT } from "@/lib/utils/scroll-events";
import {
  __resetVisualActivityForTests,
  __setDesktopWindowVisibleForTests,
  useVisibleSecondTick,
} from "@/lib/utils/visual-activity";

function renderScrollableWorkedFor({
  scrollTop = 260,
  scrollHeight = 1_200,
  clientHeight = 200,
}: {
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
} = {}) {
  render(
    <div data-testid="scroll-container">
      <div style={{ height: 400 }} />
      <WorkedFor hasWork>
        <WorkedForTrigger durationMs={1_000} />
        <WorkedForContent>
          <div style={{ height: 800 }}>Hidden work</div>
        </WorkedForContent>
      </WorkedFor>
    </div>,
  );

  const scrollContainer = screen.getByTestId("scroll-container");
  Object.defineProperties(scrollContainer, {
    clientHeight: { configurable: true, value: clientHeight },
    scrollHeight: { configurable: true, value: scrollHeight },
  });
  Object.defineProperty(scrollContainer, "scrollTop", {
    configurable: true,
    writable: true,
    value: scrollTop,
  });
  Object.defineProperty(scrollContainer, "scrollLeft", {
    configurable: true,
    writable: true,
    value: 0,
  });
  const trigger = screen.getByRole("button", { name: /worked for 1s/i });
  const getComputedStyleSpy = jest
    .spyOn(window, "getComputedStyle")
    .mockReturnValue({ overflowY: "auto" } as CSSStyleDeclaration);

  return { scrollContainer, trigger, getComputedStyleSpy };
}

describe("formatDuration", () => {
  it("rounds sub-second durations up to 1s", () => {
    expect(formatDuration(0)).toBe("1s");
    expect(formatDuration(1)).toBe("1s");
    expect(formatDuration(499)).toBe("1s");
    expect(formatDuration(999)).toBe("1s");
  });

  it("formats sub-minute durations as seconds", () => {
    expect(formatDuration(1_000)).toBe("1s");
    expect(formatDuration(23_400)).toBe("23s");
    expect(formatDuration(59_400)).toBe("59s");
  });

  it("switches to minutes when a duration rounds up to 60 seconds", () => {
    expect(formatDuration(59_500)).toBe("1m 0s");
    expect(formatDuration(59_999)).toBe("1m 0s");
  });

  it("formats >=1m durations as minutes and seconds", () => {
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(96_000)).toBe("1m 36s");
    expect(formatDuration(119_600)).toBe("2m 0s");
    expect(formatDuration(120_000)).toBe("2m 0s");
    expect(formatDuration(3_661_000)).toBe("61m 1s");
  });

  it("guards against non-finite or negative inputs", () => {
    expect(formatDuration(Number.NaN)).toBe("1s");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("1s");
    expect(formatDuration(-500)).toBe("1s");
  });
});

describe("WorkedFor", () => {
  it("shows a live working timer while timing", () => {
    jest.useFakeTimers();
    let now = 0;
    const dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);

    render(
      <WorkedFor hasWork defaultOpen>
        <WorkedForTrigger isTiming />
        <WorkedForContent>Hidden work</WorkedForContent>
      </WorkedFor>,
    );

    expect(
      screen.getByRole("button", { name: /working for 1s/i }),
    ).toBeInTheDocument();

    act(() => {
      now = 23_400;
      jest.advanceTimersByTime(1000);
    });

    expect(
      screen.getByRole("button", { name: /working for 23s/i }),
    ).toBeInTheDocument();

    dateNowSpy.mockRestore();
    jest.useRealTimers();
  });

  it("uses a persisted start timestamp for the live timer", () => {
    jest.useFakeTimers();
    let now = 30_000;
    const dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);

    render(
      <WorkedFor hasWork defaultOpen>
        <WorkedForTrigger isTiming startedAt={5_000} />
        <WorkedForContent>Hidden work</WorkedForContent>
      </WorkedFor>,
    );

    expect(
      screen.getByRole("button", { name: /working for 25s/i }),
    ).toBeInTheDocument();

    act(() => {
      now = 42_000;
      jest.advanceTimersByTime(1000);
    });

    expect(
      screen.getByRole("button", { name: /working for 37s/i }),
    ).toBeInTheDocument();

    dateNowSpy.mockRestore();
    jest.useRealTimers();
  });

  it("does not allow collapsing or show a chevron while timing", () => {
    const { container } = render(
      <WorkedFor hasWork defaultOpen>
        <WorkedForTrigger isTiming />
        <WorkedForContent>Hidden work</WorkedForContent>
      </WorkedFor>,
    );

    const trigger = screen.getByRole("button", { name: /working for 1s/i });

    expect(trigger).toBeDisabled();
    expect(container.querySelector("svg")).not.toBeInTheDocument();
    expect(screen.getByText("Hidden work")).toBeVisible();

    fireEvent.click(trigger);

    expect(screen.getByText("Hidden work")).toBeVisible();
  });

  it("auto-collapses when timing finishes", () => {
    jest.useFakeTimers();
    const { rerender } = render(
      <WorkedFor hasWork isTiming>
        <WorkedForTrigger isTiming />
        <WorkedForContent>Hidden work</WorkedForContent>
      </WorkedFor>,
    );

    expect(
      screen.getByRole("button", { name: /working for 1s/i }),
    ).toBeDisabled();
    expect(screen.getByText("Hidden work")).toBeVisible();

    rerender(
      <WorkedFor hasWork isTiming={false}>
        <WorkedForTrigger durationMs={1_000} />
        <WorkedForContent>Hidden work</WorkedForContent>
      </WorkedFor>,
    );

    expect(
      screen.getByRole("button", { name: /worked for 1s/i }),
    ).not.toBeDisabled();

    expect(screen.getByText("Hidden work")).toBeVisible();

    act(() => {
      jest.advanceTimersByTime(700);
    });

    const hiddenWork = screen.queryByText("Hidden work");
    if (hiddenWork) {
      expect(hiddenWork).not.toBeVisible();
    } else {
      expect(hiddenWork).not.toBeInTheDocument();
    }
    jest.useRealTimers();
  });

  it("does not render lazy content until opened", () => {
    const renderContent = jest.fn(() => "Hidden work");

    render(
      <WorkedFor hasWork>
        <WorkedForTrigger durationMs={1_000} />
        <WorkedForContent lazy>{renderContent}</WorkedForContent>
      </WorkedFor>,
    );

    expect(renderContent).not.toHaveBeenCalled();
    expect(screen.queryByText("Hidden work")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /worked for 1s/i }));

    expect(renderContent).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Hidden work")).toBeVisible();
  });

  it("keeps the nearest scroll container at the same position when toggled", () => {
    let now = 0;
    const dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    const requestAnimationFrameSpy = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        now += 500;
        callback(now);
        return 1;
      });

    const { scrollContainer, trigger, getComputedStyleSpy } =
      renderScrollableWorkedFor();
    fireEvent.pointerDown(trigger);
    scrollContainer.scrollTop = 900;

    act(() => {
      fireEvent.click(trigger);
    });

    expect(scrollContainer.scrollTop).toBe(260);
    getComputedStyleSpy.mockRestore();
    requestAnimationFrameSpy.mockRestore();
    dateNowSpy.mockRestore();
  });

  it("keeps restoring longer when opening from the bottom of the scroll container", () => {
    let now = 0;
    let frameCount = 0;
    const dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);

    const escapeStickyBottomListener = jest.fn();
    const windowEscapeStickyBottomListener = jest.fn();
    const { scrollContainer, trigger, getComputedStyleSpy } =
      renderScrollableWorkedFor({ scrollTop: 1_000 });
    scrollContainer.addEventListener(
      STICKY_BOTTOM_ESCAPE_EVENT,
      escapeStickyBottomListener,
    );
    window.addEventListener(
      STICKY_BOTTOM_ESCAPE_EVENT,
      windowEscapeStickyBottomListener,
    );
    const requestAnimationFrameSpy = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        frameCount += 1;
        now += 500;
        scrollContainer.scrollTop = 1_500;
        callback(now);
        return frameCount;
      });

    fireEvent.pointerDown(trigger);

    act(() => {
      fireEvent.click(trigger);
    });

    expect(scrollContainer.scrollTop).toBe(1_000);
    expect(frameCount).toBe(3);
    expect(escapeStickyBottomListener).toHaveBeenCalled();
    expect(windowEscapeStickyBottomListener).toHaveBeenCalled();

    scrollContainer.removeEventListener(
      STICKY_BOTTOM_ESCAPE_EVENT,
      escapeStickyBottomListener,
    );
    window.removeEventListener(
      STICKY_BOTTOM_ESCAPE_EVENT,
      windowEscapeStickyBottomListener,
    );
    getComputedStyleSpy.mockRestore();
    requestAnimationFrameSpy.mockRestore();
    dateNowSpy.mockRestore();
  });

  it("captures the pre-open scroll position from touch interactions", () => {
    let now = 0;
    const dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    const requestAnimationFrameSpy = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        now += 500;
        callback(now);
        return 1;
      });

    const { scrollContainer, trigger, getComputedStyleSpy } =
      renderScrollableWorkedFor({ scrollTop: 1_000 });

    fireEvent.touchStart(trigger);
    scrollContainer.scrollTop = 1_500;

    act(() => {
      fireEvent.click(trigger);
    });

    expect(scrollContainer.scrollTop).toBe(1_000);

    getComputedStyleSpy.mockRestore();
    requestAnimationFrameSpy.mockRestore();
    dateNowSpy.mockRestore();
  });

  it("pauses live working timer while hidden and snaps elapsed time on resume", () => {
    jest.useFakeTimers();
    jest.setSystemTime(10_000);

    try {
      const { unmount } = render(
        <WorkedFor hasWork defaultOpen>
          <WorkedForTrigger isTiming startedAt={5_000} />
          <WorkedForContent>Hidden work</WorkedForContent>
        </WorkedFor>,
      );

      expect(
        screen.getByRole("button", { name: /working for 5s/i }),
      ).toBeInTheDocument();
      // Flush Radix CollapsibleContent's mount measurement rAF so only the
      // shared second-tick interval remains active.
      act(() => {
        jest.advanceTimersByTime(50);
      });
      expect(jest.getTimerCount()).toBe(1);

      act(() => {
        __setDesktopWindowVisibleForTests(false);
      });
      expect(jest.getTimerCount()).toBe(0);

      act(() => {
        jest.advanceTimersByTime(12_000);
      });
      expect(
        screen.getByRole("button", { name: /working for 5s/i }),
      ).toBeInTheDocument();

      act(() => {
        __setDesktopWindowVisibleForTests(true);
      });
      expect(
        screen.getByRole("button", { name: /working for 17s/i }),
      ).toBeInTheDocument();
      expect(jest.getTimerCount()).toBe(1);

      unmount();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      __resetVisualActivityForTests();
      jest.useRealTimers();
    }
  });

  it("uses actual wall-clock start when mounting without startedAt while hidden with a stale shared clock", () => {
    jest.useFakeTimers();
    jest.setSystemTime(110_000);

    function ActiveSubscriber() {
      useVisibleSecondTick(true);
      return null;
    }

    try {
      const keepAlive = render(<ActiveSubscriber />);

      act(() => {
        __setDesktopWindowVisibleForTests(false);
      });
      act(() => {
        jest.advanceTimersByTime(90_000); // Date.now() is now 200_000
      });

      const { unmount } = render(
        <WorkedFor hasWork defaultOpen>
          <WorkedForTrigger isTiming />
          <WorkedForContent>Hidden work</WorkedForContent>
        </WorkedFor>,
      );

      act(() => {
        jest.advanceTimersByTime(10_000); // Date.now() is now 210_000
      });
      act(() => {
        __setDesktopWindowVisibleForTests(true);
      });

      expect(
        screen.getByRole("button", { name: /working for 10s/i }),
      ).toBeInTheDocument();

      unmount();
      keepAlive.unmount();
    } finally {
      __resetVisualActivityForTests();
      jest.useRealTimers();
    }
  });
});
