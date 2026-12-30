type InvoiceForBucketReset = {
  billing_reason?: string | null;
  amount_paid?: number | null;
};

type InvoicePaidBucketResetMode =
  | { mode: "full_reset"; reason: "subscription_create" | "subscription_cycle" }
  | { mode: "subscription_update_proration"; reason: "subscription_update" }
  | { mode: "skip"; reason: string };

const FULL_RESET_BILLING_REASONS = new Set([
  "subscription_create",
  "subscription_cycle",
]);

/**
 * Decide whether a paid subscription invoice should refresh usage credits.
 *
 * Full bucket resets are only safe for first paid subscription invoices and
 * true billing-cycle renewals. Stripe also sends invoice.paid for prorated
 * subscription updates, manual invoices, threshold invoices, and zero/credit
 * invoices; those must not mint a fresh usage budget. A renewal settled from
 * the customer's credit balance is recognized separately, once its lines and
 * subscription are known, by `customerBalanceCoveredRenewal`.
 */
export function getInvoicePaidBucketResetMode(
  invoice: InvoiceForBucketReset,
): InvoicePaidBucketResetMode {
  const billingReason = invoice.billing_reason ?? "unknown";

  if (billingReason === "subscription_update") {
    return {
      mode: "subscription_update_proration",
      reason: "subscription_update",
    };
  }

  if (!FULL_RESET_BILLING_REASONS.has(billingReason)) {
    return { mode: "skip", reason: billingReason };
  }

  if ((invoice.amount_paid ?? 0) <= 0) {
    return { mode: "skip", reason: `${billingReason}:non_positive_amount` };
  }

  return {
    mode: "full_reset",
    reason: billingReason as "subscription_create" | "subscription_cycle",
  };
}

/** Immutable facts recorded on one line of a paid Stripe invoice. */
export type SubscriptionInvoiceLineFacts = {
  subscriptionId?: string;
  priceId?: string;
  proration: boolean;
  amount: number;
  quantity?: number;
  periodStartSeconds?: number;
  periodEndSeconds?: number;
  /** For a credit proration, the invoice whose debit it reverses. */
  creditedInvoiceId?: string;
  /** Offsets part of a seat-reduction credit; see `seatReductionAdjustment`. */
  seatUsageAdjustment?: boolean;
};

export type ReplacedSubscriptionPeriod =
  | {
      kind: "replaced";
      replacedPriceId: string;
      /** End of the old recurring period that the invoice credited back. */
      replacedPeriodEndMs: number;
      /** Set only when every credit line names the same debited invoice. */
      creditedInvoiceId?: string;
    }
  | { kind: "not_applicable"; reason: string };

const singleValue = <T>(values: T[]): T | undefined => {
  const distinct = new Set(values);
  return distinct.size === 1 ? values[0] : undefined;
};

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/**
 * Identify the old recurring period that a subscription-update invoice
 * replaced with the subscription's current Price and period.
 *
 * Stripe credits unused time on the old Price and charges the new Price
 * through the current item's period end. The charge is either a prorated line
 * starting at the same proration date as the credit, or a full non-prorated
 * period after a billing-anchor reset. Mixed, foreign, same-Price or partial
 * date changes are not treated as a replacement.
 */
