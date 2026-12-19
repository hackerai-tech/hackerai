import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  query: jest.fn((config) => config),
  mutation: jest.fn((config) => config),
  internalMutation: jest.fn((config) => config),
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
const fenced = new Set<string>();
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn(async (_db: unknown, userId: string) =>
    fenced.has(userId),
  ),
}));
const held = new Set<string>();
jest.mock("../lib/evidenceHolds", () => ({
  evidenceHoldLookup: () => async (userId: string) => held.has(userId),
}));
jest.mock("convex/values", () => ({
  getDocumentSize:
    jest.requireActual<typeof import("convex/values")>("convex/values")
      .getDocumentSize,
  v: new Proxy({}, { get: () => jest.fn(() => "validator") }),
}));

type Row = { _id: string; _creationTime: number; [key: string]: unknown };
type Tables = Record<string, Row[]>;

/** Index range reads and writes over in-memory rows. */
function createCtx(tables: Tables) {
  let nextId = Math.max(
    0,
    ...Object.values(tables)
      .flat()
      .map((row) => row._creationTime),
  );
  const db = {
    query: (table: string) => ({
      withIndex: (_index: string, build?: (q: unknown) => unknown) => {
        const checks: Array<(row: Row) => boolean> = [];
        const q: Record<string, unknown> = {};
        const add =
          (test: (a: number, b: number) => boolean) =>
          (field: string, value: number) => {
            checks.push((row) => test(row[field] as number, value));
            return q;
          };
        q.eq = (field: string, value: unknown) => {
          checks.push((row) => row[field] === value);
          return q;
        };
        q.gte = add((a, b) => a >= b);
        q.gt = add((a, b) => a > b);
        q.lt = add((a, b) => a < b);
        build?.(q);
        const rows = (direction: "asc" | "desc" = "asc") => {
          const sorted = (tables[table] ?? [])
            .filter((row) => checks.every((check) => check(row)))
            .sort((a, b) => a._creationTime - b._creationTime);
          return direction === "desc" ? sorted.reverse() : sorted;
        };
        const reader = (direction: "asc" | "desc") => ({
          first: async () => rows(direction)[0] ?? null,
          unique: async () => rows(direction)[0] ?? null,
          take: async (count: number) => rows(direction).slice(0, count),
          paginate: async ({
            cursor,
            numItems,
          }: {
            cursor: string | null;
            numItems: number;
          }) => {
            const remaining = rows(direction).filter(
              (row) => !cursor || row._creationTime > Number(cursor),
            );
            const page = remaining.slice(0, numItems);
            return {
              page,
              isDone: remaining.length <= numItems,
              continueCursor: String(page.at(-1)?._creationTime ?? 0),
            };
          },
          async *[Symbol.asyncIterator]() {
            yield* rows(direction);
          },
        });
        return { ...reader("asc"), order: reader };
      },
    }),
    insert: async (table: string, doc: Record<string, unknown>) => {
      const row = {
        _id: `${table}_${nextId++}`,
        _creationTime: nextId,
        ...doc,
      };
      (tables[table] ??= []).push(row);
      return row._id;
    },
    patch: async (id: string, fields: Record<string, unknown>) => {
      for (const rows of Object.values(tables)) {
        const row = rows.find((candidate) => candidate._id === id);
        if (row) Object.assign(row, fields);
      }
    },
    delete: async (id: string) => {
      for (const [table, rows] of Object.entries(tables))
        tables[table] = rows.filter((row) => row._id !== id);
    },
  };
  return { db };
}

type Handler = { handler: (ctx: unknown, args: object) => Promise<any> };
const shadow = async () =>
  (await import("../paymentRiskShadow")) as unknown as Record<string, Handler>;

// Synthetic identifiers and inert text only.
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const NOW = Date.parse("2026-07-13T18:00:00Z");
// 09:00 Chicago (CDT) on 2026-07-10.
const DAY_START = Date.parse("2026-07-10T14:00:00Z");
const DAY = "2026-07-10";
const USER = "user_subject";
const CUSTOMER = "cus_subject";

