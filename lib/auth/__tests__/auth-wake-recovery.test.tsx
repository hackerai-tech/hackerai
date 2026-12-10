import { act, render, screen } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { useAuthFromAuthKit, type AuthKitDeps } from "../use-auth-from-authkit";
import { CrossTabMutex } from "../cross-tab-mutex";
import {
  readClosedConvexAuthTokenDecision,
  readConvexAuthProviderState,
  readConvexAuthTokenDecision,
} from "../convex-auth-diagnostics";

function tokenDecision() {
  const { attempt: _attempt, ...fields } = readClosedConvexAuthTokenDecision(
    readConvexAuthTokenDecision,
  );
  return fields;
}

// Bypass the repository's convex/react mock: the regression is specifically
// about the real provider's effects after its backend reports auth failure.
const { ConvexProviderWithAuth, useConvexAuth } = jest.requireActual<
  typeof import("convex/react")
>("../../../node_modules/convex/dist/cjs/react/ConvexAuthState.js");

type FetchToken = ReturnType<typeof useAuthFromAuthKit>["fetchAccessToken"];

describe("auth recovery through ConvexProviderWithAuth", () => {
  const signedInUser = { id: "user-1" };
  let user: typeof signedInUser | null;
  let token: string | undefined;
  let offline: boolean;
  let ended: boolean;
  let fetchToken: FetchToken;
  let reportAuth: (authenticated: boolean) => void;
  let getAccessToken: jest.Mock;
  let refreshAuth: jest.Mock;
  let deps: AuthKitDeps;
  let client: ComponentProps<typeof ConvexProviderWithAuth>["client"];
  let observations: Array<{ isLoading: boolean; isAuthenticated: boolean }>;
  let renderApp: () => React.ReactNode;

  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
    user = signedInUser;
    token = "old-token";
    offline = false;
    ended = false;
    observations = [];
    getAccessToken = jest.fn(async () => {
      if (offline) throw new Error("Network request timed out");
      return ended ? undefined : token;
    });
    refreshAuth = jest.fn(async () => {
      if (offline) return { error: "Network request timed out" };
      if (ended) user = null;
    });
    deps = {
      // The refresh lifecycle tests use opaque token labels.
      matchesToken: () => true,
      useAuth: (() => ({
        user,
        loading: false,
        sessionId: user ? "session-1" : undefined,
        refreshAuth,
      })) as AuthKitDeps["useAuth"],
      useAccessToken: (() => ({
        accessToken: token,
        getAccessToken,
        refresh: getAccessToken,
      })) as AuthKitDeps["useAccessToken"],
      mutex: new CrossTabMutex(),
      isCrossTabEnabled: () => false,
    };
    client = {
      setAuth: jest.fn((fetch, onChange) => {
        fetchToken = fetch;
        reportAuth = onChange;
        void fetch({ forceRefreshToken: false }).then((value) => {
          onChange(Boolean(value && !offline && !ended));
        });
      }),
      clearAuth: jest.fn(),
    };
    function useTestAuth() {
      return useAuthFromAuthKit(deps);
    }
    function Shell() {
      const [draft, setDraft] = useState("unsent draft");
      return (
        <aside>
          Chat sidebar
          <input
            aria-label="Draft"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </aside>
      );
    }
    function Page() {
      const auth = useConvexAuth();
      observations.push(auth);
      // The same returning-user condition used by both chat routes/layout.
      return auth.isAuthenticated || auth.isLoading ? (
        <Shell />
      ) : (
        <div>Signed out</div>
      );
    }
    renderApp = () => (
      <ConvexProviderWithAuth client={client} useAuth={useTestAuth}>
        <Page />
      </ConvexProviderWithAuth>
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function loseConnection() {
    offline = true;
    await act(async () => {
      await fetchToken({ forceRefreshToken: true });
      reportAuth(false);
    });
  }

  it.each([false, true])(
    "keeps the shell mounted and reauthenticates without interaction (cross-tab=%s)",
    async (crossTabEnabled) => {
      deps.isCrossTabEnabled = () => crossTabEnabled;
      const view = await act(async () => render(renderApp()));
      const draft = screen.getByLabelText("Draft");
      expect(observations.at(-1)?.isAuthenticated).toBe(true);
      await loseConnection();
      expect(observations.at(-1)?.isLoading).toBe(true);
      expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Draft")).toBe(draft);

      offline = false;
      token = "fresh-token";
      // AuthKit updates its token store with the same user and stable callbacks.
      await act(async () => view.rerender(renderApp()));
      expect(observations.at(-1)?.isAuthenticated).toBe(true);
      expect(screen.getByLabelText("Draft")).toBe(draft);
      expect(
        observations.some(
          (state) => !state.isLoading && !state.isAuthenticated,
        ),
      ).toBe(false);

      const calls = (client.setAuth as jest.Mock).mock.calls.length;
      token = "routine-rotation";
      await act(async () => view.rerender(renderApp()));
      expect(client.setAuth).toHaveBeenCalledTimes(calls);
    },
  );

  it("retries after cooldown even when the token store has not emitted a change", async () => {
    await act(async () => render(renderApp()));
    await loseConnection();
    const attempts = getAccessToken.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("pageshow"));
      await jest.advanceTimersByTimeAsync(9_999);
    });
    expect(getAccessToken).toHaveBeenCalledTimes(attempts);
    offline = false;
    token = "fresh-token";
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(observations.at(-1)?.isAuthenticated).toBe(true);
  });

  it("does not retry or poll with timers while offline and resumes on the online event", async () => {
    await act(async () => render(renderApp()));
    await loseConnection();
    const online = jest
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(false);
    const attempts = getAccessToken.mock.calls.length;
    await act(async () => jest.advanceTimersByTimeAsync(30_000));
    expect(getAccessToken).toHaveBeenCalledTimes(attempts);
    // No 10s polling timer stays armed while strictly offline.
    expect(jest.getTimerCount()).toBe(0);
    online.mockReturnValue(true);
    offline = false;
    token = "fresh-token";
    await act(async () => window.dispatchEvent(new Event("online")));
    expect(observations.at(-1)?.isAuthenticated).toBe(true);
  });

  it("reconciles a genuinely ended session instead of keeping the shell forever", async () => {
    const view = await act(async () => render(renderApp()));
    await loseConnection();
    offline = false;
    ended = true;
    token = undefined;
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    await act(async () => view.rerender(renderApp()));
    expect(refreshAuth).toHaveBeenCalled();
    expect(screen.getByText("Signed out")).toBeInTheDocument();
    expect(observations.at(-1)).toMatchObject({
      isAuthenticated: false,
      isLoading: false,
    });
  });

  it("stops recovery requests when unmounted", async () => {
    const view = await act(async () => render(renderApp()));
    await loseConnection();
    view.unmount();
    const attempts = getAccessToken.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(getAccessToken).toHaveBeenCalledTimes(attempts);
  });

  it("waits without polling timers while hidden on web and recovers when the tab becomes visible", async () => {
    await act(async () => render(renderApp()));
    await loseConnection();
    const visibility = jest
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    const attempts = getAccessToken.mock.calls.length;
    await act(async () => jest.advanceTimersByTimeAsync(30_000));
    expect(getAccessToken).toHaveBeenCalledTimes(attempts);
    expect(jest.getTimerCount()).toBe(0);
    visibility.mockReturnValue("visible");
    offline = false;
    token = "fresh-token";
    await act(async () =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    expect(observations.at(-1)?.isAuthenticated).toBe(true);
  });

  it("recovers while hidden on Desktop with bounded exponential backoff (10s -> 20s -> 40s -> 60s)", async () => {
    const originalTauri = window.__TAURI_INTERNALS__;
    window.__TAURI_INTERNALS__ = {};
    const visibility = jest
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    const view = await act(async () => render(renderApp()));
    try {
      await loseConnection();
      const baseAttempts = getAccessToken.mock.calls.length;

      // Initial cooldown (10s) fires even while hidden on Desktop.
      await act(async () => jest.advanceTimersByTimeAsync(9_999));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 1);

      // Backoff step 0: 10s
      await act(async () => jest.advanceTimersByTimeAsync(9_999));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 1);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 2);

      // Backoff step 1: 20s
      await act(async () => jest.advanceTimersByTimeAsync(19_999));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 2);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 3);

      // Backoff step 2: 40s
      await act(async () => jest.advanceTimersByTimeAsync(39_999));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 3);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 4);

      // Backoff step 3 (capped): 60s
      await act(async () => jest.advanceTimersByTimeAsync(59_999));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 4);
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 5);

      // Still capped at 60s on subsequent hidden failure; recovers when online returns.
      await act(async () => jest.advanceTimersByTimeAsync(59_999));
      expect(getAccessToken).toHaveBeenCalledTimes(baseAttempts + 5);
      offline = false;
      token = "fresh-hidden-desktop-token";
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(observations.at(-1)?.isAuthenticated).toBe(true);
    } finally {
      view.unmount();
      visibility.mockRestore();
      window.__TAURI_INTERNALS__ = originalTauri;
    }
  });

  it("deduplicates wake events and ignores recovery completed after sign-out", async () => {
    const view = await act(async () => render(renderApp()));
    await loseConnection();
    let resolveRecovery!: (token: string) => void;
    getAccessToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveRecovery = resolve;
        }),
    );
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    const attempts = getAccessToken.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(getAccessToken).toHaveBeenCalledTimes(attempts);
    user = null;
    token = undefined;
    await act(async () => view.rerender(renderApp()));
    await act(async () => resolveRecovery("late-token"));
    expect(screen.getByText("Signed out")).toBeInTheDocument();
    expect(observations.at(-1)).toMatchObject({
      isLoading: false,
      isAuthenticated: false,
    });
  });

  it("keeps retrying transient session-check failures with a cooldown", async () => {
    await act(async () => render(renderApp()));
    await loseConnection();
    getAccessToken.mockResolvedValue(undefined);
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    expect(refreshAuth).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    expect(refreshAuth).toHaveBeenCalledTimes(2);
    offline = false;
    token = "fresh-token";
    getAccessToken.mockResolvedValue(token);
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    expect(observations.at(-1)?.isAuthenticated).toBe(true);
  });

  it("does not clear a new account's token when an old session check finishes", async () => {
    const view = await act(async () => render(renderApp()));
    let finishSessionCheck!: () => void;
    refreshAuth.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSessionCheck = resolve;
        }),
    );
    getAccessToken.mockResolvedValueOnce(undefined);
    const oldFetch = fetchToken;
    let oldRequest!: ReturnType<FetchToken>;
    await act(async () => {
      oldRequest = oldFetch();
    });
    user = { id: "user-2" };
    token = "new-account-token";
    await act(async () => view.rerender(renderApp()));
    await act(async () => {
      finishSessionCheck();
      await oldRequest;
    });
    offline = true;
    let fallback: string | null = null;
    await act(async () => {
      fallback = await fetchToken({ forceRefreshToken: true });
    });
    expect(fallback).toBe("new-account-token");
  });

  it("keeps recovering when the session is valid but the token is still missing", async () => {
    const view = await act(async () => render(renderApp()));
    await loseConnection();
    offline = false;
    getAccessToken.mockResolvedValue(undefined);
    // refreshAuth succeeds but preserves the same user. This does not prove
    // that the independent token store has recovered yet.
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    expect(refreshAuth).toHaveBeenCalled();
    expect(observations.at(-1)?.isLoading).toBe(true);
    expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
    token = "eventually-recovered-token";
    getAccessToken.mockResolvedValue(token);
    await act(async () => view.rerender(renderApp()));
    expect(observations.at(-1)?.isAuthenticated).toBe(true);
  });

  it("never authenticates Convex with a previous account's stored token", async () => {
    delete deps.matchesToken;
    // Synthetic, unsigned tokens: only their claims are read on the client.
    const base64url = (value: object) =>
      btoa(JSON.stringify(value))
        .replace(/=+$/, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
    const jwt = (claims: object) =>
      `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url(claims)}.sig`;
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const previousAccount = jwt({ sub: "user-0", sid: "session-0", exp });
    const currentAccount = jwt({ sub: "user-1", sid: "session-1", exp });
    // AuthKit's store still holds the previous sign-in's token; its
    // session check then loads the current session's token.
    token = previousAccount;
    refreshAuth.mockImplementation(async () => {
      token = currentAccount;
    });
    const returned: Array<string | null> = [];
    client.setAuth = jest.fn((fetch, onChange) => {
      fetchToken = fetch;
      reportAuth = onChange;
      void fetch({ forceRefreshToken: false }).then((value) => {
        returned.push(value);
        onChange(Boolean(value));
      });
    });

    // Refused first; recovery's session check then loads this session's
    // token and Convex re-registers with it.
    await act(async () => render(renderApp()));
    await act(async () => jest.advanceTimersByTimeAsync(10_000));
    expect(returned[0]).toBeNull();
    expect(refreshAuth).toHaveBeenCalledWith();
    expect(observations.at(-1)?.isAuthenticated).toBe(true);
    expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
    expect(returned).not.toContain(previousAccount);
    expect(returned.at(-1)).toBe(currentAccount);
    expect(
      observations.some((state) => !state.isLoading && !state.isAuthenticated),
    ).toBe(false);
  });

  describe("committed provider state behind Convex loading", () => {
    it("attributes recovery loading to token recovery, then readiness", async () => {
      const view = await act(async () => render(renderApp()));
      expect(observations.at(-1)?.isAuthenticated).toBe(true);
      expect(readConvexAuthProviderState()).toBe("ready");

      await loseConnection();
      expect(observations.at(-1)?.isLoading).toBe(true);
      expect(readConvexAuthProviderState()).toBe("token_recovery");

      offline = false;
      token = "fresh-token";
      await act(async () => view.rerender(renderApp()));
      expect(observations.at(-1)?.isAuthenticated).toBe(true);
      expect(readConvexAuthProviderState()).toBe("ready");

      view.unmount();
      expect(readConvexAuthProviderState()).toBe("unavailable");
    });

    it("attributes initial loading to AuthKit", async () => {
      const useAuth = deps.useAuth;
      deps.useAuth = (() => ({
        ...useAuth(),
        loading: true,
      })) as AuthKitDeps["useAuth"];
      const view = await act(async () => render(renderApp()));
      expect(observations.at(-1)?.isLoading).toBe(true);
      expect(readConvexAuthProviderState()).toBe("authkit_loading");
      view.unmount();
    });

    it("records the token decisions behind recovery loading", async () => {
      const view = await act(async () => render(renderApp()));
      expect(tokenDecision()).toMatchObject({
        mode: "ordinary",
        outcome: "token",
        context: "same",
      });

      await loseConnection();
      expect(readConvexAuthProviderState()).toBe("token_recovery");
      // The forced refresh failed; the provider's re-registration during
      // recovery loading may fetch again, and that offline fetch fails too.
      expect(tokenDecision()).toMatchObject({
        outcome: "exception_fallback",
        context: "same",
      });

      offline = false;
      token = "fresh-token";
      await act(async () => jest.advanceTimersByTimeAsync(10_000));
      expect(observations.at(-1)?.isAuthenticated).toBe(true);
      // Convex re-registers auth after recovery; any later ordinary fetch is
      // the latest decision, and recovery itself must have succeeded first.
      expect(tokenDecision()).toMatchObject({
        outcome: "token",
        context: "same",
      });
      expect(JSON.stringify(readConvexAuthTokenDecision())).not.toContain(
        "fresh-token",
      );
      view.unmount();
      expect(readConvexAuthTokenDecision()).toBeUndefined();
    });

    it("reports a recovery result discarded after sign-out as superseded", async () => {
      const view = await act(async () => render(renderApp()));
      await loseConnection();
      let resolveRecovery!: (token: string) => void;
      getAccessToken.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            resolveRecovery = resolve;
          }),
      );
      await act(async () => jest.advanceTimersByTimeAsync(10_000));
      expect(tokenDecision()).toMatchObject({
        mode: "recovery",
        outcome: "pending",
        context: "same",
      });

      user = null;
      token = undefined;
      await act(async () => view.rerender(renderApp()));
      await act(async () => resolveRecovery("late-token"));
      expect(screen.getByText("Signed out")).toBeInTheDocument();
      expect(tokenDecision()).toMatchObject({
        mode: "recovery",
        outcome: "context_superseded",
        result: "no_result",
        context: "superseded",
      });
      view.unmount();
    });

    async function enterPendingRecovery() {
      const view = await act(async () => render(renderApp()));
      await loseConnection();
      let rejectRecovery!: (error: Error) => void;
      getAccessToken.mockImplementation(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectRecovery = reject;
          }),
      );
      await act(async () => jest.advanceTimersByTimeAsync(10_000));
      expect(tokenDecision()).toMatchObject({
        mode: "recovery",
        outcome: "pending",
        context: "same",
      });
      return { view, reject: (error: Error) => rejectRecovery(error) };
    }

    it("reports a recovery failure after sign-out as superseded without retrying", async () => {
      const { view, reject } = await enterPendingRecovery();
      user = null;
      token = undefined;
      await act(async () => view.rerender(renderApp()));
      const attempts = getAccessToken.mock.calls.length;
      const sessionChecks = refreshAuth.mock.calls.length;

      await act(async () => reject(new Error("Network request timed out")));
      expect(tokenDecision()).toMatchObject({
        mode: "recovery",
        outcome: "context_superseded",
        result: "no_result",
        context: "superseded",
      });
      await act(async () => jest.advanceTimersByTimeAsync(30_000));
      expect(getAccessToken).toHaveBeenCalledTimes(attempts);
      expect(refreshAuth).toHaveBeenCalledTimes(sessionChecks);
      expect(screen.getByText("Signed out")).toBeInTheDocument();
      expect(observations.at(-1)).toMatchObject({
        isLoading: false,
        isAuthenticated: false,
      });
      view.unmount();
    });

    it("keeps an active recovery failure as an exception and still retries", async () => {
      const { view, reject } = await enterPendingRecovery();
      const attempts = getAccessToken.mock.calls.length;

      await act(async () => reject(new Error("Network request timed out")));
      expect(tokenDecision()).toMatchObject({
        mode: "recovery",
        outcome: "exception_fallback",
        result: "no_result",
        context: "same",
      });
      expect(observations.at(-1)?.isLoading).toBe(true);
      expect(screen.queryByText("Signed out")).not.toBeInTheDocument();

      await act(async () => jest.advanceTimersByTimeAsync(10_000));
      expect(getAccessToken).toHaveBeenCalledTimes(attempts + 1);
      view.unmount();
    });

    it("reports provider readiness while Convex confirmation is pending", async () => {
      // The backend has not confirmed the token yet; neither provider boolean
      // holds Convex in loading.
      client.setAuth = jest.fn((fetch) => {
        fetchToken = fetch;
      });
      const view = await act(async () => render(renderApp()));
      expect(observations.at(-1)?.isLoading).toBe(true);
      expect(readConvexAuthProviderState()).toBe("ready");
      view.unmount();
    });
  });
});
