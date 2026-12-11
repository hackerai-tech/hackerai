import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import { SlowLoadingNotice } from "../SlowLoadingNotice";

describe("SlowLoadingNotice", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("allows normal loading, then offers recovery after 15 seconds", () => {
    render(<SlowLoadingNotice label="Loading task history…" />);
    expect(screen.getByText("Loading task history…")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(15_000));
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(
      screen.getByText("This is taking longer than expected."),
    ).toBeInTheDocument();
  });

  it("cleans up the timer when loading completes", () => {
    const { unmount } = render(<SlowLoadingNotice />);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("defers visual loading feedback until delayMs elapses and still recovers after 15 seconds", () => {
    render(
      <SlowLoadingNotice label="Loading task…" delayMs={150} showSkeleton />,
    );
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-loading-visible", "false");
    expect(status).toHaveClass("opacity-0");

    act(() => jest.advanceTimersByTime(149));
    expect(status).toHaveAttribute("data-loading-visible", "false");

    act(() => jest.advanceTimersByTime(1));
    expect(status).toHaveAttribute("data-loading-visible", "true");
    expect(status).toHaveClass("opacity-100");

    act(() => jest.advanceTimersByTime(14_850));
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });
});
