import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import { extraUsageDollarsToPoints } from "../lib/extraUsagePricing";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));

jest.mock("convex/values", () => ({
  v: new Proxy(
    {},
    {
      get: () => jest.fn(() => "validator"),
    },
  ),
}));

jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

jest.mock("../lib/logger", () => ({
  convexLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const mockRecordRevenueEventInternal = jest.fn(async () => ({
  alreadyRecorded: false,
}));

jest.mock("../unitEconomicsLib", () => ({
  recordRevenueEventInternal: mockRecordRevenueEventInternal,
}));

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

const SERVICE_KEY = "service_key";
const INDEX_FIELDS: Record<string, Record<string, string[]>> = {
  extra_usage: {
    by_user_id: ["user_id"],
  },
  user_customization: {
    by_user_id: ["user_id"],
  },
  extra_usage_purchases: {
    by_stripe_checkout_session_id: ["stripe_checkout_session_id"],
  },
  processed_checkout_sessions: {
    by_session_key: ["session_key"],
  },
  processed_webhooks: {
    by_event_id: ["event_id"],
  },
  extra_usage_bundle_reservations: {
    by_stripe_checkout_session_id: ["stripe_checkout_session_id"],
  },
};

function createQueryResult(rows: Row[]) {
  return {
    first: jest.fn(async () => rows[0] ?? null),
    unique: jest.fn(async () => {
      if (rows.length > 1) {
        throw new Error(`Expected one row, found ${rows.length}`);
      }
      return rows[0] ?? null;
    }),
  };
}

function createQueryBuilder(tables: Tables, table: string) {
  const tableRows = () => tables[table] ?? [];
  const filterRows = (filters: Array<{ field: string; value: any }>) =>
    tableRows().filter((row) =>
      filters.every(({ field, value }) => row[field] === value),
    );

  return {
    withIndex: jest.fn((indexName: string, build: (q: any) => any) => {
      const expectedFields = INDEX_FIELDS[table]?.[indexName];
      expect(expectedFields).toBeDefined();

      const filters: Array<{ field: string; value: any }> = [];
      const q = {
        eq: (field: string, value: any) => {
          expect(field).toBe(expectedFields![filters.length]);
          filters.push({ field, value });
          return q;
        },
      };
      build(q);
      expect(filters.map(({ field }) => field)).toEqual(expectedFields);
      return createQueryResult(filterRows(filters));
    }),
  };
}

function createMockCtx(initialTables: Partial<Tables> = {}) {
  const tables: Tables = {
    extra_usage: [],
    user_customization: [],
    extra_usage_purchases: [],
    processed_checkout_sessions: [],
    processed_webhooks: [],
    extra_usage_bundle_reservations: [],
    ...initialTables,
  };

  const db = {
    query: jest.fn((table: string) => createQueryBuilder(tables, table)),
    insert: jest.fn(async (table: string, doc: Record<string, any>) => {
      const row = { _id: `${table}-${tables[table]?.length ?? 0}`, ...doc };
      tables[table] ??= [];
      tables[table].push(row);
      return row._id;
    }),
    patch: jest.fn(async (id: string, patch: Record<string, any>) => {
      for (const rows of Object.values(tables)) {
        const row = rows.find((candidate) => candidate._id === id);
        if (!row) continue;
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) {
            delete row[key];
          } else {
            row[key] = value;
          }
        }
      }
    }),
  };

  return { ctx: { db }, tables, db };
}

async function callRecordPurchaseCreated(ctx: any) {
  const { recordPurchaseCreated } = await import("../extraUsage");
  return (recordPurchaseCreated as any).handler(ctx, {
    userId: "user_123",
    amountDollars: 50,
    stripeCheckoutSessionId: "cs_test",
  });
}

async function callRecordPurchaseFailed(
  ctx: any,
  lastError = "serviceKey: secret-value\nsecond line",
) {
  const { recordPurchaseFailed } = await import("../extraUsage");
  return (recordPurchaseFailed as any).handler(ctx, {
    serviceKey: SERVICE_KEY,
    userId: "user_123",
    amountDollars: 50,
    stripeCheckoutSessionId: "cs_test",
    stripePaymentIntentId: "pi_test",
    stripeInvoiceId: "in_test",
    route: "webhook",
    lastError,
  });
}

async function callAddCredits(ctx: any, enableExtraUsage = false) {
  const { addCredits } = await import("../extraUsage");
  return (addCredits as any).handler(ctx, {
    serviceKey: SERVICE_KEY,
    userId: "user_123",
    amountDollars: 50,
    idempotencyKey: "cs_cs_test",
    legacyIdempotencyKey: "evt_test",
    revenueSource: "extra_usage_purchase",
    stripeCustomerId: "cus_test",
    stripeCheckoutSessionId: "cs_test",
    stripePaymentIntentId: "pi_test",
    stripeInvoiceId: "in_test",
    purchaseRoute: "confirm",
    enableExtraUsage,
  });
}

describe("extra usage purchase ledger", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    [14.93, 99533],
    [14.94, 99600],
    [14.95, 99666],
  ])(
    "credits a $%s auto-reload exactly once",
    async (amountDollars, points) => {
      const { ctx, tables } = createMockCtx();
      const { addCredits } = await import("../extraUsage");
      const credit = () =>
        (addCredits as any).handler(ctx, {
          serviceKey: SERVICE_KEY,
          userId: "user_123",
          amountDollars,
          idempotencyKey: "personal_auto_reload:op",
          revenueSource: "extra_usage_auto_reload",
        });

      await credit();
      await credit();
      expect(tables.extra_usage.map((row) => row.balance_points)).toEqual([
        points,
      ]);
    },
  );

  it("records a created purchase row at Checkout session creation", async () => {
    const { ctx, tables } = createMockCtx();

    await callRecordPurchaseCreated(ctx);

    expect(tables.extra_usage_purchases).toHaveLength(1);
    expect(tables.extra_usage_purchases[0]).toMatchObject({
      user_id: "user_123",
      amount_dollars: 50,
      stripe_checkout_session_id: "cs_test",
      status: "created",
      last_route: "checkout_action",
      last_result: "created",
      created_at: 1_000_000,
      updated_at: 1_000_000,
    });
  });

  it("marks a newly credited purchase after balance and revenue writes succeed", async () => {
    const { ctx, tables } = createMockCtx({
      extra_usage_purchases: [
        {
          _id: "purchase-1",
          user_id: "user_123",
          amount_dollars: 50,
          stripe_checkout_session_id: "cs_test",
          status: "paid_seen",
          last_route: "confirm",
          last_result: "paid_seen",
          created_at: 900_000,
          updated_at: 900_000,
        },
      ],
    });

    const result = await callAddCredits(ctx);

    expect(result.alreadyProcessed).toBe(false);
    expect(result.newBalance).toBeCloseTo(50, 2);
    expect(tables.extra_usage).toMatchObject([
      {
        user_id: "user_123",
        balance_points: extraUsageDollarsToPoints(50),
        updated_at: 1_000_000,
      },
    ]);
    expect(tables.processed_checkout_sessions).toMatchObject([
      { session_key: "cs_cs_test", processed_at: 1_000_000 },
    ]);
    expect(tables.processed_webhooks).toMatchObject([
      { event_id: "cs_cs_test", processed_at: 1_000_000 },
    ]);
    expect(tables.extra_usage_purchases[0]).toMatchObject({
      status: "credited",
      last_route: "confirm",
      last_result: "credited",
      stripe_payment_intent_id: "pi_test",
      stripe_invoice_id: "in_test",
      credited_at: 1_000_000,
      updated_at: 1_000_000,
    });
    expect(mockRecordRevenueEventInternal).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        source: "extra_usage",
        stripeCheckoutSessionId: "cs_test",
        stripePaymentIntentId: "pi_test",
        stripeInvoiceId: "in_test",
        grossRevenueDollars: 50,
      }),
    );
  });

  it("keeps duplicate Checkout sessions marked as credited", async () => {
    const { ctx, tables } = createMockCtx({
      extra_usage: [
        {
          _id: "extra-1",
          user_id: "user_123",
          balance_points: 1_000,
          updated_at: 900_000,
        },
      ],
      extra_usage_purchases: [
        {
          _id: "purchase-1",
          user_id: "user_123",
          amount_dollars: 50,
          stripe_checkout_session_id: "cs_test",
          status: "paid_seen",
          created_at: 900_000,
          updated_at: 900_000,
        },
      ],
      processed_checkout_sessions: [
        {
          _id: "processed-1",
          session_key: "cs_cs_test",
          processed_at: 950_000,
        },
      ],
    });

    const result = await callAddCredits(ctx);

    expect(result).toEqual({ newBalance: 0, alreadyProcessed: true });
    expect(tables.extra_usage[0].balance_points).toBe(1_000);
    expect(tables.extra_usage_purchases[0]).toMatchObject({
      status: "credited",
      last_route: "confirm",
      last_result: "credited",
      credited_at: 950_000,
    });
    expect(mockRecordRevenueEventInternal).not.toHaveBeenCalled();
  });

  it("enables extra usage atomically for a direct purchase", async () => {
    const { ctx, tables } = createMockCtx({
      user_customization: [
        {
          _id: "customization-1",
          user_id: "user_123",
          include_notes: true,
          extra_usage_enabled: false,
          updated_at: 900_000,
        },
      ],
    });

    await callAddCredits(ctx, true);

    expect(tables.user_customization[0]).toMatchObject({
      extra_usage_enabled: true,
      updated_at: 1_000_000,
    });
  });

  it("does not mark legacy webhook duplicates as credited without session-key proof", async () => {
    const { ctx, tables } = createMockCtx({
      extra_usage: [
        {
          _id: "extra-1",
          user_id: "user_123",
          balance_points: 0,
          updated_at: 900_000,
        },
      ],
      extra_usage_purchases: [
        {
          _id: "purchase-1",
          user_id: "user_123",
          amount_dollars: 50,
          stripe_checkout_session_id: "cs_test",
          status: "paid_seen",
          created_at: 900_000,
          updated_at: 900_000,
        },
      ],
      processed_webhooks: [
        {
          _id: "processed-1",
          event_id: "evt_test",
          processed_at: 950_000,
        },
      ],
    });

    const result = await callAddCredits(ctx);

    expect(result).toEqual({ newBalance: 0, alreadyProcessed: true });
    expect(tables.extra_usage[0].balance_points).toBe(0);
    expect(tables.extra_usage_purchases[0]).toMatchObject({
      status: "paid_seen",
      last_route: "confirm",
      last_result: "already_processed",
    });
    expect(tables.extra_usage_purchases[0]).not.toHaveProperty("credited_at");
    expect(mockRecordRevenueEventInternal).not.toHaveBeenCalled();
  });

  it.each([
    "access_token=FAKE_CREDENTIAL",
    "Authorization: Basic FAKE_CREDENTIAL",
    "Provider rejected Bearer prefix=FAKE_CREDENTIAL",
    'client_secret="prefix\\"FAKE_CREDENTIAL"',
  ])("redacts %s before persisting a failed purchase", async (credential) => {
    const { ctx, tables } = createMockCtx();
    await callRecordPurchaseFailed(
      ctx,
      `  HTTP 503 ${credential} request_id=req_fixture ${"x".repeat(600)}\nprivate second line`,
    );
    const saved = tables.extra_usage_purchases[0];
    expect(saved.status).toBe("failed");
    expect(saved.last_error).not.toContain("FAKE_CREDENTIAL");
    expect(saved.last_error).not.toContain("private second line");
    expect(saved.last_error).toMatch(/^HTTP 503/);
    expect(saved.last_error).toContain("request_id=req_fixture");
    expect(saved.last_error).toHaveLength(500);
    expect(mockRecordRevenueEventInternal).not.toHaveBeenCalled();
  });

  it("does not promote later lines when redacting a multiline quoted credential", async () => {
    const { ctx, tables } = createMockCtx();
    await callRecordPurchaseFailed(
      ctx,
      'HTTP 503 access_token="FAKE_CREDENTIAL\n"private second line',
    );
    const saved = tables.extra_usage_purchases[0].last_error;
    expect(saved).toContain("HTTP 503");
    expect(saved).not.toContain("FAKE_CREDENTIAL");
    expect(saved).not.toContain("private second line");
  });

  it("records sanitized failed credit attempts without sensitive error text", async () => {
    const { ctx, tables } = createMockCtx({
      extra_usage_purchases: [
        {
          _id: "purchase-1",
          user_id: "user_123",
          amount_dollars: 50,
          stripe_checkout_session_id: "cs_test",
          status: "paid_seen",
          created_at: 900_000,
          updated_at: 900_000,
        },
      ],
    });

    await callRecordPurchaseFailed(ctx);

    expect(tables.extra_usage_purchases[0]).toMatchObject({
      status: "failed",
      last_route: "webhook",
      last_result: "failed",
      stripe_payment_intent_id: "pi_test",
      stripe_invoice_id: "in_test",
      last_error: 'serviceKey: "[Redacted]"',
      updated_at: 1_000_000,
    });
  });
});

