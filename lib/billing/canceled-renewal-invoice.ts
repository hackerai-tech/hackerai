import type Stripe from "stripe";
import { subscriptionTierFromPrice } from "./current-subscription";
import { HACKERAI_PRO_20_MONTHLY_PRICE_ID } from "./included-usage";
import {
  invoiceSubscriptionId,
  stripeObjectId,
} from "./subscription-payment-failure";

// A checkout shortly after an immediate cancellation can race a late payment
// against the old renewal invoice. Keep the review window bounded so an old
// canceled subscription does not prevent an unrelated future signup.
const RECENT_CANCELLATION_SECONDS = 30 * 24 * 60 * 60;
const PAYMENT_CANCELLATION_RACE_SECONDS = 60 * 60;

export async function getCanceledRenewalInvoice(
  stripe: Stripe,
  subscription: Stripe.Subscription,
): Promise<Stripe.Invoice | undefined> {
  const invoiceId = stripeObjectId(subscription.latest_invoice);
  const customerId = stripeObjectId(subscription.customer);
  if (
    subscription.status !== "canceled" ||
    !["cancellation_requested", "payment_failed"].includes(
      subscription.cancellation_details?.reason ?? "",
    ) ||
    !invoiceId ||
    !customerId
  ) {
    return undefined;
  }

  const invoice = await stripe.invoices.retrieve(invoiceId);
  return isAutomaticRenewalInvoice(invoice, subscription, customerId)
    ? invoice
    : undefined;
}

function isAutomaticRenewalInvoice(
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
  customerId: string,
): boolean {
  return (
    stripeObjectId(invoice.customer) === customerId &&
    invoiceSubscriptionId(invoice) === subscription.id &&
    invoice.billing_reason === "subscription_cycle" &&
    invoice.collection_method === "charge_automatically"
  );
}

type RenewalRetirementRules = {
  automaticCancellation: boolean;
  requireIndividualPlan: boolean;
};

/** Debt, credits, adjustments or unfamiliar lines that need reconciliation. */
function renewalNeedsReconciliation(
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
  { automaticCancellation, requireIndividualPlan }: RenewalRetirementRules,
  alreadyVoided: boolean,
): boolean {
  const item = subscription.items?.data[0];
  return Boolean(
    (!alreadyVoided &&
      invoice.status !== "open" &&
      !(automaticCancellation && invoice.status === "uncollectible")) ||
    (!alreadyVoided && invoice.amount_remaining <= 0) ||
    invoice.amount_paid !== 0 ||
    (requireIndividualPlan && invoice.starting_balance > 0) ||
    invoice.metadata?.hackeraiLatePaymentResolution ||
    (invoice.pre_payment_credit_notes_amount ?? 0) > 0 ||
    (invoice.post_payment_credit_notes_amount ?? 0) > 0 ||
    invoice.lines?.has_more ||
    !invoice.lines?.data.length ||
    (requireIndividualPlan && invoice.lines.data.length !== 1) ||
    invoice.lines.data.some(
      (line) =>
        line.parent?.type !== "subscription_item_details" ||
        line.parent.subscription_item_details?.subscription !==
          subscription.id ||
        line.parent.subscription_item_details?.proration !== false ||
        (requireIndividualPlan &&
          (line.quantity !== 1 ||
            stripeObjectId(
              line.parent.subscription_item_details?.subscription_item,
            ) !== item?.id ||
            stripeObjectId(line.pricing?.price_details?.price) !==
              item?.price.id)),
    ),
  );
}

/**
 * Processing/settled payments still need reconciliation. Once the subscription
 * is canceled, Stripe can retire its default authentication attempt by voiding
 * the invoice, whether the customer asked to cancel or payment failure did.
 * Never cancel that PaymentIntent directly: it is owned by Billing, and an
 * attached external payment may outlive the invoice.
 *
 * Returns the authentication attempts that voiding retires, or `undefined`
 * when a payment means the invoice must not be voided.
 */
