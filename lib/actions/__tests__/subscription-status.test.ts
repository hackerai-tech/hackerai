import { describe, expect, it, jest, beforeEach } from "@jest/globals";

const mockListSubscriptions = jest.fn();
const mockRetrievePrice = jest.fn();
const mockListCustomers = jest.fn();
jest.mock("@/lib/suspensions", () => ({
  hasActiveSuspensionForUser: async () => false,
}));
const mockRetrievePaymentIntent = jest.fn();
const mockGetBillingStatusContext = jest.fn();
const mockPostHogError = jest.fn();
const mockCanceledRenewalAtRisk = jest.fn();
const mockListInvoices = jest.fn();
const mockListInvoicePayments = jest.fn();
jest.mock("@/lib/billing/canceled-renewal-invoice", () => ({
  hasRecentCanceledRenewalAtRisk: mockCanceledRenewalAtRisk,
}));

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    subscriptions: {
      list: mockListSubscriptions,
    },
    customers: { list: mockListCustomers },
    prices: { retrieve: mockRetrievePrice },
    paymentIntents: { retrieve: mockRetrievePaymentIntent },
    invoices: { list: mockListInvoices },
    invoicePayments: { list: mockListInvoicePayments },
  },
}));

const mockEvaluateRenewalSwitch = jest.fn();
jest.mock("@/lib/billing/renewal-switch.server", () => ({
  evaluateRenewalSwitch: mockEvaluateRenewalSwitch,
}));

jest.mock("@/lib/actions/billing-context", () => ({
  getBillingStatusContext: mockGetBillingStatusContext,
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    error: mockPostHogError,
  },
}));

