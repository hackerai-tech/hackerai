import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  isAccountBeingDeleted,
  lifecycleEmailBlocker,
  lifecycleEmailBlockerValidator,
  randomUnsubscribeToken,
} from "./lib/lifecycleEmail";
import {
  internalMutation,
  internalQuery,
  mutation,
} from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { notifyMailConfigured } from "../lib/notify-mail";

/**
 * One email per failed monthly Ultra renewal that offers Pro+ as a way out.
 * The subscription webhook queues it on every failed attempt; the first one
 * that is accepted schedules the email and the rest are duplicates. The
 * delivery action rechecks Stripe and the rollout flag.
 */

// Most renewals that recover do so in the first days, at the Ultra price.
export const RENEWAL_SWITCH_EMAIL_DELAY_MS = 72 * 60 * 60 * 1000;
const MAX_DELIVERY_DELAY_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 4;
// Longer than the Stripe, WorkOS and send timeouts together.
const SEND_LEASE_MS = 120_000;
/** Canceled before anything was sent; a later failed attempt may queue again. */
const FLAG_OFF = "flag_off";

export const enqueue = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    customerId: v.string(),
    subscriptionId: v.string(),
    invoiceId: v.string(),
    firstFailedAt: v.number(),
    appUrl: v.string(),
  },
  returns: v.object({ queued: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (!notifyMailConfigured())
      return { queued: false, reason: "not_configured" };
    // A delayed webhook must not recreate rows for a deleted account.
    if (await isAccountBeingDeleted(ctx, args.userId))
      return { queued: false, reason: "account_deleted" };

    const now = Date.now();
    const sendAt = Math.max(
      now,
      Math.min(args.firstFailedAt, now) + RENEWAL_SWITCH_EMAIL_DELAY_MS,
    );
    const existing = await ctx.db
      .query("renewal_switch_emails")
      .withIndex("by_invoice", (q) => q.eq("stripe_invoice_id", args.invoiceId))
      .first();
    if (
      existing &&
      (existing.status !== "canceled" || existing.error !== FLAG_OFF)
    )
      return { queued: false, reason: "duplicate_invoice" };

    const queued = {
      status: "pending" as const,
      attempts: 0,
      error: undefined,
      send_at: sendAt,
      updated_at: now,
    };
    let emailId = existing?._id;
    if (emailId) await ctx.db.patch(emailId, queued);
    else
      emailId = await ctx.db.insert("renewal_switch_emails", {
        ...queued,
        user_id: args.userId,
        stripe_customer_id: args.customerId,
        stripe_subscription_id: args.subscriptionId,
        stripe_invoice_id: args.invoiceId,
        app_url: args.appUrl,
        unsubscribe_token: randomUnsubscribeToken(),
        created_at: now,
      });
    await ctx.scheduler.runAfter(
      sendAt - now,
      internal.renewalSwitchEmailActions.deliver,
      { emailId },
    );
    return { queued: true };
  },
});

export const claim = internalMutation({
  args: { emailId: v.id("renewal_switch_emails") },
  returns: v.union(
    v.null(),
    v.object({
      userId: v.string(),
      customerId: v.string(),
      subscriptionId: v.string(),
      invoiceId: v.string(),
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
        : await lifecycleEmailBlocker(ctx, row.user_id);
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
      internal.renewalSwitchEmails.expireClaim,
      { emailId, attempt },
    );
    return {
      userId: row.user_id,
      customerId: row.stripe_customer_id,
      subscriptionId: row.stripe_subscription_id,
      invoiceId: row.stripe_invoice_id,
      appUrl: row.app_url,
      unsubscribeToken: row.unsubscribe_token,
      attempt,
    };
  },
});

/** Rechecked right before the send, after the Stripe and WorkOS lookups. */
export const sendBlocker = internalQuery({
  args: { userId: v.string() },
  returns: v.union(v.null(), lifecycleEmailBlockerValidator),
  handler: (ctx, { userId }) => lifecycleEmailBlocker(ctx, userId),
});

export const finish = internalMutation({
  args: {
    emailId: v.id("renewal_switch_emails"),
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
        internal.renewalSwitchEmailActions.deliver,
        { emailId },
      );
    return null;
  },
});

export const expireClaim = internalMutation({
  args: { emailId: v.id("renewal_switch_emails"), attempt: v.number() },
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
