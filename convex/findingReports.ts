import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import { createChatHistoryAccess } from "./lib/chatHistoryAccess";
import { validateServiceKey } from "./lib/utils";
import {
  assertUserCanAccessChatHistory,
  isUserBlockedFromChatHistory,
} from "./lib/suspensionGuards";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import {
  agentRunTemplate,
  reportStatus,
  reportTiming,
} from "./findingReportValidators";
import { authorizeFinding } from "./findingAgentRetests";
import {
  MAX_SCHEDULES,
  nextRunAfterTick,
  nextScheduledTime,
  sameScheduleTiming,
  validateSchedule,
} from "../lib/schedules/recurrence";
import {
  groupReportEntries,
  REPORT_FINDING_LIMIT,
  REPORT_HISTORY_LIMIT,
} from "../lib/schedules/report-history";
import {
  formatReportMessage,
  newReportChatId,
  SCHEDULE_REPORT_POST,
  SCHEDULE_RETEST_POST,
  shouldPostReport,
  type ReportChatEntry,
} from "../lib/schedules/report-chat";
import { retestReminderMessage } from "../lib/schedules/retest-reminder";
import {
  AGENT_CAPACITY_MESSAGE,
  MAX_ACTIVE_AGENT_SCHEDULES,
  validateAgentPrompt,
  validateAgentTiming,
} from "../lib/schedules/agent-run";

const ownerArgs = { serviceKey: v.string(), userId: v.string() };
const idField = { id: v.id("finding_report_schedules") };
const scheduleState = v.union(
  v.literal("active"),
  v.literal("paused"),
  v.literal("archived"),
);
const historyEntry = v.object({
  at: v.number(),
  status: reportStatus,
  newCount: v.number(),
  repeatCount: v.number(),
  clipped: v.boolean(),
});

async function requireOwnerAccess(
  ctx: QueryCtx,
  { serviceKey, userId }: { serviceKey: string; userId: string },
) {
  validateServiceKey(serviceKey);
  if (await isUserDeletionFenced(ctx.db, userId)) {
    throw new ConvexError("Schedules are unavailable for this account.");
  }
  await assertUserCanAccessChatHistory(ctx, userId);
}

/** Each active Agent task can start paid runs, so few may be active at once. */
function assertAgentCapacity(
  rows: Doc<"finding_report_schedules">[],
  except?: Id<"finding_report_schedules">,
) {
  const active = rows.filter(
    (row) =>
      row.prompt !== undefined && row.state === "active" && row._id !== except,
  ).length;
  if (active >= MAX_ACTIVE_AGENT_SCHEDULES)
    throw new ConvexError(AGENT_CAPACITY_MESSAGE);
}

async function getOwnedSchedule(
  ctx: QueryCtx,
  userId: string,
  id: Id<"finding_report_schedules">,
) {
  const schedule = await ctx.db.get(id);
  if (!schedule || schedule.user_id !== userId) {
    throw new ConvexError("Schedule not found.");
  }
  return schedule;
}

