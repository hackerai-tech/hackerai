import { goalElapsedMs } from "../../lib/goals/timing";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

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
    data: unknown;
    constructor(data: unknown) {
      super("Convex error");
      this.data = data;
    }
  },
}));

jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

jest.mock("../_generated/api", () => ({
  internal: {
    chats: {
      deleteAllChatsBatch: "internal.chats.deleteAllChatsBatch",
      deleteChatForBackendBatch: "internal.chats.deleteChatForBackendBatch",
    },
    redisPubsub: {},
    s3Cleanup: {},
  },
}));

jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
  },
}));

const mockValidateServiceKey = jest.fn();
jest.mock("../lib/utils", () => ({
  validateServiceKey: (...args: unknown[]) => mockValidateServiceKey(...args),
}));

jest.mock("../lib/suspensionGuards", () => ({
  CHAT_ACCESS_SUSPENDED_CODE: "CHAT_ACCESS_SUSPENDED",
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
  isUserBlockedFromChatHistory: jest.fn<any>().mockResolvedValue(false),
}));

const {
  deleteChatForBackend,
  deleteChatForBackendBatch,
  deleteAllChatsBatch,
  deleteAllChatsForBackend,
  deleteAllChatsForUser,
  fenceChatsForDeletion,
  getActiveTriggerRunsForUser,
  getPendingAgentInputNotifications,
  setActiveAgentApprovalPending,
  setActiveAgentUserWait,
  claimAgentUserWaitReply,
  setActiveTriggerRun,
  replaceActiveTriggerRun,
  updateChat,
  recordAgentCompactionTally,
  getChatByIdFromClient,
  getChatById,
} = require("../chats") as typeof import("../chats");

const makeCtx = (
  chat: Record<string, unknown> | null,
  deletionFenced = false,
) => {
  const first = jest.fn<any>().mockResolvedValue(chat);
  const withIndex = jest.fn(() => ({ first }));
  const query = jest.fn((table: string) =>
    table === "user_deletion_fences"
      ? {
          withIndex: jest.fn(() => ({
            first: jest
              .fn<any>()
              .mockResolvedValue(deletionFenced ? { _id: "fence-1" } : null),
          })),
        }
      : { withIndex },
  );
  const patch = jest.fn<any>().mockResolvedValue(undefined);
  return { ctx: { db: { query, patch } } as any, patch };
};

const { enqueue } =
  require("../queuedMessages") as typeof import("../queuedMessages");

/** Deletion continuations, by the target the handlers schedule. */
const scheduledDeletions: Record<
  string,
  { handler: (ctx: any, args: any) => Promise<unknown> }
> = {
  "internal.chats.deleteAllChatsBatch": deleteAllChatsBatch as any,
  "internal.chats.deleteChatForBackendBatch": deleteChatForBackendBatch as any,
};

/**
 * Runs the one continuation the last pass scheduled, with the target and
 * arguments it recorded, so a wrong target or user fails the test.
 */
const runScheduledDeletion = async (ctx: any) => {
  const calls = ctx.scheduler.runAfter.mock.calls as unknown[][];
  expect(calls).toHaveLength(1);
  const [, target, args] = calls[0];
  ctx.scheduler.runAfter.mockClear();
  const next = scheduledDeletions[target as string];
  expect(next).toBeDefined();
  return next.handler(ctx, args);
};

const startChatDeletion = (path: "one chat" | "all chats", ctx: any) =>
  path === "all chats"
    ? deleteAllChatsForUser.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
      })
    : deleteChatForBackend.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        expectedTriggerRunId: null,
        expectedApprovalSessionId: null,
      });

