import { act, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { useAccessToken, useAuth } from "@workos-inc/authkit-nextjs/components";
import { GlobalStateProvider, useGlobalState } from "../GlobalState";
import { DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT } from "@/app/hooks/useTauri";

function TierReadout() {
  const { subscription, chatModeAccessResolved } = useGlobalState();
  return (
    <>
      <div data-testid="subscription-tier">{subscription}</div>
      <div data-testid="access-resolved">{String(chatModeAccessResolved)}</div>
    </>
  );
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

  const advance = async (ms: number) => {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  };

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
        ok: false,
        status: 404,
        headers: { get: () => null },
        json: async () => ({}),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.mocked(useAccessToken).mockReturnValue({
      getAccessToken: jest.fn().mockResolvedValue("mock-access-token"),
      accessToken: "mock-access-token",
      refresh: jest.fn().mockResolvedValue("mock-access-token"),
    } as unknown as ReturnType<typeof useAccessToken>);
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

    await waitFor(() => expect(entitlementCalls()).toBe(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("subscription-tier").textContent).toBe("free");

    // Ordinary focus before any Desktop checkout does not re-fetch entitlements.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(1);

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
    expect(entitlementCalls()).toBe(2);

    // Advance beyond the 5s focus throttle so this proves polling stopped
    // because the subscription changed rather than temporary throttling.
    now += 6_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(entitlementCalls()).toBe(2);
  });

  it("processes a second desktop return arriving during an active refresh after the first settles", async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await waitFor(() => expect(entitlementCalls()).toBe(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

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
    await waitFor(() => expect(entitlementCalls()).toBe(2));

    // Second focus arrives past the 5s throttle while the first refresh is still running.
    now += 6_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    // Must not issue a concurrent request while the first is still active.
    expect(entitlementCalls()).toBe(2);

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
    expect(entitlementCalls()).toBe(3);
  });

  it("defers a desktop-return refresh until a recorded Retry-After deadline expires", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(1_700_000_000_000));

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await advance(0);
    expect(entitlementCalls()).toBe(1);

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
    await advance(0);
    expect(entitlementCalls()).toBe(2);

    // Advance past the 5s focus throttle, still inside the 12s Retry-After window.
    await advance(6_000);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await advance(0);
    // Must not ask /api/entitlements before the recorded Retry-After deadline.
    expect(entitlementCalls()).toBe(2);

    // Still inside the 12s window (11s elapsed).
    await advance(5_000);
    expect(entitlementCalls()).toBe(2);

    // Reach the 12s Retry-After deadline: the deferred desktop return now runs once.
    await advance(1_000);
    expect(screen.getByTestId("subscription-tier").textContent).toBe("pro");
    expect(entitlementCalls()).toBe(3);
  });

  it("restarts a suppressed automatic retry after a transiently failing desktop refresh releases", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(1_700_000_000_000));
    jest.mocked(useAuth).mockReturnValue({
      user: { id: "user-desktop-unresolved" },
      entitlements: undefined,
      loading: false,
      isAuthenticated: true,
      signIn: jest.fn(),
      signOut: jest.fn(),
      organizationId: undefined,
      refreshAuth: jest.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof useAuth>);

    const transient503 = () => ({
      ok: false,
      status: 503,
      headers: { get: () => null },
      json: async () => ({ error: "unavailable" }),
    });
    let resolveDesktopRefresh: ((value: unknown) => void) | null = null;
    // Call 1 (initial automatic check): transient 503 -> schedules 1s retry.
    entitlementHandlers.push(transient503);
    // Call 2 (desktop-return refresh): stays in flight while the 1s retry fires.
    entitlementHandlers.push(
      () =>
        new Promise((resolve) => {
          resolveDesktopRefresh = resolve;
        }),
    );
    // Call 3 (restarted automatic recovery after recorded deadline): resolves Pro.
    entitlementHandlers.push(() => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        subscription: "pro",
        entitlements: ["pro-monthly-plan"],
        organizationId: "org_recovered",
      }),
    }));

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await advance(0);
    expect(entitlementCalls()).toBe(1);
    expect(screen.getByTestId("access-resolved").textContent).toBe("false");

    // Start a desktop-return refresh before the 1s automatic retry fires.
    await advance(500);
    act(() => {
      window.dispatchEvent(
        new Event(DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT),
      );
      window.dispatchEvent(new Event("focus"));
    });
    await advance(0);
    expect(entitlementCalls()).toBe(2);

    // Fire the 1s automatic retry while the desktop refresh is still active:
    // it must be suppressed rather than issuing a concurrent call.
    await advance(500);
    expect(entitlementCalls()).toBe(2);

    // Fail the desktop refresh transiently with Retry-After: 5s.
    await act(async () => {
      resolveDesktopRefresh?.({
        ok: false,
        status: 503,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "retry-after" ? "5" : null,
        },
        json: async () => ({ error: "unavailable" }),
      });
      await jest.advanceTimersByTimeAsync(0);
    });
    // Must respect the recorded deadline rather than calling early on release.
    expect(entitlementCalls()).toBe(2);

    // Advance just short of the 5s deadline: still waiting.
    await advance(4_999);
    expect(entitlementCalls()).toBe(2);

    // Reaching the deadline restarts automatic recovery and resolves access.
    await advance(1);
    expect(entitlementCalls()).toBe(3);
    expect(screen.getByTestId("subscription-tier").textContent).toBe("pro");
    expect(screen.getByTestId("access-resolved").textContent).toBe("true");
  });

  it("ignores a stale automatic check response that arrives after a Desktop checkout commits Pro", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(1_700_000_000_000));

    let resolveAutomaticRecheck: ((value: unknown) => void) | null = null;
    let resolveDesktopRefresh: ((value: unknown) => void) | null = null;
    // Call 1 (mount): provisional Free answer with a 5s recheck.
    entitlementHandlers.push(() => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        subscription: "free",
        entitlements: [],
        recheckAfterMs: 5_000,
      }),
    }));
    // Call 2 (automatic provisional recheck at t=5s): stays in flight while Desktop returns.
    entitlementHandlers.push(
      () =>
        new Promise((resolve) => {
          resolveAutomaticRecheck = resolve;
        }),
    );
    // Call 3 (Desktop-return checkout refresh): resolves Pro before Call 2 settles.
    entitlementHandlers.push(
      () =>
        new Promise((resolve) => {
          resolveDesktopRefresh = resolve;
        }),
    );

    render(
      <GlobalStateProvider>
        <TierReadout />
      </GlobalStateProvider>,
    );

    await advance(0);
    expect(entitlementCalls()).toBe(1);
    expect(screen.getByTestId("subscription-tier").textContent).toBe("free");

    // Trigger the automatic provisional recheck at t=5s (stays in flight).
    await advance(5_000);
    expect(entitlementCalls()).toBe(2);

    // Desktop checkout returns while the earlier automatic recheck is still in flight.
    act(() => {
      window.dispatchEvent(
        new Event(DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT),
      );
      window.dispatchEvent(new Event("focus"));
    });
    await advance(0);
    expect(entitlementCalls()).toBe(3);

    // Desktop commits Pro first, and the earlier automatic Free response resolves
    // in the same turn before React can run effect cleanup.
    await act(async () => {
      resolveDesktopRefresh?.({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          subscription: "pro",
          entitlements: ["pro-monthly-plan"],
          organizationId: "org_desktopwins",
        }),
      });
      // Let Desktop's fetch, json(), handOffEntitlementSession(), and commitEntitlementAnswer() complete.
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      resolveAutomaticRecheck?.(defaultEntitlementResponse());
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("subscription-tier").textContent).toBe("pro");
  });
});
