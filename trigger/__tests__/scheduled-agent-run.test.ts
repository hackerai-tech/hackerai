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
};
const idleChat = { id: "chat-1", user_id: "owner", project_id: undefined };
const settled = () =>
  mockMutation.mock.calls
    .filter(([name]) => name === "settleAgentRun")
    .map(([, args]) => (args as { status: string }).status);
const skipReason = () =>
  (mockEvent.mock.calls[0][1] as { skip_reason?: string }).skip_reason;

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
    mockTrigger.mockRejectedValue(new Error("trigger down"));

    await expect(start()).rejects.toThrow("trigger down");

    expect(mockFinalize).not.toHaveBeenCalled();
    expect(settled()).toEqual(["failed"]);
  }, 10_000);
});
