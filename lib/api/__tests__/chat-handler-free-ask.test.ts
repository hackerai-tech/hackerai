/**
 * @jest-environment node
 *
 * Runs the chat handler through preflight with external I/O mocked.
 * A sentinel failure stops admitted requests before provider work
 * (the first Convex read, or the stream boundary for regeneration tests).
 */
import { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";
import { selectModel } from "@/lib/chat/chat-processor";
import { createChatHandler } from "../chat-handler";

const mockGetUserIDAndPro = jest.fn();
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockGetUserIDAndPro(...args),
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => undefined),
}));

const mockEnforceRegional = jest.fn();
jest.mock("@/lib/experiments/regional-subscription-first.server", () => ({
  enforceRegionalSubscriptionFirst: (...args: unknown[]) =>
    mockEnforceRegional(...args),
  subscriptionFirstCountryFromRequest: () => undefined,
}));

const mockEnsureTeamSeat = jest.fn();
jest.mock("@/lib/billing/team-seat-admission", () => ({
  ensureTeamSeat: (...args: unknown[]) => mockEnsureTeamSeat(...args),
}));

const mockGetFeatureFlagResult = jest.fn();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({
    getFeatureFlagResult: mockGetFeatureFlagResult,
    capture: jest.fn(),
    flush: jest.fn(),
    shutdown: jest.fn(),
  }),
}));
jest.mock("@/lib/api/chat-logger", () => ({
  ...jest.requireActual("@/lib/api/chat-logger"),
  shutdownPostHog: jest.fn(),
}));

const callOrder: string[] = [];
const PROVIDER_NOT_STARTED = new Error("stopped at the provider boundary");
const mockProcessChatMessages = jest.fn();
jest.mock("@/lib/chat/chat-processor", () => ({
  ...jest.requireActual("@/lib/chat/chat-processor"),
  processChatMessages: (...args: unknown[]) => mockProcessChatMessages(...args),
}));
// The cancellation subscriber is created immediately before the provider
// stream; stopping here proves no provider work started.
const mockCreateCancellationSubscriber = jest.fn();
jest.mock("@/lib/utils/stream-cancellation", () => ({
  ...jest.requireActual("@/lib/utils/stream-cancellation"),
  createCancellationSubscriber: (...args: unknown[]) =>
    mockCreateCancellationSubscriber(...args),
}));

const mockReleaseLock = jest.fn(async () => undefined);
const mockAcquireLock = jest.fn();
const mockCheckRateLimit = jest.fn();
const mockCheckFreeMonthlyCostLimit = jest.fn();
jest.mock("@/lib/rate-limit", () => ({
  ...jest.requireActual("@/lib/rate-limit"),
  acquireFreeRunConcurrencyLock: (...args: unknown[]) =>
    mockAcquireLock(...args),
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
  checkFreeMonthlyCostLimit: (...args: unknown[]) =>
    mockCheckFreeMonthlyCostLimit(...args),
}));

const ADMITTED = new Error("admitted past the run lock");
const mockGetUserCustomization = jest.fn();
const mockGetMessagesByChatId = jest.fn();
const mockHandleInitialChat = jest.fn();
const mockValidateRegenerateChain = jest.fn();
const mockCommitRegenerateChain = jest.fn();
const mockCommitEdit = jest.fn();
const mockPrepareStream = jest.fn();
jest.mock("@/lib/db/actions", () => ({
  commitFreeAskEdit: (...args: unknown[]) => mockCommitEdit(...args),
  validateFreeAskRegenerateChain: (...args: unknown[]) =>
    mockValidateRegenerateChain(...args),
  commitFreeAskRegenerateChain: (...args: unknown[]) =>
    mockCommitRegenerateChain(...args),
  getUserCustomization: (...args: unknown[]) =>
    mockGetUserCustomization(...args),
  getMessagesByChatId: (...args: unknown[]) => mockGetMessagesByChatId(...args),
  handleInitialChatAndUserMessage: (...args: unknown[]) =>
    mockHandleInitialChat(...args),
  getNotes: jest.fn(async () => []),
  prepareForNewStream: (...args: unknown[]) => mockPrepareStream(...args),
  saveMessage: jest.fn(),
  updateChat: jest.fn(),
  updateChatTitle: jest.fn(),
}));

const SUBJECT = "free_quota:v2:synthetic";
const DESKTOP_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const freeIdentity = {
  userId: "user_synthetic",
  subscription: "free",
  emailVerified: true,
  accountCreatedAt: "2026-11-15T09:00:00.000Z",
  freeUsageQuotaSubject: SUBJECT,
};