describe("Agent approval lifecycle guards", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    { nextRunId: "run-old", keepsWait: true },
    { nextRunId: "run-new", keepsWait: false },
  ])(
    "keeps a reply wait only for the same run: %j",
    async ({ nextRunId, keepsWait }) => {
      const wait = {
        runId: "run-old",
        toolCallId: "tool-1",
        tokenId: "token-1",
        status: "waiting",
      };
      const { ctx, patch } = makeCtx({
        _id: "chat-doc",
        id: "chat-1",
        user_id: "user-1",
        active_trigger_run_id: "run-old",
        active_agent_user_wait: wait,
      });
      expect(
        await setActiveTriggerRun.handler(ctx, {
          serviceKey: "key",
          chatId: "chat-1",
          triggerRunId: nextRunId,
        }),
      ).toBe("updated");
      const fields = patch.mock.calls[0][1];
      if (keepsWait)
        expect(fields).not.toHaveProperty("active_agent_user_wait");
      else expect(fields.active_agent_user_wait).toBeUndefined();
    },
  );

  it.each([undefined, "stop"])(
    "conditionally detaches recovered crashes without replacing finish reason %s",
    async (finishReason) => {
      const { ctx, patch } = makeCtx({
        _id: "chat-doc",
        id: "chat-1",
        user_id: "user-1",
        active_trigger_run_id: "run-old",
        finish_reason: finishReason,
      });
      expect(
        await setActiveTriggerRun.handler(ctx, {
          serviceKey: "key",
          chatId: "chat-1",
          triggerRunId: null,
          expectedRunId: "run-old",
          recoveredCrash: true,
        }),
      ).toBe("updated");
      const fields = patch.mock.calls[0][1];
      if (finishReason) expect(fields).not.toHaveProperty("finish_reason");
      else
        expect(fields).toHaveProperty(
          "finish_reason",
          "trigger_crashed_client_saved",
        );
    },
  );

  it.each([
    { fields: { canceled_at: 1 }, fenced: false },
    { fields: { deletion_started_at: 1 }, fenced: false },
    { fields: {}, fenced: true },
  ])(
    "leaves a fenced crash association for its owning cancellation/deletion flow: %j",
    async ({ fields, fenced }) => {
      const { ctx, patch } = makeCtx(
        {
          _id: "chat-doc",
          id: "chat-1",
          user_id: "user-1",
          active_trigger_run_id: "run-old",
          ...fields,
        },
        fenced,
      );
      expect(
        await setActiveTriggerRun.handler(ctx, {
          serviceKey: "key",
          chatId: "chat-1",
          triggerRunId: null,
          expectedRunId: "run-old",
          recoveredCrash: true,
        }),
      ).toBe("stale");
      expect(patch).not.toHaveBeenCalled();
      expect(
        await setActiveTriggerRun.handler(ctx, {
          serviceKey: "key",
          chatId: "chat-1",
          triggerRunId: null,
          expectedRunId: "run-old",
        }),
      ).toBe("updated");
    },
  );

  it("does not label or detach a newer run during crash recovery", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc",
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-new",
    });
    expect(
      await setActiveTriggerRun.handler(ctx, {
        serviceKey: "key",
        chatId: "chat-1",
        triggerRunId: null,
        expectedRunId: "run-old",
        recoveredCrash: true,
      }),
    ).toBe("stale");
    expect(patch).not.toHaveBeenCalled();
  });

  it("serializes parent and child approval prompts", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "parent-run",
      active_agent_approval_session_id: "approval-session-1",
      active_agent_approval_pending: true,
      active_agent_approval_request: {
        approvalId: "approval-parent",
        toolCallId: "tool-parent",
        sourceRunId: "parent-run",
      },
    });

    await expect(
      setActiveAgentApprovalPending.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        pending: true,
        request: {
          approvalId: "approval-child",
          toolCallId: "tool-child",
          sourceRunId: "child-run",
          sourceAgentId: "subagent-1",
        },
        expectedRunId: "parent-run",
        expectedApprovalSessionId: "approval-session-1",
      }),
    ).resolves.toBe("busy");
    expect(patch).not.toHaveBeenCalled();
  });

  it("does not let a stale run register a user reply wait", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      user_id: "user-1",
      active_trigger_run_id: "new-run",
    });
    await expect(
      setActiveAgentUserWait.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        runId: "old-run",
        toolCallId: "tool-1",
        tokenId: "waitpoint-1",
      }),
    ).resolves.toBe("stale");
    expect(patch).not.toHaveBeenCalled();
  });

  it("persists structured questions with their current wait identity", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
    });
    const questions = [
      {
        id: "scope",
        header: "Scope",
        question: "Choose a scope",
        options: [{ label: "Alpha", value: "a" }],
      },
    ];
    await expect(
      setActiveAgentUserWait.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        runId: "run-1",
        toolCallId: "tool-1",
        tokenId: "waitpoint-1",
        questions,
      }),
    ).resolves.toBe("acquired");
    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      active_agent_user_wait: {
        runId: "run-1",
        toolCallId: "tool-1",
        tokenId: "waitpoint-1",
        status: "waiting",
        questions,
      },
    });
  });

  it("accepts only one reply to a current user wait", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
      active_agent_user_wait: {
        runId: "run-1",
        toolCallId: "tool-1",
        tokenId: "waitpoint-1",
        status: "waiting",
      },
    });
    await expect(
      claimAgentUserWaitReply.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        runId: "run-1",
        toolCallId: "tool-1",
        replyId: "reply-1",
        replyHash: "hash-1",
      }),
    ).resolves.toBe("claimed");
    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_agent_user_wait: expect.objectContaining({
          status: "submitting",
          replyId: "reply-1",
        }),
      }),
    );
  });

  it("rejects a different reply after the first delivery is claimed", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
      active_agent_user_wait: {
        runId: "run-1",
        toolCallId: "tool-1",
        tokenId: "waitpoint-1",
        status: "submitting",
        replyId: "reply-1",
        replyHash: "hash-1",
      },
    });
    await expect(
      claimAgentUserWaitReply.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        runId: "run-1",
        toolCallId: "tool-1",
        replyId: "reply-2",
        replyHash: "hash-2",
      }),
    ).resolves.toBe("busy");
    expect(patch).not.toHaveBeenCalled();
  });

  it("only releases the approval prompt owned by the caller", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "parent-run",
      active_agent_approval_session_id: "approval-session-1",
      active_agent_approval_pending: true,
      active_agent_approval_request: {
        approvalId: "approval-child",
        toolCallId: "tool-child",
      },
    });

    await expect(
      setActiveAgentApprovalPending.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        pending: false,
        expectedRunId: "parent-run",
        expectedApprovalSessionId: "approval-session-1",
        expectedApprovalId: "approval-parent",
      }),
    ).resolves.toBe("stale");
    expect(patch).not.toHaveBeenCalled();
  });

  it("refuses deletion when the active run/session snapshot changed", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-2",
      active_agent_approval_session_id: "approval-session-2",
    });

    await expect(
      deleteChatForBackend.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        expectedTriggerRunId: "run-1",
        expectedApprovalSessionId: "approval-session-1",
      }),
    ).resolves.toBe("stale");
    expect(patch).not.toHaveBeenCalled();
  });

  it("deletes all child records, bug bounty reports included, before deleting a chat", async () => {
    const tables: Record<string, Array<Record<string, any>>> = {
      chats: [
        {
          _id: "chat-doc-1",
          id: "chat-1",
          user_id: "user-1",
          canceled_at: 1,
        },
      ],
      messages: [],
      chat_summaries: [],
      subagent_runs: [
        {
          _id: "subagent-run-1",
          subagent_id: "sa-1",
          chat_id: "chat-1",
          status: "completed",
        },
      ],
      subagent_messages: [
        {
          _id: "subagent-message-1",
          subagent_id: "sa-1",
        },
      ],
      subagent_events: [
        {
          _id: "subagent-event-1",
          subagent_id: "sa-1",
        },
      ],
      subagent_work_items: [
        {
          _id: "subagent-work-1",
          subagent_id: "sa-1",
        },
      ],
      // Reports are deleted with their chat, not with a project: deleting a
      // project detaches its chats and keeps them.
      finding_bounty_reports: [
        {
          _id: "bounty-report-1",
          user_id: "user-1",
          chat_id: "chat-1",
          finding_id: "finding-1",
          version: 1,
        },
        {
          _id: "bounty-report-other-chat",
          user_id: "user-1",
          chat_id: "chat-2",
          finding_id: "finding-2",
          version: 1,
        },
      ],
      finding_independent_checks: [
        {
          _id: "check-1",
          user_id: "user-1",
          chat_id: "chat-1",
          finding_id: "finding-1",
        },
      ],
    };
    const deletedIds: string[] = [];
    const query = jest.fn((table: string) => ({
      withIndex: jest.fn((_index: string, build: (q: any) => unknown) => {
        const filters: Array<[string, unknown]> = [];
        const q = {
          eq: (field: string, value: unknown) => {
            filters.push([field, value]);
            return q;
          },
        };
        build(q);
        const rows = () =>
          (tables[table] ?? []).filter((candidate) =>
            filters.every(([field, value]) => candidate[field] === value),
          );
        return {
          first: jest.fn(async () => rows()[0] ?? null),
          unique: jest.fn(async () => rows()[0] ?? null),
          take: jest.fn(async (limit: number) => rows().slice(0, limit)),
        };
      }),
    }));
    const db = {
      query,
      patch: jest.fn<any>().mockResolvedValue(undefined),
      delete: jest.fn(async (id: string) => {
        deletedIds.push(id);
        for (const [table, rows] of Object.entries(tables)) {
          tables[table] = rows.filter((candidate) => candidate._id !== id);
        }
      }),
    };
    const ctx = {
      db,
      scheduler: { runAfter: jest.fn<any>().mockResolvedValue(undefined) },
    } as any;

    await expect(
      deleteChatForBackend.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        userId: "user-1",
        expectedTriggerRunId: null,
        expectedApprovalSessionId: null,
      }),
    ).resolves.toBe("deleted");
    // Deleting the report ends its transaction; the scheduled batch finishes.
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "internal.chats.deleteChatForBackendBatch",
      { chatId: "chat-1", userId: "user-1" },
    );
    await deleteChatForBackendBatch.handler(ctx, {
      chatId: "chat-1",
      userId: "user-1",
    });

    expect(tables.subagent_messages).toHaveLength(0);
    expect(tables.subagent_events).toHaveLength(0);
    expect(tables.subagent_work_items).toHaveLength(0);
    expect(tables.subagent_runs).toHaveLength(0);
    expect(tables.chats).toHaveLength(0);
    expect(tables.finding_independent_checks).toHaveLength(0);
    expect(tables.finding_bounty_reports.map((row) => row._id)).toEqual([
      "bounty-report-other-chat",
    ]);
    expect(deletedIds.indexOf("bounty-report-1")).toBeLessThan(
      deletedIds.indexOf("chat-doc-1"),
    );
    expect(deletedIds.indexOf("subagent-event-1")).toBeLessThan(
      deletedIds.indexOf("subagent-run-1"),
    );
    expect(deletedIds.indexOf("subagent-work-1")).toBeLessThan(
      deletedIds.indexOf("subagent-run-1"),
    );
    expect(deletedIds.indexOf("subagent-run-1")).toBeLessThan(
      deletedIds.indexOf("chat-doc-1"),
    );
  });

  it.each(["one chat", "all chats"] as const)(
    "deletes large steers and maximum-size reports with the reports alone in their transactions (%s)",
    async (path) => {
      // Convex's per-transaction read limit; a delete reads its document again.
      const READ_LIMIT = 16 * 1024 * 1024;
      // Four reports at the 900 KiB cap, each read by the query and the delete.
      const REPORT_PASS_LIMIT = 8 * 1024 * 1024;
      const tables: Record<string, Array<Record<string, any>>> = {
        chats: [
          {
            _id: "chat-doc-1",
            id: "chat-1",
            user_id: "user-1",
            canceled_at: 1,
          },
        ],
        model_history: [{ _id: "history-1", chat_id: "chat-1" }],
        agent_goals: [{ _id: "goal-1", chatId: "chat-1" }],
        // 99 settled steers of 20,000 CJK characters (about 60 kB each).
        agent_steers: Array.from({ length: 99 }, (_, index) => ({
          _id: `steer-${index}`,
          chat_id: "chat-1",
          text: "\u754c".repeat(20_000),
        })),
        finding_bounty_reports: Array.from({ length: 10 }, (_, index) => ({
          _id: `bounty-report-${index}`,
          user_id: "user-1",
          chat_id: "chat-1",
          finding_id: "finding-1",
          version: index + 1,
          report: "{}",
          markdown: "x".repeat(900 * 1024 - 2),
          secrets: [],
        })),
        finding_independent_checks: [
          {
            _id: "check-1",
            user_id: "user-1",
            chat_id: "chat-1",
            finding_id: "finding-1",
          },
        ],
      };
      const tableOf = (id: string) =>
        Object.keys(tables).find((table) =>
          tables[table].some((row) => row._id === id),
        );
      let tx = { bytes: 0, deleted: [] as string[] };
      const count = (row: unknown) => {
        if (row) tx.bytes += Buffer.byteLength(JSON.stringify(row));
      };
      const counted = <T>(value: T): T => {
        for (const row of [value].flat()) count(row);
        return value;
      };
      const query = jest.fn((table: string) => ({
        withIndex: jest.fn((_index: string, build: (q: any) => unknown) => {
          const filters: Array<[string, unknown]> = [];
          const q = {
            eq: (field: string, value: unknown) => {
              filters.push([field, value]);
              return q;
            },
          };
          build(q);
          const rows = () =>
            (tables[table] ?? []).filter((candidate) =>
              filters.every(([field, value]) => candidate[field] === value),
            );
          return {
            first: jest.fn(async () => counted(rows()[0] ?? null)),
            unique: jest.fn(async () => counted(rows()[0] ?? null)),
            take: jest.fn(async (limit: number) =>
              counted(rows().slice(0, limit)),
            ),
          };
        }),
      }));
      const ctx = {
        db: {
          query,
          get: jest.fn(async () => null),
          patch: jest.fn<any>().mockResolvedValue(undefined),
          delete: jest.fn(async (id: string) => {
            const table = tableOf(id)!;
            count(tables[table].find((row) => row._id === id));
            tx.deleted.push(table);
            tables[table] = tables[table].filter((row) => row._id !== id);
          }),
        },
        scheduler: { runAfter: jest.fn<any>().mockResolvedValue(undefined) },
      } as any;
      let passes = 0;
      while (tables.chats.length > 0) {
        tx = { bytes: 0, deleted: [] };
        // After the first pass, run what the previous pass scheduled.
        await (passes === 0
          ? startChatDeletion(path, ctx)
          : runScheduledDeletion(ctx));
        expect(tx.bytes).toBeLessThanOrEqual(READ_LIMIT);
        // Every pass makes progress.
        expect(tx.deleted.length).toBeGreaterThan(0);
        // A pass that deletes reports deletes nothing else.
        if (tx.deleted.includes("finding_bounty_reports")) {
          expect(new Set(tx.deleted)).toEqual(
            new Set(["finding_bounty_reports"]),
          );
          expect(tx.bytes).toBeLessThanOrEqual(REPORT_PASS_LIMIT);
        }
        expect(++passes).toBeLessThan(20);
      }
      for (const table of [
        "model_history",
        "agent_goals",
        "agent_steers",
        "finding_bounty_reports",
        "finding_independent_checks",
      ])
        expect(tables[table]).toEqual([]);
    },
  );

  it.each(["one chat", "all chats"] as const)(
    "fences a stopped chat on its first deletion pass, so nothing is queued before the next (%s)",
    async (path) => {
      const tables: Record<string, Array<Record<string, any>>> = {
        chats: [
          {
            _id: "chat-doc-1",
            id: "chat-1",
            user_id: "user-1",
            canceled_at: 1,
          },
        ],
        model_history: [{ _id: "history-1", chat_id: "chat-1" }],
        queued_messages: [],
      };
      const find = (id: string) =>
        Object.values(tables)
          .flat()
          .find((row) => row._id === id);
      const ctx = {
        auth: { getUserIdentity: async () => ({ subject: "user-1" }) },
        db: {
          query: jest.fn((table: string) => ({
            withIndex: jest.fn((_index: string, build: (q: any) => unknown) => {
              const filters: Array<[string, unknown]> = [];
              const q = {
                eq: (field: string, value: unknown) => {
                  filters.push([field, value]);
                  return q;
                },
              };
              build(q);
              const rows = () =>
                (tables[table] ?? []).filter((row) =>
                  filters.every(([field, value]) => row[field] === value),
                );
              return {
                first: jest.fn(async () => rows()[0] ?? null),
                unique: jest.fn(async () => rows()[0] ?? null),
                take: jest.fn(async (limit: number) => rows().slice(0, limit)),
              };
            }),
          })),
          get: jest.fn(async () => null),
          insert: jest.fn(async (table: string, value: any) => {
            tables[table].push({ _id: `${table}-new`, ...value });
          }),
          patch: jest.fn(async (id: string, value: Record<string, unknown>) => {
            Object.assign(find(id)!, value);
          }),
          delete: jest.fn(async (id: string) => {
            for (const table of Object.keys(tables))
              tables[table] = tables[table].filter((row) => row._id !== id);
          }),
        },
        scheduler: { runAfter: jest.fn<any>().mockResolvedValue(undefined) },
      } as any;

      // Deleting the model history ends the first pass with the chat kept.
      await startChatDeletion(path, ctx);
      expect(tables.model_history).toEqual([]);
      expect(tables.chats).toEqual([
        expect.objectContaining({ deletion_started_at: expect.any(Number) }),
      ]);
      await expect(
        enqueue.handler(ctx, {
          chatId: "chat-1",
          id: "late-message",
          text: "Sent during deletion",
          sentAt: 2,
        }),
      ).rejects.toMatchObject({ data: { code: "ACCESS_DENIED" } });
      expect(tables.queued_messages).toEqual([]);

      for (let passes = 0; tables.chats.length > 0; passes++) {
        expect(passes).toBeLessThan(10);
        await runScheduledDeletion(ctx);
      }
    },
  );

  it("does not attach a new run after chat deletion starts", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      deletion_started_at: Date.now(),
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "late-run",
        approvalSessionId: "late-approval-session",
      }),
    ).resolves.toBe("deleting");
    expect(patch).not.toHaveBeenCalled();
  });

  it("does not attach a new run after account deletion starts", async () => {
    const { ctx, patch } = makeCtx(
      {
        _id: "chat-doc-1",
        id: "chat-1",
        user_id: "user-1",
      },
      true,
    );

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "late-run",
      }),
    ).resolves.toBe("deleting");
    expect(patch).not.toHaveBeenCalled();
  });

  it("fences an inactive chat before a late run can be associated", async () => {
    const chat: Record<string, unknown> = {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
    };
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [chat],
      isDone: true,
      continueCursor: "",
    });
    const first = jest.fn<any>().mockImplementation(async () => chat);
    const withIndex = jest.fn((indexName: string) =>
      indexName === "by_user_and_updated" ? { paginate } : { first },
    );
    const patch = jest.fn<any>().mockImplementation(async (_id, update) => {
      Object.assign(chat, update);
    });
    const ctx = {
      db: {
        query: jest.fn((table: string) =>
          table === "user_deletion_fences"
            ? {
                withIndex: jest.fn(() => ({
                  first: jest.fn<any>().mockResolvedValue(null),
                })),
              }
            : { withIndex },
        ),
        patch,
      },
    } as any;

    await expect(
      fenceChatsForDeletion.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        cursor: null,
      }),
    ).resolves.toEqual({
      fencedChats: 1,
      isDone: true,
      continueCursor: "",
      resources: [],
    });
    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "late-run",
        approvalSessionId: "late-approval-session",
      }),
    ).resolves.toBe("deleting");
    expect(chat.deletion_started_at).toEqual(expect.any(Number));
    expect(chat.active_trigger_run_id).toBeUndefined();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(paginate).toHaveBeenCalledWith({ cursor: null, numItems: 100 });
  });

  it("reports when a started run has no chat row to associate with", async () => {
    const { ctx, patch } = makeCtx(null);

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "deleted-chat",
        triggerRunId: "late-run",
      }),
    ).resolves.toBe("not_found");
    expect(patch).not.toHaveBeenCalled();
  });

  it("reports successful active-run association", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "run-1",
        approvalSessionId: "approval-session-1",
      }),
    ).resolves.toBe("updated");
    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_trigger_run_id: "run-1",
        active_agent_approval_session_id: "approval-session-1",
      }),
    );
  });

  it("replaces an ordinary stream cancellation with a new Agent run", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      canceled_at: Date.now(),
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "replacement-run",
        approvalSessionId: "replacement-session",
      }),
    ).resolves.toBe("updated");
    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_trigger_run_id: "replacement-run",
        active_agent_approval_session_id: "replacement-session",
        canceled_at: undefined,
      }),
    );
  });

  it("records the finish time when clearing an active Agent run", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: null,
        expectedRunId: "run-1",
      }),
    ).resolves.toBe("updated");
    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_trigger_run_id: undefined,
        last_run_finished_at: expect.any(Number),
      }),
    );
  });

  it("does not record a finish when only clearing an orphaned approval session", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_agent_approval_session_id: "approval-session-1",
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: null,
        approvalSessionId: null,
        expectedApprovalSessionId: "approval-session-1",
      }),
    ).resolves.toBe("updated");
    const update = patch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(update).not.toHaveProperty("last_run_finished_at");
  });

  it("returns the approval session paired with each active Trigger run", async () => {
    const take = jest.fn<any>().mockResolvedValue([
      {
        id: "chat-1",
        active_trigger_run_id: "run-1",
        active_agent_approval_session_id: "approval-session-1",
      },
    ]);
    const withIndex = jest.fn(
      (_name: string, build: (q: Record<string, jest.Mock>) => unknown) => {
        const q: Record<string, jest.Mock> = {};
        q.eq = jest.fn(() => q);
        q.gt = jest.fn(() => q);
        build(q);
        return { take };
      },
    );
    const ctx = { db: { query: jest.fn(() => ({ withIndex })) } } as any;

    await expect(
      getActiveTriggerRunsForUser.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
      }),
    ).resolves.toEqual({
      runs: [
        {
          chatId: "chat-1",
          triggerRunId: "run-1",
          approvalSessionId: "approval-session-1",
        },
      ],
      hasMore: false,
    });
  });

  it("returns approval Sessions even when no Trigger run is stored", async () => {
    const chat = {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_agent_approval_session_id: "approval-session-1",
    };
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [chat],
      isDone: true,
      continueCursor: "",
    });
    const withIndex = jest.fn(() => ({ paginate }));
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      db: { query: jest.fn(() => ({ withIndex })), patch },
    } as any;

    await expect(
      fenceChatsForDeletion.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        cursor: null,
      }),
    ).resolves.toEqual({
      fencedChats: 1,
      isDone: true,
      continueCursor: "",
      resources: [
        {
          chatId: "chat-1",
          approvalSessionId: "approval-session-1",
        },
      ],
    });
    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      deletion_started_at: expect.any(Number),
    });
  });
  it.each([false, true])(
    "cascades goals and findings before deleting their source chat (bulk: %s)",
    async (bulk) => {
      const tables: Record<string, Array<Record<string, any>>> = {
        chats: [
          {
            _id: "chat-doc-1",
            id: "chat-1",
            user_id: "user-1",
            canceled_at: 1,
          },
        ],
        agent_goals: [
          {
            _id: "goal-1",
            chatId: "chat-1",
            objective: "Private objective",
            evidence: [{ explanation: "Private evidence" }],
          },
          { _id: "other-goal", chatId: "other-chat" },
        ],
        findings: [
          {
            _id: "finding-doc-1",
            user_id: "user-1",
            chat_id: "chat-1",
            created_at: 1,
          },
        ],
        finding_sources: [
          {
            _id: "finding-source-1",
            user_id: "user-1",
            chat_id: "chat-1",
          },
        ],
        messages: [],
        chat_summaries: [],
      };
      const deleted: string[] = [];
      const db = {
        query: jest.fn((table: string) => ({
          withIndex: jest.fn((_index: string, build: (q: any) => any) => {
            const filters: Array<[string, unknown]> = [];
            const q: any = {
              eq: (field: string, value: unknown) => {
                filters.push([field, value]);
                return q;
              },
            };
            build(q);
            const rows = () =>
              (tables[table] ?? []).filter((row) =>
                filters.every(([field, value]) => row[field] === value),
              );
            return {
              first: jest.fn(async () => rows()[0] ?? null),
              unique: jest.fn(async () => rows()[0] ?? null),
              take: jest.fn(async (limit: number) => rows().slice(0, limit)),
            };
          }),
        })),
        patch: jest.fn().mockResolvedValue(undefined),
        delete: jest.fn(async (id: string) => {
          deleted.push(id);
          for (const [table, rows] of Object.entries(tables)) {
            tables[table] = rows.filter((row) => row._id !== id);
          }
        }),
      };

      const ctx = { db, scheduler: { runAfter: jest.fn() } } as any;
      if (bulk) {
        await expect(
          deleteAllChatsForUser.handler(ctx, {
            serviceKey: "service-key",
            userId: "user-1",
          }),
        ).resolves.toBeNull();
      } else {
        await expect(
          deleteChatForBackend.handler(ctx, {
            serviceKey: "service-key",
            chatId: "chat-1",
            userId: "user-1",
            expectedTriggerRunId: null,
            expectedApprovalSessionId: null,
          }),
        ).resolves.toBe("deleted");
      }
      // Deleting the goal ends its transaction; the scheduled pass continues.
      await runScheduledDeletion(ctx);
      expect(tables.agent_goals).toEqual([
        { _id: "other-goal", chatId: "other-chat" },
      ]);
      expect(deleted).toEqual([
        "goal-1",
        "finding-doc-1",
        "finding-source-1",
        "chat-doc-1",
      ]);
    },
  );

  it("refuses a banned account's chat deletion and stops purges already queued", async () => {
    const guards = jest.requireMock("../lib/suspensionGuards") as {
      assertUserCanAccessChatHistory: jest.Mock<any>;
      isUserBlockedFromChatHistory: jest.Mock<any>;
    };
    const chat = { _id: "chat-doc-1", id: "chat-1", user_id: "user-1" };
    const db = {
      query: jest.fn(() => ({
        withIndex: jest.fn(() => ({ first: jest.fn(async () => chat) })),
      })),
      delete: jest.fn<any>(),
      patch: jest.fn<any>(),
    };
    const runAfter = jest.fn<any>();
    const ctx = { db, scheduler: { runAfter } } as any;
    const service = { serviceKey: "service-key", userId: "user-1" };
    const banned = new Error("Account suspended");

    guards.assertUserCanAccessChatHistory.mockRejectedValue(banned);
    try {
      for (const [fn, args] of [
        [
          deleteChatForBackend,
          {
            ...service,
            chatId: "chat-1",
            expectedTriggerRunId: null,
            expectedApprovalSessionId: null,
          },
        ],
        [fenceChatsForDeletion, { ...service, cursor: null }],
        [deleteAllChatsForBackend, service],
        [deleteAllChatsForUser, service],
      ] as const)
        await expect((fn as any).handler(ctx, args)).rejects.toBe(banned);
    } finally {
      guards.assertUserCanAccessChatHistory.mockResolvedValue(undefined);
    }

    // A ban that lands mid-deletion stops the queued batches.
    guards.isUserBlockedFromChatHistory.mockResolvedValue(true);
    try {
      await expect(
        deleteAllChatsBatch.handler(ctx, { userId: "user-1" }),
      ).resolves.toBeNull();
      await expect(
        deleteChatForBackendBatch.handler(ctx, {
          chatId: "chat-1",
          userId: "user-1",
        }),
      ).resolves.toBeNull();
    } finally {
      guards.isUserBlockedFromChatHistory.mockResolvedValue(false);
    }

    expect(db.delete).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
    expect(runAfter).not.toHaveBeenCalled();
  });

  it("uses bounded continuation batches for service-key test cleanup", async () => {
    const chat = {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      canceled_at: 1,
    };
    const findings = Array.from({ length: 26 }, (_, index) => ({
      _id: `finding-doc-${index + 1}`,
      user_id: "user-1",
      chat_id: "chat-1",
      created_at: index + 1,
    }));
    const deleteDoc = jest.fn<any>().mockResolvedValue(undefined);
    const runAfter = jest.fn<any>().mockResolvedValue(undefined);
    const db = {
      query: jest.fn((table: string) => ({
        withIndex: jest.fn((_index: string, build: (q: any) => any) => {
          const filters: Array<[string, unknown]> = [];
          const q: any = {
            eq: (field: string, value: unknown) => {
              filters.push([field, value]);
              return q;
            },
          };
          build(q);
          const rows =
            table === "chats" ? [chat] : table === "findings" ? findings : [];
          const filtered = rows.filter((row) =>
            filters.every(
              ([field, value]) => row[field as keyof typeof row] === value,
            ),
          );
          return {
            first: jest.fn(async () => filtered[0] ?? null),
            unique: jest.fn(async () => filtered[0] ?? null),
            take: jest.fn(async (limit: number) => filtered.slice(0, limit)),
          };
        }),
      })),
      delete: deleteDoc,
      patch: jest.fn<any>().mockResolvedValue(undefined),
    };

    await expect(
      deleteAllChatsForUser.handler({ db, scheduler: { runAfter } } as any, {
        serviceKey: "service-key",
        userId: "user-1",
      }),
    ).resolves.toBeNull();

    expect(deleteDoc).toHaveBeenCalledTimes(25);
    expect(deleteDoc).not.toHaveBeenCalledWith("chat-doc-1");
    expect(runAfter).toHaveBeenCalledWith(
      0,
      "internal.chats.deleteAllChatsBatch",
      {
        userId: "user-1",
      },
    );
  });

  it("does not attach a new run after chat deletion starts", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      deletion_started_at: Date.now(),
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "late-run",
        approvalSessionId: "late-approval-session",
      }),
    ).resolves.toBe("deleting");
    expect(patch).not.toHaveBeenCalled();
  });

  it("fences an inactive chat before a late run can be associated", async () => {
    const chat: Record<string, unknown> = {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
    };
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [chat],
      isDone: true,
      continueCursor: "",
    });
    const first = jest.fn<any>().mockImplementation(async () => chat);
    const withIndex = jest.fn((indexName: string) =>
      indexName === "by_user_and_updated" ? { paginate } : { first },
    );
    const patch = jest.fn<any>().mockImplementation(async (_id, update) => {
      Object.assign(chat, update);
    });
    const ctx = {
      db: { query: jest.fn(() => ({ withIndex })), patch },
    } as any;

    await expect(
      fenceChatsForDeletion.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        cursor: null,
      }),
    ).resolves.toEqual({
      fencedChats: 1,
      isDone: true,
      continueCursor: "",
      resources: [],
    });
    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "late-run",
        approvalSessionId: "late-approval-session",
      }),
    ).resolves.toBe("deleting");
    expect(chat.deletion_started_at).toEqual(expect.any(Number));
    expect(chat.active_trigger_run_id).toBeUndefined();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(paginate).toHaveBeenCalledWith({ cursor: null, numItems: 100 });
  });

  it("reports when a started run has no chat row to associate with", async () => {
    const { ctx, patch } = makeCtx(null);

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "deleted-chat",
        triggerRunId: "late-run",
      }),
    ).resolves.toBe("not_found");
    expect(patch).not.toHaveBeenCalled();
  });

  it("reports successful active-run association", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "run-1",
        approvalSessionId: "approval-session-1",
      }),
    ).resolves.toBe("updated");
    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_trigger_run_id: "run-1",
        active_agent_approval_session_id: "approval-session-1",
      }),
    );
  });

  it("replaces an ordinary stream cancellation with a new Agent run", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      canceled_at: Date.now(),
    });

    await expect(
      setActiveTriggerRun.handler(ctx, {
        serviceKey: "service-key",
        chatId: "chat-1",
        triggerRunId: "replacement-run",
        approvalSessionId: "replacement-session",
      }),
    ).resolves.toBe("updated");
    expect(patch).toHaveBeenCalledWith(
      "chat-doc-1",
      expect.objectContaining({
        active_trigger_run_id: "replacement-run",
        active_agent_approval_session_id: "replacement-session",
        canceled_at: undefined,
      }),
    );
  });

  it("returns the approval session paired with each active Trigger run", async () => {
    const take = jest.fn<any>().mockResolvedValue([
      {
        id: "chat-1",
        active_trigger_run_id: "run-1",
        active_agent_approval_session_id: "approval-session-1",
      },
    ]);
    const withIndex = jest.fn(
      (_name: string, build: (q: Record<string, jest.Mock>) => unknown) => {
        const q: Record<string, jest.Mock> = {};
        q.eq = jest.fn(() => q);
        q.gt = jest.fn(() => q);
        build(q);
        return { take };
      },
    );
    const ctx = { db: { query: jest.fn(() => ({ withIndex })) } } as any;

    await expect(
      getActiveTriggerRunsForUser.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
      }),
    ).resolves.toEqual({
      runs: [
        {
          chatId: "chat-1",
          triggerRunId: "run-1",
          approvalSessionId: "approval-session-1",
        },
      ],
      hasMore: false,
    });
  });

  it("returns approval Sessions even when no Trigger run is stored", async () => {
    const chat = {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      active_agent_approval_session_id: "approval-session-1",
    };
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [chat],
      isDone: true,
      continueCursor: "",
    });
    const withIndex = jest.fn(() => ({ paginate }));
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      db: { query: jest.fn(() => ({ withIndex })), patch },
    } as any;

    await expect(
      fenceChatsForDeletion.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        cursor: null,
      }),
    ).resolves.toEqual({
      fencedChats: 1,
      isDone: true,
      continueCursor: "",
      resources: [
        {
          chatId: "chat-1",
          approvalSessionId: "approval-session-1",
        },
      ],
    });
    expect(patch).toHaveBeenCalledWith("chat-doc-1", {
      deletion_started_at: expect.any(Number),
    });
  });
});

