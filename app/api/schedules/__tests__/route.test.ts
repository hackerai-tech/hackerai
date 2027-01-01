/** @jest-environment node */
import type { NextRequest } from "next/server";
import type { ServiceQueryResponseObserver } from "@/lib/db/service-client";

jest.mock("next/server", () => ({
  after: (flush: () => unknown) => flush(),
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: jest.fn(async () => ({
    userId: "owner",
    subscription: "pro",
  })),
}));
jest.mock("server-only", () => ({}), { virtual: true });
// The real history gate's retry backoff follows Jest's clock in this suite.
jest.mock("node:timers/promises", () => ({
  setTimeout: (
    ms: number,
    value: unknown,
    options?: { signal?: AbortSignal },
  ) =>
    jest
      .requireActual<typeof import("@/lib/utils/abortable-delay")>(
        "@/lib/utils/abortable-delay",
      )
      .abortableDelay(ms, options?.signal)
      .then(() => value),
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: (...args: unknown[]) =>
    mockHistoryGuard(...args),
}));
// A suite can opt into the real signed service client, mocked at fetch.
jest.mock("convex/browser", () =>
  jest.requireActual(
    "../../../../node_modules/convex/dist/cjs/browser/index.js",
  ),
);
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: (
    signal?: AbortSignal,
    observe?: ServiceQueryResponseObserver,
  ) =>
    mockRealConvexClient.enabled
      ? jest
          .requireActual<typeof import("@/lib/db/convex-client")>(
            "@/lib/db/convex-client",
          )
          .getConvexClient(signal, observe)
      : {
          mutation: (...args: unknown[]) => mockMutation(...args),
          query: (reference: unknown, args: unknown) =>
            mockQuery(reference, args, observe),
        },
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: (...args: unknown[]) => mockEvent(...args),
    flush: jest.fn(),
  },
}));
jest.mock("@/lib/schedules/access", () => ({
  canUseSchedules: jest.fn(() => true),
  canUseRetestReminders: (...args: unknown[]) => mockReminders(...args),
  canUseScheduledAgentRuns: (...args: unknown[]) => mockAgentRuns(...args),
}));
jest.mock("@/lib/schedules/agent-run-dispatch", () => ({
  enqueueScheduledAgentRun: (...args: unknown[]) => mockEnqueue(...args),
}));
jest.mock("@vercel/functions", () => ({
  geolocation: () => ({ country: "DE" }),
}));
jest.mock("@/lib/api/trigger-region", () => ({
  getRegionalExecutionContextForVercelRequest: () => ({
    triggerRegion: "eu-central-1",
    requestRegionClass: "europe",
  }),
}));
import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import * as route from "../route";

// Read when the real history gate loads; each Jest file has its own env.
process.env.CONVEX_SERVICE_ROLE_KEY = "synthetic-schedules-route-key";

const mockRealConvexClient = { enabled: false };
const mockHistoryGuard = jest.fn(),
  mockMutation = jest.fn(),
  mockQuery = jest.fn(),
  mockEvent = jest.fn(),
  mockReminders = jest.fn(),
  mockAgentRuns = jest.fn(),
  mockEnqueue = jest.fn();

const post = (body: unknown, origin = "https://example.test") =>
  route.POST({
    url: "https://example.test/api/schedules",
    headers: new Headers({
      "content-type": "application/json",
      origin,
    }),
    json: async () => body,
  } as unknown as NextRequest);
const once = { type: "once", at: Date.now() + 7 * 24 * 60 * 60 * 1000 };
const saveReminder = {
  action: "save",
  definition: { name: "Retest: IDOR on invoices", timing: once },
  findingId: "finding-1",
};
const events = (name: string) =>
  mockEvent.mock.calls.filter(([event]) => event === name);

