import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import {
  assertUserCanAccessChatHistory,
  isUserBlockedFromChatHistory,
} from "./lib/suspensionGuards";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { reportStatus, reportTiming } from "./findingReportValidators";
import {
  MAX_SCHEDULES,
  nextScheduledTime,
  sameScheduleTiming,
  validateSchedule,
} from "../lib/schedules/recurrence";
import {
  groupReportEntries,
  REPORT_FINDING_LIMIT,
  REPORT_HISTORY_LIMIT,
} from "../lib/schedules/report-history";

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
    const keepTiming = existing && sameScheduleTiming(existing.timing, timing);
    const next = nextScheduledTime(timing, now);
    if (!keepTiming && next === null)
      throw new ConvexError("Choose a future date and time.");
    const changes = {
      name,
      timing,
      ...(args.organizationId ? { organization_id: args.organizationId } : {}),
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
    if (rows.length === MAX_SCHEDULES) {
      throw new ConvexError(
        "Delete an archived schedule to make room for a new one.",
      );
    }
    return ctx.db.insert("finding_report_schedules", {
      ...changes,
      user_id: args.userId,
      state: "active",
      next_at: next,
      revision: 0,
      runs: [],
    });
  },
});

export const setState = mutation({
  args: { ...ownerArgs, ...idField, state: scheduleState },
  returns: v.null(),
  handler: async (ctx, args) => {
    await requireOwnerAccess(ctx, args);
    const row = await getOwnedSchedule(ctx, args.userId, args.id);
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
            },
          ],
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
  },
  returns: v.union(v.number(), v.null()),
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
      blocked || tick?.access === "ineligible"
        ? "skipped"
        : tick?.access === "unavailable"
          ? "failed"
          : "completed";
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
    const entries = groupReportEntries(
      findings.slice(0, REPORT_FINDING_LIMIT).map(({ _id }) => _id),
      previous?.entries ?? [],
    );
    let next = row.next_at;
    if (tick) {
      // A timing whose next run cannot be found pauses; throwing here would
      // roll back the tick and leave the schedule due forever.
      try {
        next = nextScheduledTime(row.timing, now);
      } catch {
        next = null;
      }
    }
    await ctx.db.patch(row._id, {
      ...(tick
        ? { next_at: next, state: next === null ? "paused" : "active" }
        : {}),
      runs: [
        {
          at,
          entries,
          clipped: findings.length > REPORT_FINDING_LIMIT,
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
