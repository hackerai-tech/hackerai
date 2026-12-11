import { describe, expect, it } from "@jest/globals";
import {
  adjacentChicagoDays,
  autoReloadPaymentMismatch,
  autoReloadShadowTriggerAt,
  chicagoDay,
  chicagoDayStartMs,
  isAutoReloadShadowCandidate,
  qualifyAutoReloadInvoice,
} from "../payment-risk-shadow-rule";

const HOUR = 60 * 60 * 1000;
const intlChicagoDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Synthetic identifiers only.
const PAID_SECONDS = Date.parse("2026-07-10T15:00:00Z") / 1000;
const invoice = (overrides: Record<string, unknown> = {}) =>
  ({
    status: "paid",
    currency: "usd",
    amount_paid: 1_000,
    amount_paid_off_stripe: 0,
    metadata: { type: "extra_usage_auto_reload", userId: "user_synthetic" },
    customer: "cus_synthetic",
    parent: null,
    status_transitions: { paid_at: PAID_SECONDS },
    ...overrides,
  }) as unknown as Parameters<typeof qualifyAutoReloadInvoice>[0];

describe("chicagoDay", () => {
  it("matches the IANA America/Chicago calendar day at every hour across DST changes", () => {
    // Hourly plus the minutes around each 2:00 local transition, 2025-2028.
    const start = Date.parse("2025-01-01T00:00:00Z");
    const end = Date.parse("2028-12-31T00:00:00Z");
    for (let t = start; t < end; t += HOUR) {
      for (const offset of [0, 59 * 60 * 1000 + 59_000]) {
        expect(chicagoDay(t + offset)).toBe(intlChicagoDay.format(t + offset));
      }
    }
  });

  it("starts each day at local midnight, giving 23- and 25-hour DST days", () => {
    for (const [day, hours] of [
      ["2026-03-08", 23],
      ["2026-11-01", 25],
      ["2026-07-10", 24],
      ["2026-12-31", 24],
    ] as const) {
      const start = chicagoDayStartMs(day);
      const next = chicagoDayStartMs(adjacentChicagoDays(day)[1]);
      expect(chicagoDay(start)).toBe(day);
      expect(chicagoDay(start - 1)).toBe(adjacentChicagoDays(day)[0]);
      expect((next - start) / HOUR).toBe(hours);
    }
  });

  it("rejects impossible day keys", () => {
    expect(() => chicagoDayStartMs("2026-02-30")).toThrow();
    expect(() => adjacentChicagoDays("2026-7-1")).toThrow();
  });
});

describe("qualifyAutoReloadInvoice", () => {
  it("qualifies $8 through $15 inclusive with Stripe's paid time and owner", () => {
    for (const cents of [800, 1_500]) {
      expect(qualifyAutoReloadInvoice(invoice({ amount_paid: cents }))).toEqual(
        {
          qualified: true,
          userId: "user_synthetic",
          customerId: "cus_synthetic",
          paidAt: PAID_SECONDS * 1000,
          amountCents: cents,
        },
      );
    }
    for (const cents of [799, 1_501]) {
      expect(qualifyAutoReloadInvoice(invoice({ amount_paid: cents }))).toEqual(
        { qualified: false, reason: "amount_out_of_range" },
      );
    }
  });

  it.each([
    [
      "a team auto-reload",
      { metadata: { type: "team_extra_usage_auto_reload", userId: "user_x" } },
      "not_auto_reload",
    ],
    [
      "a subscription invoice",
      { parent: { subscription_details: { subscription: "sub_x" } } },
      "subscription_invoice",
    ],
    ["an unpaid invoice", { status: "open" }, "not_paid"],
    ["another currency", { currency: "eur" }, "currency"],
    [
      "a payment made off Stripe",
      { amount_paid_off_stripe: 1_000 },
      "paid_off_stripe",
    ],
    [
      "no owner",
      { metadata: { type: "extra_usage_auto_reload" } },
      "missing_owner",
    ],
    [
      "no paid time",
      { status_transitions: { paid_at: null } },
      "missing_paid_at",
    ],
  ])("rejects %s", (_name, overrides, reason) => {
    expect(qualifyAutoReloadInvoice(invoice(overrides))).toEqual({
      qualified: false,
      reason,
    });
  });

  it("prefilters webhook payloads without throwing on malformed input", () => {
    expect(isAutoReloadShadowCandidate(invoice())).toBe(true);
    expect(isAutoReloadShadowCandidate(invoice({ amount_paid: 2_000 }))).toBe(
      false,
    );
    expect(isAutoReloadShadowCandidate(null)).toBe(false);
    expect(isAutoReloadShadowCandidate({ metadata: null })).toBe(false);
  });
});

describe("autoReloadPaymentMismatch", () => {
  const qualified = {
    userId: "user_synthetic",
    customerId: "cus_synthetic",
    paidAt: PAID_SECONDS * 1000,
    amountCents: 1_000,
  };
  const intent = {
    status: "succeeded" as const,
    currency: "usd",
    amount_received: 1_000,
    customer: "cus_synthetic",
  };

  it("accepts only a succeeded payment of the invoice amount by its customer", () => {
    expect(autoReloadPaymentMismatch(intent, qualified)).toBeNull();
    expect(
      autoReloadPaymentMismatch({ ...intent, status: "processing" }, qualified),
    ).toBe("payment_not_succeeded");
    expect(
      autoReloadPaymentMismatch(
        { ...intent, customer: "cus_other" },
        qualified,
      ),
    ).toBe("payment_mismatch");
    expect(
      autoReloadPaymentMismatch({ ...intent, amount_received: 500 }, qualified),
    ).toBe("payment_mismatch");
  });
});

describe("autoReloadShadowTriggerAt", () => {
  it("is the fifth payment in paid order, however they arrived", () => {
    expect(autoReloadShadowTriggerAt([5, 1, 4, 2])).toBeNull();
    expect(autoReloadShadowTriggerAt([60, 10, 50, 20, 40, 30])).toBe(50);
  });
});
