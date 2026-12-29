import type Stripe from "stripe";
import {
  invoiceSubscriptionId,
  stripeObjectId,
} from "./subscription-payment-failure";

/** Shared identity check for payment and analytics, including after payment. */
export function isCurrentAutomaticRenewal(
  subscription: Stripe.Subscription,
  invoice: Stripe.Invoice,
  customerId: string,
): boolean {
  return (
    stripeObjectId(subscription.customer) === customerId &&
    stripeObjectId(invoice.customer) === customerId &&
    invoiceSubscriptionId(invoice) === subscription.id &&
    stripeObjectId(subscription.latest_invoice) === invoice.id &&
    subscription.collection_method === "charge_automatically" &&
    invoice.collection_method === "charge_automatically" &&
    invoice.billing_reason === "subscription_cycle"
  );
}

/** Collection is only valid for the current, uncanceled automatic renewal. */
export function isPayableRenewalInvoice(
  subscription: Stripe.Subscription,
  invoice: Stripe.Invoice,
  customerId: string,
): boolean {
  return (
    ["past_due", "unpaid"].includes(subscription.status) &&
    isCurrentAutomaticRenewal(subscription, invoice, customerId) &&
    !subscription.cancel_at_period_end &&
    !subscription.cancel_at &&
    !subscription.pause_collection &&
    invoice.status === "open" &&
    invoice.amount_remaining > 0
  );
}
