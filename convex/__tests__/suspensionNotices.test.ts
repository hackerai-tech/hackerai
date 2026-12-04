jest.mock("../lib/serviceFunctions", () => ({
  internalMutation: (config: unknown) => config,
}));

import * as notices from "../suspensionNotices";

const run = (name: keyof typeof notices, ctx: any, args: any) =>
  (notices[name] as any).handler(ctx, args);

function fixture(overrides: Record<string, unknown> = {}) {
  const row: any = {
    _id: "suspension",
    user_id: "user_1",
    status: "active",
    category: "dispute_fraudulent",
    source_id: "dp_1",
    notice_status: "pending",
    notice_attempts: 0,
    ...overrides,
  };
  const ctx: any = {
    db: {
      get: async () => row,
      patch: async (_id: string, patch: any) => Object.assign(row, patch),
    },
    scheduler: { runAfter: jest.fn() },
  };
  return { row, ctx };
}

describe("suspension notices", () => {
  it("cancels a queued notice when support lifts the ban first", async () => {
    const { row, ctx } = fixture({ status: "resolved" });
    await expect(
      run("claim", ctx, { suspensionId: "suspension" }),
    ).resolves.toBeNull();
    expect(row.notice_status).toBe("canceled");
  });

  it("gives up after the last retryable attempt", async () => {
    const { row, ctx } = fixture();
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claim = await run("claim", ctx, { suspensionId: "suspension" });
      expect(claim).toEqual({
        userId: "user_1",
        reason: "dispute_fraudulent:dp_1",
        attempt,
      });
      await run("finish", ctx, {
        suspensionId: "suspension",
        attempt,
        status: "retry",
        error: "http_429:10004",
      });
    }
    expect(row.notice_status).toBe("failed");
    expect(row.notice_error).toBe("http_429:10004");
    // Three retries were scheduled; the fourth result ended the notice.
    const retries = ctx.scheduler.runAfter.mock.calls.filter(
      ([delay]: [number]) => delay !== 120_000,
    );
    expect(retries.map(([delay]: [number]) => delay)).toEqual([
      60_000, 240_000, 960_000,
    ]);
  });

  it("marks an interrupted send uncertain instead of resending it", async () => {
    const { row, ctx } = fixture();
    const claim = await run("claim", ctx, { suspensionId: "suspension" });
    await run("expireClaim", ctx, {
      suspensionId: "suspension",
      attempt: claim.attempt,
    });
    expect(row.notice_status).toBe("uncertain");
    // A late result from the expired attempt cannot change the outcome.
    await run("finish", ctx, {
      suspensionId: "suspension",
      attempt: claim.attempt,
      status: "retry",
    });
    expect(row.notice_status).toBe("uncertain");
  });
});

describe("requeuePlanRefused", () => {
  function table() {
    const rows: any[] = [
      // Refused by the old plan while the ban is still active: resend.
      {
        _id: "refused",
        status: "active",
        category: "dispute_fraudulent",
        notice_status: "failed",
        notice_error: "http_403:10208",
        notice_attempts: 1,
      },
      // Ban lifted since: the customer no longer needs a suspension email.
      {
        _id: "lifted",
        status: "resolved",
        category: "dispute_fraudulent",
        notice_status: "failed",
        notice_error: "http_403:10208",
        notice_attempts: 1,
      },
      // A bounce may mean the address is bad; a plan upgrade does not fix it.
      {
        _id: "bounced",
        status: "active",
        category: "dispute_fraudulent",
        notice_status: "failed",
        notice_error: "permanent_bounce",
        notice_attempts: 1,
      },
      {
        _id: "sent",
        status: "active",
        category: "security_abuse",
        notice_status: "sent",
        notice_attempts: 1,
      },
    ];
    const ctx: any = {
      db: {
        query: () => ({
          async *[Symbol.asyncIterator]() {
            yield* rows;
          },
        }),
        get: async (id: string) => rows.find((row) => row._id === id),
        patch: async (id: string, patch: any) =>
          Object.assign(
            rows.find((row) => row._id === id),
            patch,
          ),
      },
      scheduler: { runAfter: jest.fn() },
    };
    return { rows, ctx };
  }

  it("counts without changing anything on a dry run", async () => {
    const { rows, ctx } = table();
    await expect(
      run("requeuePlanRefused", ctx, { dryRun: true }),
    ).resolves.toEqual({ matched: 1, requeued: 0 });
    expect(rows[0].notice_status).toBe("failed");
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });

  it("resends only plan-refused notices for active bans", async () => {
    const { rows, ctx } = table();
    await expect(
      run("requeuePlanRefused", ctx, { dryRun: false }),
    ).resolves.toEqual({ matched: 1, requeued: 1 });
    expect(rows.map((row) => row.notice_status)).toEqual([
      "pending",
      "failed",
      "failed",
      "sent",
    ]);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(ctx.scheduler.runAfter.mock.calls[0][2]).toEqual({
      suspensionId: "refused",
    });
    // A new attempt number, so the refused attempt's lease timer cannot
    // expire the resend.
    const claim = await run("claim", ctx, { suspensionId: "refused" });
    expect(claim).toMatchObject({ attempt: 2 });
    await run("expireClaim", ctx, { suspensionId: "refused", attempt: 1 });
    expect(rows[0].notice_status).toBe("sending");
  });
});
