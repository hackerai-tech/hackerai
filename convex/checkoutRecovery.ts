import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import {
  internalMutation,
  internalQuery,
  mutation,
} from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { notifyMailConfigured } from "../lib/notify-mail";

/**
 * Abandoned-checkout reminders. The subscription webhook queues one row per
 * expired, unpaid subscription Checkout Session. Delivery is at most one
 * reminder per user per window. A lifecycle unsubscribe or a recorded
 * promotions decline on any checkout blocks reminders for that account.
 * The delivery action also checks Stripe for an existing subscription.
 */

export const CHECKOUT_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 4;
// Longer than the Stripe, WorkOS and send timeouts together.
const SEND_LEASE_MS = 120_000;

// Retries normally finish within about 21 minutes. A reminder still unsent
// after a day is stale and is canceled at claim, so every delivery (and any
// lease expiry) lands within a day and a few minutes of enqueue, and the
// lookback below sees every row that can still hold the window.
const MAX_DELIVERY_DELAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_LOOKBACK_MS =
  CHECKOUT_RECOVERY_WINDOW_MS + 2 * MAX_DELIVERY_DELAY_MS;

/** True while this row blocks another reminder to the same user. */
function holdsWindow(row: Doc<"checkout_recovery_emails">, now: number) {
  const since = now - CHECKOUT_RECOVERY_WINDOW_MS;
  switch (row.status) {
    case "pending":
    case "sending":
      return true;
    case "sent":
      return (row.sent_at ?? row.updated_at) >= since;
    case "uncertain":
      return row.updated_at >= since;
    default:
      return false;
  }
}

const optOutValidator = v.union(
  v.literal("unsubscribed"),
  v.literal("consent_declined"),
);

/**
 * A decline outlives the reminder cooldown. A later checkout with opt_in
 * or no recorded preference does not reset it.
 */
async function reminderOptOut(
  ctx: Pick<QueryCtx, "db">,
  userId: string,
): Promise<Infer<typeof optOutValidator> | undefined> {
  const unsubscribed = await ctx.db
    .query("email_opt_outs")
    .withIndex("by_user_and_kind", (q) =>
      q.eq("user_id", userId).eq("kind", "lifecycle"),
    )
    .first();
  if (unsubscribed) return "unsubscribed";
  const declined = await ctx.db
    .query("checkout_recovery_emails")
    .withIndex("by_user_and_promotions_consent", (q) =>
      q.eq("user_id", userId).eq("promotions_consent", "opt_out"),
    )
    .first();
  return declined ? "consent_declined" : undefined;
}

// Any active suspension, including a billing hold, blocks upgrade reminders.
async function isSuspended(ctx: Pick<QueryCtx, "db">, userId: string) {
  return (
    (await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_and_status", (q) =>
        q.eq("user_id", userId).eq("status", "active"),
      )
      .first()) !== null
  );
}