const CHAT_ID = "11111111-1111-4111-8111-111111111111";
const USER_MESSAGE = {
  id: "user-message-1",
  role: "user",
  parts: [{ type: "text", text: "synthetic prompt" }],
};

const send = (
  mode: "ask" | "agent" = "ask",
  extraBody: Record<string, unknown> = {},
) =>
  createChatHandler()(
    new NextRequest("https://app.example.test/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": DESKTOP_CHROME,
        "x-vercel-ip-country": "US",
      },
      body: JSON.stringify({
        mode,
        chatId: CHAT_ID,
        messages: [USER_MESSAGE],
        sandboxPreference: mode === "agent" ? "desktop" : undefined,
        ...extraBody,
      }),
    }),
  );

const expectNoQuotaOrModelWork = () => {
  expect(mockGetUserCustomization).not.toHaveBeenCalled();
  expect(mockGetMessagesByChatId).not.toHaveBeenCalled();
  expect(mockHandleInitialChat).not.toHaveBeenCalled();
  expect(mockCheckFreeMonthlyCostLimit).not.toHaveBeenCalled();
  expect(mockCheckRateLimit).not.toHaveBeenCalled();
};

describe("chat handler free Ask admission", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
    mockGetUserIDAndPro.mockResolvedValue(freeIdentity);
    mockEnforceRegional.mockResolvedValue(undefined);
    mockAcquireLock.mockResolvedValue({ release: mockReleaseLock });
    mockGetUserCustomization.mockRejectedValue(ADMITTED);
    mockGetMessagesByChatId.mockRejectedValue(ADMITTED);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });
  it("admits another Ask after three replies and releases the run lock on preflight failure", async () => {
    await send("ask", {
      messages: [
        ...Array.from({ length: 3 }, (_, i) => [
          { ...USER_MESSAGE, id: "user-" + i },
          {
            id: "assistant-" + i,
            role: "assistant",
            parts: [{ type: "text", text: "Answer" }],
          },
        ]).flat(),
        USER_MESSAGE,
      ],
    });
    expect(mockAcquireLock).toHaveBeenCalledWith(SUBJECT, expect.any(Number));
    expect(mockGetUserCustomization).toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it("keeps the subscription-first country gate ahead of the run lock", async () => {
    mockEnforceRegional.mockRejectedValue(
      new ChatSDKError("forbidden:chat", "Choose a subscription", {
        subscription_required: true,
      }),
    );

    const response = await send();

    await expect(response.json()).resolves.toMatchObject({
      metadata: { subscription_required: true },
    });
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expectNoQuotaOrModelWork();
  });

  it("refuses a second request when the run lock is already held", async () => {
    mockAcquireLock.mockRejectedValue(
      new ChatSDKError("rate_limit:chat", "free request running", {
        capReason: "free_concurrency",
      }),
    );

    const response = await send();

    await expect(response.json()).resolves.toMatchObject({
      metadata: { capReason: "free_concurrency" },
    });
    expectNoQuotaOrModelWork();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a paid Ask request",
      { ...freeIdentity, subscription: "pro" },
      "ask",
      403,
      "Paid plans use Agent mode",
    ],
    [
      "an Agent request sent to the Ask route",
      freeIdentity,
      "agent",
      400,
      "Trigger.dev-backed",
    ],
  ] as const)(
    "keeps the existing response for %s",
    async (_, identity, mode, status, cause) => {
      mockGetUserIDAndPro.mockResolvedValue(identity);

      const response = await send(mode);

      expect(response.status).toBe(status);
      const body = await response.json();
      expect(body.cause).toContain(cause);
      expect(mockGetFeatureFlagResult).not.toHaveBeenCalled();
    },
  );
});

/**
 * An admitted free Ask that runs every preflight step and then stops at the
 * provider boundary, recording the order of quota, preparation and setup.
 */