describe("Agent run replacement", () => {
  it("allows a replacement run to acquire a wait after late old-run cleanup", async () => {
    const chat = {
      _id: "chat-doc",
      id: "chat",
      user_id: "user",
      active_trigger_run_id: "old",
      active_agent_user_wait: {
        runId: "old",
        toolCallId: "old-tool",
        tokenId: "old-token",
        status: "waiting",
      },
    };
    const { ctx, patch } = makeCtx(chat);
    patch.mockImplementation(async (_id: string, fields: object) => {
      Object.assign(chat, fields);
    });
    await replaceActiveTriggerRun.handler(ctx, {
      serviceKey: "key",
      chatId: "chat",
      triggerRunId: "new",
      expectedRunId: "old",
      approvalSessionId: null,
    });
    await expect(
      setActiveAgentUserWait.handler(ctx, {
        serviceKey: "key",
        chatId: "chat",
        userId: "user",
        runId: "old",
        toolCallId: "old-tool",
      }),
    ).resolves.toBe("stale");
    await expect(
      setActiveAgentUserWait.handler(ctx, {
        serviceKey: "key",
        chatId: "chat",
        userId: "user",
        runId: "new",
        toolCallId: "new-tool",
        tokenId: "new-token",
      }),
    ).resolves.toBe("acquired");
  });

  it("retains the current wait on a same-run replacement retry", async () => {
    const wait = {
      runId: "current",
      toolCallId: "tool",
      tokenId: "token",
      status: "waiting",
    };
    const chat = {
      _id: "chat-doc",
      id: "chat",
      user_id: "user",
      active_trigger_run_id: "current",
      active_agent_user_wait: wait,
    };
    const { ctx, patch } = makeCtx(chat);
    patch.mockImplementation(async (_id: string, fields: object) => {
      Object.assign(chat, fields);
    });
    await replaceActiveTriggerRun.handler(ctx, {
      serviceKey: "key",
      chatId: "chat",
      triggerRunId: "current",
      expectedRunId: "current",
      approvalSessionId: null,
    });
    expect(chat.active_agent_user_wait).toEqual(wait);
  });

  it("returns the displaced owner atomically and retains saved chat history", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc",
      id: "chat",
      user_id: "user",
      active_trigger_run_id: "old",
      active_agent_approval_session_id: "old-session",
    });
    await expect(
      replaceActiveTriggerRun.handler(ctx, {
        serviceKey: "key",
        chatId: "chat",
        triggerRunId: "new",
        expectedRunId: "old",
        approvalSessionId: "new-session",
      }),
    ).resolves.toEqual({
      previousRunId: "old",
      previousApprovalSessionId: "old-session",
    });
    expect(patch).toHaveBeenCalledWith(
      "chat-doc",
      expect.objectContaining({
        active_trigger_run_id: "new",
        active_agent_approval_session_id: "new-session",
      }),
    );
    expect(patch.mock.calls[0][1]).not.toHaveProperty("finish_reason");
  });
  it("cannot overwrite a replacement run's status with a late client finish", async () => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc",
      id: "chat",
      user_id: "user",
      active_trigger_run_id: "new",
    });
    await updateChat.handler(ctx, {
      serviceKey: "key",
      chatId: "chat",
      finishReason: "trigger_crashed_client_saved",
      expectedActiveTriggerRunId: "old",
    });
    expect(patch).not.toHaveBeenCalled();
  });
  it("rejects replacement behind the deletion fence", async () => {
    const { ctx, patch } = makeCtx(
      { _id: "chat-doc", id: "chat", user_id: "user" },
      true,
    );
    await expect(
      replaceActiveTriggerRun.handler(ctx, {
        serviceKey: "key",
        chatId: "chat",
        triggerRunId: "new",
        expectedRunId: "old",
        approvalSessionId: null,
      }),
    ).resolves.toBe("deleting");
    expect(patch).not.toHaveBeenCalled();
  });
});

