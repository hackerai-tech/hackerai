import { describe, expect, it, jest } from "@jest/globals";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../lib/serviceFunctions";
import { getSidebarChatAttention } from "../lib/sidebarChatAttention";

type IndexRange = {
  eq: (field: string, value: unknown) => IndexRange;
};

function makeContext(
  goal: unknown,
  browser: unknown,
  {
    subagents = [],
    childHandoffs = {},
  }: {
    subagents?: Array<{ status: string }>;
    childHandoffs?: Record<string, unknown>;
  } = {},
): QueryCtx {
  return {
    db: {
      query: jest.fn((table: string) => ({
        withIndex: jest.fn(
          (_index: string, range: (q: IndexRange) => unknown) => {
            const fields: Record<string, unknown> = {};
            const q: IndexRange = {
              eq: (field, value) => {
                fields[field] = value;
                return q;
              },
            };
            range(q);
            return {
              unique: jest.fn(async () =>
                table === "agent_goals" ? goal : null,
              ),
              order: jest.fn(() => ({
                first: jest.fn(async () => {
                  if (table !== "browser_handoffs") return null;
                  return fields.agent_id === "parent"
                    ? browser
                    : (childHandoffs[String(fields.agent_id)] ?? null);
                }),
              })),
              take: jest.fn(async (limit: number) =>
                table === "subagent_runs"
                  ? subagents
                      .filter((row) => row.status === fields.status)
                      .slice(0, limit)
                  : [],
              ),
            };
          },
        ),
      })),
    },
  } as unknown as QueryCtx;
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
});