export function replacedSubscriptionPeriodFromUpdateInvoice({
  lines,
  subscriptionId,
  newPriceId,
  newPeriodEndSeconds,
}: {
  lines: SubscriptionInvoiceLineFacts[];
  subscriptionId: string;
  newPriceId: string;
  /** The current subscription item's `current_period_end`. */
  newPeriodEndSeconds: number | undefined;
}): ReplacedSubscriptionPeriod {
  const notApplicable = (reason: string): ReplacedSubscriptionPeriod => ({
    kind: "not_applicable",
    reason,
  });

  if (
    lines.some(
      (line) => line.subscriptionId && line.subscriptionId !== subscriptionId,
    )
  ) {
    return notApplicable("other_subscription_lines");
  }
  const target = lines.filter((line) => line.subscriptionId === subscriptionId);
  const chargeLines = target.filter(
    (line) => line.amount > 0 && line.priceId === newPriceId,
  );
  if (chargeLines.length !== 1) {
    return notApplicable("new_period_line_not_unique");
  }
  const [charge] = chargeLines;
  const creditLines = target.filter(
    (line) => line.proration && line.amount < 0,
  );
  if (creditLines.length === 0) return notApplicable("replaced_line_missing");
  if (target.length !== 1 + creditLines.length) {
    return notApplicable("unexpected_subscription_lines");
  }

  const replacedPriceId = singleValue(creditLines.map((line) => line.priceId));
  if (!replacedPriceId || replacedPriceId === newPriceId) {
    return notApplicable("replaced_price_ambiguous");
  }
  const creditStart = singleValue(
    creditLines.map((line) => line.periodStartSeconds),
  );
  const replacedPeriodEndSeconds = singleValue(
    creditLines.map((line) => line.periodEndSeconds),
  );
  if (
    !isPositiveInteger(creditStart) ||
    !isPositiveInteger(replacedPeriodEndSeconds)
  ) {
    return notApplicable("replaced_period_ambiguous");
  }

  const chargeStart = charge.periodStartSeconds;
  const chargeEnd = charge.periodEndSeconds;
  if (
    !isPositiveInteger(newPeriodEndSeconds) ||
    !isPositiveInteger(chargeStart) ||
    chargeEnd !== newPeriodEndSeconds
  ) {
    return notApplicable("new_period_end_mismatch");
  }
  if (charge.proration && chargeStart !== creditStart) {
    return notApplicable("proration_start_mismatch");
  }
  if (
    replacedPeriodEndSeconds <= chargeStart ||
    replacedPeriodEndSeconds >= chargeEnd
  ) {
    return notApplicable("replaced_period_not_overlapping");
  }

  const creditedInvoiceId = singleValue(
    creditLines.map((line) => line.creditedInvoiceId),
  );
  return {
    kind: "replaced",
    replacedPriceId,
    replacedPeriodEndMs: replacedPeriodEndSeconds * 1000,
    ...(creditedInvoiceId && { creditedInvoiceId }),
  };
}

/** The invoice, its lines and the subscription's current item at payment. */
export type CustomerBalanceRenewalInput = {
  invoice: {
    billing_reason?: string | null;
    status?: string | null;
    paid_out_of_band?: boolean | null;
    total?: number | null;
    amount_paid?: number | null;
    amount_due?: number | null;
    amount_remaining?: number | null;
    starting_balance?: number | null;
    ending_balance?: number | null;
  };
  lines: SubscriptionInvoiceLineFacts[];
  subscription: {
    id: string;
    status: string;
    /** The subscription has exactly one item. */
    singleItem: boolean;
    /** True only for a single-month recurring Price. */
    monthly: boolean;
    priceId?: string;
    unitAmount?: number | null;
    quantity?: number | null;
    currentPeriodStartSeconds?: number;
    currentPeriodEndSeconds?: number;
  };
  /**
   * Allow prior-period proration credits on the same subscription and Price
   * (such as a mid-cycle Team seat reduction via create_prorations) to offset
   * the full-price current renewal line.
   */
  allowPriorPeriodProrationCredits?: boolean;
};

export type CustomerBalanceRenewal =
  { kind: "covered" } | { kind: "not_applicable"; reason: string };

/**
 * Recognize a monthly renewal that Stripe settled entirely from the
 * customer's credit balance, so nothing was charged.
 *
 * The invoice must be the full-price recurring charge for the subscription's
 * current period and nothing else, and the balance must have absorbed exactly
 * its total. Discounts, tax, prorations, extra lines, out-of-band payments
 * and partial or unexplained balance movements do not qualify.
 */
