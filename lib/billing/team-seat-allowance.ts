import type { SubscriptionInvoiceLineFacts } from "@/lib/billing/subscription-invoice-reset";
import type { AddedTeamSeats } from "@/lib/rate-limit/team-seats";

/** Included usage that no paid renewal refreshes, as on yearly plans. */
export const TIMED_USAGE_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;

/** The billing period a Team's seats are paid for. */
export type SeatBillingPeriod = {
  isYearly: boolean;
  periodStartMs: number;
  periodEndMs: number;
};

/** How long one full allowance lasts. */
export const seatUsageCycleMs = ({
  isYearly,
  periodStartMs,
  periodEndMs,
}: SeatBillingPeriod): number =>
  isYearly ? TIMED_USAGE_CYCLE_MS : periodEndMs - periodStartMs;

/** Included usage that a seat's prorated price pays for from `fromMs` on. */
export const proratedSeatPoints = (
  period: SeatBillingPeriod,
  fromMs: number,
  seatAllowancePoints: number,
): number => {
  const share = (period.periodEndMs - fromMs) / seatUsageCycleMs(period);
  return Math.round(seatAllowancePoints * Math.max(0, Math.min(1, share)));
};

/**
 * Seats that a paid subscription-update invoice added partway through the
 * current billing period, or null when it added none or they cost full price.
 *
 * Stripe credits the time left on the old quantity and charges it on the new
 * one, both from the moment of the change. On an upgrade to Team the credit is
 * for the one personal plan, whose owner's allowance is converted separately.
 */
export function addedTeamSeats(
  lines: SubscriptionInvoiceLineFacts[],
  period: SeatBillingPeriod & { priceId: string },
  seatAllowancePoints: number,
): AddedTeamSeats | null {
  const charge = lines.find(
    (line) =>
      line.proration &&
      line.amount > 0 &&
      line.priceId === period.priceId &&
      line.periodEndSeconds === period.periodEndMs / 1000,
  );
  const credit = lines.find(
    (line) =>
      line.proration &&
      line.amount < 0 &&
      line.periodStartSeconds === charge?.periodStartSeconds,
  );
  if (!charge?.quantity || !charge.periodStartSeconds || !credit?.quantity) {
    return null;
  }

  const seats = charge.quantity - credit.quantity;
  const allocationPoints = proratedSeatPoints(
    period,
    charge.periodStartSeconds * 1000,
    seatAllowancePoints,
  );
  return seats > 0 && allocationPoints < seatAllowancePoints
    ? {
        seats,
        allocationPoints,
        isYearly: period.isYearly,
        periodEndMs: period.periodEndMs,
      }
    : null;
}
