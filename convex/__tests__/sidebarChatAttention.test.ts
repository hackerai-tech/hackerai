import { describe, expect, it, jest } from "@jest/globals";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../lib/serviceFunctions";
import { getSidebarChatAttention } from "../lib/sidebarChatAttention";

type IndexRange = {
  eq: (field: string, value: unknown) => IndexRange;
};

type GoalRow = {
  chatId?: string;
  userId?: string;
  state?: string;
  deletedAt?: number;
};

function makeContext(
  goal: GoalRow | GoalRow[] | null,
  browser: unknown,
  {
    subagents = [],
    childHandoffs = {},
    findingSources = [],
  }: {
    subagents?: Array<{ status: string }>;
    childHandoffs?: Record<string, unknown>;
    /** Newest first. */
    findingSources?: Array<{
      user_id: string;
      chat_id: string;
      finding_count: number;
    }>;
  } = {},
): QueryCtx & {
  queryCalls: Array<{
    table: string;
    index: string;
    fields: Record<string, unknown>;
    limit?: number;
  }>;
} {
  const goalRows: GoalRow[] = Array.isArray(goal)
    ? goal
    : goal
      ? [{ chatId: "chat-1", ...goal }]
      : [];
  const queryCalls: Array<{
    table: string;
    index: string;
    fields: Record<string, unknown>;
    limit?: number;
  }> = [];

  return {
    queryCalls,
    db: {
      query: jest.fn((table: string) => ({
        withIndex: jest.fn(
          (index: string, range: (q: IndexRange) => unknown) => {
            const fields: Record<string, unknown> = {};
            const q: IndexRange = {
              eq: (field, value) => {
                fields[field] = value;
                return q;
              },
            };
            range(q);
            const call: {
              table: string;
              index: string;
              fields: Record<string, unknown>;
              limit?: number;
            } = { table, index, fields };
            queryCalls.push(call);
            return {
              unique: jest.fn(async () => {
                if (table === "finding_sources") {
                  return (
                    findingSources.find(
                      (row) =>
                        row.user_id === fields.user_id &&
                        row.chat_id === fields.chat_id,
                    ) ?? null
                  );
                }
                if (table !== "agent_goals") return null;
                return (
                  goalRows.find((row) => row.chatId === fields.chatId) ?? null
                );
              }),
              order: jest.fn(() => ({
                first: jest.fn(async () => {
                  if (table !== "browser_handoffs") return null;
                  return fields.agent_id === "parent"
                    ? browser
                    : (childHandoffs[String(fields.agent_id)] ?? null);
                }),
                take: jest.fn(async (limit: number) => {
                  call.limit = limit;
                  return table === "finding_sources"
                    ? findingSources
                        .filter((row) => row.user_id === fields.user_id)
                        .slice(0, limit)
                    : [];
                }),
              })),
              take: jest.fn(async (limit: number) => {
                call.limit = limit;
                if (table === "subagent_runs") {
                  return subagents
                    .filter((row) => row.status === fields.status)
                    .slice(0, limit);
                }
                if (
                  table === "agent_goals" &&
                  index === "by_userId_and_state"
                ) {
                  return goalRows
                    .filter(
                      (row) =>
                        row.userId === fields.userId &&
                        row.state === fields.state,
                    )
                    .slice(0, limit);
                }
                return [];
              }),
            };
          },
        ),
      })),
    },
  } as unknown as QueryCtx & {
    queryCalls: Array<{
      table: string;
      index: string;
      fields: Record<string, unknown>;
    }>;
  };
}

const chat = {
  id: "chat-1",
  user_id: "user-1",
  active_trigger_run_id: "run-1",
} as Doc<"chats">;

