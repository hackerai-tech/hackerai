import type Stripe from "stripe";
import type { LifecycleEmailOutcome } from "../lifecycle-email-lookups";

const canceled = (error: string): LifecycleEmailOutcome => ({
  status: "canceled",
  error,
});

/**
 * The renewal invoice while it is still unpaid, or why an email about it must
 * not be sent. Lookup failures throw.
 */
export async function findOpenRenewal(
  stripe: Stripe,
  claim: { customerId: string; subscriptionId: string; invoiceId: string },
): Promise<{ invoice: Stripe.Invoice } | LifecycleEmailOutcome> {
  const [customer, subscription, payments] = await Promise.all([
    stripe.customers.retrieve(claim.customerId),
    stripe.subscriptions.retrieve(claim.subscriptionId, {
      expand: ["latest_invoice"],
    }),
    stripe.invoicePayments.list({
      invoice: claim.invoiceId,
      limit: 100,
      expand: ["data.payment.payment_intent"],
    }),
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
  return { invoice };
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
