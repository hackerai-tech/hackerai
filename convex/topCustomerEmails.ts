import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  accountBlocker,
  isAccountBeingDeleted,
  lifecycleEmailBlocker,
  randomUnsubscribeToken,
} from "./lib/lifecycleEmail";
import {
  internalMutation,
  internalQuery,
  mutation,
  type QueryCtx,
} from "./lib/serviceFunctions";
import { convexLogger } from "./lib/logger";
import { addPersonalCredits } from "./lib/personalCredits";
import { validateServiceKey } from "./lib/utils";
import { noticeReplyTo, notifyMailConfigured } from "../lib/notify-mail";
import { REPLY_CREDIT_DOLLARS } from "../lib/top-customer-mail";

/**
 * A personal email that asks a top customer what happened after a renewal
 * payment fails or they cancel. The subscription webhook queues it. Delivery
 * rechecks Stripe and the rollout flag, and each customer gets at most one in
 * 90 days across both reasons.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Payment: leave room for the first retry. Cancellation: leave room to undo.
export const TOP_CUSTOMER_EMAIL_DELAY_MS = {
  payment_failed: 24 * HOUR_MS,
  canceled: 3 * HOUR_MS,
} as const;

const PROFIT_WINDOW_DAYS = 90;
export const TOP_CUSTOMER_MIN_PROFIT_DOLLARS = 150;
const COOLDOWN_MS = 90 * DAY_MS;
const MAX_DELIVERY_DELAY_MS = DAY_MS;
const MAX_ATTEMPTS = 4;
// Longer than the Stripe, WorkOS and send timeouts together.
const SEND_LEASE_MS = 120_000;

const kindValidator = v.union(
  v.literal("payment_failed"),
  v.literal("canceled"),
);
const tierValidator = v.union(
  v.literal("pro"),
  v.literal("pro-plus"),
  v.literal("ultra"),
);

type Db = Pick<QueryCtx, "db">;

/** What this customer paid us minus what they cost us, in the last 90 days. */
async function recentProfitDollars(ctx: Db, userId: string, now: number) {
  const since = new Date(now - PROFIT_WINDOW_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const days = await ctx.db
    .query("unit_economics_daily")
    .withIndex("by_entity_day", (q) =>
      q.eq("entity_type", "user").eq("entity_id", userId).gte("day", since),
    )
    .collect();
  return days.reduce((sum, day) => sum + day.gross_profit_dollars, 0);
}

/** Why this customer must not get this email right now, if so. */
async function emailBlocker(
  ctx: Db,
  row: Doc<"top_customer_emails">,
  now: number,
): Promise<string | null> {
  const lifecycleBlocker = await lifecycleEmailBlocker(ctx, row.user_id);
  if (lifecycleBlocker) return lifecycleBlocker;

  // An email that may have been sent counts, so nobody is asked twice. It is
  // timed from the send, which can be a day or two after it was queued.
  const emails = await ctx.db
    .query("top_customer_emails")
    .withIndex("by_user_and_created", (q) => q.eq("user_id", row.user_id))
    .collect();
  if (
    emails.some(
      (other) =>
        other._id !== row._id &&
        ["sending", "sent", "uncertain"].includes(other.status) &&
        other.updated_at >= now - COOLDOWN_MS,
    )
  )
    return "recently_emailed";

  if (row.kind === "canceled") {
    // Undoing, pausing or switching plans removes the current cancellation.
    const current = await ctx.db
      .query("current_cancellation_reasons")
      .withIndex("by_stripe_subscription_id", (q) =>
        q.eq("stripe_subscription_id", row.stripe_subscription_id),
      )
      .first();
    if (current?.cancellation_reason_id !== row.source_id)
      return "cancellation_changed";
  }
  return null;
}

export const enqueue = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    kind: kindValidator,
    sourceId: v.string(),
    tier: tierValidator,
    customerId: v.string(),
    subscriptionId: v.string(),
    occurredAt: v.number(),
    appUrl: v.string(),
  },
  returns: v.object({ queued: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // The email asks for a reply, so it needs an inbox that receives one.
    if (!notifyMailConfigured() || !noticeReplyTo())
      return { queued: false, reason: "not_configured" };
    // A delayed webhook must not recreate rows for a deleted account.
    if (await isAccountBeingDeleted(ctx, args.userId))
      return { queued: false, reason: "account_deleted" };
    const existing = await ctx.db
      .query("top_customer_emails")
      .withIndex("by_source", (q) => q.eq("source_id", args.sourceId))
      .first();
    if (existing) return { queued: false, reason: "duplicate" };

    const now = Date.now();
    const profit = await recentProfitDollars(ctx, args.userId, now);
    if (profit < TOP_CUSTOMER_MIN_PROFIT_DOLLARS)
      return { queued: false, reason: "not_top_customer" };

    const sendAt = Math.max(
      now,
      Math.min(args.occurredAt, now) + TOP_CUSTOMER_EMAIL_DELAY_MS[args.kind],
    );
    const emailId = await ctx.db.insert("top_customer_emails", {
      user_id: args.userId,
      kind: args.kind,
      source_id: args.sourceId,
      tier: args.tier,
      stripe_customer_id: args.customerId,
      stripe_subscription_id: args.subscriptionId,
      app_url: args.appUrl,
      unsubscribe_token: randomUnsubscribeToken(),
      status: "pending",
      attempts: 0,
      send_at: sendAt,
      created_at: now,
      updated_at: now,
    });
    await ctx.scheduler.runAfter(
      sendAt - now,
      internal.topCustomerEmailActions.deliver,
      { emailId },
    );
    return { queued: true };
  },
});

