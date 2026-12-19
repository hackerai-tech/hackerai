import type Stripe from "stripe";
import type { PendingUltraUpgrade } from "./api-types";
import { subscriptionTierFromPrice } from "./current-subscription";
import {
  invoicePaymentIntentId,
  invoiceSubscriptionId,
  paymentFailureGroup,
  stripeObjectId,
} from "./subscription-payment-failure";

/** The lookup must prove uniqueness within the authenticated organization. */
export function uniqueUpgradeCustomer(
  customers: Pick<Stripe.ApiList<Stripe.Customer>, "data" | "has_more">,
  organizationId: string,
  expectedCustomerId: string | null | undefined,
) {
  if (customers.has_more || !expectedCustomerId) return null;
  const matches = customers.data.filter(
    (customer) => customer.metadata.workOSOrganizationId === organizationId,
  );
  return matches.length === 1 && matches[0].id === expectedCustomerId
    ? matches[0]
    : null;
}

/** Neither an open renewal nor a standalone invoice authorizes an upgrade. */
export async function resolvePendingUltraUpgrade(
  stripe: Pick<Stripe, "paymentIntents">,
  subscription: Stripe.Subscription,
  customer: Stripe.Customer,
  payer: { userId: string; email: string; organizationId: string },
): Promise<{ offer: PendingUltraUpgrade; invoiceUrl: string } | null> {
  const pending = subscription.pending_update;
  const current = subscription.items.data[0];
  const tier = subscriptionTierFromPrice(current?.price);
  const target = pending?.subscription_items?.[0];
  const plan = target?.price.lookup_key;
  const expiresAt = (pending?.expires_at ?? 0) * 1000;
  const metadata = pending?.metadata;
  if (
    !pending ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now() ||
    customer.metadata.blocked === "true" ||
    customer.metadata.workOSOrganizationId !== payer.organizationId ||
    !customer.email ||
    customer.email.toLowerCase() !== payer.email.toLowerCase() ||
    (subscription.metadata?.userId &&
      subscription.metadata.userId !== payer.userId) ||
    (metadata?.userId && metadata.userId !== payer.userId) ||
    (metadata?.workOSOrganizationId &&
      metadata.workOSOrganizationId !== payer.organizationId) ||
    !metadata?.checkoutAttemptId ||
    metadata.checkoutType !== "subscription_change" ||
    stripeObjectId(subscription.customer) !== customer.id ||
    subscription.status !== "active" ||
    subscription.cancel_at ||
    subscription.cancel_at_period_end ||
    subscription.pause_collection ||
    subscription.schedule ||
    subscription.collection_method !== "charge_automatically" ||
    (tier !== "pro" && tier !== "pro-plus") ||
    subscription.items.has_more ||
    subscription.items.data.length !== 1 ||
    current.quantity !== 1 ||
    current.price.currency !== "usd" ||
    !target ||
    pending.subscription_items?.length !== 1 ||
    target.id !== current.id ||
    target.quantity !== 1 ||
    (plan !== "ultra-monthly-plan" && plan !== "ultra-yearly-plan") ||
    !target.price.active ||
    target.price.currency !== "usd" ||
    target.price.recurring?.interval !==
      (plan === "ultra-monthly-plan" ? "month" : "year") ||
    target.price.recurring.interval_count !== 1
  )
    return null;

  const invoice = subscription.latest_invoice;
  if (
    !invoice ||
    typeof invoice === "string" ||
    stripeObjectId(invoice.customer) !== customer.id ||
    invoiceSubscriptionId(invoice) !== subscription.id ||
    invoice.livemode !== subscription.livemode ||
    invoice.parent?.subscription_details?.metadata?.checkoutAttemptId !==
      metadata.checkoutAttemptId ||
    invoice.billing_reason !== "subscription_update" ||
    invoice.status !== "open" ||
    invoice.collection_method !== "charge_automatically" ||
    invoice.currency !== "usd" ||
    invoice.amount_paid !== 0 ||
    !Number.isSafeInteger(invoice.amount_remaining) ||
    invoice.amount_remaining <= 0 ||
    invoice.amount_remaining !== invoice.amount_due ||
    !invoice.hosted_invoice_url?.startsWith("https://invoice.stripe.com/") ||
    invoice.lines.has_more ||
    !invoice.lines.data.some((line) => {
      const details = line.parent?.subscription_item_details;
      return (
        line.amount > 0 &&
        line.quantity === 1 &&
        details?.subscription === subscription.id &&
        stripeObjectId(details.subscription_item) === current.id &&
        stripeObjectId(line.pricing?.price_details?.price) === target.price.id
      );
    })
  )
    return null;

  const payment = invoice.payments?.data[0];
  const intentId = invoicePaymentIntentId(invoice);
  if (
    !intentId ||
    !payment ||
    invoice.payments?.has_more ||
    invoice.payments?.data.length !== 1 ||
    !payment.is_default ||
    payment.status !== "open" ||
    stripeObjectId(payment.invoice) !== invoice.id ||
    payment.amount_requested !== invoice.amount_remaining
  )
    return null;
  const intent = await stripe.paymentIntents.retrieve(intentId, {
    expand: ["latest_charge"],
  });
  const charge = intent.latest_charge;
  const error = intent.last_payment_error;
  if (
    intent.id !== intentId ||
    stripeObjectId(intent.customer) !== customer.id ||
    intent.currency !== invoice.currency ||
    intent.amount !== invoice.amount_remaining ||
    intent.amount_received !== 0 ||
    (intent.status !== "requires_action" &&
      intent.status !== "requires_payment_method") ||
    typeof charge === "string" ||
    (charge && charge.status !== "failed") ||
    charge?.paid ||
    charge?.outcome?.risk_level === "highest" ||
    error?.decline_code === "fraudulent" ||
    (error?.charge && error.charge !== charge?.id) ||
    expiresAt <= Date.now()
  )
    return null;
  const failure = paymentFailureGroup({
    failureCode: error?.code ?? charge?.failure_code,
    declineCode: error?.decline_code,
    outcomeType: charge?.outcome?.type,
    outcomeReason: charge?.outcome?.reason,
  });
  if (
    failure === "stripe_risk_block" ||
    (intent.status === "requires_payment_method" && failure === "unknown")
  )
    return null;
  return {
    offer: {
      invoiceId: invoice.id,
      fromTier: tier,
      plan,
      amountRemaining: invoice.amount_remaining,
      expiresAt,
      action:
        intent.status === "requires_action"
          ? "authenticate"
          : failure === "authentication_failed"
            ? "retry_authentication"
            : "payment_method",
    },
    invoiceUrl: invoice.hosted_invoice_url,
  };
}
