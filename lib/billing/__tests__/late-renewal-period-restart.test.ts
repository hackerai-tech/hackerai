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
const PAID_AT_KEY = "hackeraiLateRenewalRestartPaidAt";

type PendingItem = {
  id: string;
  amount: number;
  metadata: Record<string, string>;
  /** Creation time; older than any delivery still in flight by default. */
  date?: number;
};

/**
 * A fake Stripe whose anchor-reset preview bills the blocked days (plus the
 * next period in flexible mode) and subtracts whatever credit is pending.
 */
function fixture({
  billingMode = "classic",
  prorationCents = 2800,
  startingBalance = 0,
  subscription: subscriptionOverrides = {},
  invoice: invoiceOverrides = {},
  pending = [],
  now = NOW,
}: {
  billingMode?: string;
  prorationCents?: number;
  startingBalance?: number;
  subscription?: Record<string, unknown>;
  invoice?: Record<string, unknown>;
  pending?: PendingItem[];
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
  let live = subscription;
  let items = pending.map((item) => ({ date: now - 3600, ...item }));
  const retrieve = jest.fn(async () => live);
  const createPreview = jest.fn(async () => ({
    total:
      prorationCents +
      (billingMode === "flexible" ? 6000 : 0) +
      items.reduce((total, item) => total + item.amount, 0),
    currency: "usd",
    starting_balance: startingBalance,
  }));
  const list = jest.fn(async () => ({ data: items, has_more: false }));
  const create = jest.fn(
    async (params: { amount: number; metadata: Record<string, string> }) => {
      calls.push("credit");
      items.push({ id: "ii_new", date: now, ...params });
      return params;
    },
  );
  const updateItem = jest.fn(async (id: string, params: { amount: number }) => {
    calls.push("adjust");
    items = items.map((item) =>
      item.id === id ? { ...item, amount: params.amount } : item,
    );
  });
  const del = jest.fn(async (id: string) => {
    calls.push("remove");
    items = items.filter((item) => item.id !== id);
  });
  const update = jest.fn(
    async (_id: string, params: { metadata: Record<string, string> }) => {
      calls.push("reset");
      live = { ...live, metadata: params.metadata } as Stripe.Subscription;
      return live;
    },
  );
  const stripe = {
    invoices: { createPreview },
    invoiceItems: { list, create, update: updateItem, del },
    subscriptions: { retrieve, update },
  } as unknown as Stripe;

  return {
    calls,
    subscription,
    create,
    list,
    retrieve,
    update,
    pendingAmounts: () => items.map((item) => item.amount),
    setLive: (next: Record<string, unknown>) => {
      live = { ...live, ...next } as Stripe.Subscription;
    },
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

const rejection = (statusCode?: number) =>
  Object.assign(new Error("stripe said no"), { statusCode });

describe("late renewal period restart", () => {
  it("credits the classic-mode proration on the subscription before resetting the anchor", async () => {
    const f = fixture();

    const result = await f.run();

    // A reset before the credit would charge the blocked days a second time.
    expect(f.calls).toEqual(["credit", "reset"]);
    expect(f.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "cus_late",
        // Scoped to the subscription so no other invoice can consume it.
        subscription: "sub_late",
        amount: -2800,
        currency: "usd",
        metadata: { [SOURCE_KEY]: "in_late" },
      }),
      { idempotencyKey: "late-renewal-restart:in_late:credit" },
    );
    expect(f.update).toHaveBeenCalledWith(
      "sub_late",
      {
        billing_cycle_anchor: "now",
        proration_behavior: "create_prorations",
        metadata: { [SOURCE_KEY]: "in_late", [PAID_AT_KEY]: String(NOW - 60) },
      },
      { idempotencyKey: "late-renewal-restart:in_late:update" },
    );
    expect(result).toMatchObject({
      kind: "restarted",
      billingMode: "classic",
      creditCents: 2800,
      lateSeconds: 14 * DAY,
    });
  });

  it("credits only the blocked days when flexible mode bills them with the next renewal", async () => {
    const f = fixture({ billingMode: "flexible" });

    const result = await f.run();

    expect(f.pendingAmounts()).toEqual([-2800]);
    expect(result).toMatchObject({ kind: "restarted", creditCents: 2800 });
  });

  it("measures lateness when Stripe collected the payment, not when the webhook ran", async () => {
    // Paid 71 hours in, delivered at 74 hours: still an ordinary retry delay.
    const now = PERIOD_START + 74 * 3600;
    const f = fixture({
      now,
      invoice: { status_transitions: { paid_at: PERIOD_START + 71 * 3600 } },
    });

    await expect(f.run()).resolves.toEqual({
      kind: "skipped",
      reason: "not_late",
    });
    // On-time renewals are the common case and cost no Stripe calls.
    expect(f.retrieve).not.toHaveBeenCalled();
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
    ["automatic_tax", { subscription: { automatic_tax: { enabled: true } } }],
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
      { prorationCents: 4500 },
      "unexpected_proration",
    ],
    [
      "a proration of the whole price",
      { prorationCents: 6000 },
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
    expect(f.calls).toEqual([]);
  });

  it("uses the live subscription, so a concurrent delivery's restart is not repeated", async () => {
    const f = fixture();
    f.setLive({ metadata: { [SOURCE_KEY]: "in_late" } });

    const result = await f.run();

    expect(result).toMatchObject({ kind: "already_restarted" });
    expect(f.calls).toEqual([]);
  });

  it("reuses a credit left by an earlier attempt and corrects its amount", async () => {
    const f = fixture({
      pending: [
        { id: "ii_old", amount: -2799, metadata: { [SOURCE_KEY]: "in_late" } },
        { id: "ii_dup", amount: -2799, metadata: { [SOURCE_KEY]: "in_late" } },
      ],
    });

    const result = await f.run();

    // Two retries must not leave the customer credited twice.
    expect(f.calls).toEqual(["remove", "adjust", "reset"]);
    expect(f.pendingAmounts()).toEqual([-2800]);
    expect(result).toMatchObject({ kind: "restarted", creditCents: 2800 });
  });

  it("removes a credit left by an earlier attempt once the renewal no longer qualifies", async () => {
    // Otherwise the next renewal would be discounted without a restart.
    const f = fixture({
      subscription: { cancel_at_period_end: true },
      pending: [
        { id: "ii_old", amount: -2800, metadata: { [SOURCE_KEY]: "in_late" } },
        {
          id: "ii_other",
          amount: -900,
          metadata: { [SOURCE_KEY]: "in_other" },
        },
      ],
    });

    await expect(f.run()).resolves.toEqual({
      kind: "skipped",
      reason: "cancellation_scheduled",
    });
    expect(f.pendingAmounts()).toEqual([-900]);
  });

  it("leaves a fresh credit to the delivery that may still reset the anchor", async () => {
    // A concurrent delivery wrote it seconds ago and has not marked the
    // subscription yet; deleting it would let that reset bill the blocked days.
    const f = fixture({
      subscription: { cancel_at_period_end: true },
      pending: [
        {
          id: "ii_fresh",
          amount: -2800,
          date: NOW - 5,
          metadata: { [SOURCE_KEY]: "in_late" },
        },
      ],
    });

    const result = await f.run();

    expect(f.pendingAmounts()).toEqual([-2800]);
    expect(result).toMatchObject({
      kind: "failed",
      creditOutstanding: true,
      retry: true,
    });
  });

  it("does not waive an unrelated pending charge along with the blocked days", async () => {
    const f = fixture({
      pending: [{ id: "ii_usage", amount: 25, metadata: {} }],
    });

    await expect(f.run()).resolves.toEqual({
      kind: "skipped",
      reason: "other_pending_items",
    });
    expect(f.calls).toEqual([]);
  });

  it("does not ask for redelivery when Stripe refuses the credit outright", async () => {
    // A key without the permission would otherwise fail every redelivery.
    const f = fixture();
    f.list.mockRejectedValue(rejection(403));

    const result = await f.run();

    expect(result).toMatchObject({ kind: "failed", retry: false });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("keeps the credit of a concurrent delivery whose reset landed mid-attempt", async () => {
    // After that reset a second one would bill nothing, which reads as a skip;
    // deleting the credit here would bill the blocked days at the next renewal.
    const f = fixture({
      billingMode: "flexible",
      prorationCents: 0,
      pending: [
        { id: "ii_a", amount: -2800, metadata: { [SOURCE_KEY]: "in_late" } },
      ],
    });
    f.setLive({ metadata: { [SOURCE_KEY]: "in_late" } });
    f.retrieve.mockResolvedValueOnce(f.subscription);

    const result = await f.run();

    expect(result).toMatchObject({ kind: "already_restarted" });
    expect(f.pendingAmounts()).toEqual([-2800]);
  });

  it("does not reset the anchor when the credit is not in the preview", async () => {
    // A replayed create response for an item that no longer exists.
    const f = fixture();
    f.create.mockImplementationOnce(async (params) => params);

    await expect(f.run()).resolves.toEqual({
      kind: "skipped",
      reason: "credit_not_applied",
    });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("removes the credit when Stripe definitively rejects the anchor reset", async () => {
    const f = fixture();
    f.update.mockRejectedValueOnce(rejection(400));

    const result = await f.run();

    expect(f.calls).toEqual(["credit", "remove"]);
    expect(f.pendingAmounts()).toEqual([]);
    expect(result).toMatchObject({
      kind: "failed",
      creditOutstanding: false,
      retry: false,
    });
  });

  it.each([
    ["a lost connection", undefined],
    ["a rate limit", 429],
    ["a conflicting request", 409],
  ])(
    "keeps the credit and asks for a retry after %s on the reset",
    async (_name, statusCode) => {
      // Removing the credit after a reset that did commit would bill the days.
      const f = fixture();
      f.update.mockRejectedValueOnce(rejection(statusCode));

      const result = await f.run();

      expect(f.pendingAmounts()).toEqual([-2800]);
      expect(result).toMatchObject({
        kind: "failed",
        creditOutstanding: true,
        retry: true,
      });
    },
  );

  it("treats a reset whose response was lost as restarted", async () => {
    const f = fixture();
    f.update.mockImplementationOnce(async () => {
      f.setLive({ metadata: { [SOURCE_KEY]: "in_late" } });
      throw rejection();
    });

    const result = await f.run();

    expect(f.pendingAmounts()).toEqual([-2800]);
    expect(result).toMatchObject({ kind: "restarted", creditCents: 2800 });
  });

  it("recognises the recovered invoice only while Stripe may redeliver it", () => {
    const subscription = {
      metadata: { [SOURCE_KEY]: "in_late", [PAID_AT_KEY]: String(NOW) },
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
