import { act, renderHook } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import ts from "typescript";
import { readConvexAuthProviderState } from "../convex-auth-diagnostics";
import { CrossTabMutex } from "../cross-tab-mutex";
import { setSharedToken } from "../shared-token";
import { useAuthFromAuthKit, type AuthKitDeps } from "../use-auth-from-authkit";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const user = { id: "user-1" };
const sessionId = "session-1";

/** The session's access token, undefined once signed out, or a rejection. */
type Answer = () => string | undefined | Promise<string | undefined>;

/**
 * Jest maps AuthKit to an app mock. Load the shipped client modules instead, so
 * its real provider, token store, retry timer and wake listeners run against
 * fake Server Actions. Each call returns a fresh token store.
 */
function loadAuthKitClient(actions: object) {
  const root = path.join(
    process.cwd(),
    "node_modules/@workos-inc/authkit-nextjs/dist/esm",
  );
  const loaded = new Map<string, Record<string, any>>();
  const load = (file: string): Record<string, any> => {
    const existing = loaded.get(file);
    if (existing) return existing;
    const exports = {};
    loaded.set(file, exports);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    new Function("exports", "require", outputText)(exports, (name: string) => {
      if (name === "react") return React;
      if (name === "../actions.js") return actions;
      return load(path.resolve(path.dirname(file), name));
    });
    return exports;
  };
  return {
    ...load(path.join(root, "components/authkit-provider.js")),
    ...load(path.join(root, "components/useAccessToken.js")),
  } as Pick<AuthKitDeps, "useAuth" | "useAccessToken"> & {
    AuthKitProvider: React.ComponentType<Record<string, unknown>>;
  };
}

function accessToken(lifetimeSeconds: number) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  return [
    encode({ alg: "none" }),
    encode({ sub: user.id, sid: sessionId, iat, exp: iat + lifetimeSeconds }),
    "signature",
  ].join(".");
}

// What Next's client throws for a 409 on an action this deployment lacks.
const staleAction = () => {
  throw new Error(
    `Server Action "${"0a".repeat(21)}" was not found on the server. \nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action`,
  );
};
// What it throws for a server error, for the proxy's 401, and for a signed-out
// Desktop window's redirect to /desktop-callback, which answers 405.
const notAnActionResponse = () => {
  throw new Error("An unexpected response was received from the server.");
};
const healthy = () => accessToken(300);
const networkFailure = () => {
  throw new TypeError("Failed to fetch");
};

