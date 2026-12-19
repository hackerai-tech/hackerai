/** @jest-environment node */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { getFunctionName } from "convex/server";
import { NextRequest, NextResponse } from "next/server";
import { v5 as uuidv5 } from "uuid";
import { api } from "@/convex/_generated/api";
import { authSessionBinding } from "@/lib/auth/session-binding";

/**
 * HAC-275 end to end on the server: the worker records a lost-connection
 * stop, the Desktop reports its return, and the route decides through the
 * real Convex decision record. Only Convex storage, auth, PostHog and the
 * Agent start/cancel handlers are replaced. The fake database runs one
 * mutation at a time, as Convex transactions do.
 *
 * Sign-in sessions are synthetic IDs. Convex sees one as the verified token's
 * `sid`, and the web routes as AuthKit's validated `sessionId`; each side
 * derives the binding itself, as in production.
 */

jest.mock("@/convex/lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("@/convex/lib/utils", () => ({
  validateServiceKey: (key: string) => {
    if (key !== "service-key") throw new Error("Unauthorized");
  },
}));

type Row = Record<string, unknown> & { _id: string };
const tables: Record<string, Row[]> = {};
let nextId = 0;

function index(table: string) {
  return {
    withIndex: (name: string, build?: (q: unknown) => unknown) => {
      const equals: Record<string, unknown> = {};
      const ranges: Array<(row: Row) => boolean> = [];
      const bounds: string[] = [];
      const q = {
        eq(field: string, value: unknown) {
          equals[field] = value;
          return q;
        },
        gt(field: string, value: number) {
          bounds.push(`${field}>${value}`);
          ranges.push(
            (row) =>
              typeof row[field] === "number" && (row[field] as number) > value,
          );
          return q;
        },
        lte(field: string, value: number) {
          bounds.push(`${field}<=${value}`);
          ranges.push(
            (row) =>
              typeof row[field] === "number" && (row[field] as number) <= value,
          );
          return q;
        },
      };
      build?.(q);
      const matches = (row: Row) =>
        Object.entries(equals).every(([key, value]) => row[key] === value) &&
        ranges.every((range) => range(row));
      let direction: "asc" | "desc" | undefined;
      // Every row in index order, including rows outside this range.
      const ordered = () => {
        const all = [...(tables[table] ?? [])];
        if (direction)
          all.sort(
            (a, b) =>
              (Number(a.stopped_at ?? a._creationTime) -
                Number(b.stopped_at ?? b._creationTime)) *
              (direction === "desc" ? -1 : 1),
          );
        return all;
      };
      const rows = () => ordered().filter(matches);
      const result = {
        order(value: "asc" | "desc") {
          direction = value;
          return result;
        },
        // A Convex cursor is a position in the index: rows that leave the
        // range between pages do not shift the next page. It is valid only
        // for the index range it was read from.
        paginate: async ({
          cursor,
          numItems,
        }: {
          cursor: string | null;
          numItems: number;
        }) => {
          const range = JSON.stringify([name, equals, bounds, direction]);
          let after: string | null = null;
          if (cursor) {
            const position = JSON.parse(cursor) as {
              range: string;
              after: string | null;
            };
            if (position.range !== range) throw new Error("InvalidCursor");
            after = position.after;
          }
          const all = ordered();
          const start = after
            ? all.findIndex((row) => row._id === after) + 1
            : 0;
          const rest = all.slice(start).filter(matches);
          const page = rest.slice(0, numItems);
          return {
            page,
            isDone: rest.length <= numItems,
            continueCursor: JSON.stringify({
              range,
              after: page.at(-1)?._id ?? after,
            }),
          };
        },
        first: async () => rows()[0] ?? null,
        unique: async () => {
          const found = rows();
          if (found.length > 1) throw new Error("not unique");
          return found[0] ?? null;
        },
        take: async (count: number) => rows().slice(0, count),
        collect: async () => rows(),
        async *[Symbol.asyncIterator]() {
          yield* rows();
        },
      };
      return result;
    },
  };
}

const db = {
  query: index,
  insert: async (table: string, value: Record<string, unknown>) => {
    const _id = `${table}-${++nextId}`;
    (tables[table] ??= []).push({ _id, ...value });
    return _id;
  },
  get: async (id: string) =>
    Object.values(tables)
      .flat()
      .find((row) => row._id === id) ?? null,
  patch: async (id: string, value: Record<string, unknown>) => {
    const row = Object.values(tables)
      .flat()
      .find((entry) => entry._id === id);
    if (!row) throw new Error("missing row");
    Object.assign(row, value);
  },
};

// Convex runs mutations as serializable transactions; model that with a queue.
let transaction: Promise<unknown> = Promise.resolve();
/** Calls that fail before committing, by function name, counted down. */
const failures: Record<string, number> = {};
/** Responses from an older Convex deployment, by function name. */
const legacyResponses: Record<string, unknown> = {};
/** Holds the next call of one Convex function until released. */
let hold:
  { name: string; reached: () => void; release: Promise<void> } | undefined;
async function call(
  reference: unknown,
  args: Record<string, unknown>,
  subject?: string,
) {
  const [moduleName, name] = getFunctionName(reference as never).split(":");
  if (moduleName !== "agentLocalAutoContinues")
    throw new Error(`unexpected Convex call ${moduleName}`);
  if (hold?.name === name) {
    const { reached, release } = hold;
    hold = undefined;
    reached();
    await release;
  }
  if (failures[name]) {
    failures[name]--;
    throw new Error("Convex unavailable");
  }
  if (name in legacyResponses) return legacyResponses[name];
  const handlers = require("@/convex/agentLocalAutoContinues") as Record<
    string,
    { handler: (ctx: unknown, args: unknown) => Promise<unknown> }
  >;
  const run = transaction.then(() =>
    handlers[name].handler(
      {
        db,
        auth: {
          getUserIdentity: async () =>
            subject ? { subject, sid: mockSessionId() } : null,
        },
      },
      args,
    ),
  );
  transaction = run.catch(() => undefined);
  return run;
}

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation: call, query: call }),
  createIsolatedConvexClient: () => ({ mutation: call }),
  setConvexUrl: () => undefined,
}));

const mockUserId = jest.fn(() => "owner");
/** The signed-in session of every request and Convex call; none when undefined. */
const mockSessionId = jest.fn<() => string | undefined>(() => SIGN_IN_A);
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: async (
    _req: unknown,
    _onPhase: unknown,
    _onAuthKitPhase: unknown,
    options?: { sessionBinding?: boolean },
  ) => {
    const binding = options?.sessionBinding
      ? await (
          jest.requireActual("@/lib/auth/session-binding") as {
            authSessionBinding: (id: unknown) => Promise<string | undefined>;
          }
        ).authSessionBinding(mockSessionId())
      : undefined;
    return {
      userId: mockUserId(),
      ...(binding !== undefined && { authSessionBinding: binding }),
    };
  },
}));

const mockCapture = jest.fn();
const mockPostHogClient = jest.fn<() => unknown>();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => mockPostHogClient(),
}));