export const list = query({
  args: ownerArgs,
  returns: v.array(
    v.object({
      ...idField,
      name: v.string(),
      timing: reportTiming,
      nextAt: v.union(v.number(), v.null()),
      state: scheduleState,
      runs: v.array(historyEntry),
      chatId: v.optional(v.string()),
      findingId: v.optional(v.string()),
      prompt: v.optional(v.string()),
      revision: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    await requireOwnerAccess(ctx, args);
    const rows = await ctx.db
      .query("finding_report_schedules")
      .withIndex("by_user_and_state", (q) => q.eq("user_id", args.userId))
      .take(MAX_SCHEDULES);
    return rows
      .sort((a, b) => b._creationTime - a._creationTime)
      .map((row) => ({
        id: row._id,
        name: row.name,
        timing: row.timing,
        nextAt: row.next_at,
        state: row.state,
        ...(row.chat_id && { chatId: row.chat_id }),
        ...(row.finding_id !== undefined && { findingId: row.finding_id }),
        ...(row.prompt !== undefined && {
          prompt: row.prompt,
          revision: row.revision,
        }),
        runs: row.runs.map(({ at, entries, clipped, status }) => {
          const repeatCount = entries.filter((entry) => entry.repeated).length;
          return {
            at,
            status,
            clipped,
            newCount: entries.length - repeatCount,
            repeatCount,
          };
        }),
      }));
  },
});

export const readRun = query({
  args: { ...ownerArgs, ...idField, at: v.number() },
  returns: v.union(
    v.null(),
    v.array(
      v.object({
        findingId: v.string(),
        title: v.string(),
        chatId: v.string(),
        messageId: v.string(),
        repeated: v.boolean(),
      }),
    ),
  ),
  handler: async (ctx, args) => {
    await requireOwnerAccess(ctx, args);
    const schedule = await getOwnedSchedule(ctx, args.userId, args.id);
    const run = schedule.runs.find(({ at }) => at === args.at);
    if (!run) return null;
    const entries = await Promise.all(
      run.entries.map(async (entry) => {
        const finding = await ctx.db.get(entry.findingId);
        if (!finding || finding.user_id !== args.userId) return null;
        return {
          findingId: finding.finding_id,
          title: finding.title,
          chatId: finding.chat_id,
          messageId: finding.message_id,
          repeated: entry.repeated,
        };
      }),
    );
    return entries.filter((entry) => entry !== null);
  },
});

export const save = mutation({
  args: {
    ...ownerArgs,
    id: v.optional(idField.id),
    name: v.string(),
    timing: reportTiming,
    organizationId: v.optional(v.string()),
    /** Creates a retest reminder for this finding instead of a report. */
    findingId: v.optional(v.string()),
    /**
     * Creates an Agent task instead of a report: each run sends this prompt.
     * The caller checked that scheduled Agent runs are on for this user.
     */
    prompt: v.optional(v.string()),
    agentRun: v.optional(agentRunTemplate),
    /** Only the authenticated Schedules page can confirm an Agent task. */
    userConfirmed: v.optional(v.boolean()),
    /** For a new Agent task: the chat its runs continue. */
    chatId: v.optional(v.string()),
    /** What the edit form opened with, so a save cannot undo a newer one. */
    base: v.optional(
      v.object({
        name: v.string(),
        timing: reportTiming,
        prompt: v.optional(v.string()),
      }),
    ),
  },
  returns: idField.id,
  handler: async (ctx, args) => {
    await requireOwnerAccess(ctx, args);
    const { name, timing } = validateSchedule(args);
    const now = Date.now();
    const existing = args.id
      ? await getOwnedSchedule(ctx, args.userId, args.id)
      : null;
    if (existing?.state === "archived")
      throw new ConvexError("This schedule is archived.");
    const isSaved = (values: Pick<typeof args, "name" | "timing" | "prompt">) =>
      existing?.name === values.name &&
      existing.prompt === values.prompt &&
      sameScheduleTiming(existing.timing, values.timing);
    // Sending a save again, for example after a lost response, is no conflict.
    if (existing && args.base && !isSaved(args.base) && !isSaved(args))
      throw new ConvexError(
        "This schedule was changed somewhere else. Copy your text, then close and reopen Edit.",
      );
    // The kind is fixed when a schedule is created.
    const isAgent = existing
      ? existing.prompt !== undefined
      : args.prompt !== undefined;
    if (
      (existing && !isAgent && args.prompt !== undefined) ||
      (args.prompt !== undefined && args.findingId !== undefined)
    )
      throw new ConvexError("Create a new schedule for an Agent task.");
    let prompt: string | undefined;
    const draft = isAgent && !args.userConfirmed;
    if (draft && existing)
      throw new ConvexError("Edit Agent tasks in Schedules.");
    if (isAgent) {
      try {
        prompt = validateAgentPrompt(args.prompt ?? existing?.prompt);
        validateAgentTiming(timing);
      } catch (error) {
        throw new ConvexError(
          error instanceof Error ? error.message : "Check the task.",
        );
      }
    }
    // A reminder posts into a task, so it never repeats faster than weekly.
    // The stored kind decides: an edit sends no findingId.
    if (
      (existing?.finding_id ?? args.findingId) !== undefined &&
      timing.type === "interval"
    )
      throw new ConvexError("A retest reminder runs once or weekly.");
    const keepTiming = existing && sameScheduleTiming(existing.timing, timing);
    const next = nextScheduledTime(timing, now);
    if (!keepTiming && next === null)
      throw new ConvexError("Choose a future date and time.");
    const changes = {
      name,
      timing,
      ...(args.organizationId ? { organization_id: args.organizationId } : {}),
      ...(prompt !== undefined && { prompt }),
      // A page edit sends placement only, so the model chosen in chat stays.
      ...(isAgent &&
        args.agentRun && {
          agent_run: { ...existing?.agent_run, ...args.agentRun },
        }),
    };
    if (existing) {
      await ctx.db.patch(existing._id, {
        ...changes,
        organization_id: args.organizationId,
        revision: existing.revision + 1,
        next_at: keepTiming
          ? existing.next_at
          : existing.state === "active"
            ? next
            : null,
      });
      return existing._id;
    }
    const rows = await ctx.db
      .query("finding_report_schedules")
      .withIndex("by_user_and_state", (q) => q.eq("user_id", args.userId))
      .take(MAX_SCHEDULES);
    if (args.findingId !== undefined) {
      if (!(await authorizeFinding(ctx, args.userId, args.findingId)))
        throw new ConvexError("This finding is no longer available.");
      // One reminder per finding: asking again replaces the earlier choice.
      const current = rows.find(
        (row) => row.finding_id === args.findingId && row.state !== "archived",
      );
      if (current) {
        await ctx.db.patch(current._id, {
          ...changes,
          organization_id: args.organizationId,
          state: "active",
          next_at: next,
          revision: current.revision + 1,
        });
        return current._id;
      }
    }
    if (rows.length === MAX_SCHEDULES) {
      throw new ConvexError(
        "Delete an archived schedule to make room for a new one.",
      );
    }
    let chatId: string | undefined;
    if (isAgent) {
      if (!draft) assertAgentCapacity(rows);
      if (args.chatId !== undefined) {
        const chat = await ctx.db
          .query("chats")
          .withIndex("by_chat_id", (q) => q.eq("id", args.chatId!))
          .first();
        if (
          !chat ||
          chat.user_id !== args.userId ||
          chat.deletion_started_at !== undefined
        )
          throw new ConvexError("This chat is no longer available.");
        chatId = chat.id;
      }
    }
    return ctx.db.insert("finding_report_schedules", {
      ...changes,
      user_id: args.userId,
      state: draft ? "paused" : "active",
      next_at: draft ? null : next,
      revision: 0,
      runs: [],
      ...(args.findingId !== undefined && { finding_id: args.findingId }),
      ...(chatId !== undefined && { chat_id: chatId }),
    });
  },
});

export const setState = mutation({
  args: {
    ...ownerArgs,
    // Let the handler return the same public error for invalid and missing IDs.
    id: v.string(),
    state: scheduleState,
    confirmedRevision: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireOwnerAccess(ctx, args);
    const id = ctx.db.normalizeId("finding_report_schedules", args.id);
    if (!id) throw new ConvexError("Schedule not found.");
    const row = await getOwnedSchedule(ctx, args.userId, id);
    if (row.state === args.state) return null;
    if (row.state === "archived")
      throw new ConvexError("This schedule is archived.");
    const next =
      args.state === "active"
        ? nextScheduledTime(row.timing, Date.now())
        : null;
    if (args.state === "active" && next === null) {
      throw new ConvexError(
        "Edit the schedule to choose a future date and time.",
      );
    }
    if (args.state === "active" && row.prompt !== undefined) {
      if (args.confirmedRevision !== row.revision)
        throw new ConvexError(
          "Review the latest task in Schedules before resuming.",
        );
      assertAgentCapacity(
        await ctx.db
          .query("finding_report_schedules")
          .withIndex("by_user_and_state", (q) =>
            q.eq("user_id", args.userId).eq("state", "active"),
          )
          .take(MAX_SCHEDULES),
        row._id,
      );
    }
    await ctx.db.patch(row._id, {
      state: args.state,
      next_at: next,
      revision: row.revision + 1,
    });
    return null;
  },
});

export const removeArchived = mutation({
  args: { ...ownerArgs, ...idField },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireOwnerAccess(ctx, args);
    const row = await getOwnedSchedule(ctx, args.userId, args.id);
    if (row.state !== "archived")
      throw new ConvexError("Archive this schedule first.");
    await ctx.db.delete(row._id);
    return null;
  },
});

export const due = query({
  args: { serviceKey: v.string() },
  returns: v.array(
    v.object({
      ...idField,
      userId: v.string(),
      organizationId: v.optional(v.string()),
      dueAt: v.number(),
      revision: v.number(),
      findingId: v.optional(v.string()),
      agent: v.optional(v.literal(true)),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const rows = await ctx.db
      .query("finding_report_schedules")
      .withIndex("by_state_and_next_at", (q) =>
        q.eq("state", "active").gt("next_at", null).lte("next_at", Date.now()),
      )
      .take(20);
    return rows.flatMap((row) =>
      row.next_at === null
        ? []
        : [
            {
              id: row._id,
              userId: row.user_id,
              organizationId: row.organization_id,
              dueAt: row.next_at,
              revision: row.revision,
              ...(row.finding_id !== undefined && {
                findingId: row.finding_id,
              }),
              ...(row.prompt !== undefined && { agent: true as const }),
            },
          ],
    );
  },
});

/**
 * Posts a report into the schedule's chat, creating one when the schedule has
 * none or its chat was deleted, and marks the chat as having a new result.
 */
async function postReportToChat(
  ctx: MutationCtx,
  row: Doc<"finding_report_schedules">,
  at: number,
  report: { name: string; clipped: boolean; entries: ReportChatEntry[] },
): Promise<string> {
  const existing = row.chat_id
    ? await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id!))
        .first()
    : null;
  const chat =
    existing &&
    existing.user_id === row.user_id &&
    existing.deletion_started_at === undefined
      ? existing
      : null;
  let chatId: string;
  if (chat) {
    chatId = chat.id;
    await ctx.db.patch(chat._id, { update_time: at, last_run_finished_at: at });
  } else {
    chatId = newReportChatId(crypto.randomUUID());
    await ctx.db.insert("chats", {
      id: chatId,
      title: report.name,
      user_id: row.user_id,
      update_time: at,
      last_run_finished_at: at,
    });
    await createChatHistoryAccess(ctx, chatId, row.user_id);
    // Models expect a conversation to open with a user turn, so the chat
    // starts with the request this schedule stands for.
    const intro = `Scheduled report: ${report.name}`;
    await ctx.db.insert("messages", {
      id: crypto.randomUUID(),
      chat_id: chatId,
      user_id: row.user_id,
      role: "user",
      parts: [{ type: "text", text: intro }],
      content: intro,
      update_time: at,
    });
  }
  const text = formatReportMessage(report);
  await ctx.db.insert("messages", {
    id: crypto.randomUUID(),
    chat_id: chatId,
    user_id: row.user_id,
    role: "assistant",
    parts: [{ type: "text", text }],
    content: text,
    update_time: at,
  });
  return chatId;
}

/**
 * A retest reminder's run. Posts the prepared retest request into the
 * finding's source chat and marks that chat as having news. It starts no
 * Agent work, so nothing reaches the target until the user sends the request.
 */
async function postRetestReminder(
  ctx: MutationCtx,
  row: Doc<"finding_report_schedules">,
  run: {
    at: number;
    now: number;
    /** The due time of a dispatcher tick; absent for a manual run. */
    dueAt?: number;
    status: "completed" | "skipped" | "failed";
  },
): Promise<{ at: number; posted: boolean } | null> {
  const source =
    run.status === "completed"
      ? await authorizeFinding(ctx, row.user_id, row.finding_id!)
      : null;
  if (
    source &&
    (source.chat.active_stream_id !== undefined ||
      source.chat.active_trigger_run_id !== undefined)
  ) {
    // A message posted into a running task would land inside its response.
    if (run.dueAt === undefined)
      throw new ConvexError("Wait for this task's current run to finish.");
    await ctx.db.patch(row._id, { next_at: run.now + DUE_RETRY_DELAY_MS });
    return null;
  }
  if (source) {
    const message = retestReminderMessage(source.finding);
    await ctx.db.insert("messages", {
      id: crypto.randomUUID(),
      chat_id: source.chat.id,
      user_id: row.user_id,
      role: "assistant",
      parts: message.parts,
      content: message.text,
      update_time: run.at,
    });
    await ctx.db.patch(source.chat._id, {
      update_time: run.at,
      last_run_finished_at: run.at,
    });
  }
  // A reminder whose finding or task is gone has nothing left to post, so
  // it pauses however it ran. Otherwise a tick spends this occurrence, posted
  // or not: a one-time reminder pauses and a weekly one moves to next week.
  // A manual run leaves the schedule's time alone.
  const gone = run.status === "completed" && !source;
  let next = row.next_at;
  if (gone) next = null;
  else if (run.dueAt !== undefined) {
    try {
      next = nextRunAfterTick(row.timing, run.dueAt, run.now);
    } catch {
      next = null;
    }
  }
  await ctx.db.patch(row._id, {
    ...(gone || run.dueAt !== undefined
      ? { next_at: next, state: next === null ? "paused" : "active" }
      : {}),
    ...(source && { chat_id: source.chat.id, posted_at: run.at }),
    runs: [
      {
        at: run.at,
        entries: [],
        clipped: false,
        status: gone ? "skipped" : run.status,
      },
      ...row.runs.slice(0, REPORT_HISTORY_LIMIT - 1),
    ],
  });
  return { at: run.at, posted: source !== null };
}

/**
 * An Agent task's run. Records the occurrence and picks the chat; the caller
 * then starts the Agent run there (see `scheduledAgentRun`), which settles
 * the entry as skipped or failed if the run cannot start. A chat that already
 * has a run waits, as a sent message would.
 */
async function startAgentRun(
  ctx: MutationCtx,
  row: Doc<"finding_report_schedules">,
  run: {
    at: number;
    now: number;
    /** The due time of a dispatcher tick; absent for a manual run. */
    dueAt?: number;
    status: "completed" | "skipped" | "failed";
  },
): Promise<{ at: number; agentChatId: string | null } | null> {
  let chatId: string | null = null;
  if (run.status === "completed") {
    const existing = row.chat_id
      ? await ctx.db
          .query("chats")
          .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id!))
          .first()
      : null;
    const chat =
      existing &&
      existing.user_id === row.user_id &&
      existing.deletion_started_at === undefined
        ? existing
        : null;
    if (
      chat &&
      (chat.active_stream_id !== undefined ||
        chat.active_trigger_run_id !== undefined)
    ) {
      if (run.dueAt === undefined)
        throw new ConvexError("Wait for this task's current run to finish.");
      await ctx.db.patch(row._id, { next_at: run.now + DUE_RETRY_DELAY_MS });
      return null;
    }
    // A schedule without a usable chat gets a new one; the run creates it.
    chatId = chat ? chat.id : crypto.randomUUID();
  }
  let next = row.next_at;
  if (run.dueAt !== undefined) {
    try {
      next = nextRunAfterTick(row.timing, run.dueAt, run.now);
    } catch {
      next = null;
    }
  }
  await ctx.db.patch(row._id, {
    ...(run.dueAt !== undefined
      ? { next_at: next, state: next === null ? "paused" : "active" }
      : {}),
    ...(chatId !== null && { chat_id: chatId }),
    runs: [
      { at: run.at, entries: [], clipped: false, status: run.status },
      ...row.runs.slice(0, REPORT_HISTORY_LIMIT - 1),
    ],
  });
  return { at: run.at, agentChatId: chatId };
}

