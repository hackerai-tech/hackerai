import { beforeEach, describe, expect, it } from "@jest/globals";
import {
  differenceInCalendarDays,
  format,
  isSameDay,
  isSameYear,
} from "date-fns";
import { formatMessageActionTimestamp } from "../message-time";

jest.mock("date-fns", () => {
  const actual = jest.requireActual<typeof import("date-fns")>("date-fns");
  return {
    ...actual,
    differenceInCalendarDays: jest.fn(actual.differenceInCalendarDays),
    format: jest.fn(actual.format),
    isSameDay: jest.fn(actual.isSameDay),
    isSameYear: jest.fn(actual.isSameYear),
  };
});

beforeEach(() => {
  const actual = jest.requireActual<typeof import("date-fns")>("date-fns");
  jest
    .mocked(differenceInCalendarDays)
    .mockReset()
    .mockImplementation(actual.differenceInCalendarDays);
  jest.mocked(format).mockReset().mockImplementation(actual.format);
  jest.mocked(isSameDay).mockReset().mockImplementation(actual.isSameDay);
  jest.mocked(isSameYear).mockReset().mockImplementation(actual.isSameYear);
});

describe("formatMessageActionTimestamp", () => {
  const now = new Date(2026, 11, 16, 0, 1);
  it.each([
    [new Date(2026, 11, 16, 0, 0), "12:00 AM"],
    [new Date(2026, 11, 15, 23, 59), "Yesterday at 11:59 PM"],
    [new Date(2026, 11, 14, 23, 59), "Dec 14, 11:59 PM"],
    [new Date(2026, 11, 9, 14, 34), "Dec 9, 2:34 PM"],
    [new Date(2026, 0, 1, 14, 34), "Jan 1, 2:34 PM"],
    [new Date(2025, 11, 12, 14, 34), "Dec 12, 2025, 2:34 PM"],
  ] as const)("formats %s using the local calendar", (sent, expected) => {
    expect(formatMessageActionTimestamp(sent.getTime(), now)).toBe(expected);
  });

  it("keeps New Year's Eve as yesterday throughout New Year's Day", () => {
    const sent = new Date(2026, 11, 31, 0, 0).getTime();
    expect(
      formatMessageActionTimestamp(sent, new Date(2027, 0, 1, 23, 59)),
    ).toBe("Yesterday at 12:00 AM");
    expect(formatMessageActionTimestamp(sent, new Date(2027, 0, 2))).toBe(
      "Dec 31, 2026, 12:00 AM",
    );
  });

  it.each([
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    8.64e15 + 1,
  ])("omits invalid timestamp %s without reporting a failure", (value) => {
    const observed = jest.fn();
    expect(
      formatMessageActionTimestamp(value, new Date(2026, 11, 16), observed),
    ).toBeNull();
    expect(observed).not.toHaveBeenCalled();
  });

  it.each([
    ["day_compare", 29, isSameDay],
    ["format_time", 29, format],
    ["days_diff", 28, differenceInCalendarDays],
    ["format_yesterday", 28, format],
    ["year_compare", 20, isSameYear],
    ["format_date", 20, format],
  ] as const)(
    "observes the actual %s failure and rethrows the original value",
    (phase, day, operation) => {
      const original = Object.freeze(new Error("PRIVATE_ERROR_CANARY"));
      jest.mocked(operation).mockImplementationOnce(() => {
        throw original;
      });
      const observed = jest.fn();
      let caught: unknown;
      try {
        formatMessageActionTimestamp(
          new Date(2026, 4, day).getTime(),
          new Date(2026, 4, 29),
          observed,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(original);
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed).toHaveBeenCalledWith(phase);
      expect(JSON.stringify(observed.mock.calls)).not.toContain(
        "PRIVATE_ERROR_CANARY",
      );
    },
  );

  it("preserves the exact original error when optional diagnostics throw", () => {
    const original = Object.freeze(new Error("original"));
    jest.mocked(isSameDay).mockImplementationOnce(() => {
      throw original;
    });
    let caught: unknown;
    try {
      formatMessageActionTimestamp(Date.now(), undefined, () => {
        throw new Error("diagnostic failure");
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(original);
  });
});