describe("discounted bundle grants", () => {
  it("grants face-value credit once and records discounted cash revenue", async () => {
    jest.clearAllMocks();
    const { ctx, tables } = createMockCtx();
    const { addCredits } = await import("../extraUsage");
    const args = {
      serviceKey: SERVICE_KEY,
      userId: "user_123",
      amountDollars: 250,
      paidAmountDollars: 200,
      bundleId: "usage-250-v1",
      stripeCheckoutSessionId: "cs_bundle",
      idempotencyKey: "cs_cs_bundle",
      purchaseRoute: "confirm",
    };
    await (addCredits as any).handler(ctx, args);
    const balance = tables.extra_usage[0].balance_points;
    expect(balance).toBe(Math.floor((250 / 1.5) * 10000));
    expect(mockRecordRevenueEventInternal).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ grossRevenueDollars: 200 }),
    );
    expect(tables.extra_usage_purchases[0]).toMatchObject({
      amount_dollars: 250,
      paid_amount_dollars: 200,
      bundle_id: "usage-250-v1",
    });
    const retry = await (addCredits as any).handler(ctx, {
      ...args,
      purchaseRoute: "webhook",
    });
    expect(retry.alreadyProcessed).toBe(true);
    expect(tables.extra_usage[0].balance_points).toBe(balance);
    expect(mockRecordRevenueEventInternal).toHaveBeenCalledTimes(1);
    await expect(
      (addCredits as any).handler(ctx, { ...args, paidAmountDollars: 1 }),
    ).rejects.toThrow("Invalid bundle credit");
    expect(tables.extra_usage_purchases[0].paid_amount_dollars).toBe(200);
  });
});
