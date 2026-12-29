import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import type { UIMessageStreamWriter } from "ai";
import { MessagePartHandler } from "../MessagePartHandler";
import { SummarizationStatusDivider } from "../SummarizationStatusDivider";
import {
  writeSummarizationCompleted,
  writeSummarizationFailed,
} from "@/lib/utils/stream-writer-utils";
import {
  __resetVisualActivityForTests,
  __setDesktopWindowVisibleForTests,
  useVisibleSecondTick,
} from "@/lib/utils/visual-activity";

describe("SummarizationStatusDivider", () => {
  afterEach(() => jest.useRealTimers());

  it("reveals details after five seconds and a single reassuring line after thirty", () => {
    jest.useFakeTimers();
    render(
      <SummarizationStatusDivider status="started" startedAt={Date.now()} />,
    );
    expect(screen.getByText("Preparing to continue…")).toBeVisible();
    expect(
      screen.queryByLabelText("Time spent preparing"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Summarizing earlier messages/),
    ).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(4999));
    expect(
      screen.queryByLabelText("Time spent preparing"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Summarizing earlier messages/),
    ).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByText("5s")).toBeVisible();
    expect(screen.getByText(/Summarizing earlier messages/)).toBeVisible();
    act(() => jest.advanceTimersByTime(24_000));
    expect(
      screen.queryByText("Compacting context · This can take a few minutes"),
    ).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1000));
    expect(
      screen.getByText("Compacting context · This can take a few minutes"),
    ).toBeVisible();
    expect(
      screen.queryByLabelText("Time spent preparing"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Summarizing earlier messages/),
    ).not.toBeInTheDocument();
  });

  it("never reveals delayed details when compaction finishes quickly", () => {
    jest.useFakeTimers();
    const { rerender } = render(
      <SummarizationStatusDivider status="started" startedAt={Date.now()} />,
    );
    act(() => jest.advanceTimersByTime(3000));
    rerender(<SummarizationStatusDivider status="completed" />);
    act(() => jest.advanceTimersByTime(30_000));
    expect(screen.getByText("Context automatically compacted")).toBeVisible();
    expect(
      screen.queryByLabelText("Time spent preparing"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Summarizing earlier messages/),
    ).not.toBeInTheDocument();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("keeps elapsed time through retry updates and cleans up on completion", () => {
    jest.useFakeTimers();
    const startedAt = Date.now();
    const { rerender } = render(
      <SummarizationStatusDivider status="started" startedAt={startedAt} />,
    );
    act(() => jest.advanceTimersByTime(29_000));
    expect(screen.getByText("29s")).toBeVisible();
    rerender(
      <SummarizationStatusDivider
        status="started"
        startedAt={startedAt}
        message="Retrying preparation…"
      />,
    );
    expect(screen.getByText("Retrying preparation…")).toBeVisible();
    act(() => jest.advanceTimersByTime(1000));
    expect(
      screen.getByText("Compacting context · This can take a few minutes"),
    ).toBeVisible();
    rerender(<SummarizationStatusDivider status="completed" />);
    expect(
      screen.queryByText("Compacting context · This can take a few minutes"),
    ).not.toBeInTheDocument();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("restores elapsed time after remount and resets for a new compaction", () => {
    jest.useFakeTimers();
    const { rerender, unmount } = render(
      <SummarizationStatusDivider
        status="started"
        startedAt={Date.now() - 45_000}
      />,
    );
    expect(
      screen.getByText("Compacting context · This can take a few minutes"),
    ).toBeVisible();
    rerender(
      <SummarizationStatusDivider status="started" startedAt={Date.now()} />,
    );
    expect(
      screen.queryByLabelText("Time spent preparing"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Summarizing earlier messages/),
    ).not.toBeInTheDocument();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("shows a failure without a success icon or active timer", () => {
    jest.useFakeTimers();
    const { rerender } = render(
      <SummarizationStatusDivider status="started" startedAt={Date.now()} />,
    );
    act(() => jest.advanceTimersByTime(5000));
    rerender(<SummarizationStatusDivider status="failed" />);
    expect(screen.getByText(/Couldn’t summarize/)).toBeVisible();
    expect(screen.getByTestId("summarization-status")).toHaveAttribute(
      "aria-live",
      "polite",
    );
    expect(
      screen.queryByLabelText("Time spent preparing"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Context automatically compacted"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("summarization-status-icon"),
    ).not.toBeInTheDocument();
    expect(jest.getTimerCount()).toBe(0);
  });
  it("renders completed compaction as a left-aligned icon and label without divider lines", () => {
    render(<SummarizationStatusDivider status="completed" />);

    const status = screen.getByTestId("summarization-status");
    const icon = screen.getByTestId("summarization-status-icon");

    expect(status).toHaveClass("w-full", "items-center", "gap-2");
    expect(status).not.toHaveClass("my-4");
    expect(status).not.toHaveClass("justify-center");
    expect(status.querySelector(".bg-border")).not.toBeInTheDocument();
    expect(icon).toHaveClass("lucide-notebook-text");
    expect(screen.getByText("Context automatically compacted")).toBeVisible();
  });

  it("keeps the active compaction message left-aligned and live", () => {
    render(<SummarizationStatusDivider status="started" />);

    const status = screen.getByTestId("summarization-status");

    expect(status).toHaveAttribute("aria-live", "polite");
    expect(screen.getByText("Preparing to continue…")).toBeVisible();
    expect(
      screen.queryByTestId("summarization-status-icon"),
    ).not.toBeInTheDocument();
  });

  it("uses actual mount time when started without startedAt while hidden with a stale shared clock", () => {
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
        <SummarizationStatusDivider status="started" />,
      );

      act(() => {
        jest.advanceTimersByTime(10_000); // Date.now() is now 210_000
      });
      act(() => {
        __setDesktopWindowVisibleForTests(true);
      });

      expect(screen.getByText("10s")).toBeVisible();
      expect(
        screen.queryByText("Compacting context · This can take a few minutes"),
      ).not.toBeInTheDocument();

      unmount();
      keepAlive.unmount();
    } finally {
      __resetVisualActivityForTests();
      jest.useRealTimers();
    }
  });

  it("replaces the failure line when a later summary succeeds in the same answer", () => {
    const written: any[] = [];
    const writer = {
      write: (part: unknown) => written.push(part),
    } as unknown as UIMessageStreamWriter;
    writeSummarizationFailed(writer, 1);
    writeSummarizationCompleted(writer, 1);
    const [failed, completed] = written;
    // One id, so the stream updates the same part instead of adding another.
    expect(completed.id).toBe(failed.id);

    const terminalOutput = new Map<string, string>();
    const row = (part: any) => (
      <MessagePartHandler
        message={{ id: "answer-1", role: "assistant", parts: [part] }}
        part={part}
        partIndex={0}
        status="streaming"
        terminalOutputByToolCallId={terminalOutput}
      />
    );
    const { rerender } = render(row(failed));
    expect(
      screen.getByText(/Couldn’t summarize earlier messages/),
    ).toBeVisible();

    rerender(row(completed));
    expect(screen.getByText("Context automatically compacted")).toBeVisible();
    expect(
      screen.queryByText(/Couldn’t summarize earlier messages/),
    ).not.toBeInTheDocument();
  });
});
