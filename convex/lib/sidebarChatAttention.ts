import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "./serviceFunctions";
import { effectiveBrowserHandoffState } from "./browserHandoffState";

export const sidebarChatValidator = v.object({
  _id: v.id("chats"),
  id: v.string(),
  title: v.string(),
  update_time: v.number(),
  project_id: v.optional(v.id("projects")),
  pinned_at: v.optional(v.number()),
  share_id: v.optional(v.string()),
  branched_from_chat_id: v.optional(v.string()),
  branched_from_title: v.optional(v.string()),
  active_stream_id: v.optional(v.string()),
  active_trigger_run_id: v.optional(v.string()),
  active_agent_approval_pending: v.optional(v.boolean()),
  active_agent_user_wait: v.optional(
    v.object({
      status: v.union(v.literal("waiting"), v.literal("submitting")),
    }),
  ),
  last_run_finished_at: v.optional(v.number()),
  goal_needs_input: v.optional(v.boolean()),
  browser_needs_input: v.optional(v.boolean()),
});

export const sidebarChatsPageValidator = v.object({
  page: v.array(sidebarChatValidator),
  isDone: v.boolean(),
  continueCursor: v.string(),
  splitCursor: v.optional(v.union(v.string(), v.null())),
  pageStatus: v.optional(
    v.union(
      v.literal("SplitRecommended"),
      v.literal("SplitRequired"),
      v.null(),
    ),
  ),
});

export type SidebarChatAttention = {
  goal_needs_input?: boolean;
  browser_needs_input?: boolean;
};

/**
 * Strict wire projection for sidebar chat rows (`getUserChats` and
 * `getProjectThreads`). Only fields rendered by sidebar lists, status badges,
 * or search date grouping are returned; bulky, private, or churny fields
 * (`todos`, `agent_approval_grants`, `active_agent_approval_request`,
 * `finish_reason`, model/sandbox metadata, etc.) are omitted so background
 * writes preserve Convex identical-result suppression and never expose private
 * approval grants to clients.
 */
export function projectSidebarChat(
  chat: Doc<"chats">,
  attention: SidebarChatAttention | undefined,
  branchedFromTitle?: string,
) {
  return {
    _id: chat._id,
    id: chat.id,
    title: chat.title,
    update_time: chat.update_time,
    ...(chat.project_id !== undefined ? { project_id: chat.project_id } : {}),
    ...(chat.pinned_at !== undefined ? { pinned_at: chat.pinned_at } : {}),
    ...(chat.share_id !== undefined ? { share_id: chat.share_id } : {}),
    ...(chat.branched_from_chat_id !== undefined
      ? { branched_from_chat_id: chat.branched_from_chat_id }
      : {}),
    ...(branchedFromTitle !== undefined
      ? { branched_from_title: branchedFromTitle }
      : {}),
    ...(chat.active_stream_id !== undefined
      ? { active_stream_id: chat.active_stream_id }
      : {}),
    ...(chat.active_trigger_run_id !== undefined
      ? { active_trigger_run_id: chat.active_trigger_run_id }
      : {}),
    ...(chat.active_agent_approval_pending
      ? { active_agent_approval_pending: true }
      : {}),
    ...(chat.active_agent_user_wait
      ? {
          active_agent_user_wait: {
            status: chat.active_agent_user_wait.status,
          },
        }
      : {}),
    ...(chat.last_run_finished_at !== undefined
      ? { last_run_finished_at: chat.last_run_finished_at }
      : {}),
    ...(attention?.goal_needs_input ? { goal_needs_input: true } : {}),
    ...(attention?.browser_needs_input ? { browser_needs_input: true } : {}),
  };
}

// Nested subagents share the chat, so allow more than one parent run's cap.
const SIDEBAR_SUBAGENT_HANDOFF_LIMIT = 8;

function waitsForUser(
  chat: Doc<"chats">,
  browser: Doc<"browser_handoffs"> | null,
  runId: string | undefined,
) {
  const browserState = browser ? effectiveBrowserHandoffState(browser) : null;
  return (
    browser?.user_id === chat.user_id &&
    browser.run_id === runId &&
    browser.expires_at > Date.now() &&
    (browserState === "waiting" || browserState === "recovery")
  );
}

/** A running subagent's takeover waits for the user just like the parent's. */
async function subagentBrowserNeedsInput(ctx: QueryCtx, chat: Doc<"chats">) {
  const running = await ctx.db
    .query("subagent_runs")
    .withIndex("by_chat_and_status", (q) =>
      q.eq("chat_id", chat.id).eq("status", "running"),
    )
    .take(SIDEBAR_SUBAGENT_HANDOFF_LIMIT);
  const waiting = await Promise.all(
    running.map(async (child) => {
      const browser = await ctx.db
        .query("browser_handoffs")
        .withIndex("by_chat_and_agent", (q) =>
          q.eq("chat_id", chat.id).eq("agent_id", child.subagent_id),
        )
        .order("desc")
        .first();
      return (
        child.user_id === chat.user_id &&
        waitsForUser(chat, browser, child.trigger_run_id)
      );
    }),
  );
  return waiting.includes(true);
}

/** Only public attention bits belong in a sidebar row. */
export async function getSidebarChatAttention(
  ctx: QueryCtx,
  chats: Doc<"chats">[],
) {
  return Promise.all(
    chats.map(async (chat) => {
      const goal = await ctx.db
        .query("agent_goals")
        .withIndex("by_chatId", (q) => q.eq("chatId", chat.id))
        .unique();
      const browser = chat.active_trigger_run_id
        ? await ctx.db
            .query("browser_handoffs")
            .withIndex("by_chat_and_agent", (q) =>
              q.eq("chat_id", chat.id).eq("agent_id", "parent"),
            )
            .order("desc")
            .first()
        : null;

      return {
        goal_needs_input:
          !chat.deletion_started_at &&
          goal?.userId === chat.user_id &&
          !goal.deletedAt &&
          goal.state === "needs_input",
        browser_needs_input:
          !chat.deletion_started_at &&
          (waitsForUser(chat, browser, chat.active_trigger_run_id) ||
            (!!chat.active_trigger_run_id &&
              (await subagentBrowserNeedsInput(ctx, chat)))),
      };
    }),
  );
}
