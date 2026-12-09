import { describe, expect, it, jest } from "@jest/globals";
import type Stripe from "stripe";
import {
  canRetireRenewalOnRequestedCancellation,
  hasRecentCanceledRenewalAtRisk,
  recoverCanceledRenewalsForCheckout,
  voidUnpaidCanceledRenewalInvoice,
} from "../canceled-renewal-invoice";

const endedAt = 1_790_236_981;
const subscription = {
  id: "sub_old",
  status: "canceled",
  ended_at: endedAt,
  customer: "cus_123",
  latest_invoice: "in_old",
  cancellation_details: { reason: "cancellation_requested" },
} as Stripe.Subscription;

const automaticSubscription = {
  ...subscription,
  cancellation_details: { reason: "payment_failed" },
  items: {
    has_more: false,
    data: [
      {
        id: "si_old",
        quantity: 1,
        price: {
          id: "price_pro_plus",
          lookup_key: "pro-plus-monthly-plan",
          recurring: { usage_type: "licensed" },
        },
      },
    ],
  },
} as Stripe.Subscription;

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "in_old",
    customer: "cus_123",
    parent: { subscription_details: { subscription: "sub_old" } },
    billing_reason: "subscription_cycle",
    collection_method: "charge_automatically",
    status: "open",
    amount_remaining: 6000,
    amount_paid: 0,
    lines: {
      has_more: false,
      data: [
        {
          quantity: 1,
          pricing: { price_details: { price: "price_pro_plus" } },
          parent: {
            type: "subscription_item_details",
            subscription_item_details: {
              subscription: "sub_old",
              subscription_item: "si_old",
              proration: false,
            },
          },
        },
      ],
    },
    ...overrides,
  } as unknown as Stripe.Invoice;
}

function stripeMock(currentInvoice: Stripe.Invoice) {
  const voidInvoice = jest.fn().mockResolvedValue({ status: "void" } as never);
  const retrieveInvoice = jest.fn().mockResolvedValue(currentInvoice as never);
  const listInvoicePayments = jest
    .fn()
    .mockResolvedValue({ data: [] } as never);
  const retrieveIntent = jest.fn();
  const retrieveCharge = jest.fn();
  const listRefunds = jest.fn();
  return {
    stripe: {
      invoices: {
        retrieve: retrieveInvoice,
        voidInvoice,
      },
      subscriptions: {
        list: jest.fn().mockResolvedValue({ data: [subscription] } as never),
        retrieve: jest.fn().mockResolvedValue(automaticSubscription as never),
      },
      invoicePayments: { list: listInvoicePayments },
      paymentIntents: { retrieve: retrieveIntent },
      charges: { retrieve: retrieveCharge },
      refunds: { list: listRefunds },
    } as unknown as Stripe,
    voidInvoice,
    retrieveInvoice,
    listInvoicePayments,
    retrieveIntent,
    retrieveCharge,
    listRefunds,
  };
}

