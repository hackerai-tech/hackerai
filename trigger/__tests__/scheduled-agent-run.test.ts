/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockQuery = jest.fn<any>();
const mockMutation = jest.fn<any>();
const mockGetChat = jest.fn<any>();
const mockSaveChat = jest.fn<any>();
const mockSaveMessage = jest.fn<any>();
const mockEntitlement = jest.fn<any>();
const mockAgentRuns = jest.fn<any>();
const mockTrigger = jest.fn<any>();
const mockFinalize = jest.fn<any>();
const mockWorkspace = jest.fn<any>();
const mockEvent = jest.fn<any>();
const mockSetConvexUrl = jest.fn<any>();
const mockHistory = jest.fn<any>();
// The Redis bucket script and stored Extra Usage are the I/O boundary; the
// capacity check, its error classification and the price estimate are real.
const mockBucket = jest.fn<any>();
const mockBalance = jest.fn<any>();
const mockTeamState = jest.fn<any>();
const mockDeduct = jest.fn<any>();

jest.mock("@trigger.dev/sdk", () => ({
  task: (config: unknown) => config,
  tasks: { trigger: (...args: unknown[]) => mockTrigger(...args) },
}));
jest.mock("@/convex/_generated/api", () => ({
  api: {
    findingReports: {
      agentRunRequest: "agentRunRequest",
      settleAgentRun: "settleAgentRun",
    },
  },
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: (...args: unknown[]) => mockQuery(...args),
    mutation: (...args: unknown[]) => mockMutation(...args),
  }),
  setConvexUrl: (...args: unknown[]) => mockSetConvexUrl(...args),
}));
jest.mock("@/lib/db/actions", () => ({
  getChatById: (...args: unknown[]) => mockGetChat(...args),
  saveChat: (...args: unknown[]) => mockSaveChat(...args),
  handleInitialChatAndUserMessage: (...args: unknown[]) =>
    mockSaveMessage(...args),
  getCurrentAgentEntitlementContext: (...args: unknown[]) =>
    mockEntitlement(...args),
  getUserCustomization: async () => null,
  getMessagesByChatId: (...args: unknown[]) => mockHistory(...args),
}));
jest.mock("@/lib/rate-limit/redis", () => ({
  ...jest.requireActual<object>("@/lib/rate-limit/redis"),
  createRedisClient: () => ({
    exists: async () => 1,
    get: async () => null,
    set: async () => "OK",
    // No stored price-specific allocation.
    eval: async () => [],
  }),
}));
jest.mock("@/lib/rate-limit/paid-bucket", () => ({
  limitPaidBucket: (...args: unknown[]) => mockBucket(...args),
}));
jest.mock("@/lib/extra-usage", () => ({
  getExtraUsageBalance: (...args: unknown[]) => mockBalance(...args),
  getTeamExtraUsageState: (...args: unknown[]) => mockTeamState(...args),
  deductFromBalance: (...args: unknown[]) => mockDeduct(...args),
  deductFromTeamBalance: (...args: unknown[]) => mockDeduct(...args),
  refundToBalance: (...args: unknown[]) => mockDeduct(...args),
  refundToTeamBalance: (...args: unknown[]) => mockDeduct(...args),
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest
    .fn<any>()
    .mockResolvedValue(undefined),
}));
jest.mock("@/lib/api/agent-run-start", () => ({
  buildAgentRunDedupeKeyParts: (args: {
    chatId: string;
    requestMessages: { id: string }[];
    triggerRequestedAt: number;
  }) => [args.chatId, args.requestMessages[0].id, args.triggerRequestedAt],
  buildAgentRunIdempotencyKey: async (parts: unknown[]) => parts.join("|"),
  finalizeStartedAgentRun: (...args: unknown[]) => mockFinalize(...args),
  getAgentTriggerMachine: () => "small-2x",
  getAgentTriggerPriority: () => 5,
}));
jest.mock("@/lib/ai/tools/utils/cloud-workspace-routing", () => ({
  resolveCloudWorkspaceRegion: (...args: unknown[]) => mockWorkspace(...args),
}));
jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => ({
  readCloudWorkspaceState: async () => null,
  assertCloudWorkspaceAvailable: async () => undefined,
}));
jest.mock("@/lib/schedules/access", () => ({
  canUseScheduledAgentRuns: (...args: unknown[]) => mockAgentRuns(...args),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: (...args: unknown[]) => mockEvent(...args),
    flush: async () => undefined,
  },
}));

const { scheduledAgentRun } = require("../scheduled-agent-run");
const start = () =>
  scheduledAgentRun.run({
    scheduleId: "task",
    userId: "owner",
    at: 60,
    trigger: "scheduled",
  });