const { createLocalAutoContinuePost, cancelLocalAutoContinuesForChat } =
  require("@/lib/api/local-auto-continue-route") as typeof import("@/lib/api/local-auto-continue-route");
const { recordLocalAutoContinueStop } =
  require("@/trigger/agent-local-auto-continue") as typeof import("@/trigger/agent-local-auto-continue");
const { LocalConnectionLostError } =
  require("@/lib/chat/local-connection-stop") as typeof import("@/lib/chat/local-connection-stop");
const {
  localAutoContinueMessageId,
  localAutoContinueStopEligibility,
  STOPPED_RUN_ID,
} =
  require("@/lib/chat/local-auto-continue") as typeof import("@/lib/chat/local-auto-continue");

const STOPPED_CONNECTION = "0b8a3f2e-6a3c-4c1e-9d3e-0f1a2b3c4d5e";
// Synthetic WorkOS session IDs: the stopped run's, and a later sign-in.
const SIGN_IN_A = "session_fixture_a";
const SIGN_IN_B = "session_fixture_b";
let BINDING_A: string;
let BINDING_B: string;
const LAUNCH = "a".repeat(32);
const NOW = 1_800_000_000_000;
let now = NOW;

function connection(
  connectionId: string,
  overrides: Record<string, unknown> = {},
) {
  (tables.local_sandbox_connections ??= []).push({
    _id: `connection-${connectionId}`,
    connection_id: connectionId,
    user_id: "owner",
    registration_origin: "desktop",
    environment_id: "computer-1",
    native_launch_id: LAUNCH,
    native_page_generation: 0,
    status: "connected",
    auth_session_binding: BINDING_A,
    ...overrides,
  });
}

function stoppedChat(overrides: Record<string, unknown> = {}) {
  tables.chats = [
    {
      _id: "chat-row",
      id: "chat",
      user_id: "owner",
      finish_reason: "local-connection-lost",
      last_run_finished_at: now,
      ...overrides,
    },
  ];
}

const payload = {
  chatId: "chat",
  userId: "owner",
  subscription: "pro",
  messages: [],
  baseTodos: [],
  sandboxPreference: "desktop",
  agentPermissionMode: "full_access",
  selectedModel: "auto",
  userLocation: {},
} as never;

/** The worker's report; the run was created a minute before it stopped. */
function recordStop(
  stoppedRunId = "run_stopped",
  reason: string = "selected_host_recovery_expired",
  usageLimited = false,
) {
  return recordLocalAutoContinueStop({
    payload,
    stoppedRunId,
    runStartedAt: now - 60_000,
    stopCause: new LocalConnectionLostError(reason as never, {
      connectionId: STOPPED_CONNECTION,
    }),
    usageLimited,
  });
}

/** The Agent start route: the new run owns the chat before it responds. */
function startedRun(runId = "run_continued") {
  tables.chats[0].active_trigger_run_id = runId;
  return NextResponse.json({ runId });
}

const startAgent = jest.fn<(req: NextRequest) => Promise<Response>>();
const cancelAgent = jest.fn<(req: NextRequest) => Promise<Response>>();
const POST = createLocalAutoContinuePost({
  startAgent,
  cancelAgent,
  sleep: async () => undefined,
});

const report = (connectionId = "returned-connection") =>
  POST(
    new NextRequest("http://localhost/api/agent/local-auto-continue", {
      method: "POST",
      headers: { cookie: "session=fixture", "x-vercel-ip-country": "US" },
      body: JSON.stringify({ action: "return", connectionId }),
    }),
  );

/** What the chat page reads to show "Your computer is back — continuing". */
const chatNotice = () =>
  (
    require("@/convex/agentLocalAutoContinues") as Record<
      string,
      { handler: (ctx: unknown, args: unknown) => Promise<unknown> }
    >
  ).getForChat.handler(
    {
      db,
      auth: {
        getUserIdentity: async () => ({
          subject: "owner",
          sid: mockSessionId(),
        }),
      },
    },
    { chatId: "chat" },
  );

const startBodies = async () =>
  Promise.all(startAgent.mock.calls.map(([req]) => req.clone().json()));

type CapturedEvent = {
  event: string;
  uuid: string;
  properties: Record<string, unknown>;
};
const captured = (name: string) =>
  mockCapture.mock.calls
    .map(([event]) => event as CapturedEvent)
    .filter((event) => event.event === name);
const events = (name: string) =>
  captured(name).map((event) => event.properties);
/** Version 1's event ID derivation, kept so releases dedupe one stop. */
const stopEventId = (key: string[]) => uuidv5(JSON.stringify(key), uuidv5.URL);

/** A message saved in the stopped chat after its stop. */
function messageSince(role: "user" | "assistant", at = now + 1) {
  (tables.messages ??= []).push({
    _id: `message-${++nextId}`,
    _creationTime: at,
    id: `message-${nextId}`,
    chat_id: "chat",
    user_id: "owner",
    role,
  });
}

const cancelReport = (
  reason: "environment_switched" | "user_stop",
  actionId?: string,
) =>
  POST(
    new NextRequest("http://localhost/api/agent/local-auto-continue", {
      method: "POST",
      body: JSON.stringify({
        action: "cancel",
        chatId: "chat",
        reason,
        ...(actionId && { actionId }),
      }),
    }),
  );

