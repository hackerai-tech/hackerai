import React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { useFindingReports } from "../useFindingReports";

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), focusThrottleInterval: 0 }}>
    {children}
  </SWRConfig>
);

describe("useFindingReports", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ visible: true, enabled: true, schedules: [] }),
    })) as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("fetches /api/schedules for an authenticated user by default and suppresses requests when enabled is false", async () => {
    const control = renderHook(() => useFindingReports(), { wrapper });
    await waitFor(() =>
      expect(control.result.current.data?.visible).toBe(true),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith("/api/schedules", undefined);
    control.unmount();

    jest.mocked(global.fetch).mockClear();
    const suppressed = renderHook(() => useFindingReports({ enabled: false }), {
      wrapper,
    });
    await Promise.resolve();
    expect(suppressed.result.current.data).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
    suppressed.unmount();
  });

  it("suppresses focus and reconnect revalidation when disabled while default options still revalidate on focus", async () => {
    jest.useFakeTimers();

    // Working control: default options revalidate on window focus after dedupingInterval.
    const control = renderHook(() => useFindingReports(), { wrapper });
    await waitFor(() =>
      expect(control.result.current.data?.visible).toBe(true),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(6_000);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    control.unmount();

    // Sidebar options: initial probe succeeds once, then focus and reconnect trigger no extra fetches.
    jest.mocked(global.fetch).mockClear();
    const sidebarProbe = renderHook(
      () =>
        useFindingReports({
          enabled: true,
          revalidateOnFocus: false,
          revalidateOnReconnect: false,
          revalidateIfStale: false,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(sidebarProbe.result.current.data?.visible).toBe(true),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(6_000);
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    sidebarProbe.unmount();
  });
});
