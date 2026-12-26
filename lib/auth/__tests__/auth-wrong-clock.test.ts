import { act, render } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import ts from "typescript";
import { CrossTabMutex } from "../cross-tab-mutex";
import { setSharedToken } from "../shared-token";
import {
  useAuthFromAuthKit,
  type AuthKitDeps,
  type ConvexAuthState,
} from "../use-auth-from-authkit";
import { tokenMatchesWorkOSSession } from "../workos-token-scope";

jest.mock("next/navigation", () => ({ usePathname: () => "/c/chat-1" }));

// The real Convex client and provider: they decide when a token is fetched,
// and whether the app is signed in. Jest maps the package itself to a mock.
const convexDist = "../../../node_modules/convex/dist/cjs/react";
const { ConvexReactClient } = jest.requireActual(`${convexDist}/client.js`);
const { ConvexProviderWithAuth, useConvexAuth } = jest.requireActual(
  `${convexDist}/ConvexAuthState.js`,
);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const TOKEN_LIFETIME_SECONDS = 300;
const session = { sub: "user-1", sid: "session-1", org_id: "org-1" };

/**
 * Jest maps AuthKit to an app mock. Load the installed client modules instead,
 * so the token store runs as patched, against fake Server Actions. Each call
 * returns a fresh store, like a page load.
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

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const claimsOf = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

describe("sign-in on a computer whose clock is wrong", () => {
  /** How far this computer's clock is ahead. The server's is always right. */
  let clockAhead: number;
  let tokensIssued: number;
  let refreshes: number;
  let refreshFails: boolean;
  /** The claims of the session in the browser's cookie. */
  let cookieSession: Record<string, string>;
  let view: ReturnType<typeof render>;
  let auth: ConvexAuthState;
  let signedIn: boolean;
  let leftSignedIn: number;
  /** Tokens handed to Convex, and whether the server's clock had ended them. */
  let handed: { token: string; finished: boolean }[];
  let actions: Record<string, (...args: any[]) => Promise<unknown>>;

  const serverNow = () => Date.now() - clockAhead;
  const isFinished = (token: string) =>
    claimsOf(token).exp * SECOND <= serverNow();
  const finishedTokens = () => handed.filter(({ finished }) => finished);

  function issueToken(ageSeconds = 0) {
    const iat = Math.floor(serverNow() / SECOND) - ageSeconds;
    const exp = iat + TOKEN_LIFETIME_SECONDS;
    const claims = { ...cookieSession, iat, exp, jti: (tokensIssued += 1) };
    return [encode({ alg: "none" }), encode(claims), "signature"].join(".");
  }

  /** Convex's side of the socket. It judges a token by the server's clock. */
  class ConvexSocket {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number; reason: string }) => void;
    readyState = 0;
    version = { querySet: 0, identity: 0, ts: 0 };
    constructor() {
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 50);
    }
    close() {
      this.readyState = 3;
      setTimeout(() => this.onclose?.({ code: 1000, reason: "" }), 0);
    }
    send(raw: string) {
      const message = JSON.parse(raw);
      setTimeout(() => this.answer(message), 50);
    }
    private answer(message: Record<string, any>) {
      const reply = (body: object) =>
        this.onmessage?.({ data: JSON.stringify(body) });
      const next = { ...this.version, ts: this.version.ts + 1 };
      if (message.type === "ModifyQuerySet") {
        next.querySet = message.newVersion;
      } else if (message.type === "Authenticate") {
        if (message.tokenType === "User" && isFinished(message.value)) {
          return reply({
            type: "AuthError",
            error: "Token expired",
            baseVersion: message.baseVersion,
            authUpdateAttempted: true,
          });
        }
        next.identity = message.baseVersion + 1;
      } else return;
      const wire = (version: typeof next) => {
        const ts = Buffer.alloc(8);
        ts.writeBigUInt64LE(BigInt(version.ts));
        return { ...version, ts: ts.toString("base64") };
      };
      reply({
        type: "Transition",
        startVersion: wire(this.version),
        endVersion: wire(next),
        modifications: [],
      });
      this.version = next;
    }
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse("2026-12-26T12:00:00.000Z") });
    for (const method of ["log", "warn", "error"] as const)
      jest.spyOn(console, method).mockImplementation(() => {});
    localStorage.clear();
    clockAhead = tokensIssued = refreshes = leftSignedIn = 0;
    handed = [];
    refreshFails = signedIn = false;
    cookieSession = session;
    const request = async <T>(answer: () => T): Promise<T> => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (refreshFails) throw new TypeError("Failed to fetch");
      return answer();
    };
    actions = {
      getAccessTokenAction: () => request(() => issueToken()),
      refreshAccessTokenAction: () => {
        refreshes += 1;
        return request(() => ({ accessToken: issueToken() }));
      },
      refreshAuthAction: () =>
        request(() => ({
          user: { id: session.sub },
          sessionId: session.sid,
          organizationId: session.org_id,
          entitlements: ["pro-plan"],
        })),
    };
  });

  afterEach(async () => {
    await act(async () => view?.unmount());
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  /** Time passes with the computer awake. */
  async function pass(ms: number, steps = 50) {
    const step = Math.max(200, ms / steps);
    for (let elapsed = 0; elapsed < ms; elapsed += step)
      await act(async () => {
        await jest.advanceTimersByTimeAsync(step);
      });
  }

  /**
   * Timers and performance.now() stop while a Mac or Linux computer sleeps. Its
   * clock does not, and can be corrected on waking.
   */
  async function sleep(ms: number, { clockAheadAfter = clockAhead } = {}) {
    jest.setSystemTime(serverNow() + ms + clockAheadAfter);
    clockAhead = clockAheadAfter;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }

  const setClock = (ahead: number) => sleep(0, { clockAheadAfter: ahead });

  async function openTab(
    ahead: number,
    { pageCookie = true, lateCookie = "" } = {},
  ) {
    jest.setSystemTime(serverNow() + ahead);
    clockAhead = ahead;
    document.cookie = pageCookie
      ? `workos-access-token=${issueToken()}`
      : "workos-access-token=; Max-Age=0";
    const authKit = loadAuthKitClient(actions);
    if (lateCookie) document.cookie = `workos-access-token=${lateCookie}`;
    const deps: AuthKitDeps = {
      useAuth: authKit.useAuth,
      useAccessToken: authKit.useAccessToken,
      mutex: new CrossTabMutex(),
      isCrossTabEnabled: () => true,
    };
    function useObservedAuth() {
      const state = useAuthFromAuthKit(deps);
      const { fetchAccessToken } = state;
      const observedFetch = React.useCallback<typeof fetchAccessToken>(
        async (args) => {
          const token = await fetchAccessToken(args);
          if (token) handed.push({ token, finished: isFinished(token) });
          return token;
        },
        [fetchAccessToken],
      );
      const observed = { ...state, fetchAccessToken: observedFetch };
      React.useEffect(() => {
        auth = observed;
      });
      return observed;
    }
    function Page() {
      const { isAuthenticated } = useConvexAuth();
      React.useEffect(() => {
        signedIn = isAuthenticated;
        return () => {
          if (isAuthenticated) leftSignedIn += 1;
        };
      }, [isAuthenticated]);
      return null;
    }
    const convex = new ConvexReactClient("http://localhost:1", {
      webSocketConstructor: ConvexSocket,
      unsavedChangesWarning: false,
      logger: false,
    });
    const initialAuth = {
      user: { id: session.sub },
      sessionId: session.sid,
      organizationId: session.org_id,
      entitlements: ["pro-plan"],
    };
    await act(async () => {
      view = render(
        React.createElement(
          authKit.AuthKitProvider,
          { initialAuth, onSessionExpired: false },
          React.createElement(
            ConvexProviderWithAuth,
            { client: convex, useAuth: useObservedAuth },
            React.createElement(Page),
          ),
        ),
      );
    });
  }

  /** Ask for a token the way Convex does when its socket needs one. */
  async function fetchToken(forceRefreshToken: boolean) {
    let token: string | null = null;
    const pending = auth
      .fetchAccessToken({ forceRefreshToken })
      .then((value) => (token = value));
    await pass(SECOND);
    await act(async () => void (await pending));
    return token as string | null;
  }

  async function askRepeatedly(times: number, everyMs: number) {
    for (let asked = 0; asked < times; asked += 1) {
      await fetchToken(asked % 2 === 0);
      await pass(everyMs, 10);
    }
  }

  it.each([
    ["right", 0, 1],
    ["4.6 minutes fast", 4.6 * MINUTE, 4],
    ["10 minutes fast", 10 * MINUTE, 4],
    ["7 hours fast", 7 * 60 * MINUTE, 4],
    ["10 minutes slow", -10 * MINUTE, 1],
  ])(
    "signs in and stays signed in without a request loop when the clock is %s",
    async (_name, ahead, mostRefreshes) => {
      await openTab(ahead);
      await pass(2 * SECOND);
      expect(signedIn).toBe(true);
      await pass(28 * SECOND);
      expect(refreshes).toBeLessThanOrEqual(mostRefreshes);
      await pass(10 * MINUTE);
      expect({ signedIn, leftSignedIn }).toEqual({
        signedIn: true,
        leftSignedIn: 0,
      });
      expect(finishedTokens()).toEqual([]);
    },
  );

  it.each([
    ["right", 0],
    ["10 minutes fast", 10 * MINUTE],
  ])(
    "hands over no finished token after 10 minutes of sleep when the clock is %s and refreshing fails",
    async (_name, ahead) => {
      await openTab(ahead);
      await pass(30 * SECOND);
      expect(signedIn).toBe(true);
      refreshFails = true;
      await sleep(10 * MINUTE);
      await askRepeatedly(4, 15 * SECOND);
      expect(finishedTokens()).toEqual([]);

      refreshFails = false;
      await pass(MINUTE);
      expect(signedIn).toBe(true);
    },
  );

  it("signs in again on a fast clock once refreshing works after 4 minutes", async () => {
    await openTab(10 * MINUTE);
    await pass(30 * SECOND);
    refreshFails = true;
    await askRepeatedly(8, 30 * SECOND);
    expect(signedIn).toBe(false);

    refreshFails = false;
    refreshes = 0;
    await pass(MINUTE);
    expect(signedIn).toBe(true);
    expect(refreshes).toBeLessThanOrEqual(8);
    expect(finishedTokens()).toEqual([]);
  });

  it.each([
    ["10 minutes", 10 * MINUTE],
    ["2 hours", 120 * MINUTE],
  ])(
    "hands over no finished token when a clock %s fast is corrected and refreshing fails",
    async (_name, ahead) => {
      await openTab(ahead);
      await pass(2 * SECOND);
      expect(signedIn).toBe(true);
      refreshFails = true;
      await setClock(0);
      // Long enough for the clock to read the time of the last request again.
      await askRepeatedly(14, ahead / 12);
      expect(finishedTokens()).toEqual([]);
    },
  );

  it("hands over no finished token when the clock is corrected during sleep", async () => {
    await openTab(10 * MINUTE);
    await pass(2 * SECOND);
    refreshFails = true;
    // On waking, the clock reads what it did before: the token looks new.
    await sleep(10 * MINUTE, { clockAheadAfter: 0 });
    await askRepeatedly(4, 15 * SECOND);
    expect(finishedTokens()).toEqual([]);
  });

  it("refuses the answer to a request that was open while the computer slept, on a right clock", async () => {
    await openTab(0);
    await pass(275 * SECOND);
    // AuthKit's own refresh of the expiring token. The answer is already on its
    // way when the computer goes to sleep.
    let deliver!: () => void;
    const delivery = new Promise<void>((resolve) => (deliver = resolve));
    const refresh = actions.refreshAccessTokenAction;
    actions.refreshAccessTokenAction = async () => {
      const accessToken = issueToken();
      await delivery;
      return { accessToken };
    };
    await act(async () => void window.dispatchEvent(new Event("focus")));
    actions.refreshAccessTokenAction = refresh;
    await sleep(10 * MINUTE);

    // This call is made after waking, but it joins that request.
    const joined = auth.fetchAccessToken({ forceRefreshToken: true });
    await act(async () => deliver());
    expect(await joined).toBeNull();
    await pass(5 * SECOND);
    expect(signedIn).toBe(true);
    expect(finishedTokens()).toEqual([]);
  });

  it("refuses the server's older token when it finishes while the page loads, on a right clock", async () => {
    // Without a page cookie, AuthKit starts from the session's own token. If a
    // refresh then finds the session ended, it returns that older token.
    const older = issueToken(TOKEN_LIFETIME_SECONDS - 1);
    actions.getAccessTokenAction = async () => older;
    actions.refreshAccessTokenAction = async () => {
      await new Promise((resolve) => setTimeout(resolve, 2 * SECOND));
      return { accessToken: undefined };
    };
    await openTab(0, { pageCookie: false });
    await pass(10 * SECOND);
    expect(finishedTokens()).toEqual([]);
  });

  it("does not use a token another tab shared on a fast clock", async () => {
    await openTab(10 * MINUTE);
    await pass(30 * SECOND);
    const shared = issueToken();
    setSharedToken(shared);
    expect(await fetchToken(true)).not.toBeNull();
    expect(handed.map(({ token }) => token)).not.toContain(shared);
  });

  it("does not use the page cookie of another tab on a fast clock", async () => {
    // Set after this page looked for its own, so the first call returns it.
    const lateCookie = issueToken(240);
    await openTab(10 * MINUTE, { pageCookie: false, lateCookie });
    await pass(2 * SECOND);
    expect(signedIn).toBe(true);
    expect(document.cookie).not.toContain(lateCookie);
    expect(handed.map(({ token }) => token)).not.toContain(lateCookie);
  });

  it.each([
    ["account", { sub: "user-2" }],
    ["session", { sid: "session-2" }],
    ["organization", { org_id: "org-2" }],
  ])(
    "refuses new tokens of another %s on a fast clock without a request loop",
    async (_name, other) => {
      await openTab(10 * MINUTE);
      await pass(30 * SECOND);
      expect(signedIn).toBe(true);
      cookieSession = { ...session, ...other };
      // Otherwise the session check would switch the tab to that session.
      actions.refreshAuthAction = async () => {
        throw new TypeError("Failed to fetch");
      };
      refreshes = 0;
      await fetchToken(true);
      await fetchToken(false);
      await pass(MINUTE);
      expect(signedIn).toBe(false);
      for (const { token } of handed)
        expect(claimsOf(token)).toMatchObject(session);
      // Recovery asks every 10s and AuthKit every 15s.
      expect(refreshes).toBeLessThanOrEqual(12);
    },
  );
});

describe("tokenMatchesWorkOSSession on a clock 10 minutes fast", () => {
  const now = Date.parse("2026-12-26T12:10:00.000Z");
  const iat = now / 1000 - 600;
  const scope = {
    userId: session.sub,
    sessionId: session.sid,
    organizationId: session.org_id,
  };
  const token = [
    encode({ alg: "none" }),
    encode({ ...session, iat, exp: iat + TOKEN_LIFETIME_SECONDS }),
    "signature",
  ].join(".");

  beforeEach(() => void jest.useFakeTimers({ now }));
  afterEach(() => void jest.useRealTimers());

  it.each([
    ["the time of the request is unknown", undefined, false],
    ["it was requested just now", 0, true],
    ["30.001s of its lifetime are left", 269_999, true],
    ["30s of its lifetime are left", 270_000, false],
    ["the clock went back since the request", -1, false],
  ])("when %s", (_name, elapsedMs, usable) => {
    const requestedAfter =
      elapsedMs === undefined ? undefined : now - elapsedMs;
    expect(tokenMatchesWorkOSSession(token, scope, requestedAfter)).toBe(
      usable,
    );
  });
});