const request = {
  name: "Weekly recon",
  prompt: "Re-run recon on example.com",
  chatId: "chat-1",
  agentRun: { model: "hackerai-max", region: "eu-central-1", country: "DE" },
  // The organization when the task was saved; billing uses the current one.
  organizationId: "org-stored",
};
const idleChat = { id: "chat-1", user_id: "owner", project_id: undefined };
const settled = () =>
  mockMutation.mock.calls
    .filter(([name]) => name === "settleAgentRun")
    .map(([, args]) => (args as { status: string }).status);
const skipReason = () =>
  (mockEvent.mock.calls[0][1] as { skip_reason?: string }).skip_reason;
const bucket = (remaining: number, success = true) =>
  mockBucket.mockResolvedValue({
    success,
    remaining,
    reset: Date.now() + 86_400_000,
    limit: 1_000_000,
  });
// An empty bucket: the zero-rate peek succeeds with nothing left, or (for a
// bucket in debt) is itself rejected.
const spentBucket = (peekRejected = false) => bucket(0, !peekRejected);
const extraUsage = (balance: Record<string, unknown>) => {
  mockBalance.mockResolvedValue({ enabled: true, ...balance });
};
const teamPool = (state: Record<string, unknown>) => {
  mockEntitlement.mockResolvedValue({
    subscription: "team",
    organizationId: "org-current",
  });
  mockTeamState.mockResolvedValue({
    enabled: true,
    memberDisabled: false,
    autoReloadEnabled: false,
    ...state,
  });
};
const sideEffectsAbsent = () => {
  expect(mockWorkspace).not.toHaveBeenCalled();
  expect(mockGetChat).not.toHaveBeenCalled();
  expect(mockSaveChat).not.toHaveBeenCalled();
  expect(mockSaveMessage).not.toHaveBeenCalled();
  expect(mockTrigger).not.toHaveBeenCalled();
};
const occurrence = (trigger: "manual" | "scheduled", at: number) =>
  scheduledAgentRun.run({ scheduleId: "task", userId: "owner", at, trigger });

