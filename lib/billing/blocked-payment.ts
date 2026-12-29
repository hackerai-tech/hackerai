import type Stripe from "stripe";

/**
 * Stripe refuses to send another charge to a card that already failed for
 * good. That says nothing about the next card the customer enters.
 */
const DEAD_CARD_REASON = "previously_declined_do_not_retry";

/**
 * Did Stripe itself, usually its fraud check, stop this customer's latest
 * payment before it reached the bank? It then usually stops the next one too,
 * whatever the amount, so do not cancel a plan that only a new payment can
 * replace. A later attempt that reaches the bank clears this.
 */
export async function isLatestPaymentBlockedByStripe(
  stripe: Pick<Stripe, "charges">,
  customerId: string,
): Promise<boolean> {
  const charges = await stripe.charges.list({ customer: customerId, limit: 1 });
  const outcome = charges.data[0]?.outcome;
  return outcome?.type === "blocked" && outcome.reason !== DEAD_CARD_REASON;
}
