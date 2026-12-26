import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { getFunctionName } from "convex/server";

jest.mock("../lib/serviceFunctions", () => ({
  internalMutation: (definition: unknown) => definition,
  mutation: (definition: unknown) => definition,
  query: (definition: unknown) => definition,
}));
jest.mock("../lib/logger", () => ({
  convexLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: (key: string) => {
    if (key !== "test-key") throw new Error("Unauthorized");
  },
}));

const {
  begin,
  finish,
  linkAutoReload,
  getForBackend,
} = require("../settlementReceipts");
const { recordWalletDebit } = require("../lib/settlementReceipts");
const {
  deductPoints,
  refundPoints,
  settleWithoutTopUp,
} = require("../extraUsage");
const { refundTeamPoints } = require("../teamExtraUsage");
const { runWalletSettlement } = require("../lib/settlementAction");

const identity = {
  operation_id: "wallet-v1:synthetic:step:1",
  user_id: "synthetic-user",
  usage_settlement_id: "synthetic",
  amount_points: 20,
};
const debit = (balance: number, success = true) => ({
  success,
  newBalancePoints: balance,
  newBalanceDollars: balance * 0.00015,
  insufficientFunds: !success,
  monthlyCapExceeded: false,
});
const result = {
  success: true,
  newBalanceDollars: 0.012,
  insufficientFunds: false,
  monthlyCapExceeded: false,
  autoReloadTriggered: false,
};

function database() {
  const tables = new Map<string, any[]>([
    [
      "extra_usage",
      [{ _id: "wallet", user_id: identity.user_id, balance_points: 100 }],
    ],
  ]);
  const db = {
    query: (table: string) => ({
      withIndex: (_name: string, build: any) => {
        const eq: Record<string, unknown> = {};
        const chain = {
          eq: (k: string, v: unknown) => {
            eq[k] = v;
            return chain;
          },
        };
        build(chain);
        const matches = () =>
          (tables.get(table) ?? []).filter((row) =>
            Object.entries(eq).every(([k, v]) => row[k] === v),
          );
        return {
          unique: async () => {
            const rows = matches();
            if (rows.length > 1) throw Error("duplicate");
            return rows[0] ?? null;
          },
          take: async (n: number) => matches().slice(0, n),
          first: async () => matches()[0] ?? null,
        };
      },
    }),
    insert: async (table: string, value: any) => {
      const rows = tables.get(table) ?? [];
      const row = { ...value, _id: `${table}:${rows.length}` };
      rows.push(row);
      tables.set(table, rows);
      return row._id;
    },
    patch: async (id: string, patch: any) => {
      const row = [...tables.values()].flat().find((x) => x._id === id);
      if (!row) throw Error("missing");
      Object.assign(row, patch);
    },
  };
  return { tables, db };
}

function applyDebit(ctx: any, balance: number) {
  ctx.tables.get("extra_usage")[0].balance_points = balance;
  return debit(balance);
}

async function start(ctx: any, input = identity) {
  return (begin as any).handler(ctx, input);
}
async function read(ctx: any, input = identity) {
  return (getForBackend as any).handler(ctx, {
    ...input,
    serviceKey: "test-key",
  });
}