export const claim = internalMutation({
  args: { emailId: v.id("top_customer_emails") },
  returns: v.union(
    v.null(),
    v.object({
      userId: v.string(),
      kind: kindValidator,
      sourceId: v.string(),
      tier: tierValidator,
      customerId: v.string(),
      subscriptionId: v.string(),
      appUrl: v.string(),
      unsubscribeToken: v.string(),
      attempt: v.number(),
    }),
  ),
  handler: async (ctx, { emailId }) => {
    const row = await ctx.db.get(emailId);
    if (!row || row.status !== "pending") return null;
    const now = Date.now();
    const blocker =
      now > row.send_at + MAX_DELIVERY_DELAY_MS
        ? "stale"
        : await emailBlocker(ctx, row, now);
    if (blocker) {
      await ctx.db.patch(emailId, {
        status: "canceled",
        error: blocker,
        updated_at: now,
      });
      return null;
    }
    const attempt = row.attempts + 1;
    await ctx.db.patch(emailId, {
      status: "sending",
      attempts: attempt,
      updated_at: now,
    });
    // An interrupted action may already have sent the email. Never resend it.
    await ctx.scheduler.runAfter(
      SEND_LEASE_MS,
      internal.topCustomerEmails.expireClaim,
      { emailId, attempt },
    );
    return {
      userId: row.user_id,
      kind: row.kind,
      sourceId: row.source_id,
      tier: row.tier,
      customerId: row.stripe_customer_id,
      subscriptionId: row.stripe_subscription_id,
      appUrl: row.app_url,
      unsubscribeToken: row.unsubscribe_token,
      attempt,
    };
  },
});

/** Rechecked right before the send, after the Stripe and WorkOS lookups. */
export const sendBlocker = internalQuery({
  args: { emailId: v.id("top_customer_emails") },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { emailId }) => {
    const row = await ctx.db.get(emailId);
    return row ? emailBlocker(ctx, row, Date.now()) : "account_deleted";
  },
});

export const finish = internalMutation({
  args: {
    emailId: v.id("top_customer_emails"),
    attempt: v.number(),
    status: v.union(
      v.literal("sent"),
      v.literal("retry"),
      v.literal("failed"),
      v.literal("uncertain"),
      v.literal("canceled"),
    ),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { emailId, attempt, status, error }) => {
    const row = await ctx.db.get(emailId);
    if (!row || row.status !== "sending" || row.attempts !== attempt)
      return null;
    // Lets the renewal's next failed attempt queue it again after a ramp.
    if (status === "canceled" && error === "flag_off") {
      await ctx.db.delete(emailId);
      return null;
    }
    const now = Date.now();
    const retry = status === "retry" && attempt < MAX_ATTEMPTS;
    await ctx.db.patch(emailId, {
      status: retry ? "pending" : status === "retry" ? "failed" : status,
      error,
      updated_at: now,
      ...(status === "sent" ? { sent_at: now } : {}),
    });
    if (retry)
      await ctx.scheduler.runAfter(
        60_000 * 4 ** (attempt - 1),
        internal.topCustomerEmailActions.deliver,
        { emailId },
      );
    return null;
  },
});

export const expireClaim = internalMutation({
  args: { emailId: v.id("top_customer_emails"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { emailId, attempt }) => {
    const row = await ctx.db.get(emailId);
    if (row?.status === "sending" && row.attempts === attempt)
      await ctx.db.patch(emailId, {
        status: "uncertain",
        error: "lease_expired",
        updated_at: Date.now(),
      });
    return null;
  },
});

/**
 * Adds the Extra Usage that the cancellation email promises for a reply. An
 * operator runs it after reading the reply. Each email is credited once, and
 * the gift is not recorded as revenue.
 */
export const grantReplyCredit = internalMutation({
  args: { userId: v.string() },
  returns: v.object({
    granted: v.boolean(),
    reason: v.optional(v.string()),
    newBalanceDollars: v.optional(v.number()),
  }),
  handler: async (ctx, { userId }) => {
    const emails = await ctx.db
      .query("top_customer_emails")
      .withIndex("by_user_and_created", (q) => q.eq("user_id", userId))
      .order("desc")
      .collect();
    // A reply proves that an email with an uncertain delivery arrived.
    const email = emails.find(
      ({ kind, status }) =>
        kind === "canceled" && (status === "sent" || status === "uncertain"),
    );
    if (!email) return { granted: false, reason: "no_credit_promised" };
    if (email.reply_credited_at !== undefined)
      return { granted: false, reason: "already_credited" };
    // Unsubscribing from these emails does not cancel the promise.
    const blocker = await accountBlocker(ctx, userId);
    if (blocker) return { granted: false, reason: blocker };

    const now = Date.now();
    const newBalanceDollars = await addPersonalCredits(
      ctx,
      userId,
      REPLY_CREDIT_DOLLARS,
      now,
      { activateForPaidUse: true },
    );
    await ctx.db.patch(email._id, { reply_credited_at: now });
    convexLogger.info("top_customer_reply_credited", {
      user_id: userId,
      amount_dollars: REPLY_CREDIT_DOLLARS,
    });
    return { granted: true, newBalanceDollars };
  },
});
