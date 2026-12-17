"use node";

import Stripe from "stripe";
import { WorkOS } from "@workos-inc/node";
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { findCheckoutAuthRecovery } from "../lib/billing/checkout-auth-recovery";
import {
  CHECKOUT_AUTH_RECOVERY_FLAG,
  checkoutAuthExposure,
} from "../lib/experiments/checkout-auth-recovery";
import { internalAction } from "./lib/serviceFunctions";
import { buildCheckoutRecoveryEmail } from "../lib/checkout-recovery-mail";
import { sendNotice, type NoticeOutcome } from "../lib/notify-mail";
import {
  CHECKOUT_RECOVERY_EMAIL_EXPOSURE,
  CHECKOUT_RECOVERY_EMAIL_FLAG,
  CHECKOUT_RECOVERY_EMAIL_OUTCOME,
  checkoutRecoveryAnalytics,
  type CheckoutRecoveryVariant,
} from "../lib/experiments/checkout-recovery-email";

let stripeInstance: Stripe | null = null;
let workosInstance: WorkOS | null = null;

function getStripe(): Stripe {
  if (!stripeInstance) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error("STRIPE_SECRET_KEY not configured");
    stripeInstance = new Stripe(key, { maxNetworkRetries: 0, timeout: 20_000 });
  }
  return stripeInstance;
}

function getWorkOS(): WorkOS {
  if (!workosInstance) {
    const apiKey = process.env.WORKOS_API_KEY;
    const clientId = process.env.WORKOS_CLIENT_ID;
    if (!apiKey || !clientId)
      throw new Error("WORKOS_API_KEY and WORKOS_CLIENT_ID not configured");
    // The reminder queue owns retries. Keep each lookup to one attempt.
    workosInstance = new WorkOS(apiKey, {
      clientId,
      timeout: 20_000,
      maxRetries: 0,
    });
  }
  return workosInstance;
}

// Any of these means the customer already pays, owes, or is mid-payment.
const SUBSCRIBED_STATUSES = new Set<Stripe.Subscription.Status>([
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
]);

type Outcome = Omit<NoticeOutcome, "status"> & {
  status: NoticeOutcome["status"] | "canceled";
};

// Stop paging well inside the claim lease.
const SUBSCRIPTION_SCAN_BUDGET_MS = 30_000;
// The lease is 120s and the send is capped at 15s. Provider timeouts only
// bound inactivity, so the action rechecks the wall clock before sending and
// retries instead of sending after the lease could have expired.
const SEND_DEADLINE_MS = 90_000;

async function checkCustomer(customerId: string): Promise<Outcome | null> {
  const deadline = Date.now() + SUBSCRIPTION_SCAN_BUDGET_MS;
  try {
    const stripe = getStripe();
    const customer = await stripe.customers.retrieve(customerId);
    if (customer.deleted)
      return { status: "canceled", error: "customer_deleted" };
    if (customer.metadata?.blocked === "true")
      return { status: "canceled", error: "customer_blocked" };
    // Newest first; an older live subscription can sit behind canceled ones.
    let startingAfter: string | undefined;
    for (;;) {
      if (Date.now() > deadline)
        return { status: "retry", error: "stripe_lookup_slow" };
      const page = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      if (page.data.some((sub) => SUBSCRIBED_STATUSES.has(sub.status)))
        return { status: "canceled", error: "already_subscribed" };
      if (!page.has_more || page.data.length === 0) return null;
      startingAfter = page.data[page.data.length - 1].id;
    }
  } catch {
    return { status: "retry", error: "stripe_lookup_failed" };
  }
}

async function lookupEmail(
  userId: string,
): Promise<{ email: string } | Outcome> {
  try {
    const user = await getWorkOS().userManagement.getUser(userId);
    if (user.id !== userId)
      return { status: "failed", error: "workos_user_mismatch" };
    if (!user.emailVerified)
      return { status: "canceled", error: "account_email_unverified" };
    return { email: user.email };
  } catch {
    return { status: "retry", error: "workos_lookup_failed" };
  }
}

