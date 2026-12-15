// This multiplier defines the dollar value of stored Extra Usage points.
// Keep it stable so pricing changes do not revalue existing prepaid balances.
export const EXTRA_USAGE_MULTIPLIER = 1.5;
export const EXTRA_USAGE_POINTS_PER_DOLLAR = 10_000;

export const extraUsageDollarsToPoints = (dollars: number): number => {
  if (!Number.isFinite(dollars) || dollars <= 0) return 0;
  // Convert payments in integer cents before dividing. For example, $14.94
  // otherwise lands just below 99,600 points and floors a point short.
  const cents = Math.round(dollars * 100);
  if (cents / 100 === dollars) {
    return Math.floor(
      (cents * EXTRA_USAGE_POINTS_PER_DOLLAR) / (100 * EXTRA_USAGE_MULTIPLIER),
    );
  }
  // Balance and cap calculations can carry fractions of a cent.
  return Math.floor(
    (dollars / EXTRA_USAGE_MULTIPLIER) * EXTRA_USAGE_POINTS_PER_DOLLAR,
  );
};

export const extraUsagePointsToDollars = (points: number): number =>
  Number.isFinite(points) && points > 0
    ? (points / EXTRA_USAGE_POINTS_PER_DOLLAR) * EXTRA_USAGE_MULTIPLIER
    : 0;