describe("durable wallet settlement receipts", () => {
  let ctx: any;
  beforeEach(() => {
    ctx = database();
  });
  it("stores a debit with its before/after balance and returns it after lost acknowledgement", async () => {
    await start(ctx);
    const execute = jest.fn(async () => applyDebit(ctx, 80));
    await recordWalletDebit(ctx, identity, 0, execute);
    // Simulated HTTP loss after transaction commit: repeat returns the saved result.
    expect(await recordWalletDebit(ctx, identity, 0, execute)).toEqual(
      debit(80),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await read(ctx)).debits).toEqual([
      expect.objectContaining({
        outcome: "applied",
        previous_balance_points: 100,
        new_balance_points: 80,
        sequence: 0,
      }),
    ]);
    expect((await read(ctx)).status).toBe("pending");
  });
  it("does not apply a second successful attempt, even with a different sequence", async () => {
    await start(ctx);
    await recordWalletDebit(ctx, identity, 0, async () => applyDebit(ctx, 80));
    const execute = jest.fn(async () => applyDebit(ctx, 60));
    expect(await recordWalletDebit(ctx, identity, 1, execute)).toEqual(
      debit(80),
    );
    expect(execute).not.toHaveBeenCalled();
    expect((await read(ctx)).debits).toHaveLength(1);
  });
  it("retains a known no-debit result and gives a funded retry its own receipt", async () => {
    await start(ctx);
    await recordWalletDebit(ctx, identity, 0, async () => debit(0, false));
    expect(
      await recordWalletDebit(ctx, identity, 0, async () => debit(100)),
    ).toEqual(debit(0, false));
    await recordWalletDebit(ctx, identity, 1, async () => applyDebit(ctx, 80));
    expect((await read(ctx)).debits.map((x: any) => x.outcome)).toEqual([
      "not_applied",
      "applied",
    ]);
  });
  it.each([
    "amount_points",
    "user_id",
    "organization_id",
    "usage_settlement_id",
  ])("rejects reuse with different %s", async (field) => {
    await start(ctx);
    const other = {
      ...identity,
      [field]: field === "amount_points" ? 21 : "other",
    };
    await expect(start(ctx, other)).rejects.toThrow("input mismatch");
    await expect(
      recordWalletDebit(ctx, other, 0, async () => applyDebit(ctx, 80)),
    ).rejects.toThrow("input mismatch");
    if (field === "user_id" || field === "organization_id") {
      await expect(read(ctx, other)).rejects.toThrow("scope mismatch");
    }
  });
  it("allows two distinct steps in one settlement", async () => {
    const second = { ...identity, operation_id: "wallet-v1:synthetic:step:2" };
    await start(ctx);
    await start(ctx, second);
    await recordWalletDebit(ctx, identity, 0, async () => applyDebit(ctx, 80));
    await recordWalletDebit(ctx, second, 0, async () => applyDebit(ctx, 60));
    expect(ctx.tables.get("usage_settlement_debits")).toHaveLength(2);
  });
  it("keeps pre-commit failures unknown and never invents a no-debit receipt", async () => {
    await start(ctx);
    await expect(
      recordWalletDebit(ctx, identity, 0, async () => {
        throw Error("failure");
      }),
    ).rejects.toThrow("failure");
    expect(await read(ctx)).toMatchObject({ status: "pending", debits: [] });
  });
  it("does not backfill legacy operations or treat missing receipts as no debit", async () => {
    expect(await read(ctx)).toBeNull();
    await recordWalletDebit(ctx, undefined, undefined, async () =>
      applyDebit(ctx, 80),
    );
    expect(ctx.tables.get("usage_settlement_operations")).toBeUndefined();
  });
  it.each([0, -1, NaN, Infinity, 1.5])(
    "rejects invalid receipted amounts %s",
    async (amount) => {
      await expect(
        start(ctx, { ...identity, amount_points: amount }),
      ).rejects.toThrow("Invalid settlement");
      expect(ctx.tables.get("usage_settlement_operations")).toBeUndefined();
    },
  );
  it("retains the Stripe reload identity while a settlement is still unknown", async () => {
    await start(ctx);
    await (linkAutoReload as any).handler(ctx, {
      ...identity,
      auto_reload_operation_id: "reload-1",
    });
    await (linkAutoReload as any).handler(ctx, {
      ...identity,
      auto_reload_operation_id: "reload-1",
    });
    expect((await read(ctx)).auto_reload_operation_ids).toEqual(["reload-1"]);
    await expect(
      (linkAutoReload as any).handler(ctx, {
        ...identity,
        user_id: "other",
        auto_reload_operation_id: "reload-2",
      }),
    ).rejects.toThrow("input mismatch");
  });
  it("rejects new claims after deletion starts without inserting a receipt", async () => {
    ctx.tables.set("user_deletion_fences", [{ user_id: identity.user_id }]);
    await expect(start(ctx)).rejects.toThrow("deletion is in progress");
    expect(ctx.tables.get("usage_settlement_operations")).toBeUndefined();
  });
  it("rejects a new debit and reload linkage when deletion starts after the claim", async () => {
    await start(ctx);
    ctx.tables.set("user_deletion_fences", [{ user_id: identity.user_id }]);
    const execute = jest.fn(async () => applyDebit(ctx, 80));
    await expect(recordWalletDebit(ctx, identity, 0, execute)).rejects.toThrow(
      "deletion is in progress",
    );
    await expect(
      (linkAutoReload as any).handler(ctx, {
        ...identity,
        auto_reload_operation_id: "reload-1",
      }),
    ).rejects.toThrow("deletion is in progress");
    expect(execute).not.toHaveBeenCalled();
    expect(ctx.tables.get("extra_usage")[0].balance_points).toBe(100);
    expect((await read(ctx)).debits).toHaveLength(0);
  });
  it("preserves applied evidence under the anonymized scope without resuming the action", async () => {
    await start(ctx);
    await recordWalletDebit(ctx, identity, 0, async () => applyDebit(ctx, 80));
    ctx.tables.get("usage_settlement_operations")[0].user_id =
      "__deleted_user__";
    ctx.tables.get("usage_settlement_debits")[0].user_id = "__deleted_user__";
    await expect(
      (finish as any).handler(ctx, { ...identity, result }),
    ).rejects.toThrow("input mismatch");
    const retained = await read(ctx, {
      ...identity,
      user_id: "__deleted_user__",
    });
    expect(retained.status).toBe("pending");
    expect(retained.debits[0].outcome).toBe("applied");
  });
  it("requires service authorization for receipt reads", async () => {
    await expect(
      (getForBackend as any).handler(ctx, { ...identity, serviceKey: "wrong" }),
    ).rejects.toThrow("Unauthorized");
  });
});

