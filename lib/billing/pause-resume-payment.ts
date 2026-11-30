import type Stripe from "stripe";

import { CURRENT_SUBSCRIPTION_STATUSES } from "@/lib/billing/current-subscription";
import { PAUSE_RESUME_CHECKOUT_TYPE } from "@/lib/billing/retention-offers";
import {
  invoiceSubscriptionId,
  stripeObjectId,
} from "@/lib/billing/subscription-payment-failure";

/**
 * Stripe-side rules for a customer-confirmed ("Resume now") pause resume.
 *
 * The manual path creates the original price as a `default_incomplete`
 * subscription and sends the customer to Stripe's hosted invoice page, so
 * nothing is charged until they confirm. An unpaid incomplete subscription
 * never counts as resumed or superseded: only a paid (active) one does.
 */

/** The pause fields these checks read; a Convex pause record satisfies it. */
export type PauseResumeTarget = {
  id: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  stripePriceId: string;
  quantity: number;
};

/**
 * Stripe expires an unpaid `default_incomplete` first invoice after about 23
 * hours. Automatic resume waits this long after the subscription was created
 * before it may create a replacement, so the two can never both be payable.
 */
export const PAUSE_RESUME_PAYMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Lower bound so an overdue Stripe expiry cannot make the cron spin hourly. */
export const PAUSE_RESUME_PAYMENT_RECHECK_MS = 6 * 60 * 60 * 1000;
/**
 * Automatic resume retries a transient read failure, or rechecks an
 * unconfirmed saved-card create under its original key, after this long. It
 * leaves many hourly cron runs inside the key's replay horizon.
 */
export const PAUSE_RESUME_TRANSIENT_RETRY_MS = 60 * 60 * 1000;

export const PAUSE_RESUME_PAYMENT_MESSAGES = {
  unconfirmedRequest:
    "Stripe hasn’t confirmed your restart. Contact support so we can check the payment before you try again.",
  paymentPageUnavailable:
    "The payment page is unavailable right now. Try again shortly.",
  paymentProcessing:
    "Your payment is still processing. Refresh in a moment to see your plan.",
  otherPaymentPending:
    "Another plan payment is still pending. Try again after it completes or expires.",
  otherPlanActive:
    "Another plan is already active on this account. Refresh to see it.",
  resumeFailed: "We couldn't start your plan payment. Try again shortly.",
  restartCanceled:
    "Your restarted plan was canceled. Resume again to start a new plan payment.",
} as const;

const ENTITLED_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  "active",
  "trialing",
]);

export async function listCustomerSubscriptions(
  stripe: Stripe,
  customerId: string,
): Promise<Stripe.Subscription[]> {
  const result: Stripe.Subscription[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(startingAfter && { starting_after: startingAfter }),
    });
    result.push(...page.data);
    if (!page.has_more) return result;
    const lastId = page.data.at(-1)?.id;
    if (!lastId || lastId === startingAfter)
      throw new Error("Incomplete Stripe subscription history");
    startingAfter = lastId;
  }
}

/** A subscription this pause's resume flow created (never the paused one). */
export function isOwnPauseResumeSubscription(
  subscription: Stripe.Subscription,
  pause: PauseResumeTarget,
): boolean {
  return (
    subscription.id !== pause.stripeSubscriptionId &&
    stripeObjectId(subscription.customer) === pause.stripeCustomerId &&
    subscription.metadata?.hackeraiPauseId === pause.id &&
    subscription.metadata?.checkoutType === PAUSE_RESUME_CHECKOUT_TYPE
  );
}

function hasOriginalPlan(
  subscription: Stripe.Subscription,
  pause: PauseResumeTarget,
): boolean {
  const items = subscription.items?.data ?? [];
  const item = items[0];
  return (
    items.length === 1 &&
    item?.price?.id === pause.stripePriceId &&
    (item.quantity ?? 1) === pause.quantity
  );
}

/** A paid, entitled resume subscription for exactly the paused plan. */
export function isPaidPauseResumeSubscription(
  subscription: Stripe.Subscription,
  pause: PauseResumeTarget,
): boolean {
  return (
    ENTITLED_STATUSES.has(subscription.status) &&
    isOwnPauseResumeSubscription(subscription, pause) &&
    hasOriginalPlan(subscription, pause)
  );
}

export type PauseResumeSubscriptionState =
  /** A live subscription already carries this pause (earlier attempt or payment). */
  | { kind: "resumed"; subscription: Stripe.Subscription }
  /** Another live subscription replaced the paused plan. */
  | { kind: "superseded"; subscription: Stripe.Subscription }
  /** This pause's first invoice is still unpaid. */
  | { kind: "payment_pending"; subscription: Stripe.Subscription }
  /** Proceeding could double-bill; wait until the other subscription settles. */
  | {
      kind: "conflict";
      reason: "other_payment_pending" | "other_plan_active";
      subscription: Stripe.Subscription;
    }
  | { kind: "none" };

/**
 * Decide what the customer's existing subscriptions mean for this pause.
 * `subscriptions` must come from a list scoped to the pause's customer.
 */
