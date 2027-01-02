import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./lib/serviceFunctions";
import { convexLogger } from "./lib/logger";
import {
  getSidebarChatAttention,
  projectSidebarChat,
  sidebarChatValidator,
  type SidebarChatAttention,
} from "./lib/sidebarChatAttention";
import { assertUserCanAccessChatHistory } from "./lib/suspensionGuards";
import { validateServiceKey } from "./lib/utils";

const ACTIVE_TASK_LIMIT = 50;
const DETAIL_MAX_LENGTH = 160;

const activeTaskValidator = v.object({
  ...sidebarChatValidator.fields,
  project_name: v.optional(v.string()),
  run_started_at: v.optional(v.number()),
  detail: v.optional(v.string()),
});

/**
 * One line of plain text, cut to what a sidebar row and its tooltip can use.
 * It reads as a label, so a sentence's final period goes.
 */
function toDetail(text: string | undefined): string | undefined {
  const line = text
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/(?<!\.)\.$/, "");
  if (!line) return undefined;
  return line.length > DETAIL_MAX_LENGTH
    ? `${line.slice(0, DETAIL_MAX_LENGTH - 1).trimEnd()}…`
    : line;
}

// A host safety check puts its own warning before the Agent's purpose.
const STATED_PURPOSE = "Agent's stated purpose:";

function describeApproval(
  request: Doc<"chats">["active_agent_approval_request"],
  step: string | undefined,
): string {
  const purpose = toDetail(
    request?.justification?.split(STATED_PURPOSE).at(-1),
  );
  if (purpose) return purpose;
  // The step is the parent's own action, so it cannot describe a subagent's.
  if (step && !request?.sourceAgentId) return step;
  switch (request?.operation) {
    case "file_read":
      return "Read a file";
    case "file_write":
    case "file_append":
    case "file_edit":
      return "Change a file";
    default:
      return "Run a command";
  }
}

function describeTask(
  chat: Doc<"chats">,
  attention: SidebarChatAttention,
  step: string | undefined,
): string | undefined {
  if (chat.active_agent_approval_pending)
    return describeApproval(chat.active_agent_approval_request, step);
  if (chat.active_agent_user_wait?.status === "waiting")
    // Not its header, a topic that often repeats the task's title.
    return (
      toDetail(chat.active_agent_user_wait.questions?.[0]?.question) ??
      "Needs your reply"
    );
  if (attention.goal_needs_input) return "Goal needs your reply";
  if (attention.browser_needs_input) return "Browser needs you";
  return step;
}

function needsUser(chat: Doc<"chats">, attention: SidebarChatAttention) {
  return (
    !!chat.active_agent_approval_pending ||
    chat.active_agent_user_wait?.status === "waiting" ||
    !!attention.goal_needs_input ||
    !!attention.browser_needs_input
  );
}

async function getChatsWaitingOnGoal(ctx: QueryCtx, userId: string) {
  const goals = await ctx.db
    .query("agent_goals")
    .withIndex("by_userId_and_state", (q) =>
      q.eq("userId", userId).eq("state", "needs_input"),
    )
    .take(ACTIVE_TASK_LIMIT);
  return Promise.all(
    goals
      .filter((goal) => !goal.deletedAt)
      .map((goal) =>
        ctx.db
          .query("chats")
          .withIndex("by_chat_id", (q) => q.eq("id", goal.chatId))
          .first(),
      ),
  );
}

async function listActiveTasks(ctx: QueryCtx, userId: string) {
  const [running, waitingOnGoal, stepRows] = await Promise.all([
    ctx.db
      .query("chats")
      .withIndex("by_user_and_active_trigger_run", (q) =>
        q.eq("user_id", userId).gt("active_trigger_run_id", ""),
      )
      .take(ACTIVE_TASK_LIMIT),
    getChatsWaitingOnGoal(ctx, userId),
    ctx.db
      .query("active_run_steps")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .take(ACTIVE_TASK_LIMIT * 2),
  ]);

  const chatsById = new Map<string, Doc<"chats">>();
  for (const chat of [...running, ...waitingOnGoal]) {
    if (
      chat &&
      chat.user_id === userId &&
      chat.deletion_started_at === undefined
    )
      chatsById.set(chat.id, chat);
  }
  const chats = [...chatsById.values()];
  const stepByChatId = new Map(stepRows.map((row) => [row.chat_id, row]));

  const [attention, projects] = await Promise.all([
    getSidebarChatAttention(ctx, chats),
    Promise.all(
      [...new Set(chats.flatMap((chat) => chat.project_id ?? []))].map((id) =>
        ctx.db.get(id),
      ),
    ),
  ]);
  const projectNames = new Map(
    projects.flatMap((project) =>
      project?.user_id === userId ? [[project._id, project.name]] : [],
    ),
  );

  return chats
    .map((chat, index) => {
      const row = stepByChatId.get(chat.id);
      // A row can outlive its run until the next one replaces it.
      const run =
        row && row.run_id === chat.active_trigger_run_id ? row : undefined;
      const detail = describeTask(chat, attention[index], run?.step);
      const projectName = chat.project_id && projectNames.get(chat.project_id);
      return {
        needsUser: needsUser(chat, attention[index]),
        startedAt: run?.started_at ?? chat.update_time,
        task: {
          ...projectSidebarChat(chat, attention[index]),
          ...(projectName ? { project_name: projectName } : {}),
          ...(run ? { run_started_at: run.started_at } : {}),
          ...(detail ? { detail } : {}),
        },
      };
    })
    .sort(
      (a, b) =>
        Number(b.needsUser) - Number(a.needsUser) || b.startedAt - a.startedAt,
    )
    .map(({ task }) => task);
}

/**
 * The owner's running and waiting tasks from every project, tasks that need
 * them first. Unlike the other sidebar lists it sends the short text of what
 * each task needs or is doing, so it stays limited to tasks that are active.
 */
export const getActiveTasks = query({
  args: {},
  returns: v.array(activeTaskValidator),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    try {
      await assertUserCanAccessChatHistory(ctx, identity.subject);
      return await listActiveTasks(ctx, identity.subject);
    } catch (error) {
      // These tasks are also in the other lists, which report their own errors.
      convexLogger.warn("active_tasks_query_failed", {
        user_id: identity.subject,
        error_name: error instanceof Error ? error.name : typeof error,
      });
      return [];
    }
  },
});

/** Only the chat's current run may say what it is doing. */
export const recordRunStep = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    runId: v.string(),
    step: v.optional(v.string()),
  },
  returns: v.union(v.literal("recorded"), v.literal("stale")),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (
      !chat ||
      chat.active_trigger_run_id !== args.runId ||
      chat.deletion_started_at !== undefined
    )
      return "stale" as const;

    const step = toDetail(args.step);
    const row = await ctx.db
      .query("active_run_steps")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
      .unique();
    if (!row) {
      await ctx.db.insert("active_run_steps", {
        chat_id: chat.id,
        user_id: chat.user_id,
        run_id: args.runId,
        started_at: Date.now(),
        ...(step ? { step } : {}),
      });
    } else if (row.run_id !== args.runId) {
      await ctx.db.patch(row._id, {
        run_id: args.runId,
        started_at: Date.now(),
        step,
      });
    } else if (row.step !== step) {
      await ctx.db.patch(row._id, { step });
    }
    return "recorded" as const;
  },
});
