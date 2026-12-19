import type Stripe from "stripe";
import { expiredAfterAuthenticationFailure } from "./checkout-auth-history";
// Shared by Next server actions and Convex Node actions: no Next imports, and
// relative paths because the Convex bundler does not use the app's alias.
import { PRICING, type PricingTier } from "../pricing/config";
import {
  paymentFailureGroup,
  stripeObjectId,
} from "./subscription-payment-failure";

const RECOVERY_PLANS = {
  "pro-monthly-plan": "pro",
  "pro-plus-monthly-plan": "pro-plus",
  "ultra-monthly-plan": "ultra",
} as const satisfies Record<string, PricingTier>;

export type CheckoutAuthRecoveryPlan = keyof typeof RECOVERY_PLANS;

export type CheckoutAuthRecoveryInput = {
  userId: string;
  customerId: string;
  /** Required unless expectedSessionId is given; binds the payer's organization. */
  organizationId?: string;
  /** Required unless organizationId is given; binds one exact Checkout Session. */
  expectedSessionId?: string;
  nowSeconds?: number;
};

/** Server-only: contains Stripe identifiers and the hosted Checkout URL. */
export type CheckoutAuthRecovery = {
  session: Stripe.Checkout.Session;
  plan: CheckoutAuthRecoveryPlan;
  amountCents: number;
  sessionId: string;
  paymentAttempt: string;
  status: "open" | "expired";
  /** Hosted Checkout URL while the session is open; null once expired. */
  url: string | null;
  priceId: string;
  successUrl: string | null;
  cancelUrl: string | null;
};

const RECOVERY_WINDOW_SECONDS = 7 * 24 * 60 * 60;
const USER_ID_PATTERN = /^user_[A-Za-z0-9]+$/;
const AUTHENTICATION_CODES = new Set([
  "authentication_required",
  "payment_intent_authentication_failure",
]);
// The generic wrapper code issuers attach to an authentication decline.
const COMPATIBLE_DECLINE_CODES = new Set(["card_declined"]);
const ACCEPTED_RISK_LEVELS = new Set(["normal", "not_assessed"]);

function isRecoveryPlan(value: unknown): value is CheckoutAuthRecoveryPlan {
  return typeof value === "string" && Object.hasOwn(RECOVERY_PLANS, value);
}

function monthlyAmountCents(plan: CheckoutAuthRecoveryPlan): number {
  return PRICING[RECOVERY_PLANS[plan]].monthly * 100;
}

/** The exact current public monthly Price for a personal plan. */
function isCurrentMonthlyPrice(
  price: Stripe.Price,
  plan: CheckoutAuthRecoveryPlan,
  livemode: boolean,
): boolean {
  return (
    price.active &&
    price.livemode === livemode &&
    price.lookup_key === plan &&
    price.currency === "usd" &&
    price.unit_amount === monthlyAmountCents(plan) &&
    price.billing_scheme === "per_unit" &&
    price.type === "recurring" &&
    price.recurring?.interval === "month" &&
    price.recurring.interval_count === 1 &&
    price.recurring.usage_type === "licensed"
  );
}

/** A personal new-subscription session this user started and has not paid. */
function sessionCandidate(
  session: Stripe.Checkout.Session,
  input: CheckoutAuthRecoveryInput,
  nowSeconds: number,
): { plan: CheckoutAuthRecoveryPlan; amountCents: number } | null {
  const metadata = session.metadata ?? {};
  const plan = metadata.requestedPlan;
  if (!isRecoveryPlan(plan)) return null;
  const amountCents = monthlyAmountCents(plan);
  const statusAllowed =
    (session.status === "open" &&
      session.expires_at > nowSeconds &&
      typeof session.url === "string") ||
    session.status === "expired";
  if (
    !statusAllowed ||
    (input.expectedSessionId && session.id !== input.expectedSessionId) ||
    session.mode !== "subscription" ||
    session.payment_status !== "unpaid" ||
    stripeObjectId(session.customer) !== input.customerId ||
    metadata.checkoutType !== "new_subscription" ||
    metadata.userId !== input.userId ||
    !metadata.workOSOrganizationId ||
    (input.organizationId &&
      metadata.workOSOrganizationId !== input.organizationId) ||
    (metadata.resolvedPriceLookupKey ?? plan) !== plan ||
    (metadata.checkoutQuantity ?? "1") !== "1" ||
    session.created > nowSeconds ||
    nowSeconds - session.created > RECOVERY_WINDOW_SECONDS ||
    session.currency !== "usd" ||
    session.amount_subtotal !== amountCents ||
    session.amount_total !== amountCents
  ) {
    return null;
  }

  const lineItems = session.line_items;
  const item = lineItems?.data[0];
  if (
    !lineItems ||
    lineItems.has_more ||
    lineItems.data.length !== 1 ||
    !item ||
    item.quantity !== 1 ||
    item.currency !== "usd" ||
    item.amount_subtotal !== amountCents ||
    item.amount_total !== amountCents ||
    !item.price?.id
  ) {
    return null;
  }
  return { plan, amountCents };
}