async function renewalAuthenticationIntentsToRetire(
  stripe: Stripe,
  invoice: Stripe.Invoice,
): Promise<string[] | undefined> {
  const authenticationIntents: string[] = [];
  const payments = await stripe.invoicePayments.list({
    invoice: invoice.id,
    limit: 100,
  });
  if (payments.has_more) return undefined;
  const openPayments: Array<{
    payment: Stripe.InvoicePayment;
    intentId: string;
  }> = [];
  for (const payment of payments.data) {
    if (payment.status === "canceled") continue;
    if (
      payment.status !== "open" ||
      payment.payment.type !== "payment_intent"
    ) {
      return undefined;
    }
    const intentId = stripeObjectId(payment.payment.payment_intent);
    if (!intentId) return undefined;
    openPayments.push({ payment, intentId });
  }
  const intents = await Promise.all(
    openPayments.map(({ intentId }) =>
      stripe.paymentIntents.retrieve(intentId),
    ),
  );
  for (let i = 0; i < openPayments.length; i++) {
    const { payment, intentId } = openPayments[i]!;
    const intent = intents[i]!;
    if (intent.status === "requires_action") {
      if (
        !payment.is_default ||
        stripeObjectId(payment.invoice) !== invoice.id ||
        stripeObjectId(intent.customer) !== stripeObjectId(invoice.customer) ||
        intent.currency !== invoice.currency ||
        intent.amount_received !== 0 ||
        intent.amount_capturable !== 0
      ) {
        return undefined;
      }
      authenticationIntents.push(intentId);
      continue;
    }
    if (!["requires_payment_method", "canceled"].includes(intent.status)) {
      return undefined;
    }
  }
  return authenticationIntents;
}

/**
 * Read-only: would cancelling this past-due or unpaid subscription at the
 * customer's request let `voidUnpaidCanceledRenewalInvoice` retire its unpaid
 * renewal? Anything that cleanup leaves open (a processing or external
 * payment, written-off debt, credits, unfamiliar lines) keeps a new checkout
 * blocked until it is reconciled, so callers that cancel in order to start a
 * new subscription must check this first.
 */
export async function canRetireRenewalOnRequestedCancellation(
  stripe: Stripe,
  subscription: Stripe.Subscription,
): Promise<boolean> {
  const invoiceId = stripeObjectId(subscription.latest_invoice);
  const customerId = stripeObjectId(subscription.customer);
  if (
    !["past_due", "unpaid"].includes(subscription.status) ||
    !invoiceId ||
    !customerId
  ) {
    return false;
  }
  const invoice = await stripe.invoices.retrieve(invoiceId);
  // Same rules `cancelSubscriptionAction` applies after a requested cancel.
  const rules = { automaticCancellation: false, requireIndividualPlan: false };
  if (
    !isAutomaticRenewalInvoice(invoice, subscription, customerId) ||
    renewalNeedsReconciliation(invoice, subscription, rules, false)
  ) {
    return false;
  }
  return (
    (await renewalAuthenticationIntentsToRetire(stripe, invoice)) !== undefined
  );
}

/** Retire a safely unpaid renewal without racing payment or support reconciliation. */
export async function voidUnpaidCanceledRenewalInvoice(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  options: { requireIndividualPlan?: boolean } = {},
): Promise<"voided" | "paid" | "not_applicable"> {
  const automaticCancellation =
    subscription.cancellation_details?.reason === "payment_failed";
  const requireIndividualPlan =
    automaticCancellation || options.requireIndividualPlan === true;
  const item = subscription.items?.data[0];
  // Automatic cleanup is only for one fixed-price individual plan. Team,
  // metered, legacy and unfamiliar subscriptions still need reconciliation.
  if (requireIndividualPlan) {
    const tier = subscriptionTierFromPrice(item?.price);
    if (
      subscription.items?.has_more ||
      subscription.items?.data.length !== 1 ||
      !item?.id ||
      item?.quantity !== 1 ||
      item.price.recurring?.usage_type !== "licensed" ||
      (!["pro", "pro-plus", "ultra"].includes(tier ?? "") &&
        item.price.id !== HACKERAI_PRO_20_MONTHLY_PRICE_ID)
    ) {
      return "not_applicable";
    }
  }
  const invoice = await getCanceledRenewalInvoice(stripe, subscription);
  if (!invoice) return "not_applicable";
  if (invoice.status === "paid") return "paid";
  // A retry after a committed void must still verify that the authentication
  // attempt was canceled, whichever kind of cancellation retired it.
  const alreadyVoided = invoice.status === "void";
  if (
    renewalNeedsReconciliation(
      invoice,
      subscription,
      { automaticCancellation, requireIndividualPlan },
      alreadyVoided,
    )
  ) {
    return "not_applicable";
  }
  if (alreadyVoided) {
    await verifyRetiredRenewal(stripe, invoice);
    return "voided";
  }

  const authenticationIntents = await renewalAuthenticationIntentsToRetire(
    stripe,
    invoice,
  );
  if (!authenticationIntents) return "not_applicable";

  try {
    const voided = await stripe.invoices.voidInvoice(invoice.id);
    if (voided.status !== "void") {
      throw new Error(`Canceled renewal ${invoice.id} was not voided`);
    }
  } catch (error) {
    // Another delivery may have voided it, or payment may have settled between
    // the reads and the write. Operational failures must remain retryable.
    const current = await getCanceledRenewalInvoice(stripe, subscription);
    if (current?.status === "paid") return "paid";
    if (current?.status !== "void") throw error;
  }
  if (authenticationIntents.length > 0) {
    const current = await getCanceledRenewalInvoice(stripe, subscription);
    if (!current) {
      throw new Error(
        `Canceled renewal ${invoice.id} retirement is unverified`,
      );
    }
    await verifyRetiredRenewal(stripe, current, authenticationIntents);
  }
  return "voided";
}

