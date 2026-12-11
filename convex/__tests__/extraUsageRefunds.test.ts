import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  action: jest.fn((config: any) => config),
  internalAction: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  internalQuery: jest.fn((config: any) => config),
  mutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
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

const SERVICE_KEY = "test-service-key";
const USER_ID = "user_extra_refund";

const currentUtcMonth = () => {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
};

type ExtraUsageRow = {
  _id: string;
  user_id: string;
  balance_points?: number;
  monthly_cap_points?: number;
  monthly_spent_points?: number;
  monthly_reset_date?: string;
  updated_at: number;
};

function makeMockCtx(rows: ExtraUsageRow[] = []) {
  const store = [...rows];
  let nextId = 1;
  const ctx: any = {
    db: {
      query: jest.fn((table: string) => ({
        withIndex: jest.fn((_index: string, range: any) => {
          let userId: string | undefined;
          range({
            eq: (field: string, value: string) => {
              if (field === "user_id") userId = value;
            },
          });
          return {
            first: jest.fn(async () => {
              if (table !== "extra_usage") return null;
              return store.find((row) => row.user_id === userId) ?? null;
            }),
          };
        }),
      })),
      insert: jest.fn(
        async (_table: string, doc: Omit<ExtraUsageRow, "_id">) => {
          const id = `eu-${nextId++}`;
          store.push({ _id: id, ...doc });
          return id;
        },
      ),
      patch: jest.fn(async (id: string, patch: Partial<ExtraUsageRow>) => {
        const row = store.find((entry) => entry._id === id);
        if (row) Object.assign(row, patch);
      }),
    },
  };
  return { ctx, store };
}

async function callRefundPoints(
  ctx: any,
  args: { userId?: string; amountPoints: number },
) {
  const { refundPoints } = await import("../extraUsage");
  return (refundPoints as any).handler(ctx, {
    serviceKey: SERVICE_KEY,
    userId: args.userId ?? USER_ID,
    amountPoints: args.amountPoints,
  });
}

async function callDeductPoints(
  ctx: any,
  args: { userId?: string; amountPoints: number },
) {
  const { deductPoints } = await import("../extraUsage");
  return (deductPoints as any).handler(ctx, {
    serviceKey: SERVICE_KEY,
    userId: args.userId ?? USER_ID,
    amountPoints: args.amountPoints,
  });
}

describe("extraUsage.refundPoints", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("decrements current-month monthly_spent_points so refunded reservations do not exhaust the spending cap", async () => {
    const { ctx, store } = makeMockCtx([
      {
        _id: "eu-1",
        user_id: USER_ID,
        balance_points: 100_000,
        monthly_cap_points: 50_000,
        monthly_spent_points: 0,
        monthly_reset_date: currentUtcMonth(),
        updated_at: 0,
      },
    ]);

    // Preflight over-reserves 40_000 points, then refunds 30_000 after a cached turn.
    const firstDeduct = await callDeductPoints(ctx, { amountPoints: 40_000 });
    expect(firstDeduct.success).toBe(true);
    expect(store[0].monthly_spent_points).toBe(40_000);

    const refund = await callRefundPoints(ctx, { amountPoints: 30_000 });
    expect(refund).toMatchObject({
      success: true,
      newBalancePoints: 90_000,
    });
    expect(store[0].balance_points).toBe(90_000);
    expect(store[0].monthly_spent_points).toBe(10_000);

    // User can still spend up to the remaining 40_000 of their 50_000 monthly cap.
    const secondDeduct = await callDeductPoints(ctx, { amountPoints: 40_000 });
    expect(secondDeduct.success).toBe(true);
    expect(store[0].monthly_spent_points).toBe(50_000);
  });

  it("clamps monthly_spent_points at zero when a refund exceeds recorded spend", async () => {
    const { ctx, store } = makeMockCtx([
      {
        _id: "eu-1",
        user_id: USER_ID,
        balance_points: 5_000,
        monthly_spent_points: 1_000,
        monthly_reset_date: currentUtcMonth(),
        updated_at: 0,
      },
    ]);

    await callRefundPoints(ctx, { amountPoints: 10_000 });

    expect(store[0].balance_points).toBe(15_000);
    expect(store[0].monthly_spent_points).toBe(0);
  });

  it("does not mutate a stale prior-month monthly_spent_points across a month boundary", async () => {
    const { ctx, store } = makeMockCtx([
      {
        _id: "eu-1",
        user_id: USER_ID,
        balance_points: 5_000,
        monthly_spent_points: 20_000,
        monthly_reset_date: "2020-01",
        updated_at: 0,
      },
    ]);

    await callRefundPoints(ctx, { amountPoints: 10_000 });

    expect(store[0].balance_points).toBe(15_000);
    expect(store[0].monthly_spent_points).toBe(20_000);
    expect(store[0].monthly_reset_date).toBe("2020-01");
  });
});