it("rejects a concurrent admission that already lost its expected owner", async () => {
  const { ctx, patch } = makeCtx({
    _id: "chat-doc",
    id: "chat",
    user_id: "user",
    active_trigger_run_id: "winner",
  });
  await expect(
    replaceActiveTriggerRun.handler(ctx, {
      serviceKey: "key",
      chatId: "chat",
      triggerRunId: "late",
      expectedRunId: "old",
      approvalSessionId: null,
    }),
  ).resolves.toBe("stale");
  expect(patch).not.toHaveBeenCalled();
});

it("claims an empty slot when the expected previous run finished during startup", async () => {
  const { ctx, patch } = makeCtx({
    _id: "chat-doc",
    id: "chat",
    user_id: "user",
  });
  await expect(
    replaceActiveTriggerRun.handler(ctx, {
      serviceKey: "key",
      chatId: "chat",
      triggerRunId: "new",
      expectedRunId: "finished",
      approvalSessionId: null,
    }),
  ).resolves.toEqual({ previousRunId: null, previousApprovalSessionId: null });
  expect(patch).toHaveBeenCalledWith(
    "chat-doc",
    expect.objectContaining({ active_trigger_run_id: "new" }),
  );
});

it.each(["old", undefined])(
  "preserves a concurrent retained session when current run is %s",
  async (currentRunId) => {
    const { ctx, patch } = makeCtx({
      _id: "chat-doc",
      id: "chat",
      user_id: "user",
      active_trigger_run_id: currentRunId,
      active_agent_approval_session_id: "unobserved-session",
    });
    await expect(
      replaceActiveTriggerRun.handler(ctx, {
        serviceKey: "key",
        chatId: "chat",
        triggerRunId: "new",
        expectedRunId: "old",
        approvalSessionId: "new-session",
        expectedApprovalSessionId: "cleaned-session",
      }),
    ).resolves.toBe("stale");
    expect(patch).not.toHaveBeenCalled();
  },
);

