import { describe, expect, it, jest } from "@jest/globals";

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

jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

jest.mock("../_generated/api", () => ({
  internal: {
    findings: {
      syncChatFindingProject: "internal.findings.syncChatFindingProject",
    },
    chats: {
      cleanupChatSummaryTelemetryBatch:
        "internal.chats.cleanupChatSummaryTelemetryBatch",
    },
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

jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
}));

const SERVICE_KEY = "test-service-key";
process.env.CONVEX_SERVICE_ROLE_KEY = SERVICE_KEY;

const saveChatArgs = {
  serviceKey: SERVICE_KEY,
  id: "chat-1",
  userId: "user-1",
  title: "hello",
};

const makeCtx = ({
  existingChat,
  insertResult = "chat-doc-1",
  project,
  authenticatedUserId = "user-1",
  deletionFenced = false,
}: {
  existingChat?: Record<string, unknown> | null;
  insertResult?: string;
  project?: Record<string, unknown> | null;
  authenticatedUserId?: string | null;
  deletionFenced?: boolean;
}) => {
  const unique = jest.fn<any>().mockResolvedValue(existingChat ?? null);
  const first = jest.fn<any>().mockResolvedValue(existingChat ?? null);
  const indexEq = jest.fn();
  const withIndex = jest.fn((_indexName: string, build: (q: any) => any) => {
    const q = {
      eq: jest.fn((field: string, value: unknown) => {
        indexEq(field, value);
        return q;
      }),
    };
    build(q);
    return { first, unique };
  });
  const query = jest.fn((table: string) =>
    table === "user_deletion_fences"
      ? {
          withIndex: jest.fn(() => ({
            first: jest
              .fn<any>()
              .mockResolvedValue(deletionFenced ? { _id: "fence-1" } : null),
          })),
        }
      : table === "finding_sources"
        ? {
            withIndex: jest.fn(() => ({
              unique: jest.fn<any>().mockResolvedValue(null),
            })),
          }
        : { withIndex },
  );
  const insert = jest.fn<any>().mockResolvedValue(insertResult);
  const normalizeId = jest.fn<any>((_table: string, id: string) => id);
  const get = jest.fn<any>().mockResolvedValue(project ?? null);
  const patch = jest.fn<any>().mockResolvedValue(undefined);

  return {
    ctx: {
      scheduler: { runAfter: jest.fn<any>().mockResolvedValue(undefined) },
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue(
            authenticatedUserId ? { subject: authenticatedUserId } : null,
          ),
      },
      db: {
        get,
        normalizeId,
        patch,
        query,
        insert,
      },
    } as any,
    first,
    indexEq,
    insert,
    get,
    normalizeId,
    patch,
    query,
    unique,
    withIndex,
  };
};

