import type Stripe from "stripe";

/** Yearly seats receive their included usage every 30 days. */
const YEARLY_USAGE_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;
const SEAT_USAGE_ADJUSTMENT = "seat_usage_adjustment";

/** Identifies the adjustment line this module adds next to a seat credit. */
export const SEAT_USAGE_ADJUSTMENT_METADATA = {
  type: SEAT_USAGE_ADJUSTMENT,
} as const;

export const SEAT_USAGE_ADJUSTMENT_DESCRIPTION =
  "Included usage already used on removed seats";

/**
 * True for the line that offsets part of a seat-reduction credit. It carries
 * its own one-off Price, so it never describes the plan being paid for.
 */
export const isSeatUsageAdjustmentLine = (line: {
  metadata?: Stripe.Metadata | null;
}): boolean => line.metadata?.type === SEAT_USAGE_ADJUSTMENT;

type SeatReductionInput = {
  currentQuantity: number;
  newQuantity: number;
  /** Seats no member or pending invitation occupies before the reduction. */
  vacantSeats: number;
  /** Subscription Price per seat for the whole billing period, in cents. */
  unitAmount: number;
  isYearly: boolean;
  periodStartMs: number;
  periodEndMs: number;
  nowMs: number;
  /** Included usage one seat receives per usage cycle. */
  seatAllowancePoints: number;
  /** Usage by removed members that no earlier reduction accounted for. */
  removedUsagePoints: number;
  /** When that usage's cycle ends; unknown for usage recorded before tracking. */
  removedUsageCycleEndMs?: number;
};

export type SeatReductionAdjustment = {
  /** Withheld from Stripe's time-based credit, before any discount. */
  amount: number;
  /** Usage the withheld amount pays for, so no later seat inherits it. */
  settledPoints: number;
  /** Usage attributed to these seats that their elapsed time already covers. */
  coveredPoints: number;
};

/**
 * Stripe credits removed seats for the time left in the billing period. When
 * their members already used more of the included usage than the elapsed time
 * paid for, withhold the difference so the credit covers only what is unused.
 *
 * Seats that stay vacant absorb removed-member usage first.
 */
export function seatReductionAdjustment({
  currentQuantity,
  newQuantity,
  vacantSeats,
  unitAmount,
  isYearly,
  periodStartMs,
  periodEndMs,
  nowMs,
  seatAllowancePoints,
  removedUsagePoints,
  removedUsageCycleEndMs,
}: SeatReductionInput): SeatReductionAdjustment {
  const seatsRemoved = currentQuantity - newQuantity;
  const removedAllowance = seatsRemoved * seatAllowancePoints;
  const seatsStillVacant = Math.max(0, vacantSeats - seatsRemoved);
  const attributedPoints = Math.min(
    removedAllowance,
    Math.max(0, removedUsagePoints - seatsStillVacant * seatAllowancePoints),
  );
  const periodMs = periodEndMs - periodStartMs;
  if (attributedPoints <= 0 || periodMs <= 0) {
    return { amount: 0, settledPoints: 0, coveredPoints: 0 };
  }

  const cycleMs = isYearly ? YEARLY_USAGE_CYCLE_MS : periodMs;
  // Without a known yearly cycle end, give the full time-based credit.
  const cycleEndMs = Math.min(
    removedUsageCycleEndMs ?? (isYearly ? nowMs : periodEndMs),
    periodEndMs,
  );
  const cycleLeftMs = Math.max(0, cycleEndMs - nowMs);
  const unusedMs = (1 - attributedPoints / removedAllowance) * cycleMs;
  const withheldMs = Math.max(0, cycleLeftMs - unusedMs);

  // Never withhold more than the credit, as Stripe rounds its two lines.
  const timeLeft = Math.max(0, periodEndMs - nowMs) / periodMs;
  const timeCredit =
    Math.round(currentQuantity * unitAmount * timeLeft) -
    Math.round(newQuantity * unitAmount * timeLeft);
  const settledPoints = Math.min(
    attributedPoints,
    Math.round((removedAllowance * withheldMs) / cycleMs),
  );
  return {
    amount: Math.min(
      timeCredit,
      Math.floor((seatsRemoved * unitAmount * withheldMs) / periodMs),
    ),
    settledPoints,
    coveredPoints: attributedPoints - settledPoints,
  };
}

/** What one seat change adds to the account, apart from other pending items. */
export function previewedSeatChange(
  preview: Pick<Stripe.Invoice, "lines" | "amount_due" | "starting_balance">,
  prorationDate: number,
): { credit: number; withheld: number; amountDue: number } {
  const net = (line: Stripe.InvoiceLineItem) =>
    line.amount -
    (line.discount_amounts ?? []).reduce((sum, { amount }) => sum + amount, 0);
  const sum = (lines: Stripe.InvoiceLineItem[]) =>
    lines.reduce((total, line) => total + net(line), 0);

  // Credits from an earlier reduction stay pending until the renewal. Stripe's
  // preview may list them, but the change itself does not collect them.
  const change = preview.lines.data.filter(
    (line) => line.period.start === prorationDate,
  );
  const total = sum(change);
  return {
    credit: Math.max(0, -total),
    withheld: sum(change.filter(isSeatUsageAdjustmentLine)),
    amountDue:
      change.length === preview.lines.data.length
        ? Math.max(0, preview.amount_due)
        : Math.max(0, total + preview.starting_balance),
  };
}
