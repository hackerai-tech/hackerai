import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { PAID_FUNNEL_EVENTS } from "@/lib/analytics/paid-funnel";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";

const mockListSubscriptions = jest.fn();
const mockUpdateSubscription = jest.fn();
const mockListPrices = jest.fn();
const mockCreateInvoicePreview = jest.fn();
const mockCreateSchedule = jest.fn();
const mockUpdateSchedule = jest.fn();
const mockReleaseSchedule = jest.fn();
const mockGetBillingActionContext = jest.fn();
const mockConvexMutation = jest.fn();
const mockConvexQuery = jest.fn();
const mockPauseFlag = jest.fn();
const mockDowngradePolicy = jest.fn();
const mockPostHogEvent = jest.fn();
const mockPostHogWarn = jest.fn();
const mockCancelSubscriptionAction = jest.fn();
const mockRetrieveInvoice = jest.fn();
const mockListInvoicePayments = jest.fn();
const mockRetrievePaymentIntent = jest.fn();

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    subscriptions: {
      list: mockListSubscriptions,
      update: mockUpdateSubscription,
    },
    prices: { list: mockListPrices },
    invoices: {
      createPreview: mockCreateInvoicePreview,
      retrieve: mockRetrieveInvoice,
    },
    invoicePayments: { list: mockListInvoicePayments },
    paymentIntents: { retrieve: mockRetrievePaymentIntent },
    subscriptionSchedules: {
      create: mockCreateSchedule,
      update: mockUpdateSchedule,
      release: mockReleaseSchedule,
    },
  },
}));

jest.mock("@/lib/actions/billing-context", () => ({
  getBillingActionContext: mockGetBillingActionContext,
}));

jest.mock("@/lib/actions/cancel-subscription", () => ({
  __esModule: true,
  default: mockCancelSubscriptionAction,
}));

const mockEvaluateRenewalSwitch = jest.fn();
jest.mock("@/lib/billing/renewal-switch.server", () => ({
  evaluateRenewalSwitch: mockEvaluateRenewalSwitch,
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    mutation: mockConvexMutation,
    query: mockConvexQuery,
  }),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    cancellationReasons: {
      recordCancellationStarted:
        "cancellationReasons.recordCancellationStarted",
      recordRetentionOfferAccepted:
        "cancellationReasons.recordRetentionOfferAccepted",
    },
    subscriptionPauses: {
      getLatestPauseForUser: "subscriptionPauses.getLatestPauseForUser",
    },
  },
}));

jest.mock("@/lib/billing/retention-offers.server", () => ({
  getPauseOfferFlagState: mockPauseFlag,
  getDowngradeOfferPolicy: mockDowngradePolicy,
  isPauseOfferEnabledForUser: async () => false,
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: mockPostHogEvent,
    warn: mockPostHogWarn,
    error: jest.fn(),
    info: jest.fn(),
  },
}));

const PERIOD_END_SECONDS = 1_790_000_000;

function proPlusSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_pp",
    status: "active",
    cancel_at_period_end: false,
    metadata: { checkoutAttemptId: "ca_1" },
    items: {
      data: [
        {
          id: "si_pp",
          quantity: 1,
          current_period_end: PERIOD_END_SECONDS,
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
    ...overrides,
  };
}

/** A renewal that failed on Pro+, with its declined payment attempt. */
function failedRenewal(intentStatus = "requires_payment_method") {
  mockRetrieveInvoice.mockResolvedValue({
    id: "in_renewal",
    customer: "cus_123",
    parent: { subscription_details: { subscription: "sub_pp" } },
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
              subscription: "sub_pp",
              subscription_item: "si_pp",
              proration: false,
            },
          },
        },
      ],
    },
  } as never);
  mockListInvoicePayments.mockResolvedValue({
    has_more: false,
    data: [
      {
        status: "open",
        is_default: true,
        invoice: "in_renewal",
        payment: { type: "payment_intent", payment_intent: "pi_renewal" },
      },
    ],
  } as never);
  mockRetrievePaymentIntent.mockResolvedValue({
    status: intentStatus,
  } as never);
  return proPlusSubscription({
    status: "past_due",
    customer: "cus_123",
    latest_invoice: "in_renewal",
  });
}

