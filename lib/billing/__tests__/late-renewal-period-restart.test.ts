import type Stripe from "stripe";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import {
  isLateRenewalRestartEnabled,
  restartPeriodAfterLateRenewal,
  wasRecentlyRestartedFromInvoice,
} from "../late-renewal-period-restart";

jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));

const DAY = 86_400;
const PERIOD_START = 1_800_000_000;
const PERIOD_END = PERIOD_START + 30 * DAY;
// Recovered 14 days into a 30-day period: 14/30 of 6000 is 2800.
const NOW = PERIOD_START + 14 * DAY;
const SOURCE_KEY = "hackeraiLateRenewalRestartInvoice";

type BalanceTransaction = { amount: number; metadata: Record<string, string> };

function fixture({
  billingMode = "classic",
  previewTotal = 2800,
  startingBalance = 0,
  subscription: subscriptionOverrides = {},
  invoice: invoiceOverrides = {},
  transactions = [],
  now = NOW,
}: {
  billingMode?: string;
  previewTotal?: number;
  startingBalance?: number;
  subscription?: Record<string, unknown>;
  invoice?: Record<string, unknown>;
  transactions?: BalanceTransaction[];
  now?: number;
} = {}) {
  const invoice = {
    id: "in_late",
    customer: "cus_late",
    billing_reason: "subscription_cycle",
    status: "paid",
    total: 6000,
    currency: "usd",
    status_transitions: { paid_at: now - 60 },
    ...invoiceOverrides,
  } as unknown as Stripe.Invoice;
  const subscription = {
    id: "sub_late",
    customer: "cus_late",
    status: "active",
    latest_invoice: "in_late",
    collection_method: "charge_automatically",
    cancel_at_period_end: false,
    cancel_at: null,
    pause_collection: null,
    schedule: null,
    pending_update: null,
    trial_end: null,
    metadata: {},
    billing_mode: { type: billingMode },
    items: {
      has_more: false,
      data: [
        {
          current_period_start: PERIOD_START,
          current_period_end: PERIOD_END,
          price: { recurring: { interval: "month", interval_count: 1 } },
        },
      ],
    },
    ...subscriptionOverrides,
  } as unknown as Stripe.Subscription;

  const calls: string[] = [];
  const ledger = [...transactions];
  const createPreview = jest.fn(async () => {
    calls.push("preview");
    return {
      total: previewTotal,
      currency: "usd",
      starting_balance: startingBalance,
    };
  });
  const listBalanceTransactions = jest.fn(async () => ({ data: ledger }));
  const createBalanceTransaction = jest.fn(
    async (_customer: string, params: BalanceTransaction) => {
      calls.push(params.amount < 0 ? "credit" : "reverse");
      ledger.push({ amount: params.amount, metadata: params.metadata });
      return params;
    },
  );
  const update = jest.fn(async (_id: string, params: object) => {
    calls.push("update");
    return { ...subscription, id: "sub_late", restarted: true, params };
  });
  const stripe = {
    invoices: { createPreview },
    customers: { listBalanceTransactions, createBalanceTransaction },
    subscriptions: { update },
  } as unknown as Stripe;

  return {
    calls,
    createBalanceTransaction,
    update,
    run: () =>
      restartPeriodAfterLateRenewal(stripe, {
        subscription,
        invoice,
        customerId: "cus_late",
        invoicePeriod: { startSeconds: PERIOD_START, endSeconds: PERIOD_END },
        nowSeconds: now,
      }),
  };
}

