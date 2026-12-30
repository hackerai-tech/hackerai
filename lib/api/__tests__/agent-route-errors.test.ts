jest.mock("next/server", () => {
  class MockNextResponse {
    public status: number;
    private body: unknown;

    constructor(body?: unknown, init?: ResponseInit) {
      this.body = body ?? "";
      this.status = init?.status ?? 200;
    }

    static json(body: unknown, init?: ResponseInit) {
      return new MockNextResponse(JSON.stringify(body), init);
    }

    async json() {
      return JSON.parse(String(this.body));
    }

    async text() {
      return String(this.body);
    }
  }

  Object.defineProperty(globalThis, "Response", {
    value: MockNextResponse,
    configurable: true,
  });

  return {
    NextResponse: MockNextResponse,
  };
});

import { ConvexError } from "convex/values";
import { handleAgentRouteError } from "@/lib/api/agent-route-errors";
import { ChatSDKError } from "@/lib/errors";
import {
  selectedComputerOfflineError,
  type SelectedComputerLookup,
} from "@/lib/sandbox/selected-computer-diagnostics";

describe("handleAgentRouteError", () => {
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;

  beforeEach(() => {
    console.error = jest.fn();
    console.warn = jest.fn();
  });

  afterEach(() => {
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
  });

  test("returns ChatSDKError responses without extra logging", async () => {
    const response = handleAgentRouteError({
      error: new ChatSDKError("bad_request:api", "Missing chatId"),
      endpoint: "agent",
      action: "start",
      fallbackMessage: "Failed to start agent",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "bad_request:api",
      cause: "Missing chatId",
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  test("returns a generic 500 response and logs start failures with trigger label", async () => {
    const error = new Error("queue unavailable");
    const response = handleAgentRouteError({
      error,
      endpoint: "agent",
      action: "start",
      fallbackMessage: "Failed to start agent",
      context: {
        requestId: "iad1::abc",
        userId: "user_123",
        chatId: "chat_123",
        runId: "run_123",
        stage: "trigger_task",
      },
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "bad_request:api",
      cause: "Failed to start agent",
    });
    const payload = JSON.parse(
      String((console.error as jest.Mock).mock.calls[0][0]),
    );
    expect(payload).toMatchObject({
      level: "error",
      event: "agent_route_failed",
      service: "hackerai-web",
      endpoint: "agent",
      action: "start",
      log_message: "[agent] failed to trigger task",
      request_id: "iad1::abc",
      user_id: "user_123",
      chat_id: "chat_123",
      trigger_run_id: "run_123",
      stage: "trigger_task",
      error_name: "Error",
      error_message: "queue unavailable",
    });
    expect(payload.timestamp).toEqual(expect.any(String));
  });

  test("logs non-start actions with the action-specific label", async () => {
    const error = new Error("cancel failed");
    const response = handleAgentRouteError({
      error,
      endpoint: "agent-long",
      action: "cancel",
      fallbackMessage: "Failed to cancel agent task",
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "bad_request:api",
      cause: "Failed to cancel agent task",
    });
    const payload = JSON.parse(
      String((console.error as jest.Mock).mock.calls[0][0]),
    );
    expect(payload).toMatchObject({
      level: "error",
      event: "agent_route_failed",
      endpoint: "agent-long",
      action: "cancel",
      log_message: "[agent-long] cancel failed",
      error_name: "Error",
      error_message: "cancel failed",
    });
  });

  test("preserves plain object error details in structured logs", async () => {
    const error = { code: "trigger_unavailable", detail: "API outage" };
    const response = handleAgentRouteError({
      error,
      endpoint: "agent",
      action: "resume",
      fallbackMessage: "Failed to resume run",
    });

    expect(response.status).toBe(500);
    const payload = JSON.parse(
      String((console.error as jest.Mock).mock.calls[0][0]),
    );
    expect(payload).toMatchObject({
      event: "agent_route_failed",
      error_name: "object",
      error_message: JSON.stringify(error),
      error_code: "trigger_unavailable",
    });
  });
});

describe("Agent start goal reconciliation failures", () => {
  let error: jest.SpyInstance;
  beforeEach(() => {
    error = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    error.mockRestore();
  });

  const reconciliationFields = [
    "goal_reconciliation_diagnostic_version",
    "goal_reconciliation_step",
    "goal_reconciliation_failure_kind",
    "goal_reconciliation_convex_request_id",
  ];
  const suspended = () =>
    Object.assign(
      new ConvexError("[Request ID: ABCDEF0123456789] Server Error"),
      {
        data: {
          code: "CHAT_ACCESS_SUSPENDED",
          message: "PRIVATE_SUSPENSION_MESSAGE",
          suspensionCategory: "PRIVATE_CATEGORY",
        },
      },
    );
  const fail = async (
    failure: unknown,
    {
      endpoint = "/api/agent",
      action = "start",
      context = {},
    }: {
      endpoint?: string;
      action?: Parameters<typeof handleAgentRouteError>[0]["action"];
      context?: Record<string, unknown>;
    } = {},
  ) => {
    const response = handleAgentRouteError({
      error: failure,
      endpoint: endpoint as any,
      action,
      fallbackMessage: "Failed to start agent run",
      context: context as any,
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      code: "bad_request:api",
      message: "Something went wrong. Please try again later.",
      cause: "Failed to start agent run",
    });
    expect(error).toHaveBeenCalledTimes(1);
    return JSON.parse(String(error.mock.calls[0][0]));
  };

  const unavailable = "Goal chat unavailable";
  const initialRead = {
    stage: "reconcile_goal",
    goalReconciliationStep: "get_goal",
  };
  test.each([
    ["a plain object", { data: unavailable }, initialRead],
    ["an error message", new Error(unavailable), initialRead],
    ["a near miss", new ConvexError(unavailable + "."), initialRead],
    ["suspension", suspended(), initialRead],
    [
      "a later read",
      new ConvexError(unavailable),
      { ...initialRead, goalReconciliationStep: "reload_goal" },
    ],
    [
      "settlement",
      new ConvexError(unavailable),
      { ...initialRead, goalReconciliationStep: "finish_goal" },
    ],
    [
      "another stage",
      new ConvexError(unavailable),
      { ...initialRead, stage: "sessions.start" },
    ],
  ] as const)("keeps the original 500 for %s", async (_, failure, context) => {
    await fail(failure, { context });
  });

  test("a throwing warning sink cannot change an unavailable chat response", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    try {
      const response = handleAgentRouteError({
        error: new ConvexError(unavailable),
        endpoint: "/api/agent",
        action: "start",
        fallbackMessage: "Failed to start agent run",
        context: {
          stage: "reconcile_goal",
          goalReconciliationStep: "get_goal",
        },
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe("not_found:chat");
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test.each(["/api/agent", "/api/agent-long"])(
    "adds the finite reconcile step, kind and backend join on %s",
    async (endpoint) => {
      const fields = await fail(suspended(), {
        endpoint,
        context: {
          stage: "reconcile_goal",
          goalReconciliationStep: "finish_goal",
        },
      });
      expect(fields).toMatchObject({
        event: "agent_route_failed",
        endpoint,
        action: "start",
        stage: "reconcile_goal",
        goal_reconciliation_diagnostic_version: 1,
        goal_reconciliation_step: "finish_goal",
        goal_reconciliation_failure_kind: "chat_access_suspended",
        goal_reconciliation_convex_request_id: "abcdef0123456789",
      });
      // Structured Convex data stays out of the existing error event.
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  test.each([
    ["a later start stage", {}, { stage: "persist_user_message" }],
    ["a non-start action", { action: "resume" }, { stage: "reconcile_goal" }],
    [
      "another endpoint",
      { endpoint: "/api/chat" },
      { stage: "reconcile_goal" },
    ],
  ] as const)("leaves %s unchanged", async (_label, options, context) => {
    const fields = await fail(suspended(), {
      ...options,
      context: { ...context, goalReconciliationStep: "finish_goal" },
    });
    for (const key of reconciliationFields)
      expect(fields).not.toHaveProperty(key);
  });

  const stepAccessor = jest.fn(() => "finish_goal");
  test.each([
    ["absent", {}],
    ["outside the closed set", { goalReconciliationStep: "PRIVATE_STEP" }],
    [
      "an accessor",
      Object.defineProperty({}, "goalReconciliationStep", {
        get: stepAccessor,
        enumerable: false,
      }),
    ],
  ])("reports a step that is %s as unknown", async (_label, marker) => {
    const context = Object.defineProperties(
      { stage: "reconcile_goal" },
      Object.getOwnPropertyDescriptors(marker),
    );
    const fields = await fail(new TypeError("fetch failed"), { context });
    expect(fields).toMatchObject({
      goal_reconciliation_step: "unknown",
      goal_reconciliation_failure_kind: "type_error",
      goal_reconciliation_convex_request_id: "none",
    });
    expect(stepAccessor).not.toHaveBeenCalled();
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  });

  test("keeps the original 500 when the error cannot be inspected", async () => {
    const dataGetter = jest.fn(() => "Goal chat unavailable");
    const accessor = new Error("[Request ID: abcdef0123456789]");
    Object.defineProperty(accessor, "data", { get: dataGetter });
    const hostile = new Proxy(new Error("synthetic"), {
      getOwnPropertyDescriptor() {
        throw new Error("PRIVATE_TRAP");
      },
    });
    const context = {
      stage: "reconcile_goal",
      goalReconciliationStep: "get_goal",
    };
    expect(await fail(accessor, { context })).toMatchObject({
      goal_reconciliation_failure_kind: "other_error",
      goal_reconciliation_convex_request_id: "abcdef0123456789",
    });
    expect(dataGetter).not.toHaveBeenCalled();
    error.mockClear();
    expect(await fail(hostile, { context })).toMatchObject({
      goal_reconciliation_step: "get_goal",
      goal_reconciliation_failure_kind: "unreadable_error",
      goal_reconciliation_convex_request_id: "none",
    });
  });
});

describe("typed Agent service-unavailable receipts", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  test.each([
    ["/api/agent", "start", "tasks.trigger"],
    ["/api/agent-long", "start", "sessions.start"],
    ["/api/agent", "status", "get_chat"],
    ["/api/agent-long", "status", "retrieve_trigger_run"],
  ] as const)(
    "records the typed503 boundary for %s %s without replacing its response",
    async (endpoint, action, stage) => {
      const error = new ChatSDKError("offline:sandbox", "PRIVATE_CAUSE", {
        value: "PRIVATE_METADATA",
      });
      const original = error.toResponse();
      const toResponse = jest
        .spyOn(error, "toResponse")
        .mockReturnValue(original);
      const response = handleAgentRouteError({
        error,
        endpoint,
        action,
        fallbackMessage: "PRIVATE_FALLBACK",
        context: {
          requestId: "sin1::abcde-1794139010452-8943ba28f213",
          stage,
          userId: "PRIVATE_USER",
          chatId: "PRIVATE_CHAT",
          runId: "PRIVATE_RUN",
          approvalSessionId: "PRIVATE_APPROVAL",
        },
      });
      expect(response).toBe(original);
      expect(toResponse).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "offline:sandbox",
        cause: "PRIVATE_CAUSE",
        metadata: { value: "PRIVATE_METADATA" },
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const fields = JSON.parse(warn.mock.calls[0][0]);
      expect(fields).toMatchObject({
        event: "agent_route_service_unavailable",
        agent_route_error_diagnostic_version: 1,
        http_status: 503,
        endpoint,
        action,
        stage,
        error_code: "offline:sandbox",
        request_id_kind: "vercel",
        request_id: "sin1::abcde-1794139010452-8943ba28f213",
      });
      expect(Object.keys(fields).sort()).toEqual(
        [
          "timestamp",
          "level",
          "event",
          "service",
          "agent_route_error_diagnostic_version",
          "http_status",
          "endpoint",
          "action",
          "stage",
          "error_code",
          "request_id_kind",
          "request_id",
        ].sort(),
      );
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  test("omits private or accessor metadata instead of coercing it", () => {
    const error = new ChatSDKError("offline:sandbox", "PRIVATE_CAUSE");
    const getter = jest.fn(() => "PRIVATE_ACCESSOR");
    const stringify = jest.fn(() => "PRIVATE_COERCION");
    const context = { stage: { toString: stringify } };
    Object.defineProperty(context, "requestId", { get: getter });
    handleAgentRouteError({
      error,
      endpoint: "/api/agent",
      action: "start",
      fallbackMessage: "PRIVATE",
      context: context as any,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const fields = JSON.parse(warn.mock.calls[0][0]);
    expect(fields).toMatchObject({
      stage: "unknown",
      request_id_kind: "unavailable",
    });
    expect(fields).not.toHaveProperty("request_id");
    expect(getter).not.toHaveBeenCalled();
    expect(stringify).not.toHaveBeenCalled();
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  });

  test("does not let an unavailable diagnostic sink alter the typed response", () => {
    const error = new ChatSDKError("offline:sandbox", "original response");
    const original = error.toResponse();
    jest.spyOn(error, "toResponse").mockReturnValue(original);
    warn.mockImplementation(() => {
      throw new Error("sink unavailable");
    });
    expect(
      handleAgentRouteError({
        error,
        endpoint: "/api/agent",
        action: "status",
        fallbackMessage: "fallback",
      }),
    ).toBe(original);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["8d31cf94-03cf-4c8e-a5bb-a7f5da637285", "uuid"],
    ["https://PRIVATE_TARGET/path", "unavailable"],
    ["PRIVATE".repeat(1000), "unavailable"],
    [undefined, "unavailable"],
  ])("keeps request correlation opaque for %s", (requestId, kind) => {
    handleAgentRouteError({
      error: new ChatSDKError("offline:sandbox"),
      endpoint: "/api/agent",
      action: "status",
      fallbackMessage: "fallback",
      context: { requestId, stage: "authenticate" },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const fields = JSON.parse(warn.mock.calls[0][0]);
    expect(fields.request_id_kind).toBe(kind);
    if (kind === "uuid") expect(fields.request_id).toBe(requestId);
    else expect(fields).not.toHaveProperty("request_id");
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  });

  test("does not log arbitrary typed-error properties or invoke accessors", () => {
    const error = new ChatSDKError("offline:sandbox", "PRIVATE");
    const original = error.toResponse();
    jest.spyOn(error, "toResponse").mockReturnValue(original);
    const getter = jest.fn(() => "PRIVATE_SURFACE");
    Object.defineProperty(error, "surface", { get: getter });
    Object.defineProperty(error, "type", { value: "PRIVATE_TYPE" });
    expect(
      handleAgentRouteError({
        error,
        endpoint: "/api/agent",
        action: "start",
        fallbackMessage: "PRIVATE",
      }),
    ).toBe(original);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0][0]).error_code).toBe("unrecognized");
    expect(getter).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
  });

  test("uses the actual returned status instead of assuming every offline error is503", () => {
    const error = new ChatSDKError("offline:sandbox");
    error.statusCode = 500;
    const response = handleAgentRouteError({
      error,
      endpoint: "/api/agent",
      action: "start",
      fallbackMessage: "fallback",
    });
    expect(response.status).toBe(500);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each(["resume", "cancel", "approve", "reply"] as const)(
    "keeps %s outside the measured entrypoints",
    (action) => {
      const error = new ChatSDKError("offline:sandbox");
      expect(
        handleAgentRouteError({
          error,
          endpoint: "/api/agent",
          action,
          fallbackMessage: "fallback",
        }).status,
      ).toBe(503);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test.each([
    "bad_request",
    "unauthorized",
    "not_found",
    "rate_limit",
  ] as const)("does not add a service-unavailable receipt for %s", (type) => {
    const error = new ChatSDKError(`${type}:api`);
    const original = error.toResponse();
    jest.spyOn(error, "toResponse").mockReturnValue(original);
    expect(
      handleAgentRouteError({
        error,
        endpoint: "/api/agent",
        action: "start",
        fallbackMessage: "fallback",
      }),
    ).toBe(original);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("selected-computer lookup on the typed503 receipt", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  const lookup: SelectedComputerLookup = {
    requestedKind: "desktop_environment",
    resolvedKind: "desktop_alias",
    registryMatch: true,
    quarantinedMatch: false,
    staleMatch: true,
    otherAvailable: false,
    presence: "reliable",
  };
  const requestId = "bom1::rqd9k-1794820167388-2a61d2a33bf5";
  const offlineCause =
    "The selected computer is disconnected. Reconnect that computer to continue this task.";

  const respond = (
    error: unknown,
    endpoint: string,
    action: Parameters<typeof handleAgentRouteError>[0]["action"],
  ) => {
    const original = (error as ChatSDKError).toResponse();
    jest.spyOn(error as ChatSDKError, "toResponse").mockReturnValue(original);
    const response = handleAgentRouteError({
      error,
      endpoint: endpoint as any,
      action,
      fallbackMessage: "PRIVATE_FALLBACK",
      context: {
        requestId,
        stage: "prepare_desktop_attachments",
        userId: "PRIVATE_USER",
        chatId: "PRIVATE_CHAT",
      },
    });
    expect(response).toBe(original);
    return response;
  };

  test.each([
    ["/api/agent", "start"],
    ["/api/agent-long", "status"],
  ] as const)(
    "adds the exact failure's server tuple on %s %s without exposing it",
    async (endpoint, action) => {
      const error = selectedComputerOfflineError(lookup, "acquisition");
      const response = respond(error, endpoint, action);
      expect(response.status).toBe(503);
      // The client response stays the existing wire error with no tuple.
      expect(await response.json()).toEqual({
        code: "offline:sandbox",
        message: offlineCause,
        cause: offlineCause,
      });
      expect(error.metadata).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0][0])).toEqual({
        timestamp: expect.any(String),
        level: "warn",
        event: "agent_route_service_unavailable",
        service: "hackerai-web",
        agent_route_error_diagnostic_version: 1,
        http_status: 503,
        endpoint,
        action,
        stage: "prepare_desktop_attachments",
        error_code: "offline:sandbox",
        request_id_kind: "vercel",
        request_id: requestId,
        selected_computer_diagnostic_version: 1,
        selected_computer_failure_phase: "acquisition",
        selected_computer_requested_kind: "desktop_environment",
        selected_computer_resolved_kind: "desktop_alias",
        selected_computer_registry_match: true,
        selected_computer_quarantined_match: false,
        selected_computer_stale_match: true,
        selected_computer_other_available: false,
        selected_computer_presence: "reliable",
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
    },
  );

  test("reports an unavailable lookup as null facts rather than absence", () => {
    respond(
      selectedComputerOfflineError(undefined, "prompt_context"),
      "/api/agent",
      "start",
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0][0])).toMatchObject({
      selected_computer_diagnostic_version: 1,
      selected_computer_failure_phase: "prompt_context",
      selected_computer_requested_kind: "unavailable",
      selected_computer_resolved_kind: "unavailable",
      selected_computer_registry_match: null,
      selected_computer_quarantined_match: null,
      selected_computer_stale_match: null,
      selected_computer_other_available: null,
      selected_computer_presence: "unavailable",
    });
  });

  test("does not admit copied, client-supplied or wrapped tuples", () => {
    const real = selectedComputerOfflineError(lookup, "acquisition");
    const tuple = {
      selected_computer_diagnostic_version: 1,
      selected_computer_presence: "PRIVATE_SPOOF",
    };
    const copied = Object.assign(
      new ChatSDKError("offline:sandbox", offlineCause, tuple),
      tuple,
    );
    const wrapped = new Proxy(real, {});
    for (const error of [copied, wrapped]) {
      warn.mockClear();
      expect(respond(error, "/api/agent", "start").status).toBe(503);
      expect(warn).toHaveBeenCalledTimes(1);
      const fields = JSON.parse(warn.mock.calls[0][0]);
      expect(
        Object.keys(fields).filter((key) =>
          key.startsWith("selected_computer"),
        ),
      ).toEqual([]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
    }
  });

  test.each([
    ["/api/agent", "resume"],
    ["/api/chat", "start"],
  ] as const)("keeps %s %s outside the measured gate", (endpoint, action) => {
    const error = selectedComputerOfflineError(lookup, "acquisition");
    expect(respond(error, endpoint, action).status).toBe(503);
    expect(warn).not.toHaveBeenCalled();
  });

  test("returns the original response when the diagnostic sink throws", () => {
    warn.mockImplementation(() => {
      throw new Error("sink unavailable");
    });
    const error = selectedComputerOfflineError(lookup, "acquisition");
    expect(respond(error, "/api/agent", "start").status).toBe(503);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("typed Agent start forbidden receipts", () => {
  const previousBuild = process.env.VERCEL_GIT_COMMIT_SHA;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    if (previousBuild === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = previousBuild;
  });

  const forbidden = (
    endpoint: string,
    action: Parameters<typeof handleAgentRouteError>[0]["action"],
    context: Record<string, unknown> = {},
    error = new ChatSDKError("forbidden:chat", "PRIVATE_CAUSE", {
      suspensionCategory: "PRIVATE_METADATA",
    }),
  ) => {
    const original = error.toResponse();
    const toResponse = jest
      .spyOn(error, "toResponse")
      .mockReturnValue(original);
    const response = handleAgentRouteError({
      error,
      endpoint: endpoint as any,
      action,
      fallbackMessage: "PRIVATE_FALLBACK",
      context: context as any,
    });
    expect(response).toBe(original);
    expect(toResponse).toHaveBeenCalledTimes(1);
    return response;
  };

  test.each([
    ["/api/agent", "A".repeat(40), { web_build_commit: "a".repeat(40) }],
    ["/api/agent-long", "PRIVATE_BUILD", {}],
  ] as const)(
    "records one bounded receipt for a returned %s start403",
    async (endpoint, build, buildField) => {
      process.env.VERCEL_GIT_COMMIT_SHA = build;
      const response = forbidden(endpoint, "start", {
        requestId: "sin1::abcde-1794139010452-8943ba28f213",
        stage: "load_chat_and_preferences",
        guardBoundary: "chat_owner_gate",
        userId: "PRIVATE_USER",
        chatId: "PRIVATE_CHAT",
        runId: "PRIVATE_RUN",
        approvalSessionId: "PRIVATE_APPROVAL",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "forbidden:chat",
        cause: "PRIVATE_CAUSE",
        metadata: { suspensionCategory: "PRIVATE_METADATA" },
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const fields = JSON.parse(warn.mock.calls[0][0]);
      expect(fields).toEqual({
        timestamp: expect.any(String),
        level: "warn",
        event: "agent_start_forbidden_context",
        service: "hackerai-web",
        agent_start_forbidden_diagnostic_version: 1,
        http_status: 403,
        endpoint,
        action: "start",
        stage: "load_chat_and_preferences",
        guard_boundary: "chat_owner_gate",
        error_code: "forbidden:chat",
        request_id_kind: "vercel",
        request_id: "sin1::abcde-1794139010452-8943ba28f213",
        ...buildField,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
    },
  );

  const accessor = jest.fn(() => "chat_owner_gate");
  test.each([
    ["absent", {}, "other"],
    ["cleared", { guardBoundary: undefined }, "other"],
    [
      "outside the closed set",
      { guardBoundary: "PRIVATE_LABEL" },
      "unreadable",
    ],
    [
      "an accessor",
      Object.defineProperty({}, "guardBoundary", { get: accessor }),
      "unreadable",
    ],
    [
      "a throwing proxy",
      new Proxy(
        { stage: "access_gates" },
        {
          getOwnPropertyDescriptor(target, key) {
            if (key === "guardBoundary") throw new Error("PRIVATE_TRAP");
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        },
      ),
      "unreadable",
    ],
  ])(
    "projects a guard marker that is %s without guessing",
    (_label, context, expected) => {
      forbidden("/api/agent", "start", context as Record<string, unknown>);
      expect(warn).toHaveBeenCalledTimes(1);
      const fields = JSON.parse(warn.mock.calls[0][0]);
      expect(fields.guard_boundary).toBe(expected);
      expect(fields.stage).toBe(
        "stage" in context ? "access_gates" : "unknown",
      );
      expect(accessor).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
    },
  );

  const preferenceAccessor = jest.fn(() => "e2b");
  const freeGate = { guardBoundary: "free_agent_sandbox_gate" };
  test.each([
    ["missing", freeGate],
    [
      "outside the closed set",
      { ...freeGate, freeSandboxPreference: "PRIVATE_PREFERENCE" },
    ],
    [
      "an accessor",
      Object.defineProperty({ ...freeGate }, "freeSandboxPreference", {
        get: preferenceAccessor,
      }),
    ],
    [
      "inherited",
      Object.assign(Object.create({ freeSandboxPreference: "e2b" }), freeGate),
    ],
    [
      "a throwing proxy",
      new Proxy(freeGate, {
        getOwnPropertyDescriptor(target, key) {
          if (key === "freeSandboxPreference") throw new Error("PRIVATE_TRAP");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }),
    ],
    [
      "recorded for another guard",
      { guardBoundary: "chat_owner_gate", freeSandboxPreference: "e2b" },
    ],
    ["recorded without a guard", { freeSandboxPreference: "e2b" }],
  ] as const)(
    "keeps the receipt but omits a free sandbox preference that is %s",
    (_label, context) => {
      forbidden("/api/agent", "start", context as Record<string, unknown>);
      expect(warn).toHaveBeenCalledTimes(1);
      const fields = JSON.parse(warn.mock.calls[0][0]);
      expect(fields.guard_boundary).toBe(
        "guardBoundary" in context ? context.guardBoundary : "other",
      );
      expect(fields).not.toHaveProperty("free_sandbox_preference_v1");
      expect(preferenceAccessor).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
    },
  );

  test("bounds an unrecognized stage instead of logging it", () => {
    forbidden("/api/agent", "start", {
      stage: "PRIVATE_STAGE",
      requestId: "https://PRIVATE_TARGET/path",
    });
    const fields = JSON.parse(warn.mock.calls[0][0]);
    expect(fields).toMatchObject({
      stage: "unknown",
      request_id_kind: "unavailable",
    });
    expect(fields).not.toHaveProperty("request_id");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
  });

  test("returns the original response when the context or sink throws", () => {
    const hostile = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("PRIVATE_TRAP");
        },
      },
    );
    expect(forbidden("/api/agent", "start", hostile).status).toBe(403);
    warn.mockImplementation(() => {
      throw new Error("sink unavailable");
    });
    expect(
      forbidden("/api/agent-long", "start", {
        guardBoundary: "account_access_gate",
      }).status,
    ).toBe(403);
  });

  test.each([
    ["/api/agent", "status"],
    ["/api/agent-long", "resume"],
    ["/api/agent", "cancel"],
    ["/api/agent", "approve"],
    ["/api/agent", "reply"],
    ["/api/chat", "start"],
  ] as const)("does not record a 403 from %s %s", (endpoint, action) => {
    expect(
      forbidden(endpoint, action, { guardBoundary: "chat_owner_gate" }).status,
    ).toBe(403);
    expect(warn).not.toHaveBeenCalled();
  });

  test("uses the actual returned status rather than the error type", () => {
    const relabeled = new ChatSDKError("forbidden:chat");
    relabeled.statusCode = 400;
    expect(forbidden("/api/agent", "start", {}, relabeled).status).toBe(400);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("Agent start on a closed Trigger session", () => {
  // Pinned @trigger.dev/core 4.9.10 ApiError.generate(409, { error }) yields a
  // ConflictError whose own name, status and message are exactly these; the
  // SDK is ESM-only under Jest, so this mirrors that observed shape.
  const CLOSED =
    "Session is closed; use a different externalId to create a new session";
  class TriggerConflict extends Error {
    status = 409;
    error: unknown;
    constructor(message: string) {
      super(message);
      this.name = "TriggerApiError";
      this.error = message;
    }
  }
  const privateContext = {
    requestId: "iad1::iad1-1792071667623-a1bd20d0daef",
    userId: "PRIVATE_USER",
    chatId: "PRIVATE_CHAT",
    approvalSessionId: "PRIVATE_SESSION",
    stage: "sessions.start",
  };
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    error = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  const startFailure = (
    failure: unknown,
    {
      endpoint = "/api/agent",
      action = "start",
      context = privateContext,
    }: {
      endpoint?: string;
      action?: Parameters<typeof handleAgentRouteError>[0]["action"];
      context?: Record<string, unknown>;
    } = {},
  ) =>
    handleAgentRouteError({
      error: failure,
      endpoint: endpoint as any,
      action,
      fallbackMessage: "Failed to start agent run",
      context: context as any,
    });

  test.each(["/api/agent", "/api/agent-long"])(
    "returns 409 with a reload cause and one bounded receipt from %s",
    async (endpoint) => {
      const response = startFailure(new TriggerConflict(CLOSED), {
        endpoint,
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: "bad_request:api",
        message:
          "The request couldn't be processed. Please check your input and try again.",
        cause:
          "This Agent request has already ended. Reload the chat to see its latest state.",
      });
      expect(error).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0][0])).toEqual({
        timestamp: expect.any(String),
        level: "warn",
        event: "agent_start_session_closed",
        service: "hackerai-web",
        agent_start_session_closed_diagnostic_version: 1,
        http_status: 409,
        endpoint,
        action: "start",
        stage: "sessions.start",
        request_id_kind: "vercel",
        request_id: privateContext.requestId,
      });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain("PRIVATE");
      expect(logged).not.toContain("Session is closed");
    },
  );

  test("omits an unrecognized request id from the receipt", () => {
    startFailure(new TriggerConflict(CLOSED), {
      context: { ...privateContext, requestId: "PRIVATE_REQUEST" },
    });
    const fields = JSON.parse(warn.mock.calls[0][0]);
    expect(fields.request_id_kind).toBe("unavailable");
    expect(fields).not.toHaveProperty("request_id");
  });

  test("keeps the 409 when the diagnostic sink throws", () => {
    warn.mockImplementation(() => {
      throw new Error("sink unavailable");
    });
    expect(startFailure(new TriggerConflict(CLOSED)).status).toBe(409);
  });

  const relabeled = (patch: Record<string, unknown>) =>
    Object.assign(new TriggerConflict(CLOSED), patch);
  test.each([
    ["another 409 message", new TriggerConflict("Session is expired")],
    ["a longer message", new TriggerConflict(`${CLOSED}.`)],
    ["a different status", relabeled({ status: 422 })],
    ["a string status", relabeled({ status: "409" })],
    ["a non-Trigger error name", relabeled({ name: "Error" })],
    [
      "a plain object copy",
      { name: "TriggerApiError", status: 409, message: CLOSED },
    ],
  ])("keeps the original 500 for %s", async (_label, failure) => {
    const response = startFailure(failure);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      cause: "Failed to start agent run",
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    [
      "tasks.trigger stage",
      { context: { ...privateContext, stage: "tasks.trigger" } },
    ],
    ["missing stage", { context: { requestId: privateContext.requestId } }],
    ["resume action", { action: "resume" as const }],
    ["approve action", { action: "approve" as const }],
    ["chat endpoint", { endpoint: "/api/chat" }],
  ])("keeps the original 500 on the %s", async (_label, options) => {
    const response = startFailure(new TriggerConflict(CLOSED), options);
    expect(response.status).toBe(500);
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
