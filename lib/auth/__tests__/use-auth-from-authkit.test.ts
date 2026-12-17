import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import { Component, createElement, type ReactNode } from "react";
import { renderHook, act, render } from "@testing-library/react";
import { useAuthFromAuthKit, AuthKitDeps } from "../use-auth-from-authkit";
import { CrossTabMutex } from "../cross-tab-mutex";
import * as sharedToken from "../shared-token";
import {
  readClosedConvexAuthTokenDecision,
  readConvexAuthProviderState,
  readConvexAuthRecoveryStep,
  readConvexAuthTokenDecision,
} from "../convex-auth-diagnostics";

// The closed fields the Desktop bridge may report for the committed provider.
function tokenDecision() {
  const { attempt: _attempt, ...fields } = readClosedConvexAuthTokenDecision(
    readConvexAuthTokenDecision,
  );
  return fields;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useAuthFromAuthKit", () => {
  let mockStorage: Record<string, string>;
  let mockGetAccessToken: jest.Mock<() => Promise<string | undefined>>;
  let mockRefresh: jest.Mock<() => Promise<string | undefined>>;
  let mockRefreshAuth: jest.Mock<
    (options?: { organizationId?: string }) => Promise<void | { error: string }>
  >;
  let mockMutex: CrossTabMutex;
  let mockDeps: AuthKitDeps;

  beforeEach(() => {
    mockStorage = {};
    jest.spyOn(Storage.prototype, "getItem").mockImplementation((key) => {
      return mockStorage[key] ?? null;
    });
    jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation((key, value) => {
        mockStorage[key] = value;
      });
    jest.spyOn(Storage.prototype, "removeItem").mockImplementation((key) => {
      delete mockStorage[key];
    });

    mockGetAccessToken = jest.fn<() => Promise<string | undefined>>();
    mockRefresh = jest.fn<() => Promise<string | undefined>>();
    mockRefreshAuth =
      jest.fn<
        (options?: {
          organizationId?: string;
        }) => Promise<void | { error: string }>
      >();
    mockRefreshAuth.mockResolvedValue(undefined);
    mockMutex = new CrossTabMutex({
      lockKey: "test-token-refresh",
      lockTimeoutMs: 15000,
    });

    mockDeps = {
      // The refresh lifecycle tests use opaque token labels.
      matchesToken: () => true,
      useAuth: () => ({
        user: { id: "user-123" },
        loading: false,
        organizationId: "org-456",
        refreshAuth: mockRefreshAuth,
      }),
      useAccessToken: () => ({
        getAccessToken: mockGetAccessToken,
        accessToken: "current-token",
        refresh: mockRefresh,
      }),
      mutex: mockMutex,
      isCrossTabEnabled: () => true, // Enable feature flag by default in tests
    };

    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe("basic auth state", () => {
    it("should return isAuthenticated true when user exists", () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        organizationId: "org-456",
        refreshAuth: mockRefreshAuth,
      });

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(result.current.isAuthenticated).toBe(true);
    });

    it("should return isAuthenticated false when no user", () => {
      mockDeps.useAuth = () => ({
        user: null,
        loading: false,
        organizationId: undefined,
        refreshAuth: mockRefreshAuth,
      });

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(result.current.isAuthenticated).toBe(false);
    });

    it("should return isLoading from useAuth", () => {
      mockDeps.useAuth = () => ({
        user: null,
        loading: true,
        organizationId: undefined,
        refreshAuth: mockRefreshAuth,
      });

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(result.current.isLoading).toBe(true);
    });
  });

  describe("committed provider state diagnostics", () => {
    let auth: { user: { id: string } | null; loading: boolean };

    beforeEach(() => {
      auth = { user: { id: "user-123" }, loading: false };
      mockDeps.useAuth = () => ({
        user: auth.user,
        loading: auth.loading,
        sessionId: auth.user ? `session-${auth.user.id}` : undefined,
        refreshAuth: mockRefreshAuth,
      });
    });

    async function enterTokenRecovery(
      result: { current: ReturnType<typeof useAuthFromAuthKit> },
      rerender: () => void,
    ) {
      mockGetAccessToken.mockRejectedValueOnce(new Error("Network error"));
      await act(async () => {
        await result.current.fetchAccessToken();
      });
      rerender();
    }

    it("reports AuthKit loading, readiness and owner absence as committed", () => {
      auth.loading = true;
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      expect(view.result.current.isLoading).toBe(true);
      expect(readConvexAuthProviderState()).toBe("authkit_loading");

      auth.loading = false;
      view.rerender();
      expect(view.result.current.isLoading).toBe(false);
      expect(readConvexAuthProviderState()).toBe("ready");

      auth = { user: null, loading: true };
      view.rerender();
      expect(readConvexAuthProviderState()).toBe("owner_absent");

      view.unmount();
      expect(readConvexAuthProviderState()).toBe("unavailable");
    });

    it("attributes recovery loading to token recovery rather than AuthKit", async () => {
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        expect(readConvexAuthProviderState()).toBe("ready");
        await enterTokenRecovery(view.result, view.rerender);
        // Convex sees the same loading flag either way; provenance differs.
        expect(view.result.current.isLoading).toBe(true);
        expect(readConvexAuthProviderState()).toBe("token_recovery");

        auth.loading = true;
        view.rerender();
        expect(readConvexAuthProviderState()).toBe(
          "authkit_loading_and_token_recovery",
        );

        auth.loading = false;
        view.rerender();
        expect(readConvexAuthProviderState()).toBe("token_recovery");

        mockGetAccessToken.mockResolvedValue("fresh-token");
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10_000);
        });
        expect(view.result.current.isLoading).toBe(false);
        expect(readConvexAuthProviderState()).toBe("ready");
      } finally {
        view.unmount();
      }
    });

    it("does not carry recovery provenance into a new account context", async () => {
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        await enterTokenRecovery(view.result, view.rerender);
        expect(readConvexAuthProviderState()).toBe("token_recovery");

        auth = { user: { id: "user-456" }, loading: false };
        view.rerender();
        expect(view.result.current.isLoading).toBe(false);
        expect(readConvexAuthProviderState()).toBe("ready");
      } finally {
        view.unmount();
      }
    });

    it("does not let an older provider's cleanup clear a newer provider", () => {
      const older = renderHook(() => useAuthFromAuthKit(mockDeps));
      auth.loading = true;
      const newer = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        expect(readConvexAuthProviderState()).toBe("authkit_loading");
        older.unmount();
        expect(readConvexAuthProviderState()).toBe("authkit_loading");
      } finally {
        newer.unmount();
        older.unmount();
      }
      expect(readConvexAuthProviderState()).toBe("unavailable");
    });

    it("does not publish an abandoned render", () => {
      class Boundary extends Component<
        { children: ReactNode },
        { failed: boolean }
      > {
        state = { failed: false };
        static getDerivedStateFromError() {
          return { failed: true };
        }
        render() {
          return this.state.failed ? null : this.props.children;
        }
      }
      function Abandoned(): ReactNode {
        useAuthFromAuthKit({
          ...mockDeps,
          useAuth: () => ({
            user: { id: "user-123" },
            loading: true,
            refreshAuth: mockRefreshAuth,
          }),
        });
        throw new Error("render abandoned");
      }
      const error = jest.spyOn(console, "error").mockImplementation(() => {});
      const committed = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        const abandoned = render(
          createElement(Boundary, null, createElement(Abandoned)),
        );
        expect(readConvexAuthProviderState()).toBe("ready");
        abandoned.unmount();
        expect(readConvexAuthProviderState()).toBe("ready");
      } finally {
        committed.unmount();
        error.mockRestore();
      }
    });
  });

  describe("token decision diagnostics", () => {
    let auth: { user: { id: string } | null };

    beforeEach(() => {
      auth = { user: { id: "user-123" } };
      mockDeps.isCrossTabEnabled = () => false;
      mockDeps.useAuth = () => ({
        user: auth.user,
        loading: false,
        sessionId: auth.user ? `session-${auth.user.id}` : undefined,
        refreshAuth: mockRefreshAuth,
      });
    });

    function withoutCachedToken() {
      mockDeps.useAccessToken = () => ({
        getAccessToken: mockGetAccessToken,
        accessToken: undefined,
        refresh: mockRefresh,
      });
    }

    it("records a pending then returned token without retaining it", async () => {
      const getter = deferred<string | undefined>();
      mockGetAccessToken.mockReturnValueOnce(getter.promise);
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        expect(readConvexAuthTokenDecision()).toBeUndefined();
        const pending = view.result.current.fetchAccessToken();
        expect(tokenDecision()).toEqual({
          mode: "ordinary",
          outcome: "pending",
          result: "pending",
          age: "lt_1s",
          context: "same",
        });

        getter.resolve("private-canary-token");
        expect(await pending).toBe("private-canary-token");
        expect(mockGetAccessToken).toHaveBeenCalledTimes(1);
        expect(tokenDecision()).toEqual({
          mode: "ordinary",
          outcome: "token",
          result: "token",
          age: "lt_1s",
          context: "same",
        });
        expect(JSON.stringify(readConvexAuthTokenDecision())).not.toContain(
          "canary",
        );
      } finally {
        view.unmount();
      }
    });

    it.each([
      [
        "a missing token after a failed session check",
        () => {
          mockGetAccessToken.mockResolvedValue(undefined);
          mockRefreshAuth.mockResolvedValue({ error: "Network error" });
        },
        "current-token",
        "cached_fallback",
        "token",
      ],
      [
        "a missing token after a failed session check without a cached token",
        () => {
          withoutCachedToken();
          mockGetAccessToken.mockResolvedValue(undefined);
          mockRefreshAuth.mockResolvedValue({ error: "Network error" });
        },
        null,
        "cached_fallback",
        "null",
      ],
      [
        "a missing token after an ended session",
        () => mockGetAccessToken.mockResolvedValue(undefined),
        null,
        "null",
        "null",
      ],
      [
        "a provider exception",
        () => mockGetAccessToken.mockRejectedValue(new Error("private-error")),
        "current-token",
        "exception_fallback",
        "token",
      ],
      [
        "a provider exception without a cached token",
        () => {
          withoutCachedToken();
          mockGetAccessToken.mockRejectedValue(new Error("private-error"));
        },
        null,
        "exception_fallback",
        "null",
      ],
    ] as const)(
      "records %s without changing the returned value",
      async (_label, arrange, returned, outcome, result) => {
        arrange();
        const view = renderHook(() => useAuthFromAuthKit(mockDeps));
        try {
          expect(await view.result.current.fetchAccessToken()).toBe(returned);
          expect(mockGetAccessToken).toHaveBeenCalledTimes(1);
          expect(tokenDecision()).toMatchObject({
            mode: "ordinary",
            outcome,
            result,
          });
          expect(JSON.stringify(readConvexAuthTokenDecision())).not.toMatch(
            /current-token|private-error/,
          );
        } finally {
          view.unmount();
        }
      },
    );

    it("records forced refresh and its cooldown fallback", async () => {
      mockRefresh
        .mockResolvedValueOnce("refreshed-token")
        .mockRejectedValueOnce(new Error("rate limited"));
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        const force = () =>
          view.result.current.fetchAccessToken({ forceRefreshToken: true });
        expect(await force()).toBe("refreshed-token");
        expect(tokenDecision()).toMatchObject({
          mode: "forced_refresh",
          outcome: "token",
          result: "token",
        });
        expect(await force()).toBe("refreshed-token");
        expect(tokenDecision()).toMatchObject({
          mode: "forced_refresh",
          outcome: "exception_fallback",
          result: "token",
        });

        // The cooldown still skips the provider and returns the cached token.
        expect(await force()).toBe("refreshed-token");
        expect(mockRefresh).toHaveBeenCalledTimes(2);
        expect(tokenDecision()).toMatchObject({
          mode: "forced_refresh",
          outcome: "cooldown_fallback",
          result: "token",
        });
      } finally {
        view.unmount();
      }
    });

    it("records a cooldown fallback that returns null without a cached token", async () => {
      withoutCachedToken();
      mockRefresh.mockRejectedValueOnce(new Error("rate limited"));
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        const force = () =>
          view.result.current.fetchAccessToken({ forceRefreshToken: true });
        expect(await force()).toBeNull();
        expect(tokenDecision()).toMatchObject({
          outcome: "exception_fallback",
          result: "null",
        });
        expect(await force()).toBeNull();
        expect(mockRefresh).toHaveBeenCalledTimes(1);
        expect(tokenDecision()).toMatchObject({
          mode: "forced_refresh",
          outcome: "cooldown_fallback",
          result: "null",
        });
      } finally {
        view.unmount();
      }
    });

    it("does not let a callback invoked for an older context replace newer evidence", async () => {
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        const oldFetch = view.result.current.fetchAccessToken;
        auth.user = { id: "user-456" };
        view.rerender();
        mockGetAccessToken.mockResolvedValueOnce("new-account-token");
        expect(await view.result.current.fetchAccessToken()).toBe(
          "new-account-token",
        );
        const latest = readConvexAuthTokenDecision()?.attempt;

        // A callback retained by Convex cannot consult an obsolete context.
        expect(await oldFetch()).toBeNull();
        expect(mockGetAccessToken).toHaveBeenCalledTimes(1);
        expect(readConvexAuthTokenDecision()?.attempt).toBe(latest);
        expect(tokenDecision()).toEqual({
          mode: "ordinary",
          outcome: "token",
          result: "token",
          age: "lt_1s",
          context: "same",
        });
      } finally {
        view.unmount();
      }
    });

    it("records no owner without calling the provider", async () => {
      auth.user = null;
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        expect(await view.result.current.fetchAccessToken()).toBeNull();
        expect(mockGetAccessToken).not.toHaveBeenCalled();
        expect(tokenDecision()).toMatchObject({
          mode: "ordinary",
          outcome: "no_owner",
          result: "null",
        });
      } finally {
        view.unmount();
      }
    });

    it("keeps a newer attempt's evidence when an older one completes later", async () => {
      const older = deferred<string | undefined>();
      mockGetAccessToken.mockReturnValueOnce(older.promise);
      mockRefresh.mockResolvedValueOnce("refreshed-token");
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        const olderRequest = view.result.current.fetchAccessToken();
        expect(
          await view.result.current.fetchAccessToken({
            forceRefreshToken: true,
          }),
        ).toBe("refreshed-token");

        older.resolve("older-token");
        expect(await olderRequest).toBe("older-token");
        expect(tokenDecision()).toMatchObject({
          mode: "forced_refresh",
          outcome: "token",
        });
      } finally {
        view.unmount();
      }
    });

    it("reports an attempt superseded by an auth context switch", async () => {
      const getter = deferred<string | undefined>();
      mockGetAccessToken.mockReturnValueOnce(getter.promise);
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        const oldRequest = view.result.current.fetchAccessToken();
        auth.user = { id: "user-456" };
        view.rerender();
        expect(tokenDecision()).toMatchObject({
          outcome: "pending",
          context: "superseded",
        });

        getter.resolve("old-account-token");
        expect(await oldRequest).toBeNull();
        expect(tokenDecision()).toMatchObject({
          mode: "ordinary",
          outcome: "context_superseded",
          result: "null",
          context: "superseded",
        });

        mockGetAccessToken.mockResolvedValueOnce("new-account-token");
        expect(await view.result.current.fetchAccessToken()).toBe(
          "new-account-token",
        );
        expect(tokenDecision()).toMatchObject({
          outcome: "token",
          context: "same",
        });
      } finally {
        view.unmount();
      }
    });

    it("records recovery attempts behind the token-recovery state", async () => {
      mockGetAccessToken.mockRejectedValueOnce(new Error("Network error"));
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        await act(async () => {
          await view.result.current.fetchAccessToken();
        });
        expect(readConvexAuthProviderState()).toBe("token_recovery");
        expect(tokenDecision()).toMatchObject({
          mode: "ordinary",
          outcome: "exception_fallback",
        });

        const retry = deferred<string | undefined>();
        mockGetAccessToken.mockReturnValueOnce(retry.promise);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10_000);
        });
        expect(tokenDecision()).toMatchObject({
          mode: "recovery",
          outcome: "pending",
        });
        await act(async () => retry.resolve("fresh-token"));
        expect(view.result.current.isLoading).toBe(false);
        // Recovery's getter produced a token, but it returns nothing to Convex.
        expect(tokenDecision()).toMatchObject({
          mode: "recovery",
          outcome: "token",
          result: "no_result",
          context: "same",
        });
      } finally {
        view.unmount();
      }
    });

    it("drops the pending step when an offline rerender retires the recovery effect", async () => {
      const getter = deferred<string | undefined>();
      mockGetAccessToken.mockRejectedValueOnce(new Error("Network error"));
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        await act(async () => {
          await view.result.current.fetchAccessToken();
        });
        mockGetAccessToken.mockReturnValueOnce(getter.promise);
        await act(async () => jest.advanceTimersByTimeAsync(10_000));
        const attempt = readConvexAuthTokenDecision()?.attempt ?? null;
        expect(readConvexAuthRecoveryStep(attempt)).toBe("get_access_token");

        // Same account and unresolved SDK request, but the replacement
        // effect cannot start another attempt until connectivity returns.
        jest.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
        mockRefresh = jest.fn<() => Promise<string | undefined>>();
        view.rerender();
        expect(readConvexAuthTokenDecision()?.attempt).toBe(attempt);
        expect(readConvexAuthRecoveryStep(attempt)).toBeUndefined();
        await act(async () => getter.resolve("late-token"));
        expect(view.result.current.isLoading).toBe(true);
        expect(readConvexAuthRecoveryStep(attempt)).toBeUndefined();
      } finally {
        view.unmount();
      }
    });

    it("reports which AuthKit await a pending recovery attempt is in", async () => {
      const step = () =>
        readConvexAuthRecoveryStep(
          readConvexAuthTokenDecision()?.attempt ?? null,
        );
      mockDeps.matchesToken = (token) => token !== "other-session-token";
      const ordinary = deferred<string | undefined>();
      mockGetAccessToken.mockReturnValueOnce(ordinary.promise);
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        let first!: Promise<string | null>;
        act(() => {
          first = view.result.current.fetchAccessToken();
        });
        // An ordinary pending attempt never reports a recovery step.
        expect(tokenDecision()).toMatchObject({ outcome: "pending" });
        expect(step()).toBeUndefined();
        await act(async () => {
          ordinary.resolve(undefined);
          await first;
        });
        mockGetAccessToken.mockRejectedValueOnce(new Error("Network error"));
        await act(async () => {
          await view.result.current.fetchAccessToken({});
        });
        expect(readConvexAuthProviderState()).toBe("token_recovery");

        // Attempt 1: the getter returns nothing, so it checks the session.
        const getter = deferred<string | undefined>();
        const session = deferred<void>();
        mockGetAccessToken.mockReturnValueOnce(getter.promise);
        mockRefreshAuth.mockReturnValueOnce(session.promise);
        await act(async () => jest.advanceTimersByTimeAsync(10_000));
        expect(tokenDecision()).toMatchObject({
          mode: "recovery",
          outcome: "pending",
        });
        expect(step()).toBe("get_access_token");
        await act(async () => getter.resolve(undefined));
        expect(step()).toBe("reconcile_session");
        await act(async () => session.resolve(undefined));
        expect(tokenDecision()).toMatchObject({ outcome: "null" });
        expect(step()).toBeUndefined();

        // Attempt 2 gets another session's token; attempt 3 bypasses the
        // SDK cache with refresh.
        mockGetAccessToken.mockResolvedValueOnce("other-session-token");
        await act(async () => jest.advanceTimersByTimeAsync(10_000));
        expect(tokenDecision()).toMatchObject({ outcome: "null" });
        expect(step()).toBeUndefined();
        const refreshed = deferred<string | undefined>();
        mockRefresh.mockReturnValueOnce(refreshed.promise);
        await act(async () => jest.advanceTimersByTimeAsync(10_000));
        expect(step()).toBe("refresh");
        await act(async () => refreshed.resolve("fresh-token"));
        expect(view.result.current.isLoading).toBe(false);
        expect(tokenDecision()).toMatchObject({
          mode: "recovery",
          outcome: "token",
        });
        expect(step()).toBeUndefined();
      } finally {
        view.unmount();
      }
    });

    it("stops reporting an unmounted provider, even after its late completion", async () => {
      const older = deferred<string | undefined>();
      mockGetAccessToken.mockReturnValueOnce(older.promise);
      const discarded = renderHook(() => useAuthFromAuthKit(mockDeps));
      const olderRequest = discarded.result.current.fetchAccessToken();
      const current = renderHook(() => useAuthFromAuthKit(mockDeps));
      try {
        // The newer committed provider has not attempted a token yet.
        expect(readConvexAuthTokenDecision()).toBeUndefined();
        discarded.unmount();
        older.resolve("late-token");
        await olderRequest;
        expect(readConvexAuthTokenDecision()).toBeUndefined();

        mockGetAccessToken.mockResolvedValueOnce("current-provider-token");
        await current.result.current.fetchAccessToken();
        expect(tokenDecision()).toMatchObject({ outcome: "token" });
      } finally {
        current.unmount();
        discarded.unmount();
      }
      expect(readConvexAuthTokenDecision()).toBeUndefined();
    });
  });

  describe("committed session scope", () => {
    // Synthetic, unsigned tokens: only their claims are read on the client.
    const base64url = (value: object) =>
      btoa(JSON.stringify(value))
        .replace(/=+$/, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
    const jwt = (claims: Record<string, unknown>) =>
      `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url(claims)}.sig`;
    const now = Date.parse("2026-12-02T05:00:00.000Z");
    const exp = now / 1000 + 3600;
    const claims = {
      sub: "user-123",
      sid: "session-1",
      org_id: "org-456",
      exp,
    };
    const ownToken = jwt(claims);
    let auth: { userId: string; sessionId: string; organizationId?: string };
    let cachedToken: string | undefined;

    beforeEach(() => {
      jest.setSystemTime(now);
      delete mockDeps.matchesToken;
      auth = {
        userId: "user-123",
        sessionId: "session-1",
        organizationId: "org-456",
      };
      cachedToken = undefined;
      mockDeps.isCrossTabEnabled = () => false;
      mockDeps.useAuth = () => ({
        user: { id: auth.userId },
        loading: false,
        sessionId: auth.sessionId,
        organizationId: auth.organizationId,
        refreshAuth: mockRefreshAuth,
      });
      mockDeps.useAccessToken = () => ({
        getAccessToken: mockGetAccessToken,
        accessToken: cachedToken,
        refresh: mockRefresh,
      });
    });

    it("refreshes an unreadable token before authenticating Convex", async () => {
      mockGetAccessToken.mockResolvedValue("invalid-token");
      mockRefresh.mockResolvedValue(ownToken);
      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));
      expect(await result.current.fetchAccessToken()).toBe(ownToken);
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it("returns this session's cached token without refreshing", async () => {
      mockGetAccessToken.mockResolvedValue(ownToken);
      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));
      expect(await result.current.fetchAccessToken()).toBe(ownToken);
      expect(await result.current.fetchAccessToken()).toBe(ownToken);
      expect(mockRefresh).not.toHaveBeenCalled();
    });

    it.each([
      ["another account", { ...claims, sub: "user-999" }, "org-456"],
      ["another session", { ...claims, sid: "session-2" }, "org-456"],
      ["another organization", { ...claims, org_id: "org-999" }, "org-456"],
      [
        "no organization while the session is scoped",
        { sub: "user-123", sid: "session-1", exp },
        "org-456",
      ],
      [
        "an organization an unscoped session has not selected",
        claims,
        undefined,
      ],
    ])(
      "refreshes once against the current session instead of returning a token for %s",
      async (_label, wrongClaims, organizationId) => {
        auth.organizationId = organizationId;
        const sessionToken = jwt({
          sub: "user-123",
          sid: "session-1",
          ...(organizationId ? { org_id: organizationId } : {}),
          exp,
        });
        mockGetAccessToken.mockResolvedValue(jwt(wrongClaims));
        mockRefresh.mockResolvedValue(sessionToken);
        const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

        expect(await result.current.fetchAccessToken()).toBe(sessionToken);
        expect(mockRefresh).toHaveBeenCalledTimes(1);
      },
    );

    it("never returns another account's token and reconciles AuthKit while Convex waits", async () => {
      // The browser's session now belongs to another account (for example,
      // a sign-in in another window), but this tab committed user-123.
      const otherAccount = jwt({
        sub: "user-999",
        sid: "session-9",
        org_id: "org-999",
        exp,
      });
      mockGetAccessToken.mockResolvedValue(otherAccount);
      mockRefresh.mockResolvedValue(otherAccount);
      mockRefreshAuth.mockImplementation(async (options) => {
        // The session check (no options) adopts the server's session.
        if (!options) {
          auth = {
            userId: "user-999",
            sessionId: "session-9",
            organizationId: "org-999",
          };
        }
      });
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));

      let token: string | null = "unset";
      await act(async () => {
        token = await view.result.current.fetchAccessToken();
      });
      expect(token).toBeNull();
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      // Recovery holds Convex in loading rather than signing the user out.
      expect(view.result.current.isLoading).toBe(true);

      await act(async () => {});
      expect(mockRefreshAuth).toHaveBeenCalledWith();
      view.rerender();
      expect(view.result.current.isLoading).toBe(false);
      // Only once AuthKit has committed that account may its token be used.
      expect(await view.result.current.fetchAccessToken()).toBe(otherAccount);
    });

    it("recovers when the SDK keeps returning an old token after a failed refresh", async () => {
      cachedToken = jwt({ ...claims, sub: "previous-user" });
      mockGetAccessToken.mockImplementation(async () => cachedToken);
      mockRefresh
        .mockRejectedValueOnce(new Error("Offline"))
        .mockImplementation(async () => {
          cachedToken = ownToken;
          return ownToken;
        });
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      await act(async () => {
        expect(await view.result.current.fetchAccessToken()).toBeNull();
      });
      expect(view.result.current.isLoading).toBe(true);
      await act(async () => jest.advanceTimersByTimeAsync(20_000));
      expect(view.result.current.isLoading).toBe(false);
      expect(await view.result.current.fetchAccessToken()).toBe(ownToken);
      expect(mockRefresh).toHaveBeenCalledTimes(2);
    });

    it("skips another account's fresh shared-tab token and shares only this session's token", async () => {
      mockDeps.isCrossTabEnabled = () => true;
      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: jwt({ ...claims, sub: "user-999" }),
        refreshedAt: Date.now() - 1000,
      });
      mockRefresh.mockResolvedValue(ownToken);
      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(
        await result.current.fetchAccessToken({ forceRefreshToken: true }),
      ).toBe(ownToken);
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockStorage[sharedToken.SHARED_TOKEN_KEY]).token).toBe(
        ownToken,
      );
    });

    it("excludes another account's cached token from exception and cooldown fallbacks", async () => {
      cachedToken = jwt({ ...claims, sub: "user-999" });
      mockGetAccessToken.mockRejectedValue(new Error("Network error"));
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      const force = () =>
        view.result.current.fetchAccessToken({ forceRefreshToken: true });

      expect(await view.result.current.fetchAccessToken()).toBeNull();
      expect(tokenDecision()).toMatchObject({
        outcome: "exception_fallback",
        result: "null",
      });
      expect(await force()).toBeNull();
      expect(tokenDecision()).toMatchObject({
        outcome: "cooldown_fallback",
        result: "null",
      });
      expect(mockRefresh).not.toHaveBeenCalled();

      // This session's cached token remains the cooldown fallback.
      cachedToken = ownToken;
      view.rerender();
      expect(await force()).toBe(ownToken);
      expect(mockRefresh).not.toHaveBeenCalled();
      view.unmount();
    });

    it.each([
      ["keeps a still-valid cached token", 500, true],
      ["refuses an expired cached token", 1_000, false],
    ])(
      "%s after session reconciliation",
      async (_label, elapsedMs, expectToken) => {
        const expiring = jwt({ ...claims, exp: now / 1000 + 1 });
        cachedToken = expiring;
        mockGetAccessToken.mockResolvedValue(undefined);
        const reconciliation = deferred<{ error: string }>();
        mockRefreshAuth.mockImplementation((options) =>
          options ? Promise.resolve(undefined) : reconciliation.promise,
        );
        const view = renderHook(() => useAuthFromAuthKit(mockDeps));
        const tokenRequest = view.result.current.fetchAccessToken();

        await act(async () => {});
        expect(mockRefreshAuth).toHaveBeenCalledWith();

        jest.setSystemTime(now + elapsedMs);
        await act(async () => {
          reconciliation.resolve({ error: "Temporary session check failure" });
          expect(await tokenRequest).toBe(expectToken ? expiring : null);
        });
      },
    );

    it("refuses this session's expired cached token in forced-refresh fallbacks until recovery obtains an unexpired one", async () => {
      const expiring = jwt({ ...claims, exp: now / 1000 + 60 });
      cachedToken = expiring;
      mockGetAccessToken.mockImplementation(async () => cachedToken);
      mockRefresh
        .mockRejectedValueOnce(new Error("Refresh failed"))
        .mockImplementation(async () => {
          cachedToken = ownToken;
          return ownToken;
        });
      const view = renderHook(() => useAuthFromAuthKit(mockDeps));
      const force = () =>
        view.result.current.fetchAccessToken({ forceRefreshToken: true });

      // Admit the token while it is valid, then move to its expiration time.
      expect(await view.result.current.fetchAccessToken()).toBe(expiring);
      jest.setSystemTime(now + 60_000);

      await act(async () => {
        expect(await force()).toBeNull();
      });
      expect(tokenDecision()).toMatchObject({
        outcome: "exception_fallback",
        result: "null",
      });
      await act(async () => {
        expect(await force()).toBeNull();
      });
      expect(tokenDecision()).toMatchObject({
        outcome: "cooldown_fallback",
        result: "null",
      });
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(view.result.current.isLoading).toBe(true);

      // Recovery also refuses the SDK's expired token, then bypasses its
      // cache and completes with this session's unexpired token.
      await act(async () => jest.advanceTimersByTimeAsync(10_000));
      expect(view.result.current.isLoading).toBe(true);
      await act(async () => jest.advanceTimersByTimeAsync(10_000));
      expect(mockRefresh).toHaveBeenCalledTimes(2);
      expect(view.result.current.isLoading).toBe(false);
      expect(await view.result.current.fetchAccessToken()).toBe(ownToken);
      view.unmount();
    });
  });

  describe("fetchAccessToken without forceRefresh", () => {
    it("should return null when no user", async () => {
      mockDeps.useAuth = () => ({
        user: null,
        loading: false,
        organizationId: undefined,
        refreshAuth: mockRefreshAuth,
      });

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken();

      expect(token).toBeNull();
      expect(mockGetAccessToken).not.toHaveBeenCalled();
    });

    it("should call getAccessToken when user exists", async () => {
      mockGetAccessToken.mockResolvedValue("access-token-123");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken();

      expect(token).toBe("access-token-123");
      expect(mockGetAccessToken).toHaveBeenCalledTimes(1);
    });

    it("should return null when getAccessToken returns undefined", async () => {
      mockGetAccessToken.mockResolvedValue(undefined);

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken();

      expect(token).toBeNull();
    });
  });

  describe("fetchAccessToken with forceRefresh - path 1: pre-lock fresh shared token check", () => {
    it("should return fresh shared token without calling refresh or getAccessToken", async () => {
      const freshTokenData = {
        token: "fresh-shared-token",
        refreshedAt: Date.now() - 1000,
      };
      mockStorage[sharedToken.SHARED_TOKEN_KEY] =
        JSON.stringify(freshTokenData);

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      expect(token).toBe("fresh-shared-token");
      expect(mockRefresh).not.toHaveBeenCalled();
      expect(mockGetAccessToken).not.toHaveBeenCalled();
    });

    it("should not overwrite existing fresh token", async () => {
      const originalTimestamp = Date.now() - 1000;
      const freshTokenData = {
        token: "fresh-shared-token",
        refreshedAt: originalTimestamp,
      };
      mockStorage[sharedToken.SHARED_TOKEN_KEY] =
        JSON.stringify(freshTokenData);

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      await result.current.fetchAccessToken({ forceRefreshToken: true });

      // Token should remain unchanged
      const stored = JSON.parse(mockStorage[sharedToken.SHARED_TOKEN_KEY]);
      expect(stored.token).toBe("fresh-shared-token");
      expect(stored.refreshedAt).toBe(originalTimestamp);
    });

    it("should proceed to acquire lock when no fresh shared token exists", async () => {
      // No shared token in storage
      mockRefresh.mockResolvedValue("refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Should have called refresh (via lock acquisition path)
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(token).toBe("refreshed-token");
    });

    it("should proceed to acquire lock when shared token is expired", async () => {
      // Expired shared token
      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: "expired-token",
        refreshedAt: Date.now() - sharedToken.TOKEN_FRESHNESS_MS - 1000,
      });
      mockRefresh.mockResolvedValue("new-refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Should have called refresh since token was expired
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(token).toBe("new-refreshed-token");
    });

    it("does not echo back the exact same rejected token from shared storage on forceRefreshToken", async () => {
      // Initial fetch caches the current token and writes it to shared storage.
      mockGetAccessToken.mockResolvedValue("rejected-token");
      mockRefresh.mockResolvedValue("fresh-replacement-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const initial = await result.current.fetchAccessToken({
        forceRefreshToken: false,
      });
      expect(initial).toBe("rejected-token");

      // Simulate the same rejected token still sitting fresh in localStorage.
      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: "rejected-token",
        refreshedAt: Date.now() - 1000,
      });

      const refreshed = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });
      expect(refreshed).toBe("fresh-replacement-token");
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });
  });

  describe("fetchAccessToken with forceRefresh - path 2: post-lock fresh shared token check", () => {
    it("should call refresh when no fresh shared token and lock acquired", async () => {
      mockRefresh.mockResolvedValue("refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      expect(token).toBe("refreshed-token");
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it("should store refreshed token in shared storage for other tabs", async () => {
      mockRefresh.mockResolvedValue("new-refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      await result.current.fetchAccessToken({ forceRefreshToken: true });

      const stored = JSON.parse(mockStorage[sharedToken.SHARED_TOKEN_KEY]);
      expect(stored.token).toBe("new-refreshed-token");
      expect(stored.refreshedAt).toBeDefined();
    });

    it("should use fresh shared token if another tab refreshed while waiting for lock (double-check)", async () => {
      // Another tab holds the lock
      const otherMutex = new CrossTabMutex({ lockKey: "test-token-refresh" });
      otherMutex.tryAcquire();

      mockGetAccessToken.mockResolvedValue("fallback-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokenPromise = result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Simulate other tab refreshing and releasing lock
      await act(async () => {
        jest.advanceTimersByTime(100);
        mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
          token: "other-tab-token",
          refreshedAt: Date.now(),
        });
        otherMutex.release();
        jest.advanceTimersByTime(100);
      });

      const token = await tokenPromise;

      // Should use the fresh shared token from the other tab (double-check inside lock)
      expect(token).toBe("other-tab-token");
      expect(mockRefresh).not.toHaveBeenCalled();
    });

    it("should not call refresh when fresh shared token found during double-check", async () => {
      // Another tab holds the lock
      const otherMutex = new CrossTabMutex({ lockKey: "test-token-refresh" });
      otherMutex.tryAcquire();

      mockRefresh.mockResolvedValue("our-refresh-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokenPromise = result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Simulate other tab refreshing and releasing lock
      await act(async () => {
        jest.advanceTimersByTime(100);
        mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
          token: "other-tab-token",
          refreshedAt: Date.now(),
        });
        otherMutex.release();
        jest.advanceTimersByTime(100);
      });

      const token = await tokenPromise;

      // Should use the fresh token from other tab
      expect(token).toBe("other-tab-token");
      // refresh() should NOT have been called since fresh token was found
      expect(mockRefresh).not.toHaveBeenCalled();
      // Token in storage should still be from other tab (value preserved)
      const stored = JSON.parse(mockStorage[sharedToken.SHARED_TOKEN_KEY]);
      expect(stored.token).toBe("other-tab-token");
    });
  });

  describe("fetchAccessToken with forceRefresh - path 3: lock timeout fresh shared token check", () => {
    it("should fall back to getAccessToken when lock times out and no fresh shared token", async () => {
      // Another tab holds the lock indefinitely
      mockStorage["test-token-refresh"] = JSON.stringify({
        tabId: "other-tab-id",
        timestamp: Date.now(),
      });

      mockGetAccessToken.mockResolvedValue("fallback-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokenPromise = result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Advance time past lock timeout
      await act(async () => {
        jest.advanceTimersByTime(16000);
      });

      const token = await tokenPromise;

      expect(token).toBe("fallback-token");
      expect(mockGetAccessToken).toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
    });

    it("should store getAccessToken result in shared storage on timeout fallback", async () => {
      // Another tab holds the lock indefinitely
      mockStorage["test-token-refresh"] = JSON.stringify({
        tabId: "other-tab-id",
        timestamp: Date.now(),
      });

      mockGetAccessToken.mockResolvedValue("fallback-token-stored");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokenPromise = result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Advance time past lock timeout
      await act(async () => {
        jest.advanceTimersByTime(16000);
      });

      await tokenPromise;

      // Fallback token should be stored in shared storage
      const stored = JSON.parse(mockStorage[sharedToken.SHARED_TOKEN_KEY]);
      expect(stored.token).toBe("fallback-token-stored");
      expect(stored.refreshedAt).toBeDefined();
    });

    it("should use fresh shared token on timeout if another tab refreshed", async () => {
      // Another tab holds the lock
      mockStorage["test-token-refresh"] = JSON.stringify({
        tabId: "other-tab-id",
        timestamp: Date.now(),
      });

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokenPromise = result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Advance time, then simulate other tab storing token before timeout
      await act(async () => {
        jest.advanceTimersByTime(14000);
        mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
          token: "other-tab-refreshed-token",
          refreshedAt: Date.now(),
        });
        // Lock times out
        jest.advanceTimersByTime(2000);
      });

      const token = await tokenPromise;

      expect(token).toBe("other-tab-refreshed-token");
      expect(mockRefresh).not.toHaveBeenCalled();
      expect(mockGetAccessToken).not.toHaveBeenCalled();
    });

    it("should not call getAccessToken when fresh shared token found on timeout", async () => {
      // Another tab holds the lock
      mockStorage["test-token-refresh"] = JSON.stringify({
        tabId: "other-tab-id",
        timestamp: Date.now(),
      });

      mockGetAccessToken.mockResolvedValue("our-fallback-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokenPromise = result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Simulate other tab storing token before our timeout
      await act(async () => {
        jest.advanceTimersByTime(14000);
        mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
          token: "other-tab-token",
          refreshedAt: Date.now(),
        });
        jest.advanceTimersByTime(2000);
      });

      const token = await tokenPromise;

      // Should use the fresh token from other tab
      expect(token).toBe("other-tab-token");
      // getAccessToken should NOT have been called since fresh token was found
      expect(mockGetAccessToken).not.toHaveBeenCalled();
      // Token in storage should still be from other tab (value preserved)
      const stored = JSON.parse(mockStorage[sharedToken.SHARED_TOKEN_KEY]);
      expect(stored.token).toBe("other-tab-token");
    });
  });

  describe("org-scoped session refresh (effect)", () => {
    it("should call refreshAuth with organizationId on mount", async () => {
      await act(async () => {
        renderHook(() => useAuthFromAuthKit(mockDeps));
      });

      expect(mockRefreshAuth).toHaveBeenCalledWith({
        organizationId: "org-456",
      });
    });

    it("should only call refreshAuth once across re-renders", async () => {
      const { rerender } = renderHook(() => useAuthFromAuthKit(mockDeps));

      await act(async () => {
        jest.advanceTimersByTime(0);
      });

      rerender();

      await act(async () => {
        jest.advanceTimersByTime(0);
      });

      expect(mockRefreshAuth).toHaveBeenCalledTimes(1);
    });

    it("should skip refreshAuth when no organizationId", async () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        organizationId: undefined,
        refreshAuth: mockRefreshAuth,
      });

      await act(async () => {
        renderHook(() => useAuthFromAuthKit(mockDeps));
      });

      expect(mockRefreshAuth).not.toHaveBeenCalled();
    });

    it("should skip refreshAuth on mount when organizationId and entitlements are already resolved", async () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        organizationId: "org-456",
        entitlements: ["pro-plus-plan"],
        refreshAuth: mockRefreshAuth,
      });

      await act(async () => {
        renderHook(() => useAuthFromAuthKit(mockDeps));
      });

      expect(mockRefreshAuth).not.toHaveBeenCalled();
    });

    it("should call refreshAuth when organizationId changes after an initial resolved token", async () => {
      let currentOrg = "org-456";
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        organizationId: currentOrg,
        entitlements: ["pro-plan"],
        refreshAuth: mockRefreshAuth,
      });

      const { rerender } = renderHook(() => useAuthFromAuthKit(mockDeps));
      await act(async () => {
        jest.advanceTimersByTime(0);
      });
      expect(mockRefreshAuth).not.toHaveBeenCalled();

      currentOrg = "org-789";
      rerender();
      await act(async () => {
        jest.advanceTimersByTime(0);
      });

      expect(mockRefreshAuth).toHaveBeenCalledTimes(1);
      expect(mockRefreshAuth).toHaveBeenCalledWith({
        organizationId: "org-789",
      });
    });

    it("should still call refreshAuth on mount when entitlements are empty", async () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        organizationId: "org-456",
        entitlements: [],
        refreshAuth: mockRefreshAuth,
      });

      await act(async () => {
        renderHook(() => useAuthFromAuthKit(mockDeps));
      });

      expect(mockRefreshAuth).toHaveBeenCalledWith({
        organizationId: "org-456",
      });
    });

    it("should not break auth flow if refreshAuth fails", async () => {
      mockRefreshAuth.mockRejectedValue(new Error("refresh failed"));
      mockRefresh.mockResolvedValue("refreshed-token");

      const { result } = await act(async () =>
        renderHook(() => useAuthFromAuthKit(mockDeps)),
      );

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      expect(token).toBe("refreshed-token");
    });
  });

  describe("fetchAccessToken error handling", () => {
    it.each([false, true])(
      "reconciles an ended session before returning a missing token (cross-tab=%s)",
      async (crossTabEnabled) => {
        let signedIn = true;
        let finishRecovery!: () => void;
        mockDeps.isCrossTabEnabled = () => crossTabEnabled;
        mockDeps.useAuth = () => ({
          user: signedIn ? { id: "user-123" } : null,
          loading: false,
          refreshAuth: mockRefreshAuth,
        });
        mockRefresh.mockResolvedValue(undefined);
        mockGetAccessToken.mockResolvedValue(undefined);
        mockRefreshAuth.mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              finishRecovery = () => {
                signedIn = false;
                resolve();
              };
            }),
        );
        const { result, rerender } = renderHook(() =>
          useAuthFromAuthKit(mockDeps),
        );
        let returned = false;
        const pending = result.current
          .fetchAccessToken({ forceRefreshToken: true })
          .then((token) => {
            returned = true;
            return token;
          });
        await act(async () => {});
        expect(mockRefreshAuth).toHaveBeenCalledWith();
        expect(returned).toBe(false);
        await act(async () => {
          finishRecovery();
          expect(await pending).toBeNull();
        });
        rerender();
        expect(result.current.isAuthenticated).toBe(false);
      },
    );

    it("bounds missing-token recovery and allows retry after a failed check", async () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        refreshAuth: mockRefreshAuth,
      });
      mockGetAccessToken.mockResolvedValue(undefined);
      mockRefreshAuth.mockResolvedValue({ error: "Network error" });
      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const tokens = await Promise.all([
        result.current.fetchAccessToken(),
        result.current.fetchAccessToken(),
      ]);
      expect(tokens).toEqual(["current-token", "current-token"]);
      expect(mockRefreshAuth).toHaveBeenCalledTimes(1);
      expect(result.current.isAuthenticated).toBe(true);

      await result.current.fetchAccessToken();
      expect(mockRefreshAuth).toHaveBeenCalledTimes(1);
      act(() => jest.advanceTimersByTime(10_000));
      await result.current.fetchAccessToken();
      expect(mockRefreshAuth).toHaveBeenCalledTimes(2);
    });

    it("preserves a cached token when session recovery throws", async () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        refreshAuth: mockRefreshAuth,
      });
      mockGetAccessToken.mockResolvedValue(undefined);
      mockRefreshAuth.mockRejectedValue(new Error("Network error"));
      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(await result.current.fetchAccessToken()).toBe("current-token");
      expect(result.current.isAuthenticated).toBe(true);
    });

    it("returns null when session recovery fails without a cached token", async () => {
      mockDeps.useAuth = () => ({
        user: { id: "user-123" },
        loading: false,
        refreshAuth: mockRefreshAuth,
      });
      mockDeps.useAccessToken = () => ({
        getAccessToken: mockGetAccessToken,
        accessToken: undefined,
        refresh: mockRefresh,
      });
      mockGetAccessToken.mockResolvedValue(undefined);
      mockRefreshAuth.mockResolvedValue({ error: "Network error" });
      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(await result.current.fetchAccessToken()).toBeNull();
    });

    it.each([false, true])(
      "preserves cached auth on refresh network failure (cross-tab=%s)",
      async (crossTabEnabled) => {
        mockDeps.isCrossTabEnabled = () => crossTabEnabled;
        mockDeps.useAuth = () => ({
          user: { id: "user-123" },
          loading: false,
          refreshAuth: mockRefreshAuth,
        });
        mockRefresh.mockRejectedValue(new Error("Network error"));
        const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

        expect(
          await result.current.fetchAccessToken({ forceRefreshToken: true }),
        ).toBe("current-token");
        expect(mockRefreshAuth).not.toHaveBeenCalled();
        expect(result.current.isAuthenticated).toBe(true);
      },
    );

    it("should return cached token on network error", async () => {
      mockDeps.useAccessToken = () => ({
        getAccessToken: mockGetAccessToken,
        accessToken: "cached-token-value",
        refresh: mockRefresh,
      });

      mockGetAccessToken.mockRejectedValue(new Error("Network error"));

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      // Let the ref update
      await act(async () => {
        jest.advanceTimersByTime(0);
      });

      const token = await result.current.fetchAccessToken();

      expect(token).toBe("cached-token-value");
    });

    it("should return null on error when no cached token", async () => {
      mockDeps.useAccessToken = () => ({
        getAccessToken: mockGetAccessToken,
        accessToken: undefined,
        refresh: mockRefresh,
      });

      mockGetAccessToken.mockRejectedValue(new Error("Network error"));

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken();

      expect(token).toBeNull();
    });
  });

  describe("useSharedTokenCleanup", () => {
    it("clears an expired token once on mount when enabled without starting an interval", () => {
      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: "expired-token",
        refreshedAt: Date.now() - sharedToken.TOKEN_FRESHNESS_MS - 1000,
      });

      renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(mockStorage[sharedToken.SHARED_TOKEN_KEY]).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    });

    it("leaves a fresh token intact on mount without polling", () => {
      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: "fresh-token",
        refreshedAt: Date.now() - 1000,
      });

      renderHook(() => useAuthFromAuthKit(mockDeps));

      expect(mockStorage[sharedToken.SHARED_TOKEN_KEY]).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);

      // No background interval polls localStorage for tokens written elsewhere.
      act(() => {
        jest.advanceTimersByTime(sharedToken.TOKEN_FRESHNESS_MS * 3);
      });
      expect(mockStorage[sharedToken.SHARED_TOKEN_KEY]).toBeDefined();
    });

    it("does not clear expired tokens when feature disabled", () => {
      mockDeps.isCrossTabEnabled = () => false;

      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: "expired-token",
        refreshedAt: Date.now() - sharedToken.TOKEN_FRESHNESS_MS - 1000,
      });

      renderHook(() => useAuthFromAuthKit(mockDeps));

      act(() => {
        jest.advanceTimersByTime(sharedToken.TOKEN_FRESHNESS_MS * 3);
      });

      expect(mockStorage[sharedToken.SHARED_TOKEN_KEY]).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe("feature flag - legacy behavior when disabled", () => {
    beforeEach(() => {
      mockDeps.isCrossTabEnabled = () => false;
    });

    it("should use direct refresh without cross-tab coordination", async () => {
      mockRefresh.mockResolvedValue("direct-refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      expect(token).toBe("direct-refreshed-token");
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it("should NOT check shared token storage", async () => {
      // Put a fresh token in storage
      mockStorage[sharedToken.SHARED_TOKEN_KEY] = JSON.stringify({
        token: "shared-token-should-be-ignored",
        refreshedAt: Date.now() - 1000,
      });

      mockRefresh.mockResolvedValue("direct-refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      // Should call refresh directly, ignoring the shared token
      expect(token).toBe("direct-refreshed-token");
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it("should NOT store refreshed token in shared storage", async () => {
      mockRefresh.mockResolvedValue("direct-refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      await result.current.fetchAccessToken({ forceRefreshToken: true });

      // Shared storage should remain empty
      expect(mockStorage[sharedToken.SHARED_TOKEN_KEY]).toBeUndefined();
    });

    it("should NOT use mutex for coordination", async () => {
      // Another tab holds the lock
      mockStorage["test-token-refresh"] = JSON.stringify({
        tabId: "other-tab-id",
        timestamp: Date.now(),
      });

      mockRefresh.mockResolvedValue("direct-refreshed-token");

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      // Should return immediately without waiting for lock
      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      expect(token).toBe("direct-refreshed-token");
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it("should return null when refresh returns undefined", async () => {
      mockRefresh.mockResolvedValue(undefined);

      const { result } = renderHook(() => useAuthFromAuthKit(mockDeps));

      const token = await result.current.fetchAccessToken({
        forceRefreshToken: true,
      });

      expect(token).toBeNull();
    });
  });
});