describe("getSubscriptionCancellationStatusAction", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListSubscriptions.mockReset();
    mockCanceledRenewalAtRisk.mockResolvedValue(false as never);
    mockGetBillingStatusContext.mockResolvedValue({
      organizationId: "org_123",
      user: { id: "user_123" },
      stripeCustomerId: "cus_123",
    } as never);
  });

  it("keeps active subscription details but signals a transient pending upgrade lookup failure", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          pending_update: {},
          items: { data: [] },
        },
      ],
    } as never);
    mockListCustomers.mockRejectedValueOnce(new Error("unavailable") as never);
    const { default: getStatus } = await import("../subscription-status");
    const status = await getStatus();
    expect(status).toMatchObject({
      subscriptionStatus: "active",
      hasActiveSubscription: true,
      upgradeLookupUnavailable: true,
    });
    expect(status.pendingUltraUpgrade).toBeUndefined();
  });

  it("returns ordinary free status without calling Stripe when the user has no billing context", async () => {
    mockGetBillingStatusContext.mockResolvedValue(null as never);
    const { default: getStatus } = await import("../subscription-status");
    await expect(getStatus()).resolves.toEqual({
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
    });
    expect(mockListSubscriptions).not.toHaveBeenCalled();
  });

  it("refreshes a recovered customer with more than ten non-canceled historical subscriptions via pagination", async () => {
    const history = Array.from({ length: 11 }, (_, i) => ({
      id: `sub_${i}`,
      status: "incomplete",
    }));
    mockListSubscriptions.mockImplementation(
      async ({
        limit,
        starting_after,
      }: {
        limit: number;
        starting_after?: string;
      }) => {
        const startIndex = starting_after
          ? history.findIndex((sub) => sub.id === starting_after) + 1
          : 0;
        const page = history.slice(startIndex, startIndex + limit);
        return {
          data: page,
          has_more: startIndex + limit < history.length,
        } as never;
      },
    );
    const { default: getStatus } = await import("../subscription-status");
    await expect(getStatus()).resolves.toMatchObject({
      hasActiveSubscription: false,
      checkoutRequiresReview: false,
    });
    expect(mockListSubscriptions).toHaveBeenCalledTimes(2);
    expect(mockListSubscriptions).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ limit: 10 }),
    );
    expect(mockListSubscriptions.mock.calls[0][0]).not.toHaveProperty("status");
  });

  it("includes a current subscription beyond the first history page", async () => {
    mockListSubscriptions
      .mockResolvedValueOnce({
        data: Array.from({ length: 100 }, (_, i) => ({
          id: `sub_old_${i}`,
          status: "canceled",
        })),
        has_more: true,
      } as never)
      .mockResolvedValueOnce({
        data: [
          { id: "sub_current", status: "active", cancel_at_period_end: false },
        ],
        has_more: false,
      } as never);
    const { default: getStatus } = await import("../subscription-status");
    await expect(getStatus()).resolves.toMatchObject({
      hasActiveSubscription: true,
      subscriptionStatus: "active",
    });
    expect(mockListSubscriptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ starting_after: "sub_old_99" }),
    );
  });

  it("returns scheduled cancellation status for active subscriptions", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: true,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                quantity: 1,
                price: {
                  id: "price_pro_29",
                  lookup_key: "pro-monthly-plan-29-experiment",
                  unit_amount: 2900,
                  currency: "usd",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
        },
      ],
    } as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).resolves.toEqual({
      hasActiveSubscription: true,
      billingAccountAvailable: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: 1_782_444_800_000,
      subscriptionStatus: "active",
      stripePriceId: "price_pro_29",
      stripePriceLookupKey: "pro-monthly-plan-29-experiment",
      renewalAmountDollars: 29,
      renewalCurrency: "usd",
      renewalInterval: "month",
      renewalIntervalCount: 1,
    });
    expect(mockListSubscriptions).toHaveBeenCalledWith({
      customer: "cus_123",
      limit: 10,
      expand: [
        "data.items.data.price",
        "data.schedule",
        "data.latest_invoice",
        "data.latest_invoice.payments",
      ],
    });
    expect(mockListSubscriptions.mock.calls[0][0]).not.toHaveProperty("status");
  });

  it("exposes annual switching after a void attempt and preserves billing status if the check fails", async () => {
    const parent = {
      type: "subscription_details",
      subscription_details: {
        subscription: "sub_monthly",
        metadata: {
          checkoutType: "subscription_change",
          checkoutSource: "annual_switch",
        },
      },
    };
    const invoice = {
      customer: "cus_123",
      currency: "usd",
      livemode: false,
      parent,
    };
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_monthly",
          status: "active",
          customer: "cus_123",
          livemode: false,
          collection_method: "charge_automatically",
          latest_invoice: {
            ...invoice,
            id: "in_void",
            billing_reason: "subscription_update",
            status: "void",
            amount_paid: 0,
          },
          items: {
            data: [
              {
                id: "si_monthly",
                quantity: 1,
                current_period_start: 1_790_000_000,
                current_period_end: 1_792_592_000,
                price: {
                  id: "price_monthly",
                  lookup_key: "ultra-monthly-plan",
                  currency: "usd",
                  recurring: {
                    interval: "month",
                    interval_count: 1,
                    usage_type: "licensed",
                  },
                },
              },
            ],
          },
        },
      ],
      has_more: false,
    } as never);
    mockListInvoices
      .mockResolvedValueOnce({
        data: [
          {
            ...invoice,
            status: "paid",
            lines: {
              has_more: false,
              data: [
                {
                  parent: {
                    type: "subscription_item_details",
                    subscription_item_details: {
                      subscription: "sub_monthly",
                      subscription_item: "si_monthly",
                      proration: false,
                    },
                  },
                  pricing: { price_details: { price: "price_monthly" } },
                  quantity: 1,
                  period: { start: 1_790_000_000, end: 1_792_592_000 },
                },
              ],
            },
          },
        ],
      } as never)
      .mockRejectedValueOnce(new Error("Invoice history unavailable") as never);
    mockListInvoicePayments.mockResolvedValue({
      data: [{ invoice: "in_void", status: "canceled" }],
      has_more: false,
    } as never);

    const { default: getStatus } = await import("../subscription-status");
    await expect(getStatus()).resolves.toMatchObject({
      hasActiveSubscription: true,
      canSwitchToAnnual: true,
    });
    const status = await getStatus();
    expect(status.hasActiveSubscription).toBe(true);
    expect(status.canSwitchToAnnual).toBeUndefined();
  });

  it("returns the Stripe status for a past-due subscription", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_past_due",
          status: "past_due",
          cancel_at_period_end: false,
          current_period_end: 1_782_444_800,
          latest_invoice: "in_past_due",
        },
      ],
    } as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).resolves.toEqual({
      hasActiveSubscription: true,
      billingAccountAvailable: true,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: 1_782_444_800_000,
      subscriptionStatus: "past_due",
      latestInvoiceId: "in_past_due",
    });
  });

  it("returns an inactive status when Stripe has no current subscription", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_canceled",
          status: "canceled",
          cancel_at_period_end: false,
        },
      ],
    } as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).resolves.toEqual({
      hasActiveSubscription: false,
      billingAccountAvailable: true,
      checkoutRequiresReview: false,
      cancelAtPeriodEnd: false,
    });
  });

  it("keeps billing accessible and exposes the existing checkout block after cancellation", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    mockCanceledRenewalAtRisk.mockResolvedValue(true as never);
    const { default: getStatus } = await import("../subscription-status");
    expect(await getStatus()).toMatchObject({
      hasActiveSubscription: false,
      billingAccountAvailable: true,
      checkoutRequiresReview: true,
    });
    expect(mockCanceledRenewalAtRisk).toHaveBeenCalledWith(
      expect.anything(),
      "cus_123",
    );
  });

  it("logs the action stage when Stripe subscription lookup fails", async () => {
    const error = new Error("Stripe unavailable");
    mockListSubscriptions.mockRejectedValue(error as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).rejects.toThrow(
      "Stripe unavailable",
    );

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_subscription_status_action_failed",
      expect.objectContaining({
        event: "billing_subscription_status_action_failed",
        stage: "stripe_subscription_list",
        userId: "user_123",
        org_id: "org_123",
        stripe_customer_id: "cus_123",
        error,
      }),
    );
  });

  it("keeps review controls available without claiming an unpaid invoice when history lookup fails", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    const error = new Error("Stripe history unavailable");
    mockCanceledRenewalAtRisk.mockRejectedValueOnce(error as never);
    const { default: getStatus } = await import("../subscription-status");
    expect(await getStatus()).toMatchObject({
      hasActiveSubscription: false,
      billingAccountAvailable: true,
      checkoutRequiresReview: true,
      billingReviewUnavailable: true,
    });
    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_subscription_status_action_failed",
      expect.objectContaining({ stage: "canceled_renewal_risk", error }),
    );
  });

  it("does not log expected billing context failures", async () => {
    const error = new Error("No billing account found for this organization");
    mockGetBillingStatusContext.mockRejectedValue(error as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).rejects.toThrow(
      "No billing account found for this organization",
    );

    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockPostHogError).not.toHaveBeenCalled();
  });

  it("logs unexpected billing context failures", async () => {
    const error = new Error("Failed to fetch organization details");
    mockGetBillingStatusContext.mockRejectedValue(error as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).rejects.toThrow(
      "Failed to fetch organization details",
    );

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_subscription_status_action_failed",
      expect.objectContaining({
        event: "billing_subscription_status_action_failed",
        stage: "billing_context",
        error,
      }),
    );
  });

  it("exposes a scheduled retention pause", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_paused",
          status: "active",
          cancel_at_period_end: true,
          current_period_end: 1_782_444_800,
          metadata: {
            hackeraiPauseId: "pause_1",
            hackeraiPauseMonths: "3",
            hackeraiPauseResumeAt: "1795000000000",
          },
          items: {
            data: [
              {
                quantity: 1,
                price: {
                  id: "price_ultra",
                  lookup_key: "ultra-monthly-plan",
                  unit_amount: 20000,
                  currency: "usd",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
        },
      ],
    } as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).resolves.toEqual(
      expect.objectContaining({
        hasActiveSubscription: true,
        cancelAtPeriodEnd: true,
        currentPeriodEnd: 1_782_444_800_000,
        pause: {
          months: 3,
          resumeAt: 1_795_000_000_000,
          pauseEffectiveAt: 1_782_444_800_000,
        },
      }),
    );
  });

  it("exposes a scheduled downgrade from the attached schedule", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    mockRetrievePrice.mockResolvedValue({
      id: "price_pro",
      lookup_key: "pro-monthly-plan",
      unit_amount: 2500,
      currency: "usd",
    } as never);
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_pp",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: nowSeconds + 10 * 86_400,
          metadata: {},
          schedule: {
            id: "sub_sched_1",
            status: "active",
            phases: [
              {
                start_date: nowSeconds - 20 * 86_400,
                end_date: nowSeconds + 10 * 86_400,
                items: [{ price: { id: "price_pro_plus" } }],
              },
              {
                start_date: nowSeconds + 10 * 86_400,
                end_date: nowSeconds + 40 * 86_400,
                items: [{ price: "price_pro" }],
              },
            ],
          },
          items: {
            data: [
              {
                quantity: 1,
                price: {
                  id: "price_pro_plus",
                  lookup_key: "pro-plus-monthly-plan",
                  unit_amount: 6000,
                  currency: "usd",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
        },
      ],
    } as never);

    const { default: getSubscriptionCancellationStatusAction } =
      await import("../subscription-status");

    await expect(getSubscriptionCancellationStatusAction()).resolves.toEqual(
      expect.objectContaining({
        cancelAtPeriodEnd: false,
        pendingPlanChange: {
          effectiveAt: (nowSeconds + 10 * 86_400) * 1000,
          targetPlan: "pro-monthly-plan",
          targetTier: "pro",
          targetAmountDollars: 25,
          currency: "usd",
        },
      }),
    );
    expect(mockRetrievePrice).toHaveBeenCalledWith("price_pro");
    expect(mockListSubscriptions).toHaveBeenCalledWith(
      expect.objectContaining({
        expand: [
          "data.items.data.price",
          "data.schedule",
          "data.latest_invoice",
          "data.latest_invoice.payments",
        ],
      }),
    );
  });
});

