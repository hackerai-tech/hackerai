"use node";

import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import { findOpenRenewal } from "../lib/billing/open-renewal";
import { checkoutRecoveryAnalytics } from "../lib/experiments/checkout-recovery-email";
import {
  lifecycleEmailStripe,
  lookupLifecycleEmail,
  type LifecycleEmailOutcome,
} from "../lib/lifecycle-email-lookups";
import { sendNotice, type NoticeMessage } from "../lib/notify-mail";
import {
  TOP_CUSTOMER_EMAIL_FLAG_KEY,
  buildTopCustomerCanceledEmail,
  buildTopCustomerPaymentFailedEmail,
  type TopCustomerTier,
} from "../lib/top-customer-mail";

// Retry instead of sending once the 120s claim lease could have expired.
const SEND_DEADLINE_MS = 90_000;

type Claim = {
  kind: "payment_failed" | "canceled";
  sourceId: string;
  tier: TopCustomerTier;
  customerId: string;
  subscriptionId: string;
  appUrl: string;
  unsubscribeToken: string;
};

const canceled = (error: string): LifecycleEmailOutcome => ({
  status: "canceled",
  error,
});

/** Why a canceled customer should not be asked about it anymore, if so. */
async function canceledPlanBlocker(
  claim: Claim,
): Promise<LifecycleEmailOutcome | null> {
  const stripe = lifecycleEmailStripe();
  const [customer, subscriptions] = await Promise.all([
    stripe.customers.retrieve(claim.customerId),
    // Without a status filter Stripe leaves out ended subscriptions.
    stripe.subscriptions.list({ customer: claim.customerId, limit: 100 }),
  ]);
  if (customer.deleted) return canceled("customer_deleted");
  if (customer.metadata?.blocked === "true")
    return canceled("customer_blocked");
  const staying = subscriptions.data.some(
    (subscription) =>
      subscription.status !== "incomplete_expired" &&
      !(
        subscription.id === claim.subscriptionId &&
        (subscription.cancel_at_period_end || subscription.cancel_at)
      ),
  );
  return staying ? canceled("still_subscribed") : null;
}

/** The email while its reason still holds, or why there is none. */
async function buildEmail(
  claim: Claim,
): Promise<{ message: NoticeMessage } | LifecycleEmailOutcome> {
  try {
    if (claim.kind === "canceled") {
      const blocker = await canceledPlanBlocker(claim);
      return blocker ?? { message: buildTopCustomerCanceledEmail(claim) };
    }
    const renewal = await findOpenRenewal(lifecycleEmailStripe(), {
      customerId: claim.customerId,
      subscriptionId: claim.subscriptionId,
      invoiceId: claim.sourceId,
    });
    if ("status" in renewal) return renewal;
    return {
      message: buildTopCustomerPaymentFailedEmail({
        ...claim,
        amount: renewal.invoice.amount_remaining / 100,
        currency: renewal.invoice.currency,
      }),
    };
  } catch {
    return { status: "retry", error: "stripe_lookup_failed" };
  }
}

/** Send one email queued by topCustomerEmails.enqueue. */
export const deliver = internalAction({
  args: { emailId: v.id("top_customer_emails") },
  returns: v.null(),
  handler: async (ctx, { emailId }) => {
    const claim = await ctx.runMutation(internal.topCustomerEmails.claim, {
      emailId,
    });
    if (!claim) return null;
    const claimedAt = Date.now();
    const analytics = checkoutRecoveryAnalytics();

    const send = async (): Promise<LifecycleEmailOutcome> => {
      const enabled = await analytics?.enabled(
        claim.userId,
        TOP_CUSTOMER_EMAIL_FLAG_KEY,
      );
      if (enabled === "unavailable")
        return { status: "retry", error: "flag_unavailable" };
      if (!enabled) return canceled("flag_off");
      const email = await buildEmail(claim);
      if ("status" in email) return email;
      const recipient = await lookupLifecycleEmail(claim.userId);
      if ("status" in recipient) return recipient;
      const blocker = await ctx.runQuery(
        internal.topCustomerEmails.sendBlocker,
        { emailId },
      );
      if (blocker) return canceled(blocker);
      if (Date.now() - claimedAt > SEND_DEADLINE_MS)
        return { status: "retry", error: "lookup_slow" };
      const outcome = await sendNotice(recipient.email, email.message);
      // Cloudflare may have accepted a message before answering 5xx. Never
      // risk sending it twice; 409/429 still retry.
      return outcome.status === "retry" && /^http_5/.test(outcome.error ?? "")
        ? { status: "uncertain", error: outcome.error }
        : outcome;
    };

    const outcome = await send();
    await ctx.runMutation(internal.topCustomerEmails.finish, {
      emailId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
    });
    const properties = {
      kind: claim.kind,
      subscription_tier: claim.tier,
      attempt: claim.attempt,
      outcome: outcome.status,
      error: outcome.error,
      stripe_subscription_id: claim.subscriptionId,
    };
    analytics?.capture(claim.userId, "top_customer_email_outcome", properties);
    await analytics?.flush();
    console.log(
      JSON.stringify({ event: "top_customer_email_attempt", ...properties }),
    );
    return null;
  },
});
