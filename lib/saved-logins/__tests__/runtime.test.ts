/** @jest-environment node */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { ConvexError } from "convex/values";
import { getFunctionName } from "convex/server";
import { SavedLoginRun, savedLoginRunContext } from "../runtime";
import { SavedLoginStateError } from "../browser-state";
import { decryptSavedLogin, encryptSavedLogin } from "../crypto";
import { SAVED_LOGIN_REDACTION } from "../shared/redactor";
import type { SavedLoginBrowser } from "../shared/run-hooks";

const ORIGIN = "https://app.example.test";
const COOKIE = "synthetic-cookie-value-41ac";
const STORAGE = "synthetic-storage-value-77d0";
const TAB = "synthetic-tab-value-1f2e";
const TRACKER = "synthetic-tracker-value-90bb";
const original = process.env.SAVED_LOGIN_KEYS;
beforeAll(() => {
  process.env.SAVED_LOGIN_KEYS = JSON.stringify({
    active: "k1",
    keys: { k1: "3".repeat(64) },
  });
});
afterAll(() => {
  if (original === undefined) delete process.env.SAVED_LOGIN_KEYS;
  else process.env.SAVED_LOGIN_KEYS = original;
});

const cookie = (name: string, value: string, domain: string) => ({
  name,
  value,
  domain,
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  session: true,
  sameSite: "Lax",
});
const DAEMON_STATE = {
  cookies: [
    cookie("sid", COOKIE, "app.example.test"),
    cookie("t", TRACKER, ".tracker.test"),
  ],
  origins: [
    {
      origin: ORIGIN,
      localStorage: [{ name: "token", value: STORAGE }],
      sessionStorage: [{ name: "tab", value: TAB }],
    },
  ],
};
const REQUEST = {
  session_name: "human",
  name: "alice",
  account_role: "admin",
  origins: [ORIGIN],
  check_path: "/account",
  identity_marker: "Signed in as alice",
  scope: "personal" as const,
  requested_at: 1,
};

type Call = { name: string; args: Record<string, unknown> };

function fakeConvex(handlers: Record<string, (args: never) => unknown>) {
  const calls: Call[] = [];
  const run = async (reference: unknown, args: Record<string, unknown>) => {
    const name = getFunctionName(reference as never);
    calls.push({ name, args });
    const handler = handlers[name];
    if (!handler) throw new Error(`unexpected ${name}`);
    return handler(args as never);
  };
  return {
    calls,
    client: () => ({ query: run, mutation: run }) as never,
  };
}

const scope = {
  userId: "user_1",
  serviceKey: "PRIVATE_SERVICE_KEY",
  savedLoginIds: [] as string[],
};

let logged: string[];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});
const expectNoValueLogged = () => {
  for (const value of [COOKIE, STORAGE, TAB, TRACKER, "PRIVATE_SERVICE_KEY"])
    expect(logged.join("\n")).not.toContain(value);
};

describe("saving a login from a takeover", () => {
  it("filters, seals and stores the session, then reports the saved id", async () => {
    const convex = fakeConvex({
      "browserHandoffs:takeLoginSaveForWorker": () => REQUEST,
      "savedLogins:createForWorker": () => ({ savedLoginId: "sl_1" }),
      "browserHandoffs:finishLoginSaveForWorker": () => true,
    });
    const run = new SavedLoginRun(scope, convex.client);
    const exportState = jest.fn(async (_name: string) => DAEMON_STATE);
    await run.saveFromHandoff("session_1", exportState);

    expect(exportState).toHaveBeenCalledWith("human");
    const create = convex.calls.find(
      (c) => c.name === "savedLogins:createForWorker",
    )!.args;
    expect(create).toMatchObject({
      userId: "user_1",
      scope: "personal",
      name: "alice",
      accountRole: "admin",
      origins: [ORIGIN],
      checkPath: "/account",
      identityMarker: "Signed in as alice",
      cookieCount: 1,
      storageOriginCount: 1,
      droppedCookieDomains: [".tracker.test"],
    });
    expect(create).not.toHaveProperty("projectId");
    const stored = JSON.parse(
      decryptSavedLogin(
        { userId: "user_1", name: "alice", origins: [ORIGIN] },
        create.envelope as string,
      ),
    );
    expect(stored.cookies.map((c: { name: string }) => c.name)).toEqual([
      "sid",
    ]);
    expect(stored.origins[0].sessionStorage).toEqual([]);
    expect(JSON.stringify(create)).not.toContain(COOKIE);
    expect(convex.calls.at(-1)).toEqual({
      name: "browserHandoffs:finishLoginSaveForWorker",
      args: {
        serviceKey: "PRIVATE_SERVICE_KEY",
        userId: "user_1",
        sessionId: "session_1",
        result: { status: "saved", savedLoginId: "sl_1" },
      },
    });
    // The live session's values are masked for the rest of the run,
    // including cookies that were not saved.
    expect(run.redactor.redact(`${COOKIE} ${STORAGE} ${TRACKER}`)).toBe(
      [
        SAVED_LOGIN_REDACTION,
        SAVED_LOGIN_REDACTION,
        SAVED_LOGIN_REDACTION,
      ].join(" "),
    );
    expectNoValueLogged();
  });

  it("does nothing without a pending request", async () => {
    const convex = fakeConvex({
      "browserHandoffs:takeLoginSaveForWorker": () => null,
    });
    const exportState = jest.fn(async () => DAEMON_STATE);
    await new SavedLoginRun(scope, convex.client).saveFromHandoff(
      "session_1",
      exportState,
    );
    expect(exportState).not.toHaveBeenCalled();
    expect(convex.calls).toHaveLength(1);
  });

  it.each([
    [
      "unavailable",
      () => Promise.reject(new SavedLoginStateError("unavailable")),
      undefined,
    ],
    ["nothing_to_save", async () => ({ cookies: [], origins: [] }), undefined],
    [
      "limit",
      async () => DAEMON_STATE,
      new ConvexError({ code: "SAVED_LOGIN_LIMIT", message: "limit" }),
    ],
    [
      "duplicate_name",
      async () => DAEMON_STATE,
      new ConvexError({ code: "SAVED_LOGIN_DUPLICATE_NAME", message: "dup" }),
    ],
    ["failed", async () => DAEMON_STATE, new Error(`boom ${COOKIE}`)],
  ] as const)(
    "reports %s without a value",
    async (code, exportState, createError) => {
      const convex = fakeConvex({
        "browserHandoffs:takeLoginSaveForWorker": () => REQUEST,
        "savedLogins:createForWorker": () => {
          throw createError;
        },
        "browserHandoffs:finishLoginSaveForWorker": () => true,
      });
      await new SavedLoginRun(scope, convex.client).saveFromHandoff(
        "session_1",
        exportState as () => Promise<unknown>,
      );
      expect(convex.calls.at(-1)?.args.result).toEqual({
        status: "failed",
        code,
      });
      expectNoValueLogged();
    },
  );
});