describe("blocked-chat renewal recovery eligibility", () => {
  const subscription = {
    id: "sub_recovery",
    customer: "cus_test",
    status: "past_due",
    collection_method: "charge_automatically",
    latest_invoice: {
      id: "in_renewal",
      customer: "cus_test",
      parent: { subscription_details: { subscription: "sub_recovery" } },
      status: "open",
      billing_reason: "subscription_cycle",
      collection_method: "charge_automatically",
      amount_remaining: 2900,
    },
  };
  beforeEach(() => {
    mockGetBillingStatusContext.mockResolvedValue({
      organizationId: "org_test",
      user: { id: "user_test" },
      stripeCustomerId: "cus_test",
    } as never);
  });
  it.each(["past_due", "unpaid"])(
    "identifies an open automatic renewal for %s",
    async (status) => {
      mockListSubscriptions.mockResolvedValue({
        data: [{ ...subscription, status }],
      } as never);
      const { default: getStatus } = await import("../subscription-status");
      expect(await getStatus()).toMatchObject({
        renewalPaymentRequired: true,
        latestInvoiceId: "in_renewal",
        renewalSubscriptionId: "sub_recovery",
      });
    },
  );
  it.each([
    { customer: "cus_other" },
    { parent: { subscription_details: { subscription: "sub_other" } } },
    { parent: null },
    { billing_reason: "subscription_update" },
  ])("omits attribution for an unverified renewal %j", async (invoice) => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          ...subscription,
          latest_invoice: { ...subscription.latest_invoice, ...invoice },
        },
      ],
    } as never);
    const { default: getStatus } = await import("../subscription-status");
    expect(await getStatus()).not.toHaveProperty("renewalSubscriptionId");
  });

  describe("Pro+ switch", () => {
    const withPlan = (lookupKey: string) =>
      mockListSubscriptions.mockResolvedValue({
        data: [
          {
            ...subscription,
            items: { data: [{ price: { lookup_key: lookupKey } }] },
          },
        ],
      } as never);
    const offer = {
      targetPlan: "pro-plus-monthly-plan",
      targetAmountDollars: 60,
      currency: "usd",
    };

    it("is offered beside a failed Ultra renewal", async () => {
      withPlan("ultra-monthly-plan");
      mockEvaluateRenewalSwitch.mockResolvedValue({
        eligible: true,
        offer,
      } as never);
      const { default: getStatus } = await import("../subscription-status");
      expect(await getStatus()).toMatchObject({ renewalSwitch: offer });
      expect(mockEvaluateRenewalSwitch).toHaveBeenCalledWith({
        userId: "user_test",
        stripeCustomerId: "cus_test",
      });
    });

    it("is not looked up for other plans", async () => {
      withPlan("pro-plus-monthly-plan");
      const { default: getStatus } = await import("../subscription-status");
      expect(await getStatus()).not.toHaveProperty("renewalSwitch");
      expect(mockEvaluateRenewalSwitch).not.toHaveBeenCalled();
    });

    it("never hides payment recovery when its lookup fails", async () => {
      withPlan("ultra-monthly-plan");
      mockEvaluateRenewalSwitch.mockRejectedValue(new Error("down") as never);
      const { default: getStatus } = await import("../subscription-status");
      const status = await getStatus();
      expect(status).toMatchObject({
        renewalPaymentRequired: true,
        latestInvoiceId: "in_renewal",
      });
      expect(status).not.toHaveProperty("renewalSwitch");
    });
  });

  it("reports a safe decline category from the open invoice's latest payment attempt", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          ...subscription,
          latest_invoice: {
            ...subscription.latest_invoice,
            payments: {
              data: [
                {
                  is_default: true,
                  payment: {
                    type: "payment_intent",
                    payment_intent: "pi_renewal",
                  },
                },
              ],
            },
          },
        },
      ],
    } as never);
    mockRetrievePaymentIntent.mockResolvedValue({
      id: "pi_renewal",
      last_payment_error: {
        code: "card_declined",
        decline_code: "insufficient_funds",
        message: "Private issuer detail",
      },
    } as never);
    const { default: getStatus } = await import("../subscription-status");
    const status = await getStatus();
    expect(mockRetrievePaymentIntent).toHaveBeenCalledWith("pi_renewal");
    expect(status.renewalPaymentFailure).toBe("insufficient_funds");
    expect(JSON.stringify(status)).not.toContain("Private issuer detail");
  });
  const withPaymentIntent = (invoice: Record<string, unknown> = {}) => ({
    ...subscription,
    latest_invoice: {
      ...subscription.latest_invoice,
      ...invoice,
      payments: {
        data: [
          {
            is_default: true,
            payment: { type: "payment_intent", payment_intent: "pi_renewal" },
          },
        ],
      },
    },
  });
  it.each([
    [{ code: "card_declined", decline_code: "generic_decline" }, "declined"],
    [{ code: "processing_error" }, undefined],
    [null, undefined],
  ] as const)(
    "uses explicit evidence for a zero-attempt renewal with error %j",
    async (error, expected) => {
      mockListSubscriptions.mockResolvedValue({
        data: [withPaymentIntent({ attempt_count: 0 })],
      } as never);
      mockRetrievePaymentIntent.mockResolvedValue({
        id: "pi_renewal",
        status: "requires_payment_method",
        last_payment_error: error,
      } as never);
      const { default: getStatus } = await import("../subscription-status");
      expect((await getStatus()).renewalPaymentFailure).toBe(expected);
    },
  );

  it("identifies an active bank verification even before Stripe records an error", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [withPaymentIntent()],
    } as never);
    mockRetrievePaymentIntent.mockResolvedValue({
      id: "pi_renewal",
      status: "requires_action",
      last_payment_error: null,
    } as never);
    const { default: getStatus } = await import("../subscription-status");
    expect((await getStatus()).renewalPaymentFailure).toBe(
      "authentication_required",
    );
  });
  it("exposes Stripe's next automatic retry only while it is in the future", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    mockRetrievePaymentIntent.mockResolvedValue({
      id: "pi_renewal",
      status: "requires_payment_method",
      last_payment_error: {
        code: "card_declined",
        decline_code: "insufficient_funds",
      },
    } as never);
    const { default: getStatus } = await import("../subscription-status");

    const futureRetry = nowSeconds + 3 * 86_400;
    mockListSubscriptions.mockResolvedValue({
      data: [withPaymentIntent({ next_payment_attempt: futureRetry })],
    } as never);
    expect(await getStatus()).toMatchObject({
      renewalPaymentFailure: "insufficient_funds",
      renewalNextPaymentAttempt: futureRetry * 1000,
    });

    for (const next_payment_attempt of [nowSeconds - 60, null]) {
      mockListSubscriptions.mockResolvedValue({
        data: [withPaymentIntent({ next_payment_attempt })],
      } as never);
      expect(await getStatus()).not.toHaveProperty("renewalNextPaymentAttempt");
    }
  });
  it("keeps the unpaid status when attempt details cannot be retrieved", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          ...subscription,
          latest_invoice: {
            ...subscription.latest_invoice,
            payments: {
              data: [
                {
                  is_default: true,
                  payment: {
                    type: "payment_intent",
                    payment_intent: "pi_renewal",
                  },
                },
              ],
            },
          },
        },
      ],
    } as never);
    mockRetrievePaymentIntent.mockRejectedValue(
      new Error("Stripe unavailable"),
    );
    const { default: getStatus } = await import("../subscription-status");
    expect(await getStatus()).toMatchObject({ renewalPaymentRequired: true });
  });
  it("confirms a paid renewal from invoice state", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          ...subscription,
          status: "active",
          latest_invoice: {
            ...subscription.latest_invoice,
            status: "paid",
            amount_remaining: 0,
          },
        },
      ],
    } as never);
    const { default: getStatus } = await import("../subscription-status");
    expect(await getStatus()).toMatchObject({
      subscriptionStatus: "active",
      renewalInvoicePaid: true,
      latestInvoiceId: "in_renewal",
      renewalSubscriptionId: "sub_recovery",
    });
    expect(mockRetrievePaymentIntent).not.toHaveBeenCalled();
  });
  it.each([
    { status: "active" },
    { status: "canceled" },
    { cancel_at_period_end: true },
    { cancel_at: 1789361999 },
    { pause_collection: { behavior: "void" } },
    { collection_method: "send_invoice" },
    { latest_invoice: { ...subscription.latest_invoice, status: "paid" } },
    {
      latest_invoice: {
        ...subscription.latest_invoice,
        billing_reason: "subscription_create",
      },
    },
    {
      latest_invoice: {
        ...subscription.latest_invoice,
        billing_reason: "subscription_update",
      },
    },
    { latest_invoice: { ...subscription.latest_invoice, amount_remaining: 0 } },
    {
      latest_invoice: {
        ...subscription.latest_invoice,
        collection_method: "send_invoice",
      },
    },
    { latest_invoice: null },
  ])(
    "does not recommend automatic recovery for ineligible state %j",
    async (override) => {
      mockListSubscriptions.mockResolvedValue({
        data: [{ ...subscription, ...override }],
      } as never);
      const { default: getStatus } = await import("../subscription-status");
      expect((await getStatus()).renewalPaymentRequired).not.toBe(true);
    },
  );
});

