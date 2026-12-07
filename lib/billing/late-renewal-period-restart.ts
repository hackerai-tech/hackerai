import type Stripe from "stripe";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { stripeObjectId } from "./subscription-payment-failure";

/**
 * A renewal that is paid late used to buy a shortened period: Stripe keeps the
 * original billing date, so a customer who was blocked for two weeks paid the
 * full price for the remaining two. When such a renewal is recovered, restart
 * the billing period at the recovery time so the payment buys a full period.
 *
 * Stripe cannot move a billing date without invoicing. Resetting the anchor
 * bills the blocked days a second time: immediately as a proration in classic
 * billing mode, or as an extra line on the next renewal in flexible mode. A
 * customer balance credit of exactly that amount is created first, so the
 * customer pays nothing now and the regular price at the new renewal date.
 * See docs/payment-method-recovery.md.
 */
export const LATE_RENEWAL_RESTART_FLAG = "late-renewal-period-restart";

/** Shorter delays are ordinary retry latency and are left on the old date. */
export const LATE_RENEWAL_RESTART_MIN_DELAY_SECONDS = 3 * 24 * 60 * 60;

/** A delayed webhook must not restart the period long after access returned. */
const MAX_RESTART_LAG_AFTER_PAYMENT_SECONDS = 6 * 60 * 60;

/** Stripe redelivers a failed webhook for up to three days. */
const RESTART_MARKER_REDELIVERY_WINDOW_SECONDS = 3 * 24 * 60 * 60;

const SOURCE_INVOICE_KEY = "hackeraiLateRenewalRestartInvoice";
const RESTARTED_AT_KEY = "hackeraiLateRenewalRestartedAt";

const CREDIT_TOLERANCE_CENTS = 5;
const CREDIT_TOLERANCE_RATIO = 0.01;

export type LateRenewalRestartPlan =
  | {
      kind: "restart";
      billingMode: "classic" | "flexible";
      lateSeconds: number;
      expectedCreditCents: number;
    }
  | { kind: "skip"; reason: string };

export type LateRenewalRestartResult =
  | {
      kind: "restarted";
      subscription: Stripe.Subscription;
      billingMode: "classic" | "flexible";
      lateSeconds: number;
      creditCents: number;
    }
  | { kind: "already_restarted" }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string; creditOutstanding: boolean };

type RestartInput = {
  subscription: Stripe.Subscription;
  invoice: Stripe.Invoice;
  customerId: string;
  /** Period of the invoice's recurring line, in seconds. */
  invoicePeriod: { startSeconds?: number; endSeconds?: number };
  nowSeconds: number;
};

