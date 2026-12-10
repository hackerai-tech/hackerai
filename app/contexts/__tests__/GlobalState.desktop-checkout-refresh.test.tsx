import { act, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { GlobalStateProvider, useGlobalState } from "../GlobalState";
import { DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT } from "@/app/hooks/useTauri";

function TierReadout() {
  const { subscription } = useGlobalState();
  return <div data-testid="subscription-tier">{subscription}</div>;
}

describe("GlobalStateProvider Desktop checkout focus entitlement refresh", () => {
  const fetchMock = jest.fn();
  let entitlementHandlers: Array<() => Promise<unknown> | unknown> = [];

  const defaultEntitlementResponse = () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      subscription: "free",
      entitlements: [],
    }),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    entitlementHandlers = [];
    window.history.replaceState({}, "", "/");
    fetchMock.mockImplementation((url: unknown) => {
      if (url === "/api/entitlements") {
        const next = entitlementHandlers.shift();
        return Promise.resolve(next ? next() : defaultEntitlementResponse());
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({}),
      });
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

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const entitlementCalls = () =>
    fetchMock.mock.calls.filter(([url]) => url === "/api/entitlements").length;

  it("refreshes entitlements when returning focus after a Desktop system-browser checkout and stops once upgraded", async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await waitFor(() => expect(entitlementCalls()).toBeGreaterThanOrEqual(1));
    await act(async () => {
      await Promise.resolve();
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
    entitlementHandlers.push(() => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        subscription: "pro",
        entitlements: ["pro-monthly-plan"],
        organizationId: "org_newpro123",
      }),
    }));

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

    // Advance beyond the 5s focus throttle so this proves polling stopped
    // because the subscription changed rather than temporary throttling.
    now += 6_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(baselineCalls + 1);
  });

  it("processes a second desktop return arriving during an active refresh after the first settles", async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await waitFor(() => expect(entitlementCalls()).toBeGreaterThanOrEqual(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const baselineCalls = entitlementCalls();

    // First desktop-return refresh stays in flight while a second return arrives.
    let resolveFirstRefresh: ((value: unknown) => void) | null = null;
    entitlementHandlers.push(
      () =>
        new Promise((resolve) => {
          resolveFirstRefresh = resolve;
        }),
    );
    entitlementHandlers.push(() => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        subscription: "pro",
        entitlements: ["pro-monthly-plan"],
        organizationId: "org_secondreturn",
      }),
    }));

    act(() => {
      window.dispatchEvent(
        new Event(DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT),
      );
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(entitlementCalls()).toBe(baselineCalls + 1));

    // Second focus arrives past the 5s throttle while the first refresh is still running.
    now += 6_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    // Must not issue a concurrent request while the first is still active.
    expect(entitlementCalls()).toBe(baselineCalls + 1);

    // Settle the first refresh with the stale Free tier (no user change).
    await act(async () => {
      resolveFirstRefresh?.(defaultEntitlementResponse());
      await Promise.resolve();
      await Promise.resolve();
    });

    // The deferred second return must run automatically after release and upgrade to Pro.
    await waitFor(() =>
      expect(screen.getByTestId("subscription-tier").textContent).toBe("pro"),
    );
    expect(entitlementCalls()).toBe(baselineCalls + 2);
  });

  it("defers a desktop-return refresh until a recorded Retry-After deadline expires", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(1_700_000_000_000));

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const baselineCalls = entitlementCalls();
    expect(baselineCalls).toBeGreaterThanOrEqual(1);

    // First desktop-return refresh hits a 429 with a 12s Retry-After window.
    entitlementHandlers.push(() => ({
      ok: false,
      status: 429,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "retry-after" ? "12" : null,
      },
      json: async () => ({ error: "rate_limited" }),
    }));
    entitlementHandlers.push(() => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        subscription: "pro",
        entitlements: ["pro-monthly-plan"],
        organizationId: "org_afterretry",
      }),
    }));

    act(() => {
      window.dispatchEvent(
        new Event(DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT),
      );
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(baselineCalls + 1);

    // Advance past the 5s focus throttle, still inside the 12s Retry-After window.
    act(() => {
      jest.advanceTimersByTime(6_000);
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Must not ask /api/entitlements before the recorded Retry-After deadline.
    expect(entitlementCalls()).toBe(baselineCalls + 1);

    // Still inside the 12s window (11s elapsed).
    act(() => {
      jest.advanceTimersByTime(5_000);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(baselineCalls + 1);

    // Reach the 12s Retry-After deadline: the deferred desktop return now runs once.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("subscription-tier").textContent).toBe("pro");
    expect(entitlementCalls()).toBe(baselineCalls + 2);
  });
});
