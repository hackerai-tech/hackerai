import { createHash } from "node:crypto";
import type Stripe from "stripe";
import { createRedisClient } from "../rate-limit/redis";
import { stripeObjectId } from "./subscription-payment-failure";

// Stripe clears last_payment_error on automatic expiry. Keep only the time and
// kind of the last attempt for this exact session and intent, never card data.
function historyKey(
  session: Stripe.Checkout.Session,
  intent: Stripe.PaymentIntent,
) {
  const hash = createHash("sha256")
    .update(
      [
        session.livemode,
        session.id,
        intent.id,
        stripeObjectId(session.customer),
        session.metadata?.userId,
        session.metadata?.workOSOrganizationId,
      ].join("\0"),
    )
    .digest("hex");
  return `checkout-auth:v1:${hash}`;
}

/** Only called after signature, ownership and Stripe linkage checks. */
export async function rememberCheckoutAttempt(
  session: Stripe.Checkout.Session,
  intent: Stripe.PaymentIntent,
  event: Stripe.Event,
) {
  if (
    ![
      "pro-monthly-plan",
      "pro-plus-monthly-plan",
      "ultra-monthly-plan",
    ].includes(session.metadata?.requestedPlan ?? "") ||
    !session.metadata?.workOSOrganizationId ||
    event.type === "payment_intent.canceled"
  )
    return;
  const redis = createRedisClient();
  if (!redis) return;
  const failure = intent.last_payment_error;
  const auth =
    event.type === "payment_intent.payment_failed" &&
    intent.status === "requires_payment_method" &&
    intent.amount_received === 0 &&
    !intent.latest_charge &&
    !failure?.charge &&
    failure?.code === "payment_intent_authentication_failure" &&
    !failure.decline_code;
  const key = historyKey(session, intent);
  // GT handles out-of-order webhooks. On a same-second tie the reverse
  // lexicographic order puts "other" ahead of "auth", so we fail closed.
  await redis
    .multi()
    .zadd(
      key,
      { gt: true },
      { score: event.created, member: auth ? "auth" : "other" },
    )
    .expire(key, 7 * 24 * 60 * 60)
    .exec();
}

export async function expiredAfterAuthenticationFailure(
  session: Stripe.Checkout.Session,
  intent: Stripe.PaymentIntent,
): Promise<boolean> {
  if (
    session.status !== "expired" ||
    intent.status !== "canceled" ||
    intent.cancellation_reason !== "automatic" ||
    intent.last_payment_error ||
    intent.latest_charge
  )
    return false;
  const redis = createRedisClient();
  if (!redis) return false;
  const [latest] = await redis.zrange<string[]>(
    historyKey(session, intent),
    0,
    0,
    { rev: true },
  );
  return latest === "auth";
}
