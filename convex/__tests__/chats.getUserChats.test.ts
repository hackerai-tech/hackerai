import { describe, it, expect, jest, beforeEach } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => ({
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
}));
jest.mock("../_generated/api", () => ({
  internal: {
    chats: {},
    messages: {},
    redisPubsub: {},
    s3Cleanup: {},
  },
}));
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
  },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));
jest.mock("../lib/suspensionGuards", () => ({
  CHAT_ACCESS_SUSPENDED_CODE: "CHAT_ACCESS_SUSPENDED",
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
}));
jest.mock("../lib/sidebarChatAttention", () => ({
  ...(jest.requireActual("../lib/sidebarChatAttention") as Record<
    string,
    unknown
  >),
  getSidebarChatAttention: jest.fn(async (_ctx: unknown, chats: unknown[]) =>
    chats.map(() => ({})),
  ),
}));

const { ConvexError } =
  jest.requireMock<typeof import("convex/values")>("convex/values");
const { assertUserCanAccessChatHistory } = jest.requireMock<
  typeof import("../lib/suspensionGuards")
>("../lib/suspensionGuards");
const { getChatByIdFromClient, getUserChats, unpinChat } =
  require("../chats") as typeof import("../chats");

const emptyPage = {
  page: [],
  isDone: true,
  continueCursor: "",
};