async function verifyRetiredRenewal(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  originalIntents: string[] = [],
): Promise<void> {
  if (
    invoice.status !== "void" ||
    !invoice.status_transitions?.voided_at ||
    invoice.amount_paid !== 0
  ) {
    throw new Error(`Canceled renewal ${invoice.id} retirement is unverified`);
  }
  const problem = await liveRenewalPayment(stripe, invoice, originalIntents);
  if (problem) throw new Error(`Canceled renewal ${invoice.id} ${problem}`);
}

/**
 * Voiding cancels a renewal's payment attempts. Until each one is confirmed
 * canceled, an authentication attempt could still be completed and charge
 * the old renewal.
 */
async function liveRenewalPayment(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  originalIntents: string[] = [],
): Promise<"still has a payment" | "authentication is unverified" | undefined> {
  const payments = await stripe.invoicePayments.list({
    invoice: invoice.id,
    limit: 100,
  });
  if (
    payments.has_more ||
    payments.data.some((payment) => payment.status !== "canceled")
  ) {
    return "still has a payment";
  }
  const intentIds = new Set(originalIntents);
  for (const payment of payments.data) {
    const intentId =
      payment.payment.type === "payment_intent"
        ? stripeObjectId(payment.payment.payment_intent)
        : undefined;
    if (stripeObjectId(payment.invoice) !== invoice.id || !intentId) {
      return "authentication is unverified";
    }
    intentIds.add(intentId);
  }
  for (const intentId of intentIds) {
    const intent = await stripe.paymentIntents.retrieve(intentId);
    if (intent.status !== "canceled") return "authentication is unverified";
  }
  return undefined;
}

/** Explicit recovery for old cancellations whose deletion webhook already ran.
 * No access, invoice payment, refund, or new subscription is created here.
 */
export async function recoverCanceledRenewalsForCheckout(
  stripe: Stripe,
  customerId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const history: Stripe.Subscription[] = [];
  let startingAfter: string | undefined;
  // Discover the complete history before writing anything. A current or
  // incomplete subscription must use its own recovery journey instead.
  for (let page = 0; page < 10; page += 1) {
    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(startingAfter && { starting_after: startingAfter }),
    });
    history.push(...subscriptions.data);
    if (!subscriptions.has_more) break;
    startingAfter = subscriptions.data.at(-1)?.id;
    if (!startingAfter || page === 9) return false;
  }
  if (
    history.some(
      (s) =>
        stripeObjectId(s.customer) !== customerId ||
        !["canceled", "incomplete_expired"].includes(s.status),
    )
  )
    return false;

  for (const snapshot of history) {
    if (
      snapshot.status !== "canceled" ||
      snapshot.cancellation_details?.reason !== "payment_failed" ||
      !snapshot.ended_at ||
      snapshot.ended_at > nowSeconds ||
      nowSeconds - snapshot.ended_at > RECENT_CANCELLATION_SECONDS
    )
      continue;
    const subscription = await stripe.subscriptions.retrieve(snapshot.id);
    if (
      stripeObjectId(subscription.customer) !== customerId ||
      subscription.status !== "canceled" ||
      subscription.cancellation_details?.reason !== "payment_failed" ||
      subscription.ended_at !== snapshot.ended_at
    )
      return false;
    await voidUnpaidCanceledRenewalInvoice(stripe, subscription, {
      requireIndividualPlan: true,
    });
  }
  // Re-read final invoice/refund state. In particular, a payment winning the
  // void race must keep checkout blocked until its financial resolution settles.
  return !(await hasRecentCanceledRenewalAtRisk(
    stripe,
    customerId,
    nowSeconds,
  ));
}

