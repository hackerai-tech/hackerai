import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { Id } from "../_generated/dataModel";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
  internalQuery: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => {
  const actualValues =
    jest.requireActual<typeof import("convex/values")>("convex/values");
  return {
    v: {
      id: jest.fn(() => "id"),
      null: jest.fn(() => "null"),
      string: jest.fn(() => "string"),
      number: jest.fn(() => "number"),
      optional: jest.fn(() => "optional"),
      object: jest.fn(() => "object"),
      union: jest.fn(() => "union"),
      array: jest.fn(() => "array"),
      boolean: jest.fn(() => "boolean"),
      literal: jest.fn(() => "literal"),
      any: jest.fn(() => "any"),
    },
    ConvexError: class ConvexError extends Error {
      data: any;
      constructor(data: any) {
        super(typeof data === "string" ? data : data.message);
        this.data = data;
        this.name = "ConvexError";
      }
    },
    getDocumentSize: actualValues.getDocumentSize,
    getConvexSize: actualValues.getConvexSize,
  };
});
jest.mock("../_generated/api", () => ({
  internal: {
    s3Cleanup: {
      deleteS3ObjectAction: "internal.s3Cleanup.deleteS3ObjectAction",
    },
  },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));
const mockIsBlocked = jest.fn<any>().mockResolvedValue(false);
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
  isUserBlockedFromChatHistory: (...args: unknown[]) => mockIsBlocked(...args),
  CHAT_ACCESS_SUSPENDED_CODE: "CHAT_ACCESS_SUSPENDED",
}));
const mockDeletionFenced = jest.fn<any>().mockResolvedValue(false);
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: (...args: unknown[]) => mockDeletionFenced(...args),
}));
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
  },
}));
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

const SERVICE_KEY = "test-service-key";
const USER_ID = "user_01JTESTUSER000000000000000";
const CHAT_ID = "11111111-1111-4111-8111-111111111111";

function buildHeavyMessages() {
  const largeTerminalOutput = "stdout-line-".repeat(8_000); // ~96 KB
  const largeRawSnapshot = "\x1b[32mraw-ansi-\x1b[0m".repeat(8_000); // ~144 KB
  const makeAssistant = (id: string, text: string, goalAchieved?: number) => ({
    _id: `doc-${id}` as Id<"messages">,
    id,
    chat_id: CHAT_ID,
    user_id: USER_ID,
    role: "assistant" as const,
    ...(goalAchieved !== undefined
      ? { goal: { achievedElapsedMs: goalAchieved } }
      : {}),
    parts: [
      { type: "reasoning", text: "Internal thinking ".repeat(2_000) },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: `call-${id}`,
        state: "output-available",
        input: { command: "nmap -sV target.example" },
        output: {
          result: {
            output: largeTerminalOutput,
            rawSnapshot: largeRawSnapshot,
            exitCode: 0,
          },
        },
      },
      { type: "text", text },
    ],
  });
  const makeUser = (id: string, text: string) => ({
    _id: `doc-${id}` as Id<"messages">,
    id,
    chat_id: CHAT_ID,
    user_id: USER_ID,
    role: "user" as const,
    parts: [{ type: "text", text }],
  });

  // Newest-first (~720 KB raw). msg-0 is outside the six-message window.
  return [
    makeAssistant("msg-6", "Completed port enumeration and found open 8443."),
    makeUser("msg-5", "Check TLS configuration on port 8443."),
    makeAssistant("msg-4", "Initial scan discovered ports 80, 443, and 8443."),
    makeUser("msg-3", "Run service detection on the authorized lab host."),
    makeAssistant("msg-2", "Lab environment is ready for enumeration."),
    makeUser("msg-1", "Let's test the lab target."),
    makeAssistant("msg-0", "Which target is in scope?"),
  ].map((message, index) => ({ ...message, _creationTime: 2_000 - index }));
}