function arrangeAdmittedFreeAsk() {
  jest.clearAllMocks();
  callOrder.length = 0;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  mockGetUserIDAndPro.mockResolvedValue(freeIdentity);
  mockEnforceRegional.mockResolvedValue(undefined);
  mockAcquireLock.mockResolvedValue({ release: mockReleaseLock });
  mockGetUserCustomization.mockResolvedValue(null);
  mockGetMessagesByChatId.mockResolvedValue({
    chat: { id: CHAT_ID, user_id: freeIdentity.userId, todos: [] },
    isNewChat: false,
    fileTokens: {},
    truncatedMessages: [USER_MESSAGE],
  });
  mockHandleInitialChat.mockResolvedValue(undefined);
  mockCheckFreeMonthlyCostLimit.mockResolvedValue(null);
  mockCheckRateLimit.mockImplementation(async () => {
    callOrder.push("quota");
    return { remaining: 9, pointsDeducted: 0 };
  });
  mockValidateRegenerateChain.mockImplementation(async () => {
    callOrder.push("validate_chain");
  });
  mockCommitRegenerateChain.mockImplementation(async () => {
    callOrder.push("commit_chain");
  });
  mockProcessChatMessages.mockImplementation(async () => {
    callOrder.push("model_preparation");
    return {
      processedMessages: [USER_MESSAGE],
      selectedModel: selectModel("ask", "free"),
      sandboxFiles: [],
      platformAuthorized: false,
      moderationChecked: false,
      allowsFreeAbliteration: false,
    };
  });
  mockCreateCancellationSubscriber.mockImplementation(async () => {
    callOrder.push("provider_boundary");
    throw PROVIDER_NOT_STARTED;
  });
}

describe("Team seat on the Ask route", () => {
  beforeEach(arrangeAdmittedFreeAsk);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("starts nothing for someone the Team removed", async () => {
    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user_removed",
      subscription: "team",
      organizationId: "org_team",
    });
    mockEnsureTeamSeat.mockRejectedValueOnce(
      new ChatSDKError("forbidden:chat", "No longer a member"),
    );

    expect((await send()).status).toBe(403);
    expect(mockEnsureTeamSeat).toHaveBeenCalledWith("user_removed", "org_team");
    expectNoQuotaOrModelWork();
  });
});

