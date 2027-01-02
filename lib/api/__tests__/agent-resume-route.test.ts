/** @jest-environment node */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { ChatSDKError } from "@/lib/errors";
import { AgentCrashRecoveryReplayLimitError } from "../agent-crash-recovery-error";

const mockGetUserIDAndPro = jest.fn();
const mockGetChatById = jest.fn();
const mockSetActiveTriggerRun = jest.fn();
const mockRunsRetrieve = jest.fn();
const mockRecover = jest.fn();
const mockCreatePublicToken =
  jest.fn<typeof import("@trigger.dev/sdk").auth.createPublicToken>();
const mockCloseAgentApprovalSession = jest.fn();
const mockHandleAgentRouteError = jest.fn();
const mockAssertHistoryAccess = jest.fn<(userId: string) => Promise<void>>();

jest.mock("@/lib/api/agent-crash-recovery", () => ({
  recoverCrashedAgentRun: (...args: unknown[]) => mockRecover(...args),
}));

jest.mock("next/server", () => ({
  NextResponse: class MockNextResponse {
    status: number;
    private body: unknown;

    constructor(body?: unknown, init?: ResponseInit) {
      this.body = body;
      this.status = init?.status ?? 200;
    }

    static json(body: unknown, init?: ResponseInit) {
      return new MockNextResponse(body, init);
    }

    async json() {
      return this.body;
    }

    async text() {
      return String(this.body);
    }
  },
}));

jest.mock("@trigger.dev/sdk", () => ({
  ApiError: class MockApiError extends Error {
    status?: number;
  },
  runs: { retrieve: mockRunsRetrieve },
  auth: { createPublicToken: mockCreatePublicToken },
}));

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: mockGetUserIDAndPro,
}));

jest.mock("@/lib/db/actions", () => ({
  getChatById: mockGetChatById,
  getChatStatusForBackend: mockGetChatById,
  setActiveTriggerRun: mockSetActiveTriggerRun,
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: (userId: string) =>
    mockAssertHistoryAccess(userId),
}));

jest.mock("@/lib/api/agent-approval-session", () => ({
  AGENT_APPROVAL_PROTOCOL_VERSION: 2,
  AGENT_APPROVAL_TOKEN_EXPIRATION: "1m",
  closeAgentApprovalSession: mockCloseAgentApprovalSession,
}));

jest.mock("@/lib/api/agent-route-errors", () => ({
  handleAgentRouteError: (...args: unknown[]) =>
    mockHandleAgentRouteError(...args),
}));

jest.mock("@/lib/api/agent-run-correlation", () => ({
  createAgentRunCorrelationToken: jest.fn(() => "signed-correlation"),
}));

const requestFor = (chatId: string, headers: Record<string, string> = {}) =>
  ({
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    nextUrl: new URL(`https://hackerai.co/api/agent/resume?chatId=${chatId}`),
  }) as any;

