import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  isAccountBeingDeleted,
  lifecycleEmailBlocker,
  lifecycleEmailBlockerValidator,
  lifecycleEmailOptOut,
  randomUnsubscribeToken,
} from "./lib/lifecycleEmail";
import {
  internalMutation,
  internalQuery,
  mutation,
} from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { notifyMailConfigured } from "../lib/notify-mail";

// Only a verification failure on an open checkout can queue mail. Expiry
// still cancels pending work and records account-wide promotions declines.
export const CHECKOUT_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// An early reminder goes out this long after the failure, or not at all once
// the deadline passes, including on a retry.
const EARLY_SEND_DELAY_MS = 7 * 60 * 1000;
const EARLY_SEND_DEADLINE_MS = 10 * 60 * 1000;
// Tolerated difference between Stripe's and Convex's clocks.
const EARLY_CLOCK_SKEW_MS = 60_000;
const MAX_ATTEMPTS = 4;
// Longer than the Stripe, WorkOS and send timeouts together.
const SEND_LEASE_MS = 120_000;

// Historical expiry reminders could send a day after enqueue. Include that
// delay and the send lease when looking up the last 30 days of deliveries.
const WINDOW_LOOKBACK_MS =
  CHECKOUT_RECOVERY_WINDOW_MS + 2 * 24 * 60 * 60 * 1000;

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
    // Failure time (epoch ms) and SHA-256 hex digest of the failed attempt.
    earlyAuth: v.optional(
      v.object({ failedAt: v.number(), attempt: v.string() }),
    ),
  },
  returns: v.object({ queued: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const declined = args.promotionsConsent === "opt_out";
    // A decline is always recorded as a decline, never as an early reminder.
    const earlyAuth = declined ? undefined : args.earlyAuth;
    const now = Date.now();
    if (earlyAuth) {
      if (args.promotionsConsent !== "opt_in")
        return { queued: false, reason: "early_consent_required" };
      if (
        !Number.isSafeInteger(earlyAuth.failedAt) ||
        earlyAuth.failedAt <= 0 ||
        !/^[0-9a-f]{64}$/.test(earlyAuth.attempt)
      )
        return { queued: false, reason: "early_invalid" };
      if (earlyAuth.failedAt > now + EARLY_CLOCK_SKEW_MS)
        return { queued: false, reason: "early_future" };
      if (now - earlyAuth.failedAt > EARLY_SEND_DELAY_MS)
        return { queued: false, reason: "early_stale" };
    }
    // Record a decline even without mail, so it applies once mail is set up.
    if (earlyAuth && !notifyMailConfigured())
      return { queued: false, reason: "not_configured" };
    // A delayed webhook must not recreate rows for a deleted account.
    if (await isAccountBeingDeleted(ctx, args.userId))
      return { queued: false, reason: "account_deleted" };

    const sessionRows = await ctx.db
      .query("checkout_recovery_emails")
      .withIndex("by_session", (q) =>
        q.eq("stripe_checkout_session_id", args.sessionId),
      )
      .collect();
    if (!earlyAuth) {
      // Preserve sent/uncertain history and old unsubscribe tokens. A decline
      // without a matching row must still be stored, even with mail disabled.
      for (const row of sessionRows) {
        if (declined && row.promotions_consent !== "opt_out")
          await ctx.db.patch(row._id, { promotions_consent: "opt_out" });
        if (row.status === "pending")
          await ctx.db.patch(row._id, {
            status: "canceled",
            error: declined ? "consent_declined" : "checkout_expired",
            updated_at: now,
          });
      }
      if (!declined) return { queued: false, reason: "checkout_expired" };
    }
    if (sessionRows.length > 0)
      return { queued: false, reason: "duplicate_session" };

    let skipReason: string | undefined = declined
      ? "consent_declined"
      : await lifecycleEmailOptOut(ctx, args.userId);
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
      unsubscribe_token: randomUnsubscribeToken(),
      promotions_consent: args.promotionsConsent,
      ...(earlyAuth
        ? {
            early_auth: {
              failed_at: earlyAuth.failedAt,
              payment_attempt_sha256: earlyAuth.attempt,
            },
          }
        : {}),
      status: skipReason ? "canceled" : "pending",
      attempts: 0,
      error: skipReason,
      created_at: now,
      updated_at: now,
    });
    if (!earlyAuth || skipReason) return { queued: false, reason: skipReason };

    await ctx.scheduler.runAfter(
      Math.max(0, earlyAuth.failedAt + EARLY_SEND_DELAY_MS - now),
      internal.checkoutRecoveryActions.deliver,
      { recoveryId: id },
    );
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
      early: v.object({ paymentAttemptSha256: v.string(), sendBy: v.number() }),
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
    // A scheduled action or retry from before retirement can still wake up.
    if (!row.early_auth) return cancel("checkout_expired");
    const sendBy = row.early_auth.failed_at + EARLY_SEND_DEADLINE_MS;
    if (Date.now() > sendBy) return cancel("stale");
    // The user may unsubscribe, decline promotions on another checkout, be
    // suspended or start account deletion while a retry waits.
    const blocker = await lifecycleEmailBlocker(ctx, row.user_id);
    if (blocker) return cancel(blocker);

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
      early: {
        paymentAttemptSha256: row.early_auth.payment_attempt_sha256,
        sendBy,
      },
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
  returns: v.union(v.null(), lifecycleEmailBlockerValidator),
  handler: (ctx, { userId }) => lifecycleEmailBlocker(ctx, userId),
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
    // Accept a final receipt from a delivery claimed before deployment.
    variant: v.optional(v.union(v.literal("control"), v.literal("test"))),
  },
  returns: v.null(),
  handler: async (ctx, { recoveryId, attempt, status, error, variant }) => {
    const row = await ctx.db.get(recoveryId);
    if (!row || row.status !== "sending" || row.attempts !== attempt)
      return null;
    const now = Date.now();
    const retryDelay = 60_000 * 4 ** (attempt - 1);
    const retry =
      status === "retry" &&
      attempt < MAX_ATTEMPTS &&
      // An early reminder never retries past its deadline.
      row.early_auth &&
      now + retryDelay < row.early_auth.failed_at + EARLY_SEND_DEADLINE_MS;
    await ctx.db.patch(recoveryId, {
      status: retry ? "pending" : status === "retry" ? "failed" : status,
      error,
      updated_at: now,
      ...(variant ? { variant } : {}),
      ...(row.early_auth && error === "consent_declined"
        ? { promotions_consent: "opt_out" as const }
        : {}),
      ...(status === "sent" ? { sent_at: now } : {}),
    });
    if (retry)
      await ctx.scheduler.runAfter(
        retryDelay,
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

/** Called by the unsubscribe route with the token from any lifecycle email. */
export const unsubscribe = mutation({
  args: { serviceKey: v.string(), token: v.string() },
  returns: v.object({ unsubscribed: v.boolean() }),
  handler: async (ctx, { serviceKey, token }) => {
    validateServiceKey(serviceKey);
    if (!/^[0-9a-f]{64}$/.test(token)) return { unsubscribed: false };
    const row =
      (await ctx.db
        .query("checkout_recovery_emails")
        .withIndex("by_unsubscribe_token", (q) =>
          q.eq("unsubscribe_token", token),
        )
        .first()) ??
      (await ctx.db
        .query("renewal_switch_emails")
        .withIndex("by_unsubscribe_token", (q) =>
          q.eq("unsubscribe_token", token),
        )
        .first()) ??
      (await ctx.db
        .query("top_customer_emails")
        .withIndex("by_unsubscribe_token", (q) =>
          q.eq("unsubscribe_token", token),
        )
        .first());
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
