import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { act, renderHook } from "@testing-library/react";

const mockPostHogCapture = jest.fn();
jest.mock("posthog-js", () => ({
  __esModule: true,
  default: { __loaded: true, capture: mockPostHogCapture },
}));

// The real consent/identity queue and Server Action observer; only PostHog's
// transport and AuthKit's token hook are replaced at their boundaries.
const {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} =
  require("@/lib/analytics/client") as typeof import("@/lib/analytics/client");
const { useAuthFromAuthKit } =
  require("../use-auth-from-authkit") as typeof import("../use-auth-from-authkit");
const { CrossTabMutex } =
  require("../cross-tab-mutex") as typeof import("../cross-tab-mutex");
const { SHARED_TOKEN_KEY } =
  require("../shared-token") as typeof import("../shared-token");
const {
  readClosedConvexAuthTokenDecision,
  readConvexAuthProviderState,
  readConvexAuthStaleServerAction,
  readConvexAuthTokenDecision,
} =
  require("../convex-auth-diagnostics") as typeof import("../convex-auth-diagnostics");

type AuthKitDeps = import("../use-auth-from-authkit").AuthKitDeps;
type TokenCall = jest.Mock<() => Promise<string | undefined>>;

const EVENT = "server_action_client_context";
const BUILD = "0123456789".repeat(4);
const REFERENCE = "0a".repeat(21);
// Next's client reducer error for a POST answered with the missing-action 409.
const missingAction = () =>
  new Error(
    `Server Action "${REFERENCE}" was not found on the server. \nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action`,
  );
const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;

function identify(userId: string | null) {
  setAuthenticatedAnalyticsUserId(userId);
  if (userId) confirmAuthenticatedAnalyticsUserId(userId);
}

function contexts() {
  return mockPostHogCapture.mock.calls
    .filter(([event]) => event === EVENT)
    .map(([, properties]) => properties as Record<string, unknown>);
}

function expectedContext(settled: number) {
  return {
    server_action_client_diagnostic_version: 1,
    caller: "convex_auth_token",
    matched_pattern: "next_unrecognized_action_message",
    reference_shape: "hex42",
    recovery_decision: "locally_handled_no_reload",
    build_state: "measured",
    hackerai_frontend_build_commit: BUILD,
    attempt_denominator_kind: "caller_settled_prefix",
    caller_settled_attempt_count: settled,
    caller_recognized_rejection_count: 1,
  };
}