describe("scheduled Agent run start", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockResolvedValue(request);
    mockEntitlement.mockResolvedValue({
      subscription: "pro",
      organizationId: undefined,
    });
    mockAgentRuns.mockResolvedValue(true);
    mockWorkspace.mockResolvedValue("eu-central-1");
    mockGetChat.mockResolvedValue(idleChat);
    mockTrigger.mockResolvedValue({ id: "run-1" });
    mockMutation.mockResolvedValue(null);
    mockBalance.mockResolvedValue({ enabled: false, balanceDollars: 0 });
    mockHistory.mockImplementation(async ({ newMessages }) => ({
      truncatedMessages: newMessages,
    }));
    bucket(500_000);
  });

  it("sends the prompt and starts a capped cloud run without Max", async () => {
    await expect(start()).resolves.toEqual({
      outcome: "started",
      runId: "run-1",
    });

    const message = mockSaveMessage.mock.calls[0][0] as {
      messages: { id: string; parts: { text: string }[] }[];
    };
    expect(message.messages[0].id).toBe("schedule-task-60");
    expect(message.messages[0].parts[0].text).toContain(request.prompt);
    expect(message.messages[0].parts[0].text).toContain(
      "Work only on the targets and scope already authorized",
    );

    const [, payload, options] = mockTrigger.mock.calls[0] as [
      string,
      Record<string, unknown>,
      { idempotencyKey: string; region: string },
    ];
    expect(payload).toMatchObject({
      chatId: "chat-1",
      sandboxPreference: "e2b",
      agentPermissionMode: "full_access",
      scheduledRun: { capDollars: 3 },
      triggerRegion: "eu-central-1",
      userLocation: { country: "DE" },
      messages: [],
    });
    // Max is never used unattended; the plan default runs instead.
    expect(payload.selectedModel).toBeUndefined();
    // The occurrence, not the clock, keys the run: a repeat returns it.
    expect(options.idempotencyKey).toBe("chat-1|schedule-task-60|60");
    expect(options.region).toBe("eu-central-1");
    expect(mockFinalize).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "chat-1", runId: "run-1" }),
    );
    expect(settled()).toEqual([]);
    expect(mockEvent.mock.calls[0][1]).toMatchObject({
      operation: "agent_start",
      outcome: "success",
      kind: "agent",
      // Joins the run's own cost and stop events.
      trigger_run_id: "run-1",
    });
    // Neither the prompt nor the chat reaches analytics.
    expect(JSON.stringify(mockEvent.mock.calls)).not.toMatch(
      /example\.com|chat-1/,
    );
  });

  it("uses the starting app's Convex deployment for the start and the run", async () => {
    await scheduledAgentRun.run({
      scheduleId: "task",
      userId: "owner",
      at: 60,
      trigger: "manual",
      convexUrl: "https://branch.convex.cloud",
    });

    expect(mockSetConvexUrl).toHaveBeenCalledWith(
      "https://branch.convex.cloud",
    );
    expect(mockTrigger.mock.calls[0][1]).toMatchObject({
      convexUrl: "https://branch.convex.cloud",
    });
  });

  it("creates the chat on a page-made task's first run", async () => {
    mockGetChat.mockResolvedValueOnce(null).mockResolvedValueOnce(idleChat);

    await start();

    expect(mockSaveChat).toHaveBeenCalledWith({
      id: "chat-1",
      userId: "owner",
      title: "Weekly recon",
      sandboxType: "e2b",
    });
    expect(mockTrigger).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "the flag is off",
      () => mockAgentRuns.mockResolvedValue(false),
      "ineligible",
    ],
    [
      "the chat started another run",
      () =>
        mockGetChat.mockResolvedValue({
          ...idleChat,
          active_trigger_run_id: "r",
        }),
      "chat_unavailable",
    ],
    [
      "the cloud workspace is recovering",
      () => mockWorkspace.mockRejectedValue(new Error("unavailable")),
      "workspace_unavailable",
    ],
  ])("skips without sending when %s", async (_case, arrange, reason) => {
    arrange();

    await start();

    expect(mockSaveMessage).not.toHaveBeenCalled();
    expect(mockTrigger).not.toHaveBeenCalled();
    expect(settled()).toEqual(["skipped"]);
    expect(skipReason()).toBe(reason);
  });

  it("marks the run failed when Trigger never accepted it", async () => {
    jest.useFakeTimers();
    try {
      mockTrigger.mockRejectedValue(new Error("trigger down"));
      const pending = start();
      const expectation = expect(pending).rejects.toThrow("trigger down");
      await jest.runAllTimersAsync();
      await expectation;

      expect(mockFinalize).not.toHaveBeenCalled();
      expect(settled()).toEqual(["failed"]);
    } finally {
      jest.useRealTimers();
    }
  });

  describe("current usage", () => {
    it.each(["scheduled", "manual"] as const)(
      "skips a %s occurrence while included usage is spent, then starts the next one after it resets",
      async (trigger) => {
        spentBucket();

        await expect(occurrence(trigger, 60)).resolves.toEqual({
          outcome: "budget_exhausted",
        });

        sideEffectsAbsent();
        expect(settled()).toEqual(["skipped"]);
        expect(mockEvent).toHaveBeenCalledTimes(1);
        expect(mockEvent.mock.calls[0][1]).toMatchObject({
          operation: "agent_start",
          outcome: "rejected",
          trigger,
          skip_reason: "budget_exhausted",
        });

        mockMutation.mockClear();
        mockEvent.mockClear();
        bucket(500_000);

        await expect(occurrence(trigger, 120)).resolves.toEqual({
          outcome: "started",
          runId: "run-1",
        });
        expect(mockTrigger).toHaveBeenCalledTimes(1);
        expect(mockSaveMessage).toHaveBeenCalledTimes(1);
        expect(settled()).toEqual([]);
        // Capacity is only read: the worker's own admission charges the run.
        const debits = mockBucket.mock.calls.map((call) => call[3]);
        expect(debits.length).toBeGreaterThan(0);
        expect(debits.every((debit) => debit === 0)).toBe(true);
      },
    );

    it("skips when a positive prepaid balance cannot cover the projected history, then starts at the exact shortfall", async () => {
      const {
        estimatePreflightInputTokens,
      } = require("@/lib/api/chat-stream-helpers");
      const { calculateTokenCost } = require("@/lib/rate-limit");
      const {
        extraUsagePointsToDollars,
      } = require("@/convex/lib/extraUsagePricing");
      const {
        DEEPSEEK_FLASH_LATEST_MODEL_KEY: model,
      } = require("@/lib/experiments/paid-deepseek-1017");
      const history = [
        {
          id: "saved",
          role: "user",
          parts: [{ type: "text", text: "history ".repeat(20000) }],
        },
      ];
      mockHistory.mockResolvedValue({ truncatedMessages: history });
      const tokens = await estimatePreflightInputTokens({
        mode: "agent",
        userId: "owner",
        subscription: "pro",
        selectedModel: model,
        userCustomization: null,
        truncatedMessages: history,
      });
      const cost = calculateTokenCost(tokens, "input", model);
      bucket(1);
      extraUsage({ balanceDollars: extraUsagePointsToDollars(cost - 2) });
      await expect(start()).resolves.toEqual({ outcome: "budget_exhausted" });
      sideEffectsAbsent();
      expect(mockHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "chat-1",
          userId: "owner",
          newMessages: [expect.objectContaining({ id: "schedule-task-60" })],
        }),
      );
      extraUsage({ balanceDollars: extraUsagePointsToDollars(cost - 1) });
      await expect(occurrence("scheduled", 120)).resolves.toMatchObject({
        outcome: "started",
      });
      expect(mockTrigger).toHaveBeenCalledTimes(1);
      expect(mockDeduct).not.toHaveBeenCalled();
    });

    it("starts with low but sufficient included usage without depending on the credit store", async () => {
      bucket(1000);
      mockBalance.mockResolvedValue(null);
      await expect(start()).resolves.toMatchObject({ outcome: "started" });
      expect(mockBalance).not.toHaveBeenCalled();
    });

    const personalLookup = () => {
      expect(mockBalance).toHaveBeenCalledWith("owner");
      expect(mockTeamState).not.toHaveBeenCalled();
    };
    it.each([
      [
        "personal credits",
        () => extraUsage({ balanceDollars: 5 }),
        personalLookup,
      ],
      [
        "auto-reload with an empty balance",
        () => extraUsage({ balanceDollars: 0, autoReloadEnabled: true }),
        personalLookup,
      ],
      [
        "the current team's pool",
        () => teamPool({ balanceDollars: 20 }),
        () => {
          // The organization read fresh at start, not the one saved with the task.
          expect(mockTeamState).toHaveBeenCalledWith("org-current", "owner");
          expect(mockBalance).not.toHaveBeenCalled();
        },
      ],
    ])(
      "starts on %s once included usage is spent, even when the peek is rejected",
      async (_case, arrange, expectLookup) => {
        arrange();
        spentBucket(true);

        await expect(start()).resolves.toEqual({
          outcome: "started",
          runId: "run-1",
        });

        expect(mockTrigger).toHaveBeenCalledTimes(1);
        expect(settled()).toEqual([]);
        expectLookup();
        // Nothing is debited or reserved before the worker admits the run.
        expect(mockDeduct).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        "Extra Usage is off despite stored credits",
        () => extraUsage({ enabled: false, balanceDollars: 5 }),
      ],
      [
        "a positive cap cannot cover input even with auto-reload",
        () =>
          teamPool({
            balanceDollars: 5,
            autoReloadEnabled: true,
            monthlyRemainingDollars: 0.00015,
          }),
      ],
      [
        "the Extra Usage balance is empty without auto-reload",
        () => extraUsage({ balanceDollars: 0, autoReloadEnabled: false }),
      ],
      [
        "the monthly Extra Usage cap is reached",
        () =>
          extraUsage({
            balanceDollars: 5,
            autoReloadEnabled: true,
            monthlyCapDollars: 10,
            monthlySpentDollars: 10,
            monthlyRemainingDollars: 0,
          }),
      ],
      [
        "the team admin paused this member",
        () => teamPool({ balanceDollars: 20, memberDisabled: true }),
      ],
    ])("skips when included usage is spent and %s", async (_case, arrange) => {
      arrange();
      spentBucket(true);

      await expect(start()).resolves.toEqual({
        outcome: "budget_exhausted",
      });

      sideEffectsAbsent();
      expect(settled()).toEqual(["skipped"]);
      expect(skipReason()).toBe("budget_exhausted");
    });

    it.each([
      [
        "the usage store is unreachable",
        () => mockBucket.mockRejectedValue(new Error("ECONNRESET")),
      ],
      [
        "current Extra Usage cannot be read",
        () => {
          spentBucket();
          mockBalance.mockResolvedValue(null);
        },
      ],
      [
        "the current team's pool cannot be read",
        () => {
          spentBucket();
          teamPool({});
          mockTeamState.mockResolvedValue(null);
        },
      ],
    ])("fails rather than skipping when %s", async (_case, arrange) => {
      arrange();

      await expect(start()).rejects.toThrow();

      sideEffectsAbsent();
      expect(settled()).toEqual(["failed"]);
      expect(mockEvent).toHaveBeenCalledTimes(1);
      expect(mockEvent.mock.calls[0][1]).toMatchObject({ outcome: "failed" });
      expect(skipReason()).toBeUndefined();
    });
  });
});
