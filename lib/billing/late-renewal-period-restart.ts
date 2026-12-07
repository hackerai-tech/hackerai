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
 * negative pending invoice item on the subscription cancels exactly that
 * amount on the invoice that bills it, so the customer pays nothing now and
 * the regular price at the new renewal date.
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
const SOURCE_PAID_AT_KEY = "hackeraiLateRenewalRestartPaidAt";

const CREDIT_TOLERANCE_CENTS = 5;
const CREDIT_TOLERANCE_RATIO = 0.01;
/** Preview and reset prorate at their own request time, at most a cent apart. */
const APPLIED_CREDIT_TOLERANCE_CENTS = 1;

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
  /** An earlier or concurrent delivery restarted the period. */
  | { kind: "already_restarted"; subscription: Stripe.Subscription }
  | { kind: "skipped"; reason: string }
  | {
      kind: "failed";
      reason: string;
      /** The credit item may still be pending without a restarted period. */
      creditOutstanding: boolean;
      /** The outcome is unknown or transient; a redelivery converges. */
      retry: boolean;
    };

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
  const paidAt = Number(subscription.metadata?.[SOURCE_PAID_AT_KEY]);
  return (
    Number.isFinite(paidAt) &&
    paidAt > 0 &&
    nowSeconds - paidAt <= RESTART_MARKER_REDELIVERY_WINDOW_SECONDS
  );
}

/** Amount before tax, so a credit of it also removes the tax on it. */
const amountExcludingTax = (invoice: {
  total: number;
  total_excluding_tax?: number | null;
}): number => invoice.total_excluding_tax ?? invoice.total;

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
  // Lateness is when Stripe collected the payment, not when the webhook ran.
  const paidAt = invoice.status_transitions?.paid_at;
  if (
    typeof paidAt !== "number" ||
    paidAt - periodStart < LATE_RENEWAL_RESTART_MIN_DELAY_SECONDS
  ) {
    return skip("not_late");
  }
  // Everything below is a late renewal that is deliberately left alone.
  if (nowSeconds >= periodEnd) return skip("period_already_over");
  if (nowSeconds - paidAt > MAX_RESTART_LAG_AFTER_PAYMENT_SECONDS) {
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
  // Stripe refuses negative invoice items on automatic-tax invoices.
  if (subscription.automatic_tax?.enabled) return skip("automatic_tax");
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

  const lateSeconds = nowSeconds - periodStart;
  return {
    kind: "restart",
    billingMode,
    lateSeconds,
    expectedCreditCents: Math.round(
      (amountExcludingTax(invoice) * lateSeconds) / (periodEnd - periodStart),
    ),
  };
}

const errorReason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Only a definitive Stripe rejection proves the request did not apply. */
const isDefinitiveRejection = (error: unknown): boolean => {
  const status = (error as { statusCode?: number } | null)?.statusCode;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 409 &&
    status !== 429
  );
};

/** Skips decided by the paid invoice alone, so no attempt ever got further. */
const NEVER_CREDITED_SKIPS = new Set([
  "not_a_renewal",
  "invoice_period_unknown",
  "not_late",
]);

/**
 * Longer than one delivery can run. A younger credit may belong to a
 * concurrent delivery that is about to reset the anchor, so only a later
 * redelivery may remove it.
 */
const IN_FLIGHT_CREDIT_SECONDS = 15 * 60;

/**
 * Restart the billing period of a renewal that was recovered late.
 *
 * Every step converges when repeated, so concurrent or repeated deliveries of
 * the same paid event end in one credit item and one anchor reset. Never
 * throws: the caller has already restored paid access. `retry` asks the caller
 * to let Stripe redeliver when an outcome is unknown.
 */