function failureValues(...values: Array<string | null | undefined>): string[] {
  return values
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toLowerCase());
}

/**
 * Only an explicit, settled authentication failure qualifies. Pending action,
 * processing, success, risk outcomes, and any other decline reason do not.
 */
async function isSettledAuthenticationFailure(
  intent: Stripe.PaymentIntent,
  session: Stripe.Checkout.Session,
  amountCents: number,
): Promise<boolean> {
  const allowedStatuses: Stripe.PaymentIntent.Status[] =
    session.status === "open"
      ? ["requires_payment_method"]
      : ["requires_payment_method", "canceled"];
  if (
    !allowedStatuses.includes(intent.status) ||
    stripeObjectId(intent.customer) !== stripeObjectId(session.customer) ||
    intent.livemode !== session.livemode ||
    intent.created < session.created ||
    intent.created > session.expires_at ||
    intent.currency !== "usd" ||
    intent.amount !== amountCents ||
    intent.amount_received !== 0
  ) {
    return false;
  }

  const error = intent.last_payment_error ?? undefined;
  // An unexpanded charge cannot be checked for success or risk.
  if (typeof intent.latest_charge === "string") return false;
  const charge = intent.latest_charge ?? undefined;
  if (!error && !charge)
    return expiredAfterAuthenticationFailure(session, intent);
  if (error?.charge && !charge) return false;
  const errorChargeId = stripeObjectId(error?.charge);
  // The recorded error must describe the latest charge, not an earlier one.
  if (charge && errorChargeId && charge.id !== errorChargeId) return false;

  if (charge) {
    const outcome = charge.outcome;
    if (
      charge.status !== "failed" ||
      charge.paid ||
      charge.captured ||
      charge.amount_captured !== 0 ||
      charge.disputed ||
      !outcome ||
      outcome.type !== "issuer_declined" ||
      !ACCEPTED_RISK_LEVELS.has(outcome.risk_level ?? "")
    ) {
      return false;
    }
  }

  const errorValues = failureValues(error?.code, error?.decline_code);
  const chargeValues = failureValues(
    charge?.failure_code,
    charge?.outcome?.reason,
  );
  const values = [...errorValues, ...chargeValues];
  if (
    !values.some((value) => AUTHENTICATION_CODES.has(value)) ||
    !values.every(
      (value) =>
        AUTHENTICATION_CODES.has(value) || COMPATIBLE_DECLINE_CODES.has(value),
    )
  ) {
    return false;
  }
  // Each source must independently classify as an authentication failure
  // (or carry only the generic decline wrapper) under the shared grouping.
  const groups = [
    error &&
      paymentFailureGroup({
        failureCode: error.code,
        declineCode: error.decline_code,
      }),
    charge &&
      paymentFailureGroup({
        failureCode: charge.failure_code,
        outcomeType: charge.outcome?.type,
        outcomeReason: charge.outcome?.reason,
      }),
  ].filter((group): group is string => Boolean(group));
  return (
    groups.includes("authentication_failed") &&
    groups.every(
      (group) => group === "authentication_failed" || group === "card_declined",
    )
  );
}

function isOwnedActiveCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
  session: Stripe.Checkout.Session,
): boolean {
  if ("deleted" in customer && customer.deleted) return false;
  const active = customer as Stripe.Customer;
  const blocked = active.metadata?.blocked;
  return (
    active.id === stripeObjectId(session.customer) &&
    active.livemode === session.livemode &&
    (!blocked || blocked === "false") &&
    Boolean(active.metadata?.workOSOrganizationId) &&
    active.metadata.workOSOrganizationId ===
      session.metadata?.workOSOrganizationId
  );
}

