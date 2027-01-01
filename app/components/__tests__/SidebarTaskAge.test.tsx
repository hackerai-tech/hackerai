import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { formatTaskAge, SidebarTaskAge } from "../SidebarTaskAge";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("SidebarTaskAge", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    [-5_000, "now"],
    [MINUTE - 1, "now"],
    [MINUTE, "1m"],
    [HOUR - 1, "59m"],
    [HOUR, "1h"],
    [DAY - 1, "23h"],
    [DAY, "1d"],
    [7 * DAY - 1, "6d"],
    [7 * DAY, "1w"],
    [30 * DAY - 1, "4w"],
    [30 * DAY, "1mo"],
    [365 * DAY - 1, "12mo"],
    [365 * DAY, "1y"],
  ])("formats %i ms as %s", (elapsed, label) => {
    expect(formatTaskAge(elapsed)).toBe(label);
  });

  it("keeps counting while the sidebar stays open", () => {
    jest.useFakeTimers();
    render(<SidebarTaskAge timestamp={Date.now()} />);
    expect(screen.getByText("now")).toBeTruthy();

    act(() => {
      jest.advanceTimersByTime(2 * MINUTE);
    });
    expect(screen.getByText("2m")).toBeTruthy();
  });
});