export async function restartPeriodAfterLateRenewal(
  stripe: Stripe,
  input: RestartInput,
): Promise<LateRenewalRestartResult> {
  const { invoice, customerId, nowSeconds } = input;
  const fail = (
    reason: string,
    creditOutstanding: boolean,
    retry: boolean,
  ): LateRenewalRestartResult => ({
    kind: "failed",
    reason,
    creditOutstanding,
    retry,
  });

  // On-time renewals are the common case and cost no Stripe calls.
  const invoicePlan = planLateRenewalRestart(input);
  if (
    invoicePlan.kind === "skip" &&
    NEVER_CREDITED_SKIPS.has(invoicePlan.reason)
  ) {
    return { kind: "skipped", reason: invoicePlan.reason };
  }

  // The caller's snapshot predates its own credit reset; a concurrent
  // delivery may have restarted the period since.
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(input.subscription.id);
  } catch (error) {
    return fail(`read: ${errorReason(error)}`, false, true);
  }
  if (restartSourceInvoiceId(subscription) === invoice.id) {
    return { kind: "already_restarted", subscription };
  }
  const anchorReset = {
    billing_cycle_anchor: "now",
    proration_behavior: "create_prorations",
  } as const;
  const previewReset = () =>
    stripe.invoices.createPreview({
      customer: customerId,
      subscription: subscription.id,
      subscription_details: anchorReset,
    });
  const pendingItems = async () => {
    const page = await stripe.invoiceItems.list({
      customer: customerId,
      pending: true,
      limit: 100,
    });
    const own = page.data.filter(
      (item) => item.metadata?.[SOURCE_INVOICE_KEY] === invoice.id,
    );
    return {
      own,
      // Anything else pending would be netted into the previewed amount.
      foreign: page.has_more || own.length !== page.data.length,
    };
  };
  const removeCredit = async (
    force = false,
  ): Promise<"removed" | "in_flight" | "failed"> => {
    try {
      const { own } = await pendingItems();
      if (
        !force &&
        own.some((item) => nowSeconds - item.date < IN_FLIGHT_CREDIT_SECONDS)
      ) {
        return "in_flight";
      }
      for (const item of own) await stripe.invoiceItems.del(item.id);
      return "removed";
    } catch {
      return "failed";
    }
  };

  // A redelivery can stop qualifying after an earlier attempt left its
  // credit, which the next renewal would then consume without a restart.
  const skipWithoutCredit = async (
    reason: string,
  ): Promise<LateRenewalRestartResult> => {
    // A concurrent delivery's reset also changes what this attempt sees. Its
    // credit pays for that reset and must stay.
    try {
      const live = await stripe.subscriptions.retrieve(subscription.id);
      if (restartSourceInvoiceId(live) === invoice.id) {
        return { kind: "already_restarted", subscription: live };
      }
    } catch {
      return fail(`cleanup: ${reason}`, true, true);
    }
    const removal = await removeCredit();
    return removal === "removed"
      ? { kind: "skipped", reason }
      : fail(`cleanup_${removal}: ${reason}`, true, true);
  };

  const plan = planLateRenewalRestart({ ...input, subscription });
  if (plan.kind === "skip") {
    return NEVER_CREDITED_SKIPS.has(plan.reason)
      ? { kind: "skipped", reason: plan.reason }
      : skipWithoutCredit(plan.reason);
  }

  // Classic mode invoices the reset now, so the credited invoice is due
  // nothing. Flexible mode bills the blocked days with the next renewal, which
  // must come to the regular price.
  const regularCents = plan.billingMode === "flexible" ? invoice.total : 0;
  let creditCents: number;
  try {
    const { own: existing, foreign } = await pendingItems();
    // The credit is sized from the preview total, so an unrelated pending
    // charge would be waived along with the blocked days.
    if (foreign) return await skipWithoutCredit("other_pending_items");
    const standingCents = -existing.reduce(
      (total, item) => total + item.amount,
      0,
    );
    const preview = await previewReset();
    if (preview.currency !== invoice.currency) {
      return await skipWithoutCredit("currency_mismatch");
    }
    // A customer who already owes a balance would be charged it by the reset.
    if (preview.starting_balance > 0) {
      return await skipWithoutCredit("customer_owes_balance");
    }
    // The preview already includes a credit left by an earlier attempt.
    creditCents =
      amountExcludingTax(preview) +
      standingCents -
      (plan.billingMode === "flexible" ? amountExcludingTax(invoice) : 0);
    if (
      creditCents <= 0 ||
      creditCents >= amountExcludingTax(invoice) ||
      Math.abs(creditCents - plan.expectedCreditCents) >
        Math.max(
          CREDIT_TOLERANCE_CENTS,
          plan.expectedCreditCents * CREDIT_TOLERANCE_RATIO,
        )
    ) {
      return await skipWithoutCredit("unexpected_proration");
    }

    const [current, ...extra] = existing;
    for (const item of extra) await stripe.invoiceItems.del(item.id);
    if (!current) {
      // One key for every delivery of this invoice: concurrent attempts
      // create a single item.
      await stripe.invoiceItems.create(
        {
          customer: customerId,
          subscription: subscription.id,
          amount: -creditCents,
          currency: invoice.currency,
          description: "Billing period restarted after a late renewal payment",
          metadata: { [SOURCE_INVOICE_KEY]: invoice.id },
        },
        { idempotencyKey: `late-renewal-restart:${invoice.id}:credit` },
      );
    } else if (current.amount !== -creditCents) {
      await stripe.invoiceItems.update(current.id, { amount: -creditCents });
    }

    // Prove the credit is in place before the reset can bill anything. This
    // also catches a replayed create response for an item deleted earlier.
    const credited = await previewReset();
    if (
      Math.abs(credited.total - regularCents) > APPLIED_CREDIT_TOLERANCE_CENTS
    ) {
      return await skipWithoutCredit("credit_not_applied");
    }
  } catch (error) {
    if (isDefinitiveRejection(error)) {
      // A missing key permission or a refused credit: redelivery cannot help.
      const removal = await removeCredit();
      return fail(
        `prepare: ${errorReason(error)}`,
        removal !== "removed",
        removal === "in_flight",
      );
    }
    // The credit write may have landed; a redelivery reuses or removes it.
    return fail(`prepare: ${errorReason(error)}`, true, true);
  }

  const restarted = (
    updated: Stripe.Subscription,
  ): LateRenewalRestartResult => ({
    kind: "restarted",
    subscription: updated,
    billingMode: plan.billingMode,
    lateSeconds: plan.lateSeconds,
    creditCents,
  });
  try {
    return restarted(
      await stripe.subscriptions.update(
        subscription.id,
        {
          ...anchorReset,
          // Stable across deliveries so they can share the idempotency key.
          metadata: {
            [SOURCE_INVOICE_KEY]: invoice.id,
            [SOURCE_PAID_AT_KEY]: String(invoice.status_transitions?.paid_at),
          },
        },
        { idempotencyKey: `late-renewal-restart:${invoice.id}:update` },
      ),
    );
  } catch (error) {
    // A lost response or a concurrent delivery may have committed the reset.
    // Removing the credit then would bill the blocked days.
    try {
      const live = await stripe.subscriptions.retrieve(subscription.id);
      if (restartSourceInvoiceId(live) === invoice.id) return restarted(live);
    } catch {
      return fail(`update: ${errorReason(error)}`, true, true);
    }
    if (!isDefinitiveRejection(error)) {
      return fail(`update: ${errorReason(error)}`, true, true);
    }
    // Every delivery shares the update's idempotency key, so none of them can
    // still commit the reset this credit was written for.
    return fail(
      `update: ${errorReason(error)}`,
      (await removeCredit(true)) !== "removed",
      false,
    );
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
