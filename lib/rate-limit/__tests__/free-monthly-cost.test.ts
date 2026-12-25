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

  it("records actual free usage cost as monthly points retained for a possible late intro", async () => {
    mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    const { recordFreeMonthlyCost } = getIsolatedModule();

    jest.useFakeTimers().setSystemTime(new Date("2026-12-22T00:00:00Z"));
    try {
      await recordFreeMonthlyCost("user-123", 0.0123);
    } finally {
      jest.useRealTimers();
    }

    // No owner lookup: month end plus the 30-day intro and 7-day grace,
    // and the subject's recurring weekly window if it has one.
    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      [
        "free_monthly_cost:user-123:2026-12",
        "free_recurring_weekly:v1:user-123",
      ],
      [
        123,
        Date.parse("2027-01-01T00:00:00Z") + 37 * 24 * 60 * 60 * 1000,
        Date.parse("2026-12-22T00:00:00Z"),
        "",
        180 * 24 * 60 * 60 * 1000,
      ],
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
      const DAYS_37 = 37 * 24 * 60 * 60 * 1000;
      expect(first[1]).toEqual([
        "free_monthly_cost:quota-subject:2026-10",
        "free_monthly_subagent_cost:quota-subject:run-123",
        "free_recurring_weekly:v1:quota-subject",
      ]);
      // Cumulative points, the month's retention, and a checkpoint that
      // outlives any intro grace so a late replay cannot recharge.
      expect(first[2].slice(0, 3)).toEqual([
        100,
        Date.parse("2026-11-01T00:00:00Z") + DAYS_37,
        DAYS_37,
      ]);
      expect(second[1]).toEqual([
        "free_monthly_cost:quota-subject:2026-11",
        first[1][1],
        first[1][2],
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
        `free_recurring_weekly:v1:${subject}`,
      ],
      [100, expect.any(Number), expect.any(Number), "", expect.any(Number)],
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

  describe("capped-refill arm", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const signup = Date.parse("2026-12-20T15:30:00.000Z");
    const refill = { period: "refill" as const, anchorMs: signup };
    const intro = { period: "intro" as const, anchorMs: signup };
    const key = (month: string) => `free_monthly_cost:quota-subject:${month}`;
    const ledger = (points: Record<string, number>) =>
      mockGet.mockImplementation(async (k) => points[k as string] ?? null);

    beforeEach(() => {
      mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("leaves $0.30 at the day-seven refill after $0.20 of spend", async () => {
      jest.useFakeTimers().setSystemTime(signup + 2 * DAY_MS);
      ledger({ [key("2026-12")]: 2000 });
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, refill),
      ).resolves.toMatchObject({
        allowancePeriod: "refill",
        monthlyLimitPoints: 2500,
        monthlyRemainingAtStart: 500,
        monthlyResetTime: new Date(signup + 7 * DAY_MS),
      });

      jest.setSystemTime(signup + 7 * DAY_MS);
      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, intro),
      ).resolves.toMatchObject({
        allowancePeriod: "intro",
        monthlyLimitPoints: 5000,
        monthlyRemainingAtStart: 3000,
      });
    });

    it("keeps counting the signup month after the UTC month changes", async () => {
      jest.useFakeTimers().setSystemTime(Date.parse("2027-01-05T00:00:00Z"));
      // The December spend includes another account's before signup.
      ledger({ [key("2026-12")]: 3000, [key("2027-01")]: 1000 });
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, intro),
      ).resolves.toMatchObject({
        monthlyRemainingAtStart: 1000,
        // Day 30, when January's $0.10 still leaves monthly room.
        monthlyResetTime: new Date(signup + 30 * DAY_MS),
      });
      expect(mockGet.mock.calls.map(([k]) => k)).toEqual([
        key("2026-12"),
        key("2027-01"),
      ]);
      // A preflight check must not modify recorded spend.
      expect(mockEval).not.toHaveBeenCalled();
    });

    it("reads all three months of an intro that spans February", async () => {
      const lateJanuary = Date.parse("2027-01-31T12:00:00.000Z");
      jest.useFakeTimers().setSystemTime(Date.parse("2027-03-01T08:00:00Z"));
      ledger({
        [key("2027-01")]: 1000,
        [key("2027-02")]: 2000,
        [key("2027-03")]: 1500,
      });
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, {
          period: "intro",
          anchorMs: lateJanuary,
        }),
      ).resolves.toMatchObject({ monthlyRemainingAtStart: 500 });
    });

    it("blocks the first $0.25 until the refill without calling it monthly", async () => {
      jest.useFakeTimers().setSystemTime(signup + DAY_MS);
      ledger({ [key("2026-12")]: 2500 });
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, refill),
      ).rejects.toMatchObject({
        type: "rate_limit",
        cause:
          "You've used your free allowance. Your one-time refill arrives on Dec 27 (UTC). Upgrade for higher limits.",
        metadata: expect.objectContaining({
          resetTimestamp: signup + 7 * DAY_MS,
          capReason: "free_monthly_exhausted",
          allowancePeriod: "refill",
        }),
      });
    });

    it.each([
      [
        "day 30 when that month still has monthly room",
        { [key("2026-12")]: 4000, [key("2027-01")]: 1000 },
        Date.parse("2027-01-19T15:30:00.000Z"),
      ],
      [
        "the next month when day 30's month is already exhausted",
        { [key("2026-12")]: 2000, [key("2027-01")]: 3000 },
        Date.parse("2027-02-01T00:00:00.000Z"),
      ],
    ])(
      "points an exhausted intro to %s",
      async (_label, points, expectedReset) => {
        jest.useFakeTimers().setSystemTime(Date.parse("2027-01-10T00:00:00Z"));
        ledger(points);
        const { checkFreeMonthlyCostLimit } = getIsolatedModule();

        await expect(
          checkFreeMonthlyCostLimit("quota-subject", undefined, intro),
        ).rejects.toMatchObject({
          cause: expect.stringContaining("Monthly limits resume on"),
          metadata: expect.objectContaining({
            resetTimestamp: expectedReset,
            allowancePeriod: "intro",
          }),
        });
      },
    );

    it("skips a refill that an overrun already consumed", async () => {
      jest.useFakeTimers().setSystemTime(signup + DAY_MS);
      ledger({ [key("2026-12")]: 5200 });
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, refill),
      ).rejects.toMatchObject({
        // Day 30, in a month with no spend yet.
        metadata: expect.objectContaining({
          allowancePeriod: "intro",
          resetTimestamp: Date.parse("2027-01-19T15:30:00.000Z"),
        }),
      });
    });

    it("keeps a restricted policy on the monthly allowance", async () => {
      jest.useFakeTimers().setSystemTime(signup + DAY_MS);
      ledger({ [key("2026-12")]: 500 });
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      const snapshot = await checkFreeMonthlyCostLimit(
        "quota-subject",
        { dailyRequests: 5, monthlyCostDollars: 0.1 },
        intro,
      );

      expect(snapshot).toMatchObject({
        monthlyLimitPoints: 1000,
        monthlyRemainingAtStart: 500,
        monthlyResetTime: new Date(Date.parse("2027-01-01T00:00:00Z")),
      });
      expect(snapshot.allowancePeriod).toBeUndefined();
    });

    it("blocks a frozen run once its intro ledger may have expired", async () => {
      jest.useFakeTimers().setSystemTime(signup + 37 * DAY_MS);
      ledger({});
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, intro),
      ).rejects.toMatchObject({
        metadata: expect.objectContaining({
          capReason: "free_monthly_exhausted",
        }),
      });
    });

    it("charges the month bucket exactly as the monthly path does", async () => {
      jest.useFakeTimers().setSystemTime(Date.parse("2026-12-22T00:00:00Z"));
      const { recordFreeMonthlyCost } = getIsolatedModule();

      await recordFreeMonthlyCost("quota-subject", 0.0123, intro);
      await recordFreeMonthlyCost("quota-subject", 0.0123);

      // One ledger: same script, key and retention, which outlasts this
      // signup's intro plus grace.
      expect(mockEval.mock.calls[0]).toEqual(mockEval.mock.calls[1]);
      expect(mockEval.mock.calls[0].slice(1)).toEqual([
        [key("2026-12"), "free_recurring_weekly:v1:quota-subject"],
        [
          123,
          Date.parse("2027-01-01T00:00:00Z") + 37 * DAY_MS,
          Date.parse("2026-12-22T00:00:00Z"),
          "",
          180 * DAY_MS,
        ],
      ]);
    });

    it("sums a child's checkpoint with the earlier intro months", async () => {
      jest.useFakeTimers().setSystemTime(Date.parse("2027-01-05T00:00:00Z"));
      mockEval.mockResolvedValue(5100);
      const { recordFreeMonthlySubagentCost } = getIsolatedModule();

      await expect(
        recordFreeMonthlySubagentCost(
          "quota-subject",
          "child-run",
          0.02,
          undefined,
          intro,
        ),
      ).resolves.toEqual({ usedPoints: 5100, limitPoints: 5000 });
      const [, keys, args] = mockEval.mock.calls[0] as [
        string,
        string[],
        number[],
      ];
      expect(keys).toEqual([
        key("2027-01"),
        // Shared with the monthly and weekly child paths.
        "free_monthly_subagent_cost:quota-subject:child-run",
        "free_recurring_weekly:v1:quota-subject",
        key("2026-12"),
      ]);
      expect(args.slice(0, 3)).toEqual([
        200,
        Date.parse("2027-02-01T00:00:00Z") + 37 * DAY_MS,
        37 * DAY_MS,
      ]);
    });
  });

  describe("recurring weekly allowance", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const anchorMs = Date.parse("2025-03-09T04:05:06.000Z");
    const windowStartMs = anchorMs + 93 * 7 * DAY_MS; // 2026-12-20T04:05:06Z
    const policy = {
      period: "recurring_weekly" as const,
      anchorMs,
      windowStartMs,
    };
    const resetMs = windowStartMs + 7 * DAY_MS;

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date("2026-12-24T12:00:00Z"));
      mockCreateRedisClient.mockReturnValue({ get: mockGet, eval: mockEval });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("checks the frozen window against the subject's record", async () => {
      mockEval.mockResolvedValue([1000, 2500]);
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, policy),
      ).resolves.toMatchObject({
        allowancePeriod: "weekly",
        monthlyLimitPoints: 2500,
        monthlyRemainingAtStart: 1500,
        monthlyResetTime: new Date(resetMs),
      });
      expect(mockEval.mock.calls[0].slice(1)).toEqual([
        ["free_recurring_weekly:v1:quota-subject"],
        [anchorMs, windowStartMs, 2500],
      ]);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it("blocks a spent window with its exact signup-aligned reset", async () => {
      mockEval.mockResolvedValue([2500, 2500]);
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();

      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, policy),
      ).rejects.toMatchObject({
        cause:
          "You've used your free weekly usage. Free usage resets on Dec 27 at 4:05 AM UTC. Upgrade for higher limits and more features.",
        metadata: expect.objectContaining({
          resetTimestamp: resetMs,
          capReason: "free_monthly_exhausted",
          allowancePeriod: "weekly",
        }),
      });
    });

    it.each<[string, () => void]>([
      [
        "a record for another anchor",
        () => mockEval.mockResolvedValue([-1, 2500]),
      ],
      [
        "a window whose ledger may be pruned",
        () => {
          jest.setSystemTime(resetMs + 7 * DAY_MS);
          mockEval.mockResolvedValue([0, 2500]);
        },
      ],
    ])("fails closed for %s", async (_label, arrange) => {
      arrange();
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();
      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, policy),
      ).rejects.toMatchObject({
        metadata: expect.objectContaining({
          capReason: "free_monthly_exhausted",
        }),
      });
    });

    it.each([
      ["a malformed reply", "2500"],
      ["a negative balance", [-5, 2500]],
      ["a fractional limit", [0, 2500.5]],
    ])("rejects %s instead of admitting spend", async (_label, reply) => {
      mockEval.mockResolvedValue(reply);
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();
      await expect(
        checkFreeMonthlyCostLimit("quota-subject", undefined, policy),
      ).rejects.toThrow("Invalid free weekly allowance balance");
    });

    it("keeps a restricted policy on the monthly allowance", async () => {
      const { checkFreeMonthlyCostLimit } = getIsolatedModule();
      const snapshot = await checkFreeMonthlyCostLimit(
        "quota-subject",
        { dailyRequests: 5, monthlyCostDollars: 0.1 },
        policy,
      );
      expect(mockGet).toHaveBeenCalledWith(
        "free_monthly_cost:quota-subject:2026-12",
      );
      expect(snapshot.allowancePeriod).toBeUndefined();
    });

    it("charges its frozen window and the month bucket in one write", async () => {
      const { recordFreeMonthlyCost } = getIsolatedModule();
      await recordFreeMonthlyCost("quota-subject", 0.0123, policy);
      // QA account resets must remove the record with the other ledgers.
      const { isFreeQuotaSubjectRateLimitKey } =
        jest.requireActual<typeof import("../key-cleanup")>("../key-cleanup");
      for (const key of mockEval.mock.calls[0][1] as string[]) {
        expect(isFreeQuotaSubjectRateLimitKey(key, "quota-subject")).toBe(true);
      }
      expect(mockEval.mock.calls[0].slice(1)).toEqual([
        [
          "free_monthly_cost:quota-subject:2026-12",
          "free_recurring_weekly:v1:quota-subject",
        ],
        [
          123,
          Date.parse("2027-01-01T00:00:00Z") + 37 * DAY_MS,
          Date.now(),
          windowStartMs,
          180 * DAY_MS,
        ],
      ]);
    });

    it("returns a child's window total and stops it on a mismatched record", async () => {
      mockEval.mockResolvedValueOnce([2600, 3100]);
      const { recordFreeMonthlySubagentCost } = getIsolatedModule();
      await expect(
        recordFreeMonthlySubagentCost(
          "quota-subject",
          "child-run",
          0.02,
          undefined,
          policy,
        ),
      ).resolves.toEqual({ usedPoints: 2600, limitPoints: 3100 });
      const [, keys, args] = mockEval.mock.calls[0] as [
        string,
        string[],
        number[],
      ];
      expect(keys).toEqual([
        "free_monthly_cost:quota-subject:2026-12",
        "free_monthly_subagent_cost:quota-subject:child-run",
        "free_recurring_weekly:v1:quota-subject",
      ]);
      expect(args[0]).toBe(200);
      expect(args.slice(5)).toEqual([windowStartMs, anchorMs, 2500]);

      jest.setSystemTime(resetMs + 7 * DAY_MS);
      mockEval.mockResolvedValueOnce([0, 2500]);
      await expect(
        recordFreeMonthlySubagentCost(
          "quota-subject",
          "child-run",
          0.02,
          undefined,
          policy,
        ),
      ).resolves.toEqual({ usedPoints: 2500, limitPoints: 2500 });
    });
  });

  describe("legacy weekly experiment arm", () => {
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
          "You've used your free weekly usage. Free usage resets on Dec 10 at 3:30 PM UTC. Upgrade for higher limits and more features.",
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
      expect(keys).toEqual([
        weeklyKey,
        mockGet.mock.calls[0][0],
        "free_recurring_weekly:v1:quota-subject",
      ]);
      // The week stays readable after its reset for runs that settle late.
      expect(args.slice(0, 3)).toEqual([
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
        parentKeys[0],
        parentKeys[1],
        "free_monthly_subagent_cost:quota-subject:child-run",
        parentKeys[2],
      ]);
      // Cumulative, not incremental: a retry re-sends the same total.
      expect(weeklyChild[2][0]).toBe(200);
      expect(monthlyChild[1][1]).toBe(weeklyChild[1][2]);
    });
  });
});
