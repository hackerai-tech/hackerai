import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { GlobalStateProvider, useGlobalState } from "../GlobalState";
import { DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT } from "@/app/hooks/useTauri";

function TierReadout() {
  const { subscription } = useGlobalState();
  return <div data-testid="subscription-tier">{subscription}</div>;
}

describe("GlobalStateProvider Desktop checkout focus entitlement refresh", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, "", "/");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        subscription: "free",
        entitlements: [],
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.mocked(useAuth).mockReturnValue({
      user: { id: "user-desktop-1" },
      entitlements: [],
      loading: false,
      isAuthenticated: true,
      signIn: jest.fn(),
      signOut: jest.fn(),
      organizationId: undefined,
      refreshAuth: jest.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof useAuth>);
  });

  const entitlementCalls = () =>
    fetchMock.mock.calls.filter(([url]) => url === "/api/entitlements").length;

  it("refreshes entitlements when returning focus after a Desktop system-browser checkout and stops once upgraded", async () => {
    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await waitFor(() => expect(entitlementCalls()).toBeGreaterThanOrEqual(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const baselineCalls = entitlementCalls();
    expect(screen.getByTestId("subscription-tier").textContent).toBe("free");

    // Ordinary focus before any Desktop checkout does not re-fetch entitlements.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(baselineCalls);

    // After Desktop opens checkout in the system browser, returning focus refreshes entitlements.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        subscription: "pro",
        entitlements: ["pro-monthly-plan"],
        organizationId: "org_newpro123",
      }),
    });

    act(() => {
      window.dispatchEvent(
        new Event(DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT),
      );
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() =>
      expect(screen.getByTestId("subscription-tier").textContent).toBe("pro"),
    );
    expect(entitlementCalls()).toBe(baselineCalls + 1);

    // Subsequent focus events do not keep polling once the subscription changed.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(baselineCalls + 1);
  });
});