it("admits the replacement after worker cleanup clears the observed session", async () => {
  const { ctx, patch } = makeCtx({
    _id: "chat-doc",
    id: "chat",
    user_id: "user",
  });
  await expect(
    replaceActiveTriggerRun.handler(ctx, {
      serviceKey: "key",
      chatId: "chat",
      triggerRunId: "new",
      expectedRunId: "old",
      approvalSessionId: "new-session",
      expectedApprovalSessionId: "cleaned-session",
    }),
  ).resolves.toEqual({ previousRunId: null, previousApprovalSessionId: null });
  expect(patch).toHaveBeenCalledWith(
    "chat-doc",
    expect.objectContaining({ active_trigger_run_id: "new" }),
  );
});

describe("Agent compaction tally", () => {
  const makeChat = (fields: Record<string, unknown> = {}): any => ({
    _id: "chat-doc",
    id: "chat-1",
    user_id: "user-1",
    active_trigger_run_id: "run-1",
    update_time: 100,
    ...fields,
  });
  /** Applies each patch to `chat`, as Convex would within one transaction. */
  const recordOn = (
    chat: any,
    runId: string,
    completedCount: number,
    deletionFenced = false,
  ) => {
    const { ctx, patch } = makeCtx(chat, deletionFenced);
    patch.mockImplementation(async (_id: unknown, fields: any) => {
      Object.assign(chat, fields);
    });
    return recordAgentCompactionTally.handler(ctx, {
      serviceKey: "key",
      chatId: "chat-1",
      runId,
      completedCount,
    });
  };

  it("starts at zero for the active run without touching update_time", async () => {
    const chat = makeChat();
    const { ctx, patch } = makeCtx(chat);
    await expect(
      recordAgentCompactionTally.handler(ctx, {
        serviceKey: "key",
        chatId: "chat-1",
        runId: "run-1",
        completedCount: 0,
      }),
    ).resolves.toBe("recorded");
    expect(patch).toHaveBeenCalledWith("chat-doc", {
      agent_compaction_tally: { total: 0, runId: "run-1", runCount: 0 },
    });
  });

  it("adds each run's count once despite repeated, older or late snapshots", async () => {
    const chat = makeChat();
    expect(await recordOn(chat, "run-1", 0)).toBe("recorded");
    expect(await recordOn(chat, "run-1", 1)).toBe("recorded");
    expect(await recordOn(chat, "run-1", 2)).toBe("recorded");
    expect(await recordOn(chat, "run-1", 2)).toBe("unchanged");
    expect(await recordOn(chat, "run-1", 1)).toBe("stale");
    expect(chat.agent_compaction_tally.total).toBe(2);

    chat.active_trigger_run_id = "run-2";
    expect(await recordOn(chat, "run-1", 3)).toBe("stale");
    expect(await recordOn(chat, "run-2", 0)).toBe("recorded");
    expect(await recordOn(chat, "run-2", 1)).toBe("recorded");
    expect(chat.agent_compaction_tally).toEqual({
      total: 3,
      runId: "run-2",
      runCount: 1,
    });
    expect(chat.update_time).toBe(100);
  });

  it.each([
    ["an inactive run", makeChat({ active_trigger_run_id: "run-2" }), false],
    ["a detached chat", makeChat({ active_trigger_run_id: undefined }), false],
    ["a deleting chat", makeChat({ deletion_started_at: 1 }), false],
    ["a deleting account", makeChat(), true],
  ])("does not write for %s", async (_label, chat, deletionFenced) => {
    const { ctx, patch } = makeCtx(chat, deletionFenced);
    await expect(
      recordAgentCompactionTally.handler(ctx, {
        serviceKey: "key",
        chatId: "chat-1",
        runId: "run-1",
        completedCount: 1,
      }),
    ).resolves.toMatch(/^(stale|deleting)$/);
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, Number.NaN])(
    "rejects an invalid count %p",
    async (completedCount) => {
      const { ctx, patch } = makeCtx(makeChat());
      await expect(
        recordAgentCompactionTally.handler(ctx, {
          serviceKey: "key",
          chatId: "chat-1",
          runId: "run-1",
          completedCount,
        }),
      ).rejects.toThrow("Invalid completed compaction count");
      expect(patch).not.toHaveBeenCalled();
    },
  );

  it("exposes only the count to the owner and keeps the tally private", async () => {
    const tally = { total: 3, runId: "run-1", runCount: 1 };
    const ownerRead = async (chat: any) => {
      const { ctx } = makeCtx(chat);
      ctx.auth = {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      };
      return getChatByIdFromClient.handler(ctx, { id: "chat-1" });
    };

    const tracked = await ownerRead(
      makeChat({ agent_compaction_tally: tally }),
    );
    expect(tracked).toHaveProperty("agent_compaction_count", 3);
    expect(tracked).not.toHaveProperty("agent_compaction_tally");

    const untracked = await ownerRead(makeChat());
    expect(untracked).not.toHaveProperty("agent_compaction_count");

    const { ctx } = makeCtx(makeChat({ agent_compaction_tally: tally }));
    const backend = await getChatById.handler(ctx, {
      serviceKey: "key",
      id: "chat-1",
    });
    expect(backend).not.toHaveProperty("agent_compaction_tally");
  });
});

