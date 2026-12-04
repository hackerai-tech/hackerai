jest.mock("../lib/serviceFunctions", () => ({
  internalMutation: (config: unknown) => config,
}));

import * as notices from "../suspensionNotices";

const run = (name: keyof typeof notices, ctx: any, args: any) =>
  (notices[name] as any).handler(ctx, args);

// Mimics the by_user_and_status index over an in-memory table.
const indexedQuery = (rows: any[]) => () => ({
  withIndex: (_index: string, range: (q: any) => unknown) => {
    const filters: Record<string, unknown> = {};
    const q = {
      eq: (field: string, value: unknown) => {
        filters[field] = value;
        return q;
      },
    };
    range(q);
    const matches = rows.filter((row) =>
      Object.entries(filters).every(([field, value]) => row[field] === value),
    );
    return {
      collect: async () => matches,
      order: () => ({ first: async () => matches[0] ?? null }),
    };
  },
  async *[Symbol.asyncIterator]() {
    yield* rows;
  },
});

function fixture(
  overrides: Record<string, unknown> = {},
  siblings: any[] = [],
) {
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
      query: indexedQuery([row, ...siblings]),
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

  it("emails an account once when several disputes ban it", async () => {
    const notified = {
      _id: "earlier",
      user_id: "user_1",
      status: "active",
      category: "dispute_fraudulent",
      notice_status: "sent",
    };
    const { row, ctx } = fixture({}, [notified]);
    await expect(
      run("claim", ctx, { suspensionId: "suspension" }),
    ).resolves.toBeNull();
    expect(row).toMatchObject({
      notice_status: "canceled",
      notice_error: "account_already_notified",
    });
  });

  it("waits for a sibling that is still sending, then sends if it failed", async () => {
    const sibling = {
      _id: "earlier",
      user_id: "user_1",
      status: "active",
      category: "dispute_fraudulent",
      notice_status: "sending",
    };
    const { row, ctx } = fixture({}, [sibling]);
    await expect(
      run("claim", ctx, { suspensionId: "suspension" }),
    ).resolves.toBeNull();
    expect(row.notice_status).toBe("pending");
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      120_000,
      expect.anything(),
      { suspensionId: "suspension" },
    );
    // Throttled on its last attempt: this ban still owes the account an email.
    sibling.notice_status = "failed";
    await expect(
      run("claim", ctx, { suspensionId: "suspension" }),
    ).resolves.toMatchObject({ attempt: 1 });
  });

  it("still emails a different reason, another account or after a failed notice", async () => {
    for (const sibling of [
      { category: "security_abuse", notice_status: "sent" },
      { user_id: "user_2", notice_status: "sent" },
      { notice_status: "failed" },
      // A queued sibling may yet be canceled by a lifted ban.
      { notice_status: "pending" },
      { status: "resolved", notice_status: "sent" },
    ]) {
      const { ctx } = fixture({}, [
        {
          _id: "other",
          user_id: "user_1",
          status: "active",
          category: "dispute_fraudulent",
          ...sibling,
        },
      ]);
      await expect(
        run("claim", ctx, { suspensionId: "suspension" }),
      ).resolves.toMatchObject({ attempt: 1 });
    }
  });

  it("cancels a restored email if the account is banned again first", async () => {
    const restoring = {
      status: "resolved",
      notice_status: "sent",
      restore_notice_status: "pending",
      restore_notice_attempts: 0,
    };
    const ready = fixture(restoring);
    await expect(
      run("claim", ready.ctx, {
        suspensionId: "suspension",
        kind: "restoration",
      }),
    ).resolves.toMatchObject({ attempt: 1 });
    // The ban notice receipt is untouched.
    expect(ready.row).toMatchObject({
      notice_status: "sent",
      restore_notice_status: "sending",
    });

    const rebanned = fixture(restoring, [
      {
        _id: "new-ban",
        user_id: "user_1",
        status: "active",
        category: "dispute_fraudulent",
      },
    ]);
    await expect(
      run("claim", rebanned.ctx, {
        suspensionId: "suspension",
        kind: "restoration",
      }),
    ).resolves.toBeNull();
    expect(rebanned.row).toMatchObject({
      restore_notice_status: "canceled",
      restore_notice_error: "account_suspended",
    });
  });

  it("emails a restored notice when the ban is lifted while its email sends", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "account";
    process.env.CLOUDFLARE_EMAIL_API_TOKEN = "token";
    try {
      for (const settle of ["finish", "expireClaim"] as const) {
        const { row, ctx } = fixture();
        const claim = await run("claim", ctx, { suspensionId: "suspension" });
        // Support lifts the ban before the send settles.
        row.status = "resolved";
        await run(settle, ctx, {
          suspensionId: "suspension",
          attempt: claim.attempt,
          status: "sent",
        });
        expect(row.restore_notice_status).toBe("pending");
        expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
          0,
          expect.anything(),
          { suspensionId: "suspension", kind: "restoration" },
        );
      }
    } finally {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
    }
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
        query: indexedQuery(rows),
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

it("sends one resend when two refused bans belong to one account", async () => {
  const refused = (id: string) => ({
    _id: id,
    user_id: "user_1",
    status: "active",
    category: "dispute_fraudulent",
    notice_status: "failed",
    notice_error: "http_403:10208",
    notice_attempts: 1,
  });
  const rows: any[] = [refused("first"), refused("second")];
  const ctx: any = {
    db: {
      query: indexedQuery(rows),
      get: async (id: string) => rows.find((row) => row._id === id),
      patch: async (id: string, patch: any) =>
        Object.assign(
          rows.find((row) => row._id === id),
          patch,
        ),
    },
    scheduler: { runAfter: jest.fn() },
  };
  await run("requeuePlanRefused", ctx, { dryRun: false });
  await expect(
    run("claim", ctx, { suspensionId: "first" }),
  ).resolves.toMatchObject({ attempt: 2 });
  // The second waits for the first send, then sees it delivered.
  await expect(
    run("claim", ctx, { suspensionId: "second" }),
  ).resolves.toBeNull();
  expect(rows[1].notice_status).toBe("pending");
  await run("finish", ctx, {
    suspensionId: "first",
    attempt: 2,
    status: "sent",
  });
  await expect(
    run("claim", ctx, { suspensionId: "second" }),
  ).resolves.toBeNull();
  expect(rows.map((row) => row.notice_status)).toEqual(["sent", "canceled"]);
});
