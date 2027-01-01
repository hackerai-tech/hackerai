"use node";

import { PROMOTIONS_CONSENT_UNAVAILABLE_KEY } from "../lib/billing/checkout-recovery";
import { createHash } from "node:crypto";
import type Stripe from "stripe";

import { v } from "convex/values";

import { internal } from "./_generated/api";

import {
  findCheckoutAuthRecovery,
  type CheckoutAuthRecovery,
} from "../lib/billing/checkout-auth-recovery";
import { internalAction } from "./lib/serviceFunctions";
import { buildCheckoutAuthImmediateEmail } from "../lib/checkout-recovery-mail";
import {
  lifecycleEmailStripe,
  lookupLifecycleEmail,
  type LifecycleEmailOutcome,
} from "../lib/lifecycle-email-lookups";
import { sendNotice } from "../lib/notify-mail";
import {
  CHECKOUT_RECOVERY_EMAIL_OUTCOME,
  checkoutRecoveryAnalytics,
  type CheckoutRecoveryVariant,
} from "../lib/experiments/checkout-recovery-email";

// Kill switch and arm for the early reminder after a verification failure.
const CHECKOUT_AUTH_IMMEDIATE_FLAG = "checkout-auth-immediate";

type Claim = { sessionId: string; requestedPlan: string; appUrl: string };

// Any of these means the customer already pays, owes, or is mid-payment.
const SUBSCRIBED_STATUSES = new Set<Stripe.Subscription.Status>([
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
]);

// Stop paging well inside the claim lease.
const SUBSCRIPTION_SCAN_BUDGET_MS = 30_000;
// The lease is 120s and the send is capped at 15s. Provider timeouts only
// bound inactivity, so the action rechecks the wall clock before sending and
// retries instead of sending after the lease could have expired.
const SEND_DEADLINE_MS = 90_000;

async function checkCustomer(
  customerId: string,
): Promise<LifecycleEmailOutcome | null> {
  const deadline = Date.now() + SUBSCRIPTION_SCAN_BUDGET_MS;
  try {
    const stripe = lifecycleEmailStripe();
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

/** Why the checkout no longer matches the queued early reminder, if so. */
function earlyCheckoutMismatch(
  recovery: CheckoutAuthRecovery | null,
  claim: Claim,
  paymentAttemptSha256: string,
): string | null {
  if (
    !recovery ||
    recovery.status !== "open" ||
    recovery.sessionId !== claim.sessionId
  )
    return "checkout_not_open";
  const { session } = recovery;
  if (session.consent?.promotions === "opt_out") return "consent_declined";
  if (recovery.plan !== claim.requestedPlan) return "plan_changed";
  const attempt = createHash("sha256")
    .update(recovery.paymentAttempt)
    .digest("hex");
  if (attempt !== paymentAttemptSha256) return "payment_attempt_changed";

  if (
    session.metadata?.[PROMOTIONS_CONSENT_UNAVAILABLE_KEY] === "true" ||
    session.consent_collection?.promotions !== "auto" ||
    session.consent?.promotions !== "opt_in"
  )
    return "consent_not_opted_in";
  try {
    if (new URL(session.success_url ?? "").origin === claim.appUrl) return null;
  } catch {
    // Treated as a different origin below.
  }
  return "origin_mismatch";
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
    let outcome: LifecycleEmailOutcome | null = await checkCustomer(
      claim.customerId,
    );
    let email: string | undefined;
    if (!outcome) {
      const lookup = await lookupLifecycleEmail(claim.userId);
      if ("email" in lookup) email = lookup.email;
      else outcome = lookup;
    }
    let immediateVariant: CheckoutRecoveryVariant | undefined;
    let earlyAmount: number | undefined;
    if (!outcome) {
      const arm = await analytics?.assign(
        claim.userId,
        CHECKOUT_AUTH_IMMEDIATE_FLAG,
      );
      if (!arm)
        outcome = { status: "canceled", error: "experiment_not_configured" };
      else if (arm === "unavailable")
        outcome = { status: "retry", error: "experiment_unavailable" };
      else if (arm === "off")
        outcome = { status: "canceled", error: "immediate_off" };
      else {
        immediateVariant = arm;
        if (arm === "control")
          outcome = { status: "canceled", error: "immediate_control" };
        else {
          try {
            const recovery = await findCheckoutAuthRecovery(
              lifecycleEmailStripe(),
              {
                userId: claim.userId,
                customerId: claim.customerId,
                expectedSessionId: claim.sessionId,
              },
            );
            const mismatch = earlyCheckoutMismatch(
              recovery,
              claim,
              claim.early.paymentAttemptSha256,
            );
            if (mismatch || !recovery)
              outcome = {
                status: "canceled",
                error: mismatch ?? "checkout_not_open",
              };
            else earlyAmount = recovery.amountCents;
          } catch {
            outcome = { status: "retry", error: "auth_lookup_failed" };
          }
        }
      }
    }
    if (!outcome && Date.now() - claimedAt > SEND_DEADLINE_MS)
      outcome = { status: "retry", error: "lookup_slow" };
    if (!outcome) {
      const blocker = await ctx.runQuery(
        internal.checkoutRecovery.sendBlocker,
        { userId: claim.userId },
      );
      if (blocker) outcome = { status: "canceled", error: blocker };
    }
    if (!outcome) {
      if (Date.now() > claim.early.sendBy || !earlyAmount) {
        outcome = { status: "canceled", error: "stale" };
      } else {
        outcome = await sendNotice(
          email!,
          buildCheckoutAuthImmediateEmail({
            appUrl: claim.appUrl,
            requestedPlan: claim.requestedPlan,
            unsubscribeToken: claim.unsubscribeToken,
            amountCents: earlyAmount,
          }),
        );
        // Cloudflare may have accepted a message before answering 5xx. Record it
        // as uncertain so the reminder is never sent twice; 409/429 still retry.
        if (outcome.status === "retry" && /^http_5/.test(outcome.error ?? ""))
          outcome = { status: "uncertain", error: outcome.error };
      }
    }

    await ctx.runMutation(internal.checkoutRecovery.finish, {
      recoveryId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
    });
    const properties = {
      recovery_id: recoveryId,
      attempt: claim.attempt,
      requested_plan: claim.requestedPlan,
      outcome: outcome.status,
      checkout_auth_immediate_variant: immediateVariant,
      reminder_timing: "immediate",
      error: outcome.error,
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
