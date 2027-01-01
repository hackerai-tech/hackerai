// scripts/verify-paid-usage-ledger.mjs runs the Lua scripts on a real Redis.
import { createRedisClient } from "../redis";
import {
  addTeamSeats,
  getVacantSeats,
  renewTeamSeats,
  vacateTeamSeat,
} from "../team-seats";

jest.mock("../redis", () => ({ createRedisClient: jest.fn() }));

const redis = { eval: jest.fn(), hgetall: jest.fn() };

describe("team seats", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    // Only a paid renewal refreshes a monthly seat, so members need its date.
    { isYearly: false, monthlyPeriodEnd: 5_000, refreshesAtMs: 0 },
    { isYearly: true, monthlyPeriodEnd: 0, refreshesAtMs: 5_000 },
  ])(
    "records when added seats refresh (yearly: $isYearly)",
    async ({ isYearly, monthlyPeriodEnd, refreshesAtMs }) => {
      await addTeamSeats("org_1", "in_1", {
        seats: 2,
        allocationPoints: 40_000,
        isYearly,
        periodEndMs: 5_000,
      });

      const [, keys, [, periodEnd, seat, ...ids]] = redis.eval.mock.calls[0];
      expect(keys[2]).toBe("team:seats_added:org_1:in_1");
      expect(periodEnd).toBe(monthlyPeriodEnd);
      expect(JSON.parse(seat)).toMatchObject({
        allocationPoints: 40_000,
        remainingPoints: 40_000,
        refreshesAtMs,
      });
      expect(new Set(ids).size).toBe(2);
    },
  );

  it("renews the whole Team in one call and reports each member in order", async () => {
    redis.eval.mockResolvedValue([
      [1, 1, 900],
      [2, 0, 0],
      [0, 0, 0],
    ]);

    await expect(
      renewTeamSeats(
        "org_1",
        ["user_1", "user_2", "user_3"],
        { subscriptionId: "sub_1", invoiceId: "in_1", occurredAtMs: 1_000 },
        5,
      ),
    ).resolves.toEqual([
      {
        outcome: "applied",
        recoveredFromPaymentFailure: true,
        paymentFailureAtMs: 900,
      },
      { outcome: "already_applied", recoveredFromPaymentFailure: false },
      { outcome: "stale", recoveredFromPaymentFailure: false },
    ]);

    expect(redis.eval).toHaveBeenCalledTimes(1);
    const [, keys, args] = redis.eval.mock.calls[0];
    expect(keys.slice(2)).toEqual([
      "usage:monthly:user_1:team",
      "usage:monthly:user_2:team",
      "usage:monthly:user_3:team",
    ]);
    // Stripe dates are in seconds, the ledger's in milliseconds.
    expect(args.slice(6)).toEqual([1_000, "sub_1", "in_1", 5_000]);
  });

  it("fails a renewal when Redis is not configured, so Stripe retries", async () => {
    (createRedisClient as jest.Mock).mockReturnValue(null);

    await expect(
      renewTeamSeats("org_1", ["user_1"], {
        subscriptionId: "sub_1",
        invoiceId: "in_1",
        occurredAtMs: 1_000,
      }),
    ).rejects.toThrow("not configured");
  });

  it("rejects instead of reporting no used seats when Redis is unavailable", async () => {
    redis.hgetall.mockRejectedValue(new Error("Redis unavailable"));

    await expect(getVacantSeats("org_1")).rejects.toThrow("Redis unavailable");
  });

  it("completes a member's removal when Redis is unavailable", async () => {
    redis.eval.mockRejectedValue(new Error("Redis unavailable"));

    await expect(vacateTeamSeat("org_1", "user_1")).resolves.toBeUndefined();
  });
});