describe("ambiguous subscription history", () => {
  beforeEach(() => {
    mockGetBillingStatusContext.mockResolvedValue({
      organizationId: "org_test",
      user: { id: "user_test" },
      stripeCustomerId: "cus_test",
    } as never);
  });
  it.each([
    {
      data: [
        { id: "sub_a", status: "active" },
        { id: "sub_b", status: "past_due" },
      ],
      has_more: false,
    },
    {
      data: [
        { id: "sub_b", status: "past_due" },
        { id: "sub_a", status: "active" },
      ],
      has_more: false,
    },
    {
      data: [
        { id: "sub_a", status: "unpaid" },
        { id: "sub_b", status: "past_due" },
      ],
      has_more: false,
    },
    { data: [{ id: "sub_a", status: "active" }], has_more: true },
    { data: [{ id: "sub_a", status: "canceled" }], has_more: true },
  ])("does not choose a recovery target from %j", async (page) => {
    mockListSubscriptions.mockResolvedValue(page as never);
    const { default: getStatus } = await import("../subscription-status");
    await expect(getStatus()).rejects.toThrow(
      "Unable to determine a single current subscription",
    );
  });

  it("stops paginating immediately once overlapping current subscriptions are detected on page 1", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        { id: "sub_a", status: "active" },
        { id: "sub_b", status: "past_due" },
      ],
      has_more: true,
    } as never);
    const { default: getStatus } = await import("../subscription-status");
    await expect(getStatus()).rejects.toThrow(
      "Unable to determine a single current subscription",
    );
    expect(mockListSubscriptions).toHaveBeenCalledTimes(1);
  });
});