beforeEach(async () => {
  BINDING_A = (await authSessionBinding(SIGN_IN_A))!;
  BINDING_B = (await authSessionBinding(SIGN_IN_B))!;
  mockSessionId.mockReset().mockReturnValue(SIGN_IN_A);
  for (const key of Object.keys(tables)) delete tables[key];
  for (const key of Object.keys(failures)) delete failures[key];
  for (const key of Object.keys(legacyResponses)) delete legacyResponses[key];
  hold = undefined;
  now = NOW;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
  mockCapture.mockReset();
  mockPostHogClient.mockReset().mockReturnValue({
    capture: mockCapture,
    shutdown: async () => undefined,
  });
  startAgent.mockReset().mockImplementation(async () => startedRun());
  cancelAgent.mockReset().mockResolvedValue(NextResponse.json({}));
  // The stopped connection, and the same Desktop session registering again.
  connection(STOPPED_CONNECTION, { status: "disconnected" });
  connection("returned-connection");
  stoppedChat();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("automatic continuation after a Desktop comes back", () => {
  it("continues an unreconciled-command stop once its session returns", async () => {
    await recordStop("run_stopped", "desktop_command_unreconciled");
    await report();

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({ outcome: "started" }),
    ]);
  });

  it("starts one continuation however many reports of the return arrive", async () => {
    await recordStop();
    const responses = await Promise.all([report(), report(), report()]);

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(startAgent).toHaveBeenCalledTimes(1);
    const [body] = await startBodies();
    // The manual Resume request shape, with the stopped run's settings and
    // a message ID that makes any retry dedupe to the same Trigger run.
    expect(body).toMatchObject({
      chatId: "chat",
      isAutoContinue: true,
      localAutoContinue: { stoppedRunId: "run_stopped" },
      // The computer that came back, never any connected Desktop.
      sandboxPreference: "desktop-environment:computer-1",
      agentPermissionMode: "full_access",
      selectedModel: "auto",
      messages: [{ id: localAutoContinueMessageId("run_stopped") }],
    });
    expect(startAgent.mock.calls[0][0].headers.get("cookie")).toBe(
      "session=fixture",
    );
    // Content-free and unattributed to the retired experiment. Version 2
    // marks the rolled-out behavior; the UUIDs are derived from the stop
    // exactly as version 1 derived them, so monitoring dedupes retried and
    // cross-release reports of one stop.
    const [exposure] = captured("agent_local_auto_continue_exposed");
    const [outcome] = captured("agent_local_auto_continue_outcome");
    expect(captured("agent_local_auto_continue_exposed")).toHaveLength(1);
    expect(captured("agent_local_auto_continue_outcome")).toHaveLength(1);
    expect(exposure).toEqual({
      distinctId: "owner",
      event: "agent_local_auto_continue_exposed",
      uuid: stopEventId(["agent_local_auto_continue_exposed", "run_stopped"]),
      properties: {
        telemetry_version: 2,
        chat_id: "chat",
        stopped_run_id: "run_stopped",
        local_stop_reason: "selected_host_recovery_expired",
        stop_age_ms: 0,
        exposure_surface: "desktop_return",
        $geoip_disable: true,
        $process_person_profile: false,
      },
    });
    expect(outcome).toEqual({
      distinctId: "owner",
      event: "agent_local_auto_continue_outcome",
      uuid: stopEventId([
        "agent_local_auto_continue_outcome",
        "run_stopped",
        "started",
      ]),
      properties: {
        telemetry_version: 2,
        chat_id: "chat",
        stopped_run_id: "run_stopped",
        local_stop_reason: "selected_host_recovery_expired",
        stop_age_ms: 0,
        outcome: "started",
        continued_run_id: "run_continued",
        $geoip_disable: true,
        $process_person_profile: false,
      },
    });

    expect(await chatNotice()).toEqual({
      state: "started",
      stoppedRunId: "run_stopped",
      continuedRunId: "run_continued",
    });

    // A later reconnect of the same session finds nothing left to continue.
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("honors an account's manual Resume preference before exposing or starting a continuation", async () => {
    const preference = api.agentLocalAutoContinues;
    await recordStop();
    await call(
      preference.setManualResumePreference,
      { required: true },
      "owner",
    );
    expect(await call(preference.getManualResumePreference, {}, "owner")).toBe(
      true,
    );
    expect(await call(preference.getManualResumePreference, {}, "other")).toBe(
      false,
    );

    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_exposed")).toEqual([]);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({ outcome: "manual", reason: "user_opt_out" }),
    ]);
    expect(await chatNotice()).toBeNull();
  });

  it("refuses a claimed start when the user requires manual Resume before admission", async () => {
    const continuation = api.agentLocalAutoContinues;
    const claim = {
      serviceKey: "service-key",
      stoppedRunId: "run_stopped",
      authSessionBinding: BINDING_A,
    };
    await recordStop();
    await call(continuation.claimReturn, {
      ...claim,
      userId: "owner",
      connectionId: "returned-connection",
      variant: "test",
    });
    expect(await call(continuation.getClaim, claim)).toMatchObject({
      userId: "owner",
    });

    await call(
      continuation.setManualResumePreference,
      { required: true },
      "owner",
    );

    expect(await call(continuation.getClaim, claim)).toBeNull();
    expect(await chatNotice()).toBeNull();
  });

  it.each([
    ["not configured", () => mockPostHogClient.mockReturnValue(null)],
    [
      "failing",
      () =>
        mockCapture.mockImplementation(() => {
          throw new Error("PostHog unavailable");
        }),
    ],
  ])("continues once when analytics is %s", async (_name, breakAnalytics) => {
    breakAnalytics();
    await recordStop();
    const responses = await Promise.all([report(), report()]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(await chatNotice()).toEqual({
      state: "started",
      stoppedRunId: "run_stopped",
      continuedRunId: "run_continued",
    });
  });

  it("does not continue for another computer or a relaunch of this one", async () => {
    connection("other-computer", {
      environment_id: "computer-2",
      native_launch_id: "b".repeat(32),
    });
    connection("relaunched", { native_launch_id: "c".repeat(32) });
    await recordStop();

    await report("other-computer");
    expect(events("agent_local_auto_continue_outcome")).toEqual([]);
    await report("relaunched");
    // The original session can never return after its launch was replaced.
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_exposed")).toEqual([]);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "ineligible",
        reason: "session_replaced",
      }),
    ]);
  });

  it.each([
    ["selected_host_ended", false, "intentional_stop"],
    ["desktop_session_replaced", false, "session_replaced"],
    ["desktop_session_unverified", false, "session_unverified"],
    ["observer_disconnected", false, "not_host_departure"],
    ["selected_host_recovery_expired", true, "usage_limit"],
  ] as const)(
    "never continues a %s stop (usage limited: %s)",
    async (stopReason, usageLimited, reason) => {
      await recordStop("run_stopped", stopReason, usageLimited);
      await report();

      expect(startAgent).not.toHaveBeenCalled();
      expect(events("agent_local_auto_continue_exposed")).toEqual([]);
      expect(events("agent_local_auto_continue_outcome")).toEqual([
        expect.objectContaining({ outcome: "ineligible", reason }),
      ]);
    },
  );

  it("does not report a Stop as stored when Convex predates durable blocks", async () => {
    // The previous cancelForChat returned only the settled rows.
    legacyResponses.cancelForChat = [];
    const response = await cancelReport("user_stop");

    expect(response.status).toBe(503);
  });

  it("writes nothing for a user whose account deletion has started", async () => {
    tables.user_deletion_fences = [{ _id: "fence", user_id: "owner" }];
    await recordStop();
    const cancelled = await cancelReport("user_stop");

    expect(cancelled.status).toBe(200);
    expect(tables.agent_local_auto_continues ?? []).toEqual([]);
    expect(tables.agent_local_auto_continue_blocks ?? []).toEqual([]);
    await report();
    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_outcome")).toEqual([]);
  });

  it("never continues a stop whose Desktop never proved its native session", async () => {
    tables.local_sandbox_connections[0].native_launch_id = undefined;
    await recordStop();
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "ineligible",
        reason: "session_unproven",
      }),
    ]);
  });

  it("leaves a stop older than 30 minutes for the user, without exposure", async () => {
    await recordStop();
    now += 30 * 60_000 + 1;
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_exposed")).toEqual([]);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "ineligible",
        reason: "stop_too_old",
      }),
    ]);
  });

  it.each(["user_message", "manual_resume", "user_stop"] as const)(
    "does not continue after the user acted first (%s)",
    async (reason) => {
      await recordStop();
      await cancelLocalAutoContinuesForChat({
        userId: "owner",
        chatId: "chat",
        reason,
      });
      await report();

      expect(startAgent).not.toHaveBeenCalled();
      expect(events("agent_local_auto_continue_outcome")).toEqual([
        expect.objectContaining({ outcome: "cancelled", reason }),
      ]);
    },
  );

  it("does not continue after the user picked another environment", async () => {
    await recordStop();
    await POST(
      new NextRequest("http://localhost/api/agent/local-auto-continue", {
        method: "POST",
        body: JSON.stringify({
          action: "cancel",
          chatId: "chat",
          reason: "environment_switched",
        }),
      }),
    );
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "cancelled",
        reason: "environment_switched",
      }),
    ]);
  });

  it("does not continue when another run used the chat since the stop", async () => {
    await recordStop();
    stoppedChat({ finish_reason: "stop", last_run_finished_at: now + 1 });
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_exposed")).toEqual([]);
  });

  it("waits while the stopped run still owns its chat, then continues", async () => {
    stoppedChat({ active_trigger_run_id: "run_stopped" });
    await recordStop();
    expect(await (await report()).json()).toEqual({ pending: true });
    expect(startAgent).not.toHaveBeenCalled();

    stoppedChat();
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("allows three automatic continuations per chat in five minutes", async () => {
    for (const run of ["run_1", "run_2", "run_3", "run_4"]) {
      now += 1_000;
      stoppedChat();
      await recordStop(run);
      await report();
    }
    expect(startAgent).toHaveBeenCalledTimes(3);
    expect(events("agent_local_auto_continue_outcome").at(-1)).toMatchObject({
      outcome: "suppressed",
      reason: "cap",
      stopped_run_id: "run_4",
    });
    // Suppressed stops are still exposed: the user reached the eligible moment.
    expect(events("agent_local_auto_continue_exposed")).toHaveLength(4);

    now += 5 * 60_000;
    stoppedChat();
    await recordStop("run_5");
    await report();
    expect(startAgent).toHaveBeenCalledTimes(4);
  });

  it("counts a continuation cancelled after it was admitted toward the cap", async () => {
    for (const run of ["run_1", "run_2", "run_3"]) {
      now += 1_000;
      stoppedChat();
      await recordStop(run);
      await report();
    }
    expect(startAgent).toHaveBeenCalledTimes(3);
    // The user stopped run_1's continuation while it started: still admitted.
    const admitted = tables.agent_local_auto_continues.find(
      (row) => row.stopped_run_id === "run_1",
    )!;
    expect(admitted.continued_run_id).toBeDefined();
    admitted.state = "cancelled";

    now += 1_000;
    stoppedChat();
    await recordStop("run_4");
    await report();
    expect(startAgent).toHaveBeenCalledTimes(3);
    expect(events("agent_local_auto_continue_outcome").at(-1)).toMatchObject({
      outcome: "suppressed",
      reason: "cap",
    });
  });

  it("retries a transient start failure with the same message, never a refusal", async () => {
    startAgent
      .mockResolvedValueOnce(new NextResponse("busy", { status: 503 }))
      .mockImplementationOnce(async () => startedRun());
    await recordStop();
    await report();

    const [first, retry] = await startBodies();
    expect(retry.messages[0].id).toBe(first.messages[0].id);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({ outcome: "started" }),
    ]);

    startAgent
      .mockReset()
      .mockResolvedValue(new NextResponse("limit", { status: 429 }));
    now += 1_000;
    stoppedChat();
    await recordStop("run_limited");
    await report();
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(events("agent_local_auto_continue_outcome").at(-1)).toMatchObject({
      outcome: "start_failed",
      reason: "admission_refused",
    });
  });

  it("does not retry an unavailable chat after a second reconnect report", async () => {
    startAgent
      .mockReset()
      .mockResolvedValue(new NextResponse("unavailable", { status: 404 }));
    stoppedChat();
    await recordStop("run_unavailable");
    await report();
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(events("agent_local_auto_continue_outcome").at(-1)).toMatchObject({
      outcome: "start_failed",
      reason: "admission_refused",
    });
  });

  it("cancels the run it started when the user stopped while it was starting", async () => {
    startAgent.mockImplementation(async () => {
      await cancelLocalAutoContinuesForChat({
        userId: "owner",
        chatId: "chat",
        reason: "user_stop",
      });
      return startedRun();
    });
    await recordStop();
    await report();

    expect(cancelAgent).toHaveBeenCalledTimes(1);
    expect(await cancelAgent.mock.calls[0][0].json()).toEqual({
      chatId: "chat",
      expectedTriggerRunId: "run_continued",
    });
    expect(
      events("agent_local_auto_continue_outcome").map((event) => event.outcome),
    ).toEqual(["cancelled"]);
  });

  it("continues a run its page stopped by unloading, on the same launch's next page", async () => {
    connection("reloaded-page", { native_page_generation: 1 });
    await recordStop("run_stopped", "selected_host_page_unloaded");
    await report("reloaded-page");

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(events("agent_local_auto_continue_exposed")).toHaveLength(1);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "started",
        local_stop_reason: "selected_host_page_unloaded",
      }),
    ]);
  });

  it("leaves a stop waiting when an earlier page of its launch reports", async () => {
    // The run stopped on the launch's third page; the first page is stale.
    tables.local_sandbox_connections[0].native_page_generation = 2;
    connection("third-page", { native_page_generation: 2 });
    await recordStop();
    await report("returned-connection");

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_outcome")).toEqual([]);

    await report("third-page");
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["names another computer", "desktop-environment:computer-9", {}],
    ["ran on a Desktop without an environment", "desktop", { env: true }],
  ] as const)(
    "never continues a stop that %s, so it cannot be bound",
    async (_case, sandboxPreference, { env }: { env?: boolean }) => {
      if (env)
        for (const row of tables.local_sandbox_connections)
          row.environment_id = undefined;
      await recordLocalAutoContinueStop({
        payload: { ...(payload as object), sandboxPreference } as never,
        stoppedRunId: "run_stopped",
        stopCause: new LocalConnectionLostError(
          "selected_host_recovery_expired",
          { connectionId: STOPPED_CONNECTION },
        ),
        usageLimited: false,
      });
      await report();

      expect(startAgent).not.toHaveBeenCalled();
      expect(events("agent_local_auto_continue_outcome")).toEqual([
        expect.objectContaining({
          outcome: "ineligible",
          reason: "session_unproven",
        }),
      ]);
    },
  );

  it("allows a worker racing its start receipt, then rejects a different run or chat owner", async () => {
    const current = (runId = "run_continued") =>
      call(api.agentLocalAutoContinues.isCurrentForWorker, {
        serviceKey: "service-key",
        userId: "owner",
        chatId: "chat",
        stoppedRunId: "run_stopped",
        runId,
      });
    await recordStop();
    let beforeReceipt: unknown;
    startAgent.mockImplementationOnce(async () => {
      beforeReceipt = await current();
      return startedRun();
    });
    await report();
    expect(beforeReceipt).toBe(true);
    expect(await current("run_unrelated")).toBe(false);
    tables.chats[0].active_trigger_run_id = "run_newer";
    expect(await current()).toBe(false);
  });

  it("abandons an already started continuation when a newer request wins before model input", async () => {
    const { prepareAgentResumeMessages } =
      await import("@/trigger/agent-resume-messages");
    await recordStop();
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
    tables.chats[0].active_trigger_run_id = "run_continued";
    messageSince("user");
    Object.assign(tables.messages.at(-1)!, {
      id: localAutoContinueMessageId("run_stopped"),
      is_hidden: true,
    });
    const resume = {
      userId: "owner",
      chatId: "chat",
      isAutoContinue: true,
      localAutoContinueOfRunId: "run_stopped",
    };
    const work = { id: "work", role: "assistant" as const, parts: [] };
    // The history reader omits the hidden message. Our own turn is safe.
    const current = await prepareAgentResumeMessages(
      [work],
      resume,
      "run_continued",
    );
    expect(current?.at(-1)?.id).toBe(localAutoContinueMessageId("run_stopped"));
    messageSince("user", now + 2);
    const newer = {
      id: tables.messages.at(-1)!.id as string,
      role: "user" as const,
      parts: [],
    };
    // The stale worker must not answer the new request or revive the old one.
    expect(
      await prepareAgentResumeMessages([work, newer], resume, "run_continued"),
    ).toBeNull();
    // Also covers a send committed after the worker fetched its history.
    expect(
      await prepareAgentResumeMessages([work], resume, "run_continued"),
    ).toBeNull();
  });

  it("does not continue after the user saved a message, even if cancelling failed", async () => {
    await recordStop();
    // The start route saved the user's message, but its cancellation write
    // and its dispatch both failed.
    failures.cancelForChat = 1;
    expect(
      await cancelLocalAutoContinuesForChat({
        userId: "owner",
        chatId: "chat",
        reason: "user_message",
      }),
    ).toBe(false);
    messageSince("user");
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({ outcome: "cancelled", reason: "user_message" }),
    ]);
  });

  it.each(["environment_switched", "user_stop"] as const)(
    "reports an unstored %s as retryable, then honors the retry",
    async (reason) => {
      await recordStop();
      failures.cancelForChat = 1;
      const failed = await cancelReport(reason);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ ok: false, retryable: true });

      expect((await cancelReport(reason)).status).toBe(200);
      await report();
      expect(startAgent).not.toHaveBeenCalled();
    },
  );

  it("never lets a late stop report replace a later run's waiting stop", async () => {
    // Run B stopped and recorded first; run A's report arrives afterwards.
    await recordStop("run_later");
    await recordStop("run_earlier");

    const rows = Object.fromEntries(
      tables.agent_local_auto_continues.map((row) => [row.stopped_run_id, row]),
    );
    expect(rows.run_later.state).toBe("awaiting_return");
    expect(rows.run_earlier).toMatchObject({
      state: "cancelled",
      reason: "superseded",
    });
    expect(rows.run_earlier.chat_finished_at).toBeUndefined();

    await report();
    expect((await startBodies()).map((body) => body.localAutoContinue)).toEqual(
      [{ stoppedRunId: "run_later" }],
    );
  });

  it("finds this computer's stop behind many waiting stops elsewhere", async () => {
    for (let i = 0; i < 60; i++)
      tables.agent_local_auto_continues = [
        ...(tables.agent_local_auto_continues ?? []),
        {
          _id: `elsewhere-${i}`,
          stopped_run_id: `run_elsewhere_${i}`,
          chat_id: `chat-${i}`,
          user_id: "owner",
          state: "awaiting_return",
          stopped_at: now - 60_000,
          environment_id: "computer-2",
          native_launch_id: "b".repeat(32),
          native_page_generation: 0,
        },
      ];
    await recordStop();
    await report();

    expect(startAgent).toHaveBeenCalledTimes(1);
    // The other computer's stops are left for that computer.
    expect(
      tables.agent_local_auto_continues
        .filter((row) =>
          String(row.stopped_run_id).startsWith("run_elsewhere_"),
        )
        .every((row) => row.state === "awaiting_return"),
    ).toBe(true);
  });

  it("settles a started run after a transient settlement failure, without starting again", async () => {
    failures.settleStart = 1;
    await recordStop();
    await report();

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(cancelAgent).not.toHaveBeenCalled();
    expect(await chatNotice()).toMatchObject({
      state: "started",
      continuedRunId: "run_continued",
    });
  });

  it("stops the started run when its settlement cannot be recorded", async () => {
    failures.settleStart = 10;
    await recordStop();
    await report();

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(
      await Promise.all(cancelAgent.mock.calls.map(([req]) => req.json())),
    ).toEqual([{ chatId: "chat", expectedTriggerRunId: "run_continued" }]);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "start_failed",
        reason: "start_error",
        continued_run_id: "run_continued",
      }),
    ]);
  });

  it("retries stopping a run the user stopped while it was starting", async () => {
    startAgent.mockImplementation(async () => {
      await cancelLocalAutoContinuesForChat({
        userId: "owner",
        chatId: "chat",
        reason: "user_stop",
      });
      return startedRun();
    });
    cancelAgent
      .mockResolvedValueOnce(new NextResponse("unavailable", { status: 503 }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(NextResponse.json({ canceled: true }));
    await recordStop();
    await report();

    const bodies = await Promise.all(
      cancelAgent.mock.calls.map(([req]) => req.json()),
    );
    expect(bodies).toEqual(
      Array(3).fill({ chatId: "chat", expectedTriggerRunId: "run_continued" }),
    );
  });

  it("ignores a return reported for another user's connection", async () => {
    await recordStop();
    mockUserId.mockReturnValueOnce("intruder");
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(tables.agent_local_auto_continues[0].state).toBe("awaiting_return");
  });

  it.each(["environment_switched", "user_stop"] as const)(
    "honors a %s stored before the stop was recorded",
    async (reason) => {
      // The run released its chat; the user acts before its stop report.
      expect((await cancelReport(reason)).status).toBe(200);
      await recordStop();
      await report();

      expect(startAgent).not.toHaveBeenCalled();
      expect(events("agent_local_auto_continue_outcome")).toEqual([
        expect.objectContaining({ outcome: "cancelled", reason }),
      ]);
    },
  );

  it("still continues a run created after the user's last switch", async () => {
    await cancelReport("environment_switched");
    // Later, the user ran this chat on the computer again and it left.
    now += 5 * 60_000;
    stoppedChat();
    await recordStop();
    await report();

    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("stops a continuation that already started when the user switches away", async () => {
    await recordStop();
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);

    expect((await cancelReport("environment_switched")).status).toBe(200);
    expect(
      await Promise.all(cancelAgent.mock.calls.map(([req]) => req.json())),
    ).toEqual([{ chatId: "chat", expectedTriggerRunId: "run_continued" }]);
  });

  it("reports a switch whose stop of the started run failed, then stops it on retry", async () => {
    await recordStop();
    await report();
    cancelAgent
      .mockResolvedValueOnce(new NextResponse("unavailable", { status: 503 }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(new NextResponse("unavailable", { status: 503 }));

    const failed = await cancelReport("environment_switched");
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ ok: false, retryable: true });
    expect(events("agent_local_auto_continue_outcome").at(-1)).toMatchObject({
      outcome: "stop_failed",
      reason: "environment_switched",
      continued_run_id: "run_continued",
    });

    expect((await cancelReport("environment_switched")).status).toBe(200);
    // Every attempt names only that run.
    expect(
      await Promise.all(cancelAgent.mock.calls.map(([req]) => req.json())),
    ).toEqual(
      Array(4).fill({ chatId: "chat", expectedTriggerRunId: "run_continued" }),
    );
  });

  it("reports a failed stop of a run cancelled while starting, and keeps showing it", async () => {
    startAgent.mockImplementation(async () => {
      await cancelLocalAutoContinuesForChat({
        userId: "owner",
        chatId: "chat",
        reason: "user_stop",
      });
      return startedRun();
    });
    cancelAgent.mockResolvedValue(
      new NextResponse("unavailable", { status: 503 }),
    );
    await recordStop();
    await report();

    expect(
      events("agent_local_auto_continue_outcome").map((event) => [
        event.outcome,
        event.reason,
        event.continued_run_id,
      ]),
    ).toEqual([
      ["cancelled", "user_stop", undefined],
      ["stop_failed", "user_stop", "run_continued"],
    ]);
    // The chat still shows it with Stop while it is the chat's run.
    expect(await chatNotice()).toEqual({
      state: "started",
      stoppedRunId: "run_stopped",
      continuedRunId: "run_continued",
    });

    // The user's next Stop from the notice stops exactly that run.
    cancelAgent.mockReset().mockResolvedValue(NextResponse.json({}));
    expect((await cancelReport("user_stop")).status).toBe(200);
    expect(
      await Promise.all(cancelAgent.mock.calls.map(([req]) => req.json())),
    ).toEqual([{ chatId: "chat", expectedTriggerRunId: "run_continued" }]);
  });

  it("reports an unrecorded start whose stop failed as stop_failed, not start_failed", async () => {
    failures.settleStart = 10;
    cancelAgent.mockResolvedValue(
      new NextResponse("unavailable", { status: 503 }),
    );
    await recordStop();
    await report();

    expect(cancelAgent).toHaveBeenCalledTimes(3);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "stop_failed",
        reason: "start_error",
        continued_run_id: "run_continued",
      }),
    ]);
  });

  it("reaches an older stop behind more than 50 of this computer's stops that must wait", async () => {
    now = NOW - 120_000;
    stoppedChat();
    await recordStop();
    now = NOW;
    for (let i = 0; i < 60; i++) {
      tables.agent_local_auto_continues.push({
        _id: `busy-${i}`,
        stopped_run_id: `run_busy_${i}`,
        chat_id: `busy-${i}`,
        user_id: "owner",
        state: "awaiting_return",
        stopped_at: now - 60_000 + i,
        environment_id: "computer-1",
        native_launch_id: LAUNCH,
        native_page_generation: 0,
        auth_session_binding: BINDING_A,
        sandbox_preference: "desktop",
      });
      // Each stopped run still owns its chat, so its claim must wait.
      tables.chats.push({
        _id: `busy-chat-${i}`,
        id: `busy-${i}`,
        user_id: "owner",
        finish_reason: "local-connection-lost",
        active_trigger_run_id: `run_busy_${i}`,
      });
    }
    // Time passes while the report reads its pages.
    jest.spyOn(Date, "now").mockImplementation(() => (now += 10));

    expect(await (await report()).json()).toEqual({ pending: true });
    expect((await startBodies()).map((body) => body.localAutoContinue)).toEqual(
      [{ stoppedRunId: "run_stopped" }],
    );
  });

  it("shows the chat's stop as waiting only while it can still continue", async () => {
    await recordStop();
    expect(await chatNotice()).toEqual({
      state: "awaiting_return",
      stoppedRunId: "run_stopped",
      continuesUntil: NOW + 30 * 60_000,
    });

    // Past the stop-age limit, it would never continue.
    now += 30 * 60_000 + 1;
    expect(await chatNotice()).toBeNull();
    now = NOW;

    // Another run now owns the chat.
    tables.chats[0].active_trigger_run_id = "run_other";
    expect(await chatNotice()).toBeNull();
    delete tables.chats[0].active_trigger_run_id;

    // The user already sent a message, even if cancelling the stop failed.
    messageSince("user");
    expect(await chatNotice()).toBeNull();
    tables.messages = [];

    // The chat used its automatic starts for now.
    for (const [index, claimedAt] of [
      now - 3_000,
      now - 2_000,
      now - 1_000,
    ].entries())
      tables.agent_local_auto_continues.push({
        _id: `earlier-start-${index}`,
        stopped_run_id: `run_earlier_${index}`,
        chat_id: "chat",
        user_id: "owner",
        state: "started",
        stopped_at: claimedAt - 1_000,
        claimed_at: claimedAt,
      });
    expect(await chatNotice()).toBeNull();
    tables.agent_local_auto_continues =
      tables.agent_local_auto_continues.filter(
        (row) => !String(row._id).startsWith("earlier-start-"),
      );
    expect(await chatNotice()).toEqual(
      expect.objectContaining({ state: "awaiting_return" }),
    );

    // The account requires a manual Resume.
    (tables.user_customization ??= []).push({
      _id: "customization",
      user_id: "owner",
      require_manual_desktop_resume: true,
    });
    expect(await chatNotice()).toBeNull();
  });

  it("lists this computer's newest waiting stop for its Desktop to report", async () => {
    const awaiting = (environmentId: string, subject = "owner") =>
      (
        require("@/convex/agentLocalAutoContinues") as Record<
          string,
          { handler: (ctx: unknown, args: unknown) => Promise<unknown> }
        >
      ).getAwaitingReturn.handler(
        {
          db,
          auth: {
            getUserIdentity: async () => ({ subject, sid: mockSessionId() }),
          },
        },
        { environmentId },
      );
    expect(await awaiting("computer-1")).toBeNull();
    await recordStop("run_older");
    now += 1_000;
    stoppedChat();
    await recordStop("run_stopped");

    expect(await awaiting("computer-1")).toBe("run_stopped");
    expect(await awaiting("computer-2")).toBeNull();
    expect(await awaiting("computer-1", "someone-else")).toBeNull();

    await report();
    expect(await awaiting("computer-1")).toBeNull();
  });

  it("keeps showing a running continuation after a late stop report for its chat", async () => {
    await recordStop();
    await report();
    // An earlier run's delayed report lands while the continuation runs.
    now += 1_000;
    await recordStop("run_late");

    expect(await chatNotice()).toEqual({
      state: "started",
      stoppedRunId: "run_stopped",
      continuedRunId: "run_continued",
    });
  });

  it("keeps showing a starting continuation after a late stop report for its chat", async () => {
    let notice: unknown;
    startAgent.mockImplementation(async () => {
      now += 1_000;
      await recordStop("run_late");
      notice = await chatNotice();
      return startedRun();
    });
    await recordStop();
    await report();

    expect(notice).toEqual({ state: "starting", stoppedRunId: "run_stopped" });
  });

  it("stops a continuation that outlived its stop's window when the user switches away", async () => {
    await recordStop();
    await report();
    // The continuation is still the chat's run long after its stop.
    now += 60 * 60_000;

    expect((await cancelReport("environment_switched")).status).toBe(200);
    expect(
      await Promise.all(cancelAgent.mock.calls.map(([req]) => req.json())),
    ).toEqual([{ chatId: "chat", expectedTriggerRunId: "run_continued" }]);
  });

  it.each([
    ["before", "the same switch retried", true],
    ["after", "the same switch retried", true],
    ["before", "a new switch", false],
    ["after", "a new switch", false],
  ] as const)(
    "with a newer run's stop recorded %s it, %s decides that run",
    async (order, action, continues) => {
      expect(
        (await cancelReport("environment_switched", "switch-1")).status,
      ).toBe(200);
      // Later, the user ran this chat on the computer again and it left.
      now += 5 * 60_000;
      stoppedChat();
      const actionId = action === "a new switch" ? "switch-2" : "switch-1";
      if (order === "before") await recordStop("run_newer");
      expect(
        (await cancelReport("environment_switched", actionId)).status,
      ).toBe(200);
      if (order === "after") await recordStop("run_newer");
      await report();

      expect(
        (await startBodies()).map((body) => body.localAutoContinue),
      ).toEqual(continues ? [{ stoppedRunId: "run_newer" }] : []);
      if (!continues) return;
      // A late retry of the first switch cannot stop that run's continuation.
      expect(
        (await cancelReport("environment_switched", "switch-1")).status,
      ).toBe(200);
      expect(cancelAgent).not.toHaveBeenCalled();
    },
  );
});

