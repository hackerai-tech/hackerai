import type Stripe from "stripe";

/**
 * Shadow payment-risk rule: the fifth distinct personal auto-reload invoice
 * of $8 to $15 paid by one Stripe customer on one America/Chicago day queues
 * at most one review-only AI classification of that account. It records
 * closed labels and acts on nothing: no enforcement, refund, notice or
 * enrollment. Change the version with any qualification change so recorded
 * outcomes stay comparable.
 *
 * Imported by Convex, so this module must not import app aliases or SDKs.
 */
export const PAYMENT_RISK_SHADOW_RULE_VERSION = "auto-reload-burst-v1";

/** Invoice metadata type of a personal (never team) auto-reload. */
export const PERSONAL_AUTO_RELOAD_TYPE = "extra_usage_auto_reload";
export const AUTO_RELOAD_SHADOW_MIN_CENTS = 800;
export const AUTO_RELOAD_SHADOW_MAX_CENTS = 1_500;
/** The distinct paid invoice on one Chicago day that triggers the review. */
export const AUTO_RELOAD_SHADOW_DAILY_THRESHOLD = 5;
/** The review reads this much message history before its trigger time. */
export const PAYMENT_RISK_SHADOW_READ_WINDOW_MS = 24 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** UTC instant of the nth (1-based) Sunday of a month, at `utcHour`. */
function nthSundayUtc(year: number, month: number, n: number, utcHour: number) {
  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const day = 1 + ((7 - firstWeekday) % 7) + (n - 1) * 7;
  return Date.UTC(year, month, day, utcHour);
}

/**
 * Whether US Central daylight time is in effect at a UTC instant: from 2:00
 * CST on the second Sunday of March to 2:00 CDT on the first Sunday of
 * November (the rules in force since 2007). Computed without `Intl` so
 * Convex and Node agree.
 */
function isCentralDaylightTime(utcMs: number): boolean {
  const year = new Date(utcMs).getUTCFullYear();
  return (
    utcMs >= nthSundayUtc(year, 2, 2, 8) && utcMs < nthSundayUtc(year, 10, 1, 7)
  );
}

const formatUtcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The America/Chicago calendar day (YYYY-MM-DD) of a UTC instant. */
export function chicagoDay(utcMs: number): string {
  const offsetHours = isCentralDaylightTime(utcMs) ? 5 : 6;
  return formatUtcDate(utcMs - offsetHours * HOUR_MS);
}

function parseDayKey(day: string): number | null {
  const match = DAY_KEY.exec(day);
  if (!match) return null;
  const midnight = Date.UTC(+match[1], +match[2] - 1, +match[3]);
  return formatUtcDate(midnight) === day ? midnight : null;
}

export const isChicagoDayKey = (day: string) => parseDayKey(day) !== null;

/**
 * The UTC instant of local midnight that starts a Chicago day. Clocks change
 * at 2:00, so midnight's offset is the one in effect six hours after UTC
 * midnight (00:00 CST or 01:00 CDT), before either transition.
 */
export function chicagoDayStartMs(day: string): number {
  const midnight = parseDayKey(day);
  if (midnight === null) throw new Error("Invalid Chicago day");
  return (
    midnight + (isCentralDaylightTime(midnight + 6 * HOUR_MS) ? 5 : 6) * HOUR_MS
  );
}

/** The previous and next calendar days of a day key. */
export function adjacentChicagoDays(day: string): [string, string] {
  const midnight = parseDayKey(day);
  if (midnight === null) throw new Error("Invalid Chicago day");
  return [formatUtcDate(midnight - DAY_MS), formatUtcDate(midnight + DAY_MS)];
}

export type AutoReloadIneligibleReason =
  | "not_auto_reload"
  | "not_paid"
  | "subscription_invoice"
  | "currency"
  | "amount_out_of_range"
  | "paid_off_stripe"
  | "missing_owner"
  | "missing_customer"
  | "missing_paid_at"
  | "missing_payment"
  | "payment_not_succeeded"
  | "payment_mismatch";

type InvoiceFacts = Pick<
  Stripe.Invoice,
  | "status"
  | "currency"
  | "amount_paid"
  | "metadata"
  | "customer"
  | "parent"
  | "status_transitions"
