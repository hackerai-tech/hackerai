import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  query: jest.fn((config) => config),
  mutation: jest.fn((config) => config),
  internalMutation: jest.fn((config) => config),
}));

jest.mock("../_generated/server", () => ({
  query: jest.fn((config) => config),
  mutation: jest.fn((config) => config),
  internalMutation: jest.fn((config) => config),
  internalQuery: jest.fn((config) => config),
}));

jest.mock("../_generated/api", () => ({
  internal: {
    chats: {
      deleteAllChatsBatch: "internal.chats.deleteAllChatsBatch",
      deleteChatForBackendBatch: "internal.chats.deleteChatForBackendBatch",
    },
    redisPubsub: {
      publishCancellation: "internal.redisPubsub.publishCancellation",
    },
    s3Cleanup: {
      deleteTrackedS3Object: "internal.s3Cleanup.deleteTrackedS3Object",
    },
  },
}));

jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => undefined),
  isUserBlockedFromChatHistory: jest.fn(async () => false),
}));

jest.mock("../lib/fileDeletion", () => ({
  scheduleUntrackedFileObjectDeletion: jest.fn(async () => undefined),
}));

jest.mock("../fileAggregate", () => ({
  fileCountAggregate: { deleteIfExists: jest.fn(async () => undefined) },
}));

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

function createMockCtx(tables: Tables) {
  const scheduled: Array<{ delayMs: number; fn: unknown; args: any }> = [];
  const deletedIds: string[] = [];

  const getRows = (table: string) => tables[table] ?? [];

  const db = {
    query: (table: string) => ({
      withIndex: (_index: string, build?: (q: any) => any) => {
        const filters: Array<(row: Row) => boolean> = [];
        const q = {
          eq: (field: string, value: any) => {
            filters.push((row) => row[field] === value);
            return q;
          },
          gte: (field: string, value: any) => {
            filters.push((row) => row[field] >= value);
            return q;
          },
        };
        if (build) build(q);
        const matched = () =>
          getRows(table).filter((row) => filters.every((fn) => fn(row)));
        return {
          first: async () => matched()[0] ?? null,
          unique: async () => matched()[0] ?? null,
          take: async (n: number) => matched().slice(0, n),
          collect: async () => matched(),
        };
      },
    }),
    get: async (id: string) => {
      for (const rows of Object.values(tables)) {
        const found = rows.find((r) => r._id === id);
        if (found) return found;
      }
      return null;
    },
    patch: async (id: string, patch: Record<string, any>) => {
      for (const rows of Object.values(tables)) {
        const found = rows.find((r) => r._id === id);
        if (found) {
          Object.assign(found, patch);
          return;
        }
      }
    },
    delete: async (id: string) => {
      deletedIds.push(id);
      for (const [table, rows] of Object.entries(tables)) {
        const idx = rows.findIndex((r) => r._id === id);
        if (idx >= 0) {
          tables[table].splice(idx, 1);
          return;
        }
      }
    },
  };

  const scheduler = {
    runAfter: jest.fn(async (delayMs: number, fn: unknown, args: any) => {
      scheduled.push({ delayMs, fn, args });
      return "sched-1";
    }),
  };

  return { ctx: { db, scheduler }, scheduled, deletedIds };
}