describe("action-level financial fences", () => {
  function actionContext() {
    const ctx: any = database();
    ctx.runMutation = async (ref: any, args: any) => {
      const name = getFunctionName(ref);
      if (name === "settlementReceipts:begin")
        return (begin as any).handler(ctx, args);
      if (name === "settlementReceipts:finish")
        return (finish as any).handler(ctx, args);
      throw Error(name);
    };
    return ctx;
  }
  const args = {
    serviceKey: "test-key",
    userId: identity.user_id,
    amountPoints: 20,
    usageSettlementId: "synthetic",
    settlementOperationId: identity.operation_id,
  };
  it("returns a completed outcome without another debit or Stripe reload", async () => {
    const ctx = actionContext();
    const execute = jest.fn(async () => result);
    await runWalletSettlement(ctx, args, execute);
    expect(await runWalletSettlement(ctx, args, execute)).toEqual(result);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("fences duplicate concurrent actions and permits only the original executor", async () => {
    const ctx = actionContext();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = runWalletSettlement(ctx, args, async () => {
      entered();
      await gate;
      return result;
    });
    // Observe the original executor after its durable claim, without assuming microtask timing.
    await started;
    await expect(
      runWalletSettlement(ctx, args, async () => result),
    ).rejects.toThrow("outcome unknown");
    release();
    expect(await first).toEqual(result);
  });
  it("does not repeat an action after failure following the wallet debit", async () => {
    const ctx = actionContext();
    const execute = jest.fn(async () => {
      await recordWalletDebit(ctx, identity, 0, async () =>
        applyDebit(ctx, 80),
      );
      throw Error("lost action response");
    });
    await expect(runWalletSettlement(ctx, args, execute)).rejects.toThrow(
      "lost action response",
    );
    await expect(runWalletSettlement(ctx, args, execute)).rejects.toThrow(
      "outcome unknown",
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await read(ctx)).debits[0].outcome).toBe("applied");
  });
  it("rejects a duplicate with changed scope before calling the action", async () => {
    const ctx = actionContext();
    await runWalletSettlement(ctx, args, async () => result);
    const execute = jest.fn(async () => result);
    await expect(
      runWalletSettlement(ctx, { ...args, amountPoints: 21 }, execute),
    ).rejects.toThrow("input mismatch");
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("one-transaction settlement", () => {
  const args = {
    userId: identity.user_id,
    amountPoints: identity.amount_points,
    usageSettlementId: identity.usage_settlement_id,
    settlementOperationId: identity.operation_id,
  };
  const settle = (ctx: any, overrides = {}) =>
    settleWithoutTopUp.handler(ctx, { ...args, ...overrides });
  const setWallet = (ctx: any, patch: Record<string, unknown>) =>
    Object.assign(ctx.tables.get("extra_usage")[0], patch);

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date("2026-12-10T00:00:00Z"));
  });

  afterEach(() => jest.useRealTimers());

  it("charges once and leaves a completed receipt that a refund can use", async () => {
    const ctx = database();
    setWallet(ctx, { monthly_spent_points: 5, monthly_reset_date: "2026-12" });
    const settled = await settle(ctx);
    expect(settled).toMatchObject({
      needsTopUp: false,
      debitAttempted: true,
      result: { success: true, autoReloadTriggered: false },
    });
    // The lost-reply check accepts only this exact shape.
    expect(await read(ctx)).toMatchObject({
      status: "completed",
      result: settled.result,
      debits: [
        {
          sequence: 0,
          outcome: "applied",
          previous_balance_points: 100,
          new_balance_points: 80,
          result: { success: true },
        },
      ],
    });
    expect(await settle(ctx)).toEqual({
      needsTopUp: false,
      debitAttempted: false,
      result: settled.result,
    });
    const [wallet] = ctx.tables.get("extra_usage")!;
    expect(wallet).toMatchObject({
      balance_points: 80,
      monthly_spent_points: 25,
    });

    await refundPoints.handler(ctx, {
      serviceKey: "test-key",
      userId: identity.user_id,
      amountPoints: 20,
      debits: [
        {
          operationId: identity.operation_id,
          amountPoints: 20,
          remainingPoints: 0,
        },
      ],
    });
    expect(wallet).toMatchObject({
      balance_points: 100,
      monthly_spent_points: 5,
    });
  });

  it.each([
    ["the balance is too low", { balance_points: 19 }, false],
    [
      "the monthly cap is reached",
      {
        monthly_cap_points: 30,
        monthly_spent_points: 11,
        monthly_reset_date: "2026-12",
      },
      true,
    ],
  ])(
    "refuses with its own reason when %s",
    async (_, patch, monthlyCapExceeded) => {
      const ctx = database();
      setWallet(ctx, patch);
      const before = { ...ctx.tables.get("extra_usage")![0] };
      expect((await settle(ctx)).result).toMatchObject({
        success: false,
        insufficientFunds: true,
        monthlyCapExceeded,
      });
      expect(ctx.tables.get("extra_usage")![0]).toEqual(before);
      expect(await read(ctx)).toMatchObject({
        status: "completed",
        debits: [{ sequence: 0, outcome: "not_applied" }],
      });
    },
  );

  it("starts a new month at zero before it checks the cap", async () => {
    const ctx = database();
    setWallet(ctx, {
      monthly_cap_points: 30,
      monthly_spent_points: 30,
      monthly_reset_date: "2026-11",
    });
    expect((await settle(ctx)).result.success).toBe(true);
    expect(ctx.tables.get("extra_usage")![0]).toMatchObject({
      monthly_spent_points: 20,
      monthly_reset_date: "2026-12",
    });
  });

  it.each([
    [
      "lands exactly on the threshold",
      { auto_reload_enabled: true, auto_reload_threshold_points: 80 },
    ],
    [
      "empties a wallet with no threshold",
      { auto_reload_enabled: true, balance_points: 20 },
    ],
    [
      "costs more than the balance",
      { auto_reload_enabled: true, balance_points: 19 },
    ],
    [
      "finds a pending top-up after top-ups were turned off",
      { auto_reload_enabled: false, auto_reload_operation_id: "reload-1" },
    ],
  ])("writes nothing when the charge %s", async (_, patch) => {
    const ctx = database();
    setWallet(ctx, patch);
    const before = JSON.stringify([...ctx.tables]);
    expect(await settle(ctx)).toEqual({ needsTopUp: true });
    expect(JSON.stringify([...ctx.tables])).toBe(before);
    // The top-up path can still claim the same operation.
    expect(await start(ctx)).toEqual({ claimed: true, result: null });
  });

  it.each([
    [
      "stays above the threshold",
      { auto_reload_enabled: true, auto_reload_threshold_points: 79 },
    ],
    [
      "crosses a threshold with top-ups turned off",
      { auto_reload_enabled: false, auto_reload_threshold_points: 80 },
    ],
  ])("charges directly when the charge %s", async (_, patch) => {
    const ctx = database();
    setWallet(ctx, patch);
    expect((await settle(ctx)).result.success).toBe(true);
  });

  it("refuses a suspended account with a receipt and no debit or top-up", async () => {
    const ctx = database();
    setWallet(ctx, { auto_reload_operation_id: "reload-1" });
    ctx.tables.set("user_suspensions", [
      { user_id: identity.user_id, status: "active" },
    ]);
    expect(await settle(ctx)).toMatchObject({
      needsTopUp: false,
      debitAttempted: false,
      result: {
        success: false,
        autoReloadResult: { success: false, reason: "account_suspended" },
      },
    });
    expect(ctx.tables.get("extra_usage")![0].balance_points).toBe(100);
    expect(await read(ctx)).toMatchObject({ status: "completed", debits: [] });
  });

  it("rejects an account that is being deleted without a receipt or debit", async () => {
    const ctx = database();
    // A suspended account skips the debit, which has its own deletion check.
    ctx.tables.set("user_suspensions", [
      { user_id: identity.user_id, status: "active" },
    ]);
    ctx.tables.set("user_deletion_fences", [{ user_id: identity.user_id }]);
    await expect(settle(ctx)).rejects.toThrow("deletion is in progress");
    expect(await read(ctx)).toBeNull();
  });

  it("never charges an operation that is still open or has different input", async () => {
    const ctx = database();
    await start(ctx);
    await expect(settle(ctx)).rejects.toThrow("outcome unknown");
    await expect(settle(ctx, { amountPoints: 21 })).rejects.toThrow(
      "input mismatch",
    );
    expect(ctx.tables.get("extra_usage")![0].balance_points).toBe(100);
    expect(await read(ctx)).toMatchObject({ status: "pending", debits: [] });
  });
});

describe("wallet refunds by debit receipt", () => {
  const currentMonth = "2026-12";
  const serviceKey = "test-key";
  const userId = identity.user_id;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date("2026-12-10T00:00:00Z"));
  });

  afterEach(() => jest.useRealTimers());

  it("restores same-month personal headroom and credits a repeated refund only once", async () => {
    const ctx = database();
    const [wallet] = ctx.tables.get("extra_usage")!;
    await start(ctx);
    await deductPoints.handler(ctx, {
      serviceKey,
      userId,
      amountPoints: identity.amount_points,
      usageSettlementId: identity.usage_settlement_id,
      settlementOperationId: identity.operation_id,
      settlementDebitSequence: 0,
    });
    const [receipt] = ctx.tables.get("usage_settlement_debits")!;
    expect(wallet).toMatchObject({
      balance_points: 80,
      monthly_reset_date: currentMonth,
      monthly_spent_points: 20,
    });
    expect(receipt.debit_month).toBe(currentMonth);

    const partialRefund = {
      serviceKey,
      userId,
      amountPoints: 5,
      debits: [
        {
          operationId: identity.operation_id,
          amountPoints: 5,
          remainingPoints: 15,
        },
      ],
    };
    await refundPoints.handler(ctx, partialRefund);
    await expect(
      refundPoints.handler(ctx, partialRefund),
    ).resolves.toMatchObject({
      success: true,
      noOp: true,
    });
    expect(wallet).toMatchObject({
      balance_points: 85,
      monthly_spent_points: 15,
    });

    await refundPoints.handler(ctx, {
      ...partialRefund,
      amountPoints: 15,
      debits: [
        {
          operationId: identity.operation_id,
          amountPoints: 15,
          remainingPoints: 0,
        },
      ],
    });
    expect(wallet).toMatchObject({
      balance_points: 100,
      monthly_spent_points: 0,
    });
    expect(receipt.refunded_points).toBe(20);
  });

  it("credits a personal debit with no recorded month without reducing any monthly spend", async () => {
    const ctx = database();
    const [wallet] = ctx.tables.get("extra_usage")!;
    Object.assign(wallet, {
      monthly_reset_date: currentMonth,
      monthly_spent_points: 40,
    });
    await ctx.db.insert("usage_settlement_debits", {
      ...identity,
      outcome: "applied",
    });

    await refundPoints.handler(ctx, {
      serviceKey,
      userId,
      amountPoints: 20,
      debits: [
        {
          operationId: identity.operation_id,
          amountPoints: 20,
          remainingPoints: 0,
        },
      ],
    });

    expect(wallet).toMatchObject({
      balance_points: 120,
      monthly_spent_points: 40,
    });
  });

  it("restores team wallet credit for both receipt months and headroom for the current month", async () => {
    const ctx = database();
    const organizationId = "synthetic-team";
    const team = {
      _id: "team-wallet",
      organization_id: organizationId,
      balance_points: 30,
      monthly_reset_date: currentMonth,
      monthly_spent_points: 12,
    };
    const member = {
      _id: "team-member",
      organization_id: organizationId,
      user_id: userId,
      monthly_reset_date: currentMonth,
      monthly_spent_points: 4,
    };
    ctx.tables.set("team_extra_usage", [team]);
    ctx.tables.set("team_member_usage", [member]);
    await ctx.db.insert("usage_settlement_debits", {
      ...identity,
      operation_id: "closed-cycle",
      organization_id: organizationId,
      debit_month: "2026-11",
      outcome: "applied",
    });
    await ctx.db.insert("usage_settlement_debits", {
      ...identity,
      operation_id: "current-cycle",
      organization_id: organizationId,
      debit_month: currentMonth,
      outcome: "applied",
    });

    await refundTeamPoints.handler(ctx, {
      serviceKey,
      userId,
      organizationId,
      amountPoints: 13,
      debits: [
        { operationId: "closed-cycle", amountPoints: 8, remainingPoints: 12 },
        { operationId: "current-cycle", amountPoints: 5, remainingPoints: 15 },
      ],
    });

    expect(team).toMatchObject({ balance_points: 43, monthly_spent_points: 7 });
    expect(member.monthly_spent_points).toBe(0);
  });

  it.each([
    ["a different owner", { user_id: "different-user" }, 20],
    ["a different wallet", { organization_id: "different-org" }, 20],
    ["an unapplied debit", { outcome: "not_applied" }, 20],
    ["an amount beyond the debit", {}, 21],
  ])(
    "rejects a refund referencing %s without changing the wallet",
    async (_, override, amountPoints) => {
      const ctx = database();
      await ctx.db.insert("usage_settlement_debits", {
        ...identity,
        debit_month: currentMonth,
        outcome: "applied",
        ...override,
      });
      await expect(
        refundPoints.handler(ctx, {
          serviceKey,
          userId,
          amountPoints,
          debits: [
            {
              operationId: identity.operation_id,
              amountPoints,
              remainingPoints: 0,
            },
          ],
        }),
      ).rejects.toThrow("Wallet refund does not match an applied debit");
      expect(ctx.tables.get("extra_usage")![0].balance_points).toBe(100);
      expect(
        ctx.tables.get("usage_settlement_debits")![0].refunded_points,
      ).toBeUndefined();
    },
  );
});
