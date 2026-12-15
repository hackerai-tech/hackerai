/**
 * Risk points for a new paying account, computed 24 hours after its first
 * payment from payment facts and first-day usage counts. Message content is
 * never read here. The score is recorded for measurement only: nothing is
 * blocked, limited or shown to the user.
 *
 * The weights come from a backtest of recent paid starts against
 * later Stripe fraud disputes and early fraud warnings. Change
 * NEW_PAYER_RISK_VERSION whenever a weight or signal changes so recorded scores
 * stay comparable.
 */
export const NEW_PAYER_RISK_VERSION = "new-payer-risk-v1";

/** Accounts at or above this would be sent to the AI review in a later phase. */
export const NEW_PAYER_REVIEW_THRESHOLD = 1;

/** Usage is measured over this window after the first payment. */
export const NEW_PAYER_SCORE_DELAY_MS = 24 * 60 * 60 * 1000;

/** Usage before the first payment counts as "free use first" within this window. */
export const NEW_PAYER_FREE_USE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Failed charges in this window before the first payment count as declined cards. */
export const NEW_PAYER_DECLINE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type NewPayerPayment = {
  /** First successful charge time, epoch milliseconds. */
  paidAt: number;
  amountCents: number;
  /** Stripe Radar `outcome.risk_level` of that charge. */
  riskLevel: string | null;
  /** `payment_method_details.card.wallet.type`, when a wallet paid. */
  wallet: string | null;
  /** Distinct cards declined for the customer in the day before paying. */
  declinedCardsBefore: number;
  /** Account creation time, epoch milliseconds, when known. */
  signedUpAt: number | null;
};

export type NewPayerUsage = {
  usedBeforePaying: boolean;
  firstDayCostDollars: number;
  firstDayChats: number;
};

export const NEW_PAYER_SIGNAL_POINTS = {
  stripe_elevated_risk: 3,
  declined_cards_3_plus: 2,
  declined_cards_2: 1.5,
  first_payment_100_plus: 1,
  first_payment_30_to_99: 0.5,
  first_payment_under_20: -1,
  google_pay: 1,
  apple_pay: -1,
  first_day_cost_over_paid: 1,
  first_day_cost_over_20: 1,
  first_day_10_chats: 1,
  paid_within_hour_of_signup: 0.5,
  no_free_use_before_paying: 0.5,
} as const;

export type NewPayerSignal = keyof typeof NEW_PAYER_SIGNAL_POINTS;

export type NewPayerScore = {
  points: number;
  signals: NewPayerSignal[];
  wouldReview: boolean;
};

const HOUR_MS = 60 * 60 * 1000;

function paymentSignals(payment: NewPayerPayment): NewPayerSignal[] {
  const signals: NewPayerSignal[] = [];
  // A "highest" payment only succeeds after a manual Radar approval.
  if (payment.riskLevel === "elevated" || payment.riskLevel === "highest")
    signals.push("stripe_elevated_risk");
  if (payment.declinedCardsBefore >= 3) signals.push("declined_cards_3_plus");
  else if (payment.declinedCardsBefore === 2) signals.push("declined_cards_2");
  if (payment.amountCents >= 10_000) signals.push("first_payment_100_plus");
  else if (payment.amountCents >= 3_000) signals.push("first_payment_30_to_99");
  else if (payment.amountCents < 2_000) signals.push("first_payment_under_20");
  if (payment.wallet === "google_pay") signals.push("google_pay");
  else if (payment.wallet === "apple_pay") signals.push("apple_pay");
  const signupToPay =
    payment.signedUpAt === null ? null : payment.paidAt - payment.signedUpAt;
  if (signupToPay !== null && signupToPay >= 0 && signupToPay < HOUR_MS)
    signals.push("paid_within_hour_of_signup");
  return signals;
}

function usageSignals(
  payment: Pick<NewPayerPayment, "amountCents">,
  usage: NewPayerUsage,
): NewPayerSignal[] {
  const signals: NewPayerSignal[] = [];
  if (!usage.usedBeforePaying) signals.push("no_free_use_before_paying");
  if (usage.firstDayCostDollars * 100 > payment.amountCents)
    signals.push("first_day_cost_over_paid");
  if (usage.firstDayCostDollars > 20) signals.push("first_day_cost_over_20");
  if (usage.firstDayChats >= 10) signals.push("first_day_10_chats");
  return signals;
}

export const MAX_FIRST_DAY_ROWS = 2_000;

function pointsFor(signals: NewPayerSignal[]) {
  return signals.reduce(
    (sum, signal) => sum + NEW_PAYER_SIGNAL_POINTS[signal],
    0,
  );
}

export const paymentPoints = (payment: NewPayerPayment) =>
  pointsFor(paymentSignals(payment));

export const usagePoints = (amountCents: number, usage: NewPayerUsage) =>
  pointsFor(usageSignals({ amountCents }, usage));

export function scoreNewPayer(
  payment: NewPayerPayment,
  usage: NewPayerUsage,
): NewPayerScore {
  const signals = [...paymentSignals(payment), ...usageSignals(payment, usage)];
  const points = pointsFor(signals);
  return {
    points,
    signals,
    wouldReview: points >= NEW_PAYER_REVIEW_THRESHOLD,
  };
}

/** Distinct cards behind failed charges, ignoring charges without a card. */
export function countDeclinedCards(
  charges: ReadonlyArray<{
    status: string;
    fingerprint: string | null | undefined;
  }>,
): number {
  return new Set(
    charges
      .filter((charge) => charge.status === "failed" && charge.fingerprint)
      .map((charge) => charge.fingerprint),
  ).size;
}