async function isBeingDeleted(ctx: Pick<QueryCtx, "db">, userId: string) {
  return (
    (await ctx.db
      .query("user_deletion_fences")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .first()) !== null
  );
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export const enqueue = mutation({
  args: {
    serviceKey: v.string(),
    sessionId: v.string(),
    userId: v.string(),
    customerId: v.string(),
    requestedPlan: v.string(),
    appUrl: v.string(),
    promotionsConsent: v.optional(
      v.union(v.literal("opt_in"), v.literal("opt_out")),
    ),
  },
  returns: v.object({ queued: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const declined = args.promotionsConsent === "opt_out";
    // Record a decline even without mail, so it applies once mail is set up.
    if (!declined && !notifyMailConfigured())
      return { queued: false, reason: "not_configured" };
    // A delayed webhook must not recreate rows for a deleted account.
    if (await isBeingDeleted(ctx, args.userId))
      return { queued: false, reason: "account_deleted" };

    const existing = await ctx.db
      .query("checkout_recovery_emails")
      .withIndex("by_session", (q) =>
        q.eq("stripe_checkout_session_id", args.sessionId),
      )
      .first();
    if (existing) return { queued: false, reason: "duplicate_session" };

    const now = Date.now();
    let skipReason: string | undefined = declined
      ? "consent_declined"
      : await reminderOptOut(ctx, args.userId);
    if (!skipReason) {
      const recent = await ctx.db
        .query("checkout_recovery_emails")
        .withIndex("by_user_and_created", (q) =>
          q
            .eq("user_id", args.userId)
            .gte("created_at", now - WINDOW_LOOKBACK_MS),
        )
        .collect();
      if (recent.some((row) => holdsWindow(row, now)))
        skipReason = "recently_reminded";
    }

    const id = await ctx.db.insert("checkout_recovery_emails", {
      user_id: args.userId,
      stripe_checkout_session_id: args.sessionId,
      stripe_customer_id: args.customerId,
      requested_plan: args.requestedPlan,
      app_url: args.appUrl,
      unsubscribe_token: randomToken(),
      promotions_consent: args.promotionsConsent,
      status: skipReason ? "canceled" : "pending",
      attempts: 0,
      error: skipReason,
      created_at: now,
      updated_at: now,
    });
    if (skipReason) return { queued: false, reason: skipReason };

    await ctx.scheduler.runAfter(0, internal.checkoutRecoveryActions.deliver, {
      recoveryId: id,
    });
    return { queued: true };
  },
});

export const claim = internalMutation({
  args: { recoveryId: v.id("checkout_recovery_emails") },
  returns: v.union(
    v.null(),
    v.object({
      userId: v.string(),
      customerId: v.string(),
      sessionId: v.string(),
      requestedPlan: v.string(),
      appUrl: v.string(),
      unsubscribeToken: v.string(),
      attempt: v.number(),
      variant: v.optional(v.union(v.literal("control"), v.literal("test"))),
    }),
  ),
  handler: async (ctx, { recoveryId }) => {
    const row = await ctx.db.get(recoveryId);
    if (!row || row.status !== "pending") return null;
    const cancel = async (error: string) => {
      await ctx.db.patch(recoveryId, {
        status: "canceled",
        error,
        updated_at: Date.now(),
      });
      return null;
    };
    if (Date.now() - row.created_at > MAX_DELIVERY_DELAY_MS)
      return cancel("stale");
    // The user may unsubscribe, decline promotions on another checkout, be
    // suspended or start account deletion while a retry waits.
    const optOut = await reminderOptOut(ctx, row.user_id);
    if (optOut) return cancel(optOut);
    if (await isSuspended(ctx, row.user_id)) return cancel("account_suspended");
    if (await isBeingDeleted(ctx, row.user_id))
      return cancel("account_deleted");

    const attempt = row.attempts + 1;
    await ctx.db.patch(recoveryId, {
      status: "sending",
      attempts: attempt,
      updated_at: Date.now(),
    });
    // An interrupted action may already have sent the email. Never resend it.
    await ctx.scheduler.runAfter(
      SEND_LEASE_MS,
      internal.checkoutRecovery.expireClaim,
      { recoveryId, attempt },
    );
    return {
      userId: row.user_id,
      customerId: row.stripe_customer_id,
      sessionId: row.stripe_checkout_session_id,
      requestedPlan: row.requested_plan,
      appUrl: row.app_url,
      unsubscribeToken: row.unsubscribe_token,
      attempt,
      variant: row.variant,
    };
  },
});

/**
 * Rechecked right before the send, after the Stripe and WorkOS lookups, so an
 * unsubscribe, decline or suspension during those calls still stops this
 * reminder.
 */
export const sendBlocker = internalQuery({
  args: { userId: v.string() },
  returns: v.union(
    v.null(),
    optOutValidator,
    v.literal("account_suspended"),
    v.literal("account_deleted"),
  ),
  handler: async (ctx, { userId }) => {
    const optOut = await reminderOptOut(ctx, userId);
    if (optOut) return optOut;
    if (await isSuspended(ctx, userId)) return "account_suspended";
    if (await isBeingDeleted(ctx, userId)) return "account_deleted";
    return null;
  },
});

export const finish = internalMutation({
  args: {
    recoveryId: v.id("checkout_recovery_emails"),
    attempt: v.number(),
    status: v.union(
      v.literal("sent"),
      v.literal("retry"),
      v.literal("failed"),
      v.literal("uncertain"),
      v.literal("canceled"),
    ),
    error: v.optional(v.string()),
    variant: v.optional(v.union(v.literal("control"), v.literal("test"))),
  },
  returns: v.null(),
  handler: async (ctx, { recoveryId, attempt, status, error, variant }) => {
    const row = await ctx.db.get(recoveryId);
    if (!row || row.status !== "sending" || row.attempts !== attempt)
      return null;
    const retry = status === "retry" && attempt < MAX_ATTEMPTS;
    const now = Date.now();
    await ctx.db.patch(recoveryId, {
      status: retry ? "pending" : status === "retry" ? "failed" : status,
      error,
      updated_at: now,
      ...(variant ? { variant } : {}),
      ...(status === "sent" ? { sent_at: now } : {}),
    });
    if (retry)
      await ctx.scheduler.runAfter(
        60_000 * 4 ** (attempt - 1),
        internal.checkoutRecoveryActions.deliver,
        { recoveryId },
      );
    return null;
  },
});

export const expireClaim = internalMutation({
  args: { recoveryId: v.id("checkout_recovery_emails"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { recoveryId, attempt }) => {
    const row = await ctx.db.get(recoveryId);
    if (!row || row.status !== "sending" || row.attempts !== attempt)
      return null;
    await ctx.db.patch(recoveryId, {
      status: "uncertain",
      error: "lease_expired",
      updated_at: Date.now(),
    });
    return null;
  },
});

/** Called by the unsubscribe route with the token from the email link. */
export const unsubscribe = mutation({
  args: { serviceKey: v.string(), token: v.string() },
  returns: v.object({ unsubscribed: v.boolean() }),
  handler: async (ctx, { serviceKey, token }) => {
    validateServiceKey(serviceKey);
    if (!/^[0-9a-f]{64}$/.test(token)) return { unsubscribed: false };
    const row = await ctx.db
      .query("checkout_recovery_emails")
      .withIndex("by_unsubscribe_token", (q) =>
        q.eq("unsubscribe_token", token),
      )
      .first();
    if (!row) return { unsubscribed: false };
    const existing = await ctx.db
      .query("email_opt_outs")
      .withIndex("by_user_and_kind", (q) =>
        q.eq("user_id", row.user_id).eq("kind", "lifecycle"),
      )
      .first();
    if (!existing)
      await ctx.db.insert("email_opt_outs", {
        user_id: row.user_id,
        kind: "lifecycle",
        created_at: Date.now(),
      });
    return { unsubscribed: true };
  },
});
