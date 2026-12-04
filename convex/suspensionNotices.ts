import { v } from "convex/values";
import { internalMutation } from "./lib/serviceFunctions";
import { internal } from "./_generated/api";
import { isSuspensionNoticeCategory } from "../lib/suspension-notice-mail";

const MAX_ATTEMPTS = 4;
// Longer than the send timeout plus the WorkOS lookup.
const SEND_LEASE_MS = 120_000;

export const claim = internalMutation({
  args: { suspensionId: v.id("user_suspensions") },
  returns: v.union(
    v.null(),
    v.object({ userId: v.string(), reason: v.string(), attempt: v.number() }),
  ),
  handler: async (ctx, { suspensionId }) => {
    const row = await ctx.db.get(suspensionId);
    if (!row || row.notice_status !== "pending") return null;
    const now = Date.now();
    // Support may lift the ban while a retry waits.
    if (row.status !== "active" || !isSuspensionNoticeCategory(row.category)) {
      await ctx.db.patch(suspensionId, {
        notice_status: "canceled",
        notice_updated_at: now,
      });
      return null;
    }
    // One email per account and reason: several fraud disputes on one
    // account each create a ban row. A pending sibling does not count, so a
    // sibling later canceled by a lifted ban never leaves the account unnotified.
    const siblings = (
      await ctx.db
        .query("user_suspensions")
        .withIndex("by_user_status_category_source_created", (q) =>
          q
            .eq("user_id", row.user_id)
            .eq("status", "active")
            .eq("category", row.category),
        )
        .collect()
    ).filter((other) => other._id !== row._id);
    if (
      siblings.some(
        (other) =>
          other.notice_status === "sent" || other.notice_status === "uncertain",
      )
    ) {
      await ctx.db.patch(suspensionId, {
        notice_status: "canceled",
        notice_error: "account_already_notified",
        notice_updated_at: now,
      });
      return null;
    }
    // The sibling's send may still fail. Check again once its lease is over.
    if (siblings.some((other) => other.notice_status === "sending")) {
      await ctx.scheduler.runAfter(
        SEND_LEASE_MS,
        internal.suspensionNoticeActions.deliver,
        { suspensionId },
      );
      return null;
    }
    const attempt = (row.notice_attempts ?? 0) + 1;
    await ctx.db.patch(suspensionId, {
      notice_status: "sending",
      notice_attempts: attempt,
      notice_updated_at: now,
    });
    // An interrupted action may already have sent the email. Never resend it.
    await ctx.scheduler.runAfter(
      SEND_LEASE_MS,
      internal.suspensionNotices.expireClaim,
      { suspensionId, attempt },
    );
    return {
      userId: row.user_id,
      reason: `${row.category}:${row.source_id}`,
      attempt,
    };
  },
});

export const finish = internalMutation({
  args: {
    suspensionId: v.id("user_suspensions"),
    attempt: v.number(),
    status: v.union(
      v.literal("sent"),
      v.literal("retry"),
      v.literal("failed"),
      v.literal("uncertain"),
    ),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { suspensionId, attempt, status, error }) => {
    const row = await ctx.db.get(suspensionId);
    if (
      !row ||
      row.notice_status !== "sending" ||
      row.notice_attempts !== attempt
    )
      return null;
    const retry = status === "retry" && attempt < MAX_ATTEMPTS;
    await ctx.db.patch(suspensionId, {
      notice_status: retry ? "pending" : status === "retry" ? "failed" : status,
      notice_error: error,
      notice_updated_at: Date.now(),
    });
    if (retry)
      await ctx.scheduler.runAfter(
        60_000 * 4 ** (attempt - 1),
        internal.suspensionNoticeActions.deliver,
        { suspensionId },
      );
    return null;
  },
});

// Cloudflare refuses unverified recipients on the Workers Free plan. That
// refusal guarantees nothing was sent, so the notice can safely be resent.
const PLAN_REFUSED = "http_403:10208";

/**
 * Operator recovery after a sending-plan upgrade: requeue notices that
 * Cloudflare refused under the old plan, for bans that are still active.
 * Run with `dryRun: true` first to see the count.
 */
export const requeuePlanRefused = internalMutation({
  args: { dryRun: v.boolean() },
  returns: v.object({ matched: v.number(), requeued: v.number() }),
  handler: async (ctx, { dryRun }) => {
    let matched = 0;
    // No notice index: the table is small and this runs by hand.
    for await (const row of ctx.db.query("user_suspensions")) {
      if (
        row.status !== "active" ||
        row.notice_status !== "failed" ||
        row.notice_error !== PLAN_REFUSED ||
        !isSuspensionNoticeCategory(row.category)
      )
        continue;
      matched++;
      if (dryRun) continue;
      // Keep the attempt count: resetting it could let a stale lease timer
      // from the refused attempt match the new claim.
      await ctx.db.patch(row._id, {
        notice_status: "pending",
        notice_error: undefined,
        notice_updated_at: Date.now(),
      });
      await ctx.scheduler.runAfter(
        0,
        internal.suspensionNoticeActions.deliver,
        { suspensionId: row._id },
      );
    }
    return { matched, requeued: dryRun ? 0 : matched };
  },
});

export const expireClaim = internalMutation({
  args: { suspensionId: v.id("user_suspensions"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { suspensionId, attempt }) => {
    const row = await ctx.db.get(suspensionId);
    if (row?.notice_status === "sending" && row.notice_attempts === attempt)
      await ctx.db.patch(suspensionId, {
        notice_status: "uncertain",
        notice_error: "lease_expired",
        notice_updated_at: Date.now(),
      });
    return null;
  },
});