> & { amount_paid_off_stripe?: number | null };

const customerIdOf = (customer: InvoiceFacts["customer"]) =>
  typeof customer === "string" ? customer : customer?.id;

const inAmountRange = (cents: unknown) =>
  typeof cents === "number" &&
  Number.isSafeInteger(cents) &&
  cents >= AUTO_RELOAD_SHADOW_MIN_CENTS &&
  cents <= AUTO_RELOAD_SHADOW_MAX_CENTS;

/**
 * Cheap check on a webhook's invoice before any lookup: only a personal
 * auto-reload in the amount range can qualify. Never throws.
 */
export function isAutoReloadShadowCandidate(invoice: unknown): boolean {
  if (!invoice || typeof invoice !== "object") return false;
  const facts = invoice as Partial<InvoiceFacts>;
  return (
    facts.metadata?.type === PERSONAL_AUTO_RELOAD_TYPE &&
    facts.currency === "usd" &&
    inAmountRange(facts.amount_paid)
  );
}

export type QualifiedAutoReloadInvoice = {
  userId: string;
  customerId: string;
  /** Stripe's paid transition time, in milliseconds. */
  paidAt: number;
  amountCents: number;
};

/**
 * Qualify a freshly retrieved Stripe invoice: paid in full on Stripe, in USD,
 * within the amount range, a personal auto-reload rather than a subscription
 * or team invoice, with the owner, customer and payment time Stripe recorded.
 */
export function qualifyAutoReloadInvoice(
  invoice: InvoiceFacts,
):
  | ({ qualified: true } & QualifiedAutoReloadInvoice)
  | { qualified: false; reason: AutoReloadIneligibleReason } {
  const no = (reason: AutoReloadIneligibleReason) => ({
    qualified: false as const,
    reason,
  });
  if (invoice.metadata?.type !== PERSONAL_AUTO_RELOAD_TYPE)
    return no("not_auto_reload");
  if (invoice.parent?.subscription_details) return no("subscription_invoice");
  if (invoice.status !== "paid") return no("not_paid");
  if (invoice.currency !== "usd") return no("currency");
  if (!inAmountRange(invoice.amount_paid)) return no("amount_out_of_range");
  if (invoice.amount_paid_off_stripe) return no("paid_off_stripe");
  const userId = invoice.metadata?.userId;
  if (typeof userId !== "string" || userId.length === 0)
    return no("missing_owner");
  const customerId = customerIdOf(invoice.customer);
  if (!customerId) return no("missing_customer");
  const paidAtSeconds = invoice.status_transitions?.paid_at;
  if (
    typeof paidAtSeconds !== "number" ||
    !Number.isSafeInteger(paidAtSeconds) ||
    paidAtSeconds <= 0
  )
    return no("missing_paid_at");
  return {
    qualified: true,
    userId,
    customerId,
    paidAt: paidAtSeconds * 1000,
    amountCents: invoice.amount_paid,
  };
}

/** The invoice's PaymentIntent must have collected exactly its amount. */
export function autoReloadPaymentMismatch(
  intent: Pick<
    Stripe.PaymentIntent,
    "status" | "currency" | "amount_received" | "customer"
  >,
  invoice: QualifiedAutoReloadInvoice,
): AutoReloadIneligibleReason | null {
  if (intent.status !== "succeeded") return "payment_not_succeeded";
  const customer =
    typeof intent.customer === "string" ? intent.customer : intent.customer?.id;
  if (
    intent.currency !== "usd" ||
    intent.amount_received !== invoice.amountCents ||
    customer !== invoice.customerId
  )
    return "payment_mismatch";
  return null;
}

/**
 * The trigger time of a customer's day: the paid time of its fifth distinct
 * invoice in payment order, or null below the threshold. Reads for the
 * review stop here, whatever order the payments arrived in.
 */
export function autoReloadShadowTriggerAt(paidAts: number[]): number | null {
  if (paidAts.length < AUTO_RELOAD_SHADOW_DAILY_THRESHOLD) return null;
  return [...paidAts].sort((a, b) => a - b)[
    AUTO_RELOAD_SHADOW_DAILY_THRESHOLD - 1
  ];
}
