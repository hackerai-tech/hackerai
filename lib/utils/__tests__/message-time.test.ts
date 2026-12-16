import { beforeEach, describe, expect, it } from "@jest/globals";
import { differenceInCalendarDays, format, isSameYear } from "date-fns";
import {
  formatMessageActionTimestamp,
  getAssistantCompletedAt,
} from "../message-time";

jest.mock("date-fns", () => {
  const actual = jest.requireActual<typeof import("date-fns")>("date-fns");
  return {
    ...actual,
    differenceInCalendarDays: jest.fn(actual.differenceInCalendarDays),
    format: jest.fn(actual.format),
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
  jest.mocked(isSameYear).mockReset().mockImplementation(actual.isSameYear);
});

const at = (...parts: [number, number, number, number, number]) =>
  new Date(...parts).getTime();
const label = (sent: number, now: Date, locale = "en-US") =>
  formatMessageActionTimestamp(sent, now, undefined, locale)?.label;

describe("formatMessageActionTimestamp", () => {
  const now = new Date(2026, 11, 16, 0, 1);

  it.each([
    ["earlier today", at(2026, 11, 16, 0, 0), "12:00 AM"],
    ["later today", at(2026, 11, 16, 14, 34), "2:34 PM"],
    ["a future day", at(2026, 11, 18, 14, 34), "2:34 PM"],
    ["yesterday", at(2026, 11, 15, 23, 59), "yesterday at 11:59 PM"],
    ["two days ago", at(2026, 11, 14, 23, 59), "12/14 11:59 PM"],
    ["earlier this year", at(2026, 0, 1, 14, 34), "1/1 2:34 PM"],
    ["a past year", at(2025, 11, 4, 14, 34), "12/4/2025 2:34 PM"],
  ])("labels a message from %s in en-US", (_case, sent, expected) => {
    expect(label(sent, now)).toBe(expected);
  });

  it("gives an English detailed tooltip with an ordinal date", () => {
    expect(
      formatMessageActionTimestamp(
        at(2025, 11, 4, 14, 34),
        now,
        undefined,
        "en-US",
      )?.tooltip,
    ).toBe("2:34 PM, 4th December 2025");
  });

  it("follows the locale's numeric date order and clock", () => {
    expect(label(at(2025, 11, 4, 14, 34), now, "en-GB")).toBe(
      "04/12/2025 14:34",
    );
    expect(label(at(2026, 11, 15, 14, 34), now, "en-GB")).toBe(
      "yesterday at 14:34",
    );
  });

  it("uses local calendar days across New Year", () => {
    const sent = at(2026, 11, 31, 0, 0);
    expect(label(sent, new Date(2027, 0, 1, 23, 59))).toBe(
      "yesterday at 12:00 AM",
    );
    expect(label(sent, new Date(2027, 0, 2, 0, 0))).toBe("12/31/2026 12:00 AM");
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
      formatMessageActionTimestamp(value, now, observed, "en-US"),
    ).toBeNull();
    expect(observed).not.toHaveBeenCalled();
  });

  const phaseFailures = [
    ["days_diff", 28, differenceInCalendarDays],
    ["format_tooltip", 28, format],
    ["year_compare", 20, isSameYear],
  ] as const;

  it.each(phaseFailures)(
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

  it.each([
    ["format_time", 28, "time"],
    ["format_date", 20, "date"],
  ] as const)("observes an Intl %s failure", (phase, day, failingKind) => {
    const original = new RangeError("PRIVATE_ERROR_CANARY");
    // `format` is a bound getter on Intl.DateTimeFormat.
    const spy = jest
      .spyOn(Intl.DateTimeFormat.prototype, "format", "get")
      .mockImplementation(function (this: Intl.DateTimeFormat) {
        const isTime = this.resolvedOptions().hour !== undefined;
        return () => {
          if (isTime === (failingKind === "time")) throw original;
          return "x";
        };
      });
    const observed = jest.fn();
    try {
      expect(() =>
        formatMessageActionTimestamp(
          new Date(2026, 4, day).getTime(),
          new Date(2026, 4, 29),
          observed,
          "en-US",
        ),
      ).toThrow(original);
      expect(observed).toHaveBeenCalledWith(phase);
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves the exact original error when optional diagnostics throw", () => {
    const original = Object.freeze(new Error("original"));
    jest.mocked(differenceInCalendarDays).mockImplementationOnce(() => {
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

describe("getAssistantCompletedAt", () => {
  it("adds a valid generation duration to its start", () => {
    expect(getAssistantCompletedAt(1_700_000_000_000, 2_500)).toBe(
      1_700_000_002_500,
    );
  });

  it.each([
    [undefined, 2_500],
    [1_700_000_000_000, undefined],
    [Number.NaN, 2_500],
    [1_700_000_000_000, Number.POSITIVE_INFINITY],
    [1_700_000_000_000, -1],
    [0, 2_500],
    [8.64e15, 1],
  ])("rejects unsafe timing %s + %s", (startedAt, durationMs) => {
    expect(getAssistantCompletedAt(startedAt, durationMs)).toBeUndefined();
  });
});