const payment = (n: number, overrides: Record<string, unknown> = {}) => ({
  serviceKey: "key",
  source: "live",
  userId: USER,
  organizationId: "org_subject",
  stripeCustomerId: CUSTOMER,
  stripeInvoiceId: `in_subject${n}`,
  paidAt: DAY_START + n * MINUTE,
  amountCents: 1_000,
  ...overrides,
});

async function record(tables: Tables, args: object) {
  const { recordPayment } = await shadow();
  return recordPayment.handler(createCtx(tables), args);
}

async function recordAll(tables: Tables, args: object[]) {
  const results = [];
  for (const each of args) results.push(await record(tables, each));
  return results;
}

const reviews = (tables: Tables) => tables.payment_risk_shadow_reviews ?? [];
const claimArgs = {
  serviceKey: "key",
  stripeCustomerId: CUSTOMER,
  chicagoDay: DAY,
  runId: "run_shadow1",
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  fenced.clear();
  held.clear();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("recordPayment", () => {
  it("opens one review at the fifth distinct invoice, at that payment's time", async () => {
    const tables: Tables = {};
    // The third invoice is redelivered; a redelivery is never a new payment.
    const results = await recordAll(tables, [
      payment(1),
      payment(2),
      payment(3),
      payment(3),
      payment(4),
    ]);
    expect(results.map((result) => result.review)).toEqual([
      "none",
      "none",
      "none",
      "none",
      "none",
    ]);
    expect(results[3].payment).toBe("existing");
    expect(reviews(tables)).toHaveLength(0);

    expect(await record(tables, payment(5))).toEqual({
      payment: "recorded",
      review: "due",
    });
    expect(reviews(tables)).toEqual([
      expect.objectContaining({
        stripe_customer_id: CUSTOMER,
        chicago_day: DAY,
        user_id: USER,
        state: "pending",
        trigger_at: DAY_START + 5 * MINUTE,
      }),
    ]);
  });

  it("counts by the Chicago paid-at day, not the UTC day", async () => {
    const tables: Tables = {};
    // 23:30 and 00:30 Chicago time are both 04:30-05:30 UTC the next day.
    const lateEvening = Date.parse("2026-07-11T04:30:00Z");
    const afterMidnight = Date.parse("2026-07-11T05:30:00Z");
    const results = await recordAll(tables, [
      payment(1, { paidAt: lateEvening }),
      payment(2, { paidAt: lateEvening + MINUTE }),
      payment(3, { paidAt: lateEvening + 2 * MINUTE }),
      payment(4, { paidAt: lateEvening + 3 * MINUTE }),
      payment(5, { paidAt: afterMidnight }),
    ]);
    expect(results.at(-1)?.review).toBe("none");
    expect(
      (tables.payment_risk_shadow_payments ?? []).map((row) => row.chicago_day),
    ).toEqual([DAY, DAY, DAY, DAY, "2026-07-11"]);
  });

  it("keeps one review per customer and day, re-queues it only while pending", async () => {
    const tables: Tables = {};
    await recordAll(
      tables,
      [1, 2, 3, 4, 5].map((n) => payment(n)),
    );
    expect((await record(tables, payment(6))).review).toBe("due");

    const { claimReview } = await shadow();
    expect(
      await claimReview.handler(createCtx(tables), claimArgs),
    ).toMatchObject({ status: "claimed", userId: USER });
    expect((await record(tables, payment(7))).review).toBe("existing");
    expect(reviews(tables)).toHaveLength(1);
  });

  it("moves a pending trigger back when an earlier payment arrives late", async () => {
    const tables: Tables = {};
    await recordAll(
      tables,
      [2, 3, 4, 5, 6].map((n) => payment(n)),
    );
    expect(reviews(tables)[0].trigger_at).toBe(DAY_START + 6 * MINUTE);
    expect((await record(tables, payment(1))).review).toBe("due");
    expect(reviews(tables)[0].trigger_at).toBe(DAY_START + 5 * MINUTE);
  });

  it("records a day next to an already reviewed day without a paid review", async () => {
    const tables: Tables = {};
    await recordAll(
      tables,
      [1, 2, 3, 4, 5].map((n) => payment(n)),
    );
    const { claimReview, reserveModel } = await shadow();
    await claimReview.handler(createCtx(tables), claimArgs);
    expect(
      await reserveModel.handler(createCtx(tables), {
        ...claimArgs,
        triggerAt: DAY_START + 5 * MINUTE,
      }),
    ).toBe("reserved");
    const nextDay = [1, 2, 3, 4, 5].map((n) =>
      payment(10 + n, { paidAt: DAY_START + 24 * HOUR + n * MINUTE }),
    );
    expect((await recordAll(tables, nextDay)).at(-1)?.review).toBe(
      "suppressed_adjacent",
    );
    expect(reviews(tables).map((review) => review.state)).toEqual([
      "running",
      "suppressed_adjacent",
    ]);
    expect(
      await claimReview.handler(createCtx(tables), {
        ...claimArgs,
        chicagoDay: "2026-07-11",
      }),
    ).toEqual({ status: "not_pending" });

    // A suppressed day does not suppress the day after it.
    const thirdDay = [1, 2, 3, 4, 5].map((n) =>
      payment(20 + n, { paidAt: DAY_START + 48 * HOUR + n * MINUTE }),
    );
    expect((await recordAll(tables, thirdDay)).at(-1)?.review).toBe("due");
  });

  it.each([
    ["a team organization", { organizationId: "org_team" }],
    ["a stale live delivery", { paidAt: NOW - 8 * 24 * HOUR }],
    ["a live delivery with a cohort cutoff", { cutoff: NOW }],
    [
      "a cohort day past the retention horizon",
      { source: "cohort", cutoff: NOW, paidAt: NOW - 91 * 24 * HOUR },
    ],
    ["a cohort without a cutoff", { source: "cohort" }],
    ["an amount above $15", { amountCents: 1_501 }],
    ["a malformed invoice", { stripeInvoiceId: "invoice-1" }],
  ])("ignores %s", async (_name, overrides) => {
    const tables: Tables = {
      team_extra_usage: [
        { _id: "pool", _creationTime: 0, organization_id: "org_team" },
      ],
    };
    expect(await record(tables, payment(1, overrides))).toEqual({
      payment: "ineligible",
      review: "ineligible",
    });
    expect(tables.payment_risk_shadow_payments ?? []).toHaveLength(0);
  });

  it("ignores accounts being deleted and invoices bound to another account", async () => {
    const tables: Tables = {};
    fenced.add(USER);
    expect((await record(tables, payment(1))).payment).toBe("ineligible");
    fenced.clear();
    await record(tables, payment(1));
    expect(await record(tables, payment(1, { userId: "user_other" }))).toEqual({
      payment: "ineligible",
      review: "ineligible",
    });
  });

  it("counts a cohort only up to its cutoff", async () => {
    const tables: Tables = {};
    const cutoff = DAY_START + 5 * MINUTE;
    // Live rows after the cutoff exist but must not complete the cohort day.
    await recordAll(
      tables,
      [5, 6].map((n) => payment(n)),
    );
    const results = await recordAll(
      tables,
      [1, 2, 3, 4].map((n) => payment(n, { source: "cohort", cutoff })),
    );
    expect(results.map((result) => result.review)).toEqual([
      "none",
      "none",
      "none",
      "none",
    ]);
    expect(
      (await record(tables, payment(9, { source: "cohort", cutoff }))).payment,
    ).toBe("ineligible");
  });
});

describe("claimed review", () => {
  async function claimedDay(tables: Tables) {
    await recordAll(
      tables,
      [1, 2, 3, 4, 5].map((n) => payment(n)),
    );
    const { claimReview } = await shadow();
    await claimReview.handler(createCtx(tables), claimArgs);
    return reviews(tables)[0].trigger_at as number;
  }

  it("claims once, so a retried run calls no model", async () => {
    const tables: Tables = {};
    await claimedDay(tables);
    const { claimReview } = await shadow();
    expect(
      await claimReview.handler(createCtx(tables), {
        ...claimArgs,
        runId: "run_shadow2",
      }),
    ).toEqual({ status: "not_pending" });
  });

  it("reads only the claiming run's day of messages before the trigger", async () => {
    const tables: Tables = {};
    const triggerAt = await claimedDay(tables);
    const message = (text: string, at: number) => ({
      _id: text,
      _creationTime: at,
      update_time: at,
      user_id: USER,
      chat_id: "chat_1",
      role: "user",
      parts: [{ type: "text", text }],
    });
    tables.chats = [
      { _id: "chat", _creationTime: 0, id: "chat_1", user_id: USER },
    ];
    tables.messages = [
      message("too early", triggerAt - 25 * HOUR),
      message("before trigger", triggerAt - HOUR),
      message("after trigger", triggerAt + MINUTE),
      {
        ...message("edited later", triggerAt - MINUTE),
        update_time: triggerAt,
      },
      {
        ...message("private handoff", triggerAt - MINUTE),
        is_browser_handoff: true,
      },
    ];
    const { reviewMessages } = await shadow();
    expect(await reviewMessages.handler(createCtx(tables), claimArgs)).toEqual({
      triggerAt,
      messages: [{ role: "user", text: "before trigger" }],
      truncated: true,
    });
    expect(
      await reviewMessages.handler(createCtx(tables), {
        ...claimArgs,
        runId: "run_other",
      }),
    ).toBeNull();
  });

  it("recovers the owner's claim, moves its read cutoff, then freezes it only at dispatch", async () => {
    const tables: Tables = {};
    await recordAll(
      tables,
      [2, 3, 4, 5, 6].map((n) => payment(n)),
    );
    const { claimReview, reserveModel, reviewMessages } = await shadow();
    const ctx = createCtx(tables);
    await claimReview.handler(ctx, claimArgs);
    const old = await reviewMessages.handler(ctx, claimArgs);
    await record(tables, payment(1));
    expect((await claimReview.handler(ctx, claimArgs)).status).toBe("claimed");
    expect(
      await reserveModel.handler(ctx, {
        ...claimArgs,
        triggerAt: old.triggerAt,
      }),
    ).toBe("cutoff_changed");
    const fresh = await reviewMessages.handler(ctx, claimArgs);
    expect(fresh.triggerAt).toBe(DAY_START + 5 * MINUTE);
    expect(
      await reserveModel.handler(ctx, {
        ...claimArgs,
        triggerAt: fresh.triggerAt,
      }),
    ).toBe("reserved");
    expect(
      await reserveModel.handler(ctx, {
        ...claimArgs,
        triggerAt: fresh.triggerAt,
      }),
    ).toBe("dispatch_unconfirmed");
    expect((await claimReview.handler(ctx, claimArgs)).status).toBe(
      "dispatch_unconfirmed",
    );
  });

  it("does not suppress a neighboring day for an abandoned pre-dispatch claim", async () => {
    const tables: Tables = {};
    await claimedDay(tables);
    const next = [1, 2, 3, 4, 5].map((n) =>
      payment(10 + n, { paidAt: DAY_START + 24 * HOUR + n * MINUTE }),
    );
    expect((await recordAll(tables, next)).at(-1)?.review).toBe("due");
    const { claimReview, reserveModel } = await shadow();
    const other = { ...claimArgs, chicagoDay: "2026-07-11", runId: "run_next" };
    await claimReview.handler(createCtx(tables), other);
    expect(
      await reserveModel.handler(createCtx(tables), {
        ...other,
        triggerAt: next[4].paidAt,
      }),
    ).toBe("reserved");
    expect(
      await reserveModel.handler(createCtx(tables), {
        ...claimArgs,
        triggerAt: DAY_START + 5 * MINUTE,
      }),
    ).toBe("suppressed_adjacent");
  });

  const outcome = {
    version: "new-payer-review-v10",
    status: "labeled",
    verdict: "legitimate",
    categories: ["payment_fraud"],
    coverage: "complete",
    requests: ["other_request", "bulk_personal_data_scope_review"],
    authorization: [],
    route: "ergo",
    shadowDisposition: "no_signal",
    messagesAvailable: 3,
    messagesReviewed: 3,
    readTruncated: false,
    cost: { status: "reported", usd: 0.02 },
  };

  it("records closed labels once, for the claiming run only", async () => {
    const tables: Tables = {};
    const triggerAt = await claimedDay(tables);
    const { recordOutcome, reserveModel } = await shadow();
    await reserveModel.handler(createCtx(tables), { ...claimArgs, triggerAt });
    expect(
      await recordOutcome.handler(createCtx(tables), {
        ...claimArgs,
        runId: "run_other",
        outcome,
      }),
    ).toEqual({ status: "ineligible" });
    expect(
      await recordOutcome.handler(createCtx(tables), {
        ...claimArgs,
        triggerAt,
        outcome,
      }),
    ).toEqual({ status: "recorded" });
    expect(reviews(tables)[0]).toMatchObject({
      state: "recorded",
      outcome: {
        verdict: "legitimate",
        // Categories only accompany a flagged verdict.
        categories: [],
        requests: ["bulk_personal_data_scope_review", "other_request"],
        cost: { status: "reported", usd: 0.02 },
      },
    });
    expect(
      await recordOutcome.handler(createCtx(tables), {
        ...claimArgs,
        triggerAt,
        outcome,
      }),
    ).toEqual({ status: "recorded" });
  });

  it("does not trust an implausible reported charge", async () => {
    const tables: Tables = {};
    const triggerAt = await claimedDay(tables);
    const { recordOutcome, reserveModel } = await shadow();
    await reserveModel.handler(createCtx(tables), { ...claimArgs, triggerAt });
    await recordOutcome.handler(createCtx(tables), {
      ...claimArgs,
      triggerAt,
      outcome: { ...outcome, cost: { status: "reported", usd: 50 } },
    });
    expect(reviews(tables)[0].outcome).toMatchObject({
      cost: { status: "unknown" },
    });
  });
});

describe("purgeExpiredReviews", () => {
  it("keeps reviews of accounts under an evidence hold", async () => {
    const tables: Tables = {
      payment_risk_shadow_reviews: [
        { _id: "a", _creationTime: 1, user_id: "user_a", created_at: 1 },
        { _id: "b", _creationTime: 2, user_id: "user_b", created_at: 2 },
      ],
    };
    held.add("user_b");
    const { purgeExpiredReviews } = await shadow();
    await purgeExpiredReviews.handler(createCtx(tables), {
      cutoffTimeMs: 10,
      limit: 10,
    });
    expect(reviews(tables).map((row) => row._id)).toEqual(["b"]);
  });
});

it("continues past held rows tied on the retention timestamp", async () => {
  const tables: Tables = {
    payment_risk_shadow_reviews: ["a", "b", "c"].map((id, i) => ({
      _id: id,
      _creationTime: i + 1,
      created_at: 2,
      user_id: "user_" + id,
    })),
  };
  held.add("user_a");
  held.add("user_b");
  const { purgeExpiredReviews } = await shadow();
  const page = await purgeExpiredReviews.handler(createCtx(tables), {
    cutoffTimeMs: 10,
    limit: 2,
  });
  expect(page.deletedCount).toBe(0);
  expect(
    await purgeExpiredReviews.handler(createCtx(tables), {
      cutoffTimeMs: 10,
      limit: 2,
      after: page.resumeAfter,
    }),
  ).toEqual({ deletedCount: 1, resumeAfter: null });
});
