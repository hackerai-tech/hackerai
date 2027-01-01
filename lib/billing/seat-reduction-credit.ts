import type Stripe from "stripe";
import {
  type SeatBillingPeriod,
  seatUsageCycleMs,
  TIMED_USAGE_CYCLE_MS,
} from "@/lib/billing/team-seat-allowance";
import type { VacantSeat } from "@/lib/rate-limit/team-seats";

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

type SeatReductionInput = SeatBillingPeriod & {
  seatsRemoved: number;
  /** Seats without a current member, including any held for an invitation. */
  vacantSeats: number;
  /** The listed vacant seats. Any that are missing have a full allowance. */
  usedSeats: VacantSeat[];
  nowMs: number;
  /** Included usage one seat receives per usage cycle. */
  seatAllowancePoints: number;
};

export type SeatReductionPricing = {
  /** Part of Stripe's time-based credit to withhold, from 0 to 1. */
  withheldShare: number;
  /** The listed seats this reduction gives up. */
  givenUp: VacantSeat[];
};

/**
 * Stripe credits removed seats for the time left in the billing period. When
 * more of a seat's included usage is gone than the elapsed time paid for,
 * withhold the difference so the credit covers only what is unused.
 *
 * Each seat is priced on its own and the least used seats go first, so the
 * total is the same whether seats are removed together or one at a time.
 */
export function priceSeatReduction({
  seatsRemoved,
  vacantSeats,
  usedSeats,
  isYearly,
  periodStartMs,
  periodEndMs,
  nowMs,
  seatAllowancePoints,
}: SeatReductionInput): SeatReductionPricing {
  const cycleMs = seatUsageCycleMs({ isYearly, periodStartMs, periodEndMs });
  // Until a renewal is paid, monthly records may describe the period before it.
  const isFromEarlierPeriod = (seat: VacantSeat): boolean =>
    seat.usedUntilMs <= periodStartMs ||
    (seat.refreshesAtMs > 0 &&
      seat.refreshesAtMs - TIMED_USAGE_CYCLE_MS < periodStartMs);
  const withheldMs = (seat: VacantSeat): number => {
    if (!isYearly && isFromEarlierPeriod(seat)) return 0;
    // Without a known yearly refresh, give the full time-based credit.
    const cycleEndMs = isYearly
      ? Math.min(seat.refreshesAtMs || nowMs, periodEndMs)
      : periodEndMs;
    const unusedMs = (seat.remainingPoints / seatAllowancePoints) * cycleMs;
    return Math.max(0, cycleEndMs - nowMs - unusedMs);
  };

  const unusedSeats = Math.max(0, vacantSeats - usedSeats.length);
  const givenUp = usedSeats
    .map((seat) => ({ seat, withheldMs: withheldMs(seat) }))
    .sort(
      (a, b) =>
        a.withheldMs - b.withheldMs ||
        b.seat.remainingPoints - a.seat.remainingPoints,
    )
    .slice(0, Math.max(0, seatsRemoved - unusedSeats));

  const timeLeftMs = seatsRemoved * (periodEndMs - nowMs);
  const totalWithheldMs = givenUp.reduce((sum, s) => sum + s.withheldMs, 0);
  return {
    withheldShare:
      timeLeftMs > 0 ? Math.min(1, totalWithheldMs / timeLeftMs) : 0,
    givenUp: givenUp.map(({ seat }) => seat),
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