describe("loading the chat's logins", () => {
  const STORED = {
    cookies: [cookie("sid", COOKIE, "app.example.test")],
    origins: [
      {
        origin: ORIGIN,
        localStorage: [{ name: "token", value: STORAGE }],
        sessionStorage: [],
      },
    ],
  };
  const row = (
    id: string,
    name: string,
    extra: Record<string, unknown> = {},
  ) => ({
    _id: id,
    user_id: "user_1",
    scope: "personal",
    name,
    account_role: "viewer",
    origins: [ORIGIN],
    check_path: "/account",
    identity_marker: "Signed in",
    status: "unknown",
    envelope: encryptSavedLogin(
      { userId: "user_1", name, origins: [ORIGIN] },
      JSON.stringify(STORED),
    ),
    ...extra,
  });

  function fakeBrowser(landing: string, marker: boolean | null) {
    const loads: Array<{ name: string; state: unknown; masked: boolean }> = [];
    const closed: string[] = [];
    let run: SavedLoginRun<string> | undefined;
    const browser: SavedLoginBrowser<string> = {
      loadSessionState: async (_sandbox, name, state) => {
        loads.push({
          name,
          state,
          masked: run!.redactor.redact(COOKIE) !== COOKIE,
        });
      },
      checkSession: async () => ({ url: landing, marker }),
      closeSession: async (_sandbox, name) => {
        closed.push(name);
      },
    };
    return {
      browser,
      loads,
      closed,
      bind: (r: SavedLoginRun<string>) => (run = r),
    };
  }

  it("loads each login into its own session and tells the model who is signed in", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": (args: { savedLoginId: string }) =>
        args.savedLoginId === "a"
          ? row("a", "Alice Admin")
          : row("b", "alice admin"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a", "b"], chatProjectId: "proj_1" },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, true);
    fake.bind(run);
    const context = await run.load(fake.browser, "sandbox");

    expect(fake.loads.map((l) => l.name)).toEqual([
      "saved-alice-admin",
      "saved-alice-admin-2",
    ]);
    expect(fake.loads.every((l) => l.masked)).toBe(true);
    expect(fake.loads[0].state).toEqual(STORED);
    expect(
      convex.calls
        .filter((c) => c.name === "savedLogins:getForWorker")
        .map((c) => c.args.chatProjectId),
    ).toEqual(["proj_1", "proj_1"]);
    expect(
      convex.calls
        .filter((c) => c.name === "savedLogins:recordUseForWorker")
        .map((c) => c.args.status),
    ).toEqual(["verified", "verified"]);
    expect(context).toContain('Browser session "saved-alice-admin"');
    expect(context).toContain("checked on its page");
    expect(context).not.toContain(COOKIE);
    expect(context).not.toContain(STORAGE);
    expectNoValueLogged();
  });

  it("closes a login the site no longer accepts and says not to test as it", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": () => row("a", "alice"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/login`, false);
    fake.bind(run);
    const context = await run.load(fake.browser, "sandbox");
    expect(fake.closed).toEqual(["saved-alice"]);
    expect(convex.calls.at(-1)?.args.status).toBe("logged_out");
    expect(context).toContain('"alice" was not loaded');
    expect(context).not.toContain("Browser session");
  });

  it("skips a login it may not use or cannot open", async () => {
    const tampered = row("b", "bob");
    tampered.envelope = encryptSavedLogin(
      {
        userId: "user_1",
        name: "bob",
        origins: ["https://other.example.test"],
      },
      JSON.stringify(STORED),
    );
    const convex = fakeConvex({
      "savedLogins:getForWorker": (args: { savedLoginId: string }) =>
        args.savedLoginId === "a" ? null : tampered,
    });
    const run = new SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a", "b"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, true);
    fake.bind(run);
    expect(await run.load(fake.browser, "sandbox")).toContain(
      "2 selected login(s) could not be loaded",
    );
    expect(fake.loads).toEqual([]);
    expectNoValueLogged();
  });

  it("adds no context when nothing was selected", () => {
    expect(savedLoginRunContext([], [], 0)).toBeUndefined();
  });
});