describe("sidebar attention read model", () => {
  it("shows a goal question and current browser handoff", async () => {
    const now = Date.now();
    const [result] = await getSidebarChatAttention(
      makeContext(
        { userId: "user-1", state: "needs_input" },
        {
          user_id: "user-1",
          run_id: "run-1",
          state: "waiting",
          expires_at: now + 60_000,
        },
      ),
      [chat],
    );
    expect(result).toEqual({
      goal_needs_input: true,
      browser_needs_input: true,
    });
  });

  it("ignores old browser sessions and deleted goals", async () => {
    const [result] = await getSidebarChatAttention(
      makeContext(
        { userId: "user-1", state: "needs_input", deletedAt: Date.now() },
        {
          user_id: "user-1",
          run_id: "previous-run",
          state: "waiting",
          expires_at: Date.now() + 60_000,
        },
      ),
      [chat],
    );
    expect(result).toEqual({
      goal_needs_input: false,
      browser_needs_input: false,
    });
  });

  it("shows browser recovery when a control grant has expired", async () => {
    const [result] = await getSidebarChatAttention(
      makeContext(null, {
        user_id: "user-1",
        run_id: "run-1",
        state: "human",
        grant_expires_at: Date.now() - 1,
        expires_at: Date.now() + 60_000,
      }),
      [chat],
    );
    expect(result.browser_needs_input).toBe(true);
  });

  it("shows a running subagent's browser handoff that waits for the user", async () => {
    const childHandoff = {
      user_id: "user-1",
      run_id: "child-run-1",
      state: "waiting",
      expires_at: Date.now() + 60_000,
    };
    const subagent = {
      subagent_id: "subagent-1",
      user_id: "user-1",
      trigger_run_id: "child-run-1",
      status: "running",
    };

    const [waiting] = await getSidebarChatAttention(
      makeContext(null, null, {
        subagents: [subagent],
        childHandoffs: { "subagent-1": childHandoff },
      }),
      [chat],
    );
    expect(waiting.browser_needs_input).toBe(true);

    const [finished] = await getSidebarChatAttention(
      makeContext(null, null, {
        subagents: [{ ...subagent, status: "completed" }],
        childHandoffs: { "subagent-1": childHandoff },
      }),
      [chat],
    );
    expect(finished.browser_needs_input).toBe(false);

    const [olderRun] = await getSidebarChatAttention(
      makeContext(null, null, {
        subagents: [subagent],
        childHandoffs: {
          "subagent-1": { ...childHandoff, run_id: "child-run-0" },
        },
      }),
      [chat],
    );
    expect(olderRun.browser_needs_input).toBe(false);
  });

  it("reads needs_input goals once per user instead of running N per-chat queries", async () => {
    const chats = Array.from({ length: 50 }, (_, i) => ({
      id: `chat-${i}`,
      user_id: "user-1",
    })) as Doc<"chats">[];
    const ctx = makeContext(
      [
        { chatId: "chat-7", userId: "user-1", state: "needs_input" },
        { chatId: "chat-12", userId: "user-1", state: "running" },
        {
          chatId: "chat-20",
          userId: "user-1",
          state: "needs_input",
          deletedAt: Date.now(),
        },
      ],
      null,
    );

    const results = await getSidebarChatAttention(ctx, chats);
    const goalQueries = ctx.queryCalls.filter(
      (call) => call.table === "agent_goals",
    );

    expect(goalQueries).toHaveLength(1);
    expect(goalQueries[0]).toEqual({
      table: "agent_goals",
      index: "by_userId_and_state",
      fields: { userId: "user-1", state: "needs_input" },
      limit: 101,
    });
    expect(results[7]).toEqual({
      goal_needs_input: true,
      browser_needs_input: false,
    });
    expect(results[12]).toEqual({
      goal_needs_input: false,
      browser_needs_input: false,
    });
    expect(results[20]).toEqual({
      goal_needs_input: false,
      browser_needs_input: false,
    });
  });

  it("counts each task's own findings with one read per user", async () => {
    const ctx = makeContext(null, null, {
      findingSources: [
        { user_id: "user-1", chat_id: "chat-2", finding_count: 3 },
        { user_id: "user-2", chat_id: "chat-3", finding_count: 9 },
      ],
    });
    const results = await getSidebarChatAttention(ctx, [
      { id: "chat-1", user_id: "user-1" },
      { id: "chat-2", user_id: "user-1" },
      { id: "chat-3", user_id: "user-1" },
    ] as Doc<"chats">[]);

    expect(results.map((result) => result.finding_count)).toEqual([
      undefined,
      3,
      undefined,
    ]);
    expect(
      ctx.queryCalls.filter((call) => call.table === "finding_sources"),
    ).toHaveLength(1);
  });

  it("still counts an older task's findings past the per-user read limit", async () => {
    const ctx = makeContext(null, null, {
      findingSources: Array.from({ length: 60 }, (_, i) => ({
        user_id: "user-1",
        chat_id: `chat-${i}`,
        finding_count: i + 1,
      })),
    });
    const results = await getSidebarChatAttention(ctx, [
      { id: "chat-0", user_id: "user-1" },
      { id: "chat-59", user_id: "user-1" },
      { id: "chat-none", user_id: "user-1" },
    ] as Doc<"chats">[]);

    expect(results.map((result) => result.finding_count)).toEqual([
      1,
      60,
      undefined,
    ]);
  });

  it("skips all database reads for chats already marked for deletion", async () => {
    const deletingChat = {
      id: "chat-deleting",
      user_id: "user-1",
      active_trigger_run_id: "run-1",
      deletion_started_at: Date.now(),
    } as Doc<"chats">;
    const ctx = makeContext(
      { chatId: "chat-deleting", userId: "user-1", state: "needs_input" },
      {
        user_id: "user-1",
        run_id: "run-1",
        state: "waiting",
        expires_at: Date.now() + 60_000,
      },
    );

    const [result] = await getSidebarChatAttention(ctx, [deletingChat]);
    expect(result).toEqual({
      goal_needs_input: false,
      browser_needs_input: false,
    });
    expect(ctx.queryCalls).toHaveLength(0);
  });

  it("falls back to per-chat lookups when a user exceeds the batched needs_input cap", async () => {
    const manyGoals: GoalRow[] = Array.from({ length: 105 }, (_, i) => ({
      chatId: `chat-goal-${i}`,
      userId: "user-1",
      state: "needs_input",
    }));
    const ctx = makeContext(manyGoals, null);
    const targetChats = [
      { id: "chat-goal-0", user_id: "user-1" },
      { id: "chat-goal-104", user_id: "user-1" },
      { id: "chat-none", user_id: "user-1" },
    ] as Doc<"chats">[];

    const results = await getSidebarChatAttention(ctx, targetChats);
    expect(results.map((r) => r.goal_needs_input)).toEqual([true, true, false]);
    const batchedQueries = ctx.queryCalls.filter(
      (call) =>
        call.table === "agent_goals" && call.index === "by_userId_and_state",
    );
    expect(batchedQueries).toEqual([
      {
        table: "agent_goals",
        index: "by_userId_and_state",
        fields: { userId: "user-1", state: "needs_input" },
        limit: 101,
      },
    ]);
    const perChatQueries = ctx.queryCalls.filter(
      (call) => call.table === "agent_goals" && call.index === "by_chatId",
    );
    expect(perChatQueries.map((call) => call.fields.chatId)).toEqual([
      "chat-goal-104",
      "chat-none",
    ]);
  });
});