async function hasFullyRefundedInvoicePayment(
  stripe: Stripe,
  invoice: Stripe.Invoice,
): Promise<boolean> {
  const payments = await stripe.invoicePayments.list({
    invoice: invoice.id,
    status: "paid",
    limit: 2,
  });
  const payment = payments.data[0];
  if (
    payments.has_more ||
    payments.data.length !== 1 ||
    !payment ||
    stripeObjectId(payment.invoice) !== invoice.id ||
    payment.amount_paid !== invoice.amount_paid ||
    payment.payment.type !== "payment_intent"
  ) {
    return false;
  }

  const intentId = stripeObjectId(payment.payment.payment_intent);
  if (!intentId) return false;
  const intent = await stripe.paymentIntents.retrieve(intentId);
  const chargeId = stripeObjectId(intent.latest_charge);
  if (!chargeId || intent.status !== "succeeded") return false;
  const charge = await stripe.charges.retrieve(chargeId);
  if (
    charge.amount !== invoice.amount_paid ||
    charge.amount_refunded !== charge.amount ||
    charge.currency !== invoice.currency ||
    stripeObjectId(charge.customer) !== stripeObjectId(invoice.customer)
  ) {
    return false;
  }

  const refunds = await stripe.refunds.list({ charge: chargeId, limit: 100 });
  return (
    !refunds.has_more &&
    refunds.data.length > 0 &&
    refunds.data.every((refund) => refund.status === "succeeded") &&
    refunds.data.reduce((amount, refund) => amount + refund.amount, 0) ===
      charge.amount
  );
}

export async function hasRecentCanceledRenewalAtRisk(
  stripe: Stripe,
  customerId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  let startingAfter: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "canceled",
      limit: 100,
      ...(startingAfter && { starting_after: startingAfter }),
    });

    for (const subscription of subscriptions.data) {
      const endedAt = subscription.ended_at;
      if (
        !endedAt ||
        endedAt > nowSeconds ||
        nowSeconds - endedAt > RECENT_CANCELLATION_SECONDS
      ) {
        continue;
      }

      const invoice = await getCanceledRenewalInvoice(stripe, subscription);
      if (!invoice) continue;
      if (invoice.status === "void") {
        if (await liveRenewalPayment(stripe, invoice)) return true;
        continue;
      }
      if (
        (invoice.status === "open" || invoice.status === "uncollectible") &&
        invoice.amount_remaining > 0
      ) {
        return true;
      }
      if (invoice.status === "paid") {
        // Stripe also finalizes zero/negative proration invoices as paid.
        // They collected no renewal payment that a new checkout could duplicate.
        // A positive invoice settled with customer credit still needs review.
        if (
          invoice.total <= 0 &&
          invoice.amount_due === 0 &&
          invoice.amount_paid === 0 &&
          invoice.amount_remaining === 0
        ) {
          continue;
        }
        if (
          (invoice.status_transitions.paid_at ?? 0) <
          endedAt - PAYMENT_CANCELLATION_RACE_SECONDS
        ) {
          continue;
        }
        if (invoice.metadata?.hackeraiLatePaymentResolution) continue;
        if (await hasFullyRefundedInvoicePayment(stripe, invoice)) continue;
        return true;
      }
    }

    if (!subscriptions.has_more) return false;
    startingAfter = subscriptions.data.at(-1)?.id;
    if (!startingAfter) return true;
  }

  // Stripe history was too large to inspect completely. Stop checkout rather
  // than silently skipping an unresolved payment.
  return true;
}