describe("Goal clock during durable user waits", () => {
  it("freezes until the matching wait releases, including duplicate acquisition and reply claim", async () => {
    const chat: any = {
      _id: "chat-doc",
      user_id: "user",
      active_trigger_run_id: "run",
    };
    const goal: any = {
      _id: "goal-doc",
      userId: "user",
      activeRunId: "run",
      state: "running",
      elapsedMs: 2000,
      activeSince: 1000,
      updatedAt: 1000,
    };
    const { ctx, patch } = makeCtx(chat);
    ctx.db.query.mockImplementation((table: string) => ({
      withIndex: () => ({
        first: async () => (table === "agent_goals" ? goal : chat),
        order: () => ({ first: async () => null }),
      }),
    }));
    patch.mockImplementation(async (id: string, fields: object) =>
      Object.assign(id === goal._id ? goal : chat, fields),
    );
    const now = jest.spyOn(Date, "now").mockReturnValue(4000);
    const identity = {
      serviceKey: "key",
      chatId: "chat",
      userId: "user",
      runId: "run",
      toolCallId: "tool",
    };
    try {
      await setActiveAgentUserWait.handler(ctx, {
        ...identity,
        tokenId: "token",
      });
      expect(goalElapsedMs(goal, 64000)).toBe(5000);
      now.mockReturnValue(64000);
      await setActiveAgentUserWait.handler(ctx, {
        ...identity,
        tokenId: "token",
      });
      await claimAgentUserWaitReply.handler(ctx, {
        ...identity,
        replyId: "reply",
        replyHash: "hash",
      });
      expect(goalElapsedMs(goal, 64000)).toBe(5000);
      await setActiveAgentUserWait.handler(ctx, identity);
      expect(goalElapsedMs(goal, 66000)).toBe(7000);
      goal.state = "paused";
      goal.activeSince = undefined;
      chat.active_agent_user_wait = {
        runId: "run",
        toolCallId: "tool2",
        tokenId: "token2",
        status: "waiting",
      };
      await setActiveAgentUserWait.handler(ctx, {
        ...identity,
        toolCallId: "tool2",
      });
      expect(goal.activeSince).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });
});

it("keeps Goal time frozen when approval ends during browser takeover", async () => {
  const chat: any = {
    _id: "chat-doc",
    id: "chat",
    user_id: "user",
    active_trigger_run_id: "run",
    active_agent_approval_pending: true,
    active_agent_approval_request: { approvalId: "approval" },
  };
  const goal: any = {
    _id: "goal-doc",
    chatId: "chat",
    userId: "user",
    activeRunId: "run",
    state: "needs_approval",
    elapsedMs: 2000,
    activeSince: undefined,
    updatedAt: 1000,
  };
  const browser = { user_id: "user", run_id: "run", state: "human" };
  const { ctx, patch } = makeCtx(chat);
  ctx.db.query.mockImplementation((table: string) => ({
    withIndex: () => ({
      first: async () => (table === "agent_goals" ? goal : chat),
      unique: async () => goal,
      order: () => ({ first: async () => browser }),
    }),
  }));
  patch.mockImplementation(async (id: string, fields: object) =>
    Object.assign(id === goal._id ? goal : chat, fields),
  );
  const now = jest.spyOn(Date, "now").mockReturnValue(64000);
  try {
    await expect(
      setActiveAgentApprovalPending.handler(ctx, {
        serviceKey: "key",
        chatId: "chat",
        pending: false,
        expectedRunId: "run",
        expectedApprovalId: "approval",
      }),
    ).resolves.toBe("released");
    expect(goal.state).toBe("running");
    expect(goalElapsedMs(goal, 124000)).toBe(2000);
  } finally {
    now.mockRestore();
  }
});

describe("getPendingAgentInputNotifications", () => {
  const makeReaderCtx = (
    chats: Record<string, unknown>[],
    { subject = "user-1", fenced = false } = {},
  ) => {
    const indexCalls: Array<{ name: string; eq: unknown[]; gt: unknown[] }> =
      [];
    const take = jest.fn<any>().mockResolvedValue(chats);
    const query = jest.fn((table: string) => ({
      withIndex: (
        name: string,
        build?: (q: Record<string, jest.Mock>) => unknown,
      ) => {
        const call = { name, eq: [] as unknown[], gt: [] as unknown[] };
        const q: Record<string, jest.Mock> = {};
        q.eq = jest.fn((...args: unknown[]) => (call.eq.push(args), q));
        q.gt = jest.fn((...args: unknown[]) => (call.gt.push(args), q));
        build?.(q);
        indexCalls.push(call);
        return table === "user_deletion_fences"
          ? { first: async () => (fenced ? { _id: "fence" } : null) }
          : { take };
      },
    }));
    const ctx = {
      auth: {
        getUserIdentity: async () => (subject ? { subject } : null),
      },
      db: { query },
    } as any;
    return { ctx, take, indexCalls };
  };

  const waitingChat = {
    id: "chat-question",
    user_id: "user-1",
    title: "Private engagement title",
    active_trigger_run_id: "run-1",
    active_agent_user_wait: {
      runId: "run-1",
      toolCallId: "tool-1",
      tokenId: "secret-wait-token",
      status: "waiting",
      questions: [{ question: "Private target question" }],
    },
  };

  it("returns only stable chat and request IDs for saved questions and approvals", async () => {
    const { ctx, take, indexCalls } = makeReaderCtx([
      waitingChat,
      {
        id: "chat-approval",
        user_id: "user-1",
        // Project chats share the owner/run index and must be included.
        project_id: "project-1",
        active_trigger_run_id: "run-2",
        active_agent_approval_pending: true,
        active_agent_approval_request: {
          approvalId: "approval-1",
          toolCallId: "tool-2",
          sourceRunId: "child-run",
          target: "rm -rf /private/target",
        },
      },
    ]);

    const result = await getPendingAgentInputNotifications.handler(ctx, {});

    expect(result).toEqual([
      {
        chatId: "chat-question",
        requestId: JSON.stringify(["question", "run-1", "tool-1"]),
      },
      {
        chatId: "chat-approval",
        requestId: JSON.stringify(["approval", "run-2", "approval-1"]),
      },
    ]);
    const serialized = JSON.stringify(result);
    for (const secret of [
      "secret-wait-token",
      "Private target question",
      "Private engagement title",
      "rm -rf",
      "user-1",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(indexCalls).toContainEqual({
      name: "by_user_and_active_trigger_run",
      eq: [["user_id", "user-1"]],
      gt: [["active_trigger_run_id", ""]],
    });
    expect(take).toHaveBeenCalledWith(100);
  });

  it("gives distinct waits in one chat their own request IDs", async () => {
    const { ctx } = makeReaderCtx([
      {
        ...waitingChat,
        active_agent_approval_pending: true,
        active_agent_approval_request: {
          approvalId: "approval-2",
          toolCallId: "tool-3",
        },
      },
    ]);

    const ids = (await getPendingAgentInputNotifications.handler(ctx, {})).map(
      (row: { requestId: string }) => row.requestId,
    );

    expect(new Set(ids).size).toBe(2);
  });

  it.each([
    [
      "a reply is being submitted",
      {
        active_agent_user_wait: {
          ...waitingChat.active_agent_user_wait,
          status: "submitting",
        },
      },
    ],
    [
      "the wait belongs to another run",
      {
        active_agent_user_wait: {
          ...waitingChat.active_agent_user_wait,
          runId: "old-run",
        },
      },
    ],
    ["the chat was canceled", { canceled_at: 1 }],
    ["the chat is being deleted", { deletion_started_at: 1 }],
    [
      "an approval has no persisted ID",
      {
        active_agent_user_wait: undefined,
        active_agent_approval_pending: true,
        active_agent_approval_request: undefined,
      },
    ],
  ])("omits a wait when %s", async (_case, fields) => {
    const { ctx } = makeReaderCtx([{ ...waitingChat, ...fields }]);

    await expect(
      getPendingAgentInputNotifications.handler(ctx, {}),
    ).resolves.toEqual([]);
  });

  it("returns nothing for signed-out, suspended, or deleting accounts", async () => {
    const {
      assertUserCanAccessChatHistory,
    } = require("../lib/suspensionGuards");
    const { ConvexError } = require("convex/values");

    await expect(
      getPendingAgentInputNotifications.handler(
        makeReaderCtx([waitingChat], { subject: "" }).ctx,
        {},
      ),
    ).resolves.toEqual([]);

    assertUserCanAccessChatHistory.mockRejectedValueOnce(
      new ConvexError({ code: "CHAT_ACCESS_SUSPENDED" }),
    );
    await expect(
      getPendingAgentInputNotifications.handler(
        makeReaderCtx([waitingChat]).ctx,
        {},
      ),
    ).resolves.toEqual([]);

    await expect(
      getPendingAgentInputNotifications.handler(
        makeReaderCtx([waitingChat], { fenced: true }).ctx,
        {},
      ),
    ).resolves.toEqual([]);
  });
});