/** Send one reminder queued by checkoutRecovery.enqueue. */
export const deliver = internalAction({
  args: { recoveryId: v.id("checkout_recovery_emails") },
  returns: v.null(),
  handler: async (ctx, { recoveryId }) => {
    const claim = await ctx.runMutation(internal.checkoutRecovery.claim, {
      recoveryId,
    });
    if (!claim) return null;
    const claimedAt = Date.now();

    const analytics = checkoutRecoveryAnalytics();
    let variant: CheckoutRecoveryVariant | undefined = claim.variant;
    let outcome: Outcome | null = await checkCustomer(claim.customerId);
    let email: string | undefined;
    if (!outcome) {
      const lookup = await lookupEmail(claim.userId);
      if ("email" in lookup) email = lookup.email;
      else outcome = lookup;
    }
    // Eligible from here on. The flag is the kill switch, so every attempt
    // checks it; a retry keeps its first arm and is not exposed again.
    if (!outcome) {
      const assignment = analytics
        ? await analytics.assign(claim.userId)
        : "off";
      if (assignment === "off")
        outcome = {
          status: "canceled",
          error: analytics ? "experiment_off" : "experiment_not_configured",
        };
      else if (assignment === "unavailable")
        outcome = { status: "retry", error: "experiment_unavailable" };
      else if (!variant) {
        variant = assignment;
        analytics?.capture(claim.userId, CHECKOUT_RECOVERY_EMAIL_EXPOSURE, {
          [`$feature/${CHECKOUT_RECOVERY_EMAIL_FLAG}`]: variant,
          variant,
          requested_plan: claim.requestedPlan,
        });
      }
    }
    // Only personalize a reminder the independent email experiment would
    // already send. Recheck the exact expired session even on a delivery retry.
    let authVariant: CheckoutRecoveryVariant | undefined;
    let verificationAmountCents: number | undefined;
    if (
      !outcome &&
      variant === "test" &&
      analytics &&
      Date.now() - claimedAt < SEND_DEADLINE_MS
    ) {
      const arm = await analytics.assign(
        claim.userId,
        CHECKOUT_AUTH_RECOVERY_FLAG,
      );
      if (arm === "control" || arm === "test") {
        const recovery = await findCheckoutAuthRecovery(getStripe(), {
          userId: claim.userId,
          customerId: claim.customerId,
          expectedSessionId: claim.sessionId,
        }).catch(() => null);
        if (
          recovery?.status === "expired" &&
          recovery.plan === claim.requestedPlan
        ) {
          authVariant = arm;
          if (arm === "test") verificationAmountCents = recovery.amountCents;
        }
      }
    }
    if (
      !outcome &&
      variant === "test" &&
      Date.now() - claimedAt > SEND_DEADLINE_MS
    )
      outcome = { status: "retry", error: "lookup_slow" };
    if (!outcome && variant === "test") {
      const blocker = await ctx.runQuery(
        internal.checkoutRecovery.sendBlocker,
        { userId: claim.userId },
      );
      if (blocker) outcome = { status: "canceled", error: blocker };
    }
    if (!outcome && variant === "control")
      outcome = { status: "canceled", error: "holdout" };
    if (!outcome) {
      outcome = await sendNotice(
        email!,
        buildCheckoutRecoveryEmail({
          appUrl: claim.appUrl,
          requestedPlan: claim.requestedPlan,
          unsubscribeToken: claim.unsubscribeToken,
          verificationAmountCents,
        }),
      );
      if (authVariant && outcome.status === "sent") {
        analytics?.capture(
          claim.userId,
          "checkout_auth_recovery_exposure",
          checkoutAuthExposure(
            authVariant,
            "reminder",
            claim.requestedPlan,
            "expired",
          ),
        );
      }
      // Cloudflare may have accepted a message before answering 5xx. Record it
      // as uncertain so the reminder is never sent twice; 409/429 still retry.
      if (outcome.status === "retry" && /^http_5/.test(outcome.error ?? ""))
        outcome = { status: "uncertain", error: outcome.error };
    }

    await ctx.runMutation(internal.checkoutRecovery.finish, {
      recoveryId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
      variant,
    });
    const properties = {
      recovery_id: recoveryId,
      attempt: claim.attempt,
      requested_plan: claim.requestedPlan,
      outcome: outcome.status,
      checkout_auth_variant: authVariant,
      error: outcome.error,
      variant,
    };
    analytics?.capture(
      claim.userId,
      CHECKOUT_RECOVERY_EMAIL_OUTCOME,
      properties,
    );
    await analytics?.flush();
    console.log(
      JSON.stringify({
        event: "checkout_recovery_email_attempt",
        ...properties,
      }),
    );
    return null;
  },
});