describe("saveChat", () => {
  it.each(["desktop", "desktop-environment:test", "e2b"])(
    "stores %s before a worker can start",
    async (sandboxType) => {
      const { saveChat } = await import("../chats");
      const { ctx, insert } = makeCtx({});
      await saveChat.handler(ctx, { ...saveChatArgs, sandboxType });
      expect(insert).toHaveBeenCalledWith(
        "chats",
        expect.objectContaining({ sandbox_type: sandboxType }),
      );
    },
  );

  it("does not overwrite the existing task environment on an idempotent creation retry", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, insert, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        user_id: "user-1",
        sandbox_type: "desktop",
      },
    });
    await saveChat.handler(ctx, { ...saveChatArgs, sandboxType: "e2b" });
    expect(insert).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects chat creation after account deletion starts", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, insert } = makeCtx({ deletionFenced: true });

    await expect(saveChat.handler(ctx, saveChatArgs)).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "ACCOUNT_DELETION_IN_PROGRESS",
      }),
    });
    expect(insert).not.toHaveBeenCalled();
  });

  it("uses unique chat id lookup before inserting", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, first, indexEq, insert, unique, withIndex } = makeCtx({});

    await expect(saveChat.handler(ctx, saveChatArgs)).resolves.toBe(
      "chat-doc-1",
    );

    expect(withIndex).toHaveBeenCalledWith("by_chat_id", expect.any(Function));
    expect(indexEq).toHaveBeenCalledWith("id", "chat-1");
    expect(unique).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledWith("chats", {
      id: "chat-1",
      title: "hello",
      user_id: "user-1",
      update_time: expect.any(Number),
    });
  });

  it("associates a new chat with an owned project", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, get, insert, normalizeId, patch } = makeCtx({
      project: { _id: "project-1", user_id: "user-1" },
    });

    await expect(
      saveChat.handler(ctx, { ...saveChatArgs, projectId: "project-1" }),
    ).resolves.toBe("chat-doc-1");

    expect(normalizeId).toHaveBeenCalledWith("projects", "project-1");
    expect(get).toHaveBeenCalledWith("project-1");
    expect(insert).toHaveBeenCalledWith(
      "chats",
      expect.objectContaining({ project_id: "project-1" }),
    );
    expect(patch).toHaveBeenCalledWith(
      "project-1",
      expect.objectContaining({ updated_at: expect.any(Number) }),
    );
  });

  it("rejects a project owned by another user", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, insert, patch } = makeCtx({
      project: { _id: "project-1", user_id: "other-user" },
    });

    await expect(
      saveChat.handler(ctx, { ...saveChatArgs, projectId: "project-1" }),
    ).rejects.toMatchObject({
      name: "ConvexError",
      data: expect.objectContaining({ code: "PROJECT_ACCESS_DENIED" }),
    });
    expect(insert).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("wraps unexpected insert failures with chat save metadata", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, insert } = makeCtx({});
    insert.mockRejectedValueOnce(new Error("write failed"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(saveChat.handler(ctx, saveChatArgs)).rejects.toMatchObject({
        name: "ConvexError",
        data: expect.objectContaining({
          code: "CHAT_SAVE_FAILED",
          message: "Failed to save chat",
          failureStage: "insert_chat",
          causeName: "Error",
          causeMessage: "write failed",
          operation: "chats.saveChat",
          chatId: "chat-1",
          titleLength: 5,
        }),
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("preserves structured Convex cause metadata on insert failures", async () => {
    const { ConvexError } = await import("convex/values");
    const { saveChat } = await import("../chats");
    const { ctx, insert } = makeCtx({});
    insert.mockRejectedValueOnce(
      new ConvexError({
        code: "DB_WRITE_FAILED",
        requestId: "req-123",
      }),
    );
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(saveChat.handler(ctx, saveChatArgs)).rejects.toMatchObject({
        name: "ConvexError",
        data: expect.objectContaining({
          code: "CHAT_SAVE_FAILED",
          failureStage: "insert_chat",
          causeData: {
            code: "DB_WRITE_FAILED",
            requestId: "req-123",
          },
          operation: "chats.saveChat",
          chatId: "chat-1",
          titleLength: 5,
        }),
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [logLine] = errorSpy.mock.calls[0] ?? [];
      expect(JSON.parse(String(logLine))).toMatchObject({
        event: "convex_chat_save_failed",
        db_operation: "chats.saveChat",
        failure_stage: "insert_chat",
        convex_error_data: {
          code: "DB_WRITE_FAILED",
          requestId: "req-123",
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rethrows existing-chat ownership denials without wrapping them", async () => {
    const { saveChat } = await import("../chats");
    const { ctx, indexEq, insert, withIndex } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "other-user",
      },
    });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const thrown = await saveChat
        .handler(ctx, saveChatArgs)
        .catch((error: unknown) => error);

      expect(thrown).toMatchObject({
        name: "ConvexError",
        data: {
          code: "CHAT_UNAUTHORIZED",
          message: "Chat id belongs to another user",
          operation: "chats.saveChat",
          chatId: "chat-1",
        },
      });
      expect(withIndex).toHaveBeenCalledWith(
        "by_chat_id",
        expect.any(Function),
      );
      expect(indexEq).toHaveBeenCalledWith("id", "chat-1");
      expect(insert).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("updateChatTitle", () => {
  it("updates the sidebar title without clearing active stream state", async () => {
    const { updateChatTitle } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        active_stream_id: "stream-1",
        canceled_at: 123,
      },
    });

    await expect(
      updateChatTitle.handler(ctx, {
        serviceKey: SERVICE_KEY,
        chatId: "chat-1",
        title: "  Generated Sidebar Title  ",
      }),
    ).resolves.toBeNull();

    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      title: "Generated Sidebar Title",
      update_time: expect.any(Number),
    });
    const update = patch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(update).not.toHaveProperty("active_stream_id");
    expect(update).not.toHaveProperty("canceled_at");
  });

  it("does nothing if the chat was deleted while its title generated", async () => {
    const { updateChatTitle } = await import("../chats");
    const { ctx, patch } = makeCtx({ existingChat: null });

    await expect(
      updateChatTitle.handler(ctx, {
        serviceKey: SERVICE_KEY,
        chatId: "deleted-chat",
        title: "Generated Title",
      }),
    ).resolves.toBeNull();

    expect(patch).not.toHaveBeenCalled();
  });
});

describe("updateChat", () => {
  it("records the finish time when clearing an active stream", async () => {
    const { updateChat } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        active_stream_id: "stream-1",
      },
    });

    await expect(
      updateChat.handler(ctx, {
        serviceKey: SERVICE_KEY,
        chatId: "chat-1",
        finishReason: "stop",
      }),
    ).resolves.toBeNull();

    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_stream_id: undefined,
        finish_reason: "stop",
        last_run_finished_at: expect.any(Number),
      }),
    );
  });

  it("clears canceled_at when it is set on the chat", async () => {
    const { updateChat } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        active_stream_id: "stream-1",
        canceled_at: 999,
      },
    });

    await updateChat.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      finishReason: "stop",
    });

    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_stream_id: undefined,
        canceled_at: undefined,
        finish_reason: "stop",
        last_run_finished_at: expect.any(Number),
      }),
    );
  });

  it("does not overwrite the finish time for a metadata-only cleanup", async () => {
    const { updateChat } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        last_run_finished_at: 123,
      },
    });

    await expect(
      updateChat.handler(ctx, {
        serviceKey: SERVICE_KEY,
        chatId: "chat-1",
        todos: [],
      }),
    ).resolves.toBeNull();

    const update = patch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(update).not.toHaveProperty("last_run_finished_at");
  });

  it("does not bump update_time or rewrite unchanged model and sandbox metadata", async () => {
    const { updateChat } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        title: "Existing title",
        default_model_slug: "agent",
        sandbox_type: "e2b",
        selected_model: "auto",
        update_time: 1000,
      },
    });

    await expect(
      updateChat.handler(ctx, {
        serviceKey: SERVICE_KEY,
        chatId: "chat-1",
        finishReason: "stop",
        defaultModelSlug: "agent",
        sandboxType: "e2b",
        selectedModel: "auto",
      }),
    ).resolves.toBeNull();

    const update = patch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(update).not.toHaveProperty("update_time");
    expect(update).not.toHaveProperty("default_model_slug");
    expect(update).not.toHaveProperty("sandbox_type");
    expect(update).not.toHaveProperty("selected_model");
  });

  it("persists changed model and sandbox metadata without bumping update_time", async () => {
    const { updateChat } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        title: "Existing title",
        default_model_slug: "ask",
        sandbox_type: "e2b",
        selected_model: "auto",
        update_time: 1000,
      },
    });

    await expect(
      updateChat.handler(ctx, {
        serviceKey: SERVICE_KEY,
        chatId: "chat-1",
        defaultModelSlug: "agent",
        sandboxType: "desktop",
        selectedModel: "model-x",
      }),
    ).resolves.toBeNull();

    const update = patch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(update).toMatchObject({
      default_model_slug: "agent",
      sandbox_type: "desktop",
      selected_model: "model-x",
    });
    expect(update).not.toHaveProperty("update_time");
  });

  it("bumps update_time only when the generated title actually changes", async () => {
    const { updateChat } = await import("../chats");
    const sameTitleCtx = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        title: "Same title",
        update_time: 1000,
      },
    });

    await updateChat.handler(sameTitleCtx.ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Same title",
    });
    // No-op update skips both ctx.db.patch and finding_sources sync.
    expect(sameTitleCtx.patch).not.toHaveBeenCalled();

    const newTitleCtx = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        title: "New Chat",
        update_time: 1000,
      },
    });

    await updateChat.handler(newTitleCtx.ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Renamed by generator",
    });
    const changedUpdate = newTitleCtx.patch.mock.calls.at(-1)?.[1] as Record<
      string,
      unknown
    >;
    expect(changedUpdate).toMatchObject({
      title: "Renamed by generator",
      update_time: expect.any(Number),
    });
  });
});