describe("client continuation flags on the Ask route", () => {
  beforeEach(arrangeAdmittedFreeAsk);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("does not let an Ask client unlock a refill or spend daily quota on a blocked check", async () => {
    mockCheckFreeMonthlyCostLimit.mockRejectedValueOnce(
      new ChatSDKError("rate_limit:chat", "Free allowance used.", {
        capReason: "free_monthly_exhausted",
      }),
    );
    const response = await send("ask", {
      freeAllowanceReset: {
        version: 2,
        variant: "test",
        anchorMs: Date.now() - 8 * 86_400_000,
      },
    });
    expect(response.status).toBe(429);
    expect(mockCheckFreeMonthlyCostLimit).toHaveBeenCalledWith(
      SUBJECT,
      undefined,
      undefined,
    );
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockProcessChatMessages).not.toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  // Automatic continuation is Agent-only. A client that marked an Ask turn
  // as one previously had its message saved hidden and its reply skipped by
  // free Ask accounting.
  it("treats an Ask request marked as a continuation as an ordinary turn", async () => {
    await send("ask", { isAutoContinue: true, isAutomaticContinuation: true });

    expect(mockHandleInitialChat).toHaveBeenCalledTimes(1);
    expect(mockHandleInitialChat.mock.calls[0][0]).toMatchObject({
      chatId: CHAT_ID,
    });
    expect(
      (mockHandleInitialChat.mock.calls[0][0] as { isHidden?: boolean })
        .isHidden,
    ).toBeUndefined();
    // The ordinary free Ask path still ran its quota check before the model.
    expect(callOrder).toEqual([
      "quota",
      "model_preparation",
      "provider_boundary",
    ]);
  });
});

describe("a stop pressed while an Ask reply is prepared", () => {
  beforeEach(arrangeAdmittedFreeAsk);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("counts from when the request arrived, before its message was saved", async () => {
    const times: number[] = [];
    mockHandleInitialChat.mockImplementationOnce(async () => {
      times.push(Date.now());
    });
    const sentAt = Date.now();

    await send("ask");

    const [{ requestStartedAt }] = mockCreateCancellationSubscriber.mock
      .calls[0] as [{ requestStartedAt: number }];
    expect(requestStartedAt).toBeGreaterThanOrEqual(sentAt);
    expect(requestStartedAt).toBeLessThanOrEqual(times[0]);
  });
});

describe("deferred free Ask regeneration", () => {
  const todos = [{ id: "t1", content: "Retest", status: "pending" }];
  const regenerateBody = {
    regenerate: true,
    deferredRegenerateAssistantIds: ["assistant-old-1", "assistant-old-2"],
    todos,
  };

  beforeEach(arrangeAdmittedFreeAsk);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("validates the exact chain after every admission and preflight check, and keeps it when stream setup then fails", async () => {
    const response = await send("ask", regenerateBody);

    expect(mockValidateRegenerateChain).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      userId: freeIdentity.userId,
      expectedAssistantIds: ["assistant-old-1", "assistant-old-2"],
    });
    expect(callOrder).toEqual([
      "quota",
      "model_preparation",
      "validate_chain",
      "provider_boundary",
    ]);
    // Setup failed before any replacement was saved: the old chain stays.
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mockCommitRegenerateChain).not.toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it("keeps the old answer when a later preflight check refuses the request", async () => {
    mockProcessChatMessages.mockImplementation(async () => {
      callOrder.push("model_preparation");
      throw new ChatSDKError("bad_request:api", "Message could not be used");
    });

    const response = await send("ask", regenerateBody);

    expect(response.status).toBe(400);
    expect(mockValidateRegenerateChain).not.toHaveBeenCalled();
    expect(mockCommitRegenerateChain).not.toHaveBeenCalled();
    expect(mockCreateCancellationSubscriber).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    [
      "the subscription-first country gate refuses",
      () =>
        mockEnforceRegional.mockRejectedValue(
          new ChatSDKError("forbidden:chat", "Choose a subscription", {
            subscription_required: true,
          }),
        ),
    ],
    [
      "the daily quota refuses",
      () =>
        mockCheckRateLimit.mockRejectedValue(
          new ChatSDKError("rate_limit:chat", "Daily limit reached"),
        ),
    ],
  ])("never touches the old answer when %s", async (_, arrange) => {
    arrange();

    const response = await send("ask", regenerateBody);

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mockValidateRegenerateChain).not.toHaveBeenCalled();
    expect(mockCommitRegenerateChain).not.toHaveBeenCalled();
    expect(mockCreateCancellationSubscriber).not.toHaveBeenCalled();
  });

  it("refuses a raced chain without starting the provider", async () => {
    mockValidateRegenerateChain.mockRejectedValue(
      new ChatSDKError("bad_request:chat", "changed", {
        regenerate_chain_mismatch: true,
      }),
    );

    const response = await send("ask", regenerateBody);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      metadata: { regenerate_chain_mismatch: true },
    });
    expect(mockCreateCancellationSubscriber).not.toHaveBeenCalled();
    expect(mockCommitRegenerateChain).not.toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing regenerate behavior when the marker is absent", async () => {
    await send("ask", { regenerate: true, todos });

    expect(mockValidateRegenerateChain).not.toHaveBeenCalled();
    expect(mockCommitRegenerateChain).not.toHaveBeenCalled();
    expect(callOrder).toEqual([
      "quota",
      "model_preparation",
      "provider_boundary",
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "a non-regeneration request",
      { deferredRegenerateAssistantIds: ["assistant-old-1"] },
    ],
    [
      "an empty chain",
      { regenerate: true, deferredRegenerateAssistantIds: [] },
    ],
    [
      "duplicate IDs",
      { regenerate: true, deferredRegenerateAssistantIds: ["a", "a"] },
    ],
    [
      "an oversized ID",
      {
        regenerate: true,
        deferredRegenerateAssistantIds: ["x".repeat(129)],
      },
    ],
    [
      "more than 256 IDs",
      {
        regenerate: true,
        deferredRegenerateAssistantIds: Array.from(
          { length: 257 },
          (_, i) => `a${i}`,
        ),
      },
    ],
  ])("rejects %s before authentication or deletion", async (_, body) => {
    const response = await send("ask", body);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      metadata: { invalid_request_field: "deferredRegenerateAssistantIds" },
    });
    expect(mockGetUserIDAndPro).not.toHaveBeenCalled();
    expect(mockValidateRegenerateChain).not.toHaveBeenCalled();
    expect(mockCommitRegenerateChain).not.toHaveBeenCalled();
  });
});

