"use node";

import type Stripe from "stripe";
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import { isLatestPaymentBlockedByStripe } from "../lib/billing/blocked-payment";
import { RENEWAL_SWITCH_FLAG_KEY } from "../lib/billing/renewal-switch-flag";
import { checkoutRecoveryAnalytics } from "../lib/experiments/checkout-recovery-email";
import {
  lifecycleEmailStripe,
  lookupLifecycleEmail,
  type LifecycleEmailOutcome,
} from "../lib/lifecycle-email-lookups";
import { sendNotice } from "../lib/notify-mail";
import { buildRenewalSwitchEmail } from "../lib/renewal-switch-mail";

// Retry instead of sending once the 120s claim lease could have expired.
const SEND_DEADLINE_MS = 90_000;

type OpenRenewal = {
  renewalAmount: number;
  proPlusAmount: number;
  currency: string;
};

const canceled = (error: string): LifecycleEmailOutcome => ({
  status: "canceled",
  error,
});

/** The renewal's prices while it is still unpaid, or why there is no email. */
async function findOpenRenewal(claim: {
  customerId: string;
  subscriptionId: string;
  invoiceId: string;
}): Promise<OpenRenewal | LifecycleEmailOutcome> {
  try {
    const stripe = lifecycleEmailStripe();
    const [customer, subscription, payments, prices, paymentBlocked] =
      await Promise.all([
        stripe.customers.retrieve(claim.customerId),
        stripe.subscriptions.retrieve(claim.subscriptionId, {
          expand: ["latest_invoice"],
        }),
        stripe.invoicePayments.list({
          invoice: claim.invoiceId,
          limit: 100,
          expand: ["data.payment.payment_intent"],
        }),
        stripe.prices.list({
          lookup_keys: ["pro-plus-monthly-plan"],
          active: true,
          limit: 1,
        }),
        isLatestPaymentBlockedByStripe(stripe, claim.customerId),
      ]);
    if (customer.deleted) return canceled("customer_deleted");
    if (customer.metadata?.blocked === "true")
      return canceled("customer_blocked");
    if (subscription.status !== "past_due" && subscription.status !== "unpaid")
      return canceled("not_past_due");
    if (
      subscription.cancel_at_period_end ||
      subscription.cancel_at ||
      subscription.schedule
    )
      return canceled("change_scheduled");
    const invoice = subscription.latest_invoice as Stripe.Invoice | null;
    if (
      invoice?.id !== claim.invoiceId ||
      invoice.status !== "open" ||
      invoice.amount_paid !== 0 ||
      invoice.amount_remaining <= 0
    )
      return canceled("renewal_not_open");
    // A bank payment can take days to settle. It is not a failure yet.
    if (payments.data.some(isPaymentInProgress))
      return canceled("payment_processing");
    // The billing notice hides the switch here too.
    if (paymentBlocked) return canceled("payment_blocked");
    const price = prices.data[0];
    if (!price?.unit_amount || price.currency !== invoice.currency)
      return canceled("pro_plus_price_unavailable");
    return {
      renewalAmount: invoice.amount_remaining / 100,
      proPlusAmount: price.unit_amount / 100,
      currency: invoice.currency,
    };
  } catch {
    return { status: "retry", error: "stripe_lookup_failed" };
  }
}

function isPaymentInProgress({
  status,
  payment,
}: Stripe.InvoicePayment): boolean {
  if (status === "paid") return true;
  const intent = payment.payment_intent;
  return (
    !!intent &&
    typeof intent === "object" &&
    ["processing", "requires_capture", "succeeded"].includes(intent.status)
  );
}

/** Send one email queued by renewalSwitchEmails.enqueue. */
export const deliver = internalAction({
  args: { emailId: v.id("renewal_switch_emails") },
  returns: v.null(),
  handler: async (ctx, { emailId }) => {
    const claim = await ctx.runMutation(internal.renewalSwitchEmails.claim, {
      emailId,
    });
    if (!claim) return null;
    const claimedAt = Date.now();
    const analytics = checkoutRecoveryAnalytics();

    const send = async (): Promise<LifecycleEmailOutcome> => {
      const enabled = await analytics?.enabled(
        claim.userId,
        RENEWAL_SWITCH_FLAG_KEY,
      );
      if (enabled === "unavailable")
        return { status: "retry", error: "flag_unavailable" };
      if (!enabled) return canceled("flag_off");
      const renewal = await findOpenRenewal(claim);
      if ("status" in renewal) return renewal;
      const recipient = await lookupLifecycleEmail(claim.userId);
      if ("status" in recipient) return recipient;
      const blocker = await ctx.runQuery(
        internal.renewalSwitchEmails.sendBlocker,
        { userId: claim.userId },
      );
      if (blocker) return canceled(blocker);
      if (Date.now() - claimedAt > SEND_DEADLINE_MS)
        return { status: "retry", error: "lookup_slow" };
      const outcome = await sendNotice(
        recipient.email,
        buildRenewalSwitchEmail({
          appUrl: claim.appUrl,
          unsubscribeToken: claim.unsubscribeToken,
          ...renewal,
        }),
      );
      // Cloudflare may have accepted a message before answering 5xx. Never
      // risk sending it twice; 409/429 still retry.
      return outcome.status === "retry" && /^http_5/.test(outcome.error ?? "")
        ? { status: "uncertain", error: outcome.error }
        : outcome;
    };

    const outcome = await send();
    await ctx.runMutation(internal.renewalSwitchEmails.finish, {
      emailId,
      attempt: claim.attempt,
      status: outcome.status,
      error: outcome.error,
    });
    const properties = {
      attempt: claim.attempt,
      outcome: outcome.status,
      error: outcome.error,
      stripe_invoice_id: claim.invoiceId,
    };
    analytics?.capture(
      claim.userId,
      "renewal_switch_email_outcome",
      properties,
    );
    await analytics?.flush();
    console.log(
      JSON.stringify({ event: "renewal_switch_email_attempt", ...properties }),
    );
    return null;
  },
});