const OFFER_IMPRESSION_ID = "3f1c2b9a-6d4e-4a7b-9c2d-1e0f5a6b7c8d";

const validInput = {
  cancellationReason: {
    reasonCategory: "too_expensive",
    reasonSubcategory: "too_expensive_low_frequency",
    reasonDetails: "Great, but more than I need",
  },
};

describe("downgradeSubscriptionAction", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockGetBillingActionContext.mockResolvedValue({
      organizationId: "org_123",
      user: { id: "user_123" },
      stripeCustomerId: "cus_123",
    } as never);
    mockPauseFlag.mockResolvedValue("disabled" as never);
    mockDowngradePolicy.mockReturnValue({
      state: "enabled",
      reasonPolicy: "all_reasons",
    } as never);
    mockConvexQuery.mockResolvedValue(null as never);
    mockConvexMutation.mockImplementation((async (name: string) =>
      name === "cancellationReasons.recordCancellationStarted"
        ? "reason_1"
        : null) as never);
    mockListSubscriptions.mockResolvedValue({
      data: [proPlusSubscription()],
    } as never);
    mockListPrices.mockResolvedValue({
      data: [
        {
          id: "price_pro",
          lookup_key: "pro-monthly-plan",
          unit_amount: 2500,
          currency: "usd",
        },
      ],
    } as never);
    mockCreateSchedule.mockResolvedValue({
      id: "sub_sched_1",
      phases: [
        {
          start_date: PERIOD_END_SECONDS - 30 * 86_400,
          end_date: PERIOD_END_SECONDS,
          items: [{ price: "price_pro_plus", quantity: 1 }],
          discounts: [],
        },
      ],
    } as never);
    mockUpdateSchedule.mockResolvedValue({
      id: "sub_sched_1",
      phases: [
        {
          start_date: PERIOD_END_SECONDS - 30 * 86_400,
          end_date: PERIOD_END_SECONDS,
        },
        {
          start_date: PERIOD_END_SECONDS,
          end_date: PERIOD_END_SECONDS + 30 * 86_400,
        },
      ],
    } as never);
  });

  afterEach(() => {
    if (originalServiceKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  it("schedules Pro+ to Pro at the paid-through date and records the retention", async () => {
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        ...validInput,
        offerImpressionId: OFFER_IMPRESSION_ID.toUpperCase(),
      }),
    ).resolves.toEqual({
      scheduled: true,
      timing: "period_end",
      effectiveAt: PERIOD_END_SECONDS * 1000,
      fromTier: "pro-plus",
      toTier: "pro",
      toPlan: "pro-monthly-plan",
      targetAmountDollars: 25,
      currency: "usd",
    });

    expect(mockListPrices).toHaveBeenCalledWith({
      lookup_keys: ["pro-monthly-plan"],
      active: true,
      limit: 1,
    });
    expect(mockCreateSchedule).toHaveBeenCalledWith(
      { from_subscription: "sub_pp" },
      {
        idempotencyKey: expect.stringMatching(
          /^retention-downgrade:sub_pp:\d+$/,
        ),
      },
    );
    expect(mockUpdateSchedule).toHaveBeenCalledWith("sub_sched_1", {
      end_behavior: "release",
      metadata: expect.objectContaining({
        purpose: "retention_downgrade",
        fromPlan: "pro-plus-monthly-plan",
        toPlan: "pro-monthly-plan",
      }),
      phases: [
        {
          items: [{ price: "price_pro_plus", quantity: 1 }],
          start_date: PERIOD_END_SECONDS - 30 * 86_400,
          end_date: PERIOD_END_SECONDS,
          proration_behavior: "none",
        },
        {
          items: [{ price: "price_pro", quantity: 1 }],
          end_date: expect.any(Number),
          proration_behavior: "none",
          metadata: expect.objectContaining({
            checkoutAttemptId: "ca_1",
            checkoutType: "subscription_change",
            checkoutSource: "retention_downgrade",
            hackeraiRetentionDowngradeFromPlan: "pro-plus-monthly-plan",
          }),
        },
      ],
    });
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "cancellationReasons.recordRetentionOfferAccepted",
      expect.objectContaining({
        cancellationReasonId: "reason_1",
        retentionOffer: "downgrade",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferAccepted,
      expect.objectContaining({
        retention_offer: "downgrade",
        from_tier: "pro-plus",
        to_tier: "pro",
        stripe_subscription_schedule_id: "sub_sched_1",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionDowngradeScheduled,
      expect.objectContaining({
        effective_at: new Date(PERIOD_END_SECONDS * 1000).toISOString(),
        downgrade_offer_impression_id: OFFER_IMPRESSION_ID,
        stripe_subscription_id: "sub_pp",
        target_stripe_price_id: "price_pro",
      }),
    );
    // Attribution stays out of Stripe; it is analytics only.
    expect(JSON.stringify(mockUpdateSchedule.mock.calls)).not.toContain(
      OFFER_IMPRESSION_ID,
    );
    expect(mockCancelSubscriptionAction).not.toHaveBeenCalled();
  });

  it("cancels a failed renewal and hands the cheaper plan to checkout", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [failedRenewal()],
    } as never);
    mockCancelSubscriptionAction.mockResolvedValue({
      canceled: true,
      cancelAtPeriodEnd: false,
      alreadyScheduled: false,
    } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        ...validInput,
        offerImpressionId: OFFER_IMPRESSION_ID,
        offerTiming: "now",
      }),
    ).resolves.toEqual({
      scheduled: false,
      timing: "now",
      checkoutRequired: true,
      fromTier: "pro-plus",
      toTier: "pro",
      toPlan: "pro-monthly-plan",
      targetAmountDollars: 25,
      currency: "usd",
    });

    // The plain cancellation stops retries, voids the renewal invoice, and
    // records the reason; it must refuse anything but an immediate cancel.
    expect(mockCancelSubscriptionAction).toHaveBeenCalledWith(
      { cancellationReason: validInput.cancellationReason },
      {
        immediateRetentionDowngrade: { surface: "cancel_subscription_dialog" },
      },
    );
    // Nothing is scheduled, and the reason is not marked as retained: the
    // cheaper plan exists only once checkout completes.
    expect(mockCreateSchedule).not.toHaveBeenCalled();
    expect(mockCreateInvoicePreview).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferAccepted,
      expect.objectContaining({
        retention_offer: "downgrade",
        downgrade_offer_timing: "now",
        subscription_status: "past_due",
        to_plan: "pro-monthly-plan",
        downgrade_offer_impression_id: OFFER_IMPRESSION_ID,
        $insert_id: `${PAID_FUNNEL_EVENTS.retentionOfferAccepted}:downgrade:now:sub_pp`,
      }),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionDowngradeScheduled,
      expect.anything(),
    );
  });

  it("accepts the switch from a failed Ultra renewal notice without a survey", async () => {
    mockEvaluateRenewalSwitch.mockResolvedValue({
      eligible: true,
      evaluation: {
        subscription: {
          id: "sub_ultra",
          tier: "ultra",
          plan: "ultra-monthly-plan",
          status: "past_due",
        },
        downgrade: {
          eligible: true,
          timing: "now",
          target: { tier: "pro-plus", lookupKey: "pro-plus-monthly-plan" },
        },
        downgradeTarget: {
          priceId: "price_pro_plus",
          lookupKey: "pro-plus-monthly-plan",
          unitAmountDollars: 60,
          currency: "usd",
        },
      },
    } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        renewalSwitchSurface: "chat_notice",
        offerTiming: "now",
      }),
    ).resolves.toMatchObject({
      checkoutRequired: true,
      toPlan: "pro-plus-monthly-plan",
    });
    // The record says what happened; it never invents customer feedback.
    expect(mockCancelSubscriptionAction).toHaveBeenCalledWith(
      {
        cancellationReason: expect.objectContaining({
          reasonDetails: expect.stringContaining("[Automatic note]"),
        }),
      },
      { immediateRetentionDowngrade: { surface: "chat_notice" } },
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferAccepted,
      expect.objectContaining({
        surface: "chat_notice",
        source: "failed_renewal",
        from_tier: "ultra",
        to_tier: "pro-plus",
      }),
    );
  });

  it.each([
    ["the offer no longer applies", "chat_notice"],
    ["the surface is unknown", "somewhere_else"],
  ])(
    "cancels nothing from a renewal notice when %s",
    async (_label, surface) => {
      mockEvaluateRenewalSwitch.mockResolvedValue({
        eligible: false,
        reason: "account_suspended",
      } as never);
      const { default: downgradeSubscriptionAction } =
        await import("../downgrade-subscription");

      await expect(
        downgradeSubscriptionAction({
          renewalSwitchSurface: surface as "chat_notice",
          offerTiming: "now",
        }),
      ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
      expect(mockCancelSubscriptionAction).not.toHaveBeenCalled();
    },
  );

  it("reports no acceptance when the failed renewal cannot be canceled", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [{ ...failedRenewal(), status: "unpaid" }],
    } as never);
    mockCancelSubscriptionAction.mockRejectedValue(
      new Error(BILLING_ERRORS.retentionOfferUnavailable) as never,
    );
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({ ...validInput, offerTiming: "now" }),
    ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferAccepted,
      expect.anything(),
    );
  });

  it("keeps a renewal awaiting authentication out of the immediate switch", async () => {
    // A requested cancellation leaves this renewal open, which would block the
    // cheaper plan's checkout and leave the customer with no plan.
    mockListSubscriptions.mockResolvedValue({
      data: [failedRenewal("requires_action")],
    } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({ ...validInput, offerTiming: "now" }),
    ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "retention_downgrade_rejected",
      expect.objectContaining({ reason: "unpaid_renewal_unresolved" }),
    );
    expect(mockCancelSubscriptionAction).not.toHaveBeenCalled();
    expect(mockCreateSchedule).not.toHaveBeenCalled();
  });

  it.each([
    ["a period-end offer after the renewal failed", "past_due", undefined],
    ["an immediate offer after the renewal was paid", "active", "now"],
  ] as const)(
    "refuses %s instead of changing what was accepted",
    async (_case, status, offerTiming) => {
      mockListSubscriptions.mockResolvedValue({
        data: [
          status === "past_due"
            ? failedRenewal()
            : proPlusSubscription({ status }),
        ],
      } as never);
      const { default: downgradeSubscriptionAction } =
        await import("../downgrade-subscription");

      await expect(
        downgradeSubscriptionAction({
          ...validInput,
          ...(offerTiming && { offerTiming }),
        }),
      ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
      expect(mockPostHogWarn).toHaveBeenCalledWith(
        "retention_downgrade_rejected",
        expect.objectContaining({ reason: "offer_timing_changed" }),
      );
      expect(mockCancelSubscriptionAction).not.toHaveBeenCalled();
      expect(mockCreateSchedule).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
    },
  );

  it("drops a malformed impression id without blocking the switch", async () => {
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        ...validInput,
        offerImpressionId: "not-a-uuid",
      }),
    ).resolves.toMatchObject({ scheduled: true });
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionDowngradeScheduled,
      expect.objectContaining({ downgrade_offer_impression_id: undefined }),
    );
  });

  it("refuses a switch when the plan does not include enough usage, even under a price reason", async () => {
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        cancellationReason: {
          reasonCategory: "too_expensive",
          reasonSubcategory: "insufficient_included_usage",
          reasonDetails: "Paying more than it is worth for the usage",
        },
      }),
    ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
    expect(mockCreateSchedule).not.toHaveBeenCalled();
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "retention_downgrade_rejected",
      expect.objectContaining({ reason: "insufficient_included_usage" }),
    );
  });

  it("releases the bare schedule when configuring the phases fails", async () => {
    mockUpdateSchedule.mockRejectedValue(
      new Error("stripe update failed") as never,
    );
    mockReleaseSchedule.mockResolvedValue({ id: "sub_sched_1" } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(downgradeSubscriptionAction(validInput)).rejects.toThrow(
      "stripe update failed",
    );
    expect(mockReleaseSchedule).toHaveBeenCalledWith("sub_sched_1");
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "cancellationReasons.recordRetentionOfferAccepted",
      expect.anything(),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalled();
  });

  it("replaces an already attached schedule instead of stacking one", async () => {
    mockReleaseSchedule.mockResolvedValue({ id: "sub_sched_old" } as never);
    mockListSubscriptions.mockResolvedValue({
      data: [proPlusSubscription({ schedule: "sub_sched_old" })],
    } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(downgradeSubscriptionAction(validInput)).rejects.toThrow(
      BILLING_ERRORS.retentionOfferUnavailable,
    );
    expect(mockCreateSchedule).not.toHaveBeenCalled();
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "retention_downgrade_rejected",
      expect.objectContaining({ reason: "downgrade_already_scheduled" }),
    );
  });

  it("keeps the pause available when the target price lookup fails", async () => {
    mockListPrices.mockRejectedValue(new Error("stripe down") as never);
    const { evaluateRetentionOffersForUser } =
      await import("@/lib/billing/retention-offer-evaluation");

    const evaluation = await evaluateRetentionOffersForUser({
      userId: "user_123",
      stripeCustomerId: "cus_123",
      reasonCategory: "too_expensive",
    });

    expect(evaluation.downgrade).toEqual({
      eligible: false,
      reason: "no_downgrade_target",
    });
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "retention_downgrade_target_price_lookup_failed",
      expect.objectContaining({ lookup_key: "pro-monthly-plan" }),
    );
  });

  it.each(["missing_feature", "switched_tool"] as const)(
    "schedules a downgrade for %s under the standard policy",
    async (reasonCategory) => {
      const { default: downgradeSubscriptionAction } =
        await import("../downgrade-subscription");
      await expect(
        downgradeSubscriptionAction({
          cancellationReason: {
            reasonCategory,
            reasonSubcategory: "missing_capability",
            reasonDetails: "I need a feature this plan does not include",
          },
        }),
      ).resolves.toMatchObject({ scheduled: true, toTier: "pro" });
      expect(mockCreateSchedule).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses non-price reasons under the explicit price policy", async () => {
    mockDowngradePolicy.mockReturnValue({
      state: "enabled",
      reasonPolicy: "price_reasons",
    } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        cancellationReason: {
          reasonCategory: "missing_feature",
          reasonSubcategory: "missing_capability",
          reasonDetails: "I need a feature this plan does not include",
        },
      }),
    ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);
    expect(mockCreateSchedule).not.toHaveBeenCalled();
  });

  it("refuses usage-limit reasons and a disabled policy", async () => {
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(
      downgradeSubscriptionAction({
        cancellationReason: {
          reasonCategory: "hit_usage_limits",
          reasonSubcategory: "insufficient_included_usage",
          reasonDetails: "Ran out of usage",
        },
      }),
    ).rejects.toThrow(BILLING_ERRORS.retentionOfferUnavailable);

    mockDowngradePolicy.mockReturnValue({
      state: "disabled",
      reasonPolicy: "all_reasons",
    } as never);
    await expect(downgradeSubscriptionAction(validInput)).rejects.toThrow(
      BILLING_ERRORS.retentionOfferUnavailable,
    );

    expect(mockCreateSchedule).not.toHaveBeenCalled();
  });

  it("refuses Pro, which has no cheaper paid tier", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        proPlusSubscription({
          items: {
            data: [
              {
                id: "si_pro",
                quantity: 1,
                current_period_end: PERIOD_END_SECONDS,
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                  unit_amount: 2500,
                  currency: "usd",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
        }),
      ],
    } as never);
    const { default: downgradeSubscriptionAction } =
      await import("../downgrade-subscription");

    await expect(downgradeSubscriptionAction(validInput)).rejects.toThrow(
      BILLING_ERRORS.retentionOfferUnavailable,
    );
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "retention_downgrade_rejected",
      expect.objectContaining({ reason: "no_downgrade_target" }),
    );
    expect(mockCreateSchedule).not.toHaveBeenCalled();
  });

  describe("renewal charge preview", () => {
    function previewInvoice(overrides: Record<string, unknown> = {}) {
      return {
        currency: "usd",
        amount_due: 2750,
        lines: {
          has_more: false,
          data: [
            {
              quantity: 1,
              period: {
                start: PERIOD_END_SECONDS,
                end: PERIOD_END_SECONDS + 30 * 86_400,
              },
              pricing: { price_details: { price: "price_pro" } },
              parent: {
                type: "subscription_item_details",
                subscription_item_details: { proration: false },
              },
            },
          ],
        },
        ...overrides,
      };
    }

    async function preview(
      subscriptionOverrides: Record<string, unknown> = {},
    ) {
      mockListSubscriptions.mockResolvedValue({
        data: [proPlusSubscription(subscriptionOverrides)],
      } as never);
      const { evaluateRetentionOffersForUser, previewDowngradeRenewalCharge } =
        await import("@/lib/billing/retention-offer-evaluation");
      const evaluation = await evaluateRetentionOffersForUser({
        userId: "user_123",
        stripeCustomerId: "cus_123",
        reasonCategory: "not_using_enough",
        reasonSubcategory: "too_expensive_low_frequency",
      });
      return previewDowngradeRenewalCharge({
        stripeCustomerId: "cus_123",
        subscription: evaluation.subscription,
        target: evaluation.downgradeTarget!,
      });
    }

    it("uses Stripe's amount for the renewal on the cheaper price", async () => {
      mockCreateInvoicePreview.mockResolvedValue(previewInvoice() as never);

      await expect(preview()).resolves.toEqual({
        status: "verified",
        charge: {
          amountDollars: 27.5,
          currency: "usd",
          chargeAt: PERIOD_END_SECONDS * 1000,
        },
      });
      expect(mockCreateInvoicePreview).toHaveBeenCalledWith(
        {
          customer: "cus_123",
          subscription: "sub_pp",
          subscription_details: {
            items: [{ id: "si_pp", price: "price_pro", quantity: 1 }],
            proration_behavior: "none",
          },
        },
        { timeout: 4_000, maxNetworkRetries: 0 },
      );
      expect(mockCreateSchedule).not.toHaveBeenCalled();
      expect(mockUpdateSubscription).not.toHaveBeenCalled();
    });

    it.each([
      ["currency_mismatch", { currency: "eur" }],
      [
        "tax_incomplete",
        {
          automatic_tax: { enabled: true, status: "requires_location_inputs" },
        },
      ],
      [
        "cycle_date_mismatch",
        {
          lines: {
            has_more: false,
            data: [
              {
                ...previewInvoice().lines.data[0],
                period: {
                  start: PERIOD_END_SECONDS + 86_400,
                  end: PERIOD_END_SECONDS + 31 * 86_400,
                },
              },
            ],
          },
        },
      ],
      [
        "target_line_mismatch",
        {
          lines: {
            has_more: false,
            data: [
              {
                ...previewInvoice().lines.data[0],
                pricing: { price_details: { price: "price_pro_plus" } },
              },
            ],
          },
        },
      ],
    ])("falls back to the regular rate on %s", async (reason, overrides) => {
      mockCreateInvoicePreview.mockResolvedValue(
        previewInvoice(overrides) as never,
      );

      await expect(preview()).resolves.toEqual({
        status: "unavailable",
        reason,
      });
    });

    describe("wall-clock limit", () => {
      beforeEach(() => {
        jest.useFakeTimers();
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      it("falls back to the regular rate when Stripe's preview never settles", async () => {
        // A trickling body or stalled transport never trips Stripe's
        // per-request inactivity timeout.
        mockCreateInvoicePreview.mockReturnValue(new Promise(() => {}));
        let settled = false;
        const result = preview().finally(() => {
          settled = true;
        });

        await jest.advanceTimersByTimeAsync(3_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toEqual({
          status: "unavailable",
          reason: "preview_failed",
        });
        expect(jest.getTimerCount()).toBe(0);
      });

      it("clears the limit once Stripe returns the preview", async () => {
        mockCreateInvoicePreview.mockResolvedValue(previewInvoice() as never);

        await expect(preview()).resolves.toMatchObject({
          status: "verified",
        });
        expect(jest.getTimerCount()).toBe(0);
      });
    });

    it("skips the preview when a subscription discount would not carry over", async () => {
      await expect(preview({ discounts: ["di_1"] })).resolves.toEqual({
        status: "unavailable",
        reason: "subscription_discount",
      });
      expect(mockCreateInvoicePreview).not.toHaveBeenCalled();
    });
  });
});