describe("editing the latest Free Ask question", () => {
  const edit = {
    messageId: USER_MESSAGE.id,
    newContent: "Revised question",
    fileIds: [],
    expectedAssistantIds: ["saved-answer"],
  };
  const body = { regenerate: true, messages: [], deferredAskEdit: edit };
  beforeEach(arrangeAdmittedFreeAsk);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("refuses a daily-limit edit without committing the revision or starting a provider", async () => {
    mockCheckRateLimit.mockRejectedValueOnce(
      new ChatSDKError("rate_limit:chat", "Daily limit reached"),
    );
    expect((await send("ask", body)).status).toBe(429);
    expect(mockHandleInitialChat).not.toHaveBeenCalled();
    expect(mockPrepareStream).not.toHaveBeenCalled();
    expect(mockCommitEdit).not.toHaveBeenCalled();
    expect(mockCreateCancellationSubscriber).not.toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it("does not save the revision if stream setup fails after quota checks", async () => {
    expect((await send("ask", body)).status).toBeGreaterThanOrEqual(400);
    expect(callOrder).toEqual([
      "quota",
      "model_preparation",
      "provider_boundary",
    ]);
    expect(mockCommitEdit).not.toHaveBeenCalled();
  });

  it("ends a stopped edit without starting a reply and releases the subscriber and lock", async () => {
    const stop = jest.fn(async () => {});
    mockCreateCancellationSubscriber.mockResolvedValueOnce({ stop });
    mockCommitEdit.mockResolvedValueOnce(false);
    const response = await send("ask", body);
    expect(response.status).toBe(400);
    expect((await response.json()).cause).toContain("Edit canceled");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it("commits only after preflight and cleans up the subscription on a raced edit", async () => {
    const stop = jest.fn(async () => {});
    mockCreateCancellationSubscriber.mockResolvedValueOnce({ stop });
    mockCommitEdit.mockImplementationOnce(async () => {
      callOrder.push("edit");
      throw new ChatSDKError("bad_request:chat", "Chat changed.");
    });
    expect((await send("ask", body)).status).toBe(400);
    expect(callOrder).toEqual(["quota", "model_preparation", "edit"]);
    expect(mockGetMessagesByChatId).toHaveBeenCalledWith(
      expect.objectContaining({ deferredAskEdit: edit }),
    );
    const [{ requestStartedAt }] = mockCreateCancellationSubscriber.mock
      .calls[0] as [{ requestStartedAt: number }];
    expect(requestStartedAt).toEqual(expect.any(Number));
    expect(mockPrepareStream).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      preserveCancellationSince: requestStartedAt,
    });
    expect(mockCommitEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: CHAT_ID,
        userId: freeIdentity.userId,
        edit,
        requestStartedAt,
      }),
    );
    expect(stop).toHaveBeenCalledTimes(1);
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  // Each fixture also fails every later check, so the logged reason proves the
  // guard still stops at the first failing check. Canary values come from the
  // stored history and must never reach logs or the response.
  it.each([
    ["chat_missing", null, []],
    ["question_missing", "chat", []],
    [
      "unexpected_role",
      "chat",
      [{ id: "ID_CANARY", role: "ROLE_CANARY", parts: [] }],
    ],
    [
      "question_id_mismatch",
      "chat",
      [{ id: "ID_CANARY", role: "user", parts: [] }],
    ],
    ["empty_parts", "chat", [{ ...USER_MESSAGE, parts: [] }]],
  ] as const)(
    "logs only %s for a changed question and returns the unchanged error",
    async (reason, chat, truncatedMessages) => {
      mockGetMessagesByChatId.mockResolvedValueOnce({
        chat: chat && { id: CHAT_ID, user_id: freeIdentity.userId, todos: [] },
        isNewChat: false,
        fileTokens: {},
        truncatedMessages,
      });

      const response = await send("ask", body);

      const expected = new ChatSDKError(
        "bad_request:chat",
        "This question changed. Reload and try again.",
      ).toResponse();
      expect(response.status).toBe(expected.status);
      const responseBody = await response.json();
      expect(responseBody).toEqual(await expected.json());
      expect(responseBody).not.toHaveProperty("metadata");

      const errorEvents = jest
        .mocked(console.log)
        .mock.calls.map(([line]) => JSON.parse(String(line)))
        .filter((event) => event.outcome === "error");
      expect(errorEvents).toHaveLength(1);
      expect(errorEvents[0].error).toMatchObject({
        code: "bad_request:chat",
        cause: "This question changed. Reload and try again.",
        metadata: { deferred_ask_edit_rejection: reason },
      });
      const output = JSON.stringify([
        responseBody,
        ...(["log", "info", "warn", "error"] as const).map(
          (level) => jest.mocked(console[level]).mock.calls,
        ),
      ]);
      expect(output).not.toContain("CANARY");

      expect(mockHandleInitialChat).not.toHaveBeenCalled();
      expect(mockPrepareStream).not.toHaveBeenCalled();
      expect(mockCommitEdit).not.toHaveBeenCalled();
      expect(mockCheckRateLimit).not.toHaveBeenCalled();
      expect(mockCreateCancellationSubscriber).not.toHaveBeenCalled();
      expect(mockReleaseLock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { regenerate: false },
    { messages: [USER_MESSAGE] },
    { deferredRegenerateAssistantIds: ["another"] },
    { deferredAskEdit: { ...edit, expectedAssistantIds: ["a", "a"] } },
    { deferredAskEdit: { ...edit, messageId: "wrong-turn" } },
  ])("rejects incompatible edit input %# without saving", async (override) => {
    expect((await send("ask", { ...body, ...override })).status).toBe(400);
    expect(mockCommitEdit).not.toHaveBeenCalled();
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });
});