export function classifyPauseResumeSubscriptions(
  subscriptions: readonly Stripe.Subscription[],
  pause: PauseResumeTarget,
): PauseResumeSubscriptionState {
  const scoped = subscriptions.filter(
    (subscription) =>
      stripeObjectId(subscription.customer) === pause.stripeCustomerId,
  );
  const live = scoped.filter((subscription) =>
    CURRENT_SUBSCRIPTION_STATUSES.has(subscription.status),
  );
  const ownLive = live.find((subscription) =>
    isPaidPauseResumeSubscription(subscription, pause),
  );
  if (ownLive) return { kind: "resumed", subscription: ownLive };

  const pending = scoped.filter(
    (subscription) => subscription.status === "incomplete",
  );
  const ownPending = pending.find((subscription) =>
    isOwnPauseResumeSubscription(subscription, pause),
  );
  const otherLive = live[0];
  if (otherLive) {
    // Superseding would leave this pause's open invoice payable alongside
    // the other plan. Wait for it to expire instead.
    return ownPending ||
      otherLive.id === pause.stripeSubscriptionId ||
      !ENTITLED_STATUSES.has(otherLive.status)
      ? {
          kind: "conflict",
          reason: "other_plan_active",
          subscription: ownPending ?? otherLive,
        }
      : { kind: "superseded", subscription: otherLive };
  }
  if (ownPending) return { kind: "payment_pending", subscription: ownPending };

  const otherPending = pending[0];
  if (otherPending) {
    return {
      kind: "conflict",
      reason: "other_payment_pending",
      subscription: otherPending,
    };
  }
  return { kind: "none" };
}

/** Only Stripe's hosted invoice origin may be handed to the browser. */
export function trustedHostedInvoiceUrl(
  url: string | null | undefined,
): string | undefined {
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "invoice.stripe.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return undefined;
  }
  return url;
}

export type PendingResumePayment =
  | { status: "payable"; paymentUrl: string; invoiceId: string }
  /** Stripe recorded payment; the subscription becomes active momentarily. */
  | { status: "processing"; invoiceId: string }
  | { status: "unavailable"; reason: string };

/** Whether this pause's incomplete subscription can be paid on Stripe's page. */
export function pendingResumePayment(
  subscription: Stripe.Subscription,
  invoice: Stripe.Invoice | undefined,
  pause: PauseResumeTarget,
): PendingResumePayment {
  if (
    subscription.status !== "incomplete" ||
    !isOwnPauseResumeSubscription(subscription, pause)
  ) {
    return { status: "unavailable", reason: "subscription_not_pending" };
  }
  if (!hasOriginalPlan(subscription, pause)) {
    return { status: "unavailable", reason: "plan_mismatch" };
  }
  if (
    !invoice?.id ||
    stripeObjectId(subscription.latest_invoice) !== invoice.id ||
    stripeObjectId(invoice.customer) !== pause.stripeCustomerId ||
    invoiceSubscriptionId(invoice) !== subscription.id ||
    invoice.billing_reason !== "subscription_create"
  ) {
    return { status: "unavailable", reason: "invoice_mismatch" };
  }
  if (invoice.status === "paid") {
    return { status: "processing", invoiceId: invoice.id };
  }
  if (
    invoice.status !== "open" ||
    invoice.collection_method !== "charge_automatically" ||
    !(invoice.amount_remaining > 0)
  ) {
    return { status: "unavailable", reason: "invoice_not_payable" };
  }
  const paymentUrl = trustedHostedInvoiceUrl(invoice.hosted_invoice_url);
  if (!paymentUrl) {
    return { status: "unavailable", reason: "untrusted_payment_url" };
  }
  return { status: "payable", paymentUrl, invoiceId: invoice.id };
}

/**
 * Earliest time automatic resume may act again while `subscription`'s first
 * invoice could still be paid. Never earlier than the recheck floor.
 */
export function pendingPaymentHoldUntil(
  subscription: Stripe.Subscription,
  now: number,
): number {
  const createdMs =
    typeof subscription.created === "number" && subscription.created > 0
      ? subscription.created * 1000
      : now;
  return Math.max(
    createdMs + PAUSE_RESUME_PAYMENT_WINDOW_MS,
    now + PAUSE_RESUME_PAYMENT_RECHECK_MS,
  );
}

/** An open Checkout that could start another subscription for the customer. */
export function isOpenSubscriptionCheckout(
  session: Stripe.Checkout.Session,
): boolean {
  return session.mode === "subscription" && session.status === "open";
}

/** Earliest time automatic resume may act again while `session` is open. */
export function openCheckoutHoldUntil(
  session: Stripe.Checkout.Session,
  now: number,
): number {
  const expiresMs =
    typeof session.expires_at === "number" ? session.expires_at * 1000 : 0;
  return Math.max(expiresMs, now + PAUSE_RESUME_PAYMENT_RECHECK_MS);
}

/**
 * Original price and quantity, collected on Stripe's hosted invoice page.
 * Deliberately no `default_payment_method`: the card the customer confirms
 * becomes the subscription default instead of the card saved before pausing.
 */
export function customerConfirmedResumeParams(
  pause: PauseResumeTarget,
  metadata: Stripe.MetadataParam,
): Stripe.SubscriptionCreateParams {
  return {
    customer: pause.stripeCustomerId,
    items: [{ price: pause.stripePriceId, quantity: pause.quantity }],
    collection_method: "charge_automatically",
    payment_behavior: "default_incomplete",
    payment_settings: {
      payment_method_types: ["card"],
      save_default_payment_method: "on_subscription",
    },
    expand: ["latest_invoice"],
    metadata,
  };
}