describe("chat deletion subagent backoff and deleteAllChats isolation", () => {
  it("backs off deleteChatForBackendBatch instead of spinning at 0ms while a subagent is active", async () => {
    const { deleteChatForBackendBatch } = (await import("../chats")) as any;
    const tables: Tables = {
      chats: [
        {
          _id: "chat-doc-1",
          id: "chat-1",
          user_id: "user-1",
          is_deleted: true,
          update_time: 100,
        },
      ],
      subagent_runs: [
        {
          _id: "sub-active",
          subagent_id: "sa-active",
          chat_id: "chat-1",
          status: "running",
        },
        {
          _id: "sub-done",
          subagent_id: "sa-done",
          chat_id: "chat-1",
          status: "completed",
        },
      ],
      subagent_messages: [{ _id: "sm-1", subagent_id: "sa-done", sequence: 1 }],
    };

    // Pass 1: deletes the terminal sibling subagent and schedules immediate next pass.
    const pass1 = createMockCtx(tables);
    await deleteChatForBackendBatch.handler(pass1.ctx, {
      chatId: "chat-1",
      userId: "user-1",
    });
    expect(pass1.deletedIds).toContain("sm-1");
    expect(pass1.deletedIds).toContain("sub-done");
    expect(tables.subagent_runs).toHaveLength(1);
    const pass1Batches = pass1.scheduled.filter(
      (s) => s.fn !== "internal.redisPubsub.publishCancellation",
    );
    expect(pass1Batches).toEqual([
      {
        delayMs: 0,
        fn: "internal.chats.deleteChatForBackendBatch",
        args: { chatId: "chat-1", userId: "user-1" },
      },
    ]);

    // Subsequent passes with only the active subagent remaining back off: 2s -> 5s -> 15s -> 30s -> 30s.
    const expectedDelays = [2_000, 5_000, 15_000, 30_000, 30_000];
    let attempt = 0;
    for (const expectedDelay of expectedDelays) {
      const pass = createMockCtx(tables);
      await deleteChatForBackendBatch.handler(pass.ctx, {
        chatId: "chat-1",
        userId: "user-1",
        subagentWaitAttempt: attempt,
      });
      const batches = pass.scheduled.filter(
        (s) => s.fn !== "internal.redisPubsub.publishCancellation",
      );
      expect(batches).toEqual([
        {
          delayMs: expectedDelay,
          fn: "internal.chats.deleteChatForBackendBatch",
          args: {
            chatId: "chat-1",
            userId: "user-1",
            subagentWaitAttempt: attempt + 1,
          },
        },
      ]);
      attempt += 1;
    }

    // Once the active subagent settles, the chat deletes cleanly.
    tables.subagent_runs[0].status = "completed";
    const settlePass = createMockCtx(tables);
    await deleteChatForBackendBatch.handler(settlePass.ctx, {
      chatId: "chat-1",
      userId: "user-1",
      subagentWaitAttempt: attempt,
    });
    expect(settlePass.deletedIds).toContain("sub-active");
    expect(settlePass.deletedIds).toContain("chat-doc-1");
    expect(tables.chats).toHaveLength(0);
    expect(
      settlePass.scheduled.filter(
        (s) => s.fn !== "internal.redisPubsub.publishCancellation",
      ),
    ).toHaveLength(0);
  });

  it("hands off a chat waiting on an active subagent during deleteAllChatsBatch so other chats are not starved", async () => {
    const { deleteAllChatsBatch } = (await import("../chats")) as any;
    const tables: Tables = {
      chats: [
        {
          _id: "chat-doc-active",
          id: "chat-active",
          user_id: "user-1",
          is_deleted: true,
          update_time: 200,
        },
        {
          _id: "chat-doc-idle",
          id: "chat-idle",
          user_id: "user-1",
          is_deleted: true,
          update_time: 100,
        },
      ],
      subagent_runs: [
        {
          _id: "sub-running",
          subagent_id: "sa-running",
          chat_id: "chat-active",
          status: "running",
        },
      ],
    };

    // Pass 1 encounters chat-active waiting on active subagent: hands it off with 2s backoff
    // and advances deleteAllChatsBatch immediately with skipChatIds.
    const pass1 = createMockCtx(tables);
    await deleteAllChatsBatch.handler(pass1.ctx, { userId: "user-1" });
    const pass1Batches = pass1.scheduled.filter(
      (s) => s.fn !== "internal.redisPubsub.publishCancellation",
    );
    expect(pass1Batches).toEqual([
      {
        delayMs: 2_000,
        fn: "internal.chats.deleteChatForBackendBatch",
        args: {
          chatId: "chat-active",
          userId: "user-1",
          subagentWaitAttempt: 1,
          resumeDeleteAllSweep: true,
        },
      },
      {
        delayMs: 0,
        fn: "internal.chats.deleteAllChatsBatch",
        args: {
          userId: "user-1",
          skipChatIds: ["chat-active"],
        },
      },
    ]);

    // Pass 2 skips chat-active and deletes chat-idle immediately.
    const pass2 = createMockCtx(tables);
    await deleteAllChatsBatch.handler(pass2.ctx, {
      userId: "user-1",
      skipChatIds: ["chat-active"],
    });
    expect(pass2.deletedIds).toContain("chat-doc-idle");
    expect(tables.chats.map((c) => c.id)).toEqual(["chat-active"]);

    // Pass 3 finds no non-skipped chats left and stops without spinning.
    const pass3 = createMockCtx(tables);
    await deleteAllChatsBatch.handler(pass3.ctx, {
      userId: "user-1",
      skipChatIds: ["chat-active"],
    });
    expect(pass3.scheduled).toHaveLength(0);
  });

  it("backs off deleteAllChatsBatch instead of spinning when 50 chats are already deferred", async () => {
    const { deleteAllChatsBatch } = (await import("../chats")) as any;
    const tables: Tables = {
      chats: [
        {
          _id: "chat-doc-51",
          id: "chat-51",
          user_id: "user-1",
          canceled_at: 1,
          deletion_started_at: 1,
          update_time: 100,
        },
      ],
      subagent_runs: [
        {
          _id: "sa-51",
          subagent_id: "sa-51",
          chat_id: "chat-51",
          status: "running",
        },
      ],
    };

    const existingSkips = Array.from({ length: 50 }, (_, i) => `deferred-${i}`);
    const mock = createMockCtx(tables);
    await deleteAllChatsBatch.handler(mock.ctx, {
      userId: "user-1",
      skipChatIds: existingSkips,
      subagentWaitAttempt: 1,
    });

    const batches = mock.scheduled.filter(
      (s) => s.fn !== "internal.redisPubsub.publishCancellation",
    );
    expect(batches).toEqual([
      {
        delayMs: 5_000,
        fn: "internal.chats.deleteAllChatsBatch",
        args: {
          userId: "user-1",
          skipChatIds: existingSkips,
          subagentWaitAttempt: 2,
        },
      },
    ]);
  });

  it("keeps a terminal subagent run until all transcript messages (>10) are deleted across batches", async () => {
    const { deleteChatForBackendBatch } = (await import("../chats")) as any;
    const tables: Tables = {
      chats: [
        {
          _id: "chat-doc-big",
          id: "chat-big",
          user_id: "user-1",
          canceled_at: 1,
          deletion_started_at: 1,
        },
      ],
      subagent_runs: [
        {
          _id: "sa-big",
          subagent_id: "sa-big",
          chat_id: "chat-big",
          status: "completed",
        },
      ],
      subagent_messages: Array.from({ length: 12 }, (_, i) => ({
        _id: `sa-msg-${i}`,
        subagent_id: "sa-big",
        sequence: i,
      })),
    };

    // Pass 1 deletes only the first batch of 10 transcript messages, keeps the
    // subagent_runs row so remaining messages stay reachable, and schedules at 0ms.
    const pass1 = createMockCtx(tables);
    await deleteChatForBackendBatch.handler(pass1.ctx, {
      chatId: "chat-big",
      userId: "user-1",
    });
    expect(tables.subagent_messages).toHaveLength(2);
    expect(tables.subagent_runs).toHaveLength(1);
    const pass1Batches = pass1.scheduled.filter(
      (s) => s.fn !== "internal.redisPubsub.publishCancellation",
    );
    expect(pass1Batches).toEqual([
      {
        delayMs: 0,
        fn: "internal.chats.deleteChatForBackendBatch",
        args: { chatId: "chat-big", userId: "user-1" },
      },
    ]);

    // Pass 2 deletes the remaining 2 messages, the subagent run, and the chat.
    const pass2 = createMockCtx(tables);
    await deleteChatForBackendBatch.handler(pass2.ctx, {
      chatId: "chat-big",
      userId: "user-1",
    });
    expect(tables.subagent_messages).toHaveLength(0);
    expect(tables.subagent_runs).toHaveLength(0);
    expect(tables.chats).toHaveLength(0);
  });
});