describe("POST /api/schedules retest reminders", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReminders.mockResolvedValue(true);
    // The owner's schedules: one reminder and one report.
    mockQuery.mockResolvedValue([
      { id: "schedule-1", findingId: "finding-1" },
      { id: "schedule-2" },
    ]);
  });

  it("refuses a reminder for a user outside the experiment", async () => {
    mockReminders.mockResolvedValue(false);

    const response = await post(saveReminder);

    expect(response.status).toBe(403);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(events("finding_retest_schedule_created")).toEqual([]);
  });

  it("creates the reminder for its finding and records a content-free event", async () => {
    mockMutation.mockResolvedValue("schedule-1");

    const response = await post(saveReminder);

    expect(await response.json()).toEqual({ id: "schedule-1" });
    const [reference, args] = mockMutation.mock.calls[0];
    expect(getFunctionName(reference)).toBe("findingReports:save");
    expect(args).toMatchObject({ userId: "owner", findingId: "finding-1" });
    expect(events("finding_retest_schedule_created")).toEqual([
      [
        "finding_retest_schedule_created",
        {
          retest_reminder_event_version: 1,
          "$feature/finding_retest_reminders_v1": "test",
          cadence: "once",
          userId: "owner",
        },
      ],
    ]);
    const sent = JSON.stringify(mockEvent.mock.calls);
    expect(sent).not.toContain("IDOR on invoices");
    expect(sent).not.toContain("finding-1");
  });

  it("only offers one-time and weekly reminders", async () => {
    const response = await post({
      ...saveReminder,
      definition: {
        name: "Retest: IDOR",
        timing: { type: "interval", minutes: 15 },
      },
    });

    expect(response.status).toBe(403);
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("saves a report schedule without the experiment or a finding", async () => {
    mockReminders.mockResolvedValue(false);
    mockMutation.mockResolvedValue("schedule-2");

    const response = await post({
      action: "save",
      definition: { name: "Weekly digest", timing: once },
    });

    expect(await response.json()).toEqual({ id: "schedule-2" });
    expect(mockReminders).not.toHaveBeenCalled();
    expect(mockMutation.mock.calls[0][1]).not.toHaveProperty("findingId");
    expect(events("finding_retest_schedule_created")).toEqual([]);
  });

  it("does not post or record a reminder run by hand while the experiment is off", async () => {
    mockReminders.mockResolvedValue(false);
    // Convex records the run as skipped and posts nothing.
    mockMutation.mockResolvedValueOnce({ at: 123, posted: false });

    const response = await post({ action: "run", id: "schedule-1" });

    expect(response.status).toBe(403);
    const [reference, args] = mockMutation.mock.calls[0];
    expect(getFunctionName(reference)).toBe("findingReports:generate");
    expect(args).toMatchObject({ id: "schedule-1", reminderAccess: false });
    expect(events("finding_retest_reminder_posted")).toEqual([]);
  });

  it("records a manually posted reminder and keeps report runs as they were", async () => {
    mockMutation.mockResolvedValueOnce({ at: 123, posted: true });
    const reminder = await post({ action: "run", id: "schedule-1" });
    expect(await reminder.json()).toEqual({ posted: true });
    expect(mockMutation.mock.calls[0][1]).toMatchObject({
      reminderAccess: true,
    });
    expect(events("finding_retest_reminder_posted")).toEqual([
      [
        "finding_retest_reminder_posted",
        {
          retest_reminder_event_version: 1,
          "$feature/finding_retest_reminders_v1": "test",
          trigger: "manual",
          reminder_posted_at: 123,
          userId: "owner",
        },
      ],
    ]);

    mockEvent.mockClear();
    mockMutation.mockResolvedValueOnce(456);
    mockReminders.mockClear();
    const report = await post({ action: "run", id: "schedule-2" });
    expect(await report.json()).toEqual({ at: 456 });
    expect(events("finding_retest_reminder_posted")).toEqual([]);
    // A report run never reads the experiment or passes its gate.
    expect(mockReminders).not.toHaveBeenCalled();
    expect(mockMutation.mock.calls[1][1]).not.toHaveProperty("reminderAccess");
  });
});

