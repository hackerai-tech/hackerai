/** @jest-environment node */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { NextRequest } from "next/server";
import { decryptSavedLogin } from "../crypto";

// End-to-end test from POST /api/agent/browser/[sessionId] (replaceSavedLoginId)
// through convex/browserHandoffs -> SavedLoginRun.saveFromHandoff ->
// convex/savedLogins.createForWorker -> finishLoginSaveForWorker.

jest.mock("next/server", () => ({
  after: jest.fn(),
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));
jest.mock("@/convex/lib/serviceFunctions", () => ({
  internalMutation: jest.fn((config: unknown) => config),
  mutation: jest.fn((config: unknown) => config),
  query: jest.fn((config: unknown) => config),
}));
jest.mock("@/convex/lib/utils", () => ({
  validateServiceKey: jest.fn((key: string) => {
    if (key !== "service-key") throw new Error("Unauthorized");
  }),
}));
jest.mock("@/convex/_generated/api", () => ({
  api: {
    browserHandoffs: new Proxy(
      {},
      { get: (_target, name) => `browserHandoffs:${String(name)}` },
    ),
    savedLogins: new Proxy(
      {},
      { get: (_target, name) => `savedLogins:${String(name)}` },
    ),
  },
  internal: {
    savedLogins: {
      clearDeletedSavedLoginFromChats: "clearDeletedSavedLoginFromChats",
    },
  },
}));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: async () => "user_1",
}));
jest.mock("@/lib/saved-logins/shared/policy", () => ({
  isSavedTestLoginsEnabled: async () => true,
}));
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => true,
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    flush: jest.fn(),
  },
}));
jest.mock("@/lib/ai/browser-handoff/server", () => ({
  BrowserPreviewRefreshDeferred: class extends Error {},
  BrowserPreviewUnavailable: class extends Error {
    constructor(readonly state: string) {
      super(state);
    }
  },
  browserCaptureFailureContext: () => ({}),
  browserInputFailureContext: () => ({}),
  browserPauseFailureContext: () => undefined,
  browserRelayRenewFailureContext: () => ({}),
  browserRelayStopFailureContext: () => ({}),
  captureBrowserFrame: async () => ({
    image: "data:image/png;base64,ok",
    capturedAt: Date.now(),
    browserSessionName: "default",
  }),
  connectBrowserSandbox: async () => ({ sandboxId: "sbx_1" }),
  getActiveBrowserSessionName: async () => "default",
  getPrivateStreamPort: async () => 9222,
  renewBrowserRelay: async () => undefined,
  resizeBrowserViewport: async () => ({ image: "ok" }),
  sendBrowserInput: async () => undefined,
  setAgentBrowserPaused: async () => undefined,
  startBrowserRelay: async () => "https://relay.example.test",
  stopBrowserRelays: async () => undefined,
}));

type ConvexHandler = {
  handler: (ctx: unknown, args: Record<string, unknown>) => Promise<unknown>;
};

let dispatchConvex: (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: (name: string, args: Record<string, unknown>) =>
      dispatchConvex(name, args),
    mutation: (name: string, args: Record<string, unknown>) =>
      dispatchConvex(name, args),
  }),
}));

const originalEnv = { ...process.env };
process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";

const browserHandoffs = require("@/convex/browserHandoffs") as Record<
  string,
  ConvexHandler
>;
const savedLogins = require("@/convex/savedLogins") as Record<
  string,
  ConvexHandler
>;
const { POST } =
  require("@/app/api/agent/browser/[sessionId]/route") as typeof import("@/app/api/agent/browser/[sessionId]/route");
const { SavedLoginRun } = require("../runtime") as typeof import("../runtime");

type Row = { _id: string; [key: string]: unknown };

function createMemoryDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = {
    browser_handoffs: [],
    chats: [],
    projects: [],
    saved_logins: [],
    saved_login_envelopes: [],
  };
  for (const [table, rows] of Object.entries(seed)) {
    tables[table] = rows.map((row) => ({ ...row }));
  }
  let seq = 0;
  const findById = (id: string) => {
    for (const [table, rows] of Object.entries(tables)) {
      const idx = rows.findIndex((row) => row._id === id);
      if (idx !== -1) return { table, rows, idx };
    }
    return null;
  };
  const db = {
    normalizeId: (table: string, id: string) =>
      typeof id === "string" && id.startsWith(`${table}:`) ? id : null,
    get: async (id: string) => {
      const hit = findById(id);
      return hit ? { ...hit.rows[hit.idx] } : null;
    },
    insert: async (table: string, doc: Record<string, unknown>) => {
      const _id = `${table}:new_${++seq}`;
      (tables[table] ??= []).push({ _id, ...doc });
      return _id;
    },
    patch: async (id: string, patch: Record<string, unknown>) => {
      const hit = findById(id);
      if (!hit) throw new Error(`Missing row ${id}`);
      const next = { ...hit.rows[hit.idx], ...patch };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
      }
      hit.rows[hit.idx] = next;
    },
    replace: async (id: string, doc: Record<string, unknown>) => {
      const hit = findById(id);
      if (!hit) throw new Error(`Missing row ${id}`);
      hit.rows[hit.idx] = { _id: id, ...doc };
    },
    delete: async (id: string) => {
      const hit = findById(id);
      if (hit) hit.rows.splice(hit.idx, 1);
    },
    query: (table: string) => {
      const predicates: Array<(row: Row) => boolean> = [];
      const runner = {
        withIndex: (
          _index: string,
          cb?: (q: { eq: (field: string, value: unknown) => unknown }) => void,
        ) => {
          const q = {
            eq: (field: string, value: unknown) => {
              predicates.push((row) => row[field] === value);
              return q;
            },
          };
          cb?.(q);
          return runner;
        },
        order: () => runner,
        first: async () => {
          const hit = (tables[table] ?? []).find((row) =>
            predicates.every((fn) => fn(row)),
          );
          return hit ? { ...hit } : null;
        },
        unique: async () => {
          const hits = (tables[table] ?? []).filter((row) =>
            predicates.every((fn) => fn(row)),
          );
          return hits[0] ? { ...hits[0] } : null;
        },
        take: async (n: number) =>
          (tables[table] ?? [])
            .filter((row) => predicates.every((fn) => fn(row)))
            .slice(0, n)
            .map((row) => ({ ...row })),
      };
      return runner;
    },
  };
  return {
    tables,
    ctx: { db, scheduler: { runAfter: jest.fn(async () => undefined) } },
  };
}

const SESSION_ID = "a".repeat(32);
const GRANT = "g".repeat(32);
const REQUEST_ID = "11111111-2222-3333-4444-555555555555";
const ORIGIN = "https://the-internet.herokuapp.com";
const KEYS = JSON.stringify({ active: "k1", keys: { k1: "1".repeat(64) } });

beforeEach(() => {
  process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
  process.env.SAVED_LOGIN_KEYS = KEYS;
});

afterEach(() => {
  process.env.CONVEX_SERVICE_ROLE_KEY = originalEnv.CONVEX_SERVICE_ROLE_KEY;
  process.env.SAVED_LOGIN_KEYS = originalEnv.SAVED_LOGIN_KEYS;
});

function setupPipeline(seed: Record<string, Row[]>) {
  const memory = createMemoryDb(seed);
  dispatchConvex = async (name, args) => {
    const [ns, fn] = name.split(":");
    const mod = ns === "browserHandoffs" ? browserHandoffs : savedLogins;
    const target = mod[fn];
    if (!target) throw new Error(`Unknown Convex function ${name}`);
    return target.handler(memory.ctx, args);
  };
  const client = () => ({
    query: (name: unknown, args: Record<string, unknown>) =>
      dispatchConvex(String(name), args),
    mutation: (name: unknown, args: Record<string, unknown>) =>
      dispatchConvex(String(name), args),
  });
  return { memory, client };
}

function resumeRequest(saveLogin: Record<string, unknown>) {
  return new Request(
    `https://app.example.test/api/agent/browser/${SESSION_ID}`,
    {
      method: "POST",
      headers: {
        origin: "https://app.example.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        action: "resume",
        grant: GRANT,
        browserSessionName: "default",
        requestId: REQUEST_ID,
        note: "",
        saveLogin,
      }),
    },
  ) as unknown as NextRequest;
}