describe("canceled renewal invoice", () => {
  it("keeps retries blocked until an already-void renewal's payment intent is canceled", async () => {
    const { stripe, voidInvoice, listInvoicePayments, retrieveIntent } =
      stripeMock(
        invoice({
          status: "void",
          status_transitions: { voided_at: endedAt + 1 },
        }),
      );
    jest.mocked(stripe.subscriptions.list).mockResolvedValue({
      data: [automaticSubscription],
      has_more: false,
    } as never);
    listInvoicePayments.mockResolvedValue({
      has_more: false,
      data: [
        {
          invoice: "in_old",
          status: "canceled",
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
    } as never);
    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "requires_action",
    } as never);
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).rejects.toThrow("authentication is unverified");
    expect(voidInvoice).not.toHaveBeenCalled();
    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "canceled",
    } as never);
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(true);
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it("keeps an already-void renewal blocked when invoice payments are incomplete or open", async () => {
    const { stripe, listInvoicePayments } = stripeMock(
      invoice({
        status: "void",
        status_transitions: { voided_at: endedAt + 1 },
      }),
    );
    for (const paymentList of [
      { has_more: true, data: [] },
      { has_more: false, data: [{ status: "open" }] },
    ]) {
      listInvoicePayments.mockResolvedValue(paymentList as never);
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
      ).rejects.toThrow("still has a payment");
    }
  });

  it("retires a default authentication attempt after automatic cancellation", async () => {
    const {
      stripe,
      voidInvoice,
      retrieveInvoice,
      listInvoicePayments,
      retrieveIntent,
    } = stripeMock(invoice({ currency: "usd" }));
    listInvoicePayments
      .mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            invoice: "in_old",
            is_default: true,
            status: "open",
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
      } as never)
      .mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            invoice: "in_old",
            status: "canceled",
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
      } as never);
    retrieveIntent
      .mockResolvedValueOnce({
        id: "pi_old",
        status: "requires_action",
        customer: "cus_123",
        currency: "usd",
        amount_received: 0,
        amount_capturable: 0,
      } as never)
      .mockResolvedValueOnce({ id: "pi_old", status: "canceled" } as never);
    retrieveInvoice
      .mockResolvedValueOnce(invoice({ currency: "usd" }) as never)
      .mockResolvedValueOnce(
        invoice({
          status: "void",
          status_transitions: { voided_at: endedAt + 1 },
        }) as never,
      );
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).resolves.toBe("voided");
    expect(voidInvoice).toHaveBeenCalledWith("in_old");
  });

  it.each([
    { is_default: false },
    { invoice: "in_other" },
    { customer: "cus_other" },
    { amount_received: 1000 },
    { amount_capturable: 1000 },
    { currency: "eur" },
  ])(
    "does not retire an external, mismatched or funded authentication attempt: %j",
    async (override) => {
      const { stripe, voidInvoice, listInvoicePayments, retrieveIntent } =
        stripeMock(invoice({ currency: "usd" }));
      listInvoicePayments.mockResolvedValue({
        has_more: false,
        data: [
          {
            invoice: "in_old",
            is_default: true,
            status: "open",
            ...override,
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
      } as never);
      retrieveIntent.mockResolvedValue({
        id: "pi_old",
        status: "requires_action",
        customer: "cus_123",
        currency: "usd",
        amount_received: 0,
        amount_capturable: 0,
        ...override,
      } as never);
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
      ).resolves.toBe("not_applicable");
      expect(voidInvoice).not.toHaveBeenCalled();
    },
  );

  it("fails closed if Stripe did not cancel authentication after voiding", async () => {
    const { stripe, retrieveInvoice, listInvoicePayments, retrieveIntent } =
      stripeMock(invoice({ currency: "usd" }));
    listInvoicePayments
      .mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            invoice: "in_old",
            is_default: true,
            status: "open",
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
      } as never)
      .mockResolvedValueOnce({ has_more: false, data: [] } as never);
    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "requires_action",
      customer: "cus_123",
      currency: "usd",
      amount_received: 0,
      amount_capturable: 0,
    } as never);
    retrieveInvoice
      .mockResolvedValueOnce(invoice({ currency: "usd" }) as never)
      .mockResolvedValueOnce(
        invoice({
          status: "void",
          status_transitions: { voided_at: endedAt + 1 },
        }) as never,
      );
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).rejects.toThrow("authentication is unverified");
  });

  it("recovers an existing canceled renewal and rechecks the checkout guard", async () => {
    const { stripe, retrieveInvoice, voidInvoice } = stripeMock(invoice());
    jest.mocked(stripe.subscriptions.list).mockResolvedValue({
      data: [automaticSubscription],
      has_more: false,
    } as never);
    retrieveInvoice.mockResolvedValueOnce(invoice() as never).mockResolvedValue(
      invoice({
        status: "void",
        status_transitions: { voided_at: endedAt + 1 },
      }) as never,
    );
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(true);
    expect(voidInvoice).toHaveBeenCalledWith("in_old");
    // Repeated clicks only recheck the terminal state, never collect or void again.
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(true);
    expect(voidInvoice).toHaveBeenCalledTimes(1);
  });

  it("keeps checkout blocked if payment wins the recovery race", async () => {
    const { stripe, retrieveInvoice, voidInvoice } = stripeMock(invoice());
    jest.mocked(stripe.subscriptions.list).mockResolvedValue({
      data: [automaticSubscription],
      has_more: false,
    } as never);
    voidInvoice.mockRejectedValue(new Error("already paid") as never);
    retrieveInvoice.mockResolvedValueOnce(invoice() as never).mockResolvedValue(
      invoice({
        status: "paid",
        status_transitions: { paid_at: endedAt + 60 },
      }) as never,
    );
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(false);
  });

  it.each(["active", "past_due", "unpaid", "incomplete", "paused"])(
    "does not recover canceled invoices alongside a %s subscription",
    async (status) => {
      const { stripe, voidInvoice } = stripeMock(invoice());
      jest.mocked(stripe.subscriptions.list).mockResolvedValue({
        data: [
          automaticSubscription,
          { ...automaticSubscription, id: "sub_current", status },
        ],
        has_more: false,
      } as never);
      await expect(
        recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
      ).resolves.toBe(false);
      expect(voidInvoice).not.toHaveBeenCalled();
    },
  );

  it("refuses partial discovery and mismatched customer history before writing", async () => {
    const { stripe, voidInvoice } = stripeMock(invoice());
    jest.mocked(stripe.subscriptions.list).mockResolvedValue({
      data: [automaticSubscription],
      has_more: true,
    } as never);
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(false);
    expect(voidInvoice).not.toHaveBeenCalled();
    jest.mocked(stripe.subscriptions.list).mockResolvedValue({
      data: [{ ...automaticSubscription, customer: "cus_other" }],
      has_more: false,
    } as never);
    await expect(
      recoverCanceledRenewalsForCheckout(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(false);
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  const requestedSubscription = {
    ...automaticSubscription,
    cancellation_details: { reason: "cancellation_requested" },
  } as Stripe.Subscription;

  it("voids a safely unpaid requested cancellation delivered by webhook", async () => {
    const { stripe, voidInvoice } = stripeMock(invoice());
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, requestedSubscription, {
        requireIndividualPlan: true,
      }),
    ).resolves.toBe("voided");
    expect(voidInvoice).toHaveBeenCalledWith("in_old");
  });

  it.each([
    { status: "uncollectible" },
    { amount_paid: 1000 },
    { starting_balance: 1000 },
    { metadata: { hackeraiLatePaymentResolution: "replacement_month" } },
    { post_payment_credit_notes_amount: 1000 },
  ])(
    "preserves requested-cancellation debt or adjustments: %j",
    async (override) => {
      const { stripe, voidInvoice } = stripeMock(invoice(override));
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, requestedSubscription, {
          requireIndividualPlan: true,
        }),
      ).resolves.toBe("not_applicable");
      expect(voidInvoice).not.toHaveBeenCalled();
    },
  );

  it("does not broaden webhook cleanup to unrecognized requested plans", async () => {
    const { stripe, voidInvoice, retrieveInvoice } = stripeMock(invoice());
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, subscription, {
        requireIndividualPlan: true,
      }),
    ).resolves.toBe("not_applicable");
    expect(retrieveInvoice).not.toHaveBeenCalled();
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it("preserves a requested-cancellation renewal with a processing payment", async () => {
    const { stripe, voidInvoice, listInvoicePayments, retrieveIntent } =
      stripeMock(invoice());
    listInvoicePayments.mockResolvedValue({
      data: [
        {
          status: "open",
          is_default: true,
          invoice: "in_old",
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
      has_more: false,
    } as never);
    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "processing",
      customer: "cus_123",
      amount_received: 0,
      amount_capturable: 0,
    } as never);
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, requestedSubscription, {
        requireIndividualPlan: true,
      }),
    ).resolves.toBe("not_applicable");
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it("verifies a requested cancellation's renewal that an earlier attempt already voided", async () => {
    const { stripe, voidInvoice, listInvoicePayments, retrieveIntent } =
      stripeMock(
        invoice({
          status: "void",
          status_transitions: { voided_at: endedAt + 1 },
        }),
      );
    listInvoicePayments.mockResolvedValue({
      has_more: false,
      data: [
        {
          invoice: "in_old",
          status: "canceled",
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
    } as never);
    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "requires_action",
    } as never);
    // The webhook retry must not acknowledge an unverified retirement.
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, requestedSubscription, {
        requireIndividualPlan: true,
      }),
    ).rejects.toThrow("authentication is unverified");

    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "canceled",
    } as never);
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, requestedSubscription, {
        requireIndividualPlan: true,
      }),
    ).resolves.toBe("voided");
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it("retires a default authentication attempt after a requested cancellation", async () => {
    const {
      stripe,
      voidInvoice,
      retrieveInvoice,
      listInvoicePayments,
      retrieveIntent,
    } = stripeMock(invoice({ currency: "usd" }));
    listInvoicePayments
      .mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            invoice: "in_old",
            is_default: true,
            status: "open",
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
      } as never)
      .mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            invoice: "in_old",
            status: "canceled",
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
      } as never);
    retrieveIntent
      .mockResolvedValueOnce({
        id: "pi_old",
        status: "requires_action",
        customer: "cus_123",
        currency: "usd",
        amount_received: 0,
        amount_capturable: 0,
      } as never)
      .mockResolvedValueOnce({ id: "pi_old", status: "canceled" } as never);
    retrieveInvoice
      .mockResolvedValueOnce(invoice({ currency: "usd" }) as never)
      .mockResolvedValueOnce(
        invoice({
          status: "void",
          status_transitions: { voided_at: endedAt + 1 },
        }) as never,
      );
    // Same call `cancelSubscriptionAction` makes after an immediate cancel.
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, subscription),
    ).resolves.toBe("voided");
    expect(voidInvoice).toHaveBeenCalledWith("in_old");
  });

  it("does not void a renewal that also contains a separate invoice item", async () => {
    const mixedInvoice = invoice({
      lines: {
        has_more: false,
        data: [{ parent: { type: "invoice_item_details" } }],
      },
    });
    const { stripe, voidInvoice } = stripeMock(mixedInvoice);

    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, subscription),
    ).resolves.toBe("not_applicable");
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it.each(["open", "uncollectible"])(
    "voids an unpaid %s renewal after automatic cancellation and allows checkout",
    async (status) => {
      const { stripe, voidInvoice, retrieveInvoice } = stripeMock(
        invoice({ status }),
      );
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
      ).resolves.toBe("voided");
      expect(voidInvoice).toHaveBeenCalledWith("in_old");

      retrieveInvoice.mockResolvedValue(
        invoice({
          status: "void",
          status_transitions: { voided_at: endedAt + 1 },
        }) as never,
      );
      await expect(
        hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
      ).resolves.toBe(false);
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
      ).resolves.toBe("voided");
      expect(voidInvoice).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { amount_paid: 1000 },
    { starting_balance: 1000 },
    { metadata: { hackeraiLatePaymentResolution: "reviewed" } },
    { pre_payment_credit_notes_amount: 1000 },
    { post_payment_credit_notes_amount: 1000 },
    { customer: "cus_other" },
    { billing_reason: "subscription_update" },
    { collection_method: "send_invoice" },
    { lines: { has_more: true, data: [] } },
    {
      lines: {
        has_more: false,
        data: [{ parent: { type: "invoice_item_details" } }],
      },
    },
    {
      lines: {
        has_more: false,
        data: [
          {
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                subscription: "sub_old",
                proration: true,
              },
            },
          },
        ],
      },
    },
  ])("preserves an ambiguous or adjusted invoice: %j", async (overrides) => {
    const { stripe, voidInvoice } = stripeMock(invoice(overrides));
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).resolves.toBe("not_applicable");
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it.each([
    "processing",
    "requires_action",
    "requires_confirmation",
    "succeeded",
  ])("does not void an invoice with a %s payment", async (status) => {
    const { stripe, voidInvoice, listInvoicePayments, retrieveIntent } =
      stripeMock(invoice());
    listInvoicePayments.mockResolvedValue({
      data: [
        {
          status: "open",
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
      has_more: false,
    } as never);
    retrieveIntent.mockResolvedValue({ status } as never);
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).resolves.toBe("not_applicable");
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it("voids a failed payment awaiting a new payment method", async () => {
    const { stripe, voidInvoice, listInvoicePayments, retrieveIntent } =
      stripeMock(invoice());
    listInvoicePayments.mockResolvedValue({
      data: [
        {
          status: "open",
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
      has_more: false,
    } as never);
    retrieveIntent.mockResolvedValue({
      status: "requires_payment_method",
    } as never);
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).resolves.toBe("voided");
    expect(voidInvoice).toHaveBeenCalledTimes(1);
  });

  it.each(["team-monthly-plan", "unknown-plan"])(
    "preserves %s renewals",
    async (lookupKey) => {
      const { stripe, voidInvoice } = stripeMock(invoice());
      const other = {
        ...automaticSubscription,
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: "price_other",
                lookup_key: lookupKey,
                recurring: { usage_type: "licensed" },
              },
            },
          ],
        },
      } as Stripe.Subscription;
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, other),
      ).resolves.toBe("not_applicable");
      expect(voidInvoice).not.toHaveBeenCalled();
    },
  );

  it("preserves metered subscriptions", async () => {
    const { stripe, voidInvoice } = stripeMock(invoice());
    const other = {
      ...automaticSubscription,
      items: {
        data: [
          {
            ...automaticSubscription.items.data[0],
            price: {
              ...automaticSubscription.items.data[0].price,
              recurring: { usage_type: "metered" },
            },
          },
        ],
      },
    } as Stripe.Subscription;
    await expect(voidUnpaidCanceledRenewalInvoice(stripe, other)).resolves.toBe(
      "not_applicable",
    );
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it.each([
    { quantity: 2 },
    { quantity: null },
    {
      parent: {
        type: "subscription_item_details",
        subscription_item_details: {
          subscription: "sub_old",
          subscription_item: "si_other",
          proration: false,
        },
      },
    },
    { pricing: { price_details: { price: "price_other" } } },
  ])(
    "preserves a historical renewal that does not match the current item: %j",
    async (lineOverrides) => {
      const currentInvoice = invoice();
      const { stripe, voidInvoice } = stripeMock(
        invoice({
          lines: {
            has_more: false,
            data: [{ ...currentInvoice.lines.data[0], ...lineOverrides }],
          },
        }),
      );
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
      ).resolves.toBe("not_applicable");
      expect(voidInvoice).not.toHaveBeenCalled();
    },
  );

  it("preserves a renewal with multiple matching lines", async () => {
    const currentInvoice = invoice();
    const { stripe, voidInvoice } = stripeMock(
      invoice({
        lines: {
          has_more: false,
          data: [currentInvoice.lines.data[0], currentInvoice.lines.data[0]],
        },
      }),
    );
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).resolves.toBe("not_applicable");
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it("rejects a resolved response that did not void the renewal", async () => {
    const { stripe, voidInvoice } = stripeMock(invoice());
    voidInvoice.mockResolvedValue({ status: "open" } as never);
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).rejects.toThrow("Canceled renewal in_old was not voided");
  });

  it.each(["paid", "void"])(
    "accepts a concurrent %s transition",
    async (status) => {
      const { stripe, voidInvoice, retrieveInvoice } = stripeMock(invoice());
      voidInvoice.mockRejectedValue(
        new Error("Invoice state changed") as never,
      );
      retrieveInvoice
        .mockResolvedValueOnce(invoice() as never)
        .mockResolvedValueOnce(invoice({ status }) as never);
      await expect(
        voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
      ).resolves.toBe(status === "paid" ? "paid" : "voided");
    },
  );

  it("propagates operational errors so webhook delivery can retry", async () => {
    const { stripe, voidInvoice } = stripeMock(invoice());
    voidInvoice.mockRejectedValue(
      new Error("Invoice write permission missing") as never,
    );
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, automaticSubscription),
    ).rejects.toThrow("Invoice write permission missing");
  });

  it("blocks checkout while a recent canceled renewal remains open", async () => {
    const { stripe } = stripeMock(invoice());

    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(true);
  });

  it("preserves written-off renewals on manual cancellation and keeps checkout blocked", async () => {
    const { stripe, voidInvoice } = stripeMock(
      invoice({ status: "uncollectible" }),
    );
    await expect(
      voidUnpaidCanceledRenewalInvoice(stripe, subscription),
    ).resolves.toBe("not_applicable");
    expect(voidInvoice).not.toHaveBeenCalled();
    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(true);
  });

  it("keeps a collectible invoice blocked even with a support note", async () => {
    for (const status of ["open", "uncollectible"]) {
      const { stripe } = stripeMock(
        invoice({
          status,
          metadata: { hackeraiLatePaymentResolution: "reviewed" },
        }),
      );
      await expect(
        hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
      ).resolves.toBe(true);
    }
  });

  it("keeps checkout blocked until a voided renewal's authentication is canceled", async () => {
    const { stripe, listInvoicePayments, retrieveIntent } = stripeMock(
      invoice({
        status: "void",
        status_transitions: { voided_at: endedAt + 1 },
      }),
    );
    listInvoicePayments.mockResolvedValue({
      has_more: false,
      data: [
        {
          invoice: "in_old",
          status: "canceled",
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
    } as never);
    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "requires_action",
    } as never);
    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(true);

    retrieveIntent.mockResolvedValue({
      id: "pi_old",
      status: "canceled",
    } as never);
    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(false);
  });

  it("does not block checkout after the renewal has been voided", async () => {
    const { stripe } = stripeMock(invoice({ status: "void" }));

    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 120),
    ).resolves.toBe(false);
  });

  it.each([0, -791])(
    "allows checkout after a finalized renewal totaling %i collected no payment",
    async (total) => {
      const { stripe } = stripeMock(
        invoice({
          status: "paid",
          total,
          amount_due: 0,
          amount_paid: 0,
          amount_remaining: 0,
          status_transitions: { paid_at: endedAt + 120 },
        }),
      );

      await expect(
        hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 180),
      ).resolves.toBe(false);
    },
  );

  it("keeps a positive renewal paid with customer credit under review", async () => {
    const { stripe } = stripeMock(
      invoice({
        status: "paid",
        total: 6000,
        amount_due: 0,
        amount_paid: 0,
        amount_remaining: 0,
        starting_balance: -6000,
        status_transitions: { paid_at: endedAt + 120 },
      }),
    );

    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 180),
    ).resolves.toBe(true);
  });

  it("allows checkout after support marked a paid renewal resolved", async () => {
    const { stripe, listInvoicePayments } = stripeMock(
      invoice({
        status: "paid",
        status_transitions: { paid_at: endedAt + 120 },
        metadata: { hackeraiLatePaymentResolution: "replacement_month" },
      }),
    );

    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 180),
    ).resolves.toBe(false);
    expect(listInvoicePayments).not.toHaveBeenCalled();
  });

  it("allows checkout only after the entire paid renewal charge is refunded", async () => {
    const paidInvoice = invoice({
      status: "paid",
      amount_paid: 6000,
      amount_remaining: 0,
      currency: "usd",
      status_transitions: { paid_at: endedAt + 120 },
    });
    const {
      stripe,
      listInvoicePayments,
      retrieveIntent,
      retrieveCharge,
      listRefunds,
    } = stripeMock(paidInvoice);
    listInvoicePayments.mockResolvedValue({
      data: [
        {
          invoice: "in_old",
          amount_paid: 6000,
          payment: { type: "payment_intent", payment_intent: "pi_old" },
        },
      ],
    } as never);
    retrieveIntent.mockResolvedValue({
      status: "succeeded",
      latest_charge: "ch_old",
    } as never);
    retrieveCharge.mockResolvedValue({
      amount: 6000,
      amount_refunded: 6000,
      currency: "usd",
      customer: "cus_123",
    } as never);
    listRefunds.mockResolvedValue({
      data: [{ status: "succeeded", amount: 6000 }],
    } as never);

    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 180),
    ).resolves.toBe(false);

    listRefunds.mockResolvedValue({
      data: [{ status: "pending", amount: 6000 }],
    } as never);
    await expect(
      hasRecentCanceledRenewalAtRisk(stripe, "cus_123", endedAt + 180),
    ).resolves.toBe(true);
  });

  describe("before a requested cancellation of a failed renewal", () => {
    const pastDue = {
      ...subscription,
      status: "past_due",
      ended_at: null,
      cancellation_details: null,
    } as unknown as Stripe.Subscription;

    function openPayment(
      intentStatus: string,
      intentOverrides: Record<string, unknown> = {},
    ) {
      const mock = stripeMock(invoice({ currency: "usd" }));
      mock.listInvoicePayments.mockResolvedValue({
        data: [
          {
            status: "open",
            is_default: true,
            invoice: "in_old",
            payment: { type: "payment_intent", payment_intent: "pi_old" },
          },
        ],
        has_more: false,
      } as never);
      mock.retrieveIntent.mockResolvedValue({
        id: "pi_old",
        status: intentStatus,
        customer: "cus_123",
        currency: "usd",
        amount_received: 0,
        amount_capturable: 0,
        ...intentOverrides,
      } as never);
      return mock;
    }

    it("allows a declined renewal that cancellation will void", async () => {
      const { stripe, voidInvoice } = openPayment("requires_payment_method");
      await expect(
        canRetireRenewalOnRequestedCancellation(stripe, pastDue),
      ).resolves.toBe(true);
      // Read-only: nothing is voided before the customer's plan is canceled.
      expect(voidInvoice).not.toHaveBeenCalled();
    });

    it("allows a renewal awaiting bank authentication that cancellation will void", async () => {
      const { stripe, voidInvoice } = openPayment("requires_action");
      await expect(
        canRetireRenewalOnRequestedCancellation(stripe, pastDue),
      ).resolves.toBe(true);
      expect(voidInvoice).not.toHaveBeenCalled();
    });

    it.each([
      ["processing", {}],
      ["requires_action", { customer: "cus_other" }],
      ["requires_action", { amount_received: 1000 }],
    ] as const)(
      "refuses a renewal payment that is %s %j",
      async (intentStatus, intentOverrides) => {
        const { stripe, voidInvoice } = openPayment(
          intentStatus,
          intentOverrides,
        );
        await expect(
          canRetireRenewalOnRequestedCancellation(stripe, pastDue),
        ).resolves.toBe(false);
        expect(voidInvoice).not.toHaveBeenCalled();
      },
    );

    it.each([
      { status: "uncollectible" },
      { amount_paid: 1000 },
      { post_payment_credit_notes_amount: 1000 },
      { billing_reason: "subscription_update" },
    ])("refuses a renewal cleanup would leave open: %j", async (override) => {
      const { stripe } = stripeMock(invoice(override));
      await expect(
        canRetireRenewalOnRequestedCancellation(stripe, pastDue),
      ).resolves.toBe(false);
    });

    it("never inspects a subscription whose renewal did not fail", async () => {
      const { stripe, retrieveInvoice } = stripeMock(invoice());
      await expect(
        canRetireRenewalOnRequestedCancellation(stripe, {
          ...pastDue,
          status: "active",
        } as Stripe.Subscription),
      ).resolves.toBe(false);
      expect(retrieveInvoice).not.toHaveBeenCalled();
    });
  });
});
