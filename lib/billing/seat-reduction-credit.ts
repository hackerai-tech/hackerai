import type Stripe from "stripe";
import type {
  RemovedSeatClaim,
  RemovedSeatUsage,
} from "@/lib/rate-limit/token-bucket";

/** Included usage that no paid renewal refreshes, as on yearly plans. */
const TIMED_USAGE_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;
const SEAT_USAGE_ADJUSTMENT = "seat_usage_adjustment";

/** Identifies the adjustment line added next to a seat credit. */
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
  seatsRemoved: number;
  /** Seats without a current member, including any held for an invitation. */
  vacantSeats: number;
  /** What departed members, none of them current, used on vacant seats. */
  removedSeats: RemovedSeatUsage[];
  isYearly: boolean;
  periodStartMs: number;
  periodEndMs: number;
  nowMs: number;
  /** Included usage one seat receives per usage cycle. */
  seatAllowancePoints: number;
};

export type SeatReductionPricing = {
  /** Part of Stripe's time-based credit to withhold, from 0 to 1. */
  withheldShare: number;
  /** Departed members' seats this reduction gives up. */
  claims: RemovedSeatClaim[];
};

/**
 * Stripe credits removed seats for the time left in the billing period. When a
 * departed member used more of a seat's included usage than the elapsed time
 * paid for, withhold the difference so the credit covers only what is unused.
 *
 * Each seat is priced on its own and the least used seats go first, so the
 * total is the same whether seats are removed together or one at a time.
 */
export function priceSeatReduction({
  seatsRemoved,
  vacantSeats,
  removedSeats,
  isYearly,
  periodStartMs,
  periodEndMs,
  nowMs,
  seatAllowancePoints,
}: SeatReductionInput): SeatReductionPricing {
  const cycleMs = isYearly ? TIMED_USAGE_CYCLE_MS : periodEndMs - periodStartMs;
  // Until a renewal is paid, monthly records may describe the period before it.
  const isFromEarlierPeriod = (seat: RemovedSeatUsage): boolean =>
    seat.usedUntilMs <= periodStartMs ||
    (seat.refreshesAtMs !== undefined &&
      seat.refreshesAtMs - TIMED_USAGE_CYCLE_MS < periodStartMs);
  const withheldMs = (seat: RemovedSeatUsage): number => {
    if (!isYearly && isFromEarlierPeriod(seat)) return 0;
    // Without a known yearly refresh, give the full time-based credit.
    const cycleEndMs = isYearly
      ? Math.min(seat.refreshesAtMs ?? nowMs, periodEndMs)
      : periodEndMs;
    const unusedMs =
      (1 - Math.min(1, seat.usedPoints / seatAllowancePoints)) * cycleMs;
    return Math.max(0, cycleEndMs - nowMs - unusedMs);
  };

  const unusedSeats = Math.max(0, vacantSeats - removedSeats.length);
  const givenUp = removedSeats
    .map((seat) => ({ seat, withheldMs: withheldMs(seat) }))
    .sort(
      (a, b) =>
        a.withheldMs - b.withheldMs || a.seat.usedPoints - b.seat.usedPoints,
    )
    .slice(0, Math.max(0, seatsRemoved - unusedSeats));

  const timeLeftMs = seatsRemoved * (periodEndMs - nowMs);
  const totalWithheldMs = givenUp.reduce((sum, s) => sum + s.withheldMs, 0);
  return {
    withheldShare:
      timeLeftMs > 0 ? Math.min(1, totalWithheldMs / timeLeftMs) : 0,
    claims: givenUp.map(({ seat, withheldMs }) => ({
      userId: seat.userId,
      usedPoints: seat.usedPoints,
      settledPoints: Math.min(
        seat.usedPoints,
        Math.round((seatAllowancePoints * withheldMs) / cycleMs),
      ),
    })),
  };
}

/** What one seat change adds to the account, apart from other pending items. */
export function previewedSeatChange(
  preview: Pick<Stripe.Invoice, "lines" | "amount_due" | "starting_balance">,
  prorationDate: number,
): { credit: number; amountDue: number } {
  // Credits from an earlier reduction stay pending until the renewal. Stripe's
  // preview may list them, but the change itself does not collect them.
  const change = preview.lines.data.filter(
    (line) => line.period.start === prorationDate,
  );
  const total = change.reduce(
    (sum, line) =>
      sum +
      line.amount -
      (line.discount_amounts ?? []).reduce((n, { amount }) => n + amount, 0),
    0,
  );
  return {
    credit: Math.max(0, -total),
    amountDue:
      change.length === preview.lines.data.length
        ? Math.max(0, preview.amount_due)
        : Math.max(0, total + preview.starting_balance),
  };
}
