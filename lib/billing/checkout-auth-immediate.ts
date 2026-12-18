import { createHash } from "node:crypto";
import type Stripe from "stripe";
import { v5 as uuidv5 } from "uuid";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "../posthog/server";
import { IMMEDIATE_FLAG, markImmediateFailure } from "./checkout-auth-marker";
import { attemptFor, trustedCheckoutOrigin } from "./checkout-auth-retry";
import {
  findCheckoutAuthRecovery,
  paymentAttempt,
} from "./checkout-auth-recovery";
import {
  PROMOTIONS_CONSENT_UNAVAILABLE_KEY,
  type CheckoutRecoveryRequest,
} from "./checkout-recovery";
import { stripeObjectId } from "./subscription-payment-failure";

type Enqueue = (
  args: CheckoutRecoveryRequest & {
    earlyAuth?: { failedAt: number; attempt: string };
  },
) => Promise<{ queued: boolean; reason?: string }>;

// Only invoked with an authenticated webhook and the unique subscription
// Checkout session linked to that event's PaymentIntent.
export async function handleImmediateFailure(
  stripe: Stripe,
  event: Stripe.PaymentIntentPaymentFailedEvent,
  session: Stripe.Checkout.Session,
  enqueue: Enqueue,
) {
  const userId = session.metadata?.userId;
  const customerId = stripeObjectId(session.customer);
  const failedAt = event.created * 1000;
  if (
    !userId ||
    !customerId ||
    !session.metadata?.workOSOrganizationId ||
    ![
      "pro-monthly-plan",
      "pro-plus-monthly-plan",
      "ultra-monthly-plan",
    ].includes(session.metadata.requestedPlan)
  )
    return;
  const variant = await getPostHogFeatureFlagVariantForUser(
    IMMEDIATE_FLAG,
    userId,
    { sendFeatureFlagEvents: false },
  );
  if (variant !== "control" && variant !== "test") return;
  const recovery = await findCheckoutAuthRecovery(stripe, {
    userId,
    customerId,
    expectedSessionId: session.id,
    organizationId: session.metadata.workOSOrganizationId,
  });
  if (
    !recovery ||
    recovery.status !== "open" ||
    recovery.paymentAttempt !== paymentAttempt(event.data.object)
  )
    return;
  const appUrl = trustedCheckoutOrigin(recovery);
  if (!appUrl) return;
  const current = recovery.session;
  const consent = current.consent?.promotions;
  // Persist the opt-out even if the optional return cache is offline.
  const request = {
    sessionId: session.id,
    customerId,
    userId,
    requestedPlan: recovery.plan,
    appUrl,
  };
  if (consent === "opt_out" || session.consent?.promotions === "opt_out") {
    await enqueue({ ...request, promotionsConsent: "opt_out" });
  }
  const attempt = attemptFor(userId, customerId, recovery);
  if (!(await markImmediateFailure(userId, failedAt, { attempt, variant })))
    return;
  const permitted =
    consent === "opt_in" &&
    session.consent?.promotions === "opt_in" &&
    current.consent_collection?.promotions === "auto" &&
    current.metadata?.[PROMOTIONS_CONSENT_UNAVAILABLE_KEY] !== "true";
  const exposureId = "checkout-auth-immediate:" + event.id;
  phLogger.event("checkout_auth_immediate_exposure", {
    userId,
    eventUuid: uuidv5(exposureId, uuidv5.URL),
    $insert_id: exposureId,
    [`$feature/${IMMEDIATE_FLAG}`]: variant,
    variant,
    requested_plan: recovery.plan,
    early_opt_in: permitted,
  });
  if (!permitted || variant !== "test" || Date.now() - failedAt > 7 * 60_000)
    return;
  const result = await enqueue({
    ...request,
    promotionsConsent: "opt_in",
    earlyAuth: {
      failedAt,
      attempt: createHash("sha256")
        .update(recovery.paymentAttempt)
        .digest("hex"),
    },
  });
  phLogger.info("checkout_auth_immediate_queued", {
    queued: result.queued,
    reason: result.reason,
  });
}
