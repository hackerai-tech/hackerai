import React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { useFindingReports } from "../useFindingReports";

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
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
});