function buildHeavyChat(overrides: Record<string, unknown> = {}) {
  return {
    _id: "chat-doc-1" as Id<"chats">,
    _creationTime: 1_000,
    id: CHAT_ID,
    title: "Authorized Assessment",
    user_id: USER_ID,
    finish_reason: "stop",
    last_run_finished_at: 1_700_000_000_000,
    default_model_slug: "agent-long" as const,
    update_time: 1_700_000_000_000,
    todos: Array.from({ length: 20 }, (_, i) => ({
      id: `todo-${i}`,
      content: `Check finding detail #${i} `.repeat(10),
      status: "completed" as const,
    })),
    agent_approval_grants: Array.from({ length: 50 }, (_, i) => ({
      kind: "terminal_command" as const,
      targetPrefix: `cmd-${i}`,
      executable: "curl",
      argv: ["curl", "-s", `https://lab.example/endpoint/${i}`],
    })),
    ...overrides,
  };
}

function createMockCtx({
  chat,
  messages,
  predictionsEnabled = true,
}: {
  chat: Record<string, unknown> | null;
  messages: Array<Record<string, unknown>>;
  predictionsEnabled?: boolean;
}) {
  // Convex charges every returned document, even one already read by the query.
  const messageReads: Record<string, number> = {};
  const ctx = {
    db: {
      query: jest.fn((table: string) => {
        if (table === "user_customization") {
          return {
            withIndex: jest.fn().mockReturnValue({
              first: jest
                .fn<any>()
                .mockResolvedValue({ predictions_enabled: predictionsEnabled }),
            }),
          };
        }
        if (table === "chats") {
          return {
            withIndex: jest.fn().mockReturnValue({
              first: jest.fn<any>().mockResolvedValue(chat),
            }),
          };
        }
        if (table === "messages") {
          return {
            withIndex: jest.fn((_index: string, range: (q: any) => unknown) => {
              let rows = messages;
              const q = {
                eq: (field: string, value: unknown) => {
                  rows = rows.filter((row) => row[field] === value);
                  return q;
                },
                lt: (field: string, value: number) => {
                  rows = rows.filter((row) => (row[field] as number) < value);
                  return q;
                },
              };
              range(q);
              const take = async (n: number) => {
                const page = rows.slice(0, n);
                for (const { id } of page as Array<{ id: string }>)
                  messageReads[id] = (messageReads[id] ?? 0) + 1;
                return page;
              };
              return {
                order: (direction: "asc" | "desc") => {
                  if (direction === "asc") rows = [...rows].reverse();
                  return {
                    first: async () => (await take(1))[0] ?? null,
                    take,
                  };
                },
              };
            }),
          };
        }
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }),
    },
  };
  return { ctx: ctx as any, messageReads };
}

