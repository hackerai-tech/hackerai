import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));

jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    boolean: jest.fn(() => "boolean"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    array: jest.fn(() => "array"),
    union: jest.fn(() => "union"),
    literal: jest.fn(() => "literal"),
    null: jest.fn(() => "null"),
  },
}));

jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn(async () => false),
}));

jest.mock("../lib/billingSuspension", () => ({
  hasActiveBillingSuspension: jest.fn(async () => false),
}));

const mockIsUserDeletionFenced = jest.requireMock<{
  isUserDeletionFenced: jest.MockedFunction<
    (db: unknown, userId: string) => Promise<boolean>
  >;
}>("../lib/userDeletionFence").isUserDeletionFenced;

const mockHasActiveBillingSuspension = jest.requireMock<{
  hasActiveBillingSuspension: jest.MockedFunction<
    (db: unknown, userId: string) => Promise<boolean>
  >;
}>("../lib/billingSuspension").hasActiveBillingSuspension;

type Row = Record<string, any>;

/** Minimal in-memory stand-in for the subscription_pauses table. */
function buildDb(rows: Row[]) {
  const byId = new Map(rows.map((row) => [row._id, row]));
  const query = (_table: string) => {
    let matches = [...rows];
    const builder: any = {
      withIndex: jest.fn((indexName: string, apply?: any) => {
        const eq: Record<string, unknown> = {};
        const lte: Record<string, number> = {};
        const capture: any = {
          eq: (field: string, value: unknown) => {
            eq[field] = value;
            return capture;
          },
          lte: (field: string, value: number) => {
            lte[field] = value;
            return capture;
          },
        };
        apply?.(capture);
        matches = rows.filter(
          (row) =>
            Object.entries(eq).every(
              ([field, value]) => row[field] === value,
            ) &&
            Object.entries(lte).every(([field, value]) => row[field] <= value),
        );
        void indexName;
        return builder;
      }),
      order: jest.fn((direction: "asc" | "desc") => {
        matches = [...matches].sort((a, b) =>
          direction === "desc"
            ? (b.requested_at ?? b.resume_at) - (a.requested_at ?? a.resume_at)
            : (a.resume_at ?? a.requested_at) - (b.resume_at ?? b.requested_at),
        );
        return builder;
      }),
      take: jest.fn(async (limit: number) => matches.slice(0, limit)),
      async *[Symbol.asyncIterator]() {
        yield* matches;
      },
    };
    return builder;
  };

  return {
    query: jest.fn(query),
    get: jest.fn(async (id: string) => byId.get(id) ?? null),
    patch: jest.fn(async (id: string, patch: Row) => {
      const row = byId.get(id);
      if (row) Object.assign(row, patch);
    }),
    delete: jest.fn(async (id: string) => {
      const index = rows.findIndex((row) => row._id === id);
      if (index !== -1) rows.splice(index, 1);
      byId.delete(id);
    }),
    insert: jest.fn(async (_table: string, row: Row) => {
      const id = `pause_${rows.length + 1}`;
      const inserted = { _id: id, ...row };
      rows.push(inserted);
      byId.set(id, inserted);
      return id;
    }),
  };
}

function pauseRow(overrides: Row = {}): Row {
  return {
    _id: "pause_1",
    user_id: "user_1",
    stripe_customer_id: "cus_1",
    stripe_subscription_id: "sub_1",
    stripe_price_id: "price_1",
    quantity: 1,
    pause_months: 1,
    requested_at: 1_000,
    pause_effective_at: 2_000,
    resume_at: 3_000,
    status: "paused",
    resume_attempt_count: 0,
    updated_at: 1_000,
    ...overrides,
  };
}

const STALE_MS = 15 * 60 * 1000;
const HORIZON_MS = 23 * 60 * 60 * 1000;

/** Take a claim and cross the deletion barrier, as the billing worker does. */
async function claimAuthorized(
  db: ReturnType<typeof buildDb>,
  now: number,
  manual = false,
) {
  const { claimResume, authorizeResumeSideEffect } =
    await import("../subscriptionPauses");
  const claimed = await (claimResume as any).handler(
    { db },
    { serviceKey: "k", pauseId: "pause_1", now, manual, maxAttempts: 3 },
  );
  if (claimed) {
    await (authorizeResumeSideEffect as any).handler(
      { db },
      { ...fenceArgs(claimed), authorizedAt: now },
    );
  }
  return claimed;
}

function fenceArgs(claimed: Row) {
  return {
    serviceKey: "k",
    pauseId: "pause_1",
    resumeClaimedAt: claimed.resumeClaimedAt,
    resumeAttemptCount: claimed.resumeAttemptCount,
  };
}