export function customerBalanceCoveredRenewal({
  invoice,
  lines,
  subscription,
  allowPriorPeriodProrationCredits = false,
}: CustomerBalanceRenewalInput): CustomerBalanceRenewal {
  const notApplicable = (reason: string): CustomerBalanceRenewal => ({
    kind: "not_applicable",
    reason,
  });

  if (invoice.billing_reason !== "subscription_cycle") {
    return notApplicable("not_a_renewal");
  }
  if (invoice.status !== "paid" || invoice.paid_out_of_band === true) {
    return notApplicable("invoice_not_paid_by_stripe");
  }
  const total = invoice.total;
  const isPriorPeriodLine = (line: SubscriptionInvoiceLineFacts) =>
    line.proration || line.seatUsageAdjustment === true;
  const hasPriorProrationLines =
    allowPriorPeriodProrationCredits && lines.some((line) => line.proration);
  if (
    typeof total !== "number" ||
    !Number.isInteger(total) ||
    (!hasPriorProrationLines && total <= 0)
  ) {
    return notApplicable("non_positive_total");
  }
  const validAmountDue =
    invoice.amount_due === 0 ||
    (hasPriorProrationLines && total < 0 && invoice.amount_due === total);
  if (
    invoice.amount_paid !== 0 ||
    !validAmountDue ||
    invoice.amount_remaining !== 0
  ) {
    return notApplicable("amount_collected_or_outstanding");
  }
  const { starting_balance: starting, ending_balance: ending } = invoice;
  if (
    typeof starting !== "number" ||
    typeof ending !== "number" ||
    !Number.isInteger(starting) ||
    !Number.isInteger(ending) ||
    (hasPriorProrationLines ? starting > 0 : starting >= 0) ||
    ending > 0 ||
    ending - starting !== total
  ) {
    return notApplicable("balance_did_not_cover_total");
  }

  const { unitAmount, quantity } = subscription;
  if (
    subscription.status !== "active" ||
    !subscription.singleItem ||
    !subscription.monthly ||
    !subscription.priceId ||
    !isPositiveInteger(unitAmount) ||
    !isPositiveInteger(quantity)
  ) {
    return notApplicable("subscription_not_single_monthly_item");
  }

  if (!hasPriorProrationLines) {
    if (lines.length !== 1) return notApplicable("unexpected_invoice_lines");
    const [line] = lines;
    if (
      line.subscriptionId !== subscription.id ||
      line.priceId !== subscription.priceId ||
      line.proration ||
      line.quantity !== quantity ||
      line.amount !== unitAmount * quantity ||
      line.amount !== total
    ) {
      return notApplicable("line_not_full_price_renewal");
    }
    if (
      !isPositiveInteger(subscription.currentPeriodStartSeconds) ||
      !isPositiveInteger(subscription.currentPeriodEndSeconds) ||
      line.periodStartSeconds !== subscription.currentPeriodStartSeconds ||
      line.periodEndSeconds !== subscription.currentPeriodEndSeconds
    ) {
      return notApplicable("period_not_current");
    }
    return { kind: "covered" };
  }

  if (
    !isPositiveInteger(subscription.currentPeriodStartSeconds) ||
    !isPositiveInteger(subscription.currentPeriodEndSeconds)
  ) {
    return notApplicable("period_not_current");
  }

  const renewalLines = lines.filter((line) => !isPriorPeriodLine(line));
  const priorPeriodLines = lines.filter(isPriorPeriodLine);
  if (renewalLines.length !== 1) {
    return notApplicable("unexpected_invoice_lines");
  }
  const [renewalLine] = renewalLines;
  const expectedRenewalAmount = unitAmount * quantity;
  if (
    renewalLine.subscriptionId !== subscription.id ||
    renewalLine.priceId !== subscription.priceId ||
    renewalLine.quantity !== quantity ||
    renewalLine.amount !== expectedRenewalAmount
  ) {
    return notApplicable("line_not_full_price_renewal");
  }
  if (
    renewalLine.periodStartSeconds !== subscription.currentPeriodStartSeconds ||
    renewalLine.periodEndSeconds !== subscription.currentPeriodEndSeconds
  ) {
    return notApplicable("period_not_current");
  }

  let prorationSum = 0;
  for (const line of priorPeriodLines) {
    if (
      line.subscriptionId !== subscription.id ||
      // An adjustment has a one-off Price instead of the subscription's.
      (!line.seatUsageAdjustment && line.priceId !== subscription.priceId) ||
      !Number.isInteger(line.amount) ||
      !isPositiveInteger(line.periodStartSeconds) ||
      !isPositiveInteger(line.periodEndSeconds) ||
      line.periodStartSeconds >= line.periodEndSeconds ||
      line.periodEndSeconds > subscription.currentPeriodStartSeconds
    ) {
      return notApplicable("unexpected_proration_line");
    }
    prorationSum += line.amount;
  }

  // An adjustment can cancel the whole credit, leaving a full-price renewal.
  const adjusted = priorPeriodLines.some((line) => line.seatUsageAdjustment);
  if (
    (prorationSum >= 0 && !adjusted) ||
    expectedRenewalAmount + prorationSum !== total
  ) {
    return notApplicable("proration_credit_mismatch");
  }

  return { kind: "covered" };
}
