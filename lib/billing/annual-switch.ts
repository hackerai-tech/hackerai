import type Stripe from "stripe";
import { PRICING } from "@/lib/pricing/config";
import { subscriptionTierFromPrice } from "./current-subscription";
import {
  invoiceSubscriptionId,
  stripeObjectId,
} from "./subscription-payment-failure";

/** A same-tier annual switch must not override a payment or retention decision. */
export async function annualSwitchTier(
  stripe: Pick<Stripe, "invoices" | "invoicePayments">,
  subscription: Stripe.Subscription,
  interval: "month" | "year" = "month",
) {
  const item = subscription.items?.data[0];
  const tier = subscriptionTierFromPrice(item?.price);
  const invoice = subscription.latest_invoice;
  if (
    subscription.status !== "active" ||
    subscription.collection_method !== "charge_automatically" ||
    subscription.cancel_at_period_end ||
    subscription.cancel_at ||
    subscription.pause_collection ||
    subscription.pending_update ||
    subscription.schedule ||
    !item ||
    subscription.items?.has_more ||
    subscription.items?.data.length !== 1 ||
    item?.quantity !== 1 ||
    item.price.currency !== "usd" ||
    item.price.recurring?.interval !== interval ||
    item.price.recurring.interval_count !== 1 ||
    item.price.recurring.usage_type !== "licensed" ||
    !invoice ||
    typeof invoice === "string" ||
    (tier !== "pro" && tier !== "pro-plus" && tier !== "ultra")
  )
    return null;
  // A retained lower monthly Price can cost less than the annual plan. Do not
  // offer those customers a switch that raises what they pay.
  if (
    interval === "month" &&
    item.price.unit_amount != null &&
    item.price.unit_amount < PRICING[tier].yearly * 100
  )
    return null;
  if (invoice.status === "paid") return tier;

  // An expired annual attempt can remain the latest invoice even though
  // Stripe discarded the update and the current monthly term is paid.
  const customer = stripeObjectId(subscription.customer);
  const origin = invoice.parent?.subscription_details?.metadata;
  function belongsToSubscription(candidate: Stripe.Invoice) {
    return (
      stripeObjectId(candidate.customer) === customer &&
      invoiceSubscriptionId(candidate) === subscription.id &&
      candidate.livemode === subscription.livemode &&
      candidate.currency === item.price.currency
    );
  }
  if (
    interval !== "month" ||
    !customer ||
    typeof subscription.livemode !== "boolean" ||
    invoice.status !== "void" ||
    invoice.amount_paid !== 0 ||
    invoice.billing_reason !== "subscription_update" ||
    origin?.checkoutType !== "subscription_change" ||
    origin.checkoutSource !== "annual_switch" ||
    !belongsToSubscription(invoice) ||
    !Number.isSafeInteger(item.current_period_start) ||
    !Number.isSafeInteger(item.current_period_end) ||
    item.current_period_start >= item.current_period_end
  ) {
    return null;
  }

  const [payments, paidInvoices] = await Promise.all([
    stripe.invoicePayments.list({ invoice: invoice.id, limit: 100 }),
    stripe.invoices.list({
      customer,
      subscription: subscription.id,
      status: "paid",
      limit: 10,
    }),
  ]);
  if (
    payments.has_more !== false ||
    payments.data.some(
      (payment) =>
        stripeObjectId(payment.invoice) !== invoice.id ||
        payment.status !== "canceled",
    )
  ) {
    return null;
  }

  const currentTermIsPaid = paidInvoices.data.some(
    (paid) =>
      paid.status === "paid" &&
      belongsToSubscription(paid) &&
      paid.lines?.has_more === false &&
      paid.lines.data.some((line) => {
        const details = line.parent?.subscription_item_details;
        return (
          line.parent?.type === "subscription_item_details" &&
          details?.subscription === subscription.id &&
          stripeObjectId(details.subscription_item) === item.id &&
          details.proration === false &&
          line.quantity === item.quantity &&
          stripeObjectId(line.pricing?.price_details?.price) ===
            item.price.id &&
          line.period.start === item.current_period_start &&
          line.period.end === item.current_period_end
        );
      }),
  );
  return currentTermIsPaid ? tier : null;
}

export type AnnualSwitchQuote = {
  subscriptionId: string;
  currentPriceId: string;
  targetPriceId: string;
  prorationDate: number;
  amountDue: number;
  currency: string;
};
