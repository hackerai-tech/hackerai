import { act, fireEvent, render, screen } from "@testing-library/react";
import { AgentWorkHeader } from "../AgentWorkHeader";
import {
  __resetVisualActivityForTests,
  __setDesktopWindowVisibleForTests,
  useVisibleSecondTick,
} from "@/lib/utils/visual-activity";

describe("AgentWorkHeader", () => {
  it("captures scroll before asking the timeline to expand", () => {
    const onCaptureScroll = jest.fn();
    const onToggle = jest.fn();

    render(
      <AgentWorkHeader
        canToggle
        durationMs={34_000}
        expanded={false}
        isTiming={false}
        messageId="assistant-1"
        onCaptureScroll={onCaptureScroll}
        onToggle={onToggle}
      />,
    );

    const trigger = screen.getByRole("button", { name: /worked for 34s/i });

    fireEvent.pointerDown(trigger);

    act(() => {
      fireEvent.click(trigger);
    });

    expect(onCaptureScroll).toHaveBeenCalledTimes(2);
    expect(onCaptureScroll).toHaveBeenNthCalledWith(1, trigger);
    expect(onCaptureScroll).toHaveBeenNthCalledWith(2, trigger);
    expect(onToggle).toHaveBeenCalledWith("assistant-1", true);
    expect(onCaptureScroll.mock.invocationCallOrder[1]).toBeLessThan(
      onToggle.mock.invocationCallOrder[0],
    );
  });

  it("ticks while timing, pauses when hidden, snaps on resume, and clears timer when done", () => {
    jest.useFakeTimers();
    jest.setSystemTime(10_000);

    try {
      const { rerender, unmount } = render(
        <AgentWorkHeader
          canToggle={false}
          expanded
          isTiming
          messageId="assistant-1"
          onCaptureScroll={jest.fn()}
          onToggle={jest.fn()}
          startedAt={7_000}
        />,
      );

      expect(
        screen.getByRole("button", { name: /working for 3s/i }),
      ).toBeInTheDocument();
      expect(jest.getTimerCount()).toBe(1);

      act(() => {
        jest.advanceTimersByTime(2_000);
      });
      expect(
        screen.getByRole("button", { name: /working for 5s/i }),
      ).toBeInTheDocument();

      act(() => {
        __setDesktopWindowVisibleForTests(false);
      });
      expect(jest.getTimerCount()).toBe(0);

      act(() => {
        jest.advanceTimersByTime(10_000);
      });
      expect(
        screen.getByRole("button", { name: /working for 5s/i }),
      ).toBeInTheDocument();

      act(() => {
        __setDesktopWindowVisibleForTests(true);
      });
      expect(
        screen.getByRole("button", { name: /working for 15s/i }),
      ).toBeInTheDocument();

      rerender(
        <AgentWorkHeader
          canToggle
          durationMs={15_000}
          expanded={false}
          isTiming={false}
          messageId="assistant-1"
          onCaptureScroll={jest.fn()}
          onToggle={jest.fn()}
          startedAt={7_000}
        />,
      );
      expect(
        screen.getByRole("button", { name: /worked for 15s/i }),
      ).toBeInTheDocument();
      expect(jest.getTimerCount()).toBe(0);

      unmount();
    } finally {
      __resetVisualActivityForTests();
      jest.useRealTimers();
    }
  });

  it("captures mount wall-clock time when mounting without startedAt while hidden with a stale shared clock", () => {
    jest.useFakeTimers();
    jest.setSystemTime(110_000);

    function ActiveSubscriber() {
      useVisibleSecondTick(true);
      return null;
    }

    try {
      const keepAlive = render(<ActiveSubscriber />);

      // Hide app so shared clock freezes at 110_000 while another subscriber keeps it alive.
      act(() => {
        __setDesktopWindowVisibleForTests(false);
      });
      act(() => {
        jest.advanceTimersByTime(90_000); // Date.now() is now 200_000
      });

      const { rerender, unmount } = render(
        <AgentWorkHeader
          canToggle={false}
          expanded
          isTiming
          messageId="assistant-2"
          onCaptureScroll={jest.fn()}
          onToggle={jest.fn()}
        />,
      );

      // Also verify transitioning isTiming false -> true while still hidden.
      const transition = render(
        <AgentWorkHeader
          canToggle={false}
          expanded
          isTiming={false}
          messageId="assistant-3"
          onCaptureScroll={jest.fn()}
          onToggle={jest.fn()}
        />,
      );
      transition.rerender(
        <AgentWorkHeader
          canToggle={false}
          expanded
          isTiming
          messageId="assistant-3"
          onCaptureScroll={jest.fn()}
          onToggle={jest.fn()}
        />,
      );

      act(() => {
        jest.advanceTimersByTime(10_000); // Date.now() is now 210_000
      });
      act(() => {
        __setDesktopWindowVisibleForTests(true);
      });

      const buttons = screen.getAllByRole("button", {
        name: /working for 10s/i,
      });
      expect(buttons).toHaveLength(2);

      rerender(
        <AgentWorkHeader
          canToggle
          durationMs={10_000}
          expanded={false}
          isTiming={false}
          messageId="assistant-2"
          onCaptureScroll={jest.fn()}
          onToggle={jest.fn()}
        />,
      );
      unmount();
      transition.unmount();
      keepAlive.unmount();
    } finally {
      __resetVisualActivityForTests();
      jest.useRealTimers();
    }
  });
});
