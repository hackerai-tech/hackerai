import { priceSeatReduction } from "../seat-reduction-credit";

const DAY = 24 * 60 * 60 * 1000;
const start = Date.UTC(2026, 8, 1);
const ALLOWANCE = 400_000;

/** Seats left on day 1 of the period, by the share of their allowance used. */
const left = (...shares: number[]) =>
  shares.map((share, index) => ({
    userId: `user_${index}`,
    usedPoints: share * ALLOWANCE,
    usedUntilMs: start + DAY,
  }));

const reduce = (
  day: number,
  overrides: Partial<Parameters<typeof priceSeatReduction>[0]>,
) =>
  priceSeatReduction({
    seatsRemoved: 1,
    vacantSeats: 1,
    removedSeats: [],
    isYearly: false,
    periodStartMs: start,
    periodEndMs: start + 30 * DAY,
    nowMs: start + day * DAY,
    seatAllowancePoints: ALLOWANCE,
    ...overrides,
  });

describe("priceSeatReduction", () => {
  it("keeps the full time-based credit for seats nobody used", () => {
    expect(reduce(3, { seatsRemoved: 3, vacantSeats: 3 })).toEqual({
      withheldShare: 0,
      claims: [],
    });
  });

  it.each([
    { name: "everything used", day: 3, used: 1, share: 1, settled: 360_000 },
    { name: "used in line with time", day: 15, used: 0.5, share: 0 },
    // 15 of 20 days left are unused, so 5 are withheld.
    { name: "used ahead of time", day: 10, used: 0.5, share: 5 / 20 },
  ])("withholds only usage beyond the elapsed time: $name", (example) => {
    const { withheldShare, claims } = reduce(example.day, {
      removedSeats: left(example.used),
    });

    expect(withheldShare).toBeCloseTo(example.share);
    expect(claims).toEqual([
      {
        userId: "user_0",
        usedPoints: example.used * ALLOWANCE,
        settledPoints:
          example.settled ??
          Math.round((ALLOWANCE * example.share * (30 - example.day)) / 30),
      },
    ]);
  });

  it("does not let an unused seat offset a used one", () => {
    // Half the time is left. One seat earns all of it back, the other none.
    expect(
      reduce(15, {
        seatsRemoved: 2,
        vacantSeats: 2,
        removedSeats: left(1),
      }).withheldShare,
    ).toBeCloseTo(0.5);
  });

  it("does not let extra seats bought before the reduction hide a used one", () => {
    // Ten vacant seats, one of them used up: nine are credited in full.
    expect(
      reduce(3, {
        seatsRemoved: 10,
        vacantSeats: 10,
        removedSeats: left(1),
      }).withheldShare,
    ).toBeCloseTo(0.1);
  });

  it("credits the same total when seats are removed one at a time", () => {
    let seats = left(0.9, 0.2, 0.6, 1);
    let vacantSeats = 5;
    let oneAtATime = 0;
    const together = reduce(8, {
      seatsRemoved: 5,
      vacantSeats,
      removedSeats: seats,
    });
    while (vacantSeats > 0) {
      const { withheldShare, claims } = reduce(8, {
        vacantSeats,
        removedSeats: seats,
      });
      oneAtATime += withheldShare;
      vacantSeats -= 1;
      seats = seats.filter(({ userId }) => userId !== claims[0]?.userId);
    }

    expect(together.withheldShare).toBeGreaterThan(0);
    expect(oneAtATime).toBeCloseTo(5 * together.withheldShare);
  });

  it("gives up the least used seats while others stay vacant", () => {
    const { withheldShare, claims } = reduce(3, {
      seatsRemoved: 2,
      vacantSeats: 3,
      removedSeats: left(1, 0.05),
    });
    expect(withheldShare).toBe(0);
    expect(claims.map(({ userId }) => userId)).toEqual(["user_1"]);
  });

  it.each([
    { name: "left before it", usedUntilMs: start + 20 * DAY },
    // Their bucket still belongs to the finished period.
    { name: "left just after it", usedUntilMs: start + 30 * DAY },
    // Joined mid-period, so only a timer or the renewal refreshes the bucket.
    {
      name: "had joined mid-period",
      usedUntilMs: start + 30.5 * DAY,
      refreshesAtMs: start + 45 * DAY,
    },
  ])(
    "does not charge an unpaid renewal for a member who $name",
    ({ usedUntilMs, refreshesAtMs }) => {
      const [seat] = left(1);
      const removedSeats = [{ ...seat, usedUntilMs, refreshesAtMs }];
      const renewed = {
        periodStartMs: start + 30 * DAY,
        periodEndMs: start + 60 * DAY,
        removedSeats,
      };
      expect(reduce(30.6, renewed).withheldShare).toBe(0);
    },
  );

  it("withholds usage of a member who joined during this monthly period", () => {
    const [seat] = left(1);
    const removedSeats = [
      {
        ...seat,
        usedUntilMs: start + 20 * DAY,
        refreshesAtMs: start + 45 * DAY,
      },
    ];
    expect(reduce(20, { removedSeats }).withheldShare).toBeCloseTo(1);
  });

  describe("yearly seats", () => {
    const yearly = (
      day: number,
      refreshDays: (number | undefined)[],
      seatsRemoved = refreshDays.length,
    ) =>
      reduce(day, {
        isYearly: true,
        periodEndMs: start + 365 * DAY,
        seatsRemoved,
        vacantSeats: refreshDays.length,
        removedSeats: left(...refreshDays.map(() => 1)).map((seat, index) => {
          const refreshDay = refreshDays[index];
          return {
            ...seat,
            ...(refreshDay && { refreshesAtMs: start + refreshDay * DAY }),
          };
        }),
      });

    it("withholds at most what is left of the seat's 30-day cycle", () => {
      const { withheldShare, claims } = yearly(40, [60]);
      expect(withheldShare).toBeCloseTo(20 / 325);
      expect(claims[0].settledPoints).toBe(266_667);
    });

    it("prices each seat from its own cycle", () => {
      // One refreshes tomorrow, the other in 29 days.
      expect(yearly(1, [2, 30]).withheldShare).toBeCloseTo(30 / (2 * 364));
      expect(yearly(1, [2, 30], 1).withheldShare).toBeCloseTo(1 / 364);
    });

    it("credits the full time left after the cycle or when it is unknown", () => {
      expect(yearly(40, [30]).withheldShare).toBe(0);
      expect(yearly(40, [undefined]).withheldShare).toBe(0);
    });
  });
});