describe("Sign in again end-to-end: route -> handoff -> worker -> createForWorker", () => {
  const baseSeed = () => ({
    chats: [
      {
        _id: "chats:1",
        id: "chat_existing",
        user_id: "user_1",
        saved_login_ids: ["saved_logins:existing"],
      },
      {
        _id: "chats:2",
        id: "chat_reauth",
        user_id: "user_1",
        active_trigger_run_id: "run_1",
      },
    ],
    saved_logins: [
      {
        _id: "saved_logins:existing",
        user_id: "user_1",
        scope: "personal",
        name: "Tomsmith Demo",
        account_role: "User",
        origins: [ORIGIN],
        check_path: "/secure",
        identity_marker: "Welcome",
        status: "logged_out",
        cookie_count: 1,
        storage_origin_count: 0,
        state_bytes: 120,
        created_at: 1000,
        updated_at: 1000,
      },
    ],
    saved_login_envelopes: [
      {
        _id: "saved_login_envelopes:old",
        user_id: "user_1",
        saved_login_id: "saved_logins:existing",
        envelope: "v2.k1.old",
      },
    ],
    browser_handoffs: [
      {
        _id: "browser_handoffs:1",
        session_id: SESSION_ID,
        user_id: "user_1",
        chat_id: "chat_reauth",
        run_id: "run_1",
        agent_id: "parent",
        sandbox_id: "sbx_1",
        directory: "/dev/shm/hackerai-browser-000000000000000000000000",
        state: "human",
        grant: GRANT,
        grant_expires_at: Date.now() + 60_000,
        controlled_session_name: "default",
        run_active: true,
        accepts_login_saves: true,
        isolated_browser: true,
        expires_at: Date.now() + 300_000,
        updated_at: Date.now(),
      },
    ],
  });

  it("updates the existing saved login in place with the same id and keeps existing chats working", async () => {
    const { memory, client } = setupPipeline(baseSeed());
    const routeResponse = await POST(
      resumeRequest({
        name: "Tomsmith Demo",
        accountRole: "User",
        origins: [ORIGIN],
        checkPath: "/secure",
        identityMarker: "Welcome to the Secure Area",
        scope: "personal",
        replaceSavedLoginId: "saved_logins:existing",
      }),
      { params: Promise.resolve({ sessionId: SESSION_ID }) },
    );
    expect(routeResponse.status).toBe(200);
    expect(await routeResponse.json()).toMatchObject({
      state: "agent",
      loginSave: "requested",
    });

    const newCookie = "fresh-session-token-9b3e";
    const run = new SavedLoginRun(
      {
        userId: "user_1",
        serviceKey: "service-key",
        savedLoginIds: [],
      },
      client as never,
    );
    await run.saveFromHandoff(SESSION_ID, async () => ({
      cookies: [
        {
          name: "rack.session",
          value: newCookie,
          domain: "the-internet.herokuapp.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
        },
      ],
      origins: [],
    }));

    // Same id and slot replaced in place; old envelope replaced by the new one.
    expect(memory.tables.saved_logins).toHaveLength(1);
    expect(memory.tables.saved_logins[0]).toMatchObject({
      _id: "saved_logins:existing",
      name: "Tomsmith Demo",
      identity_marker: "Welcome to the Secure Area",
      status: "unknown",
      created_at: 1000,
    });
    expect(memory.tables.saved_login_envelopes).toHaveLength(1);
    expect(memory.tables.saved_login_envelopes[0].saved_login_id).toBe(
      "saved_logins:existing",
    );
    expect(memory.tables.saved_login_envelopes[0].envelope).not.toBe(
      "v2.k1.old",
    );
    expect(memory.tables.browser_handoffs[0].login_save_result).toMatchObject({
      status: "saved",
      saved_login_id: "saved_logins:existing",
    });

    // Existing chat still selects saved_logins:existing and opens the new cookie.
    expect(memory.tables.chats[0].saved_login_ids).toEqual([
      "saved_logins:existing",
    ]);
    const loaded = (await dispatchConvex("savedLogins:getForWorker", {
      serviceKey: "service-key",
      userId: "user_1",
      savedLoginId: "saved_logins:existing",
    })) as { envelope: string; name: string; origins: string[] };
    const opened = JSON.parse(
      decryptSavedLogin(
        { userId: "user_1", name: loaded.name, origins: loaded.origins },
        loaded.envelope,
      ),
    );
    expect(opened.cookies[0].value).toBe(newCookie);
  });

  it("reports not_found instead of failed when the target login is deleted before the worker writes", async () => {
    const { memory, client } = setupPipeline(baseSeed());
    const routeResponse = await POST(
      resumeRequest({
        name: "Tomsmith Demo",
        accountRole: "User",
        origins: [ORIGIN],
        scope: "personal",
        replaceSavedLoginId: "saved_logins:existing",
      }),
      { params: Promise.resolve({ sessionId: SESSION_ID }) },
    );
    expect(routeResponse.status).toBe(200);

    // Target login is deleted after resume enqueued the save, before the worker runs.
    memory.tables.saved_logins.length = 0;
    memory.tables.saved_login_envelopes.length = 0;

    const run = new SavedLoginRun(
      {
        userId: "user_1",
        serviceKey: "service-key",
        savedLoginIds: [],
      },
      client as never,
    );
    await run.saveFromHandoff(SESSION_ID, async () => ({
      cookies: [
        {
          name: "rack.session",
          value: "fresh-session-token-deleted",
          domain: "the-internet.herokuapp.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
        },
      ],
      origins: [],
    }));

    expect(memory.tables.saved_logins).toHaveLength(0);
    expect(memory.tables.browser_handoffs[0].login_save_result).toMatchObject({
      status: "failed",
      code: "not_found",
    });
  });
});