// A second try can reuse a Checkout session and even a PaymentIntent.
// Bind the offer to the failure we actually saw. This stays server-side.
export function paymentAttempt(intent: Stripe.PaymentIntent): string {
  const error = intent.last_payment_error;
  return [
    intent.id,
    intent.status,
    stripeObjectId(intent.latest_charge),
    stripeObjectId(error?.payment_method),
    error?.code,
    error?.decline_code,
  ].join("\0");
}

/**
 * Finds the customer's latest unpaid personal monthly Checkout Session when its
 * latest payment attempt failed authentication, within seven days. Read-only:
 * never creates, updates, or expires Stripe objects. Returns null for anything
 * ineligible or ambiguous; Stripe request failures propagate to the caller.
 */
export async function findCheckoutAuthRecovery(
  stripe: Stripe,
  input: CheckoutAuthRecoveryInput,
): Promise<CheckoutAuthRecovery | null> {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    !USER_ID_PATTERN.test(input.userId) ||
    !input.customerId.startsWith("cus_") ||
    (!input.organizationId && !input.expectedSessionId)
  ) {
    return null;
  }

  const latestIntent = async () =>
    (
      await stripe.paymentIntents.list({
        customer: input.customerId,
        limit: 1,
        expand: ["data.latest_charge"],
      })
    ).data[0];
  const [sessions, intent] = await Promise.all([
    stripe.checkout.sessions.list({
      customer: input.customerId,
      limit: 1,
      expand: ["data.line_items"],
    }),
    latestIntent(),
  ]);
  const session = sessions.data[0];
  if (!session || !intent) return null;
  const candidate = sessionCandidate(session, input, nowSeconds);
  if (
    !candidate ||
    !(await isSettledAuthenticationFailure(
      intent,
      session,
      candidate.amountCents,
    ))
  ) {
    return null;
  }

  const [linkedSessions, customer, subscriptions, prices, openSessions] =
    await Promise.all([
      // Subscription-mode sessions do not reliably expose payment_intent.
      stripe.checkout.sessions.list({ payment_intent: intent.id, limit: 2 }),
      stripe.customers.retrieve(input.customerId),
      // Without a status filter Stripe returns every non-canceled subscription.
      stripe.subscriptions.list({ customer: input.customerId, limit: 10 }),
      stripe.prices.list({
        lookup_keys: [candidate.plan],
        active: true,
        limit: 10,
      }),
      stripe.checkout.sessions.list({
        customer: input.customerId,
        status: "open",
        limit: 2,
      }),
    ]);

  if (
    openSessions.has_more ||
    (session.status === "open"
      ? openSessions.data.length !== 1 || openSessions.data[0].id !== session.id
      : openSessions.data.length !== 0) ||
    linkedSessions.has_more ||
    linkedSessions.data.length !== 1 ||
    linkedSessions.data[0].id !== session.id ||
    !isOwnedActiveCustomer(customer, session) ||
    subscriptions.has_more ||
    subscriptions.data.some(
      (subscription) =>
        subscription.status !== "canceled" &&
        subscription.status !== "incomplete_expired",
    )
  ) {
    return null;
  }

  const matchingPrices = prices.data.filter(
    (price) => price.lookup_key === candidate.plan,
  );
  const price = matchingPrices[0];
  if (
    prices.has_more ||
    matchingPrices.length !== 1 ||
    !isCurrentMonthlyPrice(price, candidate.plan, session.livemode) ||
    session.line_items?.data[0]?.price?.id !== price.id
  ) {
    return null;
  }

  // An open session may have moved to a new attempt or bank challenge
  // while we checked the price and customer. Canceled intents are terminal.
  const attempt = paymentAttempt(intent);
  if (intent.status !== "canceled") {
    const fresh = await latestIntent();
    if (
      !fresh ||
      paymentAttempt(fresh) !== attempt ||
      !(await isSettledAuthenticationFailure(
        fresh,
        session,
        candidate.amountCents,
      ))
    )
      return null;
  }

  return {
    session,
    plan: candidate.plan,
    amountCents: candidate.amountCents,
    sessionId: session.id,
    paymentAttempt: attempt,
    status: session.status === "open" ? "open" : "expired",
    url: session.status === "open" ? session.url : null,
    priceId: price.id,
    successUrl: session.success_url,
    cancelUrl: session.cancel_url,
  };
}