describe("next-actions projected Convex queries", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsBlocked.mockResolvedValue(false);
    mockDeletionFenced.mockResolvedValue(false);
  });

  it("restoreOnly fast-path reads only 1 message, omits sources, and cuts wire bytes by >99%", async () => {
    const savedState = {
      messageId: "msg-6",
      finishedAt: 1_700_000_000_000,
      consumed: false,
      batch: {
        batchId: "batch-1",
        messageId: "msg-6",
        mode: "agent" as const,
        validationVersion: 7,
        suggestions: ["Inspect the TLS certificate on port 8443."],
      },
    };
    const chat = buildHeavyChat({ next_actions: savedState });
    const messages = buildHeavyMessages();
    const { ctx, messageReads } = createMockCtx({ chat, messages });

    const { getNextActionsContextForBackend } = await import("../messages");
    const result = await getNextActionsContextForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      userId: USER_ID,
      chatId: CHAT_ID,
      messageId: "msg-6",
      restoreOnly: true,
      includeSaved: true,
      includeSources: false,
    });

    // Only inspected the single newest message; never loaded older ones.
    expect(messageReads).toEqual({ "msg-6": 1 });
    expect(result.preferenceEnabled).toBe(true);
    expect(result.latestMessage).toEqual({
      id: "msg-6",
      role: "assistant",
      goalAchieved: false,
    });
    expect(result.hasLatestSourceContext).toBe(true);
    expect(result.saved).toEqual(savedState);
    expect(result.sources).toEqual([]);

    // Compare wire payload against legacy unprojected queries (full chat + 6 full messages + duplicate last message)
    const legacyWireBytes = Buffer.byteLength(
      JSON.stringify({ chat, page: messages, lastAssistant: messages[0] }),
      "utf8",
    );
    const projectedWireBytes = Buffer.byteLength(
      JSON.stringify(result),
      "utf8",
    );
    expect(projectedWireBytes).toBeLessThan(1_024);
    expect(1 - projectedWireBytes / legacyWireBytes).toBeGreaterThan(0.99);
  });

  it("fresh generation projects bounded sources (<=12k chars) without raw tool outputs and cuts wire bytes by >98%", async () => {
    const chat = buildHeavyChat();
    const messages = buildHeavyMessages();
    const { ctx, messageReads } = createMockCtx({ chat, messages });

    const { getNextActionsContextForBackend } = await import("../messages");
    const result = await getNextActionsContextForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      userId: USER_ID,
      chatId: CHAT_ID,
      messageId: "msg-6",
      restoreOnly: false,
      includeSaved: true,
      includeSources: true,
      minFinishedAt: 1_700_000_000_000 - 60_000,
    });

    expect(messageReads).toEqual({
      "msg-6": 1,
      "msg-5": 1,
      "msg-4": 1,
      "msg-3": 1,
      "msg-2": 1,
      "msg-1": 1,
    });
    expect(result.sources.map(({ id }: { id: string }) => id).sort()).toEqual([
      "msg-1",
      "msg-2",
      "msg-3",
      "msg-4",
      "msg-5",
      "msg-6",
    ]);
    const totalSourceChars = result.sources.reduce(
      (sum, item) => sum + item.text.length,
      0,
    );
    expect(totalSourceChars).toBeLessThanOrEqual(12_000);
    // Raw terminal stdout, rawSnapshot, and reasoning never cross the wire.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("stdout-line-");
    expect(serialized).not.toContain("raw-ansi-");
    expect(serialized).not.toContain("Internal thinking");
    // Tool activity summary metadata is preserved.
    expect(serialized).toContain("run_terminal_cmd");

    const legacyWireBytes = Buffer.byteLength(
      JSON.stringify({
        chat,
        page: messages,
        lastAssistant: messages[0],
        finalizeChat: chat,
        finalizeLatest: messages[0],
        finalizeGoal: messages[0],
      }),
      "utf8",
    );
    const projectedWireBytes = Buffer.byteLength(serialized, "utf8");
    expect(1 - projectedWireBytes / legacyWireBytes).toBeGreaterThan(0.98);
  });

  it("looks past a hidden newest message without widening the six-message window", async () => {
    const [newest, ...older] = buildHeavyMessages();
    const { ctx, messageReads } = createMockCtx({
      chat: buildHeavyChat(),
      messages: [
        { ...newest, id: "hidden", _creationTime: 2_001, is_hidden: true },
        newest,
        ...older,
      ],
    });

    const { getNextActionsContextForBackend } = await import("../messages");
    const result = await getNextActionsContextForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      userId: USER_ID,
      chatId: CHAT_ID,
      messageId: "msg-6",
      includeSaved: true,
      includeSources: true,
      minFinishedAt: 1_700_000_000_000 - 60_000,
    });

    expect(messageReads).toEqual({
      hidden: 1,
      "msg-6": 1,
      "msg-5": 1,
      "msg-4": 1,
      "msg-3": 1,
      "msg-2": 1,
    });
    expect(result.latestMessage).toEqual({
      id: "msg-6",
      role: "assistant",
      goalAchieved: false,
    });
    expect(result.hasLatestSourceContext).toBe(true);
    expect(result.sources.map(({ id }: { id: string }) => id).sort()).toEqual([
      "msg-2",
      "msg-3",
      "msg-4",
      "msg-5",
      "msg-6",
    ]);
  });

  it.each([
    {
      name: "a stale request",
      args: { messageId: "msg-4" },
      goal: undefined,
      expected: { goalAchieved: false, hasLatestSourceContext: false },
    },
    {
      name: "an expired answer",
      args: { minFinishedAt: 1_700_000_000_001 },
      goal: undefined,
      expected: { goalAchieved: false, hasLatestSourceContext: true },
    },
    {
      name: "a finished goal",
      args: {},
      goal: { achievedElapsedMs: 12_345 },
      expected: { goalAchieved: true, hasLatestSourceContext: false },
    },
  ])(
    "reads only the newest message for $name",
    async ({ args, goal, expected }) => {
      const [newest, ...older] = buildHeavyMessages();
      const { ctx, messageReads } = createMockCtx({
        chat: buildHeavyChat(),
        messages: [{ ...newest, ...(goal ? { goal } : {}) }, ...older],
      });

      const { getNextActionsContextForBackend } = await import("../messages");
      const result = await getNextActionsContextForBackend.handler(ctx, {
        serviceKey: SERVICE_KEY,
        userId: USER_ID,
        chatId: CHAT_ID,
        messageId: "msg-6",
        includeSaved: true,
        includeSources: true,
        minFinishedAt: 1_700_000_000_000 - 60_000,
        ...args,
      });

      expect(messageReads).toEqual({ "msg-6": 1 });
      expect(result).toMatchObject({
        latestMessage: { id: "msg-6", goalAchieved: expected.goalAchieved },
        hasLatestSourceContext: expected.hasLatestSourceContext,
        saved: null,
        sources: [],
      });
    },
  );

  it("withholds saved batch when user is suspended or deletion-fenced", async () => {
    const savedState = {
      messageId: "msg-6",
      finishedAt: 1_700_000_000_000,
      consumed: false,
      batch: {
        batchId: "batch-1",
        messageId: "msg-6",
        mode: "agent" as const,
        validationVersion: 7,
        suggestions: ["Private suggestion"],
      },
    };
    mockIsBlocked.mockResolvedValueOnce(true);
    const { ctx } = createMockCtx({
      chat: buildHeavyChat({ next_actions: savedState }),
      messages: buildHeavyMessages(),
    });
    const { getNextActionsContextForBackend } = await import("../messages");
    const result = await getNextActionsContextForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      userId: USER_ID,
      chatId: CHAT_ID,
      messageId: "msg-6",
      restoreOnly: true,
      includeSaved: true,
      includeSources: false,
    });
    expect(result.saved).toBeNull();
  });

  it("isLatestAssistantGoalAchievedForBackend detects chat mutation, stale message, and goal completion in ~100 bytes", async () => {
    const messages = buildHeavyMessages();
    const { isLatestAssistantGoalAchievedForBackend } =
      await import("../messages");

    // Matching valid turn
    const ok = await isLatestAssistantGoalAchievedForBackend.handler(
      createMockCtx({ chat: buildHeavyChat(), messages }).ctx,
      {
        serviceKey: SERVICE_KEY,
        userId: USER_ID,
        chatId: CHAT_ID,
        messageId: "msg-6",
        expectedLastRunFinishedAt: 1_700_000_000_000,
      },
    );
    expect(ok).toEqual({
      chatMatches: true,
      latestMessageId: "msg-6",
      latestMessageRole: "assistant",
      goalAchieved: false,
    });
    expect(Buffer.byteLength(JSON.stringify(ok), "utf8")).toBeLessThan(150);

    // New run started during generation -> chatMatches: false
    const activeRun = await isLatestAssistantGoalAchievedForBackend.handler(
      createMockCtx({
        chat: buildHeavyChat({ active_trigger_run_id: "run-new" }),
        messages,
      }).ctx,
      {
        serviceKey: SERVICE_KEY,
        userId: USER_ID,
        chatId: CHAT_ID,
        messageId: "msg-6",
        expectedLastRunFinishedAt: 1_700_000_000_000,
      },
    );
    expect(activeRun.chatMatches).toBe(false);

    // Goal achieved persisted during generation
    const goalMessages = [
      { ...messages[0], goal: { achievedElapsedMs: 12_345 } },
      ...messages.slice(1),
    ];
    const goalDone = await isLatestAssistantGoalAchievedForBackend.handler(
      createMockCtx({ chat: buildHeavyChat(), messages: goalMessages }).ctx,
      {
        serviceKey: SERVICE_KEY,
        userId: USER_ID,
        chatId: CHAT_ID,
        messageId: "msg-6",
        expectedLastRunFinishedAt: 1_700_000_000_000,
      },
    );
    expect(goalDone.goalAchieved).toBe(true);
  });
});
