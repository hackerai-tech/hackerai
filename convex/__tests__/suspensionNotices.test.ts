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
