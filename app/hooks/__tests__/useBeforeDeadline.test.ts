import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { act, renderHook } from "@testing-library/react";
import { useBeforeDeadline } from "../useBeforeDeadline";

describe("useBeforeDeadline", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
  });
  afterEach(() => jest.useRealTimers());

  it("turns false when its deadline passes, with no other update", () => {
    const { result, rerender } = renderHook(
      ({ deadline }: { deadline: number | undefined }) =>
        useBeforeDeadline(deadline),
      { initialProps: { deadline: 1_000_000 + 5_000 } },
    );
    expect(result.current).toBe(true);
    act(() => jest.advanceTimersByTime(4_999));
    expect(result.current).toBe(true);
    act(() => jest.advanceTimersByTime(1));
    expect(result.current).toBe(false);

    // A later deadline is a new promise.
    rerender({ deadline: Date.now() + 5_000 });
    expect(result.current).toBe(true);
    rerender({ deadline: undefined });
    expect(result.current).toBe(false);
  });
});