describe("getUserChats", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns an empty page when the user is unauthenticated", async () => {
    const ctx = {
      auth: {
        getUserIdentity: jest.fn<any>().mockResolvedValue(null),
      },
      db: {
        query: jest.fn(),
      },
    };

    await expect(
      getUserChats.handler(ctx as any, {
        paginationOpts: { numItems: 20, cursor: null },
      }),
    ).resolves.toEqual(emptyPage);
    expect(assertUserCanAccessChatHistory).not.toHaveBeenCalled();
    expect(ctx.db.query).not.toHaveBeenCalled();
  });

  it("returns an empty page when chat history is suspended", async () => {
    jest.mocked(assertUserCanAccessChatHistory).mockRejectedValueOnce(
      new ConvexError({
        code: "CHAT_ACCESS_SUSPENDED",
        message: "Suspended",
      }),
    );

    const ctx = {
      auth: {
        getUserIdentity: jest.fn<any>().mockResolvedValue({
          subject: "user-123",
        }),
      },
      db: {
        query: jest.fn(),
      },
    };

    await expect(
      getUserChats.handler(ctx as any, {
        paginationOpts: { numItems: 20, cursor: null },
      }),
    ).resolves.toEqual(emptyPage);
    expect(ctx.db.query).not.toHaveBeenCalled();
  });

  it("continues surfacing unexpected access guard errors", async () => {
    jest
      .mocked(assertUserCanAccessChatHistory)
      .mockRejectedValueOnce(new Error("unexpected"));

    const ctx = {
      auth: {
        getUserIdentity: jest.fn<any>().mockResolvedValue({
          subject: "user-123",
        }),
      },
      db: {
        query: jest.fn(),
      },
    };

    await expect(
      getUserChats.handler(ctx as any, {
        paginationOpts: { numItems: 20, cursor: null },
      }),
    ).rejects.toThrow("unexpected");
  });

  it.each(["sidebar", "task"])(
    "surfaces %s database failures instead of claiming history is missing",
    async (surface) => {
      const error = new Error("database unavailable");
      const ctx = {
        auth: {
          getUserIdentity: jest
            .fn<any>()
            .mockResolvedValue({ subject: "user-123" }),
        },
        db: {
          query: jest.fn(() => {
            throw error;
          }),
        },
      };
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          surface === "sidebar"
            ? getUserChats.handler(ctx as any, {
                paginationOpts: { numItems: 28, cursor: null },
              })
            : getChatByIdFromClient.handler(ctx as any, { id: "task-1" }),
        ).rejects.toThrow(error);
      } finally {
        log.mockRestore();
      }
    },
  );

  it("returns pinned project tasks in the global pinned results", async () => {
    const pinnedProjectTask = {
      _id: "pinned-doc",
      id: "pinned-task",
      title: "Pinned project task",
      user_id: "user-123",
      project_id: "project-1",
      pinned_at: 10,
      update_time: 10,
    };
    const regularTask = {
      _id: "regular-doc",
      id: "regular-task",
      title: "Regular task",
      user_id: "user-123",
      update_time: 9,
    };

    const pinnedTake = jest.fn<any>().mockResolvedValue([pinnedProjectTask]);
    const pinnedOrder = jest.fn<any>().mockReturnValue({ take: pinnedTake });
    const gt = jest.fn<any>().mockReturnThis();
    const pinnedEq = jest.fn<any>().mockReturnValue({ gt });
    const pinnedWithIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_user_and_pinned");
      applyIndex({ eq: pinnedEq });
      return { order: pinnedOrder };
    });

    const page = {
      page: [regularTask],
      isDone: true,
      continueCursor: "",
    };
    const paginate = jest.fn<any>().mockResolvedValue(page);
    const regularOrder = jest.fn<any>().mockReturnValue({ paginate });
    const regularEq = jest.fn<any>().mockReturnThis();
    const regularWithIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_user_project_and_updated");
      applyIndex({ eq: regularEq });
      return { order: regularOrder };
    });
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-123" }),
      },
      db: {
        query: jest
          .fn<any>()
          .mockReturnValueOnce({ withIndex: pinnedWithIndex })
          .mockReturnValueOnce({ withIndex: regularWithIndex }),
      },
    };

    await expect(
      getUserChats.handler(ctx as any, {
        paginationOpts: { numItems: 20, cursor: null },
      }),
    ).resolves.toEqual({
      ...page,
      page: [
        {
          _id: "pinned-doc",
          id: "pinned-task",
          title: "Pinned project task",
          project_id: "project-1",
          pinned_at: 10,
          update_time: 10,
        },
        {
          _id: "regular-doc",
          id: "regular-task",
          title: "Regular task",
          update_time: 9,
        },
      ],
    });
    expect(pinnedEq).toHaveBeenCalledWith("user_id", "user-123");
    expect(gt).toHaveBeenCalledWith("pinned_at", 0);
    expect(regularEq).toHaveBeenCalledWith("user_id", "user-123");
    expect(regularEq).toHaveBeenCalledWith("project_id", undefined);
  });

  it("uses a safe legacy fork title after another user's share is revoked", async () => {
    const legacyFork = {
      _id: "fork-doc",
      id: "fork-1",
      title: "My legacy fork",
      user_id: "user-123",
      branched_from_chat_id: "source-1",
      update_time: 1,
    };
    const page = {
      page: [legacyFork],
      isDone: true,
      continueCursor: "",
    };
    const paginate = jest.fn<any>().mockResolvedValue(page);
    const regularOrder = jest.fn<any>().mockReturnValue({ paginate });
    const regularWithIndex = jest.fn<any>().mockReturnValue({
      order: regularOrder,
    });
    const sourceFirst = jest.fn<any>().mockResolvedValue({
      _id: "source-doc",
      id: "source-1",
      title: "Private renamed source",
      user_id: "source-owner",
      update_time: 2,
    });
    const sourceWithIndex = jest.fn<any>().mockReturnValue({
      first: sourceFirst,
    });
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-123" }),
      },
      db: {
        query: jest
          .fn<any>()
          .mockReturnValueOnce({ withIndex: regularWithIndex })
          .mockReturnValueOnce({ withIndex: sourceWithIndex }),
      },
    };

    await expect(
      getUserChats.handler(ctx as any, {
        paginationOpts: { numItems: 20, cursor: "next-page" },
      }),
    ).resolves.toEqual({
      ...page,
      page: [
        expect.objectContaining({
          branched_from_title: "My legacy fork",
        }),
      ],
    });
  });

  it("uses the fork-time title in the single-chat query after revocation", async () => {
    const fork = {
      _id: "fork-doc",
      _creationTime: 1,
      id: "fork-1",
      title: "My fork",
      user_id: "user-123",
      branched_from_chat_id: "source-1",
      branched_from_title: "Title when forked",
      update_time: 1,
    };
    const source = {
      _id: "source-doc",
      _creationTime: 1,
      id: "source-1",
      title: "Private renamed source",
      user_id: "source-owner",
      update_time: 2,
    };
    const first = jest
      .fn<any>()
      .mockResolvedValueOnce(fork)
      .mockResolvedValueOnce(source);
    const withIndex = jest.fn<any>().mockReturnValue({ first });
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-123" }),
      },
      db: {
        query: jest.fn<any>().mockReturnValue({ withIndex }),
      },
    };

    await expect(
      getChatByIdFromClient.handler(ctx as any, { id: "fork-1" }),
    ).resolves.toEqual(
      expect.objectContaining({
        branched_from_title: "Title when forked",
      }),
    );
  });

  it("omits bulky/private fields from sidebar rows and reduces wire bytes by >=85%", async () => {
    const realisticChats = Array.from({ length: 10 }, (_, index) => ({
      _id: `chat-doc-${index}`,
      _creationTime: 1_700_000_000_000 + index,
      id: `chat-${index}`,
      title: `Security assessment ${index}`,
      user_id: "user-123",
      update_time: 1_700_000_100_000 + index,
      pinned_at: index === 0 ? 1_700_000_050_000 : undefined,
      share_id: index === 1 ? "share-1" : undefined,
      share_date: index === 1 ? 1_700_000_060_000 : undefined,
      active_stream_id: index === 2 ? "stream-2" : undefined,
      active_trigger_run_id: index === 3 ? "run-3" : undefined,
      active_agent_approval_pending: index === 3 ? true : undefined,
      active_agent_approval_session_id: "approval-session-1",
      active_agent_approval_request: {
        approvalId: "appr-1",
        toolCallId: "tool-1",
        operation: "terminal_execute",
        target: "nmap -sV -p- target.internal",
        justification: "Enumerate open ports across target infrastructure",
        detail: "d".repeat(600),
      },
      active_agent_user_wait:
        index === 4
          ? {
              status: "waiting" as const,
              runId: "run-4",
              toolCallId: "ask-4",
              tokenId: "secret-token-4",
              replyHash: "hash-4",
              questions: [
                {
                  id: "q1",
                  header: "Scope",
                  question: "Confirm staging host?",
                  options: [{ label: "Yes", description: "Proceed" }],
                },
              ],
            }
          : undefined,
      last_run_finished_at: 1_700_000_090_000 + index,
      finish_reason: "stop",
      canceled_at: undefined,
      default_model_slug: "agent",
      sandbox_type: "desktop",
      selected_model: "auto",
      latest_summary_id: `summary-${index}`,
      title_manually_edited: true,
      engagement_scope_expected: true,
      codex_thread_id: "legacy-thread",
      objective_checkpoint: "checkpoint".repeat(40),
      next_actions: { consumed: false, batch: { suggestions: ["Follow up"] } },
      agent_compaction_tally: { total: 3, runId: "run-3", runCount: 1 },
      todos: Array.from({ length: 12 }, (__, todoIndex) => ({
        id: `todo-${todoIndex}`,
        content: `Investigate endpoint /api/v1/resource/${todoIndex} for authorization bypass`,
        status: todoIndex < 6 ? "completed" : "pending",
        sourceMessageId: `msg-${todoIndex}`,
      })),
      agent_approval_grants: Array.from({ length: 20 }, (__, grantIndex) => ({
        kind: "terminal_command",
        targetPrefix: `["curl","-s","https://target.internal/api/${grantIndex}"]`,
        executable: "curl",
        argv: ["curl", "-s", `https://target.internal/api/${grantIndex}`],
      })),
    }));

    const pinnedTake = jest.fn<any>().mockResolvedValue([realisticChats[0]]);
    const pinnedOrder = jest.fn<any>().mockReturnValue({ take: pinnedTake });
    const pinnedWithIndex = jest.fn<any>().mockReturnValue({
      order: pinnedOrder,
    });
    const paginate = jest.fn<any>().mockResolvedValue({
      page: realisticChats.slice(1),
      isDone: true,
      continueCursor: "",
    });
    const regularOrder = jest.fn<any>().mockReturnValue({ paginate });
    const regularWithIndex = jest.fn<any>().mockReturnValue({
      order: regularOrder,
    });
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-123" }),
      },
      db: {
        query: jest
          .fn<any>()
          .mockReturnValueOnce({ withIndex: pinnedWithIndex })
          .mockReturnValueOnce({ withIndex: regularWithIndex }),
      },
    };

    const result = await getUserChats.handler(ctx as any, {
      paginationOpts: { numItems: 28, cursor: null },
    });

    expect(result.page).toHaveLength(10);
    for (const row of result.page) {
      expect(row).not.toHaveProperty("todos");
      expect(row).not.toHaveProperty("agent_approval_grants");
      expect(row).not.toHaveProperty("active_agent_approval_request");
      expect(row).not.toHaveProperty("active_agent_approval_session_id");
      expect(row).not.toHaveProperty("user_id");
      expect(row).not.toHaveProperty("_creationTime");
      expect(row).not.toHaveProperty("finish_reason");
      expect(row).not.toHaveProperty("default_model_slug");
      expect(row).not.toHaveProperty("sandbox_type");
      expect(row).not.toHaveProperty("selected_model");
      expect(row).not.toHaveProperty("latest_summary_id");
      expect(row).not.toHaveProperty("share_date");
      expect(row).not.toHaveProperty("title_manually_edited");
      expect(row).not.toHaveProperty("engagement_scope_expected");
      expect(row).not.toHaveProperty("codex_thread_id");
      expect(row).not.toHaveProperty("objective_checkpoint");
      expect(row).not.toHaveProperty("next_actions");
      expect(row).not.toHaveProperty("agent_compaction_tally");
    }

    // Sidebar status fields remain intact for rendering and status badges.
    expect(result.page[0]).toMatchObject({
      _id: "chat-doc-0",
      id: "chat-0",
      title: "Security assessment 0",
      pinned_at: 1_700_000_050_000,
    });
    expect(result.page[2]).toMatchObject({ active_stream_id: "stream-2" });
    expect(result.page[3]).toMatchObject({
      active_trigger_run_id: "run-3",
      active_agent_approval_pending: true,
    });
    expect(result.page[4].active_agent_user_wait).toEqual({
      status: "waiting",
    });

    const rawBytes = Buffer.byteLength(JSON.stringify(realisticChats), "utf8");
    const projectedBytes = Buffer.byteLength(
      JSON.stringify(result.page),
      "utf8",
    );
    const reduction = 1 - projectedBytes / rawBytes;
    expect(reduction).toBeGreaterThanOrEqual(0.85);
  });
});

describe("unpinChat", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("preserves the chat activity time when unpinning", async () => {
    const chat = {
      _id: "chat-doc-1",
      id: "chat-1",
      title: "Older pinned task",
      user_id: "user-123",
      pinned_at: 200,
      update_time: 100,
    };
    const first = jest.fn<any>().mockResolvedValue(chat);
    const eq = jest.fn<any>().mockReturnValue({ first });
    const withIndex = jest.fn<any>((indexName, applyIndex) => {
      expect(indexName).toBe("by_chat_id");
      applyIndex({ eq });
      return { first };
    });
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-123" }),
      },
      db: {
        query: jest.fn<any>().mockReturnValue({ withIndex }),
        patch,
      },
    };

    await expect(
      unpinChat.handler(ctx as any, { chatId: "chat-1" }),
    ).resolves.toBeNull();

    expect(eq).toHaveBeenCalledWith("id", "chat-1");
    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      pinned_at: undefined,
    });
  });
});