describe("POST /api/schedules Agent tasks", () => {
  const saveTask = {
    action: "save",
    definition: {
      name: "Weekly recon",
      timing: {
        type: "weekly",
        time: "09:00",
        weekdays: [1],
        timezone: "UTC",
      },
    },
    prompt: "Re-run recon on example.com",
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockAgentRuns.mockResolvedValue(true);
    mockQuery.mockResolvedValue([
      { id: "task-1", prompt: "Re-run recon on example.com" },
    ]);
  });

  it("refuses an Agent task while scheduled runs are off for the user", async () => {
    mockAgentRuns.mockResolvedValue(false);

    const response = await post(saveTask);

    expect(response.status).toBe(403);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(events("schedule_operation")[0][1]).toMatchObject({
      outcome: "rejected",
      rejection_reason: "agent_tasks_unavailable",
    });
  });

  it.each([
    [
      "You can have 3 active Agent tasks. Pause or archive one first.",
      "agent_capacity",
      400,
    ],
    ["An Agent task can repeat at most every 6 hours.", "agent_interval", 400],
    ["Schedule not found.", "not_found", 404],
  ])(
    "keeps the server's refusal %j and records it as %s",
    async (message, reason, status) => {
      mockMutation.mockRejectedValueOnce(new ConvexError(message));

      const response = await post(saveTask);

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ message });
      const [, properties] = events("schedule_operation")[0];
      expect(properties).toMatchObject({
        outcome: "rejected",
        rejection_reason: reason,
      });
      expect(JSON.stringify(properties)).not.toContain(message);
    },
  );

  it("reports an invalid pause target as not found without retrying the mutation", async () => {
    mockMutation.mockRejectedValueOnce(new ConvexError("Schedule not found."));

    const response = await post({ action: "pause", id: "invalid-target" });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "Schedule not found." });
    expect(mockMutation).toHaveBeenCalledTimes(1);
    const [, properties] = events("schedule_operation")[0];
    expect(properties).toMatchObject({
      operation: "pause",
      outcome: "rejected",
      rejection_reason: "not_found",
    });
    expect(JSON.stringify(properties)).not.toContain("invalid-target");
  });

  it("records a server failure as failed, without a rejection reason", async () => {
    mockMutation.mockRejectedValueOnce(new Error("connection reset"));

    const response = await post(saveTask);

    expect(response.status).toBe(500);
    const [, properties] = events("schedule_operation")[0];
    expect(properties).toMatchObject({ outcome: "failed" });
    expect(properties).not.toHaveProperty("rejection_reason");
  });

  it("rejects cross-origin task activation before writing a schedule", async () => {
    const response = await post(
      { action: "resume", id: "task-1", revision: 0 },
      "https://other.test",
    );
    expect(response.status).toBe(403);
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it.each([undefined, 0])(
    "resumes a Findings report without Agent access (revision %s)",
    async (revision) => {
      mockQuery.mockResolvedValue([{ id: "report-1", state: "paused" }]);
      mockAgentRuns.mockResolvedValue(false);

      const response = await post({
        action: "resume",
        id: "report-1",
        revision,
      });

      expect(response.status).toBe(200);
      expect(mockAgentRuns).not.toHaveBeenCalled();
      expect(mockMutation.mock.calls[0][1]).toMatchObject({
        id: "report-1",
        state: "active",
      });
      expect(mockMutation.mock.calls[0][1]).not.toHaveProperty(
        "confirmedRevision",
      );
    },
  );

  it("binds activation to the revision submitted by an eligible owner", async () => {
    const resume = { action: "resume", id: "task-1", revision: 4 };
    mockAgentRuns.mockResolvedValue(false);
    expect((await post(resume)).status).toBe(403);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(events("schedule_operation")[0][1]).toMatchObject({
      outcome: "rejected",
      rejection_reason: "agent_tasks_unavailable",
    });
    mockAgentRuns.mockResolvedValue(true);
    expect((await post({ ...resume, surface: "chat" })).status).toBe(200);
    expect(mockMutation.mock.calls[0][1]).toMatchObject({
      id: "task-1",
      state: "active",
      confirmedRevision: 4,
    });
    // Only an activation from the chat card says so.
    expect(events("schedule_operation")[0][1]).not.toHaveProperty("surface");
    expect(events("schedule_operation")[1][1]).toMatchObject({
      operation: "resume",
      outcome: "success",
      kind: "agent",
      surface: "chat",
    });
  });

  it("reports a stale revision as requiring renewed owner confirmation", async () => {
    mockAgentRuns.mockResolvedValue(true);
    mockMutation.mockRejectedValueOnce(
      new ConvexError("Review the latest task in Schedules before resuming."),
    );
    expect(
      (await post({ action: "resume", id: "task-1", revision: 3 })).status,
    ).toBe(400);
    expect(events("schedule_operation")[0][1]).toMatchObject({
      outcome: "rejected",
      rejection_reason: "requires_user_confirmation",
    });
  });

  it("saves the task with the request's placement for its runs", async () => {
    mockMutation.mockResolvedValue("task-1");

    await post(saveTask);

    expect(mockMutation.mock.calls[0][1]).toMatchObject({
      prompt: "Re-run recon on example.com",
      userConfirmed: true,
      agentRun: {
        region: "eu-central-1",
        region_class: "europe",
        country: "DE",
      },
    });
    // The prompt is user content and never reaches analytics.
    expect(events("schedule_operation")[0][1]).toMatchObject({
      kind: "agent",
      outcome: "success",
    });
    expect(events("schedule_operation")[0][1]).not.toHaveProperty(
      "rejection_reason",
    );
    expect(JSON.stringify(mockEvent.mock.calls)).not.toContain("example.com");
  });

  it("passes on what an edit started from and refuses a malformed one", async () => {
    mockMutation.mockResolvedValue("task-1");
    const base = { ...saveTask.definition, prompt: "Earlier task" };

    await post({ ...saveTask, id: "task-1", base });
    expect(mockMutation.mock.calls[0][1]).toMatchObject({ id: "task-1", base });

    mockMutation.mockClear();
    for (const malformed of [{}, { ...base, prompt: 123 }]) {
      const response = await post({
        ...saveTask,
        id: "task-1",
        base: malformed,
      });
      expect(response.status).toBe(400);
    }
    expect(mockMutation).not.toHaveBeenCalled();

    await post(saveTask);
    expect(mockMutation.mock.calls[0][1]).not.toHaveProperty("base");
  });

  it("hands a manual run to the start task and returns its chat", async () => {
    mockMutation.mockResolvedValue({ at: 70, agentChatId: "chat-1" });

    const response = await post({ action: "run", id: "task-1" });

    expect(mockMutation.mock.calls[0][1]).toMatchObject({ agentAccess: true });
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: "task-1",
        userId: "owner",
        at: 70,
        trigger: "manual",
      }),
    );
    expect(await response.json()).toEqual({ chatId: "chat-1" });
  });

  it("starts nothing by hand once scheduled runs are off", async () => {
    mockAgentRuns.mockResolvedValue(false);
    mockMutation.mockResolvedValue({ at: 70, agentChatId: null });

    const response = await post({ action: "run", id: "task-1" });

    expect(mockMutation.mock.calls[0][1]).toMatchObject({ agentAccess: false });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
  });
});