function chargeArgs(claimed: Row, now: number) {
  return {
    ...fenceArgs(claimed),
    maxAttempts: 3,
    now,
    paymentMethodId: "pm_1",
  };
}

describe("subscription pause lifecycle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsUserDeletionFenced.mockResolvedValue(false);
  });

  it("claims a due pause once and rejects a second automatic claim", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [pauseRow()];
    const db = buildDb(rows);

    const first = await (claimResume as any).handler(
      { db },
      { serviceKey: "k", pauseId: "pause_1", now: 5_000, maxAttempts: 3 },
    );
    expect(first).toMatchObject({
      id: "pause_1",
      status: "resuming",
      resumeAttemptCount: 1,
      resumeClaimedAt: 5_000,
      resumeClaimVersion: 2,
    });

    const second = await (claimResume as any).handler(
      { db },
      { serviceKey: "k", pauseId: "pause_1", now: 5_001, maxAttempts: 3 },
    );
    expect(second).toBeNull();
  });

  it("keeps the last automatic charge after a manual page and ignores a stale release", async () => {
    const pauses = await import("../subscriptionPauses");
    // Legacy row: its claim count is the charge count.
    const db = buildDb([pauseRow({ resume_attempt_count: 2 })]);
    const manual = await claimAuthorized(db, 5_000, true);
    const release = {
      serviceKey: "k",
      pauseId: "pause_1",
      retryAt: 7_000,
      unchargedClaim: {
        claimedAt: manual.resumeClaimedAt,
        attemptCount: manual.resumeAttemptCount,
      },
    };
    await expect(
      (pauses.markResumeFailed as any).handler({ db }, release),
    ).resolves.toEqual({ applied: true, retryScheduled: true });

    const automatic = await claimAuthorized(db, 7_000);
    expect(automatic).toMatchObject({ resumeAttemptCount: 4 });
    await expect(
      (pauses.beginSavedCardResumeAttempt as any).handler(
        { db },
        chargeArgs(automatic, 7_000),
      ),
    ).resolves.toMatchObject({ status: "reserved", chargeAttemptCount: 3 });

    // The stale claim's late release reports that it scheduled nothing.
    await expect(
      (pauses.markResumeFailed as any).handler({ db }, release),
    ).resolves.toEqual({ applied: false, retryScheduled: false });
    expect(await db.get("pause_1")).toMatchObject({
      status: "resuming",
      resume_claimed_at: 7_000,
    });
  });

  it("keeps a terminal failure terminal across a stale manual claim", async () => {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([
      pauseRow({ status: "resume_failed", resume_attempt_count: 3 }),
    ]);
    await claimAuthorized(db, 5_000, true);

    // Cron finds the abandoned claim: it restores the failure, never charges.
    const sweptAt = 5_000 + STALE_MS;
    await expect(claimAuthorized(db, sweptAt)).resolves.toBeNull();
    expect(await db.get("pause_1")).toMatchObject({
      status: "resume_failed",
      resume_at: 3_000,
    });

    // A stale manual reclaim retains the origin; its release cannot opt the
    // customer back into automatic charges, whatever retryAt it sends.
    await claimAuthorized(db, sweptAt + 1, true);
    const reclaimed = await claimAuthorized(db, sweptAt + 1 + STALE_MS, true);
    expect(reclaimed.resumeClaimOriginStatus).toBe("resume_failed");
    await (pauses.markResumeFailed as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        retryAt: 99_000_000,
        unchargedClaim: {
          claimedAt: reclaimed.resumeClaimedAt,
          attemptCount: reclaimed.resumeAttemptCount,
        },
      },
    );
    expect(await db.get("pause_1")).toMatchObject({
      status: "resume_failed",
      resume_at: 3_000,
    });
  });

  it("reissues an interrupted final charge under its pinned request without granting another", async () => {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([pauseRow({ resume_attempt_count: 2 })]);
    const begin = (claimed: Row, now: number, paymentMethodId?: string) =>
      (pauses.beginSavedCardResumeAttempt as any).handler(
        { db },
        { ...chargeArgs(claimed, now), paymentMethodId },
      );
    const release = (claimed: Row, retryAt: number) =>
      (pauses.markResumeFailed as any).handler(
        { db },
        {
          serviceKey: "k",
          pauseId: "pause_1",
          retryAt,
          unchargedClaim: {
            claimedAt: claimed.resumeClaimedAt,
            attemptCount: claimed.resumeAttemptCount,
          },
        },
      );
    const last = await claimAuthorized(db, 5_000);
    const original = {
      idempotencyKey: "pause_resume:pause_1:3",
      paymentMethodId: "pm_1",
      chargeAttemptCount: 3,
    };
    await expect(begin(last, 5_000, "pm_1")).resolves.toEqual({
      status: "reserved",
      ...original,
    });

    // The worker crashed around sending it. The stale claim gets the exact
    // original request back, even with another card now on file.
    const reconcile = await claimAuthorized(db, 5_000 + STALE_MS);
    await expect(begin(reconcile, 5_000 + STALE_MS, "pm_2")).resolves.toEqual({
      status: "replay",
      ...original,
    });
    // The crashed worker's late decline cannot overwrite the newer claim.
    await (pauses.markResumeFailed as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        rejectedChargeKey: original.idempotencyKey,
        claim: { claimedAt: 5_000, attemptCount: last.resumeAttemptCount },
      },
    );
    expect(await db.get("pause_1")).toMatchObject({
      status: "resuming",
      resume_create_key: original.idempotencyKey,
    });

    // An unconfirmed response is rechecked on schedule despite the spent budget.
    const recheckAt = 5_000 + 2 * STALE_MS;
    await release(reconcile, recheckAt);
    const recheck = await claimAuthorized(db, recheckAt);
    await expect(begin(recheck, recheckAt)).resolves.toEqual({
      status: "replay",
      ...original,
    });
    expect(await db.get("pause_1")).toMatchObject({
      resume_charge_attempt_count: 3,
    });

    // Past the replay horizon it is neither reissued nor replaced.
    const expiredAt = 5_000 + HORIZON_MS;
    await release(recheck, expiredAt);
    const expired = await claimAuthorized(db, expiredAt);
    await expect(begin(expired, expiredAt, "pm_1")).resolves.toEqual({
      status: "request_pending",
      until: expiredAt,
    });
  });

  it("does not spend the final charge when an uncharged claim was never released", async () => {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([
      pauseRow({ resume_attempt_count: 2, resume_charge_attempt_count: 2 }),
    ]);
    await claimAuthorized(db, 5_000, true);

    const automatic = await claimAuthorized(db, 5_000 + STALE_MS);
    await expect(
      (pauses.beginSavedCardResumeAttempt as any).handler(
        { db },
        chargeArgs(automatic, 5_000 + STALE_MS),
      ),
    ).resolves.toMatchObject({ status: "reserved", chargeAttemptCount: 3 });
  });

  it("reuses a manual create key until its horizon and blocks automatic charges meanwhile", async () => {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([pauseRow()]);
    const first = await claimAuthorized(db, 5_000, true);
    const reserved = await (pauses.reserveManualResumeRequest as any).handler(
      { db },
      { ...fenceArgs(first), now: 5_000 },
    );
    expect(reserved).toEqual({
      idempotencyKey: "pause_resume_manual:pause_1:1",
      requestedAt: 5_000,
      until: 5_000 + HORIZON_MS,
      fresh: true,
    });

    // The create's response was lost and the worker crashed before release.
    const automatic = await claimAuthorized(db, 5_000 + STALE_MS);
    expect(automatic.resumeReplayUntil).toBe(5_000 + HORIZON_MS);
    await expect(
      (pauses.beginSavedCardResumeAttempt as any).handler(
        { db },
        chargeArgs(automatic, 5_000 + STALE_MS),
      ),
    ).resolves.toEqual({
      status: "request_pending",
      until: 5_000 + HORIZON_MS,
    });
    // The stale manual claim's late release neither restores nor unmarks.
    await (pauses.markResumeFailed as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        retryAt: 9_000,
        unchargedClaim: {
          claimedAt: first.resumeClaimedAt,
          attemptCount: first.resumeAttemptCount,
          resolvedCreateKey: reserved.idempotencyKey,
        },
      },
    );
    expect(await db.get("pause_1")).toMatchObject({
      status: "resuming",
      resume_create_key: reserved.idempotencyKey,
    });

    const retryAt = 5_000 + 2 * STALE_MS;
    const retry = await claimAuthorized(db, retryAt, true);
    await expect(
      (pauses.reserveManualResumeRequest as any).handler(
        { db },
        { ...fenceArgs(retry), now: retryAt },
      ),
    ).resolves.toMatchObject({
      idempotencyKey: reserved.idempotencyKey,
      fresh: false,
    });

    // Time alone cannot prove the earlier Stripe create was unsuccessful.
    const expiredAt = 5_000 + HORIZON_MS + STALE_MS;
    const later = await claimAuthorized(db, expiredAt, true);
    await expect(
      (pauses.reserveManualResumeRequest as any).handler(
        { db },
        { ...fenceArgs(later), now: expiredAt },
      ),
    ).resolves.toMatchObject({
      idempotencyKey: reserved.idempotencyKey,
      fresh: false,
    });
    await expect(
      (pauses.beginSavedCardResumeAttempt as any).handler(
        { db },
        chargeArgs(later, expiredAt),
      ),
    ).resolves.toMatchObject({ status: "request_pending" });
    await expect(
      (pauses.reserveManualResumeRequest as any).handler(
        { db },
        {
          ...fenceArgs(later),
          now: expiredAt,
          terminalRequestKey: reserved.idempotencyKey,
        },
      ),
    ).resolves.toEqual({
      idempotencyKey: `pause_resume_manual:pause_1:${later.resumeAttemptCount}`,
      requestedAt: expiredAt,
      until: expiredAt + HORIZON_MS,
      fresh: true,
    });
  });

  it("forgets a manual key only when its own claim says it was never sent", async () => {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([pauseRow()]);
    const manual = await claimAuthorized(db, 5_000, true);
    const reserved = await (pauses.reserveManualResumeRequest as any).handler(
      { db },
      { ...fenceArgs(manual), now: 5_000 },
    );
    await (pauses.markResumeFailed as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        retryAt: 3_000,
        unchargedClaim: {
          claimedAt: manual.resumeClaimedAt,
          attemptCount: manual.resumeAttemptCount,
          resolvedCreateKey: reserved.idempotencyKey,
        },
      },
    );
    const row = await db.get("pause_1");
    expect(row).toMatchObject({ status: "paused" });
    expect(row?.resume_create_key).toBeUndefined();
  });

  it("clears only the request a terminal failure proved, and only under its claim", async () => {
    const pauses = await import("../subscriptionPauses");
    const pendingKey = "pause_resume_manual:pause_1:1";
    const db = buildDb([
      pauseRow({
        resume_create_key: pendingKey,
        resume_create_requested_at: 1_000,
      }),
    ]);
    const fail = (claimed: Row, resolvedCreateKey: string) =>
      (pauses.markResumeFailed as any).handler(
        { db },
        {
          serviceKey: "k",
          pauseId: "pause_1",
          error: "no_payment_method",
          claim: {
            claimedAt: claimed.resumeClaimedAt,
            attemptCount: claimed.resumeAttemptCount,
          },
          resolvedCreateKey,
        },
      );

    // A different (older) request is not the pending one: it stays held.
    const automatic = await claimAuthorized(db, 5_000);
    await expect(
      fail(automatic, "pause_resume_manual:pause_1:0"),
    ).resolves.toEqual({ applied: true, retryScheduled: false });
    expect(await db.get("pause_1")).toMatchObject({
      status: "resume_failed",
      resume_create_key: pendingKey,
    });

    const manual = await claimAuthorized(db, 6_000, true);
    // A lost claim changes nothing.
    await expect(fail(automatic, pendingKey)).resolves.toEqual({
      applied: false,
      retryScheduled: false,
    });
    await expect(fail(manual, pendingKey)).resolves.toMatchObject({
      applied: true,
    });
    const row = await db.get("pause_1");
    expect(row).toMatchObject({ status: "resume_failed" });
    expect(row?.resume_create_key).toBeUndefined();
    expect(row?.resume_create_requested_at).toBeUndefined();
  });

  it("reports unresolved resumes for the same Stripe customer only", async () => {
    const { getResumePurchaseState } = await import("../subscriptionPauses");
    const check = (
      db: ReturnType<typeof buildDb>,
      customer: string,
      now: number,
    ) =>
      (getResumePurchaseState as any).handler(
        { db },
        { serviceKey: "k", stripeCustomerId: customer, now },
      );
    const db = buildDb([
      pauseRow({
        resume_create_key: "pause_resume_manual:pause_1:1",
        resume_create_requested_at: 5_000,
      }),
      pauseRow({
        _id: "pause_live_cron",
        stripe_customer_id: "cus_2",
        status: "resuming",
        resume_claimed_at: 5_000,
      }),
      pauseRow({
        _id: "pause_abandoned_future",
        stripe_customer_id: "cus_3",
        status: "resuming",
        resume_claimed_at: 1_000,
        resume_at: 99_000_000,
      }),
    ]);

    await expect(check(db, "cus_1", 6_000)).resolves.toBe("in_progress");
    await expect(check(db, "cus_1", 5_000 + HORIZON_MS)).resolves.toBe(
      "in_progress",
    );
    await expect(check(db, "cus_2", 6_000)).resolves.toBe("in_progress");
    await expect(check(db, "cus_3", 4_000_000)).resolves.toBe("check_stripe");
    await expect(check(db, "cus_other", 6_000)).resolves.toBe("no_pause");
  });

  it("restores a legacy claim without a recorded origin as a paused pause", async () => {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([
      pauseRow({
        status: "resuming",
        resume_claimed_at: 1_000,
        resume_claim_version: 2,
        resume_attempt_count: 1,
      }),
    ]);
    const reclaimed = await claimAuthorized(db, 1_000 + STALE_MS);
    expect(reclaimed.resumeClaimOriginStatus).toBe("paused");
    await (pauses.markResumeFailed as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        retryAt: 9_000,
        unchargedClaim: {
          claimedAt: reclaimed.resumeClaimedAt,
          attemptCount: reclaimed.resumeAttemptCount,
        },
      },
    );
    expect(await db.get("pause_1")).toMatchObject({
      status: "paused",
      resume_at: 9_000,
      // The legacy claim counted as a charge; a release does not refund it.
      resume_charge_attempt_count: 1,
    });
  });

  it("lets a user retry manually after automatic attempts are exhausted", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({ status: "resume_failed", resume_attempt_count: 3 }),
    ];
    const db = buildDb(rows);

    const automatic = await (claimResume as any).handler(
      { db },
      { serviceKey: "k", pauseId: "pause_1", now: 5_000, maxAttempts: 3 },
    );
    expect(automatic).toBeNull();

    const manual = await (claimResume as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        now: 5_000,
        manual: true,
        maxAttempts: 3,
      },
    );
    expect(manual).toMatchObject({ status: "resuming", resumeAttemptCount: 4 });
  });

  it("recovers a claim abandoned by a crashed worker", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "resuming",
        resume_claimed_at: 1_000,
        resume_attempt_count: 1,
      }),
    ];
    const db = buildDb(rows);

    const stale = await (claimResume as any).handler(
      { db },
      {
        serviceKey: "k",
        pauseId: "pause_1",
        now: 1_000 + 16 * 60 * 1000,
        maxAttempts: 3,
      },
    );
    expect(stale).toMatchObject({ status: "resuming", resumeAttemptCount: 2 });
  });

  it("lists only pauses whose resume time has passed", async () => {
    const { listDueResumes } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({ _id: "pause_due", resume_at: 3_000 }),
      pauseRow({ _id: "pause_future", resume_at: 9_000 }),
      pauseRow({
        _id: "pause_scheduled_due",
        status: "scheduled",
        resume_at: 2_500,
      }),
      pauseRow({ _id: "pause_done", status: "resumed", resume_at: 1_000 }),
    ];
    const db = buildDb(rows);

    const due = await (listDueResumes as any).handler(
      { db },
      { serviceKey: "k", now: 4_000 },
    );

    expect(due.map((row: Row) => row.id)).toEqual([
      "pause_scheduled_due",
      "pause_due",
    ]);
  });

  it("cancels only scheduled pauses when the plan is kept", async () => {
    const { cancelScheduledPause } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({ _id: "pause_scheduled", status: "scheduled" }),
      pauseRow({ _id: "pause_already_paused", status: "paused" }),
    ];
    const db = buildDb(rows);

    const result = await (cancelScheduledPause as any).handler(
      { db },
      { serviceKey: "k", stripeSubscriptionId: "sub_1", canceledAt: 7_000 },
    );

    expect(result).toEqual({ canceledCount: 1 });
    expect(rows[0].status).toBe("canceled");
    expect(rows[1].status).toBe("paused");
  });

  it("returns the existing active pause instead of inserting a duplicate", async () => {
    const { recordScheduledPause } = await import("../subscriptionPauses");
    const rows = [pauseRow({ status: "scheduled" })];
    const db = buildDb(rows);

    const result = await (recordScheduledPause as any).handler(
      { db },
      {
        serviceKey: "k",
        userId: "user_1",
        stripeCustomerId: "cus_1",
        stripeSubscriptionId: "sub_1",
        stripePriceId: "price_1",
        quantity: 1,
        pauseMonths: 2,
        requestedAt: 5_000,
        pauseEffectiveAt: 6_000,
        resumeAt: 7_000,
      },
    );

    expect(result).toEqual({ pauseId: "pause_1", created: false });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("rejects a new scheduled pause after account deletion is fenced", async () => {
    const { recordScheduledPause } = await import("../subscriptionPauses");
    const rows: Row[] = [];
    const db = buildDb(rows);
    mockIsUserDeletionFenced.mockResolvedValueOnce(true);

    await expect(
      (recordScheduledPause as any).handler(
        { db },
        {
          serviceKey: "k",
          userId: "user_1",
          stripeCustomerId: "cus_1",
          stripeSubscriptionId: "sub_1",
          stripePriceId: "price_1",
          quantity: 1,
          pauseMonths: 2,
          requestedAt: 5_000,
          pauseEffectiveAt: 6_000,
          resumeAt: 7_000,
        },
      ),
    ).rejects.toThrow("Account deletion is in progress");
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("cancels a resumable pause instead of claiming it after deletion is fenced", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [pauseRow({ status: "paused" })];
    const db = buildDb(rows);
    mockIsUserDeletionFenced.mockResolvedValueOnce(true);

    await expect(
      (claimResume as any).handler(
        { db },
        { serviceKey: "k", pauseId: "pause_1", now: 5_000, maxAttempts: 3 },
      ),
    ).resolves.toBeNull();
    expect(rows[0]).toMatchObject({
      status: "canceled",
      canceled_at: 5_000,
      updated_at: 5_000,
    });
    expect(rows[0].resume_claimed_at).toBeUndefined();
  });

  it("authorizes a claimed resume before external Stripe work", async () => {
    const { authorizeResumeSideEffect } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "resuming",
        resume_claimed_at: 5_000,
        resume_claim_version: 2,
        resume_attempt_count: 1,
      }),
    ];
    const db = buildDb(rows);

    await expect(
      (authorizeResumeSideEffect as any).handler(
        { db },
        {
          serviceKey: "k",
          pauseId: "pause_1",
          resumeClaimedAt: 5_000,
          resumeAttemptCount: 1,
          authorizedAt: 5_001,
        },
      ),
    ).resolves.toBe(true);
    expect(rows[0]).toMatchObject({
      status: "resuming",
      resume_side_effect_authorized_at: 5_001,
    });
  });

  it("cancels a claimed resume when deletion wins before authorization", async () => {
    const { authorizeResumeSideEffect } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "resuming",
        resume_claimed_at: 5_000,
        resume_claim_version: 2,
        resume_attempt_count: 1,
      }),
    ];
    const db = buildDb(rows);
    mockIsUserDeletionFenced.mockResolvedValueOnce(true);

    await expect(
      (authorizeResumeSideEffect as any).handler(
        { db },
        {
          serviceKey: "k",
          pauseId: "pause_1",
          resumeClaimedAt: 5_000,
          resumeAttemptCount: 1,
          authorizedAt: 5_001,
        },
      ),
    ).resolves.toBe(false);
    expect(rows[0]).toMatchObject({
      status: "canceled",
      canceled_at: 5_001,
    });
    expect(rows[0].resume_claimed_at).toBeUndefined();
    expect(rows[0].resume_claim_version).toBeUndefined();
    expect(rows[0].resume_side_effect_authorized_at).toBeUndefined();
  });

  it("moves a due automatic pause to resume_failed instead of claiming when the user is suspended", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "paused",
        resume_claimed_at: undefined,
      }),
    ];
    const db = buildDb(rows);
    mockHasActiveBillingSuspension.mockResolvedValueOnce(true);

    await expect(
      (claimResume as any).handler(
        { db },
        { serviceKey: "k", pauseId: "pause_1", now: 5_000, maxAttempts: 3 },
      ),
    ).resolves.toBeNull();
    expect(rows[0]).toMatchObject({
      status: "resume_failed",
      last_resume_error: "account_suspended",
      updated_at: 5_000,
    });
    expect(rows[0].resume_claimed_at).toBeUndefined();
  });

  it("does not retire a future-dated pause for a suspended user before resume_at is due", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "paused",
        resume_at: 10_000,
        resume_claimed_at: undefined,
      }),
    ];
    const db = buildDb(rows);
    mockHasActiveBillingSuspension.mockResolvedValue(true);
    try {
      await expect(
        (claimResume as any).handler(
          { db },
          { serviceKey: "k", pauseId: "pause_1", now: 5_000, maxAttempts: 3 },
        ),
      ).resolves.toBeNull();
      expect(mockHasActiveBillingSuspension).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({
        status: "paused",
        resume_at: 10_000,
      });
    } finally {
      mockHasActiveBillingSuspension.mockResolvedValue(false);
    }
  });

  it("defers a suspended pause with a live saved-card create key instead of retiring it early", async () => {
    const { claimResume } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "resuming",
        resume_claim_origin_status: "paused",
        resume_claimed_at: 1_000,
        resume_at: 2_000,
        resume_create_key: "pause-resume-cron:pause_1:1",
        resume_create_requested_at: 1_000,
      }),
    ];
    const db = buildDb(rows);
    mockHasActiveBillingSuspension.mockResolvedValueOnce(true);

    const now = 20 * 60 * 1000;
    await expect(
      (claimResume as any).handler(
        { db },
        { serviceKey: "k", pauseId: "pause_1", now, maxAttempts: 3 },
      ),
    ).resolves.toBeNull();
    expect(rows[0]).toMatchObject({
      status: "paused",
      resume_at: now + 60 * 60 * 1000,
      resume_create_key: "pause-resume-cron:pause_1:1",
      last_resume_error: "account_suspended",
      updated_at: now,
    });
    expect(rows[0].resume_claimed_at).toBeUndefined();
  });

  it("still authorizes already-paid pause reconciliation even if a suspension starts after payment", async () => {
    const { authorizeResumeSideEffect } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({
        status: "resuming",
        resume_claimed_at: 5_000,
        resume_claim_version: 2,
        resume_attempt_count: 1,
      }),
    ];
    const db = buildDb(rows);
    mockHasActiveBillingSuspension.mockResolvedValue(true);
    try {
      await expect(
        (authorizeResumeSideEffect as any).handler(
          { db },
          {
            serviceKey: "k",
            pauseId: "pause_1",
            resumeClaimedAt: 5_000,
            resumeAttemptCount: 1,
            authorizedAt: 5_001,
          },
        ),
      ).resolves.toBe(true);
      expect(mockHasActiveBillingSuspension).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({
        status: "resuming",
        resume_side_effect_authorized_at: 5_001,
      });
    } finally {
      mockHasActiveBillingSuspension.mockResolvedValue(false);
    }
  });

  it("only exposes the caller's own active pause", async () => {
    const { getMyActivePause } = await import("../subscriptionPauses");
    const rows = [
      pauseRow({ _id: "pause_mine", user_id: "user_1", requested_at: 1 }),
      pauseRow({
        _id: "pause_mine_resumed",
        user_id: "user_1",
        status: "resumed",
        requested_at: 2,
      }),
    ];
    const db = buildDb(rows);

    const anonymous = await (getMyActivePause as any).handler({
      db,
      auth: { getUserIdentity: async () => null },
    });
    expect(anonymous).toBeNull();

    const mine = await (getMyActivePause as any).handler({
      db,
      auth: { getUserIdentity: async () => ({ subject: "user_1" }) },
    });
    expect(mine).toMatchObject({ id: "pause_mine", status: "paused" });
  });

  it("deletes pause rows only for an organization being torn down", async () => {
    const { deleteForDeletedOrganization } =
      await import("../subscriptionPauses");
    const rows = [
      pauseRow({ _id: "pause_deleted_org", organization_id: "org_deleted" }),
      pauseRow({ _id: "pause_shared_org", organization_id: "org_shared" }),
    ];
    const db = buildDb(rows);

    await expect(
      (deleteForDeletedOrganization as any).handler(
        { db },
        { serviceKey: "k", organizationId: "org_deleted" },
      ),
    ).resolves.toEqual({ deletedCount: 1, hasMore: false });
    expect(rows.map((row) => row._id)).toEqual(["pause_shared_org"]);
  });
});