describe("automatic continuation belongs to the sign-in session that ran it", () => {
  const continuation = api.agentLocalAutoContinues;
  const stoppedRow = () =>
    tables.agent_local_auto_continues.find(
      (row) => row.stopped_run_id === "run_stopped",
    )!;
  const returned = () =>
    tables.local_sandbox_connections.find(
      (row) => row.connection_id === "returned-connection",
    )!;
  const awaiting = () =>
    (
      require("@/convex/agentLocalAutoContinues") as Record<
        string,
        { handler: (ctx: unknown, args: unknown) => Promise<unknown> }
      >
    ).getAwaitingReturn.handler(
      {
        db,
        auth: {
          getUserIdentity: async () => ({
            subject: "owner",
            sid: mockSessionId(),
          }),
        },
      },
      { environmentId: "computer-1" },
    );
  const claimFor = (connectionId: string, binding?: string) =>
    call(continuation.claimReturn, {
      serviceKey: "service-key",
      userId: "owner",
      stoppedRunId: "run_stopped",
      connectionId,
      ...(binding !== undefined && { authSessionBinding: binding }),
    });
  const admission = (binding?: string) =>
    call(continuation.getClaim, {
      serviceKey: "service-key",
      stoppedRunId: "run_stopped",
      ...(binding !== undefined && { authSessionBinding: binding }),
    });

  it("never continues after a sign-out it never heard about, even when the account signs in again on that launch", async () => {
    // The sign-out notice was lost; the same launch's next page registered
    // under a new sign-in session.
    connection("signed-in-again", {
      native_page_generation: 1,
      auth_session_binding: BINDING_B,
    });
    await recordStop();
    expect(await chatNotice()).toEqual(
      expect.objectContaining({ state: "awaiting_return" }),
    );

    mockSessionId.mockReturnValue(SIGN_IN_B);
    // The new session is never promised, or asked to report, that stop.
    expect(await chatNotice()).toBeNull();
    expect(await awaiting()).toBeNull();
    await report("signed-in-again");

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_exposed")).toEqual([]);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "ineligible",
        reason: "session_replaced",
      }),
    ]);
    // The stopped session cannot take it back afterwards either.
    mockSessionId.mockReturnValue(SIGN_IN_A);
    await report();
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("refuses a report or claim whose session is not its connection's, then continues for the stopped session", async () => {
    await recordStop();
    // Another session of the account reuses the stopped session's
    // connection ID, or the request has no session at all.
    for (const sessionId of [SIGN_IN_B, undefined]) {
      mockSessionId.mockReturnValue(sessionId);
      expect(await (await report()).json()).toEqual({ pending: false });
    }
    expect(await claimFor("returned-connection", BINDING_B)).toEqual({
      claimed: false,
      pending: false,
    });
    expect(await claimFor("returned-connection")).toEqual({
      claimed: false,
      pending: false,
    });
    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_outcome")).toEqual([]);
    expect(stoppedRow().state).toBe("awaiting_return");

    mockSessionId.mockReturnValue(SIGN_IN_A);
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("keeps manual Resume for stops without a session binding", async () => {
    // Registered before connections recorded their sign-in session.
    delete tables.local_sandbox_connections[0].auth_session_binding;
    await recordStop();
    // A stop recorded by an earlier deployment, still waiting.
    tables.agent_local_auto_continues.push({
      _id: "legacy-stop",
      stopped_run_id: "run_legacy",
      chat_id: "legacy-chat",
      user_id: "owner",
      state: "awaiting_return",
      stopped_at: now - 1_000,
      environment_id: "computer-1",
      native_launch_id: LAUNCH,
      native_page_generation: 0,
      sandbox_preference: "desktop-environment:computer-1",
    });
    expect(await chatNotice()).toBeNull();
    await report();

    expect(startAgent).not.toHaveBeenCalled();
    expect(events("agent_local_auto_continue_exposed")).toEqual([]);
    expect(
      events("agent_local_auto_continue_outcome").map(({ outcome, reason }) => [
        outcome,
        reason,
      ]),
    ).toEqual([
      ["ineligible", "session_unproven"],
      ["ineligible", "session_unproven"],
    ]);
  });

  it("claims only once the returning connection is ready", async () => {
    returned().ready = false;
    await recordStop();
    expect(await (await report()).json()).toEqual({ pending: true });
    expect(startAgent).not.toHaveBeenCalled();

    returned().ready = true;
    await report();
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("admits a claimed start only for its session and the exact connection that claimed it", async () => {
    await recordStop();
    await claimFor("returned-connection", BINDING_A);

    expect(await admission(BINDING_A)).toEqual(
      expect.objectContaining({
        userId: "owner",
        chatId: "chat",
        sandboxPreference: "desktop-environment:computer-1",
        connectionId: "returned-connection",
      }),
    );
    expect(await admission(BINDING_B)).toBeNull();
    expect(await admission()).toBeNull();

    // A newer connection of the same computer and session is not the one
    // that claimed it.
    connection("newer-page", { native_page_generation: 1 });
    returned().status = "disconnected";
    expect(await admission(BINDING_A)).toBeNull();
  });

  it("lists and shows this session's waiting stop even behind another session's newer stop", async () => {
    await recordStop();
    now += 1_000;
    tables.agent_local_auto_continues.push(
      {
        _id: "other-session-stop",
        stopped_run_id: "run_other_session",
        chat_id: "other-chat",
        user_id: "owner",
        state: "awaiting_return",
        stopped_at: now,
        environment_id: "computer-1",
        native_launch_id: LAUNCH,
        native_page_generation: 0,
        auth_session_binding: BINDING_B,
      },
      {
        _id: "other-session-start",
        stopped_run_id: "run_other_start",
        chat_id: "chat",
        user_id: "owner",
        state: "starting",
        stopped_at: now,
        claimed_at: now,
        auth_session_binding: BINDING_B,
      },
    );

    expect(await awaiting()).toBe("run_stopped");
    expect(await chatNotice()).toEqual(
      expect.objectContaining({
        state: "awaiting_return",
        stoppedRunId: "run_stopped",
      }),
    );
    mockSessionId.mockReturnValue(SIGN_IN_B);
    expect(await awaiting()).toBe("run_other_session");
    expect(await chatNotice()).toEqual(
      expect.objectContaining({
        state: "starting",
        stoppedRunId: "run_other_start",
      }),
    );
    mockSessionId.mockReturnValue(undefined);
    expect(await awaiting()).toBeNull();
    expect(await chatNotice()).toBeNull();
  });

  it("keeps a running continuation visible to Stop from any session", async () => {
    await recordStop();
    await report();
    mockSessionId.mockReturnValue(SIGN_IN_B);

    expect(await chatNotice()).toEqual({
      state: "started",
      stoppedRunId: "run_stopped",
      continuedRunId: "run_continued",
    });
  });
});

describe("a return report still waiting after 45 seconds", () => {
  const PENDING = "agent_local_auto_continue_pending";
  let warnSpy: jest.SpiedFunction<typeof console.warn>;
  const pendingWarnings = () =>
    warnSpy.mock.calls.filter(([line]) => String(line).includes(PENDING));
  const warning = (stage: string) => [
    {
      level: "warn",
      event: PENDING,
      service: "hackerai-web",
      diagnostic_version: 1,
      stage,
    },
  ];
  const parsed = () =>
    pendingWarnings().map((args) => {
      expect(args).toHaveLength(1);
      return JSON.parse(String(args[0]));
    });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
  }

  /** Makes the report wait at one stage until released. */
  function waitAt(stage: string) {
    const reached = deferred();
    const release = deferred();
    const blocked = async () => {
      reached.resolve();
      await release.promise;
    };
    if (stage === "observe_return" || stage === "claim_return")
      hold = {
        name: stage === "observe_return" ? "observeReturn" : "claimReturn",
        reached: reached.resolve,
        release: release.promise,
      };
    else if (stage === "start_agent")
      startAgent.mockImplementation(async () => {
        await blocked();
        return startedRun();
      });
    else {
      // The user stopped while it started, so the route stops the started run.
      startAgent.mockImplementation(async () => {
        await cancelLocalAutoContinuesForChat({
          userId: "owner",
          chatId: "chat",
          reason: "user_stop",
        });
        return startedRun();
      });
      cancelAgent.mockImplementation(async () => {
        await blocked();
        return NextResponse.json({});
      });
    }
    return { reached: reached.promise, release: release.resolve };
  }

  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    // Only timers: Date.now stays pinned and promises settle normally.
    jest.useFakeTimers({
      doNotFake: [
        "Date",
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
      ],
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ["observe_return", "started"],
    ["claim_return", "started"],
    ["start_agent", "started"],
    ["stop_agent", "cancelled"],
  ])(
    "warns once at 45 seconds while waiting at %s, then completes",
    async (stage, outcome) => {
      await recordStop();
      const { reached, release } = waitAt(stage);
      const response = report();
      await reached;

      await jest.advanceTimersByTimeAsync(44_999);
      expect(pendingWarnings()).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      expect(parsed()).toEqual(warning(stage));
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(pendingWarnings()).toHaveLength(1);

      release();
      expect((await response).status).toBe(200);
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(pendingWarnings()).toHaveLength(1);
      expect(startAgent).toHaveBeenCalledTimes(1);
      expect(cancelAgent).toHaveBeenCalledTimes(stage === "stop_agent" ? 1 : 0);
      expect(
        events("agent_local_auto_continue_outcome").map(
          (event) => event.outcome,
        ),
      ).toEqual([outcome]);
    },
  );

  it("keeps one clock per request when a Stop overlaps a returning computer", async () => {
    await recordStop();
    const observe = waitAt("observe_return");
    const returning = report();
    await observe.reached;
    await jest.advanceTimersByTimeAsync(20_000);
    const claim = waitAt("claim_return");
    observe.release();
    await claim.reached;
    const reached = deferred();
    const release = deferred();
    hold = {
      name: "cancelForChat",
      reached: reached.resolve,
      release: release.promise,
    };
    const stopping = cancelReport("user_stop");
    await reached.promise;

    await jest.advanceTimersByTimeAsync(25_000);
    expect(parsed()).toEqual(warning("claim_return"));
    await jest.advanceTimersByTimeAsync(20_000);
    expect(parsed()).toEqual([
      ...warning("claim_return"),
      ...warning("store_cancel"),
    ]);

    release.resolve();
    expect((await stopping).status).toBe(200);
    claim.release();
    expect((await returning).status).toBe(200);
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("never warns for a report that finishes first", async () => {
    // Nothing to continue: the early response leaves no timer behind.
    expect((await report()).status).toBe(200);
    expect(jest.getTimerCount()).toBe(0);

    await recordStop();
    const { reached, release } = waitAt("observe_return");
    const response = report();
    await reached;
    await jest.advanceTimersByTimeAsync(44_999);
    release();
    expect((await response).status).toBe(200);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(5 * 60_000);

    expect(pendingWarnings()).toEqual([]);
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("continues once when writing the warning throws", async () => {
    warnSpy.mockImplementation(() => {
      throw new Error("log sink unavailable");
    });
    await recordStop();
    const { reached, release } = waitAt("start_agent");
    const response = report();
    await reached;

    await jest.advanceTimersByTimeAsync(45_000);
    expect(parsed()).toEqual(warning("start_agent"));
    release();

    expect((await response).status).toBe(200);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(pendingWarnings()).toHaveLength(1);
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(events("agent_local_auto_continue_outcome")).toEqual([
      expect.objectContaining({
        outcome: "started",
        continued_run_id: "run_continued",
      }),
    ]);
    expect(await chatNotice()).toEqual({
      state: "started",
      stoppedRunId: "run_stopped",
      continuedRunId: "run_continued",
    });
  });
});

describe("auto-continue identifiers and reasons", () => {
  it.each(["", "constructor", "toString", "something_new"])(
    "never continues an unrecognized stop reason %j",
    (reason) => {
      expect(localAutoContinueStopEligibility(reason)).toEqual({
        eligible: false,
        reason: "not_host_departure",
      });
    },
  );

  it("gives distinct stopped runs distinct message IDs, never truncated", () => {
    const longest = "r".repeat(108);
    const sibling = `${"r".repeat(107)}s`;
    expect(STOPPED_RUN_ID.test(longest)).toBe(true);
    expect(STOPPED_RUN_ID.test(`${longest}x`)).toBe(false);
    expect(localAutoContinueMessageId(longest)).not.toBe(
      localAutoContinueMessageId(sibling),
    );
    expect(localAutoContinueMessageId(longest).length).toBeLessThanOrEqual(128);
  });
});