describe("agent resume route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetChatById.mockReset();
    mockSetActiveTriggerRun.mockReset();
    mockRunsRetrieve.mockReset();
    mockRecover.mockReset();
    mockCreatePublicToken.mockReset();
    mockHandleAgentRouteError.mockReset();
    // The real handler returns a typed error's own response; anything else is
    // unexpected in this suite.
    mockHandleAgentRouteError.mockImplementation((({
      error,
    }: {
      error: unknown;
    }) => {
      if (error instanceof ChatSDKError) return error.toResponse();
      throw new Error("unexpected route error");
    }) as never);
    mockRecover.mockResolvedValue("recovered" as never);
    mockAssertHistoryAccess.mockReset().mockResolvedValue(undefined);
    mockGetUserIDAndPro.mockResolvedValue({ userId: "user-1" } as never);
  });

  it.each([
    {
      reason: "replay_byte_limit",
      context: {
        replay_limit_diagnostic_version: 1,
        replay_prefix_bytes: 8_000_000,
        replay_discarded_prefix_bytes: 7_000_000,
        replay_prefix_record_count: 42,
        replay_crossing_record_bytes: 400_000,
      },
    },
    {
      reason: "replay_chunk_limit",
      context: {
        replay_limit_diagnostic_version: 1,
        replay_accepted_chunk_count: 4096,
        replay_accepted_tool_chunks_v1: 1200,
        replay_accepted_tool_input_deltas_v1: 700,
        replay_accepted_step_boundaries_v1: 900,
        replay_accepted_content_deltas_v1: 800,
        replay_record_count: 100_000,
        replay_bytes: 8_000_000,
        replay_discarded_prefix_bytes: 7_000_000,
        replay_message_count: 16,
      },
    },
  ] as const)(
    "returns a non-retryable blocked result for $reason without detaching or issuing another stream token",
    async ({ reason, context }) => {
      const { createAgentResumeGet } = await import("../agent-resume-route");
      mockGetChatById.mockResolvedValue({
        id: "chat-1",
        user_id: "user-1",
        active_trigger_run_id: "run-1",
        active_agent_approval_session_id: "approval-1",
      } as never);
      mockRunsRetrieve.mockResolvedValue({
        status: "CRASHED",
        metadata: { chatId: "chat-1", userId: "user-1" },
      } as never);
      mockRecover.mockRejectedValueOnce(
        new AgentCrashRecoveryReplayLimitError(context) as never,
      );
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
          requestFor("chat-1"),
        );

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual({
          code: "bad_request:api",
          cause:
            "This Agent run stopped. Saved messages are preserved, but its remaining output could not be restored automatically.",
          metadata: { recovery: "blocked" },
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
          event: "agent_crash_recovery_blocked",
          service: "hackerai-web",
          action: "resume",
          reason,
          chat_id: "chat-1",
          user_id: "user-1",
          trigger_run_id: "run-1",
          ...context,
        });
      } finally {
        warn.mockRestore();
      }
      expect(mockSetActiveTriggerRun).not.toHaveBeenCalled();
      expect(mockCloseAgentApprovalSession).not.toHaveBeenCalled();
      expect(mockCreatePublicToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["/api/agent", null, "same-origin", "same-origin"],
    ["/api/agent-long", "user-other", "cross-site", "cross-site"],
    ["/api/agent", "user-other", "none", "none"],
    ["/api/agent-long", null, undefined, "absent"],
    ["/api/agent", null, "user-1 chat-1", "other"],
  ] as const)(
    "%s keeps lookup denials private for owner %s and fetch site %s",
    async (endpoint, owner, site, expectedSite) => {
      const { createAgentResumeGet } = await import("../agent-resume-route");
      mockGetChatById.mockResolvedValueOnce(
        (owner
          ? { user_id: owner, active_trigger_run_id: "run-other" }
          : null) as never,
      );
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const response = await createAgentResumeGet({ endpoint })(
          requestFor("chat-1", {
            "x-request-id": "req-1",
            ...(site && { "sec-fetch-site": site }),
          }),
        );
        expect(response.status).toBe(403);
        await expect(response.text()).resolves.toBe("Forbidden");
        expect(mockRunsRetrieve).not.toHaveBeenCalled();
        expect(mockCreatePublicToken).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
          level: "warn",
          event: "agent_resume_lookup_denied",
          endpoint,
          stage: "get_chat",
          lookup_result_v1: owner ? "owner_mismatch" : "missing",
          fetch_site_v1: expectedSite,
        });
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("keeps the same denial if logging fails", async () => {
    const { createAgentResumeGet } = await import("../agent-resume-route");
    mockGetChatById.mockResolvedValueOnce(null as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    try {
      const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
        requestFor("chat-1"),
      );
      expect(warn).toHaveBeenCalled();
      expect(response.status).toBe(403);
      await expect(response.text()).resolves.toBe("Forbidden");
      expect(mockCreatePublicToken).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    { activeRun: undefined, owner: "user-1", expectedStatus: 204 },
    { activeRun: "run-new", owner: "user-1", expectedStatus: 409 },
    { activeRun: undefined, owner: "user-other", expectedStatus: 403 },
    { activeRun: undefined, owner: null, expectedStatus: 403 },
  ])(
    "reconciles a terminal detach race without hiding a replacement run: $expectedStatus",
    async ({ activeRun, owner, expectedStatus }) => {
      const { createAgentResumeGet } = await import("../agent-resume-route");
      mockGetChatById
        .mockResolvedValueOnce({
          user_id: "user-1",
          active_trigger_run_id: "run-stopped",
        } as never)
        .mockResolvedValueOnce(
          (owner && {
            user_id: owner,
            active_trigger_run_id: activeRun,
          }) as never,
        );
      mockRunsRetrieve.mockResolvedValueOnce({ status: "CANCELED" } as never);
      mockSetActiveTriggerRun.mockResolvedValueOnce("stale" as never);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
          requestFor("chat-1", { "sec-fetch-site": "same-site" }),
        );
        expect(response.status).toBe(expectedStatus);
        expect(mockSetActiveTriggerRun).toHaveBeenCalledTimes(1);
        expect(mockSetActiveTriggerRun).toHaveBeenCalledWith(
          expect.objectContaining({ expectedRunId: "run-stopped" }),
        );
        expect(mockCreatePublicToken).not.toHaveBeenCalled();
        if (expectedStatus === 403) {
          await expect(response.text()).resolves.toBe("Forbidden");
          expect(warn).toHaveBeenCalledTimes(1);
          expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
            level: "warn",
            event: "agent_resume_lookup_denied",
            endpoint: "/api/agent",
            stage: "reconcile_terminal_trigger_run",
            lookup_result_v1: owner ? "owner_mismatch" : "missing",
            fetch_site_v1: "same-site",
          });
        } else expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("awaits crash recovery before detaching and leaves mapping intact on failure", async () => {
    const { createAgentResumeGet } = await import("../agent-resume-route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
    } as never);
    mockRunsRetrieve.mockResolvedValue({
      status: "CRASHED",
      metadata: { chatId: "chat-1", userId: "user-1" },
    } as never);
    let done!: (value: never) => void;
    mockRecover.mockReturnValueOnce(
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    const pending = createAgentResumeGet({ endpoint: "/api/agent" })(
      requestFor("chat-1"),
    );
    for (let i = 0; i < 10 && mockRecover.mock.calls.length === 0; i++)
      await Promise.resolve();
    expect(mockRecover).toHaveBeenCalledTimes(1);
    expect(mockSetActiveTriggerRun).not.toHaveBeenCalled();
    done("recovered" as never);
    await pending;
    expect(mockSetActiveTriggerRun).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRunId: "run-1", recoveredCrash: true }),
    );
    mockSetActiveTriggerRun.mockClear();
    mockRecover.mockRejectedValueOnce(
      new Error("fixture recovery unavailable") as never,
    );
    await expect(
      createAgentResumeGet({ endpoint: "/api/agent" })(requestFor("chat-1")),
    ).rejects.toThrow("unexpected route error");
    expect(mockSetActiveTriggerRun).not.toHaveBeenCalled();
  });

  it("closes and clears an orphaned approval session when no run remains", async () => {
    const { createAgentResumeGet } = await import("../agent-resume-route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: undefined,
      active_agent_approval_session_id: "approval-session-1",
    } as never);

    const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
      requestFor("chat-1"),
    );

    expect(response.status).toBe(204);
    expect(mockCloseAgentApprovalSession).toHaveBeenCalledWith(
      "approval-session-1",
      "agent-run-missing",
    );
    expect(mockSetActiveTriggerRun).toHaveBeenCalledWith({
      chatId: "chat-1",
      triggerRunId: null,
      approvalSessionId: null,
      expectedApprovalSessionId: "approval-session-1",
      clearApprovalPending: true,
    });
    expect(mockRunsRetrieve).not.toHaveBeenCalled();
    expect(mockCreatePublicToken).not.toHaveBeenCalled();
  });

  it("detaches a run Trigger reports missing but keeps a live run attached through transient lookup failures", async () => {
    const { createAgentResumeGet } = await import("../agent-resume-route");
    const { ApiError } = await import("@trigger.dev/sdk");
    const apiError = (status: number) =>
      Object.assign(new (ApiError as any)("fixture"), { status });
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
      active_agent_approval_session_id: "approval-session-1",
    } as never);

    // A deleted or expired run self-heals the stored mapping.
    mockRunsRetrieve.mockRejectedValueOnce(apiError(404) as never);
    const gone = await createAgentResumeGet({ endpoint: "/api/agent" })(
      requestFor("chat-1"),
    );
    expect(gone.status).toBe(204);
    expect(mockCloseAgentApprovalSession).toHaveBeenCalledWith(
      "approval-session-1",
      "agent-run-terminal",
    );
    expect(mockSetActiveTriggerRun).toHaveBeenCalledWith(
      expect.objectContaining({ triggerRunId: null, expectedRunId: "run-1" }),
    );

    // A Trigger outage says nothing about the run. Clearing it would show a
    // live run as finished and let the next send start a second run.
    for (const transient of [apiError(503), new TypeError("fetch failed")]) {
      mockSetActiveTriggerRun.mockClear();
      mockCloseAgentApprovalSession.mockClear();
      mockHandleAgentRouteError.mockClear();
      mockRunsRetrieve.mockRejectedValueOnce(transient as never);
      const sentinel = { status: 503 };
      mockHandleAgentRouteError.mockReturnValueOnce(sentinel as never);
      const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
        requestFor("chat-1"),
      );
      expect(response).toBe(sentinel);
      expect(mockHandleAgentRouteError).toHaveBeenCalledWith(
        expect.objectContaining({ error: transient }),
      );
      expect(mockSetActiveTriggerRun).not.toHaveBeenCalled();
      expect(mockCloseAgentApprovalSession).not.toHaveBeenCalled();
    }
    expect(mockRecover).not.toHaveBeenCalled();
    expect(mockCreatePublicToken).not.toHaveBeenCalled();
  });

  it("refuses an active run without history access", async () => {
    mockGetChatById.mockResolvedValue({
      user_id: "user-1",
      active_trigger_run_id: "run-1",
    } as never);
    mockAssertHistoryAccess.mockRejectedValue(
      new ChatSDKError("forbidden:chat"),
    );
    const { createAgentResumeGet } = await import("../agent-resume-route");

    const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
      requestFor("chat-1"),
    );

    expect(response.status).toBe(403);
    expect(mockAssertHistoryAccess).toHaveBeenCalledWith("user-1");
    expect(mockRunsRetrieve).not.toHaveBeenCalled();
    expect(mockCreatePublicToken).not.toHaveBeenCalled();
  });

  it("resumes the stored run and approval session without reselecting a permission mode", async () => {
    const { createAgentResumeGet } = await import("../agent-resume-route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-auto-review-1",
      active_agent_approval_session_id: "approval-session-auto-review-1",
    } as never);
    mockRunsRetrieve.mockResolvedValue({ status: "EXECUTING" } as never);
    mockCreatePublicToken
      .mockResolvedValueOnce("run-token")
      .mockResolvedValueOnce("approval-session-token");

    const response = await createAgentResumeGet({ endpoint: "/api/agent" })(
      requestFor("chat-1"),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      runId: "run-auto-review-1",
      approvalSessionId: "approval-session-auto-review-1",
      publicAccessToken: "run-token",
      approvalSessionPublicAccessToken: "approval-session-token",
    });
    expect(mockRunsRetrieve).toHaveBeenCalledWith(
      "run-auto-review-1",
      expect.objectContaining({ prepareData: expect.any(Function) }),
    );
    expect(mockCreatePublicToken).toHaveBeenNthCalledWith(1, {
      scopes: { read: { runs: ["run-auto-review-1"] } },
      expirationTime: "6h",
    });
    expect(mockCreatePublicToken).toHaveBeenNthCalledWith(2, {
      scopes: {
        write: { sessions: "approval-session-auto-review-1" },
      },
      expirationTime: "1m",
    });
  });

  describe("public token wait deadline", () => {
    const T0 = Date.parse("2026-01-01T00:00:00.000Z");
    let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };
    let resume: () => Promise<any>;

    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const activeChat = (approvalSessionId?: string) => ({
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
      active_agent_approval_session_id: approvalSessionId,
    });
    const deadlineReceipts = () =>
      warn.mock.calls
        .map(([line]) => {
          try {
            return JSON.parse(line as string);
          } catch {
            return undefined;
          }
        })
        .filter((line) => line?.event === "agent_resume_public_token_deadline");
    const receipt = (fields: Record<string, unknown>) => ({
      timestamp: expect.any(String),
      level: "warn",
      event: "agent_resume_public_token_deadline",
      service: "hackerai-web",
      agent_resume_public_token_deadline_version: 1,
      http_status: 503,
      endpoint: "/api/agent",
      action: "resume",
      stage: "create_public_token",
      ...fields,
    });
    const expectDeadlineResponse = async (response: Response) => {
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        code: "offline:api",
        cause:
          "Reconnecting to this Agent run is taking longer than expected. Retry shortly.",
      });
      expect(mockHandleAgentRouteError).toHaveBeenCalledTimes(1);
      const [{ error, action, context }] = mockHandleAgentRouteError.mock
        .calls[0] as [
        { error: ChatSDKError; action: string; context: { stage: string } },
      ];
      expect(error).toBeInstanceOf(ChatSDKError);
      expect(`${error.type}:${error.surface}`).toBe("offline:api");
      expect(error.cause).toBe(
        "Reconnecting to this Agent run is taking longer than expected. Retry shortly.",
      );
      expect(action).toBe("resume");
      expect(context.stage).toBe("create_public_token");
      // A retryable 503 leaves the run, its association and approval session.
      expect(mockSetActiveTriggerRun).not.toHaveBeenCalled();
      expect(mockCloseAgentApprovalSession).not.toHaveBeenCalled();
    };
    const startResume = () => {
      const pending = resume();
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      return { pending, isSettled: () => settled };
    };

    beforeEach(async () => {
      jest.useFakeTimers({ now: T0 });
      warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      mockGetChatById.mockResolvedValue(activeChat("approval-1") as never);
      mockRunsRetrieve.mockResolvedValue({ status: "EXECUTING" } as never);
      const { createAgentResumeGet } = await import("../agent-resume-route");
      resume = () =>
        createAgentResumeGet({ endpoint: "/api/agent" })(requestFor("chat-1"));
    });
    afterEach(() => {
      warn.mockRestore();
      jest.useRealTimers();
    });

    it.each([
      {
        label: "required run token without an approval session",
        approvalSessionId: undefined,
        stallRun: true,
        stallApproval: false,
        mints: 1,
      },
      {
        label: "approval-session token while the run token is ready",
        approvalSessionId: "approval-1",
        stallRun: false,
        stallApproval: true,
        mints: 2,
      },
      {
        label: "run and approval-session tokens",
        approvalSessionId: "approval-1",
        stallRun: true,
        stallApproval: true,
        mints: 2,
      },
    ])(
      "returns one typed 503 at the shared 8s deadline: $label",
      async ({ approvalSessionId, stallRun, stallApproval, mints }) => {
        mockGetChatById.mockResolvedValue(
          activeChat(approvalSessionId) as never,
        );
        const run = deferred<string>();
        const approval = deferred<string>();
        if (!stallRun) run.resolve("run-token");
        if (!stallApproval) approval.resolve("approval-session-token");
        mockCreatePublicToken
          .mockReturnValueOnce(run.promise)
          .mockReturnValueOnce(approval.promise);

        const { pending, isSettled } = startResume();
        await jest.advanceTimersByTimeAsync(7_999);
        expect(isSettled()).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(isSettled()).toBe(true);
        await expectDeadlineResponse(await pending);

        expect(mockCreatePublicToken).toHaveBeenCalledTimes(mints);
        expect(deadlineReceipts()).toEqual([
          receipt({
            deadline_reason: "wait_budget",
            token_calls_started: true,
            approval_token_required: approvalSessionId !== undefined,
            token_wait_ms: 8_000,
            elapsed_ms: 8_000,
          }),
        ]);
        expect(JSON.stringify(deadlineReceipts())).not.toMatch(
          /user-1|chat-1|run-1|approval-1/,
        );
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it("ignores late token results and rejections without minting again", async () => {
      const run = deferred<string>();
      const approval = deferred<string>();
      mockCreatePublicToken
        .mockReturnValueOnce(run.promise)
        .mockReturnValueOnce(approval.promise);

      const { pending, isSettled } = startResume();
      await jest.advanceTimersByTimeAsync(8_000);
      expect(isSettled()).toBe(true);
      await expectDeadlineResponse(await pending);

      run.resolve("late-run-token");
      approval.reject(new Error("late approval mint failure"));
      await jest.advanceTimersByTimeAsync(30_000);

      expect(mockCreatePublicToken).toHaveBeenCalledTimes(2);
      expect(mockHandleAgentRouteError).toHaveBeenCalledTimes(1);
      expect(deadlineReceipts()).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("shortens the wait to the 25s handler cutoff", async () => {
      mockRunsRetrieve.mockImplementationOnce((async () => {
        jest.setSystemTime(T0 + 20_000);
        return { status: "EXECUTING" };
      }) as never);
      mockCreatePublicToken
        .mockReturnValueOnce(deferred<string>().promise)
        .mockReturnValueOnce(deferred<string>().promise);

      const { pending, isSettled } = startResume();
      await jest.advanceTimersByTimeAsync(4_999);
      expect(isSettled()).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(isSettled()).toBe(true);
      await expectDeadlineResponse(await pending);

      expect(mockCreatePublicToken).toHaveBeenCalledTimes(2);
      expect(deadlineReceipts()).toEqual([
        receipt({
          deadline_reason: "handler_cutoff",
          token_calls_started: true,
          approval_token_required: true,
          token_wait_ms: 5_000,
          elapsed_ms: 25_000,
        }),
      ]);
    });

    it("dispatches no mint once the handler cutoff has passed", async () => {
      mockRunsRetrieve.mockImplementationOnce((async () => {
        jest.setSystemTime(T0 + 25_000);
        return { status: "EXECUTING" };
      }) as never);

      const { pending, isSettled } = startResume();
      await jest.advanceTimersByTimeAsync(0);
      expect(isSettled()).toBe(true);
      await expectDeadlineResponse(await pending);

      expect(mockCreatePublicToken).not.toHaveBeenCalled();
      expect(deadlineReceipts()).toEqual([
        receipt({
          deadline_reason: "handler_cutoff",
          token_calls_started: false,
          approval_token_required: true,
          token_wait_ms: 0,
          elapsed_ms: 25_000,
        }),
      ]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("returns tokens that arrive inside the wait and clears its deadline", async () => {
      const run = deferred<string>();
      const approval = deferred<string>();
      mockCreatePublicToken
        .mockReturnValueOnce(run.promise)
        .mockReturnValueOnce(approval.promise);

      const { pending } = startResume();
      await jest.advanceTimersByTimeAsync(7_999);
      run.resolve("run-token");
      approval.resolve("approval-session-token");
      const response = await pending;

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        runId: "run-1",
        publicAccessToken: "run-token",
        approvalSessionId: "approval-1",
        approvalSessionPublicAccessToken: "approval-session-token",
      });
      expect(mockHandleAgentRouteError).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(deadlineReceipts()).toEqual([]);
      expect(mockCreatePublicToken).toHaveBeenCalledTimes(2);
    });

    it("keeps an early token failure on the existing error path", async () => {
      const mintFailure = new Error("fixture mint failed");
      mockCreatePublicToken
        .mockRejectedValueOnce(mintFailure)
        .mockReturnValueOnce(deferred<string>().promise);

      await expect(resume()).rejects.toThrow("unexpected route error");

      expect(mockHandleAgentRouteError).toHaveBeenCalledWith(
        expect.objectContaining({
          error: mintFailure,
          action: "resume",
          context: expect.objectContaining({ stage: "create_public_token" }),
        }),
      );
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(mockHandleAgentRouteError).toHaveBeenCalledTimes(1);
      expect(deadlineReceipts()).toEqual([]);
    });

    it("does not apply the token cutoff to a terminal run", async () => {
      mockRunsRetrieve.mockImplementationOnce((async () => {
        jest.setSystemTime(T0 + 26_000);
        return { status: "CANCELED" };
      }) as never);

      const response = await resume();

      expect(response.status).toBe(204);
      expect(mockCloseAgentApprovalSession).toHaveBeenCalledWith(
        "approval-1",
        "agent-run-terminal",
      );
      expect(mockSetActiveTriggerRun).toHaveBeenCalledWith(
        expect.objectContaining({ expectedRunId: "run-1" }),
      );
      expect(mockCreatePublicToken).not.toHaveBeenCalled();
      expect(mockHandleAgentRouteError).not.toHaveBeenCalled();
      expect(deadlineReceipts()).toEqual([]);
    });
  });
});