describe("manual chat title ownership", () => {
  // Stateful rows so a rename, a late generated title and the final metadata
  // write observe each other's results in order.
  const makeTitleRaceCtx = (chatOverrides: Record<string, unknown> = {}) => {
    const chat: Record<string, unknown> = {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      title: "New Chat",
      active_stream_id: "stream-1",
      update_time: 1,
      ...chatOverrides,
    };
    const findingSource: Record<string, unknown> = {
      _id: "source-1",
      user_id: "user-1",
      chat_id: "chat-1",
      chat_title: chat.title,
    };
    const tables: Record<string, Record<string, unknown>[]> = {
      chats: [chat],
      finding_sources: [findingSource],
    };
    const query = jest.fn((table: string) => ({
      withIndex: (_indexName: string, build: (q: any) => any) => {
        const filters: Array<[string, unknown]> = [];
        const q = {
          eq: (field: string, value: unknown) => {
            filters.push([field, value]);
            return q;
          },
        };
        build(q);
        const rows = (tables[table] ?? []).filter((row) =>
          filters.every(([field, value]) => row[field] === value),
        );
        return {
          first: async () => rows[0] ?? null,
          unique: async () => rows[0] ?? null,
        };
      },
    }));
    const patch = jest.fn(async (id: string, data: Record<string, unknown>) => {
      const row = Object.values(tables)
        .flat()
        .find((candidate) => candidate._id === id);
      if (!row) throw new Error(`Unknown document ${id}`);
      for (const [field, value] of Object.entries(data)) {
        if (value === undefined) delete row[field];
        else row[field] = value;
      }
    });
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: { query, patch },
    } as any;
    return { ctx, chat, findingSource, patch };
  };

  it("keeps a rename equal to the placeholder after a late generated title and final update", async () => {
    const { renameChat, updateChatTitle, updateChat } =
      await import("../chats");
    const { ctx, chat, findingSource } = makeTitleRaceCtx();

    // The user deliberately keeps the placeholder text while the first
    // response is still generating its title.
    await renameChat.handler(ctx, { chatId: "chat-1", newTitle: "New Chat" });
    await updateChatTitle.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Generated Title",
    });
    await updateChat.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Generated Title",
      finishReason: "stop",
      todos: [],
    });

    expect(chat.title).toBe("New Chat");
    expect(chat.title_manually_edited).toBe(true);
    expect(findingSource.chat_title).toBe("New Chat");
    // Stream cleanup and metadata still apply.
    expect(chat).not.toHaveProperty("active_stream_id");
    expect(chat.finish_reason).toBe("stop");
    expect(chat.todos).toEqual([]);
    expect(chat.last_run_finished_at).toEqual(expect.any(Number));
  });

  it("still applies generated titles to chats the user never renamed", async () => {
    const { updateChatTitle, updateChat } = await import("../chats");
    const { ctx, chat, findingSource } = makeTitleRaceCtx();

    await updateChatTitle.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Streamed Title",
    });
    expect(chat.title).toBe("Streamed Title");
    expect(findingSource.chat_title).toBe("Streamed Title");

    await updateChat.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Generated Title",
      finishReason: "stop",
    });

    expect(chat.title).toBe("Generated Title");
    expect(findingSource.chat_title).toBe("Generated Title");
    expect(chat).not.toHaveProperty("title_manually_edited");
  });

  it("does not let another user's rename claim the title", async () => {
    const { renameChat, updateChat } = await import("../chats");
    const { ctx, chat, patch } = makeTitleRaceCtx({ user_id: "other-user" });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        renameChat.handler(ctx, { chatId: "chat-1", newTitle: "Mine now" }),
      ).rejects.toMatchObject({
        data: expect.objectContaining({ code: "ACCESS_DENIED" }),
      });
    } finally {
      errorSpy.mockRestore();
    }
    expect(patch).not.toHaveBeenCalled();

    await updateChat.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: "chat-1",
      title: "Generated Title",
    });
    expect(chat.title).toBe("Generated Title");
  });
});

