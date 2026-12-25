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

const mockEvent = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: (...args: unknown[]) => mockEvent(...args) },
}));

import type { SavedLoginRun as SavedLoginRunType } from "../runtime";

// Loaded after the mock above is registered.
let runtime: typeof import("../runtime");
import { SavedLoginStateError } from "../browser-state";
import { decryptSavedLogin, encryptSavedLogin } from "../crypto";
import { SAVED_LOGIN_REDACTION } from "../shared/redactor";
import type { SavedLoginBrowser, SavedLoginWatch } from "../shared/run-hooks";

const ORIGIN = "https://app.example.test";
const COOKIE = "synthetic-cookie-value-41ac";
const STORAGE = "synthetic-storage-value-77d0";
const TAB = "synthetic-tab-value-1f2e";
const TRACKER = "synthetic-tracker-value-90bb";
const original = process.env.SAVED_LOGIN_KEYS;
beforeAll(async () => {
  runtime = await import("../runtime");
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
      sessionStorage: [{ name: "tab_session", value: TAB }],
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
  mockEvent.mockClear();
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
  // Audit events carry counts and codes, never names, targets or values.
  const sent = JSON.stringify(mockEvent.mock.calls).toLowerCase();
  for (const content of [COOKIE, STORAGE, TRACKER, ORIGIN, "alice", "bob"])
    expect(sent).not.toContain(content.toLowerCase());
};
const events = () => mockEvent.mock.calls;

describe("saving a login from a takeover", () => {
  it("filters, seals and stores the session, then reports the saved id", async () => {
    const convex = fakeConvex({
      "browserHandoffs:takeLoginSaveForWorker": () => REQUEST,
      "savedLogins:createForWorker": () => ({ savedLoginId: "sl_1" }),
      "browserHandoffs:finishLoginSaveForWorker": () => true,
    });
    const run = new runtime.SavedLoginRun(scope, convex.client);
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
    expect(events()).toEqual([
      [
        "saved_login_saved",
        {
          userId: "user_1",
          scope: "personal",
          replaced: false,
          cookie_count: 1,
          storage_origin_count: 1,
          state_bytes: expect.any(Number),
          dropped_cookie_domain_count: 1,
        },
      ],
    ]);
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

  it("masks every value read from the live browser, dropped origins included, even if the save fails", async () => {
    const DROPPED_LOCAL = "synthetic-dropped-local-3a7c";
    const DROPPED_TAB = "synthetic-dropped-tab-6b2e";
    const JSON_LEAF = "synthetic-json-leaf-91fd";
    const live = {
      ...DAEMON_STATE,
      origins: [
        ...DAEMON_STATE.origins,
        {
          origin: "https://tracker.test",
          localStorage: [
            { name: "auth_token", value: DROPPED_LOCAL },
            { name: "j", value: JSON.stringify({ token: JSON_LEAF }) },
          ],
          sessionStorage: [{ name: "session_token", value: DROPPED_TAB }],
        },
      ],
    };
    for (const create of [
      () => ({ savedLoginId: "sl_1" }),
      () => {
        throw new Error("write refused");
      },
    ]) {
      const convex = fakeConvex({
        "browserHandoffs:takeLoginSaveForWorker": () => REQUEST,
        "savedLogins:createForWorker": create,
        "browserHandoffs:finishLoginSaveForWorker": () => true,
      });
      const run = new runtime.SavedLoginRun(scope, convex.client);
      await run.saveFromHandoff("session_1", async () => live);
      for (const value of [TAB, DROPPED_LOCAL, DROPPED_TAB, JSON_LEAF])
        expect(run.redactor.redact(value)).toBe(SAVED_LOGIN_REDACTION);
    }
    expectNoValueLogged();
  });

  it("does nothing without a pending request", async () => {
    const convex = fakeConvex({
      "browserHandoffs:takeLoginSaveForWorker": () => null,
    });
    const exportState = jest.fn(async () => DAEMON_STATE);
    await new runtime.SavedLoginRun(scope, convex.client).saveFromHandoff(
      "session_1",
      exportState,
    );
    expect(exportState).not.toHaveBeenCalled();
    expect(convex.calls).toHaveLength(1);
  });

  it.each([
    [
      "unavailable",
      "export",
      () => Promise.reject(new SavedLoginStateError("unavailable")),
      undefined,
    ],
    [
      "nothing_to_save",
      "filter",
      async () => ({ cookies: [], origins: [] }),
      undefined,
    ],
    [
      "limit",
      "store",
      async () => DAEMON_STATE,
      new ConvexError({ code: "SAVED_LOGIN_LIMIT", message: "limit" }),
    ],
    [
      "duplicate_name",
      "store",
      async () => DAEMON_STATE,
      new ConvexError({ code: "SAVED_LOGIN_DUPLICATE_NAME", message: "dup" }),
    ],
    [
      "not_found",
      "store",
      async () => DAEMON_STATE,
      new ConvexError({
        code: "SAVED_LOGIN_NOT_FOUND",
        message: "Saved login not found",
      }),
    ],
    ["failed", "store", async () => DAEMON_STATE, new Error(`boom ${COOKIE}`)],
  ] as const)(
    "reports %s from the %s stage without a value",
    async (code, stage, exportState, createError) => {
      const convex = fakeConvex({
        "browserHandoffs:takeLoginSaveForWorker": () => REQUEST,
        "savedLogins:createForWorker": () => {
          throw createError;
        },
        "browserHandoffs:finishLoginSaveForWorker": () => true,
      });
      await new runtime.SavedLoginRun(scope, convex.client).saveFromHandoff(
        "session_1",
        exportState as () => Promise<unknown>,
      );
      expect(convex.calls.at(-1)?.args.result).toEqual({
        status: "failed",
        code,
      });
      expect(events()).toEqual([
        ["saved_login_save_failed", { userId: "user_1", code, stage }],
      ]);
      expect(logged).toContain(
        `[saved-logins] save failed: ${code} (stage: ${stage})`,
      );
      expectNoValueLogged();
    },
  );

  // A generic "failed" told operators nothing: a worker without its keyring,
  // a refused export and a write error all looked the same in the run log.
  it.each([
    [
      "the worker has no keyring",
      async () => DAEMON_STATE,
      () => {
        delete process.env.SAVED_LOGIN_KEYS;
      },
      REQUEST,
      "failed",
      { stage: "keys" },
      "(stage: keys)",
    ],
    [
      "the browser had already exited",
      () => Promise.reject(new SavedLoginStateError("unavailable", 3)),
      () => {},
      REQUEST,
      "unavailable",
      { stage: "export", exit_code: 3 },
      "(stage: export, exit 3)",
    ],
    [
      "the export command exits non-zero",
      () => Promise.reject(new SavedLoginStateError("failed", 4)),
      () => {},
      REQUEST,
      "failed",
      { stage: "export", exit_code: 4 },
      "(stage: export, exit 4)",
    ],
    [
      "the exported file cannot be opened",
      () => Promise.reject(new SavedLoginStateError("failed")),
      () => {},
      REQUEST,
      "failed",
      { stage: "export" },
      "(stage: export)",
    ],
    [
      "sealing refuses the binding",
      async () => DAEMON_STATE,
      () => {},
      // An id the AAD would read ambiguously: refused by the cipher, not the keyring.
      { ...REQUEST, scope: "project", project_id: "personal:alice" },
      "failed",
      { stage: "seal" },
      "(stage: seal)",
    ],
  ] as const)(
    "names the failing stage when %s",
    async (_case, exportState, arrange, request, code, detail, suffix) => {
      const keys = process.env.SAVED_LOGIN_KEYS;
      arrange();
      try {
        const convex = fakeConvex({
          "browserHandoffs:takeLoginSaveForWorker": () => request,
          "browserHandoffs:finishLoginSaveForWorker": () => true,
        });
        await new runtime.SavedLoginRun(scope, convex.client).saveFromHandoff(
          "session_1",
          exportState as () => Promise<unknown>,
        );
        // The user sees only the code; operators also get the stage.
        expect(convex.calls.at(-1)?.args.result).toEqual({
          status: "failed",
          code,
        });
        expect(convex.calls.map((c) => c.name)).not.toContain(
          "savedLogins:createForWorker",
        );
        expect(events()).toEqual([
          ["saved_login_save_failed", { userId: "user_1", code, ...detail }],
        ]);
        expect(logged).toContain(
          `[saved-logins] save failed: ${code} ${suffix}`,
        );
        expectNoValueLogged();
      } finally {
        process.env.SAVED_LOGIN_KEYS = keys;
      }
    },
  );

  it("retries transient claim/finish failures and avoids duplicate_name after a committed save", async () => {
    let takeAttempts = 0;
    let createCalls = 0;
    let finishAttempts = 0;
    const convex = fakeConvex({
      "browserHandoffs:takeLoginSaveForWorker": () => {
        takeAttempts += 1;
        if (takeAttempts === 1) throw new Error("transient take error");
        return REQUEST;
      },
      "savedLogins:createForWorker": (args: { saveRequestId?: string }) => {
        createCalls += 1;
        expect(args.saveRequestId).toBe(`session_1:${REQUEST.requested_at}`);
        return { savedLoginId: "saved_logins:committed" };
      },
      "browserHandoffs:finishLoginSaveForWorker": () => {
        finishAttempts += 1;
        if (finishAttempts <= 3) throw new Error("transient finish error");
        return true;
      },
    });
    const run = new runtime.SavedLoginRun(scope, convex.client);
    const exportState = jest.fn(async () => DAEMON_STATE);

    const firstOutcome = await run.saveFromHandoff("session_1", exportState);
    expect(firstOutcome).toBe("retryable");
    expect(takeAttempts).toBe(2);
    expect(createCalls).toBe(1);
    expect(finishAttempts).toBe(3);

    const secondOutcome = await run.saveFromHandoff("session_1", exportState);
    expect(secondOutcome).toBe("settled");
    expect(exportState).toHaveBeenCalledTimes(1);
    expect(createCalls).toBe(1);
    expect(convex.calls.at(-1)?.args.result).toEqual({
      status: "saved",
      savedLoginId: "saved_logins:committed",
    });
  });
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
    updated_at: 777,
    envelope: encryptSavedLogin(
      { userId: "user_1", name, origins: [ORIGIN] },
      JSON.stringify(STORED),
    ),
    ...extra,
  });

  function fakeBrowser(landing: string, marker: boolean | null) {
    const loads: Array<{ name: string; state: unknown; masked: boolean }> = [];
    const closed: string[] = [];
    let run: SavedLoginRunType<string> | undefined;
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
      watchSession: () => {},
    };
    return {
      browser,
      loads,
      closed,
      bind: (r: SavedLoginRunType<string>) => (run = r),
    };
  }

  it("reloads only active aliases without swapping duplicate names or counting a second use", async () => {
    let deleted = false;
    const convex = fakeConvex({
      "savedLogins:getForWorker": ({
        savedLoginId,
      }: {
        savedLoginId: string;
      }) =>
        deleted && savedLoginId === "a" ? null : row(savedLoginId, "Admin"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a", "b", "c"] },
      convex.client,
    );
    const fake = fakeBrowser(ORIGIN + "/account", true);
    fake.bind(run);
    await run.load(fake.browser, "first");
    deleted = true;
    const context = await run.load(
      fake.browser,
      "next",
      new Set(["saved-admin", "saved-admin-2"]),
    );
    expect(fake.loads.slice(3).map((l) => l.name)).toEqual(["saved-admin-2"]);
    expect(context).toContain('"saved-admin-2"');
    expect(
      convex.calls.filter((c) => c.name === "savedLogins:recordUseForWorker"),
    ).toHaveLength(3);
    expect(
      events().filter(([name]) => name === "saved_login_loaded"),
    ).toHaveLength(3);
  });

  it.each([
    ["the site signed it out", () => row("a", "alice")],
    [
      "its cookies expired",
      (expired: boolean) =>
        row(
          "a",
          "alice",
          expired
            ? {
                envelope: encryptSavedLogin(
                  { userId: "user_1", name: "alice", origins: [ORIGIN] },
                  JSON.stringify({
                    cookies: [{ ...STORED.cookies[0], expires: 1 }],
                    origins: [],
                  }),
                ),
              }
            : {},
        ),
    ],
  ])(
    "asks for a new sign-in when a reload finds that %s",
    async (_case, stored) => {
      let expired = false;
      const convex = fakeConvex({
        "savedLogins:getForWorker": () => stored(expired),
        "savedLogins:recordUseForWorker": () => null,
      });
      const run = new runtime.SavedLoginRun<string>(
        { ...scope, savedLoginIds: ["a"] },
        convex.client,
      );
      const fake = fakeBrowser(`${ORIGIN}/account`, true);
      fake.bind(run);
      const first = await run.load(fake.browser, "first");
      expect(first).toMatch(/never report.*signed-out page.*finding/is);
      expired = true;
      fake.browser.checkSession = async () => ({
        url: `${ORIGIN}/login`,
        marker: false,
      });
      const context = await run.load(
        fake.browser,
        "next",
        new Set(["saved-alice"]),
      );
      expect(convex.calls.at(-1)?.args).toMatchObject({
        savedLoginId: "a",
        status: "logged_out",
      });
      expect(events().at(-1)).toEqual([
        "saved_login_expired",
        { userId: "user_1" },
      ]);
      expect(context).toContain("the site asked to sign in again");
      expect(context).toMatch(/never report.*signed-out page.*finding/is);
      expectNoValueLogged();
    },
  );

  it.each([429, 503, 403])(
    "keeps a loaded login active as unknown when initial check page returns HTTP %s",
    async (httpStatus) => {
      const convex = fakeConvex({
        "savedLogins:getForWorker": () =>
          row("a", "alice", {
            identity_marker: "Signed in as Alice",
          }),
        "savedLogins:recordUseForWorker": () => null,
      });
      const run = new runtime.SavedLoginRun<string>(
        { ...scope, savedLoginIds: ["a"] },
        convex.client,
      );
      const fake = fakeBrowser(`${ORIGIN}/account`, false);
      fake.browser.checkSession = async () => ({
        url: `${ORIGIN}/account`,
        marker: false,
        status: httpStatus,
      });
      fake.bind(run);
      const context = await run.load(fake.browser, "sandbox-1");
      expect(convex.calls.at(-1)?.args).toMatchObject({
        savedLoginId: "a",
        status: "unknown",
      });
      expect(fake.closed).toHaveLength(0);
      expect(context).toContain("saved-alice");
      expect(context).not.toContain("the site asked to sign in again");
      expectNoValueLogged();
    },
  );

  it("watches the sign-in cookies that reach the check page", async () => {
    const watched: SavedLoginWatch[] = [];
    const cookies = [
      cookie("sid", COOKIE, "app.example.test"),
      cookie("sso", COOKIE, ".example.test"),
      { ...cookie("theme", "dark", "app.example.test"), httpOnly: false },
      { ...cookie("refresh", COOKIE, "app.example.test"), path: "/auth" },
      cookie("other", COOKIE, "login.example.test"),
    ];
    const origins = [ORIGIN, "https://login.example.test"];
    const convex = fakeConvex({
      "savedLogins:getForWorker": () =>
        row("a", "alice", {
          origins,
          envelope: encryptSavedLogin(
            { userId: "user_1", name: "alice", origins },
            JSON.stringify({ cookies, origins: [] }),
          ),
        }),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, true);
    fake.browser.watchSession = (_name, watch) => void watched.push(watch);
    const checkSession = jest.spyOn(fake.browser, "checkSession");
    fake.bind(run);
    await run.load(fake.browser, "sandbox");
    expect(watched).toEqual([
      {
        url: `${ORIGIN}/account`,
        marker: "Signed in",
        cookies: ["sid", "sso"],
        cookiesOnly: true,
        onExpired: expect.any(Function),
      },
    ]);
    // The load check tells whether the browser lists them before any action.
    expect(checkSession.mock.calls[0].slice(2)).toEqual([
      `${ORIGIN}/account`,
      "Signed in",
      ["sid", "sso"],
    ]);
  });

  it("loads each login into its own session and tells the model who is signed in", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": (args: { savedLoginId: string }) =>
        args.savedLoginId === "a"
          ? row("a", "Alice Admin")
          : row("b", "alice admin"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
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
        .map((c) => c.args.expectedUpdatedAt),
    ).toEqual([777, 777]);
    expect(
      convex.calls
        .filter((c) => c.name === "savedLogins:recordUseForWorker")
        .map((c) => c.args.status),
    ).toEqual(["verified", "verified"]);
    expect(events()).toEqual([
      ["saved_login_loaded", { userId: "user_1", status: "verified" }],
      ["saved_login_loaded", { userId: "user_1", status: "verified" }],
    ]);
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
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/login`, false);
    fake.bind(run);
    const context = await run.load(fake.browser, "sandbox");
    expect(fake.closed).toEqual(["saved-alice"]);
    expect(convex.calls.at(-1)?.args.status).toBe("logged_out");
    expect(context).toContain('"alice" was not loaded');
    expect(context).toContain("the site asked to sign in again");
    expect(events()).toEqual([
      ["saved_login_loaded", { userId: "user_1", status: "logged_out" }],
    ]);
    expect(context).not.toContain("Browser session");
  });

  it("records that a login needs a new sign-in when every cookie has expired, without loading it", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": () =>
        row("a", "alice", {
          envelope: encryptSavedLogin(
            { userId: "user_1", name: "alice", origins: [ORIGIN] },
            JSON.stringify({
              cookies: [
                { ...cookie("sid", COOKIE, "app.example.test"), expires: 1 },
              ],
              origins: [],
            }),
          ),
        }),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, true);
    fake.bind(run);
    const checkSession = jest.spyOn(fake.browser, "checkSession");
    const context = await run.load(fake.browser, "sandbox");
    expect(
      convex.calls
        .filter((c) => c.name === "savedLogins:recordUseForWorker")
        .map((c) => c.args),
    ).toEqual([
      {
        serviceKey: "PRIVATE_SERVICE_KEY",
        userId: "user_1",
        savedLoginId: "a",
        status: "logged_out",
        expectedUpdatedAt: 777,
      },
    ]);
    // Either browser call would boot the protected VM.
    expect(fake.loads).toEqual([]);
    expect(checkSession).not.toHaveBeenCalled();
    expect(context).toContain("1 selected login(s) could not be loaded");
    expect(events()).toEqual([
      [
        "saved_login_load_failed",
        { userId: "user_1", code: "nothing_to_save", stage: "filter" },
      ],
    ]);
    expectNoValueLogged();
  });

  it("closes a policy-blocked login and records its status as unknown", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": () => row("a", "alice"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, true);
    fake.browser.checkSession = async () => ({
      url: null,
      marker: false,
      blocked: true,
    });
    fake.bind(run);
    const context = await run.load(fake.browser, "sandbox");
    expect(fake.closed).toEqual(["saved-alice"]);
    expect(convex.calls.at(-1)?.args.status).toBe("unknown");
    expect(events()).toEqual([
      ["saved_login_loaded", { userId: "user_1", status: "unknown" }],
    ]);
    expect(context).toContain('"alice" was not loaded');
    expect(context).toContain("navigation policy blocked");
    expect(context).not.toContain("sign in again");
    expect(context).not.toContain("Browser session");
  });

  it("keeps an unblocked login available when its identity is unconfirmed", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": () => row("a", "alice"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, null);
    fake.bind(run);
    const context = await run.load(fake.browser, "sandbox");
    expect(convex.calls.at(-1)?.args.status).toBe("unknown");
    expect(fake.closed).toEqual([]);
    expect(context).toContain('Browser session "saved-alice"');
    expect(context).toContain("not confirmed");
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
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a", "b"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/account`, true);
    fake.bind(run);
    expect(await run.load(fake.browser, "sandbox")).toContain(
      "2 selected login(s) could not be loaded",
    );
    expect(fake.loads).toEqual([]);
    expect(events()).toEqual([
      [
        "saved_login_load_failed",
        { userId: "user_1", code: "not_found", stage: "fetch" },
      ],
      [
        "saved_login_load_failed",
        { userId: "user_1", code: "failed", stage: "open" },
      ],
    ]);
    expect(logged).toContain(
      "[saved-logins] load skipped: failed (stage: open)",
    );
    expectNoValueLogged();
  });

  // Same diagnostics as a save: a worker without its keyring must not look
  // like a tampered envelope in the run log.
  it.each([
    [
      "the worker has no keyring",
      () => {
        delete process.env.SAVED_LOGIN_KEYS;
      },
      async () => {},
      { stage: "keys" },
      "(stage: keys)",
    ],
    [
      "the load command exits non-zero",
      () => {},
      async () => {
        throw new SavedLoginStateError("failed", 2);
      },
      { stage: "load", exit_code: 2 },
      "(stage: load, exit 2)",
    ],
  ] as const)(
    "names the failing load stage when %s",
    async (_case, arrange, loadSessionState, detail, suffix) => {
      const stored = row("a", "alice");
      const keys = process.env.SAVED_LOGIN_KEYS;
      arrange();
      try {
        const convex = fakeConvex({
          "savedLogins:getForWorker": () => stored,
        });
        const run = new runtime.SavedLoginRun<string>(
          { ...scope, savedLoginIds: ["a"] },
          convex.client,
        );
        const fake = fakeBrowser(`${ORIGIN}/account`, true);
        fake.browser.loadSessionState = loadSessionState;
        fake.bind(run);
        expect(await run.load(fake.browser, "sandbox")).toContain(
          "1 selected login(s) could not be loaded",
        );
        expect(events()).toEqual([
          [
            "saved_login_load_failed",
            { userId: "user_1", code: "failed", ...detail },
          ],
        ]);
        expect(logged).toContain(
          `[saved-logins] load skipped: failed ${suffix}`,
        );
        expectNoValueLogged();
      } finally {
        process.env.SAVED_LOGIN_KEYS = keys;
      }
    },
  );

  it("adds no context when nothing was selected", () => {
    expect(runtime.savedLoginRunContext([], [], 0)).toBeUndefined();
  });

  it("keeps generated session aliases within Linux's 107-byte socket path limit", () => {
    const taken = new Set<string>();
    const longName = "a".repeat(60);
    const first = runtime.sessionNameFor(longName, taken);
    const second = runtime.sessionNameFor(longName, taken);
    expect(first).not.toBe(second);
    const socketDir = `/dev/shm/hackerai-browser-${"a".repeat(24)}/sockets`;
    for (const alias of [first, second]) {
      const fullPath = `${socketDir}/${alias}.sock`;
      expect(Buffer.byteLength(fullPath, "utf8")).toBeLessThanOrEqual(107);
    }
  });

  it("reports close failure separately when a logged_out browser cannot be closed", async () => {
    const convex = fakeConvex({
      "savedLogins:getForWorker": () => row("a", "Expired Admin"),
      "savedLogins:recordUseForWorker": () => null,
    });
    const run = new runtime.SavedLoginRun<string>(
      { ...scope, savedLoginIds: ["a"] },
      convex.client,
    );
    const fake = fakeBrowser(`${ORIGIN}/login`, false);
    fake.browser.closeSession = async () => {
      throw new Error("close timed out");
    };
    fake.bind(run);
    const context = await run.load(fake.browser, "sandbox");
    expect(context).toContain("could not be loaded");
    expect(context).not.toContain("was not loaded: the site asked");
    expect(context).not.toContain("saved-expired-admin");
    expect(events()).toContainEqual([
      "saved_login_load_failed",
      { userId: "user_1", code: "close_failed", stage: "close" },
    ]);
    expect(logged).toContain(
      "[saved-logins] load skipped: close_failed (stage: close)",
    );
  });
});
