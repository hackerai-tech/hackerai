import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";

describe("free monthly cost limit", () => {
  const mockCreateRedisClient = jest.fn();
  const mockGet = jest.fn();
  const mockEval = jest.fn();
  const originalEnv = process.env.FREE_MONTHLY_COST_LIMIT_USD;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    delete process.env.FREE_MONTHLY_COST_LIMIT_USD;
    mockGet.mockResolvedValue(null);
    mockEval.mockResolvedValue(1);
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.FREE_MONTHLY_COST_LIMIT_USD;
    } else {
      process.env.FREE_MONTHLY_COST_LIMIT_USD = originalEnv;
    }
  });

  const getIsolatedModule = () => {
    let isolatedModule: typeof import("../free-monthly-cost");

    jest.isolateModules(() => {
      jest.doMock("../redis", () => ({
        createRedisClient: mockCreateRedisClient,
      }));

      isolatedModule = require("../free-monthly-cost");
    });

    return isolatedModule!;
  };

  it("checks the default $0.25 monthly free cost cap", async () => {
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    mockGet.mockResolvedValue(1250);
    const { checkFreeMonthlyCostLimit } = getIsolatedModule();

    const snapshot = await checkFreeMonthlyCostLimit("user-123");

    expect(mockGet).toHaveBeenCalledWith(
      expect.stringMatching(/^free_monthly_cost:user-123:\d{4}-\d{2}$/),
    );
    expect(snapshot.monthlyLimitPoints).toBe(2500);
    expect(snapshot.monthlyRemainingAtStart).toBe(1250);
    expect(snapshot.extraUsageBalanceAtStart).toBe(0);
    expect(snapshot.extraUsageAutoReload).toBe(false);
    // A preflight check must not modify recorded spend.
    expect(mockEval).not.toHaveBeenCalled();
  });

  it("throws a rate-limit error when the monthly free cost cap is exhausted", async () => {
    process.env.FREE_MONTHLY_COST_LIMIT_USD = "0.01";
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    mockGet.mockResolvedValue(100);
    const { checkFreeMonthlyCostLimit } = getIsolatedModule();

    await expect(checkFreeMonthlyCostLimit("user-123")).rejects.toMatchObject({
      type: "rate_limit",
      surface: "chat",
      cause: expect.stringContaining("free monthly usage"),
    });
  });

  it("records actual free usage cost as monthly points", async () => {
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    const { recordFreeMonthlyCost } = getIsolatedModule();

    await recordFreeMonthlyCost("user-123", 0.0123);

    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      [expect.stringMatching(/^free_monthly_cost:user-123:\d{4}-\d{2}$/)],
      [123, expect.any(Number)],
    );
  });

  it("checkpoints child cost against one run across retries and a month rollover", async () => {
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    mockEval.mockResolvedValue(1200);
    const { recordFreeMonthlySubagentCost } = getIsolatedModule();

    jest.useFakeTimers().setSystemTime(new Date("2026-10-31T23:59:59Z"));
    try {
      await expect(
        recordFreeMonthlySubagentCost("quota-subject", "run-123", 0.01),
      ).resolves.toEqual({ usedPoints: 1200, limitPoints: 2500 });
      jest.setSystemTime(new Date("2026-11-01T00:00:01Z"));
      await recordFreeMonthlySubagentCost("quota-subject", "run-123", 0.015);

      const first = mockEval.mock.calls[0] as [string, string[], number[]];
      const second = mockEval.mock.calls[1] as [string, string[], number[]];
      expect(first[1]).toEqual([
        "free_monthly_cost:quota-subject:2026-10",
        "free_monthly_subagent_cost:quota-subject:run-123",
      ]);
      expect(first[2][0]).toBe(100);
      expect(second[1]).toEqual([
        "free_monthly_cost:quota-subject:2026-11",
        first[1][1],
      ]);
      expect(second[2][0]).toBe(150);
    } finally {
      jest.useRealTimers();
    }
  });

  it("fails closed when the child checkpoint returns an invalid total", async () => {
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    mockEval.mockResolvedValue("invalid");
    const { recordFreeMonthlySubagentCost } = getIsolatedModule();

    await expect(
      recordFreeMonthlySubagentCost("quota-subject", "run-123", 0.01),
    ).rejects.toThrow("invalid total");
  });

  it("can key free monthly usage by privacy-safe quota subject", async () => {
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    const { checkFreeMonthlyCostLimit, recordFreeMonthlyCost } =
      getIsolatedModule();
    const subject =
      "free_quota:v1:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

    await checkFreeMonthlyCostLimit(subject);
    await recordFreeMonthlyCost(subject, 0.01);

    expect(mockGet).toHaveBeenCalledWith(
      expect.stringMatching(
        /^free_monthly_cost:free_quota:v1:[a-f0-9]+:\d{4}-\d{2}$/,
      ),
    );
    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      [
        expect.stringMatching(
          /^free_monthly_cost:free_quota:v1:[a-f0-9]+:\d{4}-\d{2}$/,
        ),
      ],
      [100, expect.any(Number)],
    );
  });

  it("skips checks outside production when Redis is unavailable", async () => {
    mockCreateRedisClient.mockReturnValue(null);
    const { checkFreeMonthlyCostLimit, recordFreeMonthlyCost } =
      getIsolatedModule();

    const snapshot = await checkFreeMonthlyCostLimit("user-123");

    expect(snapshot.rateLimitSkipped).toBe(true);
    await expect(
      recordFreeMonthlyCost("user-123", 0.01),
    ).resolves.toBeUndefined();
  });

  describe("weekly experiment arm", () => {
    const week = {
      period: "weekly" as const,
      windowStartMs: Date.parse("2026-12-03T15:30:00.000Z"),
      resetMs: Date.parse("2026-12-10T15:30:00.000Z"),
    };
    const weeklyKey = `free_weekly_cost:v1:quota-subject:${week.windowStartMs}`;

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date("2026-12-06T12:00:00Z"));
      mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("checks the frozen week and reports its reset for the warning and error UI", async () => {
      mockGet.mockResolvedValue(1000);
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      const snapshot = await checkFreeMonthlyCostLimit(
        "quota-subject",
        undefined,
        week,
      );

      expect(mockGet).toHaveBeenCalledWith(weeklyKey);
      expect(snapshot).toMatchObject({
        allowancePeriod: "weekly",
        monthlyLimitPoints: 2500,
        monthlyRemainingAtStart: 1500,
        monthlyResetTime: new Date(week.resetMs),
      });
    });

    it("blocks an exhausted week with its reset and the existing cap reason", async () => {
      mockGet.mockResolvedValue(2500);
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, week),
      ).rejects.toMatchObject({
        type: "rate_limit",
        cause:
          "You've used your free weekly usage. Free usage resets on Dec 10. Upgrade for higher limits and more features.",
        metadata: expect.objectContaining({
          resetTimestamp: week.resetMs,
          capReason: "free_monthly_exhausted",
          allowancePeriod: "weekly",
        }),
      });
    });

    it("blocks a run still alive after its frozen week's ledger expired", async () => {
      // The ledger expires one week after the reset; an empty read there is
      // not zero usage.
      jest.setSystemTime(new Date("2026-12-17T15:30:00.000Z"));
      mockGet.mockResolvedValue(null);
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, week),
      ).rejects.toMatchObject({
        type: "rate_limit",
        metadata: expect.objectContaining({
          capReason: "free_monthly_exhausted",
        }),
      });
    });

    it("keeps a restricted policy on the monthly allowance", async () => {
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      const snapshot = await checkFreeMonthlyCostLimit(
        "quota-subject",
        { dailyRequests: 5, monthlyCostDollars: 0.1 },
        week,
      );

      expect(mockGet).toHaveBeenCalledWith(
        "free_monthly_cost:quota-subject:2026-12",
      );
      expect(snapshot.allowancePeriod).toBeUndefined();
    });

    it("shadows weekly cost into the exact monthly key a rollback checks", async () => {
      const { checkFreeMonthlyCostLimit, recordFreeMonthlyCost } =
        getIsolatedModule();

      await recordFreeMonthlyCost("quota-subject", 0.0123, week);
      // Switching the experiment off: the next check is monthly again.
      await checkFreeMonthlyCostLimit("quota-subject");

      expect(mockEval).toHaveBeenCalledTimes(1);
      const [, keys, args] = mockEval.mock.calls[0] as [
        string,
        string[],
        number[],
      ];
      expect(keys).toEqual([weeklyKey, mockGet.mock.calls[0][0]]);
      // The week stays readable after its reset for runs that settle late.
      expect(args).toEqual([
        123,
        week.resetMs + 7 * 24 * 60 * 60 * 1000,
        expect.any(Number),
      ]);
    });

    it("charges a child to its parent's week with the run checkpoint shared by both arms", async () => {
      mockEval.mockResolvedValue(2600);
      const { recordFreeMonthlyCost, recordFreeMonthlySubagentCost } =
        getIsolatedModule();

      await recordFreeMonthlyCost("quota-subject", 0.01, week);
      await expect(
        recordFreeMonthlySubagentCost(
          "quota-subject",
          "child-run",
          0.02,
          undefined,
          week,
        ),
      ).resolves.toEqual({ usedPoints: 2600, limitPoints: 2500 });
      await recordFreeMonthlySubagentCost("quota-subject", "child-run", 0.02);

      const parentKeys = mockEval.mock.calls[0][1] as string[];
      const weeklyChild = mockEval.mock.calls[1] as [
        string,
        string[],
        number[],
      ];
      const monthlyChild = mockEval.mock.calls[2] as [
        string,
        string[],
        number[],
      ];
      expect(weeklyChild[1]).toEqual([
        ...parentKeys,
        "free_monthly_subagent_cost:quota-subject:child-run",
      ]);
      // Cumulative, not incremental: a retry re-sends the same total.
      expect(weeklyChild[2][0]).toBe(200);
      expect(monthlyChild[1][1]).toBe(weeklyChild[1][2]);
    });
  });
});