describe("sign-in refresh that keeps failing", () => {
  const originalTauri = window.__TAURI_INTERNALS__;
  let answer: Answer;
  let sessionCheck: Answer;
  let requests: number[];
  let measuredFrom: number;
  let visibility: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "log").mockImplementation(() => {});
    localStorage.clear();
    visibility = jest
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    sessionCheck = () => answer();
  });

  afterEach(() => {
    window.__TAURI_INTERNALS__ = originalTauri;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const elapse = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });

  const fire = (...types: string[]) =>
    act(async () => {
      for (const type of types)
        (type === "visibilitychange" ? document : window).dispatchEvent(
          new Event(type),
        );
    });

  const measureFromNow = () => {
    requests = [];
    measuredFrom = Date.now();
  };
  const requestSeconds = () =>
    requests.map((at) => (at - measuredFrom) / SECOND);

  /** Open a tab whose expiring token fails to refresh when Convex asks. */
  async function openFailingTab(
    failure: Answer,
    { tokenFromAnotherTab = false } = {},
  ) {
    answer = failure;
    const post = async (reply: Answer) => {
      requests.push(Date.now());
      return reply();
    };
    const authKit = loadAuthKitClient({
      getAccessTokenAction: () => post(answer),
      refreshAccessTokenAction: async () => ({
        accessToken: await post(answer),
      }),
      refreshAuthAction: async () =>
        (await post(sessionCheck)) ? { user, sessionId } : { user: null },
    });
    document.cookie = `workos-access-token=${accessToken(20)}`;
    const deps: AuthKitDeps = {
      useAuth: authKit.useAuth,
      useAccessToken: authKit.useAccessToken,
      mutex: new CrossTabMutex(),
      isCrossTabEnabled: () => tokenFromAnotherTab,
    };
    measureFromNow();
    const view = renderHook(() => useAuthFromAuthKit(deps), {
      wrapper: ({ children }: { children: React.ReactNode }) =>
        React.createElement(
          authKit.AuthKitProvider,
          { initialAuth: { user, sessionId }, onSessionExpired: false },
          children,
        ),
    });
    const failRefresh = async () => {
      await act(async () => {
        await view.result.current.fetchAccessToken();
      });
      expect(view.result.current.isLoading).toBe(true);
      measureFromNow();
    };
    if (tokenFromAnotherTab) {
      const shared = accessToken(25);
      setSharedToken(shared);
      await act(async () => {
        expect(
          await view.result.current.fetchAccessToken({
            forceRefreshToken: true,
          }),
        ).toBe(shared);
      });
    }
    await failRefresh();
    return {
      failRefresh,
      state: () => {
        const { isLoading, isAuthenticated } = view.result.current;
        return { isLoading, isAuthenticated };
      },
    };
  }

  /** The last attempt was 30s ago and the next is 30s away. */
  async function openBackedOffTab(failure: Answer) {
    const tab = await openFailingTab(failure);
    await elapse(10.5 * MINUTE);
    measureFromNow();
    return tab;
  }

  const signedIn = { isLoading: false, isAuthenticated: true };
  const recovering = { isLoading: true, isAuthenticated: true };
  const signedOut = { isLoading: false, isAuthenticated: false };

  it.each<[string, boolean]>([
    ["web", false],
    ["Desktop", true],
  ])(
    "retries a stale Server Action every 10s for a minute, then every 60s, on %s",
    async (_name, desktop) => {
      if (desktop) window.__TAURI_INTERNALS__ = {};
      await openFailingTab(staleAction);
      await elapse(29 * MINUTE);
      expect(requestSeconds().slice(0, 9)).toEqual([
        10, 20, 30, 40, 50, 60, 120, 180, 240,
      ]);
      expect(requests).toHaveLength(34);
    },
  );

  it("keeps the whole first minute at 10s when the failed token came from another tab", async () => {
    // AuthKit's own token differs from the failed one, so recovery also makes
    // an immediate attempt. It must not use up one of the six.
    await openFailingTab(staleAction, { tokenFromAnotherTab: true });
    await elapse(3 * MINUTE);
    expect(requestSeconds()).toEqual([10, 20, 30, 40, 50, 60, 120, 180]);
  });

  it("keeps the whole first minute at 10s when a focus event arrives during that immediate attempt", async () => {
    let settleAttempt!: () => void;
    const pendingAttempt = new Promise<void>((resolve) => {
      settleAttempt = resolve;
    });
    await openFailingTab(
      () =>
        readConvexAuthProviderState() === "token_recovery"
          ? pendingAttempt.then(staleAction)
          : staleAction(),
      { tokenFromAnotherTab: true },
    );
    await fire("focus");
    await act(async () => settleAttempt());
    await elapse(3 * MINUTE);
    expect(requestSeconds()).toEqual([10, 20, 30, 40, 50, 60, 120, 180]);
  });

  it("recovers without interaction once a refresh works, then starts the next failure at 10s", async () => {
    const tab = await openBackedOffTab(staleAction);
    answer = healthy;
    await elapse(29 * SECOND);
    expect(tab.state()).toEqual(recovering);
    await elapse(SECOND);
    expect(tab.state()).toEqual(signedIn);
    expect(requestSeconds()).toEqual([30]);

    // Nearly expired, so the next request has to refresh again.
    await elapse(280 * SECOND);
    answer = staleAction;
    await tab.failRefresh();
    await elapse(2 * MINUTE);
    expect(requestSeconds()).toEqual([10, 20, 30, 40, 50, 60, 120]);
  });

  describe.each(["focus", "visibilitychange", "online", "pageshow"])(
    "a %s event after backing off",
    (type) => {
      it("recovers at once", async () => {
        const tab = await openBackedOffTab(staleAction);
        answer = healthy;
        await fire(type);
        expect(tab.state()).toEqual(signedIn);
      });

      it("returns to 10s retries while the refresh still fails", async () => {
        await openBackedOffTab(staleAction);
        await fire(type);
        await elapse(2 * MINUTE);
        expect(requestSeconds()).toEqual([0, 10, 20, 30, 40, 50, 110]);
      });
    },
  );

  it("sends one request and keeps one timer for a burst of wake events", async () => {
    await openBackedOffTab(staleAction);
    const timers = jest.getTimerCount();
    await fire("online", "pageshow", "visibilitychange", "focus");
    await elapse(0); // Flush React's own zero-delay tasks.
    expect(requestSeconds()).toEqual([0]);
    expect(jest.getTimerCount()).toBe(timers);
    await elapse(10 * SECOND);
    expect(requestSeconds()).toEqual([0, 10]);
    expect(jest.getTimerCount()).toBe(timers);
  });

  it("leaves only AuthKit's own 5-minute retry once a backed-off web tab is hidden", async () => {
    await openBackedOffTab(staleAction);
    visibility.mockReturnValue("hidden");
    await fire("visibilitychange");
    await elapse(29 * MINUTE);
    expect(requestSeconds()).toEqual([270, 570, 870, 1170, 1470]);
  });

  it("uses the hidden Desktop steps once a backed-off Desktop window is hidden", async () => {
    window.__TAURI_INTERNALS__ = {};
    await openBackedOffTab(staleAction);
    visibility.mockReturnValue("hidden");
    await fire("visibilitychange");
    await elapse(3.5 * MINUTE);
    expect(requestSeconds()).toEqual([0, 10, 30, 70, 130, 190]);
    // AuthKit refreshes for this event itself; the 60s step still ends at 250s.
    await fire("online");
    await elapse(MINUTE);
    expect(requestSeconds()).toEqual([0, 10, 30, 70, 130, 190, 210, 250]);
  });

  // These can clear by themselves, so an untouched window must notice as soon as
  // it does today, however long the failure lasted.
  it.each<[string, Answer, boolean]>([
    ["a network failure", networkFailure, false],
    ["a rejected request", notAnActionResponse, false],
    ["a rejected request on Desktop", notAnActionResponse, true],
  ])("keeps retrying every 10s after %s", async (_name, failure, desktop) => {
    if (desktop) window.__TAURI_INTERNALS__ = {};
    const tab = await openFailingTab(failure);
    await elapse(29 * MINUTE + 5 * SECOND);
    expect(requests).toHaveLength(174);
    expect(tab.state()).toEqual(recovering);
    answer = healthy;
    await elapse(5 * SECOND);
    expect(tab.state()).toEqual(signedIn);
  });

  it("returns to 10s retries once a stale action turns into another failure", async () => {
    await openBackedOffTab(staleAction);
    answer = networkFailure;
    await elapse(MINUTE);
    expect(requestSeconds()).toEqual([30, 40, 50, 60]);
  });

  it("keeps checking every 10s when the server returns no token but the session check fails", async () => {
    sessionCheck = notAnActionResponse;
    const tab = await openFailingTab(() => undefined);
    await elapse(5 * MINUTE);
    expect(tab.state()).toEqual(recovering);
    sessionCheck = () => undefined;
    await elapse(10 * SECOND);
    expect(tab.state()).toEqual(signedOut);
  });
});
