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