describe("moveChatToProject", () => {
  it("moves an owned chat to an owned project", async () => {
    const { moveChatToProject } = await import("../chats");
    const { ctx, get, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
      },
      project: { _id: "project-1", user_id: "user-1" },
    });

    await expect(
      moveChatToProject.handler(ctx, {
        chatId: "chat-1",
        projectId: "project-1" as any,
      }),
    ).resolves.toBe(true);

    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "internal.findings.syncChatFindingProject",
      { chatId: "chat-1", userId: "user-1", cursor: null },
    );
    expect(get).toHaveBeenCalledWith("project-1");
    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      project_id: "project-1",
      agent_approval_grants: undefined,
      update_time: expect.any(Number),
    });
    expect(patch).toHaveBeenCalledWith("project-1", {
      updated_at: expect.any(Number),
    });
  });

  it("rejects moving another user's chat", async () => {
    const { moveChatToProject } = await import("../chats");
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "other-user",
      },
      project: { _id: "project-1", user_id: "user-1" },
    });

    await expect(
      moveChatToProject.handler(ctx, {
        chatId: "chat-1",
        projectId: "project-1" as any,
      }),
    ).rejects.toMatchObject({
      name: "ConvexError",
      data: expect.objectContaining({ code: "ACCESS_DENIED" }),
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("removes an owned chat from its project", async () => {
    const { moveChatToProject } = await import("../chats");
    const { ctx, get, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        project_id: "project-1",
      },
    });

    await expect(
      moveChatToProject.handler(ctx, {
        chatId: "chat-1",
        projectId: null,
      }),
    ).resolves.toBe(true);

    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "internal.findings.syncChatFindingProject",
      { chatId: "chat-1", userId: "user-1", cursor: null },
    );
    expect(get).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      project_id: undefined,
      agent_approval_grants: undefined,
      update_time: expect.any(Number),
    });
  });

  it("preserves approvals when the project assignment does not change", async () => {
    const { moveChatToProject } = await import("../chats");
    const existingGrants = [
      {
        kind: "terminal_command",
        targetPrefix: '["npm","test"]',
        executable: "npm",
        argv: ["npm", "test"],
      },
    ];
    const { ctx, patch } = makeCtx({
      existingChat: {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
        project_id: "project-1",
        agent_approval_grants: existingGrants,
      },
      project: { _id: "project-1", user_id: "user-1" },
    });

    await expect(
      moveChatToProject.handler(ctx, {
        chatId: "chat-1",
        projectId: "project-1" as any,
      }),
    ).resolves.toBe(false);

    expect(patch).not.toHaveBeenCalled();
  });
});
