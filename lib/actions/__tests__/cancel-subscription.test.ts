import {
  describe,
  expect,
  it,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import {
  PAID_FUNNEL_EVENTS,
  cancellationCompletionInsertId,
} from "@/lib/analytics/paid-funnel";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";

const mockListSubscriptions = jest.fn();
const mockUpdateSubscription = jest.fn();
const mockCancelSubscription = jest.fn();
const mockRetrieveInvoice = jest.fn();
const mockVoidInvoice = jest.fn();
const mockListInvoicePayments = jest.fn();
const mockGetBillingActionContext = jest.fn();
const mockPostHogEvent = jest.fn();
const mockPostHogError = jest.fn();
const mockConvexMutation = jest.fn();
const mockGetConvexClient = jest.fn();
const mockAfterResponse: Array<() => Promise<void>> = [];

jest.mock("next/server", () => ({
  after: (callback: () => Promise<void>) => mockAfterResponse.push(callback),
}));

jest.mock("@/lib/billing/subscription-operation", () => ({
  withSubscriptionOperation: async (
    _customer: string,
    _operation: string,
    run: (guard: {
      write: <T>(write: () => Promise<T>) => Promise<T>;
    }) => Promise<unknown>,
  ) => run({ write: (write) => write() }),
}));

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    subscriptions: {
      list: mockListSubscriptions,
      update: mockUpdateSubscription,
      cancel: mockCancelSubscription,
    },
    invoices: { retrieve: mockRetrieveInvoice, voidInvoice: mockVoidInvoice },
    invoicePayments: { list: mockListInvoicePayments },
  },
}));

jest.mock("@/lib/actions/billing-context", () => ({
  getBillingActionContext: mockGetBillingActionContext,
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: mockGetConvexClient,
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    error: mockPostHogError,
    warn: jest.fn(),
    info: jest.fn(),
    event: mockPostHogEvent,
    flush: jest.fn(),
  },
}));