describe("late renewal period restart", () => {
  it("credits the classic-mode proration before resetting the anchor", async () => {
    const f = fixture();

    const result = await f.run();

    // A reset before the credit would charge the blocked days a second time.
    expect(f.calls).toEqual(["preview", "credit", "update"]);
    expect(f.createBalanceTransaction).toHaveBeenCalledWith(
      "cus_late",
      expect.objectContaining({ amount: -2800, currency: "usd" }),
      { idempotencyKey: "late-renewal-restart:in_late:credit:0" },
    );
    expect(f.update).toHaveBeenCalledWith(
      "sub_late",
      {
        billing_cycle_anchor: "now",
        proration_behavior: "create_prorations",
        metadata: {
          [SOURCE_KEY]: "in_late",
          hackeraiLateRenewalRestartedAt: String(NOW),
        },
      },
      { idempotencyKey: "late-renewal-restart:in_late:update:0" },
    );
    expect(result).toMatchObject({
      kind: "restarted",
      billingMode: "classic",
      creditCents: 2800,
      lateSeconds: 14 * DAY,
    });
  });

  it("credits only the blocked days when flexible mode bills them with the next renewal", async () => {
    // Flexible mode previews the next renewal: blocked days plus a full period.
    const f = fixture({ billingMode: "flexible", previewTotal: 8800 });

    const result = await f.run();

    expect(f.createBalanceTransaction).toHaveBeenCalledWith(
      "cus_late",
      expect.objectContaining({ amount: -2800 }),
      expect.anything(),
    );
    expect(result).toMatchObject({ kind: "restarted", creditCents: 2800 });
  });

  it.each([
    ["not_late", { now: PERIOD_START + 2 * DAY }],
    [
      "stale_delivery",
      { invoice: { status_transitions: { paid_at: NOW - DAY } } },
    ],
    ["invoice_not_current", { subscription: { latest_invoice: "in_newer" } }],
    [
      "cancellation_scheduled",
      { subscription: { cancel_at_period_end: true } },
    ],
    ["subscription_schedule", { subscription: { schedule: "sub_sched_1" } }],
    ["collection_paused", { subscription: { pause_collection: {} } }],
    ["billing_mode_unknown", { billingMode: "other" }],
    [
      "not_monthly",
      {
        subscription: {
          items: {
            has_more: false,
            data: [
              {
                current_period_start: PERIOD_START,
                current_period_end: PERIOD_END,
                price: { recurring: { interval: "year", interval_count: 1 } },
              },
            ],
          },
        },
      },
    ],
  ])("leaves the subscription untouched: %s", async (reason, overrides) => {
    const f = fixture(overrides);

    await expect(f.run()).resolves.toEqual({ kind: "skipped", reason });
    expect(f.calls).toEqual([]);
  });

  it.each([
    [
      "a proration far from the blocked share",
      { previewTotal: 4500 },
      "unexpected_proration",
    ],
    [
      "a proration of the whole price",
      { previewTotal: 6000 },
      "unexpected_proration",
    ],
    [
      "a customer who owes a balance",
      { startingBalance: 500 },
      "customer_owes_balance",
    ],
  ])("writes nothing for %s", async (_name, overrides, reason) => {
    const f = fixture(overrides);

    await expect(f.run()).resolves.toEqual({ kind: "skipped", reason });
    expect(f.calls).toEqual(["preview"]);
  });

  it("reverses the credit when the anchor reset fails", async () => {
    const f = fixture();
    f.update.mockRejectedValueOnce(new Error("stripe unavailable"));

    const result = await f.run();

    expect(f.calls).toEqual(["preview", "credit", "reverse"]);
    expect(f.createBalanceTransaction).toHaveBeenLastCalledWith(
      "cus_late",
      expect.objectContaining({ amount: 2800 }),
      { idempotencyKey: "late-renewal-restart:in_late:reverse:0" },
    );
    expect(result).toEqual({
      kind: "failed",
      reason: "update: stripe unavailable",
      creditOutstanding: false,
    });
  });

  it("reports an outstanding credit when the reversal also fails", async () => {
    const f = fixture();
    f.update.mockRejectedValueOnce(new Error("stripe unavailable"));
    f.createBalanceTransaction
      .mockImplementationOnce(async (_customer, params) => params)
      .mockRejectedValueOnce(new Error("still unavailable"));

    await expect(f.run()).resolves.toMatchObject({
      kind: "failed",
      creditOutstanding: true,
    });
  });

  it("uses fresh idempotency keys after an earlier attempt was reversed", async () => {
    // Reusing the first key would replay its cached response without crediting.
    const metadata = { [SOURCE_KEY]: "in_late" };
    const f = fixture({
      transactions: [
        { amount: -2800, metadata },
        { amount: 2800, metadata },
      ],
    });

    await f.run();

    expect(f.createBalanceTransaction).toHaveBeenCalledWith(
      "cus_late",
      expect.objectContaining({ amount: -2800 }),
      { idempotencyKey: "late-renewal-restart:in_late:credit:2" },
    );
    expect(f.update).toHaveBeenCalledWith("sub_late", expect.anything(), {
      idempotencyKey: "late-renewal-restart:in_late:update:2",
    });
  });

  it("does not credit twice when an earlier credit is still standing", async () => {
    const f = fixture({
      transactions: [
        { amount: -2799, metadata: { [SOURCE_KEY]: "in_late" } },
        { amount: -900, metadata: { [SOURCE_KEY]: "in_other" } },
      ],
    });

    const result = await f.run();

    expect(f.calls).toEqual(["preview", "update"]);
    expect(result).toMatchObject({ kind: "restarted", creditCents: 2799 });
  });

  it("does nothing when this invoice already restarted the period", async () => {
    const f = fixture({
      subscription: { metadata: { [SOURCE_KEY]: "in_late" } },
    });

    await expect(f.run()).resolves.toEqual({ kind: "already_restarted" });
    expect(f.calls).toEqual([]);
  });

  it("recognises the recovered invoice only while Stripe may redeliver it", () => {
    const subscription = {
      metadata: {
        [SOURCE_KEY]: "in_late",
        hackeraiLateRenewalRestartedAt: String(NOW),
      },
    } as unknown as Stripe.Subscription;

    expect(
      wasRecentlyRestartedFromInvoice(subscription, "in_late", NOW + DAY),
    ).toBe(true);
    expect(
      wasRecentlyRestartedFromInvoice(subscription, "in_late", NOW + 4 * DAY),
    ).toBe(false);
    expect(
      wasRecentlyRestartedFromInvoice(subscription, "in_other", NOW + DAY),
    ).toBe(false);
  });

  it.each([
    [true, true],
    [false, false],
    [null, false],
  ])(
    "is enabled only by an explicit flag decision (%s)",
    async (decision, enabled) => {
      jest
        .mocked(getPostHogBooleanFlagDecisionForUser)
        .mockResolvedValue(decision);

      await expect(isLateRenewalRestartEnabled("user_1")).resolves.toBe(
        enabled,
      );
    },
  );
});
