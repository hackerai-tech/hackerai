import type Stripe from "stripe";

/**
 * Checkout Session metadata set when Stripe refused the promotions checkbox.
 * Such a session never offered an opt-out, so it gets no reminder.
 */
export const PROMOTIONS_CONSENT_UNAVAILABLE_KEY =
  "promotionsConsentUnavailable";

export type CheckoutRecoveryRequest = {
  sessionId: string;
  userId: string;
  customerId: string;
  requestedPlan: string;
  appUrl: string;
  promotionsConsent?: "opt_in" | "opt_out";
};

/**
 * True when the session was closed on request, not by reaching its expiry.
 * Stripe keeps the original `expires_at`, so the event time tells them apart.
 */
export function closedBeforeExpiry(
  session: Stripe.Checkout.Session,
  eventCreated: number,
): boolean {
  return eventCreated < session.expires_at;
}

/**
 * The reminder for a `checkout.session.expired` event, or null when the
 * session is not an unpaid new subscription started from /api/subscribe.
 * The app URL is the success URL's origin, so each deployment links back to
 * itself. A session closed early was replaced or withdrawn, not abandoned: it
 * only passes on a promotions decline, which applies to the whole account.
 */
export function checkoutRecoveryRequest(
  session: Stripe.Checkout.Session,
  eventCreated: number,
): CheckoutRecoveryRequest | null {
  const metadata = session.metadata ?? {};
  const customerId =
    typeof session.customer === "string"
      ? session.customer
      : session.customer?.id;
  if (
    session.mode !== "subscription" ||
    session.status !== "expired" ||
    session.payment_status === "paid" ||
    metadata.checkoutType !== "new_subscription" ||
    // Only sessions that offered the promotions checkbox. Sessions created
    // before consent collection shipped never gave buyers that choice.
    session.consent_collection?.promotions !== "auto" ||
    metadata[PROMOTIONS_CONSENT_UNAVAILABLE_KEY] === "true" ||
    !metadata.userId ||
    !metadata.requestedPlan ||
    !customerId ||
    !session.success_url
  )
    return null;

  let appUrl: string;
  try {
    appUrl = new URL(session.success_url).origin;
  } catch {
    return null;
  }
  const consent = session.consent?.promotions;
  if (closedBeforeExpiry(session, eventCreated) && consent !== "opt_out")
    return null;
  return {
    sessionId: session.id,
    userId: metadata.userId,
    customerId,
    requestedPlan: metadata.requestedPlan,
    appUrl,
    ...(consent === "opt_in" || consent === "opt_out"
      ? { promotionsConsent: consent as "opt_in" | "opt_out" }
      : {}),
  };
}