describe("operator release of a verified saved-card request", () => {
  const REQUESTED_AT = 5_000;
  /** Replay horizon plus drain margin after the request was recorded. */
  const CUTOFF = REQUESTED_AT + HORIZON_MS + STALE_MS;
  let serverTime: { mockRestore(): void } | undefined;

  function atServerTime(ms: number) {
    serverTime?.mockRestore();
    serverTime = jest.spyOn(Date, "now").mockReturnValue(ms);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsUserDeletionFenced.mockResolvedValue(false);
  });

  afterEach(() => {
    serverTime?.mockRestore();
    serverTime = undefined;
  });

  /** An automatic charge whose worker crashed after reserving it. */
  async function crashedCharge(chargesBefore: number) {
    const pauses = await import("../subscriptionPauses");
    const db = buildDb([
      pauseRow({
        resume_attempt_count: chargesBefore,
        resume_charge_attempt_count: chargesBefore,
      }),
    ]);
    const automatic = await claimAuthorized(db, REQUESTED_AT);
    const charge = await (pauses.beginSavedCardResumeAttempt as any).handler(
      { db },
      chargeArgs(automatic, REQUESTED_AT),
    );
    expect(charge).toMatchObject({
      status: "reserved",
      chargeAttemptCount: chargesBefore + 1,
    });
    return { db, key: charge.idempotencyKey as string };
  }

  async function release(
    db: ReturnType<typeof buildDb>,
    claimed: Row,
    createKey: string,
  ) {
    const { releaseVerifiedResumeRequest } =
      await import("../subscriptionPauses");
    return (releaseVerifiedResumeRequest as any).handler(
      { db },
      { ...fenceArgs(claimed), createKey },
    );
  }

  it("fails a released final charge terminally, keeps its count and leaves the due scan", async () => {
    const pauses = await import("../subscriptionPauses");
    const { db, key } = await crashedCharge(2);
    const operator = await claimAuthorized(db, CUTOFF, true);
    atServerTime(CUTOFF + 1_000);

    await expect(release(db, operator, key)).resolves.toEqual({
      applied: true,
      status: "resume_failed",
    });
    const row = await db.get("pause_1");
    expect(row).toMatchObject({
      status: "resume_failed",
      resume_charge_attempt_count: 3,
      last_resume_error: "automatic_resume_attempts_exhausted",
    });
    expect(row?.resume_create_key).toBeUndefined();
    expect(row?.resume_claimed_at).toBeUndefined();
    await expect(
      (pauses.listDueResumes as any).handler(
        { db },
        { serviceKey: "k", now: CUTOFF + 2_000 },
      ),
    ).resolves.toEqual([]);
    await expect(
      (pauses.getResumePurchaseState as any).handler(
        { db },
        { serviceKey: "k", stripeCustomerId: "cus_1", now: CUTOFF + 2_000 },
      ),
    ).resolves.toBe("check_stripe");
  });

  it("returns an earlier released charge to the pause so the remaining budget continues", async () => {
    const pauses = await import("../subscriptionPauses");
    const { db, key } = await crashedCharge(0);
    const operator = await claimAuthorized(db, CUTOFF, true);
    atServerTime(CUTOFF + 1_000);

    await expect(release(db, operator, key)).resolves.toEqual({
      applied: true,
      status: "paused",
    });
    expect(await db.get("pause_1")).toMatchObject({
      status: "paused",
      resume_at: 3_000,
      resume_charge_attempt_count: 1,
    });

    const automatic = await claimAuthorized(db, CUTOFF + 2_000);
    await expect(
      (pauses.beginSavedCardResumeAttempt as any).handler(
        { db },
        chargeArgs(automatic, CUTOFF + 2_000),
      ),
    ).resolves.toMatchObject({ status: "reserved", chargeAttemptCount: 2 });
  });

  it("refuses an early, stale, foreign or mismatched release and holds the pause meanwhile", async () => {
    const { db, key } = await crashedCharge(2);
    const pending = { status: "resuming", resume_create_key: key };

    // Claimed before the drain margin ended: a late replay could still land.
    const early = await claimAuthorized(db, CUTOFF - 1, true);
    atServerTime(CUTOFF + 1_000);
    await expect(release(db, early, key)).resolves.toEqual({
      applied: false,
      reason: "replay_window_open",
    });
    expect(await db.get("pause_1")).toMatchObject(pending);

    // A claim that outlived its window cannot release either.
    atServerTime(CUTOFF - 1 + STALE_MS);
    await expect(release(db, early, key)).resolves.toEqual({
      applied: false,
      reason: "claim_stale",
    });

    const fresh = await claimAuthorized(db, CUTOFF + STALE_MS, true);
    atServerTime(CUTOFF + STALE_MS + 1_000);
    // While it holds the pause, neither cron nor a click can dispatch.
    await expect(
      claimAuthorized(db, CUTOFF + STALE_MS + 1_000),
    ).resolves.toBeNull();
    await expect(
      claimAuthorized(db, CUTOFF + STALE_MS + 1_000, true),
    ).resolves.toBeNull();
    await expect(release(db, fresh, "pause_resume:pause_1:1")).resolves.toEqual(
      { applied: false, reason: "key_mismatch" },
    );
    await expect(
      release(db, { ...fresh, resumeAttemptCount: 1 }, key),
    ).resolves.toEqual({ applied: false, reason: "claim_not_held" });
    expect(await db.get("pause_1")).toMatchObject(pending);

    await expect(release(db, fresh, key)).resolves.toMatchObject({
      applied: true,
    });
  });
});