describe("cancelSubscriptionAction", () => {
  const originalConvexServiceRoleKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  const originalBaseUrl = process.env.NEXT_PUBLIC_BASE_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConvexMutation.mockReset();
    mockListInvoicePayments.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    mockVoidInvoice.mockResolvedValue({ status: "void" } as never);
    delete process.env.CONVEX_SERVICE_ROLE_KEY;
    mockGetConvexClient.mockReturnValue({
      mutation: mockConvexMutation,
    } as never);

    mockGetBillingActionContext.mockResolvedValue({
      organizationId: "org_123",
      user: {
        id: "user_123",
        createdAt: "2026-06-01T00:00:00.000Z",
      },
      stripeCustomerId: "cus_123",
    } as never);
  });

  afterEach(() => {
    if (originalConvexServiceRoleKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalConvexServiceRoleKey;
    }
    if (originalBaseUrl === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
    else process.env.NEXT_PUBLIC_BASE_URL = originalBaseUrl;
  });

  it("rejects a structured follow-up that does not match the main reason", async () => {
    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "missing_feature",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "This pairing should not be accepted",
        },
      }),
    ).rejects.toThrow("Please select what best describes the issue");
    expect(mockGetBillingActionContext).not.toHaveBeenCalled();
  });

  it("returns success without updating Stripe when cancellation is already scheduled", async () => {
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
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "other",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "Already handled",
        },
      }),
    ).resolves.toEqual({
      canceled: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: 1_782_444_800_000,
      alreadyScheduled: true,
    });

    expect(mockListSubscriptions).toHaveBeenCalledWith({
      customer: "cus_123",
      status: "all",
      limit: 10,
      expand: ["data.items.data.price"],
    });
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalled();
  });

  it("returns alreadyScheduled false after scheduling a new cancellation", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                  unit_amount: 2500,
                  recurring: {
                    interval: "month",
                    interval_count: 1,
                  },
                },
                quantity: 2,
              },
              {
                price: {
                  id: "price_addon",
                  lookup_key: "agent-addon-yearly",
                  unit_amount: 12000,
                  recurring: {
                    interval: "year",
                    interval_count: 1,
                  },
                },
                quantity: 1,
              },
            ],
          },
        },
      ],
    } as never);
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_123",
      cancel_at_period_end: true,
      current_period_end: 1_782_444_800,
      cancellation_details: {},
    } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "other",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "Done for now",
        },
      }),
    ).resolves.toEqual({
      canceled: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: 1_782_444_800_000,
      alreadyScheduled: false,
    });

    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      "sub_123",
      {
        cancel_at_period_end: true,
        cancellation_details: {
          feedback: "other",
          comment: "Done for now",
        },
      },
      undefined,
    );
    expect(mockPostHogEvent).toHaveBeenNthCalledWith(
      1,
      PAID_FUNNEL_EVENTS.cancellationReasonSubmitted,
      expect.any(Object),
    );
    expect(mockPostHogEvent).toHaveBeenNthCalledWith(
      2,
      PAID_FUNNEL_EVENTS.cancellationCompleted,
      expect.objectContaining({
        $insert_id: cancellationCompletionInsertId("sub_123"),
        cancellation_reason: "cancellation_requested",
        churn_type: "voluntary",
        voluntary_churn: true,
        involuntary_churn: false,
        billing_interval: undefined,
        billing_interval_count: undefined,
        subscription_item_count: 2,
        subscription_mrr_dollars: 60,
        attributed_mrr_dollars: 60,
        at_risk_mrr_dollars: 60,
      }),
    );
  });

  it("cancels a past-due subscription immediately to stop payment retries", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_past_due",
          status: "past_due",
          cancel_at_period_end: true,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);
    mockCancelSubscription.mockResolvedValue({
      id: "sub_past_due",
      status: "canceled",
      cancel_at_period_end: false,
      canceled_at: 1_752_537_600,
      cancellation_details: {},
    } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "too_expensive",
          reasonSubcategory: "too_expensive_low_frequency",
          reasonDetails: "The renewal payment failed",
        },
      }),
    ).resolves.toEqual({
      canceled: true,
      cancelAtPeriodEnd: false,
      alreadyScheduled: false,
    });

    expect(mockCancelSubscription).toHaveBeenCalledWith(
      "sub_past_due",
      {
        cancellation_details: {
          feedback: "too_expensive",
          comment: "The renewal payment failed",
        },
        invoice_now: false,
        prorate: false,
      },
      undefined,
    );
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    expect(mockPostHogEvent).toHaveBeenNthCalledWith(
      2,
      PAID_FUNNEL_EVENTS.cancellationCompleted,
      expect.objectContaining({
        cancellation_completion_type: "immediate_in_app",
        cancel_at_period_end: false,
      }),
    );
  });

  it("labels a failed-renewal cancellation that leads to a cheaper plan", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_past_due",
          status: "unpaid",
          cancel_at_period_end: false,
          items: {
            data: [
              {
                price: {
                  id: "price_ultra",
                  lookup_key: "ultra-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);
    mockCancelSubscription.mockResolvedValue({
      id: "sub_past_due",
      status: "canceled",
      cancel_at_period_end: false,
      canceled_at: 1_752_537_600,
      cancellation_details: {},
    } as never);
    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction(
        {
          cancellationReason: {
            reasonCategory: "too_slow_or_unreliable",
            reasonSubcategory: "slow_or_disconnected_agent",
            reasonDetails: "Keeps disconnecting",
          },
        },
        { immediateRetentionDowngrade: true },
      ),
    ).resolves.toMatchObject({ canceled: true, cancelAtPeriodEnd: false });

    expect(mockCancelSubscription).toHaveBeenCalledWith(
      "sub_past_due",
      expect.objectContaining({ invoice_now: false, prorate: false }),
      undefined,
    );
    for (const event of [
      PAID_FUNNEL_EVENTS.cancellationReasonSubmitted,
      PAID_FUNNEL_EVENTS.cancellationCompleted,
    ]) {
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        event,
        expect.objectContaining({
          retention_offer: "downgrade",
          downgrade_offer_timing: "now",
        }),
      );
    }
  });

  it("leaves a subscription alone when its renewal was paid before the switch", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_recovered",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                price: {
                  id: "price_ultra",
                  lookup_key: "ultra-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);
    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction(
        {
          cancellationReason: {
            reasonCategory: "too_expensive",
            reasonSubcategory: "too_expensive_low_frequency",
            reasonDetails: "Too much for how often I use it",
          },
        },
        { immediateRetentionDowngrade: true },
      ),
    ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
    expect(mockCancelSubscription).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalled();
  });

  it("voids the open renewal invoice after an immediate cancellation", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_past_due",
          status: "past_due",
          cancel_at_period_end: false,
          items: {
            data: [
              { price: { id: "price_pro", lookup_key: "pro-monthly-plan" } },
            ],
          },
        },
      ],
    } as never);
    mockCancelSubscription.mockResolvedValue({
      id: "sub_past_due",
      status: "canceled",
      customer: "cus_123",
      latest_invoice: "in_renewal",
      cancellation_details: { reason: "cancellation_requested" },
      cancel_at_period_end: false,
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_renewal",
      customer: "cus_123",
      parent: { subscription_details: { subscription: "sub_past_due" } },
      billing_reason: "subscription_cycle",
      collection_method: "charge_automatically",
      status: "open",
      amount_remaining: 6000,
      amount_paid: 0,
      lines: {
        has_more: false,
        data: [
          {
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                subscription: "sub_past_due",
                proration: false,
              },
            },
          },
        ],
      },
    } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");
    await cancelSubscriptionAction({
      cancellationReason: {
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "Renewal did not go through",
      },
    });

    expect(mockVoidInvoice).toHaveBeenCalledWith("in_renewal");
    expect(mockCancelSubscription.mock.invocationCallOrder[0]).toBeLessThan(
      mockVoidInvoice.mock.invocationCallOrder[0],
    );
  });

  it("does not emit a duplicate completion event when the webhook completes first", async () => {
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_key";
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_123",
      cancel_at_period_end: true,
      current_period_end: 1_782_444_800,
      cancellation_details: {},
    } as never);
    mockConvexMutation
      .mockResolvedValueOnce("reason_123" as never)
      .mockResolvedValueOnce({ matchedCount: 1, updatedCount: 0 } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await cancelSubscriptionAction({
      cancellationReason: {
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "Done for now",
      },
    });

    expect(mockConvexMutation).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "Done for now",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledTimes(1);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.cancellationReasonSubmitted,
      expect.objectContaining({
        reason_category: "other",
        reason_subcategory: "billing_or_renewal",
      }),
    );
  });

  it("asks a top customer why they canceled when it completes before the webhook", async () => {
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_key";
    process.env.NEXT_PUBLIC_BASE_URL = "https://hackerai.example";
    mockAfterResponse.length = 0;
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: false,
          items: {
            data: [
              {
                price: { id: "price_ultra", lookup_key: "ultra-monthly-plan" },
              },
            ],
          },
        },
      ],
    } as never);
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_123",
      cancel_at_period_end: true,
      canceled_at: 1_782_000_400,
      cancellation_details: { reason: "cancellation_requested" },
    } as never);
    mockConvexMutation
      .mockResolvedValueOnce("reason_123" as never)
      .mockResolvedValueOnce({
        matchedCount: 1,
        updatedCount: 1,
        cancellationReasonId: "reason_123",
      } as never)
      .mockResolvedValueOnce({ queued: true } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await cancelSubscriptionAction({
      cancellationReason: {
        reasonCategory: "too_expensive",
        reasonSubcategory: "too_expensive_low_frequency",
        reasonDetails: "Done for now",
      },
    });
    // The email is optional work, so it must not delay the cancellation.
    expect(mockConvexMutation).toHaveBeenCalledTimes(2);
    await Promise.all(mockAfterResponse.map((run) => run()));

    expect(mockConvexMutation).toHaveBeenCalledTimes(3);
    expect(mockConvexMutation).toHaveBeenLastCalledWith(expect.anything(), {
      serviceKey: "service_key",
      appUrl: "https://hackerai.example",
      kind: "canceled",
      sourceId: "reason_123",
      userId: "user_123",
      tier: "ultra",
      customerId: "cus_123",
      subscriptionId: "sub_123",
      occurredAt: 1_782_000_400_000,
    });
  });

  it("keeps fallback completion analytics when the completion mutation fails", async () => {
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_key";
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_123",
      cancel_at_period_end: true,
      current_period_end: 1_782_444_800,
      cancellation_details: {},
    } as never);
    mockConvexMutation
      .mockResolvedValueOnce("reason_123" as never)
      .mockRejectedValueOnce(new Error("Convex unavailable") as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await cancelSubscriptionAction({
      cancellationReason: {
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "Done for now",
      },
    });

    expect(mockPostHogEvent).toHaveBeenNthCalledWith(
      2,
      PAID_FUNNEL_EVENTS.cancellationCompleted,
      expect.objectContaining({
        $insert_id: cancellationCompletionInsertId("sub_123", "reason_123"),
      }),
    );
  });

  it("logs the action stage when Stripe cancellation update fails", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: 1_782_444_800,
          items: {
            data: [
              {
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                },
              },
            ],
          },
        },
      ],
    } as never);
    const error = new Error("Stripe unavailable");
    mockUpdateSubscription.mockRejectedValue(error as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "other",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "Done for now",
        },
      }),
    ).rejects.toThrow("Stripe unavailable");

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_subscription_cancellation_action_failed",
      expect.objectContaining({
        event: "billing_subscription_cancellation_action_failed",
        stage: "stripe_subscription_update",
        userId: "user_123",
        org_id: "org_123",
        stripe_customer_id: "cus_123",
        stripe_subscription_id: "sub_123",
        error,
      }),
    );
  });

  it("does not log expected billing context failures", async () => {
    const error = new Error("User not authenticated");
    mockGetBillingActionContext.mockRejectedValue(error as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "other",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "Done for now",
        },
      }),
    ).rejects.toThrow("User not authenticated");

    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockPostHogError).not.toHaveBeenCalled();
  });

  it("does not log when there is no active subscription to cancel", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_canceled",
          status: "canceled",
          cancel_at_period_end: false,
          items: { data: [] },
        },
      ],
    } as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "other",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "Done for now",
        },
      }),
    ).rejects.toThrow("No active subscription found");

    expect(mockPostHogError).not.toHaveBeenCalledWith(
      "billing_subscription_cancellation_action_failed",
      expect.anything(),
    );
  });

  it("logs the action stage when Stripe subscription lookup fails", async () => {
    const error = new Error("Stripe unavailable");
    mockListSubscriptions.mockRejectedValue(error as never);

    const { default: cancelSubscriptionAction } =
      await import("../cancel-subscription");

    await expect(
      cancelSubscriptionAction({
        cancellationReason: {
          reasonCategory: "other",
          reasonSubcategory: "billing_or_renewal",
          reasonDetails: "Done for now",
        },
      }),
    ).rejects.toThrow("Stripe unavailable");

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_subscription_cancellation_action_failed",
      expect.objectContaining({
        event: "billing_subscription_cancellation_action_failed",
        stage: "stripe_subscription_lookup",
        userId: "user_123",
        org_id: "org_123",
        stripe_customer_id: "cus_123",
        error,
      }),
    );
  });
  it("reuses the survey attempt but refreshes the Stripe key after a lost response", async () => {
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_key";
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_123",
          status: "active",
          cancel_at_period_end: false,
          metadata: {},
          items: {
            data: [
              { price: { id: "price_pro", lookup_key: "pro-monthly-plan" } },
            ],
          },
        },
      ],
    } as never);
    mockConvexMutation
      .mockResolvedValueOnce("reason_retry" as never)
      .mockResolvedValueOnce("reason_retry" as never)
      .mockResolvedValueOnce({ updatedCount: 1 } as never);
    mockUpdateSubscription
      .mockRejectedValueOnce(new Error("Response lost") as never)
      .mockResolvedValueOnce({
        id: "sub_123",
        cancel_at_period_end: true,
      } as never);
    const { default: cancel } = await import("../cancel-subscription");
    const input = {
      cancellationReason: {
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "Done",
      },
    };
    await expect(cancel(input)).rejects.toThrow("Response lost");
    await expect(cancel(input)).resolves.toMatchObject({ canceled: true });
    const first = mockUpdateSubscription.mock.calls[0];
    const second = mockUpdateSubscription.mock.calls[1];
    expect(second.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(second[2]).not.toEqual(first[2]);
    expect(first).toEqual([
      "sub_123",
      expect.objectContaining({
        metadata: { hackerai_cancellation_reason_id: "reason_retry" },
      }),
      {
        idempotencyKey: expect.stringMatching(
          /^cancel:reason_retry:[a-f0-9-]{36}:scheduled$/,
        ),
      },
    ]);
    expect(mockConvexMutation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cancellationReasonId: "reason_retry" }),
    );
  });
});