const restartSourceInvoiceId = (
  subscription: Stripe.Subscription,
): string | undefined => {
  const value = subscription.metadata?.[SOURCE_INVOICE_KEY];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/**
 * True while Stripe may still redeliver the recovered invoice's paid event
 * after a restart. In classic billing mode the restart creates a newer
 * invoice, so the recovered invoice is no longer the subscription's latest.
 */
export function wasRecentlyRestartedFromInvoice(
  subscription: Stripe.Subscription,
  invoiceId: string,
  nowSeconds: number,
): boolean {
  if (restartSourceInvoiceId(subscription) !== invoiceId) return false;
  const restartedAt = Number(subscription.metadata?.[RESTARTED_AT_KEY]);
  return (
    Number.isFinite(restartedAt) &&
    restartedAt > 0 &&
    nowSeconds - restartedAt <= RESTART_MARKER_REDELIVERY_WINDOW_SECONDS
  );
}

/** Decide from Stripe facts alone whether this paid renewal qualifies. */
export function planLateRenewalRestart({
  subscription,
  invoice,
  customerId,
  invoicePeriod,
  nowSeconds,
}: RestartInput): LateRenewalRestartPlan {
  const skip = (reason: string): LateRenewalRestartPlan => ({
    kind: "skip",
    reason,
  });

  if (invoice.billing_reason !== "subscription_cycle") {
    return skip("not_a_renewal");
  }
  const periodStart = invoicePeriod.startSeconds;
  const periodEnd = invoicePeriod.endSeconds;
  if (
    typeof periodStart !== "number" ||
    typeof periodEnd !== "number" ||
    periodEnd <= periodStart
  ) {
    return skip("invoice_period_unknown");
  }
  const lateSeconds = nowSeconds - periodStart;
  if (lateSeconds < LATE_RENEWAL_RESTART_MIN_DELAY_SECONDS) {
    return skip("not_late");
  }
  // Everything below is a late renewal that is deliberately left alone.
  if (nowSeconds >= periodEnd) return skip("period_already_over");
  const paidAt = invoice.status_transitions?.paid_at;
  if (
    typeof paidAt !== "number" ||
    nowSeconds - paidAt > MAX_RESTART_LAG_AFTER_PAYMENT_SECONDS
  ) {
    return skip("stale_delivery");
  }
  if (invoice.status !== "paid" || invoice.total <= 0) {
    return skip("invoice_not_paid");
  }
  if (
    stripeObjectId(invoice.customer) !== customerId ||
    stripeObjectId(subscription.customer) !== customerId
  ) {
    return skip("customer_mismatch");
  }
  if (subscription.status !== "active") return skip("subscription_not_active");
  if (stripeObjectId(subscription.latest_invoice) !== invoice.id) {
    return skip("invoice_not_current");
  }
  if (subscription.collection_method !== "charge_automatically") {
    return skip("manual_collection");
  }
  if (subscription.cancel_at_period_end || subscription.cancel_at) {
    return skip("cancellation_scheduled");
  }
  if (subscription.pause_collection) return skip("collection_paused");
  if (subscription.schedule) return skip("subscription_schedule");
  if (subscription.pending_update) return skip("pending_update");
  if (subscription.trial_end && subscription.trial_end > nowSeconds) {
    return skip("trialing");
  }

  const items = subscription.items;
  const item = items?.data[0];
  if (!item || items.has_more || items.data.length !== 1) {
    return skip("items_ambiguous");
  }
  const recurring = item.price?.recurring;
  if (
    recurring?.interval !== "month" ||
    (recurring.interval_count ?? 1) !== 1
  ) {
    return skip("not_monthly");
  }
  if (
    item.current_period_start !== periodStart ||
    item.current_period_end !== periodEnd
  ) {
    return skip("period_mismatch");
  }
  const billingModeType: string | undefined = subscription.billing_mode?.type;
  const billingMode =
    billingModeType === "classic" || billingModeType === "flexible"
      ? billingModeType
      : undefined;
  if (!billingMode) return skip("billing_mode_unknown");

  return {
    kind: "restart",
    billingMode,
    lateSeconds,
    expectedCreditCents: Math.round(
      (invoice.total * lateSeconds) / (periodEnd - periodStart),
    ),
  };
}

const withinTolerance = (actual: number, expected: number): boolean =>
  Math.abs(actual - expected) <=
  Math.max(CREDIT_TOLERANCE_CENTS, expected * CREDIT_TOLERANCE_RATIO);

const errorReason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Restart the billing period of a renewal that was recovered late.
 *
 * Never throws: the caller has already restored paid access, and a failed
 * restart only leaves the customer on the old billing date.
 */
export async function restartPeriodAfterLateRenewal(
  stripe: Stripe,
  input: RestartInput,
): Promise<LateRenewalRestartResult> {
  const { subscription, invoice, customerId } = input;
  if (restartSourceInvoiceId(subscription) === invoice.id) {
    return { kind: "already_restarted" };
  }
  const plan = planLateRenewalRestart(input);
  if (plan.kind === "skip") return { kind: "skipped", reason: plan.reason };

  let creditCents: number;
  let attempt: number;
  let creditStanding: boolean;
  try {
    const preview = await stripe.invoices.createPreview({
      customer: customerId,
      subscription: subscription.id,
      subscription_details: {
        billing_cycle_anchor: "now",
        proration_behavior: "create_prorations",
      },
    });
    if (preview.currency !== invoice.currency) {
      return { kind: "skipped", reason: "currency_mismatch" };
    }
    // A customer who already owes a balance would be charged it by the reset.
    if (preview.starting_balance > 0) {
      return { kind: "skipped", reason: "customer_owes_balance" };
    }
    // Classic mode invoices the proration now. Flexible mode adds the blocked
    // days to the next renewal, on top of that period's regular charge.
    creditCents =
      plan.billingMode === "flexible"
        ? preview.total - invoice.total
        : preview.total;
    if (
      creditCents <= 0 ||
      creditCents >= invoice.total ||
      !withinTolerance(creditCents, plan.expectedCreditCents)
    ) {
      return { kind: "skipped", reason: "unexpected_proration" };
    }

    // Stripe replays the cached response of a reused idempotency key, so a
    // retry after a reversed credit must use a new key. Live transactions for
    // this invoice give every attempt a key that concurrent deliveries share.
    const transactions = await stripe.customers.listBalanceTransactions(
      customerId,
      { limit: 100 },
    );
    const own = transactions.data.filter(
      (transaction) =>
        transaction.metadata?.[SOURCE_INVOICE_KEY] === invoice.id,
    );
    attempt = own.length;
    const standingCents = -own.reduce(
      (total, transaction) => total + transaction.amount,
      0,
    );
    creditStanding = standingCents !== 0;
    if (creditStanding && !withinTolerance(standingCents, creditCents)) {
      return {
        kind: "failed",
        reason: "unexpected_existing_credit",
        creditOutstanding: true,
      };
    }
    if (creditStanding) creditCents = standingCents;
  } catch (error) {
    return {
      kind: "failed",
      reason: `prepare: ${errorReason(error)}`,
      creditOutstanding: false,
    };
  }

  const metadata = {
    [SOURCE_INVOICE_KEY]: invoice.id,
    stripeSubscriptionId: subscription.id,
  };
  if (!creditStanding) {
    try {
      await stripe.customers.createBalanceTransaction(
        customerId,
        {
          amount: -creditCents,
          currency: invoice.currency,
          description: "Billing period restarted after a late renewal payment",
          metadata,
        },
        {
          idempotencyKey: `late-renewal-restart:${invoice.id}:credit:${attempt}`,
        },
      );
    } catch (error) {
      return {
        kind: "failed",
        reason: `credit: ${errorReason(error)}`,
        creditOutstanding: false,
      };
    }
  }

  try {
    const updated = await stripe.subscriptions.update(
      subscription.id,
      {
        billing_cycle_anchor: "now",
        proration_behavior: "create_prorations",
        metadata: {
          [SOURCE_INVOICE_KEY]: invoice.id,
          [RESTARTED_AT_KEY]: String(input.nowSeconds),
        },
      },
      {
        idempotencyKey: `late-renewal-restart:${invoice.id}:update:${attempt}`,
      },
    );
    return {
      kind: "restarted",
      subscription: updated,
      billingMode: plan.billingMode,
      lateSeconds: plan.lateSeconds,
      creditCents,
    };
  } catch (error) {
    // Without the reset the credit would be a discount on the next renewal.
    let creditOutstanding = true;
    try {
      await stripe.customers.createBalanceTransaction(
        customerId,
        {
          amount: creditCents,
          currency: invoice.currency,
          description: "Reversal: billing period restart did not complete",
          metadata,
        },
        {
          idempotencyKey: `late-renewal-restart:${invoice.id}:reverse:${attempt}`,
        },
      );
      creditOutstanding = false;
    } catch {
      // Reported through creditOutstanding for manual reconciliation.
    }
    return {
      kind: "failed",
      reason: `update: ${errorReason(error)}`,
      creditOutstanding,
    };
  }
}

/** Off unless the flag explicitly resolves to true for the paying user. */
export async function isLateRenewalRestartEnabled(
  userId: string,
): Promise<boolean> {
  return (
    (await getPostHogBooleanFlagDecisionForUser(
      LATE_RENEWAL_RESTART_FLAG,
      userId,
      undefined,
      { sendFeatureFlagEvents: false },
    )) === true
  );
}
