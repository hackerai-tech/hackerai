import { seatReductionAdjustment } from "../seat-reduction-credit";

const DAY = 24 * 60 * 60 * 1000;
const start = Date.UTC(2026, 8, 1);
const ALLOWANCE = 400_000;
const none = { amount: 0, settledPoints: 0, coveredPoints: 0 };

// $40 seats on a 30-day month; two of five seats occupied after members left.
const monthly = (
  day: number,
  overrides: Partial<Parameters<typeof seatReductionAdjustment>[0]> = {},
) =>
  seatReductionAdjustment({
    currentQuantity: 5,
    newQuantity: 2,
    vacantSeats: 3,
    unitAmount: 4_000,
    isYearly: false,
    periodStartMs: start,
    periodEndMs: start + 30 * DAY,
    nowMs: start + day * DAY,
    seatAllowancePoints: ALLOWANCE,
    removedUsagePoints: 0,
    removedUsageCycleEndMs: start + 30 * DAY,
    ...overrides,
  });

describe("seatReductionAdjustment", () => {
  it("keeps the full time-based credit for seats nobody used", () => {
    expect(monthly(3)).toEqual(none);
  });

  it("withholds the whole credit when the removed seats used everything", () => {
    // 27 of 30 days left on three $40 seats is $108.
    expect(monthly(3, { removedUsagePoints: 3 * ALLOWANCE })).toEqual({
      amount: 10_800,
      settledPoints: 1_080_000,
      coveredPoints: 120_000,
    });
  });

  it("does not reduce the credit for usage in line with the elapsed time", () => {
    expect(monthly(15, { removedUsagePoints: 1.5 * ALLOWANCE })).toEqual({
      ...none,
      coveredPoints: 600_000,
    });
  });

  it("withholds only usage beyond the elapsed time", () => {
    // Half used after 10 days: 15 unused days are credited, 5 are withheld.
    expect(
      monthly(10, {
        currentQuantity: 3,
        vacantSeats: 1,
        removedUsagePoints: ALLOWANCE / 2,
      }),
    ).toEqual({ amount: 666, settledPoints: 66_667, coveredPoints: 133_333 });
  });

  it("attributes usage to seats that stay vacant first", () => {
    const used = { removedUsagePoints: ALLOWANCE };
    expect(monthly(0, { ...used, newQuantity: 4 })).toEqual(none);
    expect(
      monthly(0, { ...used, currentQuantity: 3, vacantSeats: 1 }),
    ).toMatchObject({ amount: 4_000 });
  });

  it("does not charge the new period for usage from the finished one", () => {
    // Renewed on day 30, but the paid renewal has not cleared the counter yet.
    expect(
      monthly(30, {
        periodStartMs: start + 30 * DAY,
        periodEndMs: start + 60 * DAY,
        removedUsagePoints: 3 * ALLOWANCE,
      }),
    ).toMatchObject({ amount: 0, settledPoints: 0 });
  });

  it("never withholds more than Stripe credits after rounding", () => {
    // Stripe rounds each line: 5 x 1999 x 1/3 less 4 x 1999 x 1/3 is 667 - 1.
    for (const unitAmount of [1_999, 2_501, 3_333, 4_999]) {
      for (let day = 0; day < 30; day += 0.37) {
        const left = (30 - day) / 30;
        const { amount } = monthly(day, {
          newQuantity: 4,
          vacantSeats: 1,
          unitAmount,
          removedUsagePoints: ALLOWANCE,
        });
        expect(amount).toBeLessThanOrEqual(
          Math.round(5 * unitAmount * left) - Math.round(4 * unitAmount * left),
        );
      }
    }
  });

  describe("yearly seats", () => {
    const yearly = (removedUsageCycleEndMs?: number) =>
      monthly(40, {
        isYearly: true,
        currentQuantity: 3,
        vacantSeats: 1,
        unitAmount: 36_500,
        periodEndMs: start + 365 * DAY,
        removedUsagePoints: ALLOWANCE,
        removedUsageCycleEndMs,
      });

    it("withholds at most what is left of the current 30-day cycle", () => {
      // $365 a year is $1 a day, and this cycle has 20 days left.
      expect(yearly(start + 60 * DAY)).toEqual({
        amount: 2_000,
        settledPoints: 266_667,
        coveredPoints: 133_333,
      });
    });

    it("credits the full time left when the cycle is unknown", () => {
      expect(yearly(undefined)).toMatchObject({ amount: 0, settledPoints: 0 });
    });
  });
});