describe("/api/schedules history access read", () => {
  const HISTORY = "userSuspensions:getActiveChatAccessBlockByUser";
  const LIST = "findingReports:list";
  const schedules = [{ id: "schedule-1" }];
  const mockHistoryRead = jest.fn();
  // The production failure: a native fetch failure caused by ETIMEDOUT.
  const transportTimeout = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ETIMEDOUT"), {
        code: "ETIMEDOUT",
      }),
    });
  // Request sent, no response headers: the read itself never settles.
  const silentRead = () => new Promise<never>(() => {});
  const reads = () =>
    mockQuery.mock.calls.map(([reference]) =>
      getFunctionName(reference as never),
    );
  type Settled = { status: number; json: () => Promise<unknown> };
  const settle = (pending: Promise<unknown>) => {
    const result: { response?: Settled } = {};
    void pending.then((response) => {
      result.response = response as Settled;
    });
    return result;
  };
  const get = (
    signal = new AbortController().signal,
    headers = new Headers(),
    search = "",
  ) =>
    route.GET({
      headers,
      nextUrl: new URL(`https://app.test/api/schedules${search}`),
      signal,
    } as unknown as NextRequest);
  let errorSpy: jest.SpyInstance, warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    mockHistoryGuard.mockImplementation(
      jest.requireActual<typeof import("@/lib/suspensions")>(
        "@/lib/suspensions",
      ).assertUserCanAccessChatHistory as never,
    );
    mockAgentRuns.mockResolvedValue(true);
    mockQuery.mockImplementation((reference, _args, observe) =>
      getFunctionName(reference as never) === HISTORY
        ? mockHistoryRead(observe)
        : Promise.resolve(schedules),
    );
  });
  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
    mockHistoryGuard.mockReset();
    mockHistoryRead.mockReset();
    mockQuery.mockReset();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it("GET retries one transport timeout, then returns the saved schedules", async () => {
    mockHistoryRead
      .mockRejectedValueOnce(transportTimeout())
      .mockResolvedValueOnce(null);

    const result = settle(get());
    await jest.advanceTimersByTimeAsync(250);

    expect(result.response?.status).toBe(200);
    expect(await result.response?.json()).toEqual({
      enabled: true,
      agentEnabled: true,
      visible: true,
      schedules,
    });
    expect(reads()).toEqual([HISTORY, HISTORY, LIST]);
  });

  const failedHttpRead =
    (status: number, hasRetryAfter = false) =>
    (observe?: ServiceQueryResponseObserver) => {
      observe?.({ status, hasRetryAfter });
      return Promise.reject(new Error("Convex HTTP response failed"));
    };

  it("GET retries a 502 from the history access query and returns the saved schedules", async () => {
    mockHistoryRead
      .mockImplementationOnce(failedHttpRead(502))
      .mockResolvedValueOnce(null);

    const result = settle(get());
    await jest.advanceTimersByTimeAsync(249);
    expect(reads()).toEqual([HISTORY]);
    await jest.advanceTimersByTimeAsync(1);

    expect(result.response?.status).toBe(200);
    expect(await result.response?.json()).toEqual({
      enabled: true,
      agentEnabled: true,
      visible: true,
      schedules,
    });
    expect(reads()).toEqual([HISTORY, HISTORY, LIST]);
    expect(JSON.parse(warnSpy.mock.calls[0]![0])).toMatchObject({
      event: "history_access_gate_read_retry",
      reason: "bad_gateway",
      retry_limit: 1,
      attempt_timeout_ms: 4_000,
    });
  });

  it("GET applies a history access block returned after a 502", async () => {
    mockHistoryRead
      .mockImplementationOnce(failedHttpRead(502))
      .mockResolvedValueOnce({
        status: "active",
        category: "dispute_fraudulent",
        source: "stripe",
        source_id: "synthetic-source",
      });

    const result = settle(
      get(undefined, new Headers({ "If-None-Match": "*" })),
    );
    await jest.advanceTimersByTimeAsync(250);

    expect(result.response?.status).toBe(403);
    expect(reads()).toEqual([HISTORY, HISTORY]);
  });

  it("GET fails closed after a second 502 from the history access query", async () => {
    mockHistoryRead.mockImplementation(failedHttpRead(502));

    const result = settle(get());
    await jest.advanceTimersByTimeAsync(250);

    expect(result.response?.status).toBe(500);
    expect(reads()).toEqual([HISTORY, HISTORY]);
    expect(JSON.parse(warnSpy.mock.calls[1]![0])).toMatchObject({
      event: "history_access_gate_read_retry_result",
      outcome: "exhausted",
      retry_failure: "bad_gateway",
    });
  });

  it.each([
    [503, false],
    [502, true],
  ])(
    "GET leaves HTTP %d with Retry-After=%s on the existing failure path",
    async (status, hasRetryAfter) => {
      mockHistoryRead.mockImplementationOnce(
        failedHttpRead(status, hasRetryAfter),
      );

      expect((await get()).status).toBe(500);
      expect(reads()).toEqual([HISTORY]);
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  it("POST leaves a history access 502 on the existing single-read path", async () => {
    mockHistoryRead.mockImplementationOnce(failedHttpRead(502));

    expect((await post(saveReminder)).status).toBe(500);
    expect(reads()).toEqual([HISTORY]);
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("GET fails closed after a second transport timeout without reading schedules", async () => {
    mockHistoryRead.mockRejectedValue(transportTimeout());

    const result = settle(get());
    await jest.advanceTimersByTimeAsync(250);

    expect(result.response?.status).toBe(500);
    expect(reads()).toEqual([HISTORY, HISTORY]);
    expect(errorSpy).toHaveBeenCalledWith(
      "Finding report schedules request failed",
      { errorType: "TypeError", schedules_get_stage_v1: "history_access" },
    );
  });

  it.each([
    // This mock client never reports response headers to the list observer.
    [
      "",
      LIST,
      {
        schedules_get_stage_v1: "load_schedules",
        schedules_list_initial_response_v1: "unobserved",
      },
    ],
    [
      "?id=synthetic-report&at=123",
      "findingReports:readRun",
      { schedules_get_stage_v1: "read_report" },
    ],
  ])(
    "GET identifies the failed read for search %j without logging the error text",
    async (search, expectedRead, fields) => {
      mockHistoryRead.mockResolvedValue(null);
      mockQuery.mockImplementation((reference) =>
        getFunctionName(reference as never) === HISTORY
          ? mockHistoryRead()
          : Promise.reject(new Error("private upstream detail")),
      );

      const response = await get(undefined, undefined, search);

      expect(response.status).toBe(500);
      expect(reads()).toEqual([HISTORY, expectedRead]);
      expect(errorSpy.mock.calls).toEqual([
        [
          "Finding report schedules request failed",
          { errorType: "Error", ...fields },
        ],
      ]);
    },
  );

  it("GET bounds two silent reads at 4s each and returns 503 without reading schedules", async () => {
    mockHistoryRead.mockImplementation(silentRead);

    const result = settle(get());
    await jest.advanceTimersByTimeAsync(3_999);
    expect(reads()).toEqual([HISTORY]);
    await jest.advanceTimersByTimeAsync(251);
    expect(reads()).toEqual([HISTORY, HISTORY]);
    await jest.advanceTimersByTimeAsync(4_000);

    expect(result.response?.status).toBe(503);
    expect(reads()).toEqual([HISTORY, HISTORY]);
  });

  it.each([
    [
      "a blocked account",
      () =>
        mockHistoryRead.mockResolvedValue({
          status: "active",
          category: "dispute_fraudulent",
          source: "stripe",
          source_id: "synthetic-source",
        }),
      403,
    ],
    [
      "a canceled request",
      () => mockHistoryRead.mockImplementation(silentRead),
      500,
    ],
  ])(
    "GET stays closed for %s without a retry even with a wildcard ETag",
    async (_case, arrange, status) => {
      arrange();
      const controller = new AbortController();

      const result = settle(
        get(controller.signal, new Headers({ "If-None-Match": "*" })),
      );
      await jest.advanceTimersByTimeAsync(0);
      controller.abort();
      await jest.advanceTimersByTimeAsync(4_250);

      expect(result.response?.status).toBe(status);
      expect(reads()).toEqual([HISTORY]);
    },
  );

  it("POST keeps its single history read and writes nothing after a transport timeout", async () => {
    mockHistoryRead
      .mockRejectedValueOnce(transportTimeout())
      .mockResolvedValueOnce(null);

    const result = settle(
      post({
        action: "save",
        definition: { name: "Weekly digest", timing: once },
      }),
    );
    await jest.advanceTimersByTimeAsync(250);

    expect(result.response?.status).toBe(500);
    expect(reads()).toEqual([HISTORY]);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "Finding report schedules request failed",
      { errorType: "TypeError" },
    );
  });
});

describe("GET /api/schedules conditional ETag caching", () => {
  const get = (ifNoneMatch?: string) =>
    ({
      headers: new Headers(
        ifNoneMatch ? { "if-none-match": ifNoneMatch } : undefined,
      ),
      nextUrl: { searchParams: new URLSearchParams() },
    }) as unknown as NextRequest;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAgentRuns.mockResolvedValue(true);
    mockQuery.mockResolvedValue([{ id: "schedule-1" }]);
  });

  it("returns private ETag headers and answers 304 with 0 body bytes on matching If-None-Match", async () => {
    const first = await route.GET(get());
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(first.headers.get("Vary")).toBe("Cookie");
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^W\/"/);
    await expect(first.json()).resolves.toEqual({
      enabled: true,
      agentEnabled: true,
      visible: true,
      schedules: [{ id: "schedule-1" }],
    });

    const cached = await route.GET(get(etag!));
    expect(cached.status).toBe(304);
    expect(cached.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(cached.headers.get("Vary")).toBe("Cookie");
    expect(cached.headers.get("ETag")).toBe(etag);
    expect(await cached.text()).toBe("");
  });

  it("runs authentication before ETag evaluation even when If-None-Match is *", async () => {
    const { getUserIDAndPro } = await import("@/lib/auth/get-user-id");
    const { ChatSDKError } = await import("@/lib/errors");
    const unauthorized = new ChatSDKError("unauthorized:auth");
    jest
      .spyOn(unauthorized, "toResponse")
      .mockReturnValue(new Response(null, { status: 401 }));
    jest.mocked(getUserIDAndPro).mockRejectedValueOnce(unauthorized);

    const response = await route.GET(get("*"));

    expect(response.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe("GET /api/schedules list read over the signed service transport", () => {
  const HISTORY = "userSuspensions:getActiveChatAccessBlockByUser";
  const LIST = "findingReports:list";
  type Reply = () => Response | Promise<Response>;
  const success =
    (value: unknown): Reply =>
    () =>
      new Response(JSON.stringify({ status: "success", value, logLines: [] }));
  const status =
    (code: number, headers?: Record<string, string>): Reply =>
    () =>
      new Response("synthetic upstream failure", { status: code, headers });
  const clear = success(null);
  const current = [{ id: "schedule-current", name: "Current" }];
  // Request sent, no headers, and the transport ignores its abort signal.
  // A release delivers the late reply.
  const releases: (() => void)[] = [];
  const stall =
    (late: Reply = clear): Reply =>
    () =>
      new Promise<Response>((resolve) => releases.push(() => resolve(late())));
  const stalled = stall();
  // Resolves once the transport receives this read, after real WebCrypto.
  const received = (reply: Reply) => {
    const dispatched = Promise.withResolvers<void>();
    const tracked: Reply = () => {
      dispatched.resolve();
      return reply();
    };
    return { dispatched: dispatched.promise, reply: tracked };
  };
  const replies = new Map<string, Reply[]>();
  const transport = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
    async (_input, init) => {
      const wire = JSON.parse(String(init?.body));
      // Every read reaches the transport signed, never with the raw key.
      expect(wire.args[0].serviceKey).toMatch(/^hmac1\./);
      const reply = replies.get(wire.path)?.shift();
      if (!reply) throw new Error(`unexpected read ${wire.path}`);
      return reply();
    },
  );
  const reads = () =>
    transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).path);
  const arrange = (path: string, ...queue: Reply[]) => replies.set(path, queue);
  const originalFetch = globalThis.fetch;
  let requestController: AbortController;
  let pendingGet: Promise<Response> | undefined;
  const get = (search = "") =>
    (pendingGet = route.GET({
      headers: new Headers(),
      nextUrl: new URL(`https://app.test/api/schedules${search}`),
      signal: requestController.signal,
    } as unknown as NextRequest));
  const logs = (spy: jest.SpyInstance, event: string) =>
    spy.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(String(line));
        } catch {
          return undefined;
        }
      })
      .filter((entry) => entry?.event === event);
  let errorSpy: jest.SpyInstance, warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;

  const retryStarted = (event = "schedules_list_read_retry") => {
    const started = Promise.withResolvers<void>();
    warnSpy.mockImplementation((line: unknown) => {
      if (typeof line === "string" && line.startsWith(`{"event":"${event}",`))
        started.resolve();
    });
    return started.promise;
  };
  // WebCrypto runs outside Jest's fake timers. Await the event, and fail
  // immediately if the request completes without reaching that stage.
  const beforeResponse = (
    stage: string,
    reached: Promise<void>,
    response: Promise<Response>,
  ) =>
    Promise.race([
      reached,
      response.then(() => {
        throw new Error(`Schedules responded before ${stage}`);
      }),
    ]);

  beforeAll(() => {
    globalThis.fetch = (...args) => transport(...args);
  });
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    requestController = new AbortController();
    pendingGet = undefined;
    mockRealConvexClient.enabled = true;
    replies.clear();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    mockHistoryGuard.mockImplementation(
      jest.requireActual<typeof import("@/lib/suspensions")>(
        "@/lib/suspensions",
      ).assertUserCanAccessChatHistory as never,
    );
    mockAgentRuns.mockResolvedValue(true);
    mockReminders.mockResolvedValue(true);
  });
  afterEach(async () => {
    try {
      requestController.abort();
      for (const release of releases.splice(0)) release();
      await pendingGet;
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
      mockRealConvexClient.enabled = false;
      mockHistoryGuard.mockReset();
      mockAgentRuns.mockReset();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("retries a list read without headers after 10s and ignores its late reply", async () => {
    arrange(HISTORY, clear);
    const first = received(stall(success([{ id: "schedule-stale" }])));
    const retry = received(success(current));
    arrange(LIST, first.reply, retry.reply);

    const started = retryStarted();
    const pending = get();
    await beforeResponse("the first list read", first.dispatched, pending);
    await jest.advanceTimersByTimeAsync(9_999);
    expect(reads()).toEqual([HISTORY, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    await beforeResponse("the list retry", started, pending);
    // The aborted first transport replies anyway, during the backoff.
    for (const release of releases.splice(0)) release();
    await jest.advanceTimersByTimeAsync(250);
    await beforeResponse("the retried list read", retry.dispatched, pending);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: true,
      agentEnabled: true,
      visible: true,
      schedules: current,
    });
    expect(reads()).toEqual([HISTORY, LIST, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([
      {
        event: "schedules_list_read_retry",
        reason: "deadline_exceeded",
        retry_limit: 1,
        retry_window_ms: 4_000,
      },
    ]);
    expect(logs(infoSpy, "schedules_list_read_retry_result")).toEqual([
      expect.objectContaining({
        reason: "deadline_exceeded",
        outcome: "read_succeeded",
      }),
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("keeps a late first reply from classifying a failed retry", async () => {
    arrange(HISTORY, clear);
    const first = received(stall(status(502)));
    const retry = received(status(503));
    arrange(LIST, first.reply, retry.reply);

    const started = retryStarted();
    const pending = get();
    await beforeResponse("the first list read", first.dispatched, pending);
    await jest.advanceTimersByTimeAsync(10_000);
    await beforeResponse("the list retry", started, pending);
    for (const release of releases.splice(0)) release();
    await jest.advanceTimersByTimeAsync(250);
    await beforeResponse("the retried list read", retry.dispatched, pending);
    const response = await pending;

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry_result")).toEqual([
      expect.objectContaining({
        reason: "deadline_exceeded",
        outcome: "exhausted",
      }),
    ]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          errorType: "Error",
          schedules_get_stage_v1: "load_schedules",
          schedules_list_initial_response_v1: "unobserved",
        },
      ],
    ]);
  });

  it("does not retry a stalled list read once the request is canceled", async () => {
    arrange(HISTORY, clear);
    const first = received(stalled);
    arrange(LIST, first.reply, success(current));

    const pending = get();
    await beforeResponse("the first list read", first.dispatched, pending);
    await jest.advanceTimersByTimeAsync(5_000);
    requestController.abort();
    const response = await pending;
    await jest.advanceTimersByTimeAsync(10_000);

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          // The request's own abort reason, not a list deadline.
          errorType: expect.not.stringMatching(/^TimeoutError$/),
          schedules_get_stage_v1: "load_schedules",
          schedules_list_initial_response_v1: "unobserved",
        },
      ],
    ]);
  });

  it("ends a stalled list read at 10s once the history retry spent the budget", async () => {
    arrange(HISTORY, status(502), clear);
    const first = received(stalled);
    arrange(LIST, first.reply, success(current));

    const started = retryStarted("history_access_gate_read_retry");
    const pending = get();
    await beforeResponse("the history retry", started, pending);
    await jest.advanceTimersByTimeAsync(250);
    await beforeResponse("the stalled list read", first.dispatched, pending);
    // Past a retry's backoff, so a wrongful retry returns its schedules.
    await jest.advanceTimersByTimeAsync(10_250);
    const response = await pending;

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, HISTORY, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          errorType: "TimeoutError",
          schedules_get_stage_v1: "load_schedules",
          schedules_list_initial_response_v1: "unobserved",
        },
      ],
    ]);
  });

  it("does not retry a list read whose body stalls after headers", async () => {
    arrange(HISTORY, clear);
    // The body is requested only after the headers reach the observer.
    const bodyRequested = Promise.withResolvers<void>();
    const stalledBody = () =>
      new Response(
        new ReadableStream(
          {
            start(controller) {
              releases.push(() => controller.close());
            },
            pull() {
              bodyRequested.resolve();
              return new Promise<void>(() => {});
            },
          },
          { highWaterMark: 0 },
        ),
      );
    arrange(LIST, stalledBody, success(current));

    const pending = get();
    await beforeResponse("the list body read", bodyRequested.promise, pending);
    // Past a retry's backoff, so a wrongful retry returns its schedules.
    await jest.advanceTimersByTimeAsync(10_250);
    const response = await pending;

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          errorType: "TimeoutError",
          schedules_get_stage_v1: "load_schedules",
          schedules_list_initial_response_v1: "http_200",
        },
      ],
    ]);
  });

  it.each([
    [502, "bad_gateway"],
    [520, "http_520"],
  ] as const)("recovers the list after HTTP %i", async (code, reason) => {
    arrange(HISTORY, clear);
    arrange(LIST, status(code), success(current));

    const started = retryStarted();
    const pending = get();
    await beforeResponse("the list retry", started, pending);
    await jest.advanceTimersByTimeAsync(249);
    expect(reads()).toEqual([HISTORY, LIST]);
    await jest.advanceTimersByTimeAsync(1);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toMatch(/^W\//);
    expect(await response.json()).toEqual({
      enabled: true,
      agentEnabled: true,
      visible: true,
      schedules: current,
    });
    expect(reads()).toEqual([HISTORY, LIST, LIST]);
    // Closed fields only: no user, request or upstream details.
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([
      {
        event: "schedules_list_read_retry",
        reason,
        retry_limit: 1,
        retry_window_ms: 4_000,
      },
    ]);
    expect(logs(infoSpy, "schedules_list_read_retry_result")).toEqual([
      {
        event: "schedules_list_read_retry_result",
        reason,
        retry_limit: 1,
        retry_window_ms: 4_000,
        outcome: "read_succeeded",
      },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each([502, 520])("history retry blocks list %i retry", async (code) => {
    arrange(HISTORY, status(502), clear);
    arrange(LIST, status(code), success(current));

    const started = retryStarted("history_access_gate_read_retry");
    const pending = get();
    await beforeResponse("the history retry", started, pending);
    await jest.advanceTimersByTimeAsync(250);
    const response = await pending;

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, HISTORY, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          errorType: "Error",
          schedules_get_stage_v1: "load_schedules",
          schedules_list_initial_response_v1: "other",
        },
      ],
    ]);
  });

  it.each([
    ["520 with Retry-After", status(520, { "Retry-After": "1" }), "other"],
    ["502 with Retry-After", status(502, { "Retry-After": "1" }), "other"],
    [
      "502 with an interrupted response body",
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 502 },
        ),
      "other",
    ],
    ["503", status(503), "other"],
    ["500", status(500), "other"],
    ["429", status(429), "http_429"],
    ["403", status(403), "other_4xx"],
    [
      "an application rejection",
      () =>
        new Response(
          JSON.stringify({
            status: "error",
            errorMessage: "synthetic authorization decline",
            logLines: [],
          }),
        ),
      "http_200",
    ],
    [
      "a transport failure before response headers",
      () => {
        throw new TypeError("fetch failed");
      },
      "unobserved",
    ],
  ] as const)(
    "does not retry a list read that fails with %s",
    async (_name, reply, initialResponse) => {
      arrange(HISTORY, clear);
      arrange(LIST, reply);

      const response = await get();

      expect(response.status).toBe(500);
      expect(reads()).toEqual([HISTORY, LIST]);
      expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
      // Only the closed status class: never the upstream body or message.
      expect(errorSpy.mock.calls).toEqual([
        [
          "Finding report schedules request failed",
          {
            errorType: expect.any(String),
            schedules_get_stage_v1: "load_schedules",
            schedules_list_initial_response_v1: initialResponse,
          },
        ],
      ]);
    },
  );

  it("does not retry a 502 from the report read", async () => {
    const READ_RUN = "findingReports:readRun";
    arrange(HISTORY, clear);
    arrange(READ_RUN, status(502), success([]));

    const response = await get("?id=synthetic-report&at=123");

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, READ_RUN]);
    expect(logs(warnSpy, "schedules_list_read_retry")).toEqual([]);
  });

  it("POST keeps its single list read on a 502 and writes nothing", async () => {
    arrange(HISTORY, clear);
    arrange(LIST, status(502), success([{ id: "schedule-1" }]));

    const response = await post({ action: "run", id: "schedule-1" });

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST]);
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it.each([502, 520])("repeated list %i returns 500", async (code) => {
    arrange(HISTORY, clear);
    arrange(LIST, status(code), status(code));

    const started = retryStarted();
    const pending = get();
    await beforeResponse("the list retry", started, pending);
    await jest.advanceTimersByTimeAsync(250);
    const response = await pending;

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      message: "Could not update schedules. Try again.",
    });
    expect(reads()).toEqual([HISTORY, LIST, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry_result")).toEqual([
      expect.objectContaining({ outcome: "exhausted" }),
    ]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          errorType: "Error",
          schedules_get_stage_v1: "load_schedules",
          schedules_list_initial_response_v1: "other",
        },
      ],
    ]);
  });

  it("ends a stalled retry 4s after the first 502, backoff included", async () => {
    arrange(HISTORY, clear);
    const retry = received(stalled);
    arrange(LIST, status(502), retry.reply);

    const started = retryStarted();
    const pending = get();
    await beforeResponse("the list retry", started, pending);
    await jest.advanceTimersByTimeAsync(250);
    await beforeResponse("the stalled list read", retry.dispatched, pending);
    let responded = false;
    void pending.then(() => {
      responded = true;
    });
    await jest.advanceTimersByTimeAsync(3_749);
    expect(responded).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const response = await pending;

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry_result")).toEqual([
      expect.objectContaining({ outcome: "deadline_exceeded" }),
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      "Finding report schedules request failed",
      {
        errorType: "TimeoutError",
        schedules_get_stage_v1: "load_schedules",
        schedules_list_initial_response_v1: "other",
      },
    );
  });

  it("does not start the retry once the request is canceled during backoff", async () => {
    arrange(HISTORY, clear);
    arrange(LIST, status(502), success(current));
    const started = retryStarted();
    const pending = get();
    await beforeResponse("the list retry", started, pending);
    requestController.abort();
    const response = await pending;
    await jest.advanceTimersByTimeAsync(4_000);

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST]);
    expect(logs(warnSpy, "schedules_list_read_retry_result")).toEqual([
      expect.objectContaining({ outcome: "canceled" }),
    ]);
  });

  it("keeps a sibling flag failure and abandons the pending list retry", async () => {
    arrange(HISTORY, clear);
    arrange(LIST, status(502), success(current));
    const flag = Promise.withResolvers<boolean>();
    releases.push(() => flag.resolve(false));
    mockAgentRuns.mockReturnValueOnce(flag.promise);

    const started = retryStarted();
    const pending = get();
    await beforeResponse("the list retry", started, pending);
    flag.reject(new RangeError("synthetic flag failure"));
    const response = await pending;
    await jest.advanceTimersByTimeAsync(4_000);

    expect(response.status).toBe(500);
    expect(reads()).toEqual([HISTORY, LIST]);
    expect(errorSpy.mock.calls).toEqual([
      [
        "Finding report schedules request failed",
        {
          errorType: "RangeError",
          schedules_get_stage_v1: "load_schedules",
          // The list's first read, not the sibling failure, sets the class.
          schedules_list_initial_response_v1: "other",
        },
      ],
    ]);
    expect(logs(warnSpy, "schedules_list_read_retry_result")).toEqual([
      expect.objectContaining({ outcome: "canceled" }),
    ]);
  });
});