describe("useAuthFromAuthKit Server Action diagnostics", () => {
  let storage: Record<string, string>;
  let getAccessToken: TokenCall;
  let refresh: TokenCall;
  let crossTab: boolean;
  let sessionId: string;
  let deps: AuthKitDeps;
  // The token-decision outcome visible when the observer exported, if any.
  let outcomeAtCapture: string[];

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = BUILD;
    await loadPostHogClient();
  });

  afterAll(() => {
    for (const [key, value] of [
      ["NEXT_PUBLIC_POSTHOG_KEY", originalKey],
      ["NEXT_PUBLIC_HACKERAI_BUILD_COMMIT", originalBuild],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    jest.useFakeTimers();
    storage = {};
    jest
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation((key) => storage[key] ?? null);
    jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation((key, value) => {
        storage[key] = value;
      });
    jest.spyOn(Storage.prototype, "removeItem").mockImplementation((key) => {
      delete storage[key];
    });
    jest.spyOn(console, "log").mockImplementation(() => {});

    // Every test starts in a new analytics owner epoch with empty counters.
    identify(null);
    identify("user-a");
    mockPostHogCapture.mockReset();
    outcomeAtCapture = [];
    mockPostHogCapture.mockImplementation((event) => {
      if (event === EVENT) {
        outcomeAtCapture.push(
          readClosedConvexAuthTokenDecision(readConvexAuthTokenDecision)
            .outcome,
        );
      }
    });

    getAccessToken = jest.fn<() => Promise<string | undefined>>();
    refresh = jest.fn<() => Promise<string | undefined>>();
    crossTab = true;
    sessionId = "session-a";
    deps = {
      matchesToken: (token) => token !== "foreign-token",
      useAuth: () => ({
        user: { id: "user-a" },
        loading: false,
        sessionId,
        // A completed session check that keeps the current user.
        refreshAuth: async () => undefined,
      }),
      useAccessToken: () => ({
        getAccessToken,
        accessToken: "current-token",
        refresh,
      }),
      mutex: new CrossTabMutex({
        lockKey: "test-token-refresh",
        lockTimeoutMs: 15_000,
      }),
      isCrossTabEnabled: () => crossTab,
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each<[string, () => void, { forceRefreshToken?: boolean }]>([
    [
      "an ordinary getAccessToken",
      () => getAccessToken.mockRejectedValue(missingAction()),
      {},
    ],
    [
      "a legacy forced refresh",
      () => {
        crossTab = false;
        refresh.mockRejectedValue(missingAction());
      },
      { forceRefreshToken: true },
    ],
    [
      "a forced refresh inside the cross-tab lock",
      () => refresh.mockRejectedValue(missingAction()),
      { forceRefreshToken: true },
    ],
  ])(
    "records %s rejection before the existing cached fallback",
    async (_name, arrange, args) => {
      arrange();
      const { result } = renderHook(() => useAuthFromAuthKit(deps));
      let returned: string | null = "unset";
      await act(async () => {
        returned = await result.current.fetchAccessToken(args);
      });

      // The hook's fallback is unchanged: the committed session's cached token.
      expect(returned).toBe("current-token");
      expect(contexts()).toEqual([expectedContext(1)]);
      // Recognized while the token decision was still pending, not in a fallback.
      expect(outcomeAtCapture).toEqual(["pending"]);
      expect(
        readClosedConvexAuthTokenDecision(readConvexAuthTokenDecision).outcome,
      ).toBe("exception_fallback");
      expect(JSON.stringify(contexts())).not.toMatch(
        new RegExp(`${REFERENCE}|current-token|user-a|session-a|Server Action`),
      );
    },
  );

  it("records the lock-timeout getAccessToken fallback", async () => {
    storage["test-token-refresh"] = JSON.stringify({
      tabId: "other-tab",
      timestamp: Date.now(),
    });
    getAccessToken.mockRejectedValue(missingAction());
    const { result } = renderHook(() => useAuthFromAuthKit(deps));
    const pending = result.current.fetchAccessToken({
      forceRefreshToken: true,
    });
    await act(async () => {
      jest.advanceTimersByTime(16_000);
    });

    expect(await pending).toBe("current-token");
    expect(refresh).not.toHaveBeenCalled();
    expect(contexts()).toEqual([expectedContext(1)]);
  });

  it("records recovery getAccessToken and mismatch refresh calls", async () => {
    getAccessToken
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce("foreign-token");
    refresh.mockRejectedValueOnce(missingAction());
    const { result } = renderHook(() => useAuthFromAuthKit(deps));
    await act(async () => {
      expect(await result.current.fetchAccessToken()).toBe("current-token");
    });

    // Bounded recovery retries: getAccessToken returns another session's token,
    // so the next retry bypasses AuthKit's cache with refresh.
    for (const expectedCalls of [2, 3]) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(getAccessToken.mock.calls.length + refresh.mock.calls.length).toBe(
        expectedCalls,
      );
    }

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(contexts()).toEqual([expectedContext(3)]);
    expect(outcomeAtCapture).toEqual(["pending"]);
    expect(result.current.isLoading).toBe(true);
  });

  it("reports only the first repeated stale recovery rejection and keeps recovering", async () => {
    getAccessToken.mockRejectedValue(missingAction());
    const { result } = renderHook(() => useAuthFromAuthKit(deps));
    await act(async () => {
      expect(await result.current.fetchAccessToken()).toBe("current-token");
    });
    expect(contexts()).toEqual([expectedContext(1)]);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20_000);
    });
    expect(contexts()).toEqual([
      expectedContext(1),
      {
        ...expectedContext(2),
        caller_recognized_rejection_count: 2,
        auth_recovery_repeat_v1: true,
      },
    ]);
    expect(result.current.isLoading).toBe(true);
    getAccessToken.mockResolvedValueOnce("current-token");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.isLoading).toBe(false);
    expect(readConvexAuthStaleServerAction()).toBe(false);
    expect(contexts()).toHaveLength(2);
  });

  it("counts only actual AuthKit calls and reports no skipped or validated path", async () => {
    const { result } = renderHook(() => useAuthFromAuthKit(deps));
    const fetch = async (args?: { forceRefreshToken?: boolean }) => {
      let returned: string | null = "unset";
      await act(async () => {
        returned = await result.current.fetchAccessToken(args);
      });
      return returned;
    };

    // A fresh shared token satisfies a forced refresh without calling AuthKit.
    storage[SHARED_TOKEN_KEY] = JSON.stringify({
      token: "shared-token",
      refreshedAt: Date.now(),
    });
    expect(await fetch({ forceRefreshToken: true })).toBe("shared-token");
    delete storage[SHARED_TOKEN_KEY];

    getAccessToken.mockResolvedValueOnce("current-token");
    expect(await fetch()).toBe("current-token");

    // An unrecognized provider failure is counted but not reported, and it
    // starts the cooldown that skips the next forced refresh.
    refresh.mockRejectedValueOnce(new Error("rate limited"));
    expect(await fetch({ forceRefreshToken: true })).toBe("current-token");
    expect(await fetch({ forceRefreshToken: true })).toBe("current-token");

    // A token for another session fails validation without an event.
    getAccessToken.mockResolvedValueOnce("foreign-token");
    refresh.mockResolvedValueOnce("foreign-token");
    expect(await fetch()).toBeNull();
    expect(contexts()).toEqual([]);

    getAccessToken.mockRejectedValueOnce(missingAction());
    expect(await fetch()).toBe("current-token");

    expect(getAccessToken).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(contexts()).toEqual([expectedContext(5)]);
  });

  it("drops a rejection that settles after the analytics owner changes", async () => {
    let reject!: (error: unknown) => void;
    getAccessToken.mockReturnValueOnce(
      new Promise((_resolve, rejectCall) => {
        reject = rejectCall;
      }),
    );
    const { result } = renderHook(() => useAuthFromAuthKit(deps));
    const pending = result.current.fetchAccessToken();

    identify("user-b");
    await act(async () => {
      reject(missingAction());
      expect(await pending).toBe("current-token");
    });
    expect(contexts()).toEqual([]);

    // The new owner's next actual call starts a fresh prefix.
    getAccessToken.mockRejectedValueOnce(missingAction());
    await act(async () => {
      await result.current.fetchAccessToken();
    });
    expect(contexts()).toEqual([expectedContext(1)]);
  });

  it("drops a rejection from a replaced WorkOS session for the same owner", async () => {
    let reject!: (error: unknown) => void;
    getAccessToken.mockReturnValueOnce(
      new Promise((_resolve, rejectCall) => {
        reject = rejectCall;
      }),
    );
    const { result, rerender } = renderHook(() => useAuthFromAuthKit(deps));
    const pending = result.current.fetchAccessToken();

    sessionId = "session-b";
    rerender();
    await act(async () => {
      reject(missingAction());
      expect(await pending).toBeNull();
    });
    expect(contexts()).toEqual([]);

    getAccessToken.mockRejectedValueOnce(missingAction());
    await act(async () => {
      await result.current.fetchAccessToken();
    });
    expect(contexts()).toEqual([expectedContext(1)]);
  });
  describe("stale Server Action evidence for explicit Desktop Retry", () => {
    const fetch = async (
      result: {
        current: {
          fetchAccessToken: (args?: {
            forceRefreshToken?: boolean;
          }) => Promise<string | null>;
        };
      },
      args?: { forceRefreshToken?: boolean },
    ) => {
      let returned: string | null = "unset";
      await act(async () => {
        returned = await result.current.fetchAccessToken(args);
      });
      return returned;
    };

    it("holds through cached fallbacks and clears once a usable token recovers", async () => {
      // Evidence does not depend on analytics consent or identity.
      identify(null);
      getAccessToken.mockRejectedValueOnce(missingAction());
      const { result } = renderHook(() => useAuthFromAuthKit(deps));
      expect(await fetch(result)).toBe("current-token");
      expect(readConvexAuthProviderState()).toBe("token_recovery");
      expect(readConvexAuthStaleServerAction()).toBe(true);

      // The cooldown skips AuthKit and returns the cached token.
      expect(await fetch(result, { forceRefreshToken: true })).toBe(
        "current-token",
      );
      expect(
        readClosedConvexAuthTokenDecision(readConvexAuthTokenDecision).outcome,
      ).toBe("cooldown_fallback");
      expect(readConvexAuthStaleServerAction()).toBe(true);

      getAccessToken.mockResolvedValueOnce("current-token");
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(result.current.isLoading).toBe(false);
      expect(readConvexAuthStaleServerAction()).toBe(false);
    });

    it("never marks a replaced auth context, and clears at the replacement", async () => {
      getAccessToken.mockRejectedValueOnce(missingAction());
      const { result, rerender } = renderHook(() => useAuthFromAuthKit(deps));
      await fetch(result);
      expect(readConvexAuthStaleServerAction()).toBe(true);

      let reject!: (error: unknown) => void;
      getAccessToken.mockReturnValueOnce(
        new Promise((_resolve, rejectCall) => {
          reject = rejectCall;
        }),
      );
      const pending = result.current.fetchAccessToken();
      sessionId = "session-b";
      rerender();
      expect(readConvexAuthStaleServerAction()).toBe(false);
      await act(async () => {
        reject(missingAction());
        await pending;
      });
      expect(readConvexAuthStaleServerAction()).toBe(false);
    });

    it.each<[string, unknown]>([
      [
        "the server's missing-action message",
        new Error(
          `Failed to find Server Action "${REFERENCE}". This request might be from an older or newer deployment.`,
        ),
      ],
      [
        "a non-hex42 reference",
        new Error('Server Action "abc" was not found on the server.'),
      ],
      ["a rate limit", new Error("Too Many Requests (429)")],
      ["a network failure", new TypeError("Failed to fetch")],
    ])("does not record %s", async (_name, rejection) => {
      getAccessToken.mockRejectedValueOnce(rejection);
      const { result } = renderHook(() => useAuthFromAuthKit(deps));
      expect(await fetch(result)).toBe("current-token");
      // The same token recovery the stale shape would have produced.
      expect(readConvexAuthProviderState()).toBe("token_recovery");
      expect(readConvexAuthStaleServerAction()).toBe(false);
    });
  });
});
