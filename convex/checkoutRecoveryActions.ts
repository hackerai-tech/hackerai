"use node";

import Stripe from "stripe";
import { WorkOS } from "@workos-inc/node";
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import { buildCheckoutRecoveryEmail } from "../lib/checkout-recovery-mail";
import { sendNotice, type NoticeOutcome } from "../lib/notify-mail";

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

async function checkCustomer(customerId: string): Promise<Outcome | null> {
  try {
    const stripe = getStripe();
    const customer = await stripe.customers.retrieve(customerId);
    if (customer.deleted)
      return { status: "canceled", error: "customer_deleted" };
    if (customer.metadata?.blocked === "true")
      return { status: "canceled", error: "customer_blocked" };
    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 20,
    });
    if (subscriptions.data.some((sub) => SUBSCRIBED_STATUSES.has(sub.status)))
      return { status: "canceled", error: "already_subscribed" };
    return null;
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

    let outcome: Outcome | null = await checkCustomer(claim.customerId);
    if (!outcome) {
      const lookup = await lookupEmail(claim.userId);
      outcome =
        "email" in lookup
          ? await sendNotice(
              lookup.email,
              buildCheckoutRecoveryEmail({
                appUrl: claim.appUrl,
                requestedPlan: claim.requestedPlan,
                unsubscribeToken: claim.unsubscribeToken,
              }),
            )
          : lookup;
    }

    await ctx.runMutation(internal.checkoutRecovery.finish, {
      recoveryId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
    });
    console.log(
      JSON.stringify({
        event: "checkout_recovery_email_attempt",
        recovery_id: recoveryId,
        attempt: claim.attempt,
        requested_plan: claim.requestedPlan,
        outcome: outcome.status,
        error: outcome.error,
      }),
    );
    return null;
  },
});