/** What a recorded Agent task run sends, for the task that starts it. */
export const agentRunRequest = query({
  args: { ...ownerArgs, ...idField, at: v.number() },
  returns: v.union(
    v.null(),
    v.object({
      name: v.string(),
      prompt: v.string(),
      chatId: v.string(),
      organizationId: v.optional(v.string()),
      agentRun: v.optional(agentRunTemplate),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db.get(args.id);
    if (
      !row ||
      row.user_id !== args.userId ||
      row.state === "archived" ||
      row.prompt === undefined ||
      row.chat_id === undefined ||
      !row.runs.some((run) => run.at === args.at && run.status === "completed")
    )
      return null;
    return {
      name: row.name,
      prompt: row.prompt,
      chatId: row.chat_id,
      ...(row.organization_id !== undefined && {
        organizationId: row.organization_id,
      }),
      ...(row.agent_run && { agentRun: row.agent_run }),
    };
  },
});

/** Marks a recorded Agent task run that could not start. */
export const settleAgentRun = mutation({
  args: {
    ...ownerArgs,
    ...idField,
    at: v.number(),
    status: v.union(v.literal("skipped"), v.literal("failed")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db.get(args.id);
    if (!row || row.user_id !== args.userId) return null;
    if (!row.runs.some((run) => run.at === args.at)) return null;
    await ctx.db.patch(row._id, {
      runs: row.runs.map((run) =>
        run.at === args.at ? { ...run, status: args.status } : run,
      ),
    });
    return null;
  },
});

/**
 * Reports and retest reminders posted to the signed-in user's chats, for
 * in-app notifications. The request ID prefix tells the two apart.
 */
export const reportPosts = query({
  args: {},
  returns: v.array(v.object({ chatId: v.string(), requestId: v.string() })),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    if (await isUserDeletionFenced(ctx.db, identity.subject)) return [];
    if (await isUserBlockedFromChatHistory(ctx, identity.subject)) return [];
    const rows = await ctx.db
      .query("finding_report_schedules")
      .withIndex("by_user_and_state", (q) => q.eq("user_id", identity.subject))
      .take(MAX_SCHEDULES);
    return rows.flatMap((row) =>
      row.chat_id && row.posted_at !== undefined
        ? [
            {
              chatId: row.chat_id,
              requestId: `${row.finding_id === undefined ? SCHEDULE_REPORT_POST : SCHEDULE_RETEST_POST}:${row._id}:${row.posted_at}`,
            },
          ]
        : [],
    );
  },
});

export const generate = mutation({
  args: {
    ...ownerArgs,
    ...idField,
    tick: v.optional(
      v.object({
        dueAt: v.number(),
        revision: v.number(),
        access: v.union(
          v.literal("eligible"),
          v.literal("ineligible"),
          v.literal("unavailable"),
        ),
      }),
    ),
    /**
     * For a manual run of a retest reminder: the caller checked that the
     * reminder experiment is on for this user. Absent counts as off.
     */
    reminderAccess: v.optional(v.boolean()),
    /**
     * For a manual run of an Agent task: the caller checked that scheduled
     * Agent runs are on for this user. Absent counts as off.
     */
    agentAccess: v.optional(v.boolean()),
  },
  // A retest reminder also says whether it reached the chat, and an Agent
  // task which chat its run starts in (null when the run was skipped).
  returns: v.union(
    v.number(),
    v.null(),
    v.object({ at: v.number(), posted: v.boolean() }),
    v.object({ at: v.number(), agentChatId: v.union(v.string(), v.null()) }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    const tick = args.tick;
    const row = await ctx.db.get(args.id);
    if (!row || row.user_id !== args.userId) {
      if (tick) return null;
      throw new ConvexError("Schedule not found.");
    }
    if (row.state === "archived") return null;
    if (
      tick &&
      (row.state !== "active" ||
        row.next_at !== tick.dueAt ||
        row.revision !== tick.revision ||
        tick.dueAt > now)
    )
      return null;
    if (await isUserDeletionFenced(ctx.db, args.userId)) return null;
    const blocked = await isUserBlockedFromChatHistory(ctx, args.userId);
    if (!tick && blocked)
      throw new ConvexError("Schedules are unavailable for this account.");
    if (!tick && row.runs[0] && now - row.runs[0].at < 60_000) {
      throw new ConvexError(
        "Wait a minute before running this schedule again.",
      );
    }
    const at = Math.max(now, (row.runs[0]?.at ?? 0) + 1);
    const status =
      blocked ||
      tick?.access === "ineligible" ||
      // A reminder is never posted by hand while its experiment is off.
      (row.finding_id !== undefined && !tick && args.reminderAccess !== true) ||
      (row.prompt !== undefined && !tick && args.agentAccess !== true)
        ? "skipped"
        : tick?.access === "unavailable"
          ? "failed"
          : "completed";
    if (row.prompt !== undefined)
      return startAgentRun(ctx, row, {
        at,
        now,
        dueAt: tick?.dueAt,
        status,
      });
    if (row.finding_id !== undefined)
      return postRetestReminder(ctx, row, {
        at,
        now,
        dueAt: tick?.dueAt,
        status,
      });
    const findings =
      status !== "completed"
        ? []
        : await ctx.db
            .query("findings")
            .withIndex("by_user_and_created", (q) =>
              q.eq("user_id", args.userId),
            )
            .order("desc")
            .take(REPORT_FINDING_LIMIT + 1);
    const previous = row.runs.find((run) => run.status === "completed");
    const reported = findings.slice(0, REPORT_FINDING_LIMIT);
    const entries = groupReportEntries(
      reported.map(({ _id }) => _id),
      previous?.entries ?? [],
    );
    const clipped = findings.length > REPORT_FINDING_LIMIT;
    const newCount = entries.filter((entry) => !entry.repeated).length;
    const posted =
      status === "completed" &&
      shouldPostReport({ hasChat: row.chat_id !== undefined, newCount })
        ? await postReportToChat(ctx, row, at, {
            name: row.name,
            clipped,
            entries: entries.map(({ findingId, repeated }) => {
              const finding = reported.find(({ _id }) => _id === findingId)!;
              return {
                title: finding.title,
                findingId: finding.finding_id,
                chatId: finding.chat_id,
                messageId: finding.message_id,
                repeated,
              };
            }),
          })
        : null;
    let next = row.next_at;
    if (tick) {
      // A timing whose next run cannot be found pauses; throwing here would
      // roll back the tick and leave the schedule due forever.
      try {
        next = nextRunAfterTick(row.timing, tick.dueAt, now);
      } catch {
        next = null;
      }
    }
    await ctx.db.patch(row._id, {
      ...(tick
        ? { next_at: next, state: next === null ? "paused" : "active" }
        : {}),
      ...(posted && { chat_id: posted, posted_at: at }),
      runs: [
        {
          at,
          entries,
          clipped,
          status,
        },
        ...row.runs.slice(0, REPORT_HISTORY_LIMIT - 1),
      ],
    });
    return at;
  },
});

/** Delay before the dispatcher retries a tick whose generation threw. */
export const DUE_RETRY_DELAY_MS = 15 * 60_000;

/**
 * Moves a failing tick out of the due window so one schedule that keeps
 * throwing cannot hold a slot in every dispatcher batch.
 */
export const deferDue = mutation({
  args: {
    serviceKey: v.string(),
    ...idField,
    dueAt: v.number(),
    revision: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db.get(args.id);
    if (
      !row ||
      row.state !== "active" ||
      row.next_at !== args.dueAt ||
      row.revision !== args.revision
    )
      return null;
    await ctx.db.patch(row._id, {
      next_at: Math.max(Date.now(), args.dueAt) + DUE_RETRY_DELAY_MS,
    });
    return null;
  },
});
