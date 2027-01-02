import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import {
  HACKERAI_PRO_20_MONTHLY_PRICE_ID,
  HACKERAI_PRO_29_MONTHLY_PRICE_ID,
  PRO_29_MONTHLY_INCLUDED_USAGE_POINTS,
} from "@/lib/billing/included-usage";
import {
  PAID_FUNNEL_EVENTS,
  billingPaymentRecoveryInsertId,
  cancellationCompletionInsertId,
} from "@/lib/analytics/paid-funnel";

const mockConstructEvent = jest.fn();
const mockListCheckoutSessions = jest.fn();
const mockRetrieveCustomer = jest.fn();
const mockRetrieveSubscription = jest.fn();
const mockUpdateSubscription = jest.fn();
const mockListSubscriptions = jest.fn();
const mockListStripeEvents = jest.fn();
const mockRetrieveInvoice = jest.fn();
const mockPayInvoice = jest.fn();
const mockVoidInvoice = jest.fn();
const mockUpdateInvoice = jest.fn();
const mockListInvoiceLineItems = jest.fn();
const mockRetrievePaymentIntent = jest.fn();
const mockRetrieveCharge = jest.fn();
const mockRetrievePrice = jest.fn();
const mockListInvoicePayments = jest.fn();
const mockListRefunds = jest.fn();
const mockCreateRefund = jest.fn();
const mockListMemberships = jest.fn();
const mockConvexMutation = jest.fn();
const mockConvexQuery = jest.fn();
const mockFreezeRateLimitBucketForDelinquency = jest.fn();
const mockResetRateLimitBucketAfterPayment = jest.fn();
const mockRestoreAnnualAllowanceSchedule = jest.fn();
const mockStashTierChangeBucketState = jest.fn();
const mockApplyProratedTierChangeBucket = jest.fn();
const mockRenewTeamSeats = jest.fn();
const mockTakeTeamSeats = jest.fn();
const mockAddTeamSeats = jest.fn();
const mockClearTeamPaidPeriod = jest.fn();
const mockPostHogEvent = jest.fn();
const mockPostHogInfo = jest.fn();
const mockPostHogWarn = jest.fn();
const mockPostHogError = jest.fn();
const mockPostHogFlush = jest.fn();
const mockGetReferralRewardConfig = jest.fn();
const mockHasActiveSuspensionForUser = jest.fn();

jest.mock("next/server", () => ({
  after: jest.fn((callback: () => void) => callback()),
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      json: async () => body,
    })),
  },
}));

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    checkout: { sessions: { list: mockListCheckoutSessions } },
    webhooks: {
      constructEvent: mockConstructEvent,
    },
    events: { list: mockListStripeEvents },
    customers: {
      retrieve: mockRetrieveCustomer,
    },
    subscriptions: {
      retrieve: mockRetrieveSubscription,
      update: mockUpdateSubscription,
      list: mockListSubscriptions,
    },
    invoices: {
      retrieve: mockRetrieveInvoice,
      pay: mockPayInvoice,
      voidInvoice: mockVoidInvoice,
      update: mockUpdateInvoice,
      listLineItems: mockListInvoiceLineItems,
    },
    paymentIntents: {
      retrieve: mockRetrievePaymentIntent,
    },
    charges: {
      retrieve: mockRetrieveCharge,
    },
    prices: {
      retrieve: mockRetrievePrice,
    },
    invoicePayments: { list: mockListInvoicePayments },
    refunds: { list: mockListRefunds, create: mockCreateRefund },
  },
}));

jest.mock("@/app/api/workos", () => ({
  workos: {
    userManagement: {
      listOrganizationMemberships: mockListMemberships,
    },
  },
}));

jest.mock("@/lib/db/convex-client", () => ({
  isConvexOutcomeUnknownError: jest.requireActual<
    typeof import("@/lib/db/convex-client")
  >("@/lib/db/convex-client").isConvexOutcomeUnknownError,
  getConvexClient: () => ({
    mutation: mockConvexMutation,
    query: mockConvexQuery,
  }),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    extraUsage: {
      checkAndMarkWebhook: "extraUsage.checkAndMarkWebhook",
    },
    referrals: {
      awardConversionReward: "referrals.awardConversionReward",
      setReferralCodesPaidEligibility:
        "referrals.setReferralCodesPaidEligibility",
      recordReferralCheckoutSession: "referrals.recordReferralCheckoutSession",
    },
    unitEconomics: {
      recordRevenueEvent: "unitEconomics.recordRevenueEvent",
      recordPaidStartMix: "unitEconomics.recordPaidStartMix",
      recordPaidStartEvent: "unitEconomics.recordPaidStartEvent",
    },
    cancellationReasons: {
      markCancellationReversed: "cancellationReasons.markCancellationReversed",
      recordCancellation: "cancellationReasons.recordCancellation",
      completeCancellationReason:
        "cancellationReasons.completeCancellationReason",
      markCancellationCompleted:
        "cancellationReasons.markCancellationCompleted",
    },
    involuntaryChurn: {
      recordEvent: "involuntaryChurn.recordEvent",
    },
    checkoutRecovery: {
      enqueue: "checkoutRecovery.enqueue",
    },
    renewalSwitchEmails: {
      enqueue: "renewalSwitchEmails.enqueue",
    },
    topCustomerEmails: {
      enqueue: "topCustomerEmails.enqueue",
    },
    subscriptionPauses: {
      markPauseEffective: "subscriptionPauses.markPauseEffective",
      getActivePauseForUser: "subscriptionPauses.getActivePauseForUser",
      claimResume: "subscriptionPauses.claimResume",
      authorizeResumeSideEffect: "subscriptionPauses.authorizeResumeSideEffect",
      markResumeSucceeded: "subscriptionPauses.markResumeSucceeded",
    },
  },
}));

jest.mock("@/lib/rate-limit", () => ({
  freezeRateLimitBucketForDelinquency: mockFreezeRateLimitBucketForDelinquency,
  resetRateLimitBucketAfterPayment: mockResetRateLimitBucketAfterPayment,
  restoreAnnualAllowanceSchedule: mockRestoreAnnualAllowanceSchedule,
  stashTierChangeBucketState: mockStashTierChangeBucketState,
  applyProratedTierChangeBucket: mockApplyProratedTierChangeBucket,
  renewTeamSeats: mockRenewTeamSeats,
  takeTeamSeats: mockTakeTeamSeats,
  addTeamSeats: mockAddTeamSeats,
  clearTeamPaidPeriod: mockClearTeamPaidPeriod,
  TEAM_SEAT_POINTS: 400_000,
}));

const mockEvaluateRenewalSwitchBilling = jest.fn();
jest.mock("@/lib/billing/renewal-switch.server", () => ({
  evaluateRenewalSwitchBilling: mockEvaluateRenewalSwitchBilling,
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: mockPostHogEvent,
    info: mockPostHogInfo,
    warn: mockPostHogWarn,
    error: mockPostHogError,
    flush: mockPostHogFlush,
  },
}));

jest.mock("@/lib/referrals/config", () => ({
  getReferralRewardConfig: mockGetReferralRewardConfig,
}));

jest.mock("@/lib/suspensions", () => ({
  hasActiveSuspensionForUser: mockHasActiveSuspensionForUser,
}));

const mockNewPayerRiskScoringEnabled = jest.fn(() => false);
const mockQueueNewPayerRiskScore = jest.fn(() => Promise.resolve("queued"));
const mockRestartPeriodAfterLateRenewal = jest.fn();
const mockWasRecentlyRestartedFromInvoice = jest.fn();
jest.mock("@/lib/billing/late-renewal-period-restart", () => ({
  restartPeriodAfterLateRenewal: mockRestartPeriodAfterLateRenewal,
  wasRecentlyRestartedFromInvoice: mockWasRecentlyRestartedFromInvoice,
}));
jest.mock("@/lib/billing/new-payer-risk-intake", () => ({
  newPayerRiskScoringEnabled: mockNewPayerRiskScoringEnabled,
  queueNewPayerRiskScore: mockQueueNewPayerRiskScore,
}));
const mockPaymentRiskShadowEnabled = jest.fn(() => false);
const mockObserveAutoReloadPayment = jest.fn<() => Promise<string>>();
jest.mock("@/lib/billing/payment-risk-shadow-intake", () => ({
  paymentRiskShadowEnabled: mockPaymentRiskShadowEnabled,
  observeAutoReloadPayment: mockObserveAutoReloadPayment,
}));

/** Build the request-body and header boundary used by isolated webhook tests. */
function makeWebhookRequest({
  body = "{}",
  signature = "sig_test",
  requestId = null,
}: {
  body?: string;
  signature?: string | null;
  requestId?: string | null;
} = {}) {
  return {
    text: jest.fn().mockResolvedValue(body),
    headers: {
      get: jest.fn((name: string) =>
        name === "stripe-signature"
          ? signature
          : name === "x-vercel-id"
            ? requestId
            : null,
      ),
    },
  } as any;
}

function expandedInvoicePaymentIntent(
  latestCharge: string | null = "ch_payment_failed",
) {
  return {
    id: "pi_payment_failed",
    last_payment_error: {
      code: "card_declined",
      decline_code: "insufficient_funds",
      charge: "ch_payment_failed",
      payment_method: { type: "card" },
    },
    latest_charge: latestCharge,
  };
}

function hydratedPaymentIntent() {
  return {
    ...expandedInvoicePaymentIntent(),
    latest_charge: {
      id: "ch_payment_failed",
      failure_code: "card_declined",
      outcome: {
        type: "issuer_declined",
        reason: "insufficient_funds",
        network_status: "declined_by_network",
        network_decline_code: "51",
        risk_level: "normal",
      },
      payment_method_details: {
        type: "card",
        card: {
          brand: "visa",
          country: "US",
          funding: "debit",
        },
      },
    },
  };
}

function subscriptionInvoiceLine(
  subscriptionId: string,
  priceId: string,
  amount: number,
  quantity?: number,
) {
  return {
    amount,
    ...(quantity !== undefined && { quantity }),
    subscription: subscriptionId,
    parent: {
      type: "subscription_item_details",
      subscription_item_details: {
        subscription: subscriptionId,
        proration: false,
      },
    },
    pricing: {
      price_details: { price: priceId },
    },
  };
}

function mockLateRenewal() {
  const endedAt = 1_788_889_078;
  const paidAt = endedAt + 2050;
  const price = {
    id: "price_pro",
    lookup_key: "pro-monthly-plan",
    unit_amount: 2500,
    recurring: { interval: "month", interval_count: 1 },
    product: { id: "prod_pro", name: "HackerAI Pro", metadata: {} },
  };
  const invoice = {
    id: "in_late",
    customer: "cus_late",
    status: "paid",
    amount_paid: 2500,
    currency: "usd",
    livemode: false,
    billing_reason: "subscription_cycle",
    collection_method: "charge_automatically",
    metadata: {},
    status_transitions: { paid_at: paidAt },
    parent: { subscription_details: { subscription: "sub_late" } },
    lines: {
      data: [
        {
          ...subscriptionInvoiceLine("sub_late", "price_pro", 2500, 1),
          parent: {
            type: "subscription_item_details",
            subscription_item_details: {
              subscription: "sub_late",
              subscription_item: "si_late",
              proration: false,
            },
          },
        },
      ],
      has_more: false,
    },
  };
  const subscription = {
    id: "sub_late",
    customer: "cus_late",
    status: "canceled",
    currency: "usd",
    livemode: false,
    latest_invoice: invoice.id,
    ended_at: endedAt,
    cancellation_details: { reason: "payment_failed" },
    metadata: {},
    items: { data: [{ id: "si_late", quantity: 1, price }] },
  };
  const refund = {
    id: "re_late",
    status: "succeeded",
    amount: 2500,
    currency: "usd",
    charge: "ch_late",
    payment_intent: "pi_late",
    created: paidAt + 1,
    metadata: {
      hackeraiReason: "subscription_payment_after_cancellation",
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId: subscription.id,
    },
  };
  mockConstructEvent.mockReturnValue({
    id: "evt_late",
    type: "invoice.paid",
    created: paidAt,
    data: { object: invoice },
  });
  mockRetrieveCustomer.mockResolvedValue({
    id: "cus_late",
    metadata: { workOSOrganizationId: "org_late" },
  } as never);
  mockListMemberships.mockResolvedValue({
    autoPagination: jest.fn().mockResolvedValue([{ userId: "user_late" }]),
  } as never);
  mockRetrieveSubscription.mockResolvedValue(subscription as never);
  mockRetrieveInvoice.mockResolvedValue(invoice as never);
  mockRetrievePrice.mockResolvedValue(price as never);
  mockListSubscriptions.mockReturnValue([subscription]);
  mockListInvoicePayments.mockResolvedValue({
    data: [
      {
        invoice: invoice.id,
        amount_paid: 2500,
        currency: "usd",
        status_transitions: { paid_at: paidAt },
        payment: { type: "payment_intent", payment_intent: "pi_late" },
      },
    ],
    has_more: false,
  } as never);
  mockRetrievePaymentIntent.mockResolvedValue({
    id: "pi_late",
    status: "succeeded",
    latest_charge: "ch_late",
  } as never);
  mockRetrieveCharge.mockResolvedValue({
    id: "ch_late",
    customer: "cus_late",
    paid: true,
    captured: true,
    disputed: false,
    amount: 2500,
    amount_captured: 2500,
    amount_refunded: 0,
    currency: "usd",
    livemode: false,
  } as never);
  mockListRefunds.mockReturnValue([]);
  mockCreateRefund.mockResolvedValue(refund as never);
  return { invoice, subscription, refund };
}

function mockInvoicePaymentFailedAnalytics({
  invoicePaymentIntent = expandedInvoicePaymentIntent(),
  paymentIntent = hydratedPaymentIntent(),
  paymentIntentError,
  billingReason = "subscription_update",
  invoiceStatus = "open",
  subscriptionStatus,
  eventCreated = 1_782_000_100,
  eventAttempt = 2,
  lookupKey = "pro-plus-monthly-plan",
}: {
  lookupKey?: string;
  eventAttempt?: number;
  invoicePaymentIntent?:
    | ReturnType<typeof expandedInvoicePaymentIntent>
    | ReturnType<typeof hydratedPaymentIntent>
    | null;
  paymentIntent?: ReturnType<typeof hydratedPaymentIntent>;
  paymentIntentError?: Error;
  billingReason?: string;
  invoiceStatus?: string;
  subscriptionStatus?: string;
  eventCreated?: number;
} = {}) {
  mockConstructEvent.mockReturnValue({
    id: "evt_invoice_payment_failed",
    type: "invoice.payment_failed",
    created: eventCreated,
    data: {
      object: {
        id: "in_payment_failed",
        customer: "cus_payment_failed",
        amount_due: 6000,
        amount_remaining: 6000,
        currency: "usd",
        status: invoiceStatus,
        collection_method: "charge_automatically",
        billing_reason: billingReason,
        attempt_count: eventAttempt,
        next_payment_attempt: 1_782_000_000,
        parent: {
          subscription_details: {
            subscription: "sub_payment_failed",
          },
        },
      },
    },
  });
  mockRetrieveCustomer.mockResolvedValue({
    deleted: false,
    id: "cus_payment_failed",
    metadata: {
      workOSOrganizationId: "org_payment_failed",
    },
  } as never);
  mockListMemberships.mockResolvedValue({
    autoPagination: jest
      .fn()
      .mockResolvedValue([{ userId: "user_payment_failed" }]),
  } as never);
  mockRetrieveSubscription.mockResolvedValue({
    id: "sub_payment_failed",
    status: subscriptionStatus,
    metadata: {},
    items: {
      data: [
        {
          quantity: 1,
          price: {
            id: "price_pro_plus",
            lookup_key: lookupKey,
            recurring: { interval: "month", interval_count: 1 },
            product: {
              id: "prod_pro_plus",
              name: "HackerAI Pro Plus",
              metadata: {},
            },
          },
        },
      ],
    },
  } as never);
  mockRetrieveInvoice.mockResolvedValue({
    id: "in_payment_failed",
    customer: "cus_payment_failed",
    amount_due: 6000,
    amount_remaining: 6000,
    currency: "usd",
    status: invoiceStatus,
    collection_method: "charge_automatically",
    billing_reason: billingReason,
    attempt_count: 2,
    next_payment_attempt: 1_782_000_000,
    parent: {
      subscription_details: {
        subscription: "sub_payment_failed",
      },
    },
    payments: {
      data: invoicePaymentIntent
        ? [
            {
              is_default: true,
              payment: {
                type: "payment_intent",
                payment_intent: invoicePaymentIntent,
              },
            },
          ]
        : [],
    },
  } as never);

  mockRetrievePaymentIntent.mockReset();
  if (paymentIntentError) {
    mockRetrievePaymentIntent.mockRejectedValue(paymentIntentError as never);
  } else {
    mockRetrievePaymentIntent.mockResolvedValue(paymentIntent as never);
  }
}

describe("POST /api/subscription/webhook", () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockPostHogWarn.mockReset();
    mockPostHogFlush.mockReset();
    const { after } = await import("next/server");
    jest
      .mocked(after)
      .mockReset()
      .mockImplementation((task) => {
        if (typeof task === "function") task();
      });
    process.env.STRIPE_SUBSCRIPTION_WEBHOOK_SECRET = "whsec_test";
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_key";

    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});

    mockConvexMutation.mockImplementation((mutation) =>
      Promise.resolve(
        mutation === "involuntaryChurn.recordEvent"
          ? {
              inserted: false,
              priorFailureSeen: false,
              recoveryResult: undefined,
            }
          : { alreadyProcessed: false },
      ),
    );
    mockFreezeRateLimitBucketForDelinquency.mockResolvedValue({
      outcome: "applied",
      remainingPoints: 100_000,
      previousAllocationPoints: 250_000,
    } as never);
    mockRestartPeriodAfterLateRenewal
      .mockReset()
      .mockResolvedValue({ kind: "skipped", reason: "not_late" });
    mockWasRecentlyRestartedFromInvoice.mockReset().mockReturnValue(false);
    mockRenewTeamSeats.mockImplementation(async (_orgId, userIds: string[]) =>
      userIds.map(() => ({
        outcome: "applied",
        recoveredFromPaymentFailure: false,
      })),
    );
    mockResetRateLimitBucketAfterPayment.mockResolvedValue({
      outcome: "applied",
      recoveredFromPaymentFailure: false,
    } as never);
    mockRestoreAnnualAllowanceSchedule.mockResolvedValue("applied" as never);
    mockStashTierChangeBucketState.mockResolvedValue({} as never);
    mockApplyProratedTierChangeBucket.mockResolvedValue(null as never);
    mockGetReferralRewardConfig.mockReturnValue({
      enabled: false,
      referrerRewardDollars: 0,
    });
    mockPayInvoice.mockResolvedValue({ status: "paid" } as never);
    mockVoidInvoice.mockResolvedValue({ status: "void" } as never);
    mockUpdateInvoice.mockResolvedValue({} as never);
    mockUpdateSubscription.mockResolvedValue({} as never);
    mockListStripeEvents.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.STRIPE_SUBSCRIPTION_WEBHOOK_SECRET;
    delete process.env.CONVEX_SERVICE_ROLE_KEY;
  });

  it("leaves fraud events for their own endpoint", async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: "evt_dispute",
      type: "charge.dispute.created",
      data: { object: { id: "dp_test" } },
    });

    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockConvexMutation).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "records only bounded unhandled body context (valid correlation %s)",
    async (valid) => {
      jest.replaceProperty(process, "env", {
        ...process.env,
        VERCEL_GIT_COMMIT_SHA: valid ? "a".repeat(40) : "PRIVATE_BUILD",
      });
      const requestId = "iad1::bodyqa-1794168000000-abcdef123456";
      const req = makeWebhookRequest({
        body: "PRIVATE_BODY",
        signature: "PRIVATE_SIGNATURE",
        requestId: valid ? requestId : "PRIVATE_REQUEST",
      });
      const failure = new Error("PRIVATE_ERROR");
      req.text.mockRejectedValueOnce(failure);
      const { POST } = await import("../route");
      await expect(POST(req)).rejects.toBe(failure);
      expect(req.text).toHaveBeenCalledTimes(1);
      expect(mockConstructEvent).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalled();
      expect(mockPostHogWarn).toHaveBeenCalledWith(
        "subscription_webhook_failure_context",
        {
          diagnostic_version: 1,
          webhook_phase: "read_body",
          ...(valid
            ? { request_id: requestId, web_build_commit: "a".repeat(40) }
            : {}),
        },
      );
      expect(JSON.stringify(mockPostHogWarn.mock.calls)).not.toContain(
        "PRIVATE",
      );
    },
  );

  it.each(["warn", "schedule", "flush"])(
    "preserves the original thrown value if optional %s fails",
    async (failedObserver) => {
      const failure = new Error("PRIVATE_ORIGINAL");
      const req = makeWebhookRequest();
      req.text.mockRejectedValueOnce(failure);
      const { after } = await import("next/server");
      const observerFailure = () => {
        throw new Error("PRIVATE_OBSERVER");
      };
      if (failedObserver === "warn")
        mockPostHogWarn.mockImplementationOnce(observerFailure);
      if (failedObserver === "schedule")
        jest.mocked(after).mockImplementationOnce(observerFailure);
      if (failedObserver === "flush")
        mockPostHogFlush.mockImplementationOnce(observerFailure);
      const { POST } = await import("../route");
      await expect(POST(req)).rejects.toBe(failure);
      expect(mockPostHogWarn).toHaveBeenCalledWith(
        "subscription_webhook_failure_context",
        expect.objectContaining({ webhook_phase: "read_body" }),
      );
      if (failedObserver !== "warn") expect(after).toHaveBeenCalledTimes(1);
      if (failedObserver === "flush")
        expect(mockPostHogFlush).toHaveBeenCalledTimes(1);
      expect(mockConvexMutation).not.toHaveBeenCalled();
    },
  );

  it("does not consume fulfillment idempotency for unrelated payment intents", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_unrelated",
      type: "payment_intent.succeeded",
      data: { object: { id: "pi_unrelated" } },
    });
    mockListCheckoutSessions.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalled();
  });

  it("requests retry for checkout lookup failures without consuming fulfillment or logging payment data", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_retry",
      type: "payment_intent.payment_failed",
      data: { object: { id: "pi_retry" } },
    });
    mockListCheckoutSessions.mockRejectedValue(
      new Error("PRIVATE payment details") as never,
    );
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(500);
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(JSON.stringify(mockPostHogWarn.mock.calls)).not.toContain("PRIVATE");
  });

  it("rejects invalid signatures with a sanitized warning before side effects", async () => {
    const rawBody =
      '{"id":"evt_test_reset_001","metadata":{"label":"über","userId":"user_secret"}}';
    const expectedPayloadBytes = new TextEncoder().encode(rawBody).byteLength;
    const rawSignature =
      "t=1782534490,v1=24cdc6311e7ea9669746b0e1cd1e8ac53b51ad96070e7919be7172b1dc1e9f30";
    const signatureError = Object.assign(
      new Error("No signatures found matching the expected signature"),
      {
        type: "StripeSignatureVerificationError",
        header: rawSignature,
        payload: rawBody,
      },
    );
    mockConstructEvent.mockImplementation(() => {
      throw signatureError;
    });

    const { POST } = await import("../route");

    const response = await POST(
      makeWebhookRequest({ body: rawBody, signature: rawSignature }),
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: "Webhook signature verification failed" });
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      "[Subscription Webhook] Signature verification failed",
      expect.objectContaining({
        event: "stripe_webhook_signature_verification_failed",
        webhook: "subscription",
        route: "/api/subscription/webhook",
        payload_bytes: expectedPayloadBytes,
        signature_header_present: true,
        signature_timestamp: 1782534490,
        signature_has_v1: true,
        error_type: "StripeSignatureVerificationError",
      }),
    );

    const logFields = (console.warn as jest.Mock).mock.calls[0][1];
    const serializedLogFields = JSON.stringify(logFields);
    expect(serializedLogFields).not.toContain(rawBody);
    expect(serializedLogFields).not.toContain(rawSignature);
    expect(serializedLogFields).not.toContain("user_secret");
    expect(serializedLogFields).not.toContain(
      "24cdc6311e7ea9669746b0e1cd1e8ac53b51ad96070e7919be7172b1dc1e9f30",
    );
  });

  it("passes on a promotions decline and records analytics for an expired checkout", async () => {
    const expiredEvent = {
      id: "evt_checkout_expired",
      type: "checkout.session.expired",
      created: 1_790_000_000,
      livemode: false,
      data: {
        object: {
          id: "cs_expired",
          mode: "subscription",
          status: "expired",
          payment_status: "unpaid",
          customer: "cus_expired",
          success_url: "https://app.example.test/?checkout=success",
          created: 1_789_900_000,
          expires_at: 1_790_000_000,
          consent: { promotions: "opt_out" },
          consent_collection: { promotions: "auto" },
          livemode: false,
          metadata: {
            checkoutType: "new_subscription",
            userId: "user_expired",
            requestedPlan: "pro-monthly-plan",
          },
        },
      },
    };
    mockConstructEvent.mockReturnValue(expiredEvent);
    mockConvexMutation.mockResolvedValueOnce({
      queued: false,
      reason: "consent_declined",
    });

    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledTimes(1);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "checkoutRecovery.enqueue",
      expect.objectContaining({
        sessionId: "cs_expired",
        userId: "user_expired",
        promotionsConsent: "opt_out",
        customerId: "cus_expired",
        requestedPlan: "pro-monthly-plan",
        appUrl: "https://app.example.test",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ userId: "user_expired" }),
    );

    // Ask Stripe to retry rather than lose the decline.
    mockConvexMutation.mockReset();
    mockConvexMutation.mockRejectedValueOnce(new Error("convex down"));
    expect((await POST(makeWebhookRequest())).status).toBe(500);
  });

  it("ignores non-subscription Checkout sessions before shared webhook idempotency", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_extra_usage_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_extra_usage",
          mode: "payment",
          payment_status: "paid",
          metadata: {
            type: "extra_usage_purchase",
            userId: "user_extra_usage",
          },
        },
      },
    });

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalled();
  });

  it("carries the HAC-46 assignment into checkout success analytics", async () => {
    const experimentMetadata = {
      pricingExperimentKey: "hac46-pro-monthly-29-pricing",
      pricingExperimentVariant: "test",
      pricingExperimentPriceLookupKey: "pro-monthly-plan-29-experiment",
    };
    mockConstructEvent.mockReturnValue({
      id: "evt_checkout_hac46",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_hac46",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 2900,
          currency: "usd",
          customer: "cus_hac46",
          subscription: "sub_hac46",
          metadata: {
            userId: "user_hac46",
            workOSOrganizationId: "org_hac46",
            requestedPlan: "pro-monthly-plan",
            checkoutAttemptId: "ca_hac46_123",
            checkoutType: "new_subscription",
            ...experimentMetadata,
          },
        },
      },
    });
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_hac46",
      metadata: experimentMetadata,
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_pro_29",
              lookup_key: "pro-monthly-plan-29-experiment",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro",
                name: "HackerAI Pro",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "checkout_succeeded",
      expect.objectContaining({
        userId: "user_hac46",
        experiment_key: "hac46-pro-monthly-29-pricing",
        experiment_variant: "test",
        "$feature/hac46-pro-monthly-29-pricing": "test",
        plan: "pro-monthly-plan-29-experiment",
        requested_plan: "pro-monthly-plan",
        stripe_price_lookup_key: "pro-monthly-plan-29-experiment",
        displayed_amount_dollars: 29,
        charged_amount_dollars: 29,
        stripe_price_id: "price_pro_29",
      }),
    );
  });

  it.each(["succeeded", "pending"])(
    "reconciles a late renewal with a %s refund without granting benefits or recovered MRR",
    async (status) => {
      const { refund } = mockLateRenewal();
      mockCreateRefund.mockResolvedValue({ ...refund, status } as never);
      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockCreateRefund).toHaveBeenCalledTimes(1);
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "referrals.setReferralCodesPaidEligibility",
        expect.anything(),
      );
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "unitEconomics.recordRevenueEvent",
        expect.objectContaining({
          entityId: "user_late",
          grossRevenueDollars: 25,
          mrrDollars: undefined,
          description: "late_payment_after_cancellation",
        }),
      );
      expect(mockPostHogEvent).not.toHaveBeenCalledWith(
        PAID_FUNNEL_EVENTS.billingPaymentRecovered,
        expect.anything(),
      );
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        "billing_late_payment_reconciled",
        expect.objectContaining({
          reconciliation_status:
            status === "succeeded" ? "refunded" : "refund_pending",
          stripe_refund_id: refund.id,
        }),
      );
    },
  );

  it.each(["customer", "subscription"])(
    "retries a late renewal after a failed %s lookup",
    async (lookup) => {
      mockLateRenewal();
      if (lookup === "customer")
        mockRetrieveCustomer.mockRejectedValueOnce(
          new Error("unavailable") as never,
        );
      else
        mockRetrieveSubscription.mockRejectedValueOnce(
          new Error("unavailable") as never,
        );
      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest())).rejects.toThrow();
      expect(mockCreateRefund).not.toHaveBeenCalled();
      const marks = mockConvexMutation.mock.calls.filter(
        ([mutation, args]) =>
          mutation === "extraUsage.checkAndMarkWebhook" &&
          !(args as { checkOnly?: boolean }).checkOnly,
      );
      expect(marks).toHaveLength(0);
    },
  );

  it.each(["failed", "canceled", "requires_action"])(
    "flags a %s late-payment refund for support",
    async (status) => {
      const { refund } = mockLateRenewal();
      mockConstructEvent.mockReturnValue({
        id: "evt_refund_update",
        type: "refund.updated",
        data: { object: { ...refund, status } },
      });
      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockPostHogError).toHaveBeenCalledWith(
        "billing_late_payment_requires_manual_reconciliation",
        expect.objectContaining({
          stripe_refund_id: refund.id,
          reconciliation_reason: `refund_${status}`,
        }),
      );
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "unitEconomics.recordRevenueEvent",
        expect.anything(),
      );
    },
  );

  it("flags a renewal paid after requested cancellation without refunding or restoring credits", async () => {
    const { subscription } = mockLateRenewal();
    subscription.cancellation_details.reason = "cancellation_requested";
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockCreateRefund).not.toHaveBeenCalled();
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_late_payment_requires_manual_reconciliation",
      expect.objectContaining({
        reconciliation_reason: "payment_after_non_payment_failure_cancellation",
      }),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.billingPaymentRecovered,
      expect.anything(),
    );
  });

  it("keeps unhandled phases request-local while preserving failed review writes and retry", async () => {
    const { subscription, invoice } = mockLateRenewal();
    subscription.cancellation_details.reason = "cancellation_requested";
    const invoiceFailure = new Error("Stripe unavailable");
    mockUpdateInvoice.mockRejectedValueOnce(invoiceFailure as never);
    const { POST } = await import("../route");
    let rejectBody!: (error: Error) => void;
    const bodyRequest = makeWebhookRequest({
      requestId: "iad1::bodyqa-1794168000000-abcdef123456",
    });
    bodyRequest.text.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectBody = reject;
        }),
    );
    const bodyFailure = new Error("PRIVATE_BODY_FAILURE");
    const pendingBody = expect(POST(bodyRequest)).rejects.toBe(bodyFailure);
    await expect(
      POST(
        makeWebhookRequest({
          requestId: "iad1::invqa-1794168000000-abcdef123456",
        }),
      ),
    ).rejects.toBe(invoiceFailure);
    rejectBody(bodyFailure);
    await pendingBody;
    const context = mockPostHogWarn.mock.calls.filter(
      ([event]) => event === "subscription_webhook_failure_context",
    );
    expect(context).toEqual([
      [
        "subscription_webhook_failure_context",
        expect.objectContaining({
          webhook_phase: "invoice_paid",
          request_id: "iad1::invqa-1794168000000-abcdef123456",
        }),
      ],
      [
        "subscription_webhook_failure_context",
        expect.objectContaining({
          webhook_phase: "read_body",
          request_id: "iad1::bodyqa-1794168000000-abcdef123456",
        }),
      ],
    ]);
    expect(JSON.stringify(context)).not.toContain("PRIVATE");
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.checkAndMarkWebhook",
      expect.not.objectContaining({ checkOnly: true }),
    );
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockUpdateInvoice).toHaveBeenLastCalledWith(invoice.id, {
      metadata: {
        hackeraiLatePaymentReview: "required",
        hackeraiLatePaymentReviewReason:
          "payment_after_non_payment_failure_cancellation",
        hackeraiLatePaymentReviewOwner: "billing-support",
      },
    });
    expect(mockCreateRefund).not.toHaveBeenCalled();
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
  });

  it("retains an unresolved paid invoice even when its user membership is missing", async () => {
    const { invoice } = mockLateRenewal();
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([]),
    } as never);
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockUpdateInvoice).toHaveBeenCalledWith(invoice.id, {
      metadata: expect.objectContaining({
        hackeraiLatePaymentReview: "required",
        hackeraiLatePaymentReviewReason: "paid_invoice_without_resolved_user",
      }),
    });
    expect(mockCreateRefund).not.toHaveBeenCalled();
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
  });

  it("does not queue a delayed delivery of a payment made before cancellation", async () => {
    const { invoice, subscription } = mockLateRenewal();
    invoice.status_transitions.paid_at = subscription.ended_at - 1;
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockUpdateInvoice).not.toHaveBeenCalled();
    expect(mockCreateRefund).not.toHaveBeenCalled();
  });

  it("queues a post-cancellation payment on an older invoice without refunding it", async () => {
    const { invoice, subscription } = mockLateRenewal();
    subscription.latest_invoice = "in_newer";
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockUpdateInvoice).toHaveBeenCalledWith(invoice.id, {
      metadata: expect.objectContaining({
        hackeraiLatePaymentReview: "required",
      }),
    });
    expect(mockCreateRefund).not.toHaveBeenCalled();
  });

  it("leaves compensated late payments for manual review", async () => {
    const { subscription } = mockLateRenewal();
    mockListSubscriptions.mockReturnValue([
      subscription,
      {
        id: "sub_replacement",
        status: "trialing",
        created: subscription.ended_at + 1,
      },
    ]);
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockCreateRefund).not.toHaveBeenCalled();
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_late_payment_requires_manual_reconciliation",
      expect.objectContaining({
        reconciliation_reason: "replacement_subscription_exists",
      }),
    );
  });

  it("retries an uncertain refund without marking the webhook complete", async () => {
    const { refund } = mockLateRenewal();
    mockCreateRefund.mockRejectedValueOnce(
      new Error("connection reset") as never,
    );
    const { POST } = await import("../route");
    await expect(POST(makeWebhookRequest())).rejects.toThrow(
      "connection reset",
    );
    const marks = mockConvexMutation.mock.calls.filter(
      ([mutation, args]) =>
        mutation === "extraUsage.checkAndMarkWebhook" &&
        !(args as { checkOnly?: boolean }).checkOnly,
    );
    expect(marks).toHaveLength(0);
    // The first request may already have created the refund. A durable lookup
    // prevents repeating it even after Stripe's idempotency cache expires.
    mockListRefunds.mockReturnValue([refund]);
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockCreateRefund).toHaveBeenCalledTimes(1);
  });

  it("records late-payment refund accounting without legacy Charge.invoice", async () => {
    const { refund } = mockLateRenewal();
    mockConstructEvent.mockReturnValue({
      id: "evt_late_refund",
      type: "refund.created",
      data: { object: refund },
    });
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.objectContaining({
        entityId: "user_late",
        grossRevenueDollars: -25,
        stripeInvoiceId: "in_late",
        stripeSubscriptionId: "sub_late",
      }),
    );
  });

  it("records mismatched managed refund attribution for manual review", async () => {
    const { refund } = mockLateRenewal();
    mockConstructEvent.mockReturnValue({
      id: "evt_late_refund",
      type: "refund.created",
      data: {
        object: {
          ...refund,
          metadata: { ...refund.metadata, stripeSubscriptionId: "sub_other" },
        },
      },
    });
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_late_payment_requires_manual_reconciliation",
      expect.objectContaining({
        stripe_refund_id: refund.id,
        reconciliation_reason: "refund_attribution_mismatch",
      }),
    );
    expect(mockPostHogFlush).toHaveBeenCalled();
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.checkAndMarkWebhook",
      { serviceKey: "service_key", eventId: "evt_late_refund" },
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.anything(),
    );
  });

  it("records HAC-46 subscription refunds as negative contribution", async () => {
    const experimentMetadata = {
      pricingExperimentKey: "hac46-pro-monthly-29-pricing",
      pricingExperimentVariant: "test",
      pricingExperimentPriceLookupKey: "pro-monthly-plan-29-experiment",
    };
    mockConstructEvent.mockReturnValue({
      id: "evt_refund_hac46",
      type: "refund.created",
      data: {
        object: {
          id: "re_hac46",
          status: "succeeded",
          amount: 2900,
          currency: "usd",
          created: 1_788_000_000,
          charge: "ch_hac46",
          payment_intent: "pi_hac46",
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_hac46",
      customer: "cus_hac46",
      invoice: "in_hac46",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_hac46",
      customer: "cus_hac46",
      parent: {
        subscription_details: { subscription: "sub_hac46" },
      },
      lines: {
        has_more: true,
        data: [
          {
            amount: 0,
            subscription: null,
            parent: {
              type: "invoice_item_details",
              invoice_item_details: {
                subscription: null,
                proration: false,
              },
            },
            pricing: {
              price_details: { price: "price_unrelated_addon" },
            },
          },
        ],
      },
    } as never);
    mockListInvoiceLineItems.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield {
          amount: 0,
          subscription: null,
          parent: {
            type: "invoice_item_details",
            invoice_item_details: {
              subscription: null,
              proration: false,
            },
          },
          pricing: {
            price_details: { price: "price_unrelated_addon" },
          },
        };
        yield {
          amount: 2900,
          subscription: "sub_hac46",
          parent: {
            type: "subscription_item_details",
            subscription_item_details: {
              subscription: "sub_hac46",
              proration: false,
            },
          },
          pricing: {
            price_details: { price: "price_pro_29" },
          },
        };
      },
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_hac46",
      deleted: false,
      metadata: { workOSOrganizationId: "org_hac46" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_hac46" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_hac46",
      metadata: experimentMetadata,
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_pro_plus_60",
              lookup_key: "pro-plus-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro_plus",
                name: "HackerAI Pro+",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockRetrievePrice.mockResolvedValue({
      id: "price_pro_29",
      lookup_key: "pro-monthly-plan-29-experiment",
      recurring: { interval: "month", interval_count: 1 },
      product: "prod_pro",
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockListInvoiceLineItems).toHaveBeenCalledWith("in_hac46", {
      limit: 100,
    });
    expect(mockRetrievePrice).toHaveBeenCalledWith("price_pro_29");
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.objectContaining({
        entityType: "user",
        entityId: "user_hac46",
        grossRevenueDollars: -29,
        netRevenueDollars: -29,
        stripePriceId: "price_pro_29",
        plan: "pro-monthly-plan-29-experiment",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "subscription_refunded",
      expect.objectContaining({
        userId: "user_hac46",
        subscription_tier: "pro",
        experiment_key: "hac46-pro-monthly-29-pricing",
        experiment_variant: "test",
        refund_amount_dollars: 29,
        charged_amount_dollars: -29,
        stripe_refund_id: "re_hac46",
        stripe_price_lookup_key: "pro-monthly-plan-29-experiment",
      }),
    );
  });

  it("ignores refunds whose status is null", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_refund_null_status",
      type: "refund.updated",
      data: {
        object: {
          id: "re_null_status",
          status: null,
          amount: 2900,
          currency: "usd",
          charge: "ch_null_status",
        },
      },
    });

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockRetrieveCharge).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.anything(),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "subscription_refunded",
      expect.anything(),
    );
  });

  it("attributes a renewal refund to the plan when used seat allowance was charged on it", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_refund_team",
      type: "refund.created",
      data: {
        object: {
          id: "re_team",
          status: "succeeded",
          amount: 9000,
          currency: "usd",
          created: 1_788_000_000,
          charge: "ch_team",
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_team",
      customer: "cus_team",
      invoice: "in_team",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_team",
      customer: "cus_team",
      parent: { subscription_details: { subscription: "sub_team" } },
      lines: {
        data: [
          {
            ...subscriptionInvoiceLine("sub_team", "price_one_off", 1000, 1),
            metadata: { type: "seat_usage_adjustment" },
          },
          subscriptionInvoiceLine("sub_team", "price_team", 8000, 2),
        ],
      },
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_team",
      deleted: false,
      metadata: { workOSOrganizationId: "org_team" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_team" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_team",
      metadata: {},
      items: {
        data: [
          {
            quantity: 2,
            price: {
              id: "price_team",
              lookup_key: "team-monthly-plan",
              product: { id: "prod_team", name: "HackerAI Team", metadata: {} },
            },
          },
        ],
      },
    } as never);
    mockRetrievePrice.mockResolvedValue({
      id: "price_team",
      lookup_key: "team-monthly-plan",
      recurring: { interval: "month", interval_count: 1 },
      product: "prod_team",
    } as never);

    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);

    expect(mockConvexMutation).toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.objectContaining({
        netRevenueDollars: -90,
        stripePriceId: "price_team",
      }),
    );
  });

  it("skips a partial refund on a mixed subscription and add-on invoice", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_refund_mixed_invoice",
      type: "refund.created",
      data: {
        object: {
          id: "re_mixed_invoice",
          status: "succeeded",
          amount: 500,
          currency: "usd",
          charge: "ch_mixed_invoice",
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_mixed_invoice",
      customer: "cus_mixed_invoice",
      invoice: "in_mixed_invoice",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_mixed_invoice",
      customer: "cus_mixed_invoice",
      parent: {
        subscription_details: { subscription: "sub_mixed_invoice" },
      },
      lines: {
        data: [
          subscriptionInvoiceLine("sub_mixed_invoice", "price_pro_29", 2900),
          {
            amount: 500,
            subscription: null,
            parent: {
              type: "invoice_item_details",
              invoice_item_details: {
                subscription: null,
                proration: false,
              },
            },
            pricing: {
              price_details: { price: "price_addon" },
            },
          },
        ],
      },
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_mixed_invoice",
      deleted: false,
      metadata: { workOSOrganizationId: "org_mixed_invoice" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([{ userId: "user_mixed_invoice" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_mixed_invoice",
      metadata: {},
      items: {
        data: [
          {
            price: {
              id: "price_pro_29",
              lookup_key: "pro-monthly-plan-29-experiment",
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockRetrievePrice).not.toHaveBeenCalled();
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "subscription_refund_attribution_unavailable",
      expect.objectContaining({
        stripe_refund_id: "re_mixed_invoice",
        stripe_invoice_id: "in_mixed_invoice",
        stripe_subscription_id: "sub_mixed_invoice",
        refund_amount_dollars: 5,
        billable_line_count: 2,
        target_subscription_line_count: 1,
        requires_manual_reconciliation: true,
      }),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.anything(),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "subscription_refunded",
      expect.anything(),
    );
  });

  it("retries HAC-46 refunds when the historical invoice Price is unavailable", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_refund_hac46_retry",
      type: "refund.created",
      data: {
        object: {
          id: "re_hac46_retry",
          status: "succeeded",
          amount: 2900,
          currency: "usd",
          charge: "ch_hac46_retry",
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_hac46_retry",
      customer: "cus_hac46_retry",
      invoice: "in_hac46_retry",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_hac46_retry",
      customer: "cus_hac46_retry",
      parent: {
        subscription_details: { subscription: "sub_hac46_retry" },
      },
      lines: {
        data: [
          {
            amount: 2900,
            subscription: "sub_hac46_retry",
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                subscription: "sub_hac46_retry",
                proration: false,
              },
            },
            pricing: {
              price_details: { price: "price_pro_29" },
            },
          },
        ],
      },
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_hac46_retry",
      deleted: false,
      metadata: { workOSOrganizationId: "org_hac46_retry" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_retry" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_hac46_retry",
      metadata: {},
      items: {
        data: [
          {
            price: {
              id: "price_pro_plus_60",
              lookup_key: "pro-plus-monthly-plan",
            },
          },
        ],
      },
    } as never);
    mockRetrievePrice.mockRejectedValue(new Error("Stripe unavailable"));

    const { POST } = await import("../route");

    await expect(POST(makeWebhookRequest())).rejects.toThrow(
      "Stripe unavailable",
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.anything(),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "subscription_refunded",
      expect.anything(),
    );
    expect(
      mockConvexMutation.mock.calls.filter(
        ([mutation]) => mutation === "extraUsage.checkAndMarkWebhook",
      ),
    ).toHaveLength(1);
  });

  it("skips refunds without a line for the refunded subscription", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_refund_missing_subscription_line",
      type: "refund.created",
      data: {
        object: {
          id: "re_missing_subscription_line",
          status: "succeeded",
          amount: 2900,
          currency: "usd",
          charge: "ch_missing_subscription_line",
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_missing_subscription_line",
      customer: "cus_missing_subscription_line",
      invoice: "in_missing_subscription_line",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_missing_subscription_line",
      customer: "cus_missing_subscription_line",
      parent: {
        subscription_details: {
          subscription: "sub_missing_subscription_line",
        },
      },
      lines: {
        data: [
          {
            amount: 2900,
            subscription: "sub_different",
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                subscription: "sub_different",
                proration: false,
              },
            },
            pricing: {
              price_details: { price: "price_different" },
            },
          },
        ],
      },
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_missing_subscription_line",
      deleted: false,
      metadata: { workOSOrganizationId: "org_missing_subscription_line" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([{ userId: "user_missing_subscription_line" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_missing_subscription_line",
      metadata: {},
      items: {
        data: [
          {
            price: {
              id: "price_current",
              lookup_key: "pro-monthly-plan",
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockRetrievePrice).not.toHaveBeenCalled();
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "subscription_refund_attribution_unavailable",
      expect.objectContaining({
        stripe_refund_id: "re_missing_subscription_line",
        stripe_invoice_id: "in_missing_subscription_line",
        stripe_subscription_id: "sub_missing_subscription_line",
        billable_line_count: 1,
        target_subscription_line_count: 0,
        requires_manual_reconciliation: true,
      }),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.anything(),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "subscription_refunded",
      expect.anything(),
    );
  });

  it("skips legacy PentestGPT invoices before resolving the old product as a HackerAI tier", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_legacy",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_legacy",
          customer: "cus_legacy",
          amount_paid: 2000,
          currency: "usd",
          billing_reason: "subscription_cycle",
          parent: {
            subscription_details: {
              subscription: "sub_legacy",
            },
          },
          status_transitions: {
            paid_at: 1_719_504_000,
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_legacy",
      metadata: {
        userId: "b8c832c4-3e1e-4a76-89c1-28a5b4f56302",
      },
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockRetrieveCustomer).toHaveBeenCalledWith("cus_legacy");
    expect(mockRetrieveSubscription).not.toHaveBeenCalled();
    expect(mockListMemberships).not.toHaveBeenCalled();
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      "[Subscription Webhook] invoice.paid: skipping legacy customer invoice in_legacy for customer cus_legacy",
    );
    expect(mockConvexMutation).toHaveBeenNthCalledWith(
      1,
      "extraUsage.checkAndMarkWebhook",
      {
        serviceKey: "service_key",
        eventId: "evt_invoice_paid_legacy",
        checkOnly: true,
      },
    );
    expect(mockConvexMutation).toHaveBeenNthCalledWith(
      2,
      "extraUsage.checkAndMarkWebhook",
      {
        serviceKey: "service_key",
        eventId: "evt_invoice_paid_legacy",
      },
    );
  });

  it.each([
    ["rate rejection", new Error('{"code":"TooManyWrites"}'), true, false],
    [
      "repeated rate rejection",
      new Error('{"code":"TooManyWrites"}'),
      true,
      true,
    ],
    [
      "lost reply",
      Object.assign(new Error('{"code":"TooManyWrites"}'), {
        name: "TimeoutError",
      }),
      false,
      true,
    ],
    ["application error", new Error('{"code":"Other"}'), false, true],
  ] as const)(
    "acknowledges a handled invoice after a marker %s",
    async (_, failure, retry, exhausted) => {
      mockConstructEvent.mockReturnValue({
        id: "evt_marker",
        type: "invoice.paid",
        data: {
          object: {
            id: "in_marker",
            customer: "cus_marker",
            amount_paid: 2000,
            currency: "usd",
            billing_reason: "subscription_cycle",
            parent: { subscription_details: { subscription: "sub_marker" } },
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_marker",
        metadata: { userId: "b8c832c4-3e1e-4a76-89c1-28a5b4f56302" },
      } as never);
      mockConvexMutation
        .mockResolvedValueOnce({ alreadyProcessed: false } as never)
        .mockRejectedValueOnce(failure as never);
      if (retry && exhausted)
        mockConvexMutation.mockRejectedValueOnce(failure as never);
      const { POST } = await import("../route");
      const response = await POST(makeWebhookRequest());
      expect(response.status).toBe(200);
      expect(mockRetrieveCustomer).toHaveBeenCalledTimes(1);
      const marker = [
        "extraUsage.checkAndMarkWebhook",
        { serviceKey: "service_key", eventId: "evt_marker" },
      ];
      expect(mockConvexMutation.mock.calls.slice(1)).toEqual(
        retry ? [marker, marker] : [marker],
      );
      expect(console.error).toHaveBeenCalledTimes(exhausted ? 1 : 0);
    },
  );

  it("skips old PentestGPT subscription products even after the customer has WorkOS metadata", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_migrated_legacy",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_migrated_legacy",
          customer: "cus_migrated",
          amount_paid: 2000,
          currency: "usd",
          billing_reason: "subscription_cycle",
          parent: {
            subscription_details: {
              subscription: "sub_legacy",
            },
          },
          status_transitions: {
            paid_at: 1_719_504_000,
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_migrated",
      metadata: {
        workOSOrganizationId: "org_migrated",
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_current" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_legacy",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_legacy",
              lookup_key: "pro-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_legacy",
                name: "PentestGPT Pro Subscription",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockRetrieveSubscription).toHaveBeenCalledWith("sub_legacy", {
      expand: ["items.data.price", "items.data.price.product"],
    });
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "subscription_started",
      expect.anything(),
    );
    expect(console.info).toHaveBeenCalledWith(
      "[Subscription Webhook] invoice.paid: skipping legacy PentestGPT subscription sub_legacy for invoice in_migrated_legacy",
    );
  });

  it.each([
    "incomplete",
    "incomplete_expired",
    "past_due",
    "canceled",
    "unpaid",
    "paused",
  ] as const)(
    "skips paid invoice side effects for a non-entitled %s subscription",
    async (subscriptionStatus) => {
      mockGetReferralRewardConfig.mockReturnValue({
        enabled: true,
        referrerRewardDollars: 10,
      });
      mockConstructEvent.mockReturnValue({
        id: `evt_invoice_paid_${subscriptionStatus}`,
        type: "invoice.paid",
        data: {
          object: {
            id: `in_${subscriptionStatus}`,
            customer: "cus_terminal",
            amount_paid: 2500,
            currency: "usd",
            billing_reason: "subscription_cycle",
            parent: {
              subscription_details: {
                subscription: "sub_terminal",
              },
            },
            lines: {
              data: [
                subscriptionInvoiceLine("sub_terminal", "price_pro", 2500),
              ],
            },
            status_transitions: {
              paid_at: 1_784_456_277,
            },
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_terminal",
        metadata: {
          workOSOrganizationId: "org_terminal",
        },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_terminal" }]),
      } as never);
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_terminal",
        status: subscriptionStatus,
        latest_invoice: `in_${subscriptionStatus}`,
        canceled_at: subscriptionStatus === "canceled" ? 1_784_285_151 : null,
        ended_at: 1_784_285_151,
        metadata: {},
        items: {
          data: [
            {
              quantity: 1,
              current_period_end: 1_786_900_800,
              price: {
                id: "price_pro",
                lookup_key: "pro-monthly-plan",
                recurring: { interval: "month", interval_count: 1 },
                product: {
                  id: "prod_pro",
                  name: "HackerAI Pro",
                  metadata: {},
                },
              },
            },
          ],
        },
      } as never);

      const { POST } = await import("../route");

      const response = await POST(makeWebhookRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ received: true });
      expect(mockPostHogWarn).toHaveBeenCalledWith(
        "billing_invoice_paid_ineligible_subscription_skipped",
        expect.objectContaining({
          event: "billing_invoice_paid_ineligible_subscription_skipped",
          userId: "user_terminal",
          user_ids: ["user_terminal"],
          org_id: "org_terminal",
          stripe_customer_id: "cus_terminal",
          stripe_subscription_id: "sub_terminal",
          stripe_invoice_id: `in_${subscriptionStatus}`,
          stripe_latest_invoice_id: `in_${subscriptionStatus}`,
          subscription_status: subscriptionStatus,
          skip_reason: "subscription_not_entitled",
          billing_reason: "subscription_cycle",
          amount_paid_dollars: 25,
          requires_manual_reconciliation: true,
        }),
      );
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockApplyProratedTierChangeBucket).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "referrals.setReferralCodesPaidEligibility",
        expect.anything(),
      );
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "unitEconomics.recordRevenueEvent",
        expect.anything(),
      );
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "involuntaryChurn.recordEvent",
        expect.objectContaining({
          stripeEventId: `evt_invoice_paid_${subscriptionStatus}`,
          stripeEventType: "invoice.paid",
          stripeInvoiceId: `in_${subscriptionStatus}`,
          invoicePaidEligible: false,
        }),
      );
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.checkAndMarkWebhook",
        {
          serviceKey: "service_key",
          eventId: `evt_invoice_paid_${subscriptionStatus}`,
        },
      );
    },
  );

  it("does not restore benefits when an older invoice is paid", async () => {
    mockGetReferralRewardConfig.mockReturnValue({
      enabled: true,
      referrerRewardDollars: 10,
    });
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_old",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_old",
          customer: "cus_old_invoice",
          amount_paid: 2500,
          currency: "usd",
          billing_reason: "subscription_cycle",
          parent: {
            subscription_details: {
              subscription: "sub_old_invoice",
            },
          },
          lines: {
            data: [
              subscriptionInvoiceLine("sub_old_invoice", "price_pro", 2500),
            ],
          },
          status_transitions: {
            paid_at: 1_784_456_277,
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_old_invoice",
      metadata: {
        workOSOrganizationId: "org_old_invoice",
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([{ userId: "user_old_invoice" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_old_invoice",
      status: "active",
      latest_invoice: "in_current",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            current_period_end: 1_786_900_800,
            price: {
              id: "price_pro",
              lookup_key: "pro-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro",
                name: "HackerAI Pro",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "billing_invoice_paid_ineligible_subscription_skipped",
      expect.objectContaining({
        event: "billing_invoice_paid_ineligible_subscription_skipped",
        userId: "user_old_invoice",
        user_ids: ["user_old_invoice"],
        org_id: "org_old_invoice",
        stripe_customer_id: "cus_old_invoice",
        stripe_subscription_id: "sub_old_invoice",
        stripe_invoice_id: "in_old",
        stripe_latest_invoice_id: "in_current",
        subscription_status: "active",
        skip_reason: "invoice_not_current",
        requires_manual_reconciliation: true,
      }),
    );
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    expect(mockApplyProratedTierChangeBucket).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "referrals.setReferralCodesPaidEligibility",
      expect.anything(),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.anything(),
    );
  });

  describe("renewal paid from the customer's credit balance", () => {
    const periodStart = 1_790_000_000;
    const periodEnd = periodStart + 30 * 24 * 60 * 60;
    const paidAt = periodStart + 60;

    function mockCreditCoveredRenewal({
      team = false,
      members = ["user_credit"],
      metadata = { userId: "user_credit", workOSOrganizationId: "org_credit" },
      invoice: invoiceOverrides = {},
      line: lineOverrides = {},
    }: {
      team?: boolean;
      members?: readonly string[];
      metadata?: Record<string, string>;
      invoice?: Record<string, unknown>;
      line?: Record<string, unknown>;
    } = {}) {
      const invoice = {
        id: "in_credit",
        customer: "cus_credit",
        status: "paid",
        total: 2500,
        amount_paid: 0,
        amount_due: 0,
        amount_remaining: 0,
        starting_balance: -4000,
        ending_balance: -1500,
        currency: "usd",
        billing_reason: "subscription_cycle",
        collection_method: "charge_automatically",
        metadata: {},
        parent: { subscription_details: { subscription: "sub_credit" } },
        lines: {
          data: [
            {
              ...subscriptionInvoiceLine("sub_credit", "price_pro", 2500, 1),
              period: { start: periodStart, end: periodEnd },
              ...lineOverrides,
            },
          ],
          has_more: false,
        },
        status_transitions: { paid_at: paidAt },
        ...invoiceOverrides,
      };
      mockConstructEvent.mockReturnValue({
        id: "evt_credit",
        type: "invoice.paid",
        created: paidAt,
        data: { object: invoice },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_credit",
        metadata: { workOSOrganizationId: "org_credit" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue(members.map((userId) => ({ userId }))),
      } as never);
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_credit",
        customer: "cus_credit",
        status: "active",
        latest_invoice: "in_credit",
        metadata,
        items: {
          data: [
            {
              quantity: 1,
              current_period_start: periodStart,
              current_period_end: periodEnd,
              price: {
                id: "price_pro",
                lookup_key: team ? "team-monthly-plan" : "pro-monthly-plan",
                unit_amount: 2500,
                recurring: { interval: "month", interval_count: 1 },
                product: {
                  id: "prod_pro",
                  name: team ? "HackerAI Team" : "HackerAI Pro",
                  metadata: {},
                },
              },
            },
          ],
        },
      } as never);
    }

    it.each([
      ["multiple active members", { members: ["user_credit", "user_other"] }],
      ["a different member", { members: ["user_other"] }],
      ["missing payer metadata", { metadata: {} }],
      [
        "another organization",
        {
          metadata: {
            userId: "user_credit",
            workOSOrganizationId: "org_other",
          },
        },
      ],
    ] as const)(
      "skips an ambiguous personal renewal with %s",
      async (_, overrides) => {
        mockCreditCoveredRenewal(overrides);
        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);
        expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      },
    );

    it("refreshes all Team members and forgets last cycle's vacant seats for a credit-balance Team renewal", async () => {
      mockCreditCoveredRenewal({
        team: true,
        members: ["user_team_1", "user_team_2"],
        metadata: { workOSOrganizationId: "org_credit" },
        invoice: {
          total: 5000,
          starting_balance: -8000,
          ending_balance: -3000,
        },
        line: {
          quantity: 2,
          amount: 5000,
        },
      });
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_credit",
        customer: "cus_credit",
        status: "active",
        latest_invoice: "in_credit",
        metadata: { workOSOrganizationId: "org_credit" },
        items: {
          data: [
            {
              quantity: 2,
              current_period_start: periodStart,
              current_period_end: periodEnd,
              price: {
                id: "price_pro",
                lookup_key: "team-monthly-plan",
                unit_amount: 2500,
                recurring: { interval: "month", interval_count: 1 },
                product: {
                  id: "prod_team",
                  name: "HackerAI Team",
                  metadata: {},
                },
              },
            },
          ],
        },
      } as never);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockRenewTeamSeats).toHaveBeenCalledTimes(1);
      expect(mockRenewTeamSeats).toHaveBeenCalledWith(
        "org_credit",
        ["user_team_1", "user_team_2"],
        {
          subscriptionId: "sub_credit",
          invoiceId: "in_credit",
          occurredAtMs: paidAt * 1000,
        },
        periodEnd,
        undefined,
      );
      expect(mockRestartPeriodAfterLateRenewal).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "unitEconomics.recordRevenueEvent",
        expect.anything(),
      );
    });

    it.each([
      {
        name: "seat-reduction proration credits cover the renewal",
        amounts: { total: -3000, amount_paid: 0, ending_balance: -3000 },
      },
      {
        name: "a seat credit reduced for used allowance covers the renewal",
        usedAllowance: 1000,
        amounts: { total: -2000, amount_paid: 0, ending_balance: -2000 },
      },
      {
        name: "a seat credit reduced for used allowance leaves a balance to pay",
        usedAllowance: 4000,
        amounts: { total: 1000, amount_paid: 1000, ending_balance: 0 },
      },
    ])(
      "refreshes Team members when $name",
      async ({ usedAllowance, amounts }) => {
        const priorProrationStart = periodStart - 20 * 24 * 60 * 60;
        mockCreditCoveredRenewal({
          team: true,
          members: ["user_team_1", "user_team_2"],
          metadata: { workOSOrganizationId: "org_credit" },
          invoice: {
            amount_due: amounts.amount_paid,
            amount_remaining: 0,
            starting_balance: 0,
            ...amounts,
            lines: {
              data: [
                // Stripe lists pending items ahead of the renewal, and gives this
                // one its own one-off Price.
                ...(usedAllowance
                  ? [
                      {
                        amount: usedAllowance,
                        quantity: 1,
                        metadata: { type: "seat_usage_adjustment" },
                        parent: {
                          type: "invoice_item_details",
                          invoice_item_details: {
                            subscription: "sub_credit",
                            proration: false,
                          },
                        },
                        pricing: { price_details: { price: "price_one_off" } },
                        period: {
                          start: priorProrationStart,
                          end: periodStart,
                        },
                      },
                    ]
                  : []),
                {
                  ...subscriptionInvoiceLine(
                    "sub_credit",
                    "price_pro",
                    5000,
                    2,
                  ),
                  period: { start: periodStart, end: periodEnd },
                },
                {
                  ...subscriptionInvoiceLine(
                    "sub_credit",
                    "price_pro",
                    -10000,
                    5,
                  ),
                  parent: {
                    type: "subscription_item_details",
                    subscription_item_details: {
                      subscription: "sub_credit",
                      proration: true,
                    },
                  },
                  period: { start: priorProrationStart, end: periodStart },
                },
                {
                  ...subscriptionInvoiceLine(
                    "sub_credit",
                    "price_pro",
                    2000,
                    2,
                  ),
                  parent: {
                    type: "subscription_item_details",
                    subscription_item_details: {
                      subscription: "sub_credit",
                      proration: true,
                    },
                  },
                  period: { start: priorProrationStart, end: periodStart },
                },
              ],
              has_more: false,
            },
          },
        });
        mockRetrieveSubscription.mockResolvedValue({
          id: "sub_credit",
          customer: "cus_credit",
          status: "active",
          latest_invoice: "in_credit",
          metadata: { workOSOrganizationId: "org_credit" },
          items: {
            data: [
              {
                quantity: 2,
                current_period_start: periodStart,
                current_period_end: periodEnd,
                price: {
                  id: "price_pro",
                  lookup_key: "team-monthly-plan",
                  unit_amount: 2500,
                  recurring: { interval: "month", interval_count: 1 },
                  product: {
                    id: "prod_team",
                    name: "HackerAI Team",
                    metadata: {},
                  },
                },
              },
            ],
          },
        } as never);

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);

        expect(mockRenewTeamSeats).toHaveBeenCalledWith(
          "org_credit",
          ["user_team_1", "user_team_2"],
          expect.objectContaining({ invoiceId: "in_credit" }),
          periodEnd,
          undefined,
        );
      },
    );

    it("skips a credit-covered Team renewal when subscription org metadata does not match", async () => {
      mockCreditCoveredRenewal({
        team: true,
        members: ["user_team_1", "user_team_2"],
        metadata: { workOSOrganizationId: "org_other" },
      });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockRenewTeamSeats).not.toHaveBeenCalled();
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockPostHogInfo).toHaveBeenCalledWith(
        "billing_customer_balance_renewal_not_applicable",
        expect.objectContaining({
          stripe_invoice_id: "in_credit",
          skip_reason: "unverified_team_organization",
        }),
      );
    });

    it("asks Stripe to retry when a Team renewal cannot reach Redis", async () => {
      mockCreditCoveredRenewal({
        team: true,
        members: ["user_team_1", "user_team_2"],
        metadata: { workOSOrganizationId: "org_credit" },
        invoice: {
          total: 5000,
          starting_balance: -8000,
          ending_balance: -3000,
        },
        line: {
          quantity: 2,
          amount: 5000,
        },
      });
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_credit",
        customer: "cus_credit",
        status: "active",
        latest_invoice: "in_credit",
        metadata: { workOSOrganizationId: "org_credit" },
        items: {
          data: [
            {
              quantity: 2,
              current_period_start: periodStart,
              current_period_end: periodEnd,
              price: {
                id: "price_pro",
                lookup_key: "team-monthly-plan",
                unit_amount: 2500,
                recurring: { interval: "month", interval_count: 1 },
                product: {
                  id: "prod_team",
                  name: "HackerAI Team",
                  metadata: {},
                },
              },
            },
          ],
        },
      } as never);

      mockRenewTeamSeats.mockRejectedValueOnce(new Error("redis down"));

      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest())).rejects.toThrow("redis down");
    });

    it("refreshes the allowance for the current period", async () => {
      mockCreditCoveredRenewal();

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledTimes(1);
      expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledWith(
        "user_credit",
        "pro",
        {
          subscriptionId: "sub_credit",
          invoiceId: "in_credit",
          occurredAtMs: paidAt * 1000,
        },
        periodEnd,
        undefined,
      );
      expect(mockPostHogInfo).toHaveBeenCalledWith(
        "billing_customer_balance_renewal_reset",
        expect.objectContaining({
          stripe_invoice_id: "in_credit",
          stripe_subscription_id: "sub_credit",
          total_dollars: 25,
        }),
      );
      expect(mockRestartPeriodAfterLateRenewal).not.toHaveBeenCalled();
      // No cash was collected, so no revenue is recorded for the credit.
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "unitEconomics.recordRevenueEvent",
        expect.anything(),
      );
    });

    it.each([
      {
        name: "a partly discounted renewal",
        invoice: { total: 2000, ending_balance: -2000 },
        line: {},
        reason: "line_not_full_price_renewal",
      },
      {
        name: "a prorated line",
        invoice: {},
        line: {
          parent: {
            type: "subscription_item_details",
            subscription_item_details: {
              subscription: "sub_credit",
              proration: true,
            },
          },
        },
        reason: "line_not_full_price_renewal",
      },
      {
        name: "a renewal for an earlier period",
        invoice: {},
        line: { period: { start: periodStart - 2_592_000, end: periodStart } },
        reason: "period_not_current",
      },
    ])("keeps skipping $name", async ({ invoice, line, reason }) => {
      mockCreditCoveredRenewal({ invoice, line });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockPostHogInfo).toHaveBeenCalledWith(
        "billing_customer_balance_renewal_not_applicable",
        expect.objectContaining({
          stripe_invoice_id: "in_credit",
          skip_reason: reason,
        }),
      );
    });

    it("keeps skipping a zero-dollar renewal without a credit balance", async () => {
      mockCreditCoveredRenewal({
        invoice: { total: 0, starting_balance: 0, ending_balance: 0 },
      });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockPostHogInfo).not.toHaveBeenCalledWith(
        expect.stringMatching(/^billing_customer_balance_renewal/),
        expect.anything(),
      );
    });
  });

  describe("payment risk shadow intake", () => {
    // A synthetic personal auto-reload invoice: one-off, no subscription.
    const autoReloadEvent = {
      id: "evt_auto_reload",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_reload1",
          customer: "cus_reload",
          amount_paid: 1_000,
          currency: "usd",
          parent: null,
          metadata: { type: "extra_usage_auto_reload", userId: "user_reload" },
          status_transitions: { paid_at: 1_719_504_000 },
        },
      },
    };

    beforeEach(() => {
      mockPaymentRiskShadowEnabled.mockReturnValue(false);
    });

    it("observes after responding, and a failure leaves the webhook's outcome unchanged", async () => {
      mockConstructEvent.mockReturnValue(autoReloadEvent);
      mockPaymentRiskShadowEnabled.mockReturnValue(true);
      mockObserveAutoReloadPayment.mockRejectedValue(new Error("down"));
      const deferred: Array<() => unknown> = [];
      const { after } = await import("next/server");
      jest.mocked(after).mockImplementation((task) => {
        if (typeof task === "function") deferred.push(task);
      });
      const { POST } = await import("../route");

      const response = await POST(makeWebhookRequest());

      // Responded and marked processed before any observation ran, so a
      // failure cannot cause a Stripe retry.
      expect(response.status).toBe(200);
      expect(mockObserveAutoReloadPayment).not.toHaveBeenCalled();
      expect(mockConvexMutation).toHaveBeenLastCalledWith(
        "extraUsage.checkAndMarkWebhook",
        { serviceKey: "service_key", eventId: "evt_auto_reload" },
      );

      await Promise.all(deferred.map((task) => task()));
      expect(mockObserveAutoReloadPayment).toHaveBeenCalledWith({
        invoiceId: "in_reload1",
        source: "live",
      });
      expect(console.warn).toHaveBeenCalledWith(
        "[Payment risk shadow] Intake failed",
      );
    });

    it("observes nothing while the switch is off", async () => {
      mockConstructEvent.mockReturnValue(autoReloadEvent);
      const { POST } = await import("../route");

      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      expect(mockObserveAutoReloadPayment).not.toHaveBeenCalled();
    });
  });

  describe("late renewal period restart", () => {
    const oldPeriodEnd = 1_785_000_000;
    const restartedPeriodEnd = 1_786_200_000;
    const creditIdentity = {
      subscriptionId: "sub_pro_20",
      invoiceId: "in_pro_20",
      occurredAtMs: 1_782_000_000_000,
    };
    const subscriptionEndingAt = (
      periodEnd: number,
      latestInvoice = "in_pro_20",
      plan: "pro" | "team" = "pro",
    ) => ({
      id: "sub_pro_20",
      status: "active",
      latest_invoice: latestInvoice,
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            current_period_end: periodEnd,
            price:
              plan === "team"
                ? {
                    id: "price_team",
                    lookup_key: "team-monthly-plan",
                    recurring: { interval: "month", interval_count: 1 },
                  }
                : {
                    id: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
                    lookup_key: null,
                    recurring: { interval: "month", interval_count: 1 },
                    product: {
                      id: "prod_hackerai_pro",
                      name: "HackerAI Pro",
                      metadata: {},
                    },
                  },
          },
        ],
      },
    });

    function arrangeRecoveredRenewal({
      latestInvoice,
      plan,
    }: { latestInvoice?: string; plan?: "pro" | "team" } = {}) {
      const subscription = subscriptionEndingAt(
        oldPeriodEnd,
        latestInvoice,
        plan,
      );
      mockConstructEvent.mockReturnValue({
        id: "evt_invoice_paid_late",
        type: "invoice.paid",
        data: {
          object: {
            id: "in_pro_20",
            customer: "cus_pro_20",
            amount_paid: 2000,
            currency: "usd",
            billing_reason: "subscription_cycle",
            attempt_count: 6,
            parent: {
              subscription_details: { subscription: "sub_pro_20" },
            },
            lines: {
              data: [
                subscriptionInvoiceLine(
                  "sub_pro_20",
                  subscription.items.data[0].price.id,
                  2000,
                ),
              ],
            },
            status_transitions: { paid_at: 1_782_000_000 },
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_pro_20",
        metadata: { workOSOrganizationId: "org_pro_20" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_pro_20" }]),
      } as never);
      mockRetrieveSubscription.mockResolvedValue(subscription as never);
    }

    it("leaves the billing date alone for a team with only one member", async () => {
      arrangeRecoveredRenewal({ plan: "team" });

      const { POST } = await import("../route");
      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      expect(mockRestartPeriodAfterLateRenewal).not.toHaveBeenCalled();
      expect(mockRenewTeamSeats).toHaveBeenCalledTimes(1);
    });

    it("moves the refilled allowance to the restarted period's deadline", async () => {
      arrangeRecoveredRenewal();
      mockRestartPeriodAfterLateRenewal.mockResolvedValue({
        kind: "restarted",
        subscription: subscriptionEndingAt(restartedPeriodEnd),
        billingMode: "flexible",
        lateSeconds: 14 * 86_400,
        creditCents: 933,
      });

      const { POST } = await import("../route");
      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      // Access is restored on the old deadline first; the same paid invoice
      // then only moves the deadline, so the allowance cannot refill twice.
      expect(mockResetRateLimitBucketAfterPayment.mock.calls).toEqual([
        ["user_pro_20", "pro", creditIdentity, oldPeriodEnd, 200_000],
        ["user_pro_20", "pro", creditIdentity, restartedPeriodEnd, 200_000],
      ]);
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        "billing_late_renewal_period_restarted",
        expect.objectContaining({
          userId: "user_pro_20",
          late_days: 14,
          credit_dollars: 9.33,
          billing_mode: "flexible",
        }),
      );
    });

    it("keeps paid access and flags an outstanding credit when the restart fails for good", async () => {
      arrangeRecoveredRenewal();
      mockRestartPeriodAfterLateRenewal.mockResolvedValue({
        kind: "failed",
        reason: "update: rejected",
        creditOutstanding: true,
        retry: false,
      });

      const { POST } = await import("../route");
      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledTimes(1);
      expect(mockPostHogError).toHaveBeenCalledWith(
        "billing_late_renewal_period_restart_failed",
        expect.objectContaining({
          credit_outstanding: true,
          requires_manual_reconciliation: true,
        }),
      );
    });

    it("asks Stripe to redeliver when the restart outcome is unknown, after restoring access", async () => {
      arrangeRecoveredRenewal();
      mockRestartPeriodAfterLateRenewal.mockResolvedValue({
        kind: "failed",
        reason: "update: stripe unavailable",
        creditOutstanding: true,
        retry: true,
      });

      const { POST } = await import("../route");
      // Unprocessed, so Stripe redelivers: a credit without its anchor reset
      // must converge instead of waiting for a human.
      await expect(POST(makeWebhookRequest())).rejects.toThrow(
        "Late renewal period restart incomplete",
      );
      expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledTimes(1);
      expect(mockPostHogError).toHaveBeenCalledWith(
        "billing_late_renewal_period_restart_failed",
        expect.objectContaining({
          will_retry: true,
          requires_manual_reconciliation: false,
        }),
      );
    });

    it("repairs the deadline when another delivery already restarted the period", async () => {
      arrangeRecoveredRenewal();
      mockRestartPeriodAfterLateRenewal.mockResolvedValue({
        kind: "already_restarted",
        subscription: subscriptionEndingAt(restartedPeriodEnd),
      });

      const { POST } = await import("../route");
      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      // This delivery read the subscription before the other one restarted it.
      expect(mockResetRateLimitBucketAfterPayment).toHaveBeenLastCalledWith(
        "user_pro_20",
        "pro",
        creditIdentity,
        restartedPeriodEnd,
        200_000,
      );
      expect(mockPostHogEvent).not.toHaveBeenCalledWith(
        "billing_late_renewal_period_restarted",
        expect.anything(),
      );
    });

    it("leaves shared subscriptions alone, where the payer cannot be identified", async () => {
      arrangeRecoveredRenewal();
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([
            { userId: "user_pro_20" },
            { userId: "user_other" },
          ]),
      } as never);

      const { POST } = await import("../route");
      await POST(makeWebhookRequest());

      expect(mockRestartPeriodAfterLateRenewal).not.toHaveBeenCalled();
    });

    it("still restores credits when Stripe redelivers the renewal after a classic-mode restart", async () => {
      // The restart's proration invoice is now the subscription's latest.
      arrangeRecoveredRenewal({ latestInvoice: "in_restart_proration" });
      mockWasRecentlyRestartedFromInvoice.mockReturnValue(true);

      const { POST } = await import("../route");
      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledWith(
        "user_pro_20",
        "pro",
        creditIdentity,
        oldPeriodEnd,
        200_000,
      );
    });
  });

  it("resets recovered credits and emits a payment recovery event", async () => {
    const periodEnd = 1_785_000_000;
    const paymentFailureAtMs = 1_781_990_000_000;
    mockResetRateLimitBucketAfterPayment.mockResolvedValueOnce({
      outcome: "applied",
      recoveredFromPaymentFailure: true,
      paymentFailureAtMs,
    } as never);
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_pro_20",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_pro_20",
          customer: "cus_pro_20",
          amount_paid: 2000,
          currency: "usd",
          billing_reason: "subscription_cycle",
          attempt_count: 3,
          parent: {
            subscription_details: {
              subscription: "sub_pro_20",
            },
          },
          lines: {
            data: [
              subscriptionInvoiceLine(
                "sub_pro_20",
                HACKERAI_PRO_20_MONTHLY_PRICE_ID,
                2000,
              ),
            ],
          },
          status_transitions: {
            paid_at: 1_782_000_000,
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_pro_20",
      metadata: {
        workOSOrganizationId: "org_pro_20",
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_pro_20" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_pro_20",
      status: "active",
      latest_invoice: "in_pro_20",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            current_period_end: periodEnd,
            price: {
              id: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
              lookup_key: null,
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_hackerai_pro",
                name: "HackerAI Pro",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockConvexMutation.mockImplementation((mutation) =>
      Promise.resolve(
        mutation === "involuntaryChurn.recordEvent"
          ? {
              inserted: true,
              priorFailureSeen: true,
              recoveryResult: "recovered",
            }
          : { alreadyProcessed: false },
      ),
    );

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledWith(
      "user_pro_20",
      "pro",
      {
        subscriptionId: "sub_pro_20",
        invoiceId: "in_pro_20",
        occurredAtMs: 1_782_000_000_000,
      },
      periodEnd,
      200_000,
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.billingPaymentRecovered,
      expect.objectContaining({
        userId: "user_pro_20",
        org_id: "org_pro_20",
        subscription_tier: "pro",
        plan: "pro",
        billing_interval: "month",
        billing_interval_count: 1,
        recovery_type: "invoice_paid_after_payment_failure",
        recovery_detection: "stored_payment_failure_transition",
        payment_failure_at: new Date(paymentFailureAtMs).toISOString(),
        recovery_duration_ms: 10_000_000,
        attempt_count: 3,
        amount_paid_dollars: 20,
        currency: "usd",
        stripe_customer_id: "cus_pro_20",
        stripe_subscription_id: "sub_pro_20",
        stripe_invoice_id: "in_pro_20",
        stripe_price_id: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
        paid_funnel_event_version: 1,
        stripe_event_id: "evt_invoice_paid_pro_20",
        stripe_event_type: "invoice.paid",
        $insert_id: billingPaymentRecoveryInsertId(
          "evt_invoice_paid_pro_20",
          "user_pro_20",
        ),
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "invoice_paid",
      expect.objectContaining({
        userId: "user_pro_20",
        stripe_event_id: "evt_invoice_paid_pro_20",
        stripe_subscription_id: "sub_pro_20",
        stripe_invoice_id: "in_pro_20",
        attempt_count: 3,
        recovery_result: "recovered",
        amount_paid_dollars: 20,
        attributed_revenue_dollars: 20,
        user_count: 1,
        $set: {
          subscription_tier: "pro",
        },
        $insert_id: "invoice_paid:evt_invoice_paid_pro_20:user_pro_20",
      }),
    );
  });

  it("records every successful invoice with per-user attributed revenue", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_team",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_team",
          customer: "cus_team",
          amount_paid: 3000,
          currency: "usd",
          billing_reason: "subscription_cycle",
          parent: {
            subscription_details: { subscription: "sub_team" },
          },
          lines: {
            data: [subscriptionInvoiceLine("sub_team", "price_team", 3000)],
          },
          status_transitions: { paid_at: 1_782_000_000 },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_team",
      metadata: { workOSOrganizationId: "org_team" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([
          { userId: "user_team_a" },
          { userId: "user_team_b" },
        ]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_team",
      status: "active",
      latest_invoice: "in_team",
      metadata: {},
      items: {
        data: [
          {
            quantity: 2,
            current_period_end: 1_785_000_000,
            price: {
              id: "price_team",
              lookup_key: "team-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    for (const userId of ["user_team_a", "user_team_b"]) {
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        PAID_FUNNEL_EVENTS.invoicePaid,
        expect.objectContaining({
          userId,
          amount_paid_dollars: 30,
          attributed_revenue_dollars: 15,
          user_count: 2,
          stripe_invoice_id: "in_team",
          $insert_id: `invoice_paid:evt_invoice_paid_team:${userId}`,
          $set: {
            subscription_tier: "team",
          },
        }),
      );
    }
  });

  it("attributes a paid invoice to its historical Price after the subscription Price changes", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_historical_price",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_historical_price",
          customer: "cus_historical_price",
          amount_paid: 5800,
          currency: "usd",
          billing_reason: "subscription_create",
          parent: {
            subscription_details: {
              subscription: "sub_historical_price",
            },
          },
          lines: {
            data: [
              {
                ...subscriptionInvoiceLine(
                  "sub_historical_price",
                  "price_pro_29",
                  5800,
                  2,
                ),
                period: { start: 1_782_000_000, end: 1_784_592_000 },
              },
            ],
          },
          status_transitions: { paid_at: 1_782_000_000 },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_historical_price",
      metadata: { workOSOrganizationId: "org_historical_price" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([{ userId: "user_historical_price" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_historical_price",
      status: "active",
      latest_invoice: "in_historical_price",
      metadata: {
        pricingExperimentKey: "hac46-pro-monthly-29-pricing",
        pricingExperimentVariant: "test",
        pricingExperimentPriceLookupKey: "pro-monthly-plan-29-experiment",
      },
      items: {
        data: [
          {
            quantity: 1,
            current_period_end: 1_785_000_000,
            price: {
              id: "price_pro_plus_60",
              lookup_key: "pro-plus-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro_plus",
                name: "HackerAI Pro Plus",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockRetrievePrice.mockResolvedValue({
      id: "price_pro_29",
      lookup_key: "pro-monthly-plan-29-experiment",
      unit_amount: 2900,
      recurring: { interval: "month", interval_count: 1 },
      product: "prod_pro",
    } as never);

    mockNewPayerRiskScoringEnabled.mockReturnValueOnce(true);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    // A single-user paid start is queued for its shadow risk score.
    expect(mockQueueNewPayerRiskScore).toHaveBeenCalledWith({
      invoiceId: "in_historical_price",
      customerId: "cus_historical_price",
      userId: "user_historical_price",
    });
    expect(mockRetrievePrice).toHaveBeenCalledWith("price_pro_29");
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "unitEconomics.recordRevenueEvent",
      expect.objectContaining({
        stripePriceId: "price_pro_29",
        plan: "pro-monthly-plan-29-experiment",
        quantity: 2,
        mrrDollars: 58,
      }),
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "unitEconomics.recordPaidStartEvent",
      expect.objectContaining({
        stripePriceId: "price_pro_29",
        plan: "pro-monthly-plan-29-experiment",
        billingPeriodEnd: 1_784_592_000_000,
      }),
    );
    for (const eventName of ["invoice_paid", "subscription_started"]) {
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        eventName,
        expect.objectContaining({
          stripe_price_id: "price_pro_29",
          stripe_price_lookup_key: "pro-monthly-plan-29-experiment",
          experiment_key: "hac46-pro-monthly-29-pricing",
          experiment_variant: "test",
        }),
      );
    }
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "invoice_paid",
      expect.objectContaining({
        invoice_paid_at: 1_782_000_000_000,
        billing_period_start: 1_782_000_000_000,
        billing_period_end: 1_784_592_000_000,
        subscription_mrr_dollars: 58,
        attributed_mrr_dollars: 58,
        retained_mrr_dollars: 58,
      }),
    );
  });

  describe("subscription_started attribution", () => {
    const PAID_AT = 1_782_000_000;
    const ONE_DAY = 86_400;

    /** A first subscription invoice for one trusted user (Stripe mocked). */
    function arrangeSubscriptionCreate({
      eventId,
      eventCreated,
      paidAt = PAID_AT,
      amountPaid = 2000,
      subscriptionMetadata = {},
    }: {
      eventId: string;
      eventCreated: number;
      paidAt?: number | null;
      amountPaid?: number;
      subscriptionMetadata?: Record<string, string>;
    }) {
      const price = {
        id: "price_pro",
        lookup_key: "pro-monthly-plan",
        unit_amount: 2000,
        recurring: { interval: "month", interval_count: 1 },
        product: { id: "prod_pro", name: "HackerAI Pro", metadata: {} },
      };
      mockConstructEvent.mockReturnValue({
        id: eventId,
        type: "invoice.paid",
        created: eventCreated,
        data: {
          object: {
            id: "in_start",
            customer: "cus_start",
            amount_paid: amountPaid,
            currency: "usd",
            billing_reason: "subscription_create",
            parent: { subscription_details: { subscription: "sub_start" } },
            lines: {
              data: [
                {
                  ...subscriptionInvoiceLine(
                    "sub_start",
                    "price_pro",
                    amountPaid,
                    1,
                  ),
                  period: { start: 1_782_000_000, end: 1_784_592_000 },
                },
              ],
            },
            status_transitions: { paid_at: paidAt },
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_start",
        metadata: { workOSOrganizationId: "org_start" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest.fn().mockResolvedValue([{ userId: "user_start" }]),
      } as never);
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_start",
        status: "active",
        latest_invoice: "in_start",
        metadata: subscriptionMetadata,
        items: {
          data: [{ quantity: 1, current_period_end: 1_785_000_000, price }],
        },
      } as never);
    }

    const startedEvents = () =>
      mockPostHogEvent.mock.calls
        .filter(([name]) => name === "subscription_started")
        .map(([, fields]) => fields as Record<string, any>);

    it("emits one trusted, stably identified start timed at payment across redeliveries", async () => {
      const { POST } = await import("../route");
      arrangeSubscriptionCreate({
        eventId: "evt_start_first",
        eventCreated: PAID_AT + ONE_DAY,
      });
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      arrangeSubscriptionCreate({
        eventId: "evt_start_redelivery",
        eventCreated: PAID_AT + 2 * ONE_DAY,
      });
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      const [first, redelivered] = startedEvents();
      expect(startedEvents()).toHaveLength(2);
      expect(first).toMatchObject({
        userId: "user_start",
        stripe_invoice_id: "in_start",
        conversion_type: "free_to_paid",
        resumed_from_pause: false,
        charged_amount_dollars: 20,
        invoice_amount_paid_dollars: 20,
        paid_user_start_count: 1,
        stripe_event_id: "evt_start_first",
        invoice_paid_at: PAID_AT * 1000,
        paid_start_timestamp_source: "paid_at",
        paid_start_analytics_version: 2,
      });
      // Same invoice and user: one identity, one economic time, even though
      // the deliveries arrived a day apart under different Stripe event IDs.
      expect(redelivered.eventUuid).toBe(first.eventUuid);
      expect(redelivered.stripe_event_id).toBe("evt_start_redelivery");
      for (const event of [first, redelivered]) {
        expect((event.eventTimestamp as Date).getTime()).toBe(PAID_AT * 1000);
        expect(event.$set.last_subscription_started_at).toBe(
          new Date(PAID_AT * 1000).toISOString(),
        );
        expect(event.$set_once.first_subscription_started_at).toBe(
          new Date(PAID_AT * 1000).toISOString(),
        );
      }
    });

    it("falls back to the Stripe event time when the invoice has no paid_at", async () => {
      const eventCreated = PAID_AT + ONE_DAY;
      arrangeSubscriptionCreate({
        eventId: "evt_start_no_paid_at",
        eventCreated,
        paidAt: null,
      });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      const [event] = startedEvents();
      expect((event.eventTimestamp as Date).getTime()).toBe(
        eventCreated * 1000,
      );
      expect(event).toMatchObject({
        invoice_paid_at: null,
        paid_start_timestamp_source: "event_created",
      });
    });

    it("emits no paid start for a zero-dollar first invoice", async () => {
      arrangeSubscriptionCreate({
        eventId: "evt_start_zero",
        eventCreated: PAID_AT,
        amountPaid: 0,
      });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(startedEvents()).toEqual([]);
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    });

    it("classifies a pause resume as a zero-count reactivation, not a new paid start", async () => {
      arrangeSubscriptionCreate({
        eventId: "evt_start_resume",
        eventCreated: PAID_AT,
        subscriptionMetadata: { checkoutType: "pause_resume" },
      });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      const [event] = startedEvents();
      expect(event).toMatchObject({
        conversion_type: "pause_resume",
        resumed_from_pause: true,
        paid_account_start_count: 0,
        paid_user_start_count: 0,
        paid_start_analytics_version: 2,
      });
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "unitEconomics.recordPaidStartMix",
        expect.anything(),
      );
    });
  });

  describe("paused plan resumed from Stripe's hosted invoice", () => {
    const PAUSE = {
      id: "pause_1",
      userId: "user_paused",
      organizationId: "org_paused",
      stripeCustomerId: "cus_paused",
      stripeSubscriptionId: "sub_paused",
      stripePriceId: "price_pro_plus",
      stripePriceLookupKey: "pro-plus-monthly-plan",
      subscriptionTier: "pro-plus",
      quantity: 1,
      pauseMonths: 2,
      requestedAt: 1_780_000_000_000,
      pauseEffectiveAt: 1_785_000_000_000,
      resumeAt: 1_800_000_000_000,
      status: "paused",
      resumeAttemptCount: 1,
    };

    function mockPausedPlanPayment(
      subscriptionStatus = "active",
      latestInvoice = "in_pause_resume",
    ) {
      mockConstructEvent.mockReturnValue({
        id: "evt_pause_resume_paid",
        type: "invoice.paid",
        created: 1_795_000_100,
        data: {
          object: {
            id: "in_pause_resume",
            customer: "cus_paused",
            amount_paid: 6000,
            currency: "usd",
            billing_reason: "subscription_create",
            parent: { subscription_details: { subscription: "sub_resumed" } },
            lines: {
              data: [
                subscriptionInvoiceLine(
                  "sub_resumed",
                  "price_pro_plus",
                  6000,
                  1,
                ),
              ],
            },
            status_transitions: { paid_at: 1_795_000_000 },
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_paused",
        metadata: { workOSOrganizationId: "org_paused" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_paused" }]),
      } as never);
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_resumed",
        customer: "cus_paused",
        status: subscriptionStatus,
        latest_invoice: latestInvoice,
        metadata: {
          checkoutType: "pause_resume",
          checkoutSource: "pause_resume",
          checkoutSurface: "account_settings",
          hackeraiPauseId: "pause_1",
          hackeraiResumedFromSubscriptionId: "sub_paused",
        },
        items: {
          data: [
            {
              quantity: 1,
              current_period_end: 1_797_600_000,
              price: {
                id: "price_pro_plus",
                lookup_key: "pro-plus-monthly-plan",
                unit_amount: 6000,
                recurring: { interval: "month", interval_count: 1 },
                product: {
                  id: "prod_pro_plus",
                  name: "HackerAI Pro Plus",
                  metadata: {},
                },
              },
            },
          ],
        },
      } as never);
      mockListSubscriptions.mockReturnValue([]);
    }

    function mockPauseClaim({ claimable = true } = {}) {
      mockConvexMutation.mockImplementation((mutation) => {
        if (mutation === "subscriptionPauses.claimResume") {
          return Promise.resolve(
            claimable
              ? {
                  ...PAUSE,
                  status: "resuming",
                  resumeAttemptCount: 2,
                  resumeClaimedAt: 1_795_000_100_000,
                  resumeClaimVersion: 2,
                }
              : null,
          );
        }
        if (mutation === "subscriptionPauses.authorizeResumeSideEffect") {
          return Promise.resolve(true);
        }
        if (mutation === "involuntaryChurn.recordEvent") {
          return Promise.resolve({
            inserted: false,
            priorFailureSeen: false,
            recoveryResult: undefined,
          });
        }
        return Promise.resolve({ alreadyProcessed: false });
      });
    }

    function mutationCalls(name: string) {
      return mockConvexMutation.mock.calls.filter(
        ([mutation]) => mutation === name,
      );
    }

    it("completes the pause once its first invoice is actually paid", async () => {
      mockPausedPlanPayment();
      mockConvexQuery.mockResolvedValue(PAUSE as never);
      mockPauseClaim();
      const { POST } = await import("../route");

      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      expect(mockConvexQuery).toHaveBeenCalledWith(
        "subscriptionPauses.getActivePauseForUser",
        { serviceKey: "service_key", userId: "user_paused" },
      );
      expect(mutationCalls("subscriptionPauses.claimResume")).toEqual([
        [
          "subscriptionPauses.claimResume",
          expect.objectContaining({ pauseId: "pause_1", manual: true }),
        ],
      ]);
      expect(mutationCalls("subscriptionPauses.markResumeSucceeded")).toEqual([
        [
          "subscriptionPauses.markResumeSucceeded",
          expect.objectContaining({
            pauseId: "pause_1",
            resumedStripeSubscriptionId: "sub_resumed",
          }),
        ],
      ]);
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
        expect.objectContaining({
          resume_trigger: "manual",
          stripe_subscription_id: "sub_resumed",
          $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumed}:pause_1`,
        }),
      );
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.checkAndMarkWebhook",
        { serviceKey: "service_key", eventId: "evt_pause_resume_paid" },
      );
    });

    it("acknowledges a duplicate delivery after the pause already resumed", async () => {
      mockPausedPlanPayment();
      mockConvexQuery.mockResolvedValue(null as never);
      mockPauseClaim();
      const { POST } = await import("../route");

      const response = await POST(makeWebhookRequest());

      expect(response.status).toBe(200);
      expect(mutationCalls("subscriptionPauses.claimResume")).toEqual([]);
      expect(mutationCalls("subscriptionPauses.markResumeSucceeded")).toEqual(
        [],
      );
      expect(mockPostHogEvent).not.toHaveBeenCalledWith(
        PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
        expect.anything(),
      );
    });

    it("fails the delivery for Stripe to retry while another resume holds the claim", async () => {
      mockPausedPlanPayment();
      mockConvexQuery.mockResolvedValue(PAUSE as never);
      mockPauseClaim({ claimable: false });
      const { POST } = await import("../route");

      await expect(POST(makeWebhookRequest())).rejects.toThrow("in progress");

      expect(mutationCalls("subscriptionPauses.markResumeSucceeded")).toEqual(
        [],
      );
      // Nothing else ran, so the redelivery cannot repeat paid side effects.
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.checkAndMarkWebhook",
        { serviceKey: "service_key", eventId: "evt_pause_resume_paid" },
      );
    });

    it("reconciles the paid first invoice after a renewal without granting current-period benefits", async () => {
      mockPausedPlanPayment("active", "in_later_cycle");
      mockConvexQuery.mockResolvedValue(PAUSE as never);
      mockPauseClaim();
      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(
        mutationCalls("subscriptionPauses.markResumeSucceeded"),
      ).toHaveLength(1);
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    });

    it("asks Stripe to redeliver a paid invoice while the subscription still looks incomplete", async () => {
      mockPausedPlanPayment("incomplete");
      mockConvexQuery.mockResolvedValue(PAUSE as never);
      mockPauseClaim();
      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest())).rejects.toThrow(
        "still incomplete",
      );
      expect(
        mutationCalls("subscriptionPauses.markResumeSucceeded"),
      ).toHaveLength(0);
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.checkAndMarkWebhook",
        { serviceKey: "service_key", eventId: "evt_pause_resume_paid" },
      );
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    });
  });

  it("emits recovery when invoice.paid arrives before the failure webhook", async () => {
    const periodEnd = 1_785_000_000;
    mockResetRateLimitBucketAfterPayment.mockResolvedValueOnce({
      outcome: "applied",
      recoveredFromPaymentFailure: false,
    } as never);
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_reordered",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_reordered",
          customer: "cus_reordered",
          amount_paid: 2000,
          currency: "usd",
          billing_reason: "subscription_cycle",
          attempt_count: 2,
          parent: {
            subscription_details: { subscription: "sub_reordered" },
          },
          lines: {
            data: [
              subscriptionInvoiceLine(
                "sub_reordered",
                HACKERAI_PRO_20_MONTHLY_PRICE_ID,
                2000,
              ),
            ],
          },
          status_transitions: { paid_at: 1_782_000_000 },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_reordered",
      metadata: { workOSOrganizationId: "org_reordered" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([{ userId: "user_reordered" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_reordered",
      status: "active",
      latest_invoice: "in_reordered",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            current_period_end: periodEnd,
            price: {
              id: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
              lookup_key: "pro-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.billingPaymentRecovered,
      expect.objectContaining({
        userId: "user_reordered",
        recovery_detection: "invoice_attempt_count",
        attempt_count: 2,
        stripe_invoice_id: "in_reordered",
        $insert_id: billingPaymentRecoveryInsertId(
          "evt_invoice_paid_reordered",
          "user_reordered",
        ),
      }),
    );
  });

  it("applies stashed tier-change state for a paid upgrade invoice", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const periodStart = nowSeconds - 18 * 24 * 60 * 60;
    const periodEnd = nowSeconds + 12 * 24 * 60 * 60;
    mockConstructEvent.mockReturnValue({
      id: "evt_invoice_paid_upgrade",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_upgrade",
          customer: "cus_upgrade",
          amount_paid: 1459,
          currency: "usd",
          billing_reason: "subscription_update",
          parent: {
            subscription_details: { subscription: "sub_upgrade" },
          },
          lines: {
            data: [
              subscriptionInvoiceLine("sub_upgrade", "price_pro_plus", 1459),
            ],
          },
          status_transitions: { paid_at: nowSeconds },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_upgrade",
      metadata: { workOSOrganizationId: "org_upgrade" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_upgrade" }]),
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_upgrade",
      status: "active",
      latest_invoice: "in_upgrade",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            current_period_start: periodStart,
            current_period_end: periodEnd,
            price: {
              id: "price_pro_plus",
              lookup_key: "pro-plus-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro_plus",
                name: "HackerAI Pro Plus",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockApplyProratedTierChangeBucket.mockResolvedValue({
      remainingCredits: 140_000,
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockApplyProratedTierChangeBucket).toHaveBeenCalledWith(
      "user_upgrade",
      "pro-plus",
      expect.objectContaining({
        identity: {
          subscriptionId: "sub_upgrade",
          targetTier: "pro-plus",
          transitionId: "in_upgrade",
        },
        periodEndSeconds: periodEnd,
      }),
    );
    expect(
      mockApplyProratedTierChangeBucket.mock.calls[0][2].proratedRatio,
    ).toBeCloseTo(0.4, 4);
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
  });

  describe("seats bought partway through a period", () => {
    const DAY = 24 * 60 * 60;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const boughtAt = nowSeconds - 60;
    // Three of the month's 30 days are left.
    const periodEnd = boughtAt + 3 * DAY;

    function mockSeatPurchase({
      yearly = false,
      from = { priceId: "price_team", quantity: 2 },
      to = 4,
      latestInvoice = "in_seats",
      amountPaid = 400,
    } = {}) {
      const line = (priceId: string, amount: number, quantity: number) => ({
        ...subscriptionInvoiceLine("sub_team", priceId, amount, quantity),
        parent: {
          type: "subscription_item_details",
          subscription_item_details: {
            subscription: "sub_team",
            proration: true,
          },
        },
        period: { start: boughtAt, end: periodEnd },
      });
      mockConstructEvent.mockReturnValue({
        id: "evt_seats",
        type: "invoice.paid",
        data: {
          object: {
            id: "in_seats",
            customer: "cus_team",
            amount_paid: amountPaid,
            currency: "usd",
            billing_reason: "subscription_update",
            parent: { subscription_details: { subscription: "sub_team" } },
            lines: {
              data: [
                line(from.priceId, -400, from.quantity),
                line("price_team", 800, to),
              ],
              has_more: false,
            },
            status_transitions: { paid_at: nowSeconds },
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_team",
        metadata: { workOSOrganizationId: "org_team" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_a" }, { userId: "user_b" }]),
      } as never);
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_team",
        status: "active",
        latest_invoice: latestInvoice,
        metadata: {},
        items: {
          data: [
            {
              quantity: to,
              current_period_start: periodEnd - (yearly ? 365 : 30) * DAY,
              current_period_end: periodEnd,
              price: {
                id: "price_team",
                lookup_key: yearly ? "team-yearly-plan" : "team-monthly-plan",
                recurring: {
                  interval: yearly ? "year" : "month",
                  interval_count: 1,
                },
                product: {
                  id: "prod_team",
                  name: "HackerAI Team",
                  metadata: {},
                },
              },
            },
          ],
        },
      } as never);
    }

    it.each([
      { name: "on a monthly Team", purchase: {}, seats: 2, isYearly: false },
      {
        name: "in the last month of a yearly Team",
        purchase: { yearly: true },
        seats: 2,
        isYearly: true,
      },
      {
        name: "with an upgrade from a personal plan",
        purchase: { from: { priceId: "price_pro", quantity: 1 } },
        seats: 3,
        isYearly: false,
      },
      {
        name: "just before another seat change",
        purchase: { latestInvoice: "in_newer" },
        seats: 2,
        isYearly: false,
      },
      {
        name: "with account credit",
        purchase: { amountPaid: 0 },
        seats: 2,
        isYearly: false,
      },
    ])(
      "gives seats bought $name the usage their price paid for",
      async ({ purchase, seats, isYearly }) => {
        mockSeatPurchase(purchase);
        const steps: string[] = [];
        mockTakeTeamSeats.mockImplementation(async (_orgId, userIds) => {
          steps.push(`take:${userIds}`);
        });
        mockAddTeamSeats.mockImplementation(async () => {
          steps.push("add");
        });

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);

        expect(mockAddTeamSeats).toHaveBeenCalledWith("org_team", "in_seats", {
          seats,
          allocationPoints: 40_000,
          isYearly,
          periodEndMs: periodEnd * 1000,
        });
        // Members who have not started yet keep the seats bought before.
        expect(steps).toEqual(["take:user_a,user_b", "add"]);
      },
    );

    // The date of the last paid month blocks members once it has passed.
    it.each([
      { now: "yearly", purchase: { yearly: true }, forgets: true },
      { now: "monthly", purchase: {}, forgets: false },
    ])(
      "forgets the paid month only when the Team is now $now",
      async ({ purchase, forgets }) => {
        mockSeatPurchase(purchase);

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);

        expect(mockClearTeamPaidPeriod.mock.calls).toEqual(
          forgets ? [["org_team", "sub_team"]] : [],
        );
      },
    );

    it("lets Stripe retry when the seats cannot be recorded", async () => {
      mockSeatPurchase();
      mockAddTeamSeats.mockRejectedValueOnce(new Error("redis down"));

      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest())).rejects.toThrow("redis down");
    });
  });

  it("finishes a tier migration when invoice.paid arrived before subscription.updated", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const periodStart = nowSeconds - 18 * 24 * 60 * 60;
    const periodEnd = nowSeconds + 12 * 24 * 60 * 60;
    const SUBSCRIPTION_UPDATED_AT = nowSeconds - 60;
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_updated_upgrade",
      type: "customer.subscription.updated",
      created: SUBSCRIPTION_UPDATED_AT,
      data: {
        object: {
          id: "sub_upgrade",
          customer: "cus_upgrade",
          latest_invoice: "in_upgrade",
          metadata: {},
          items: {
            data: [
              {
                current_period_start: periodStart,
                current_period_end: periodEnd,
                price: {
                  id: "price_pro_plus",
                  lookup_key: "pro-plus-monthly-plan",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
        },
        previous_attributes: {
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
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_upgrade",
      metadata: { workOSOrganizationId: "org_upgrade" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_upgrade" }]),
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_upgrade",
      status: "paid",
      amount_paid: 1459,
      billing_reason: "subscription_update",
      status_transitions: { paid_at: nowSeconds - 24 * 60 * 60 },
    } as never);
    mockApplyProratedTierChangeBucket.mockResolvedValue({
      remainingCredits: 140_000,
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockStashTierChangeBucketState).toHaveBeenCalledWith(
      "user_upgrade",
      "pro",
      {
        identity: {
          subscriptionId: "sub_upgrade",
          targetTier: "pro-plus",
          transitionId: "in_upgrade",
        },
        oldCycleAllocationPoints: undefined,
      },
    );
    expect(mockRetrieveInvoice).toHaveBeenCalledWith("in_upgrade");
    expect(mockApplyProratedTierChangeBucket).toHaveBeenCalledWith(
      "user_upgrade",
      "pro-plus",
      expect.objectContaining({
        identity: {
          subscriptionId: "sub_upgrade",
          targetTier: "pro-plus",
          transitionId: "in_upgrade",
        },
        periodEndSeconds: periodEnd,
      }),
    );
    expect(
      mockApplyProratedTierChangeBucket.mock.calls[0][2].proratedRatio,
    ).toBeCloseTo(13 / 30, 4);
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    // A scheduled change is matched to its exact subscription and target
    // price, ordered by when Stripe applied it.
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "subscription_changed",
      expect.objectContaining({
        userId: "user_upgrade",
        from_tier: "pro",
        to_tier: "pro-plus",
        stripe_subscription_id: "sub_upgrade",
        stripe_price_id: "price_pro_plus",
        previous_stripe_price_id: "price_pro",
        occurred_at: new Date(SUBSCRIPTION_UPDATED_AT * 1000).toISOString(),
      }),
    );
  });

  it("keeps subscription_changed identity stable when Stripe retries a failed delivery", async () => {
    const tierChangeEvent = (id: string) => ({
      id,
      type: "customer.subscription.updated",
      created: 1_790_000_000,
      data: {
        object: {
          id: "sub_team_change",
          customer: "cus_team_change",
          metadata: {},
          items: {
            data: [
              {
                current_period_end: 1_790_000_000 + 30 * 24 * 60 * 60,
                price: {
                  id: "price_pro_plus",
                  lookup_key: "pro-plus-monthly-plan",
                },
              },
            ],
          },
        },
        previous_attributes: {
          items: {
            data: [
              { price: { id: "price_pro", lookup_key: "pro-monthly-plan" } },
            ],
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_team_change",
      metadata: { workOSOrganizationId: "org_team_change" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([
          { userId: "user_owner" },
          { userId: "user_member" },
        ]),
    } as never);
    // The first delivery fails after capture, so Stripe redelivers the event.
    mockStashTierChangeBucketState.mockRejectedValueOnce(
      new Error("redis unavailable") as never,
    );

    const { POST } = await import("../route");
    mockConstructEvent.mockReturnValue(tierChangeEvent("evt_tier_change"));
    await expect(POST(makeWebhookRequest())).rejects.toThrow(
      "redis unavailable",
    );
    await expect(POST(makeWebhookRequest())).resolves.toMatchObject({
      status: 200,
    });
    mockConstructEvent.mockReturnValue(tierChangeEvent("evt_tier_change_2"));
    await expect(POST(makeWebhookRequest())).resolves.toMatchObject({
      status: 200,
    });

    const identities = mockPostHogEvent.mock.calls
      .filter(([name]) => name === "subscription_changed")
      .map(([, fields]) => {
        const { userId, eventUuid, $insert_id } = fields as Record<
          string,
          unknown
        >;
        return { userId, eventUuid, $insert_id };
      });
    expect(identities).toHaveLength(6);
    const [owner, member, ownerRetry, memberRetry, ownerNext, memberNext] =
      identities;
    expect(ownerRetry).toEqual(owner);
    expect(memberRetry).toEqual(member);
    expect(owner).toMatchObject({
      userId: "user_owner",
      eventUuid: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      $insert_id: expect.any(String),
    });
    expect(member.userId).toBe("user_member");
    const distinct = [owner, member, ownerNext, memberNext];
    expect(new Set(distinct.map((id) => id.eventUuid)).size).toBe(4);
    expect(new Set(distinct.map((id) => id.$insert_id)).size).toBe(4);
  });

  describe("monthly-to-annual allowance transition", () => {
    const day = 24 * 60 * 60;
    const switchedAt = 1_790_000_000;
    const monthlyPeriodEnd = switchedAt + 12 * day;
    const annualPeriodEnd = switchedAt + 353 * day;
    const proMonthly = {
      id: "price_pro_monthly",
      lookup_key: "pro-monthly-plan",
      recurring: { interval: "month", interval_count: 1 },
    };
    const proYearly = {
      id: "price_pro_yearly",
      lookup_key: "pro-yearly-plan",
      recurring: { interval: "year", interval_count: 1 },
    };
    const line = (
      priceId: string,
      amount: number,
      proration: boolean,
      periodEnd: number,
      creditedInvoiceId?: string,
    ) => ({
      ...subscriptionInvoiceLine("sub_annual", priceId, amount, 1),
      parent: {
        type: "subscription_item_details",
        subscription_item_details: {
          subscription: "sub_annual",
          proration,
          ...(creditedInvoiceId && {
            proration_details: {
              credited_items: {
                invoice: creditedInvoiceId,
                invoice_line_items: ["il_credited"],
              },
            },
          }),
        },
      },
      period: { start: switchedAt, end: periodEnd },
    });
    const subscriptionItem = (price: typeof proYearly, id = "si_annual") => ({
      id,
      quantity: 1,
      current_period_start: annualPeriodEnd - 365 * day,
      current_period_end: annualPeriodEnd,
      price: {
        ...price,
        product: { id: "prod_pro", name: "HackerAI Pro", metadata: {} },
      },
    });
    const liveSubscription = (price: typeof proYearly) => ({
      id: "sub_annual",
      customer: "cus_annual",
      status: "active",
      latest_invoice: "in_annual_switch",
      metadata: {},
      items: { data: [subscriptionItem(price)] },
    });

    /**
     * Stripe's paid invoice for switching the same item from month to year.
     * Defaults mirror the observed customer invoice: both lines are
     * prorations from the same date, and the annual charge ends exactly at the
     * current annual item's period end.
     */
    function mockAnnualSwitchPaid({
      replacedPrice = proMonthly,
      annualPrice = proYearly,
      currentPrice = annualPrice,
      annualProration = true,
      annualLineEnd = annualPeriodEnd,
      creditedInvoiceId,
      extraLines = [],
    }: {
      replacedPrice?: typeof proMonthly;
      annualPrice?: typeof proYearly;
      currentPrice?: typeof proYearly;
      annualProration?: boolean;
      annualLineEnd?: number;
      creditedInvoiceId?: string;
      extraLines?: ReturnType<typeof line>[];
    } = {}) {
      const invoice = {
        id: "in_annual_switch",
        customer: "cus_annual",
        status: "paid",
        amount_paid: 25_900,
        currency: "usd",
        billing_reason: "subscription_update",
        parent: { subscription_details: { subscription: "sub_annual" } },
        status_transitions: { paid_at: switchedAt },
        lines: {
          data: [
            line(
              replacedPrice.id,
              -2_900,
              true,
              monthlyPeriodEnd,
              creditedInvoiceId,
            ),
            line(annualPrice.id, 28_800, annualProration, annualLineEnd),
            ...extraLines,
          ],
          has_more: false,
        },
      };
      mockConstructEvent.mockReturnValue({
        id: "evt_annual_switch",
        type: "invoice.paid",
        created: switchedAt,
        data: { object: invoice },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_annual",
        metadata: { workOSOrganizationId: "org_annual" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_annual" }]),
      } as never);
      mockRetrieveSubscription.mockResolvedValue(
        liveSubscription(currentPrice) as never,
      );
      const prices = [replacedPrice, annualPrice];
      mockRetrievePrice.mockImplementation((async (id: string) => {
        const price = prices.find((candidate) => candidate.id === id);
        if (!price) throw new Error(`Unexpected Price ${id}`);
        return price;
      }) as never);
      return invoice;
    }

    /**
     * The applied same-item month-to-year update, delivered after
     * invoice.paid. Live Stripe state and the latest invoice are re-read.
     */
    function mockAppliedSubscriptionUpdate({
      invoice,
      live = liveSubscription(proYearly),
      previousItemId = "si_annual",
    }: {
      invoice: unknown;
      live?: unknown;
      previousItemId?: string;
    }) {
      mockConstructEvent.mockReturnValue({
        id: "evt_annual_subscription_updated",
        type: "customer.subscription.updated",
        created: switchedAt + 1,
        data: {
          object: liveSubscription(proYearly),
          previous_attributes: {
            items: { data: [subscriptionItem(proMonthly, previousItemId)] },
          },
        },
      });
      mockRetrieveSubscription.mockResolvedValue(live as never);
      mockRetrieveInvoice.mockResolvedValue(invoice as never);
    }

    afterEach(() => {
      mockRetrievePrice.mockReset();
    });

    it.each([
      { shape: "the observed dual-proration invoice", annualProration: true },
      { shape: "a full annual period invoice", annualProration: false },
    ])(
      "moves the monthly bucket onto the annual schedule for $shape",
      async ({ annualProration }) => {
        mockAnnualSwitchPaid({ annualProration });

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);

        expect(mockApplyProratedTierChangeBucket).not.toHaveBeenCalled();
        expect(mockRestoreAnnualAllowanceSchedule).toHaveBeenCalledTimes(1);
        expect(mockRestoreAnnualAllowanceSchedule).toHaveBeenCalledWith(
          "user_annual",
          "pro",
          {
            subscriptionId: "sub_annual",
            invoiceId: "in_annual_switch",
            occurredAtMs: switchedAt * 1000,
            replacedPeriodEndMs: monthlyPeriodEnd * 1000,
          },
        );
        // Annual term length must never mint a fresh allocation.
        expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
        expect(mockPostHogWarn).not.toHaveBeenCalledWith(
          "billing_annual_allowance_schedule_unchanged",
          expect.anything(),
        );
      },
    );

    it.each([
      {
        name: "a monthly Pro to annual Pro+ tier change",
        options: {
          annualPrice: {
            ...proYearly,
            id: "price_pro_plus_yearly",
            lookup_key: "pro-plus-yearly-plan",
          },
        },
      },
      {
        name: "an annual-to-annual Price replacement",
        options: {
          replacedPrice: {
            ...proYearly,
            id: "price_pro_yearly_legacy",
          },
        },
      },
      {
        name: "a subscription whose current Price is still monthly",
        options: { currentPrice: proMonthly },
      },
      {
        name: "an invoice with an extra prorated charge",
        options: {
          extraLines: [line(proYearly.id, 500, true, annualPeriodEnd)],
        },
      },
      {
        name: "an annual charge ending before the current item's period end",
        options: { annualLineEnd: annualPeriodEnd - day },
      },
    ])("leaves the bucket unchanged for $name", async ({ options }) => {
      mockAnnualSwitchPaid(options);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockRestoreAnnualAllowanceSchedule).not.toHaveBeenCalled();
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    });

    it("lets Stripe retry before paid side effects when the replaced Price lookup fails", async () => {
      // A full-period line selects the current annual Price, so only the
      // replaced monthly Price needs a lookup.
      mockAnnualSwitchPaid({ annualProration: false });
      mockRetrievePrice.mockImplementation((async () => {
        throw new Error("Stripe unavailable");
      }) as never);

      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest())).rejects.toThrow(
        "Stripe unavailable",
      );

      expect(mockRetrievePrice).toHaveBeenCalledWith(proMonthly.id);
      expect(mockRestoreAnnualAllowanceSchedule).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "unitEconomics.recordRevenueEvent",
        expect.anything(),
      );
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.checkAndMarkWebhook",
        expect.not.objectContaining({ checkOnly: true }),
      );
    });

    it("flags an unchanged bucket for review when Redis holds newer evidence", async () => {
      mockAnnualSwitchPaid();
      mockRestoreAnnualAllowanceSchedule.mockResolvedValue("stale" as never);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockPostHogWarn).toHaveBeenCalledWith(
        "billing_annual_allowance_schedule_unchanged",
        expect.objectContaining({
          stripe_invoice_id: "in_annual_switch",
          replaced_period_end_ms: monthlyPeriodEnd * 1000,
          outcomes: ["stale"],
        }),
      );
    });

    it("passes the signed credited invoice and annual allowance to the restore", async () => {
      mockAnnualSwitchPaid({ creditedInvoiceId: "in_tier_change" });
      mockRestoreAnnualAllowanceSchedule.mockResolvedValue("recorded" as never);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockRestoreAnnualAllowanceSchedule).toHaveBeenCalledWith(
        "user_annual",
        "pro",
        expect.objectContaining({
          invoiceId: "in_annual_switch",
          replacedPeriodEndMs: monthlyPeriodEnd * 1000,
          creditedInvoiceId: "in_tier_change",
          // The standard annual Price uses the tier allowance.
          cycleAllocationPoints: undefined,
        }),
      );
      // Recording a marker on a missing or timer-only bucket is not a defect.
      expect(mockPostHogWarn).not.toHaveBeenCalledWith(
        "billing_annual_allowance_schedule_unchanged",
        expect.anything(),
      );
      expect(mockPostHogInfo).toHaveBeenCalledWith(
        "billing_annual_allowance_schedule_restored",
        expect.objectContaining({ outcomes: ["recorded"] }),
      );
    });

    it("restores the schedule when the applied subscription update follows invoice.paid", async () => {
      // invoice.paid is processed while Stripe still exposes the monthly item.
      const invoice = mockAnnualSwitchPaid({ currentPrice: proMonthly });
      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockRestoreAnnualAllowanceSchedule).not.toHaveBeenCalled();
      // That event found no tier stash; only the follow-up update is checked.
      mockApplyProratedTierChangeBucket.mockClear();

      mockAppliedSubscriptionUpdate({ invoice });
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockRetrieveSubscription).toHaveBeenLastCalledWith(
        "sub_annual",
        expect.anything(),
      );
      expect(mockRetrieveInvoice).toHaveBeenCalledWith("in_annual_switch");
      expect(mockRestoreAnnualAllowanceSchedule).toHaveBeenCalledTimes(1);
      expect(mockRestoreAnnualAllowanceSchedule).toHaveBeenCalledWith(
        "user_annual",
        "pro",
        {
          subscriptionId: "sub_annual",
          invoiceId: "in_annual_switch",
          occurredAtMs: switchedAt * 1000,
          replacedPeriodEndMs: monthlyPeriodEnd * 1000,
        },
      );
      // Same-tier switches never touch the stash-based tier migration.
      expect(mockStashTierChangeBucketState).not.toHaveBeenCalled();
      expect(mockApplyProratedTierChangeBucket).not.toHaveBeenCalled();
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "the latest invoice is unpaid",
        setup: (invoice: Record<string, unknown>) => ({
          invoice: { ...invoice, status: "open" },
        }),
      },
      {
        name: "the latest invoice belongs to another subscription",
        setup: (invoice: Record<string, unknown>) => ({
          invoice: {
            ...invoice,
            parent: { subscription_details: { subscription: "sub_other" } },
          },
        }),
      },
      {
        name: "live Stripe state still exposes the monthly item",
        setup: (invoice: Record<string, unknown>) => ({
          invoice,
          live: liveSubscription(proMonthly),
        }),
      },
      {
        name: "the live subscription has a pending update",
        setup: (invoice: Record<string, unknown>) => ({
          invoice,
          live: {
            ...liveSubscription(proYearly),
            pending_update: { expires_at: switchedAt + day },
          },
        }),
      },
      {
        name: "the live subscription is past due",
        setup: (invoice: Record<string, unknown>) => ({
          invoice,
          live: { ...liveSubscription(proYearly), status: "past_due" },
        }),
      },
      {
        name: "the event replaced a different subscription item",
        setup: (invoice: Record<string, unknown>) => ({
          invoice,
          previousItemId: "si_other",
        }),
      },
    ])(
      "leaves the bucket unchanged on subscription update when $name",
      async ({ setup }) => {
        const invoice = mockAnnualSwitchPaid();
        mockAppliedSubscriptionUpdate(setup(invoice));

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);

        expect(mockRestoreAnnualAllowanceSchedule).not.toHaveBeenCalled();
        expect(mockStashTierChangeBucketState).not.toHaveBeenCalled();
      },
    );

    it("leaves the bucket unchanged on subscription update without a resolved user", async () => {
      const invoice = mockAnnualSwitchPaid();
      mockAppliedSubscriptionUpdate({ invoice });
      mockListMemberships.mockResolvedValue({
        autoPagination: jest.fn().mockResolvedValue([]),
      } as never);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockRestoreAnnualAllowanceSchedule).not.toHaveBeenCalled();
    });
  });

  it("deactivates referral paid eligibility for deleted HackerAI subscriptions resolved from product fallback", async () => {
    mockGetReferralRewardConfig.mockReturnValue({
      enabled: true,
      referrerRewardDollars: 10,
    });
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_deleted_hackerai_fallback",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_hackerai_deleted",
          customer: "cus_hackerai",
          items: {
            data: [
              {
                price: {
                  id: "price_hackerai_no_lookup",
                  lookup_key: null,
                },
              },
            ],
          },
          metadata: {},
          cancellation_details: {
            reason: "cancellation_requested",
          },
        },
      },
    });
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_hackerai_deleted",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_hackerai_no_lookup",
              lookup_key: null,
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_hackerai_pro_plus",
                name: "HackerAI Pro Plus",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_hackerai",
      metadata: {
        workOSOrganizationId: "org_hackerai",
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_paid" }]),
    } as never);
    mockConvexMutation.mockImplementation((mutation) =>
      Promise.resolve(
        mutation === "cancellationReasons.markCancellationCompleted"
          ? { matchedCount: 1, updatedCount: 1 }
          : { alreadyProcessed: false },
      ),
    );

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockRetrieveSubscription).toHaveBeenCalledWith(
      "sub_hackerai_deleted",
      {
        expand: ["items.data.price", "items.data.price.product"],
      },
    );
    expect(mockRetrieveCustomer).toHaveBeenCalledWith("cus_hackerai");
    expect(mockListMemberships).toHaveBeenCalledWith({
      organizationId: "org_hackerai",
      statuses: ["active"],
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "referrals.setReferralCodesPaidEligibility",
      {
        serviceKey: "service_key",
        userIds: ["user_paid"],
        active: false,
        subscriptionTier: "free",
      },
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "subscription_cancelled",
      expect.objectContaining({
        userId: "user_paid",
        tier: "pro-plus",
        org_id: "org_hackerai",
        churn_type: "voluntary",
        voluntary_churn: true,
        involuntary_churn: false,
        $set: { subscription_tier: "free" },
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.cancellationCompleted,
      expect.objectContaining({
        churn_type: "voluntary",
        voluntary_churn: true,
        involuntary_churn: false,
        $insert_id: cancellationCompletionInsertId("sub_hackerai_deleted"),
      }),
    );
    expect(console.warn).toHaveBeenCalledWith(
      '[Subscription Webhook] Subscription sub_hackerai_deleted missing price lookup_key, resolved tier "pro-plus" from product fallback',
    );
  });

  describe("Pro+ switch email for a failed Ultra renewal", () => {
    const originalBaseUrl = process.env.NEXT_PUBLIC_BASE_URL;
    beforeEach(() => {
      process.env.NEXT_PUBLIC_BASE_URL = "https://hackerai.example";
      mockEvaluateRenewalSwitchBilling.mockResolvedValue({
        eligible: true,
      } as never);
    });
    const deliver = async () => {
      const { POST } = await import("../route");
      const { after } = await import("next/server");
      const callbacks = jest.mocked(after).mock;
      const first = callbacks.results.length;
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      await Promise.all(callbacks.results.slice(first).map((r) => r.value));
    };
    afterEach(() => {
      if (originalBaseUrl === undefined)
        delete process.env.NEXT_PUBLIC_BASE_URL;
      else process.env.NEXT_PUBLIC_BASE_URL = originalBaseUrl;
    });
    const failedRenewal = {
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
      lookupKey: "ultra-monthly-plan",
    };
    const queued = () =>
      mockConvexMutation.mock.calls.filter(
        ([name]) => name === "renewalSwitchEmails.enqueue",
      );

    it("is timed from the first failure, not from the current retry", async () => {
      mockInvoicePaymentFailedAnalytics(failedRenewal);
      mockConvexMutation.mockImplementation((mutation) =>
        Promise.resolve(
          mutation === "involuntaryChurn.recordEvent"
            ? { firstFailureAt: 1_781_000_000_000 }
            : { alreadyProcessed: false, queued: true },
        ),
      );
      await deliver();
      expect(queued()).toEqual([
        [
          "renewalSwitchEmails.enqueue",
          {
            serviceKey: "service_key",
            userId: "user_payment_failed",
            customerId: "cus_payment_failed",
            subscriptionId: "sub_payment_failed",
            invoiceId: "in_payment_failed",
            firstFailedAt: 1_781_000_000_000,
            appUrl: "https://hackerai.example",
          },
        ],
      ]);
    });

    it.each([
      ["another plan", { lookupKey: "pro-plus-monthly-plan" }],
      ["an upgrade charge", { billingReason: "subscription_update" }],
      ["a renewal that has since been paid", { subscriptionStatus: "active" }],
    ])("is not queued for %s", async (_label, overrides) => {
      mockInvoicePaymentFailedAnalytics({ ...failedRenewal, ...overrides });
      await deliver();
      expect(queued()).toEqual([]);
    });

    it("is not queued when the billing notice would not offer the switch", async () => {
      mockInvoicePaymentFailedAnalytics(failedRenewal);
      mockEvaluateRenewalSwitchBilling.mockResolvedValue({
        eligible: false,
        reason: "previous_renewal_needs_review",
      } as never);
      await deliver();
      expect(mockEvaluateRenewalSwitchBilling).toHaveBeenCalledWith({
        userId: "user_payment_failed",
        stripeCustomerId: "cus_payment_failed",
      });
      expect(queued()).toEqual([]);
    });

    it("cannot fail the billing webhook", async () => {
      mockInvoicePaymentFailedAnalytics(failedRenewal);
      mockConvexMutation.mockImplementation((mutation) =>
        mutation === "renewalSwitchEmails.enqueue"
          ? Promise.reject(new Error("down"))
          : Promise.resolve({ alreadyProcessed: false }),
      );
      await deliver();
      expect(queued()).toHaveLength(1);
    });
  });

  describe("personal email to a top customer", () => {
    const originalBaseUrl = process.env.NEXT_PUBLIC_BASE_URL;
    beforeEach(() => {
      process.env.NEXT_PUBLIC_BASE_URL = "https://hackerai.example";
    });
    afterEach(() => {
      if (originalBaseUrl === undefined)
        delete process.env.NEXT_PUBLIC_BASE_URL;
      else process.env.NEXT_PUBLIC_BASE_URL = originalBaseUrl;
    });
    const deliver = async () => {
      const { POST } = await import("../route");
      const { after } = await import("next/server");
      const callbacks = jest.mocked(after).mock;
      const first = callbacks.results.length;
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      await Promise.all(callbacks.results.slice(first).map((r) => r.value));
    };
    const queued = () =>
      mockConvexMutation.mock.calls
        .filter(([name]) => name === "topCustomerEmails.enqueue")
        .map(([, args]) => args);
    const failedRenewal = {
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
      lookupKey: "pro-plus-yearly-plan",
    };
    const mockScheduledCancellation = (completion: object) => {
      mockConstructEvent.mockReturnValue({
        id: "evt_cancel_scheduled",
        type: "customer.subscription.updated",
        created: 1_782_000_500,
        data: {
          object: {
            id: "sub_canceled",
            customer: "cus_canceled",
            cancel_at_period_end: true,
            canceled_at: 1_782_000_400,
            cancellation_details: { reason: "cancellation_requested" },
            metadata: { hackerai_cancellation_reason_id: "reason_1" },
            items: {
              data: [
                {
                  quantity: 1,
                  price: {
                    id: "price_ultra",
                    lookup_key: "ultra-monthly-plan",
                  },
                },
              ],
            },
          },
          previous_attributes: { cancel_at_period_end: false },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_canceled",
        metadata: { workOSOrganizationId: "org_canceled" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_canceled" }]),
      } as never);
      mockConvexMutation.mockImplementation((mutation) =>
        Promise.resolve(
          mutation === "cancellationReasons.markCancellationCompleted"
            ? completion
            : { alreadyProcessed: false, queued: true },
        ),
      );
    };

    it("is queued for a failed renewal, timed from the first failure", async () => {
      mockInvoicePaymentFailedAnalytics(failedRenewal);
      mockConvexMutation.mockImplementation((mutation) =>
        Promise.resolve(
          mutation === "involuntaryChurn.recordEvent"
            ? { firstFailureAt: 1_781_000_000_000 }
            : { alreadyProcessed: false, queued: true },
        ),
      );
      await deliver();
      expect(queued()).toEqual([
        {
          serviceKey: "service_key",
          kind: "payment_failed",
          sourceId: "in_payment_failed",
          userId: "user_payment_failed",
          tier: "pro-plus",
          customerId: "cus_payment_failed",
          subscriptionId: "sub_payment_failed",
          occurredAt: 1_781_000_000_000,
          appUrl: "https://hackerai.example",
        },
      ]);
    });

    it.each([
      ["a team plan", { lookupKey: "team-monthly-plan" }],
      ["an upgrade charge", { billingReason: "subscription_update" }],
      ["a renewal that has since been paid", { subscriptionStatus: "active" }],
    ])("is not queued for %s", async (_label, overrides) => {
      mockInvoicePaymentFailedAnalytics({ ...failedRenewal, ...overrides });
      await deliver();
      expect(queued()).toEqual([]);
    });

    it("is queued once for a cancellation, tied to that cancellation", async () => {
      mockScheduledCancellation({
        matchedCount: 1,
        updatedCount: 1,
        cancellationReasonId: "reason_1",
      });
      await deliver();
      expect(queued()).toEqual([
        expect.objectContaining({
          kind: "canceled",
          sourceId: "reason_1",
          userId: "user_canceled",
          tier: "ultra",
          subscriptionId: "sub_canceled",
          occurredAt: 1_782_000_400_000,
        }),
      ]);

      // Stripe redelivers, or the plan later ends: already completed.
      mockConvexMutation.mockClear();
      mockScheduledCancellation({ matchedCount: 1, updatedCount: 0 });
      await deliver();
      expect(queued()).toEqual([]);
    });

    it("cannot fail the billing webhook", async () => {
      mockInvoicePaymentFailedAnalytics(failedRenewal);
      mockConvexMutation.mockImplementation((mutation) =>
        mutation === "topCustomerEmails.enqueue"
          ? Promise.reject(new Error("down"))
          : Promise.resolve({ alreadyProcessed: false }),
      );
      await deliver();
      expect(queued()).toHaveLength(1);
    });
  });

  it("captures classified billing failure analytics for subscription invoice failures", async () => {
    mockInvoicePaymentFailedAnalytics();

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockRetrieveInvoice).toHaveBeenCalledWith("in_payment_failed", {
      expand: ["payments.data.payment.payment_intent"],
    });
    expect(mockRetrievePaymentIntent).toHaveBeenCalledWith(
      "pi_payment_failed",
      {
        expand: ["latest_charge"],
      },
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.objectContaining({
        userId: "user_payment_failed",
        org_id: "org_payment_failed",
        subscription_tier: "pro-plus",
        plan: "pro-plus-monthly-plan",
        billing_failure_lifecycle: "invoice_payment_failed",
        billing_failure_stage: "subscription_update",
        billing_failure_group: "insufficient_funds",
        billing_reason: "subscription_update",
        attempt_count: 2,
        next_payment_attempt_present: true,
        amount_due_dollars: 60,
        amount_remaining_dollars: 60,
        stripe_customer_id: "cus_payment_failed",
        stripe_subscription_id: "sub_payment_failed",
        stripe_invoice_id: "in_payment_failed",
        stripe_payment_intent_id: "pi_payment_failed",
        stripe_charge_id: "ch_payment_failed",
        failure_code: "card_declined",
        decline_code: "insufficient_funds",
        outcome_type: "issuer_declined",
        outcome_reason: "insufficient_funds",
        network_decline_code: "51",
        payment_method_type: "card",
        card_brand: "visa",
        card_country: "US",
        card_funding: "debit",
        stripe_event_id: "evt_invoice_payment_failed",
        stripe_event_type: "invoice.payment_failed",
        $insert_id:
          "billing_payment_failed:evt_invoice_payment_failed:user_payment_failed",
        paid_funnel_event_version: 1,
      }),
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "involuntaryChurn.recordEvent",
      expect.objectContaining({
        stripeEventId: "evt_invoice_payment_failed",
        stripeEventType: "invoice.payment_failed",
        userId: "user_payment_failed",
        stripeSubscriptionId: "sub_payment_failed",
        stripeInvoiceId: "in_payment_failed",
        subscriptionTier: "pro-plus",
        billingFailureGroup: "insufficient_funds",
        attemptCount: 2,
        outcomeType: "issuer_declined",
      }),
    );
    expect(mockFreezeRateLimitBucketForDelinquency).not.toHaveBeenCalled();
  });

  it.each([
    ["delayed first attempt", 1, 1_782_000_100, 1_782_000_100_000],
    ["automatic retry", 2, 1_782_000_200, 1_782_000_100_000],
    ["retry without a recorded first attempt", 2, 1_782_000_200, undefined],
    ["invalid Stripe event time", 1, 0, undefined],
  ] as const)(
    "uses Stripe time and invoice history for %s",
    async (_label, eventAttempt, eventCreated, firstFailureAt) => {
      mockInvoicePaymentFailedAnalytics({
        billingReason: "subscription_cycle",
        eventAttempt,
        eventCreated,
      });
      mockConvexMutation.mockImplementation((mutation) =>
        Promise.resolve(
          mutation === "involuntaryChurn.recordEvent"
            ? { inserted: true, priorFailureSeen: false, firstFailureAt }
            : { alreadyProcessed: false },
        ),
      );
      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      const fields = mockPostHogEvent.mock.calls.find(
        ([name]) => name === "billing_payment_failed",
      )?.[1] as Record<string, unknown>;
      expect(fields.stripe_invoice_id).toBe("in_payment_failed");
      if (eventCreated) {
        expect(fields.attempt_count).toBe(eventAttempt);
        expect(fields.occurred_at).toBe(
          new Date(eventCreated * 1000).toISOString(),
        );
        expect(mockConvexMutation).toHaveBeenCalledWith(
          "involuntaryChurn.recordEvent",
          expect.objectContaining({
            attemptCount: eventAttempt,
            occurredAt: eventCreated * 1000,
          }),
        );
      } else {
        expect(fields).not.toHaveProperty("occurred_at");
      }
      if (firstFailureAt)
        expect(fields.first_failure_at).toBe(
          new Date(firstFailureAt).toISOString(),
        );
      else expect(fields).not.toHaveProperty("first_failure_at");
    },
  );

  it("freezes remaining credits when a renewal enters past_due", async () => {
    const eventCreated = 1_782_000_100;
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
      eventCreated,
    });

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockFreezeRateLimitBucketForDelinquency).toHaveBeenCalledWith(
      "user_payment_failed",
      "pro-plus",
      {
        subscriptionId: "sub_payment_failed",
        invoiceId: "in_payment_failed",
        occurredAtMs: eventCreated * 1000,
      },
    );
    expect(mockPostHogInfo).toHaveBeenCalledWith(
      "billing_delinquency_credit_hold_processed",
      expect.objectContaining({
        event: "billing_delinquency_credit_hold_processed",
        userId: "user_payment_failed",
        user_ids: ["user_payment_failed"],
        org_id: "org_payment_failed",
        stripe_customer_id: "cus_payment_failed",
        stripe_subscription_id: "sub_payment_failed",
        stripe_invoice_id: "in_payment_failed",
        subscription_tier: "pro-plus",
        subscription_status: "past_due",
        billing_reason: "subscription_cycle",
        transition_at_ms: eventCreated * 1000,
        applied_user_count: 1,
        already_applied_user_count: 0,
        stale_user_count: 0,
        remaining_points: 100_000,
      }),
    );
  });

  it("records a selected card even when the failure ledger has no matching row", async () => {
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
    });
    mockConstructEvent.mockReturnValue({
      id: "evt_card_selected",
      type: "customer.updated",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "cus_payment_failed",
          invoice_settings: { default_payment_method: "pm_recovery" },
        },
        previous_attributes: {
          invoice_settings: { default_payment_method: "pm_old" },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_payment_failed",
      metadata: { workOSOrganizationId: "org_payment_failed" },
      invoice_settings: { default_payment_method: "pm_recovery" },
    } as never);
    mockListSubscriptions.mockResolvedValue({
      data: [{ id: "sub_payment_failed", status: "past_due" }],
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_payment_failed",
      status: "past_due",
      customer: "cus_payment_failed",
      collection_method: "charge_automatically",
      default_payment_method: "pm_old",
      latest_invoice: "in_payment_failed",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_pro_plus",
              lookup_key: "pro-plus-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro_plus",
                name: "HackerAI Pro Plus",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([
          { userId: "user_payment_failed" },
          { userId: "user_without_failure" },
        ]),
    } as never);
    mockConvexMutation.mockImplementation((mutation, args: any) =>
      Promise.resolve(
        mutation === "involuntaryChurn.recordEvent"
          ? args.userId === "user_payment_failed"
            ? {
                inserted: true,
                priorFailureSeen: true,
                recoveryResult: "payment_method_updated",
              }
            : {
                inserted: false,
                priorFailureSeen: false,
                recoveryResult: undefined,
              }
          : { alreadyProcessed: false },
      ),
    );

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockListSubscriptions).toHaveBeenCalledWith({
      customer: "cus_payment_failed",
      status: "all",
      limit: 100,
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "involuntaryChurn.recordEvent",
      expect.objectContaining({
        stripeEventId: "evt_card_selected",
        stripeEventType: "customer.updated",
        stripeInvoiceId: "in_payment_failed",
        stripeSubscriptionId: "sub_payment_failed",
        attemptCount: 2,
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "payment_method_updated",
      expect.objectContaining({
        userId: "user_payment_failed",
        stripe_event_id: "evt_card_selected",
        stripe_event_type: "customer.updated",
        stripe_invoice_id: "in_payment_failed",
        recovery_result: "payment_method_updated",
        $insert_id:
          "payment_method_updated:evt_card_selected:sub_payment_failed:user_payment_failed",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "payment_method_updated",
      expect.objectContaining({ userId: "user_without_failure" }),
    );
    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      "sub_payment_failed",
      { default_payment_method: "pm_recovery" },
      { idempotencyKey: "recovery-card:sub_payment_failed:evt_card_selected" },
    );
    expect(mockListStripeEvents).toHaveBeenCalledWith({
      type: "customer.subscription.updated",
      created: { gte: expect.any(Number) },
      limit: 100,
    });
    expect(mockPayInvoice).toHaveBeenCalledWith(
      "in_payment_failed",
      { payment_method: "pm_recovery" },
      { idempotencyKey: "recovery-payment:in_payment_failed:pm_recovery" },
    );
    expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
  });

  it("records a default payment method change from customer.updated", async () => {
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
    });
    mockConstructEvent.mockReturnValue({
      id: "evt_customer_updated",
      type: "customer.updated",
      created: 1_782_000_300,
      data: {
        object: {
          id: "cus_payment_failed",
          invoice_settings: { default_payment_method: "pm_recovery" },
        },
        previous_attributes: {
          invoice_settings: { default_payment_method: "pm_previous" },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_payment_failed",
      metadata: { workOSOrganizationId: "org_payment_failed" },
      invoice_settings: { default_payment_method: "pm_recovery" },
    } as never);
    mockListSubscriptions.mockResolvedValue({
      data: [{ id: "sub_payment_failed", status: "past_due" }],
    } as never);
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_payment_failed",
      status: "past_due",
      customer: "cus_payment_failed",
      collection_method: "charge_automatically",
      latest_invoice: "in_payment_failed",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_pro_plus",
              lookup_key: "pro-plus-monthly-plan",
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_pro_plus",
                name: "HackerAI Pro Plus",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);
    mockConvexMutation.mockImplementation((mutation) =>
      Promise.resolve(
        mutation === "involuntaryChurn.recordEvent"
          ? {
              inserted: true,
              priorFailureSeen: true,
              recoveryResult: "payment_method_updated",
            }
          : { alreadyProcessed: false },
      ),
    );

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "involuntaryChurn.recordEvent",
      expect.objectContaining({
        stripeEventId: "evt_customer_updated",
        stripeEventType: "customer.updated",
        stripeInvoiceId: "in_payment_failed",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "payment_method_updated",
      expect.objectContaining({
        stripe_event_id: "evt_customer_updated",
        stripe_event_type: "customer.updated",
      }),
    );
  });

  it("ignores card attachments until a default payment method is selected", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_only_attached",
      type: "payment_method.attached",
      data: { object: { id: "pm_new", customer: "cus_payment_failed" } },
    });
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockPayInvoice).not.toHaveBeenCalled();
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "payment_method_updated",
      expect.anything(),
    );
  });

  it.each([
    { default_source: "card_old" },
    { invoice_settings: { default_payment_method: "pm_new" } },
  ])(
    "ignores customer updates without a changed default payment method",
    async (previous) => {
      mockConstructEvent.mockReturnValue({
        id: "evt_unrelated_update",
        type: "customer.updated",
        data: {
          object: {
            id: "cus_payment_failed",
            invoice_settings: { default_payment_method: "pm_new" },
          },
          previous_attributes: previous,
        },
      });
      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockPayInvoice).not.toHaveBeenCalled();
      expect(mockListSubscriptions).not.toHaveBeenCalled();
      expect(mockPostHogEvent).not.toHaveBeenCalledWith(
        "payment_method_updated",
        expect.anything(),
      );
    },
  );

  it("does not acknowledge a card update if subscription retrieval fails", async () => {
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
    });
    mockConstructEvent.mockReturnValue({
      id: "evt_lookup_outage",
      type: "customer.updated",
      data: {
        object: {
          id: "cus_payment_failed",
          invoice_settings: { default_payment_method: "pm_new" },
        },
        previous_attributes: {
          invoice_settings: { default_payment_method: "pm_old" },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_payment_failed",
      metadata: { workOSOrganizationId: "org_payment_failed" },
      invoice_settings: { default_payment_method: "pm_new" },
    } as never);
    mockListSubscriptions.mockResolvedValue({
      data: [{ id: "sub_payment_failed", status: "past_due" }],
      has_more: false,
    } as never);
    mockRetrieveSubscription.mockRejectedValue(
      new Error("Stripe temporarily unavailable") as never,
    );
    const { POST } = await import("../route");
    await expect(POST(makeWebhookRequest())).rejects.toThrow(
      "Stripe temporarily unavailable",
    );
    expect(mockPayInvoice).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.checkAndMarkWebhook",
      expect.objectContaining({ checkOnly: false }),
    );
  });

  it("ignores a stale default-card event after another card was selected", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_stale_card",
      type: "customer.updated",
      data: {
        object: {
          id: "cus_payment_failed",
          invoice_settings: { default_payment_method: "pm_stale" },
        },
        previous_attributes: {
          invoice_settings: { default_payment_method: "pm_old" },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_payment_failed",
      invoice_settings: { default_payment_method: "pm_newest" },
    } as never);
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    expect(mockPayInvoice).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "payment_method_updated",
      expect.anything(),
    );
  });

  it("recovers a failed renewal through card selection, invoice payment, and restored access", async () => {
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
    });
    const subscription = (await mockRetrieveSubscription()) as any;
    Object.assign(subscription, {
      customer: "cus_payment_failed",
      collection_method: "charge_automatically",
      default_payment_method: "pm_old",
      latest_invoice: "in_payment_failed",
    });
    subscription.items.data[0].current_period_end = 1_785_000_000;
    const invoice = (await mockRetrieveInvoice()) as any;
    invoice.lines = {
      data: [
        subscriptionInvoiceLine("sub_payment_failed", "price_pro_plus", 6000),
      ],
    };
    const customer = {
      id: "cus_payment_failed",
      metadata: { workOSOrganizationId: "org_payment_failed" },
      invoice_settings: { default_payment_method: "pm_old" },
    };
    mockRetrieveCustomer.mockResolvedValue(customer as never);
    mockListSubscriptions.mockResolvedValue({
      data: [subscription],
      has_more: false,
    } as never);
    let accessHeld = false;
    mockFreezeRateLimitBucketForDelinquency.mockImplementation(async () => {
      accessHeld = true;
      return {
        outcome: "applied",
        remainingPoints: 100_000,
        previousAllocationPoints: 250_000,
      };
    });
    mockResetRateLimitBucketAfterPayment.mockImplementation(async () => {
      const wasHeld = accessHeld;
      accessHeld = false;
      return {
        outcome: "applied",
        recoveredFromPaymentFailure: wasHeld,
        paymentFailureAtMs: 1_782_000_000_000,
      };
    });
    const processed = new Set<string>();
    let failureRecorded = false;
    mockConvexMutation.mockImplementation(async (mutation, args: any) => {
      if (mutation === "extraUsage.checkAndMarkWebhook") {
        const alreadyProcessed = processed.has(args.eventId);
        if (!args.checkOnly) processed.add(args.eventId);
        return { alreadyProcessed };
      }
      if (mutation === "involuntaryChurn.recordEvent") {
        if (args.stripeEventType === "invoice.payment_failed")
          failureRecorded = true;
        return {
          inserted: true,
          priorFailureSeen: failureRecorded,
          recoveryResult:
            args.stripeEventType === "invoice.paid" ? "recovered" : "pending",
        };
      }
      return { alreadyProcessed: false };
    });
    mockUpdateSubscription.mockImplementation(async (_id, params: any) => {
      Object.assign(subscription, params);
      return subscription;
    });
    mockPayInvoice.mockImplementation(async (_id, params: any) => {
      expect(subscription.default_payment_method).toBe("pm_recovery");
      expect(params.payment_method).toBe("pm_recovery");
      Object.assign(invoice, {
        status: "paid",
        amount_paid: 6000,
        amount_remaining: 0,
        status_transitions: { paid_at: 1_782_000_400 },
      });
      subscription.status = "active";
      return invoice;
    });
    const { POST } = await import("../route");
    await POST(makeWebhookRequest());
    expect(accessHeld).toBe(true);

    customer.invoice_settings.default_payment_method = "pm_recovery";
    mockConstructEvent.mockReturnValue({
      id: "evt_select_recovery",
      type: "customer.updated",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: customer,
        previous_attributes: {
          invoice_settings: { default_payment_method: "pm_old" },
        },
      },
    });
    await POST(makeWebhookRequest());
    expect(mockPayInvoice).toHaveBeenCalledTimes(1);
    expect(accessHeld).toBe(true);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "payment_method_updated",
      expect.objectContaining({ stripe_invoice_id: "in_payment_failed" }),
    );

    // Stripe can deliver the subscription's card-update event after payment.
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_card",
      type: "customer.subscription.updated",
      created: 1_782_000_300,
      data: {
        object: subscription,
        previous_attributes: { default_payment_method: "pm_old" },
      },
    });
    await POST(makeWebhookRequest());
    expect(mockPayInvoice).toHaveBeenCalledTimes(1);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "payment_method_updated",
      expect.objectContaining({
        stripe_event_id: "evt_subscription_card",
        subscription_status: "active",
      }),
    );

    mockConstructEvent.mockReturnValue({
      id: "evt_recovery_paid",
      type: "invoice.paid",
      created: 1_782_000_400,
      data: { object: invoice },
    });
    await POST(makeWebhookRequest());
    expect(accessHeld).toBe(false);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_recovered",
      expect.objectContaining({ stripe_invoice_id: "in_payment_failed" }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "invoice_paid",
      expect.objectContaining({ $set: { subscription_tier: "pro-plus" } }),
    );
    await POST(makeWebhookRequest());
    expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledTimes(1);
  });

  it("ignores customer.updated events unrelated to payment methods", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_customer_metadata_updated",
      type: "customer.updated",
      created: 1_782_000_400,
      data: {
        object: { id: "cus_payment_failed" },
        previous_attributes: { metadata: { source: "old" } },
      },
    });

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "involuntaryChurn.recordEvent",
      expect.anything(),
    );
  });

  it("does not freeze credits for a stale failure whose invoice is already paid", async () => {
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      invoiceStatus: "paid",
      subscriptionStatus: "active",
    });

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockFreezeRateLimitBucketForDelinquency).not.toHaveBeenCalled();
  });

  it("leaves a failed-renewal webhook unmarked when the credit hold fails", async () => {
    mockInvoicePaymentFailedAnalytics({
      billingReason: "subscription_cycle",
      subscriptionStatus: "past_due",
    });
    mockFreezeRateLimitBucketForDelinquency.mockRejectedValueOnce(
      new Error("Redis down"),
    );

    const { POST } = await import("../route");

    await expect(POST(makeWebhookRequest())).rejects.toThrow("Redis down");
    expect(mockConvexMutation).toHaveBeenCalledTimes(1);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.checkAndMarkWebhook",
      {
        serviceKey: "service_key",
        eventId: "evt_invoice_payment_failed",
        checkOnly: true,
      },
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.anything(),
    );
  });

  it("falls back to the expanded PaymentIntent when charge hydration fails", async () => {
    mockInvoicePaymentFailedAnalytics({
      paymentIntentError: new Error("Stripe request failed"),
    });

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockPostHogWarn).toHaveBeenCalledWith(
      "subscription_payment_failure_payment_intent_retrieve_failed",
      expect.objectContaining({
        stripe_invoice_id: "in_payment_failed",
        stripe_payment_intent_id: "pi_payment_failed",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.objectContaining({
        billing_failure_group: "insufficient_funds",
        stripe_payment_intent_id: "pi_payment_failed",
        stripe_charge_id: "ch_payment_failed",
      }),
    );
  });

  it("uses an expanded PaymentIntent without retrieving a missing latest charge", async () => {
    mockInvoicePaymentFailedAnalytics({
      invoicePaymentIntent: expandedInvoicePaymentIntent(null),
    });

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockRetrievePaymentIntent).not.toHaveBeenCalled();
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.objectContaining({
        billing_failure_group: "insufficient_funds",
        stripe_payment_intent_id: "pi_payment_failed",
      }),
    );
  });

  it("uses an already-hydrated charge without retrieving the PaymentIntent", async () => {
    mockInvoicePaymentFailedAnalytics({
      invoicePaymentIntent: hydratedPaymentIntent(),
    });

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockRetrievePaymentIntent).not.toHaveBeenCalled();
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.objectContaining({
        billing_failure_group: "insufficient_funds",
        outcome_reason: "insufficient_funds",
        card_country: "US",
      }),
    );
  });

  it("keeps the unknown fallback when an invoice has no PaymentIntent", async () => {
    mockInvoicePaymentFailedAnalytics({ invoicePaymentIntent: null });

    const { POST } = await import("../route");
    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockRetrievePaymentIntent).not.toHaveBeenCalled();
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.objectContaining({
        billing_failure_group: "unknown",
        stripe_payment_intent_id: undefined,
      }),
    );
  });

  it.each([
    { plan: "team-monthly-plan", forgets: true },
    // A personal plan can end in the organization that now has a Team.
    { plan: "pro-monthly-plan", forgets: false },
  ])(
    "forgets the Team's paid month when its subscription ends ($plan)",
    async ({ plan, forgets }) => {
      mockConstructEvent.mockReturnValue({
        id: "evt_ended",
        type: "customer.subscription.deleted",
        data: {
          object: {
            id: "sub_ended",
            customer: "cus_ended",
            items: {
              data: [
                {
                  quantity: 2,
                  price: {
                    id: "price_ended",
                    lookup_key: plan,
                    recurring: { interval: "month", interval_count: 1 },
                  },
                },
              ],
            },
            metadata: {},
          },
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_ended",
        metadata: { workOSOrganizationId: "org_ended" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest.fn().mockResolvedValue([{ userId: "user_a" }]),
      } as never);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);

      expect(mockClearTeamPaidPeriod.mock.calls).toEqual(
        forgets ? [["org_ended", "sub_ended"]] : [],
      );
    },
  );

  it("enriches payment-failed subscription cancellations with billing failure classification", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_deleted_payment_failed",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_deleted_payment_failed",
          customer: "cus_deleted_payment_failed",
          latest_invoice: "in_deleted_payment_failed",
          items: {
            data: [
              {
                price: {
                  id: "price_ultra",
                  lookup_key: "ultra-monthly-plan",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
          metadata: {},
          cancellation_details: {
            reason: "payment_failed",
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_deleted_payment_failed",
      metadata: {
        workOSOrganizationId: "org_deleted_payment_failed",
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest
        .fn()
        .mockResolvedValue([{ userId: "user_deleted_payment_failed" }]),
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_deleted_payment_failed",
      customer: "cus_deleted_payment_failed",
      amount_due: 20000,
      amount_remaining: 20000,
      currency: "usd",
      status: "open",
      collection_method: "charge_automatically",
      billing_reason: "subscription_cycle",
      attempt_count: 4,
      next_payment_attempt: null,
      parent: {
        subscription_details: {
          subscription: "sub_deleted_payment_failed",
        },
      },
      payments: {
        data: [
          {
            is_default: true,
            payment: {
              type: "payment_intent",
              payment_intent: {
                id: "pi_deleted_payment_failed",
                last_payment_error: {
                  code: "card_declined",
                  decline_code: "transaction_not_allowed",
                  charge: "ch_deleted_payment_failed",
                  payment_method: { type: "card" },
                },
                latest_charge: "ch_deleted_payment_failed",
              },
            },
          },
        ],
      },
    } as never);
    mockRetrievePaymentIntent.mockResolvedValue({
      id: "pi_deleted_payment_failed",
      last_payment_error: {
        code: "card_declined",
        decline_code: "transaction_not_allowed",
        charge: "ch_deleted_payment_failed",
        payment_method: { type: "card" },
      },
      latest_charge: {
        id: "ch_deleted_payment_failed",
        failure_code: "card_declined",
        outcome: {
          type: "issuer_declined",
          reason: "transaction_not_allowed",
          network_status: "declined_by_network",
          network_decline_code: "57",
          risk_level: "normal",
        },
        payment_method_details: {
          type: "card",
          card: {
            brand: "mastercard",
            country: "MA",
            funding: "debit",
          },
        },
      },
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockRetrieveInvoice).toHaveBeenCalledWith(
      "in_deleted_payment_failed",
      { expand: ["payments.data.payment.payment_intent"] },
    );
    expect(mockRetrievePaymentIntent).toHaveBeenCalledWith(
      "pi_deleted_payment_failed",
      { expand: ["latest_charge"] },
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "subscription_cancelled",
      expect.objectContaining({
        userId: "user_deleted_payment_failed",
        org_id: "org_deleted_payment_failed",
        tier: "ultra",
        cancellation_reason: "payment_failed",
        churn_type: "involuntary",
        voluntary_churn: false,
        involuntary_churn: true,
        stripe_event_id: "evt_subscription_deleted_payment_failed",
        $set: { subscription_tier: "free" },
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "billing_payment_failed",
      expect.objectContaining({
        userId: "user_deleted_payment_failed",
        org_id: "org_deleted_payment_failed",
        subscription_tier: "ultra",
        plan: "ultra-monthly-plan",
        billing_failure_lifecycle: "subscription_deleted",
        billing_failure_stage: "renewal",
        billing_failure_group: "transaction_not_allowed",
        stripe_customer_id: "cus_deleted_payment_failed",
        stripe_subscription_id: "sub_deleted_payment_failed",
        stripe_invoice_id: "in_deleted_payment_failed",
        stripe_event_id: "evt_subscription_deleted_payment_failed",
        $insert_id:
          "billing_payment_failed:evt_subscription_deleted_payment_failed:user_deleted_payment_failed",
      }),
    );
    expect(
      mockPostHogEvent.mock.calls.find(
        ([name]) => name === "billing_payment_failed",
      )?.[1],
    ).not.toHaveProperty("first_failure_at");
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "involuntaryChurn.recordEvent",
      expect.objectContaining({
        stripeEventId: "evt_subscription_deleted_payment_failed",
        stripeEventType: "customer.subscription.deleted",
        userId: "user_deleted_payment_failed",
        stripeSubscriptionId: "sub_deleted_payment_failed",
        stripeInvoiceId: "in_deleted_payment_failed",
        subscriptionTier: "ultra",
        billingFailureGroup: "transaction_not_allowed",
        attemptCount: 4,
      }),
    );
  });

  it.each([
    ["open", "resolved"],
    ["uncollectible", "resolved"],
    ["open", "empty"],
    ["uncollectible", "empty"],
    ["uncollectible", "failed"],
    ["open", "requested"],
  ])(
    "retires an unpaid %s renewal with %s user resolution",
    async (status, userResolution) => {
      const { invoice, subscription } = mockLateRenewal();
      if (userResolution === "empty") {
        mockListMemberships.mockResolvedValue({
          autoPagination: jest.fn().mockResolvedValue([]),
        } as never);
      } else if (userResolution === "failed") {
        mockListMemberships.mockRejectedValue(
          new Error("WorkOS unavailable") as never,
        );
      }
      const canceled = {
        ...subscription,
        ...(userResolution === "requested" && {
          cancellation_details: { reason: "cancellation_requested" },
        }),
        items: {
          data: [
            {
              ...subscription.items.data[0],
              price: {
                ...subscription.items.data[0].price,
                recurring: {
                  interval: "month",
                  interval_count: 1,
                  usage_type: "licensed",
                },
              },
            },
          ],
        },
      };
      mockConstructEvent.mockReturnValue({
        id: "evt_canceled_renewal",
        type: "customer.subscription.deleted",
        created: subscription.ended_at,
        data: { object: canceled },
      });
      mockRetrieveInvoice.mockResolvedValue({
        ...invoice,
        status,
        amount_paid: 0,
        amount_remaining: 2500,
        status_transitions: { paid_at: null },
      } as never);
      mockListInvoicePayments.mockResolvedValue({
        data: [],
        has_more: false,
      } as never);

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockVoidInvoice).toHaveBeenCalledWith(invoice.id);
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
      expect(mockCreateRefund).not.toHaveBeenCalled();
      expect(mockPostHogInfo).toHaveBeenCalledWith(
        "billing_canceled_renewal_cleanup",
        expect.objectContaining({
          result: "voided",
          stripe_invoice_id: invoice.id,
        }),
      );

      // A replay observes Stripe's durable void state and does not void again.
      mockRetrieveInvoice.mockResolvedValue({
        ...invoice,
        status: "void",
        amount_paid: 0,
        amount_remaining: 0,
        status_transitions: { voided_at: subscription.ended_at },
      } as never);
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockVoidInvoice).toHaveBeenCalledTimes(1);
    },
  );

  it("retries cancellation cleanup after a Stripe write failure", async () => {
    const { invoice, subscription } = mockLateRenewal();
    mockConstructEvent.mockReturnValue({
      id: "evt_canceled_renewal_retry",
      type: "customer.subscription.deleted",
      created: subscription.ended_at,
      data: {
        object: {
          ...subscription,
          items: {
            data: [
              {
                id: "si_late",
                quantity: 1,
                price: {
                  ...subscription.items.data[0].price,
                  recurring: { usage_type: "licensed" },
                },
              },
            ],
          },
        },
      },
    });
    mockRetrieveInvoice.mockResolvedValue({
      ...invoice,
      status: "uncollectible",
      amount_paid: 0,
      amount_remaining: 2500,
    } as never);
    mockListInvoicePayments.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    mockVoidInvoice.mockRejectedValueOnce(
      new Error("Invoice write permission missing") as never,
    );
    const { POST } = await import("../route");
    await expect(POST(makeWebhookRequest())).rejects.toThrow(
      "Invoice write permission missing",
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.checkAndMarkWebhook",
      { serviceKey: "service_key", eventId: "evt_canceled_renewal_retry" },
    );
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockVoidInvoice).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "cleans up a known grandfathered plan before a failed subscription lookup (void retry: %s)",
    async (failVoid) => {
      const { invoice, subscription } = mockLateRenewal();
      const priceId = HACKERAI_PRO_20_MONTHLY_PRICE_ID;
      mockConstructEvent.mockReturnValue({
        id: "evt_canceled_grandfathered",
        type: "customer.subscription.deleted",
        data: {
          object: {
            ...subscription,
            items: {
              data: [
                {
                  ...subscription.items.data[0],
                  price: {
                    ...subscription.items.data[0].price,
                    id: priceId,
                    lookup_key: null,
                    recurring: { usage_type: "licensed" },
                  },
                },
              ],
            },
          },
        },
      });
      mockRetrieveInvoice.mockResolvedValue({
        ...invoice,
        status: "uncollectible",
        amount_paid: 0,
        amount_remaining: 2500,
        lines: {
          has_more: false,
          data: [
            {
              ...invoice.lines.data[0],
              pricing: { price_details: { price: priceId } },
            },
          ],
        },
      } as never);
      mockRetrieveSubscription.mockRejectedValue(
        new Error("Subscription lookup unavailable") as never,
      );
      mockListInvoicePayments.mockResolvedValue({
        data: [],
        has_more: false,
      } as never);
      const { POST } = await import("../route");
      if (failVoid) {
        mockVoidInvoice.mockRejectedValueOnce(
          new Error("Invoice write permission missing") as never,
        );
        await expect(POST(makeWebhookRequest())).rejects.toThrow(
          "Invoice write permission missing",
        );
        expect(mockRetrieveSubscription).not.toHaveBeenCalled();
        expect(mockConvexMutation).not.toHaveBeenCalledWith(
          "extraUsage.checkAndMarkWebhook",
          { serviceKey: "service_key", eventId: "evt_canceled_grandfathered" },
        );
      }
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockVoidInvoice).toHaveBeenCalledWith(invoice.id);
      expect(mockVoidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
        mockRetrieveSubscription.mock.invocationCallOrder[0],
      );
      expect(mockResetRateLimitBucketAfterPayment).not.toHaveBeenCalled();
    },
  );

  it("completes terminal cancellation bookkeeping before retrying failed hydration", async () => {
    mockGetReferralRewardConfig.mockReturnValue({
      enabled: true,
      referrerRewardDollars: 10,
    });
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_deleted_retry",
      type: "customer.subscription.deleted",
      created: 1_782_000_500,
      data: {
        object: {
          id: "sub_deleted_retry",
          customer: "cus_deleted_retry",
          latest_invoice: "in_deleted_retry",
          items: {
            data: [
              {
                price: {
                  id: "price_pro",
                  lookup_key: "pro-monthly-plan",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
          metadata: {},
          cancellation_details: { reason: "payment_failed" },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_deleted_retry",
      metadata: { workOSOrganizationId: "org_deleted_retry" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_retry" }]),
    } as never);
    mockRetrieveInvoice.mockRejectedValue(new Error("Stripe unavailable"));

    const { POST } = await import("../route");

    await expect(POST(makeWebhookRequest())).rejects.toThrow(
      "Failed to hydrate payment-failed invoice in_deleted_retry",
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "cancellationReasons.markCancellationCompleted",
      expect.objectContaining({ stripeSubscriptionId: "sub_deleted_retry" }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "subscription_cancelled",
      expect.objectContaining({
        userId: "user_retry",
        cancellation_reason: "payment_failed",
        stripe_event_id: "evt_subscription_deleted_retry",
      }),
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "referrals.setReferralCodesPaidEligibility",
      expect.objectContaining({
        userIds: ["user_retry"],
        active: false,
      }),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.checkAndMarkWebhook",
      {
        serviceKey: "service_key",
        eventId: "evt_subscription_deleted_retry",
      },
    );
  });

  it("skips deleted legacy PentestGPT subscriptions that do not have a HackerAI price lookup key", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_deleted_legacy",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_legacy_deleted",
          customer: "cus_migrated",
          items: {
            data: [
              {
                price: {
                  id: "price_legacy",
                  lookup_key: null,
                },
              },
            ],
          },
          metadata: {},
          cancellation_details: {
            reason: "cancellation_requested",
          },
        },
      },
    });
    mockRetrieveSubscription.mockResolvedValue({
      id: "sub_legacy_deleted",
      metadata: {},
      items: {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_legacy",
              lookup_key: null,
              recurring: { interval: "month", interval_count: 1 },
              product: {
                id: "prod_legacy",
                name: "PentestGPT Pro Subscription",
                metadata: {},
              },
            },
          },
        ],
      },
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ received: true });
    expect(mockRetrieveSubscription).toHaveBeenCalledWith(
      "sub_legacy_deleted",
      {
        expand: ["items.data.price", "items.data.price.product"],
      },
    );
    expect(mockRetrieveCustomer).not.toHaveBeenCalled();
    expect(mockListMemberships).not.toHaveBeenCalled();
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "subscription_cancelled",
      expect.anything(),
    );
    expect(console.info).toHaveBeenCalledWith(
      "[Subscription Webhook] subscription.deleted: skipping legacy PentestGPT subscription sub_legacy_deleted for customer cus_migrated",
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "referrals.setReferralCodesPaidEligibility",
      expect.anything(),
    );
  });

  it("marks a retention pause effective and tags churn analytics when the paused subscription ends", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_subscription_deleted_pause",
      type: "customer.subscription.deleted",
      created: 1_790_000_000,
      data: {
        object: {
          id: "sub_paused",
          customer: "cus_paused",
          items: {
            data: [
              {
                quantity: 1,
                price: {
                  id: "price_pro_plus",
                  lookup_key: "pro-plus-monthly-plan",
                  unit_amount: 6000,
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
          metadata: {
            hackeraiPauseId: "pause_1",
            hackeraiPauseMonths: "2",
            hackeraiPauseResumeAt: "1795000000000",
            hackeraiPauseRequestedAt: "1780000000000",
          },
          cancellation_details: {
            reason: "cancellation_requested",
          },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      deleted: false,
      id: "cus_paused",
      metadata: {
        workOSOrganizationId: "org_paused",
      },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_paused" }]),
    } as never);
    mockConvexMutation.mockImplementation((mutation) =>
      Promise.resolve(
        mutation === "cancellationReasons.markCancellationCompleted"
          ? { matchedCount: 1, updatedCount: 1 }
          : mutation === "subscriptionPauses.markPauseEffective"
            ? { updatedCount: 1 }
            : { alreadyProcessed: false },
      ),
    );

    const { POST } = await import("../route");

    const response = await POST(makeWebhookRequest());

    expect(response.status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markPauseEffective",
      {
        serviceKey: "service_key",
        stripeSubscriptionId: "sub_paused",
        pausedAt: 1_790_000_000_000,
      },
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "subscription_cancelled",
      expect.objectContaining({
        userId: "user_paused",
        churn_type: "voluntary",
        retention_pause: true,
        retention_offer_accepted: "pause",
        pause_months: 2,
        pause_id: "pause_1",
        pause_resume_at: new Date(1_795_000_000_000).toISOString(),
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.cancellationCompleted,
      expect.objectContaining({
        retention_pause: true,
        cancellation_completion_type: "deleted",
        $insert_id: cancellationCompletionInsertId("sub_paused"),
      }),
    );
  });

  describe("subscription_deleted failure step", () => {
    const requestId = "iad1::delqa-1794168000000-abcdef123456";
    const build = "b".repeat(40);

    // clearAllMocks keeps implementations; do not leak a throwing event fake.
    afterEach(() => mockPostHogEvent.mockReset());

    /** Payment-failed paused deletion whose success path enters every boundary. */
    function mockPaymentFailedDeletion({
      priceId = "price_PRIVATE_deleted",
      latestInvoice = "in_PRIVATE_deleted",
      failedMutation,
      failure,
    }: {
      priceId?: string;
      latestInvoice?: string | null;
      failedMutation?: string;
      failure?: Error;
    } = {}) {
      jest.replaceProperty(process, "env", {
        ...process.env,
        VERCEL_GIT_COMMIT_SHA: build,
      });
      mockGetReferralRewardConfig.mockReturnValue({
        enabled: true,
        referrerRewardDollars: 10,
      });
      mockConstructEvent.mockReturnValue({
        id: "evt_PRIVATE_deleted",
        type: "customer.subscription.deleted",
        created: 1_790_000_000,
        data: {
          object: {
            id: "sub_PRIVATE_deleted",
            customer: "cus_PRIVATE_deleted",
            status: "canceled",
            latest_invoice: latestInvoice,
            cancellation_details: { reason: "payment_failed" },
            metadata: {
              hackeraiPauseId: "pause_PRIVATE",
              hackeraiPauseMonths: "2",
              hackeraiPauseResumeAt: "1795000000000",
            },
            items: {
              data: [
                {
                  id: "si_PRIVATE_deleted",
                  quantity: 1,
                  price: {
                    id: priceId,
                    lookup_key: null,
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
        },
      });
      mockRetrieveSubscription.mockResolvedValue({
        id: "sub_PRIVATE_deleted",
        metadata: {},
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: "price_PRIVATE_resolved",
                lookup_key: "pro-monthly-plan",
                unit_amount: 2500,
                recurring: { interval: "month", interval_count: 1 },
                product: { id: "prod_PRIVATE", name: "HackerAI Pro" },
              },
            },
          ],
        },
      } as never);
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_PRIVATE_deleted",
        metadata: { workOSOrganizationId: "org_PRIVATE_deleted" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_PRIVATE_deleted" }]),
      } as never);
      mockRetrieveInvoice.mockResolvedValue({
        id: "in_PRIVATE_deleted",
        customer: "cus_PRIVATE_deleted",
        amount_due: 2500,
        amount_remaining: 2500,
        currency: "usd",
        status: "open",
        collection_method: "charge_automatically",
        billing_reason: "subscription_cycle",
        attempt_count: 4,
        parent: {
          subscription_details: { subscription: "sub_PRIVATE_deleted" },
        },
        payments: {
          data: [
            {
              is_default: true,
              payment: {
                type: "payment_intent",
                payment_intent: hydratedPaymentIntent(),
              },
            },
          ],
        },
      } as never);
      mockConvexMutation.mockImplementation((mutation) => {
        if (mutation === failedMutation) return Promise.reject(failure);
        return Promise.resolve(
          mutation === "cancellationReasons.markCancellationCompleted"
            ? { matchedCount: 1, updatedCount: 1 }
            : mutation === "subscriptionPauses.markPauseEffective"
              ? { updatedCount: 1 }
              : mutation === "involuntaryChurn.recordEvent"
                ? { inserted: true, priorFailureSeen: false }
                : { alreadyProcessed: false },
        );
      });
    }

    const mutationCalls = (name: string) =>
      mockConvexMutation.mock.calls.filter(([mutation]) => mutation === name)
        .length;

    /** Count each external effect so a failed request cannot hide a replay. */
    const deletionProgress = () => ({
      subscriptionLookups: mockRetrieveSubscription.mock.calls.length,
      customerLookups: mockRetrieveCustomer.mock.calls.length,
      cancellationCompletions: mutationCalls(
        "cancellationReasons.markCancellationCompleted",
      ),
      pauseUpdates: mutationCalls("subscriptionPauses.markPauseEffective"),
      referralUpdates: mutationCalls(
        "referrals.setReferralCodesPaidEligibility",
      ),
      invoiceReads: mockRetrieveInvoice.mock.calls.length,
      churnRecords: mutationCalls("involuntaryChurn.recordEvent"),
      paymentFailedEvents: mockPostHogEvent.mock.calls.filter(
        ([event]) => event === PAID_FUNNEL_EVENTS.billingPaymentFailed,
      ).length,
      invoiceVoids: mockVoidInvoice.mock.calls.length,
      idempotencyChecks: mutationCalls("extraUsage.checkAndMarkWebhook"),
    });

    const failureContexts = () =>
      mockPostHogWarn.mock.calls.filter(
        ([event]) => event === "subscription_webhook_failure_context",
      );

    const noProgress = {
      subscriptionLookups: 0,
      customerLookups: 0,
      cancellationCompletions: 0,
      pauseUpdates: 0,
      referralUpdates: 0,
      invoiceReads: 0,
      churnRecords: 0,
      paymentFailedEvents: 0,
      invoiceVoids: 0,
      // Only the check-only read; a failure must never mark the event processed.
      idempotencyChecks: 1,
    };
    const throughReferral = {
      ...noProgress,
      subscriptionLookups: 1,
      customerLookups: 1,
      cancellationCompletions: 1,
      pauseUpdates: 1,
      referralUpdates: 1,
    };

    it.each([
      {
        step: "void_unpaid_canceled_renewal_invoice",
        arrange: (failure: Error) => {
          mockPaymentFailedDeletion({
            priceId: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
          });
          mockRetrieveInvoice.mockRejectedValueOnce(failure as never);
        },
        thrown: "original",
        progress: { ...noProgress, invoiceReads: 1 },
      },
      {
        step: "record_cancellation_completed",
        arrange: (failure: Error) =>
          mockPaymentFailedDeletion({
            failedMutation: "cancellationReasons.markCancellationCompleted",
            failure,
          }),
        thrown: "original",
        progress: {
          ...noProgress,
          subscriptionLookups: 1,
          customerLookups: 1,
          cancellationCompletions: 1,
        },
      },
      {
        // The handler's own hydration throw follows this boundary's null result.
        step: "retrieve_invoice_for_failure_analytics",
        arrange: (failure: Error) => {
          mockPaymentFailedDeletion();
          mockRetrieveInvoice.mockRejectedValueOnce(failure as never);
        },
        thrown: "Failed to hydrate payment-failed invoice",
        progress: { ...throughReferral, invoiceReads: 1 },
      },
      {
        step: "record_involuntary_churn_event",
        arrange: (failure: Error) =>
          mockPaymentFailedDeletion({
            failedMutation: "involuntaryChurn.recordEvent",
            failure,
          }),
        thrown: "original",
        progress: { ...throughReferral, invoiceReads: 1, churnRecords: 1 },
      },
      {
        step: "emit_billing_payment_failed",
        arrange: (failure: Error) => {
          mockPaymentFailedDeletion();
          mockPostHogEvent.mockImplementation((event) => {
            if (event === PAID_FUNNEL_EVENTS.billingPaymentFailed)
              throw failure;
          });
        },
        thrown: "original",
        progress: {
          ...throughReferral,
          invoiceReads: 1,
          churnRecords: 1,
          paymentFailedEvents: 1,
        },
      },
      {
        // A synchronous throw after the referral update must not blame it.
        step: "require_payment_failed_invoice_id",
        arrange: () => mockPaymentFailedDeletion({ latestInvoice: null }),
        thrown: "is missing its latest invoice",
        progress: throughReferral,
      },
    ])(
      "records $step as the last entered deletion step",
      async ({ step, arrange, thrown, progress }) => {
        const failure = new Error("PRIVATE_FAILURE");
        arrange(failure);
        const { POST } = await import("../route");
        const rejection = expect(
          POST(makeWebhookRequest({ requestId })),
        ).rejects;
        if (thrown === "original") await rejection.toBe(failure);
        else await rejection.toThrow(thrown);

        expect(deletionProgress()).toEqual(progress);
        expect(failureContexts()).toEqual([
          [
            "subscription_webhook_failure_context",
            {
              diagnostic_version: 1,
              webhook_phase: "subscription_deleted",
              subscription_deleted_step: step,
              request_id: requestId,
              web_build_commit: build,
            },
          ],
        ]);
        expect(JSON.stringify(failureContexts())).not.toContain("PRIVATE");
      },
    );

    it("keeps the deletion step request-local and omits it in other phases", async () => {
      const deletionFailure = new Error("PRIVATE_DELETION");
      mockPaymentFailedDeletion({
        failedMutation: "cancellationReasons.markCancellationCompleted",
        failure: deletionFailure,
      });
      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest({ requestId }))).rejects.toBe(
        deletionFailure,
      );

      const { subscription } = mockLateRenewal();
      subscription.cancellation_details.reason = "cancellation_requested";
      const invoiceFailure = new Error("PRIVATE_INVOICE");
      mockUpdateInvoice.mockRejectedValueOnce(invoiceFailure as never);
      await expect(POST(makeWebhookRequest({ requestId }))).rejects.toBe(
        invoiceFailure,
      );

      expect(failureContexts()).toEqual([
        [
          "subscription_webhook_failure_context",
          expect.objectContaining({
            webhook_phase: "subscription_deleted",
            subscription_deleted_step: "record_cancellation_completed",
          }),
        ],
        [
          "subscription_webhook_failure_context",
          {
            diagnostic_version: 1,
            webhook_phase: "invoice_paid",
            request_id: requestId,
            web_build_commit: build,
          },
        ],
      ]);
    });
  });

  describe("default-card recovery failure step", () => {
    const requestId = "iad1::cardqa-1794168000000-abcdef123456";
    const build = "c".repeat(40);

    // clearAllMocks keeps implementations and one-shot values; reset the
    // boundaries these cases make throw so no failure leaks into later tests.
    afterEach(() => {
      for (const mock of [
        mockPostHogEvent,
        mockRetrieveCustomer,
        mockHasActiveSuspensionForUser,
        mockListSubscriptions,
        mockRetrieveSubscription,
        mockRetrieveInvoice,
        mockListStripeEvents,
        mockUpdateSubscription,
        mockPayInvoice,
      ])
        mock.mockReset();
    });

    /**
     * A renewal recovery whose success path enters every boundary: the
     * customer scope replaces a stale subscription default before paying.
     */
    function mockCardRecovery({
      scope = "customer",
      failedMutation,
      failure,
      laterSubscriptionUpdateFailure = false,
    }: {
      scope?: "customer" | "subscription";
      failedMutation?: string;
      failure?: Error;
      laterSubscriptionUpdateFailure?: boolean;
    } = {}) {
      jest.replaceProperty(process, "env", {
        ...process.env,
        VERCEL_GIT_COMMIT_SHA: build,
      });
      const created = Math.floor(Date.now() / 1000);
      mockConstructEvent.mockReturnValue(
        scope === "customer"
          ? {
              id: "evt_PRIVATE_card",
              type: "customer.updated",
              created,
              data: {
                object: {
                  id: "cus_PRIVATE_card",
                  invoice_settings: {
                    default_payment_method: "pm_PRIVATE_new",
                  },
                },
                previous_attributes: {
                  invoice_settings: {
                    default_payment_method: "pm_PRIVATE_old",
                  },
                },
              },
            }
          : {
              id: "evt_PRIVATE_card",
              type: "customer.subscription.updated",
              created,
              data: {
                object: {
                  id: "sub_PRIVATE_card",
                  customer: "cus_PRIVATE_card",
                  default_payment_method: "pm_PRIVATE_new",
                  cancel_at_period_end: false,
                  metadata: {},
                },
                previous_attributes: {
                  default_payment_method: "pm_PRIVATE_old",
                  // Makes the later, unrelated handler write a reversal.
                  ...(laterSubscriptionUpdateFailure && {
                    cancel_at_period_end: true,
                  }),
                },
              },
            },
      );
      mockRetrieveCustomer.mockResolvedValue({
        id: "cus_PRIVATE_card",
        metadata: { workOSOrganizationId: "org_PRIVATE_card" },
        invoice_settings: { default_payment_method: "pm_PRIVATE_new" },
      } as never);
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_PRIVATE_card" }]),
      } as never);
      mockHasActiveSuspensionForUser.mockResolvedValue(false as never);
      mockListSubscriptions.mockResolvedValue({
        data: [{ id: "sub_PRIVATE_card", status: "past_due" }],
        has_more: false,
      } as never);
      const subscription = {
        id: "sub_PRIVATE_card",
        status: "past_due",
        customer: "cus_PRIVATE_card",
        collection_method: "charge_automatically",
        default_payment_method:
          scope === "customer" ? "pm_PRIVATE_old" : "pm_PRIVATE_new",
        latest_invoice: "in_PRIVATE_card",
        metadata: {},
        items: {
          data: [
            {
              quantity: 1,
              price: {
                id: "price_PRIVATE_card",
                lookup_key: "pro-plus-monthly-plan",
                recurring: { interval: "month", interval_count: 1 },
                product: {
                  id: "prod_PRIVATE_card",
                  name: "HackerAI Pro Plus",
                  metadata: {},
                },
              },
            },
          ],
        },
      };
      mockRetrieveSubscription.mockResolvedValue(subscription as never);
      mockRetrieveInvoice.mockResolvedValue({
        id: "in_PRIVATE_card",
        customer: "cus_PRIVATE_card",
        amount_due: 6000,
        amount_remaining: 6000,
        currency: "usd",
        status: "open",
        collection_method: "charge_automatically",
        billing_reason: "subscription_cycle",
        attempt_count: 2,
        parent: { subscription_details: { subscription: "sub_PRIVATE_card" } },
        payments: {
          data: [
            {
              is_default: true,
              payment: {
                type: "payment_intent",
                payment_intent: {
                  ...hydratedPaymentIntent(),
                  status: "requires_payment_method",
                },
              },
            },
          ],
        },
      } as never);
      mockListStripeEvents.mockResolvedValue({
        data: [],
        has_more: false,
      } as never);
      mockUpdateSubscription.mockResolvedValue({} as never);
      mockPayInvoice.mockResolvedValue({ status: "paid" } as never);
      mockConvexMutation.mockImplementation((mutation) => {
        if (mutation === failedMutation) return Promise.reject(failure);
        return Promise.resolve(
          mutation === "involuntaryChurn.recordEvent"
            ? {
                inserted: true,
                priorFailureSeen: true,
                recoveryResult: "payment_method_updated",
              }
            : { alreadyProcessed: false },
        );
      });
      return { subscription };
    }

    const mutationCalls = (name: string) =>
      mockConvexMutation.mock.calls.filter(([mutation]) => mutation === name)
        .length;

    /** Count each external effect so a failed request cannot hide a charge. */
    const recoveryProgress = () => ({
      customerLookups: mockRetrieveCustomer.mock.calls.length,
      suspensionChecks: mockHasActiveSuspensionForUser.mock.calls.length,
      subscriptionLists: mockListSubscriptions.mock.calls.length,
      subscriptionLookups: mockRetrieveSubscription.mock.calls.length,
      cardSelectedEvents: mockPostHogEvent.mock.calls.filter(
        ([event]) => event === PAID_FUNNEL_EVENTS.paymentMethodUpdated,
      ).length,
      invoiceReads: mockRetrieveInvoice.mock.calls.length,
      churnRecords: mutationCalls("involuntaryChurn.recordEvent"),
      historyReads: mockListStripeEvents.mock.calls.length,
      defaultUpdates: mockUpdateSubscription.mock.calls.length,
      invoicePayments: mockPayInvoice.mock.calls.length,
      // Only the check-only read; a failure must never mark the event processed.
      idempotencyChecks: mutationCalls("extraUsage.checkAndMarkWebhook"),
    });

    const failureContexts = () =>
      mockPostHogWarn.mock.calls.filter(
        ([event]) => event === "subscription_webhook_failure_context",
      );

    const recoveryContext = (
      phase: "customer_updated" | "subscription_updated",
      step: string,
      request = requestId,
    ) => [
      "subscription_webhook_failure_context",
      {
        diagnostic_version: 1,
        webhook_phase: phase,
        payment_method_recovery_diagnostic_version: 1,
        payment_method_recovery_step: step,
        ...(step === "pay_invoice"
          ? {
              payment_method_recovery_intent_status_v1:
                "requires_payment_method",
            }
          : {}),
        request_id: request,
        web_build_commit: build,
      },
    ];

    const noProgress = {
      customerLookups: 0,
      suspensionChecks: 0,
      subscriptionLists: 0,
      subscriptionLookups: 0,
      cardSelectedEvents: 0,
      invoiceReads: 0,
      churnRecords: 0,
      historyReads: 0,
      defaultUpdates: 0,
      invoicePayments: 0,
      idempotencyChecks: 1,
    };
    // The handler's freshness read precedes the shared user resolver's read.
    const usersResolved = { ...noProgress, customerLookups: 2 };
    const suspensionsChecked = { ...usersResolved, suspensionChecks: 1 };
    const subscriptionsListed = { ...suspensionsChecked, subscriptionLists: 1 };
    const subscriptionResolved = {
      ...subscriptionsListed,
      subscriptionLookups: 1,
    };
    const cardSelected = { ...subscriptionResolved, cardSelectedEvents: 1 };
    const invoiceRead = { ...cardSelected, invoiceReads: 1 };
    const churnRecorded = { ...invoiceRead, churnRecords: 1 };
    const historyRead = { ...churnRecorded, historyReads: 1 };
    const defaultUpdated = { ...historyRead, defaultUpdates: 1 };

    it.each([
      {
        step: "retrieve_customer",
        arrange: (failure: Error) =>
          mockRetrieveCustomer.mockRejectedValueOnce(failure as never),
        thrown: "original",
        progress: { ...noProgress, customerLookups: 1 },
      },
      {
        // The shared resolver swallows its read; the handler throws its own.
        step: "resolve_customer_users",
        arrange: (failure: Error) =>
          mockRetrieveCustomer
            .mockResolvedValueOnce({
              id: "cus_PRIVATE_card",
              invoice_settings: { default_payment_method: "pm_PRIVATE_new" },
            } as never)
            .mockRejectedValueOnce(failure as never),
        thrown: "Payment recovery customer lookup failed",
        progress: usersResolved,
      },
      {
        step: "check_user_suspensions",
        arrange: (failure: Error) =>
          mockHasActiveSuspensionForUser.mockRejectedValueOnce(
            failure as never,
          ),
        thrown: "original",
        progress: suspensionsChecked,
      },
      {
        step: "list_subscriptions",
        arrange: (failure: Error) =>
          mockListSubscriptions.mockRejectedValueOnce(failure as never),
        thrown: "original",
        progress: subscriptionsListed,
      },
      {
        step: "resolve_subscription",
        arrange: (failure: Error) =>
          mockRetrieveSubscription.mockRejectedValueOnce(failure as never),
        thrown: "original",
        progress: subscriptionResolved,
      },
      {
        step: "emit_payment_method_updated",
        arrange: (failure: Error) =>
          mockPostHogEvent.mockImplementation((event) => {
            if (event === PAID_FUNNEL_EVENTS.paymentMethodUpdated)
              throw failure;
          }),
        thrown: "original",
        progress: cardSelected,
      },
      {
        // The lookup helper swallows its read; the handler throws its own.
        step: "retrieve_invoice",
        arrange: (failure: Error) =>
          mockRetrieveInvoice.mockRejectedValueOnce(failure as never),
        thrown: "Payment recovery invoice lookup failed",
        progress: invoiceRead,
      },
      {
        step: "record_involuntary_churn_event",
        failedMutation: "involuntaryChurn.recordEvent",
        thrown: "original",
        progress: churnRecorded,
      },
      {
        // An eligibility read inside the shared helper must not blame the
        // completed churn write that preceded it.
        step: "recover_subscription_payment",
        arrange: (
          failure: Error,
          { subscription }: ReturnType<typeof mockCardRecovery>,
        ) => {
          Object.defineProperty(subscription, "pause_collection", {
            get: () => {
              throw failure;
            },
          });
        },
        thrown: "original",
        progress: churnRecorded,
      },
      {
        step: "check_subscription_default_history",
        arrange: (failure: Error) =>
          mockListStripeEvents.mockRejectedValueOnce(failure as never),
        thrown: "original",
        progress: historyRead,
      },
      {
        step: "update_subscription_default",
        arrange: (failure: Error) =>
          mockUpdateSubscription.mockRejectedValueOnce(failure as never),
        thrown: "original",
        progress: defaultUpdated,
      },
      {
        step: "pay_invoice",
        arrange: (failure: Error) =>
          mockPayInvoice.mockRejectedValueOnce(failure as never),
        thrown: "original",
        progress: { ...defaultUpdated, invoicePayments: 1 },
      },
    ])(
      "records $step as the last entered customer recovery step",
      async ({ step, arrange, failedMutation, thrown, progress }) => {
        const failure = new Error("PRIVATE_FAILURE");
        const fixture = mockCardRecovery({ failedMutation, failure });
        arrange?.(failure, fixture);
        const { POST } = await import("../route");
        const rejection = expect(
          POST(makeWebhookRequest({ requestId })),
        ).rejects;
        if (thrown === "original") await rejection.toBe(failure);
        else await rejection.toThrow(thrown);

        expect(recoveryProgress()).toEqual(progress);
        if (progress.defaultUpdates) {
          expect(mockUpdateSubscription).toHaveBeenCalledWith(
            "sub_PRIVATE_card",
            { default_payment_method: "pm_PRIVATE_new" },
            {
              idempotencyKey: "recovery-card:sub_PRIVATE_card:evt_PRIVATE_card",
            },
          );
        }
        if (progress.invoicePayments) {
          expect(mockPayInvoice).toHaveBeenCalledWith(
            "in_PRIVATE_card",
            { payment_method: "pm_PRIVATE_new" },
            {
              idempotencyKey: "recovery-payment:in_PRIVATE_card:pm_PRIVATE_new",
            },
          );
          expect(
            mockUpdateSubscription.mock.invocationCallOrder[0],
          ).toBeLessThan(mockPayInvoice.mock.invocationCallOrder[0]);
        }
        expect(failureContexts()).toEqual([
          recoveryContext("customer_updated", step),
        ]);
        expect(JSON.stringify(failureContexts())).not.toContain("PRIVATE");
      },
    );

    it.each([
      {
        step: "resolve_subscription",
        arrange: (failure: Error) =>
          mockRetrieveSubscription.mockRejectedValueOnce(failure as never),
        payments: 0,
      },
      {
        // The subscription already uses the selected card: no history or update.
        step: "pay_invoice",
        arrange: (failure: Error) =>
          mockPayInvoice.mockRejectedValueOnce(failure as never),
        payments: 1,
      },
    ])(
      "records $step for a subscription-scoped card selection",
      async ({ step, arrange, payments }) => {
        const failure = new Error("PRIVATE_FAILURE");
        mockCardRecovery({ scope: "subscription" });
        arrange(failure);
        const { POST } = await import("../route");
        await expect(POST(makeWebhookRequest({ requestId }))).rejects.toBe(
          failure,
        );

        expect(recoveryProgress()).toEqual(
          expect.objectContaining({
            // Only the shared user resolver reads the customer.
            customerLookups: 1,
            subscriptionLists: 0,
            historyReads: 0,
            defaultUpdates: 0,
            invoicePayments: payments,
            idempotencyChecks: 1,
          }),
        );
        expect(failureContexts()).toEqual([
          recoveryContext("subscription_updated", step),
        ]);
      },
    );

    it("does not attribute a later subscription-update failure to completed recovery", async () => {
      const laterFailure = new Error("PRIVATE_REVERSAL");
      mockCardRecovery({
        scope: "subscription",
        laterSubscriptionUpdateFailure: true,
        failedMutation: "cancellationReasons.markCancellationReversed",
        failure: laterFailure,
      });
      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest({ requestId }))).rejects.toBe(
        laterFailure,
      );

      // Recovery finished, then the unrelated handler failed in the same phase.
      expect(mockPayInvoice).toHaveBeenCalledTimes(1);
      expect(
        mutationCalls("cancellationReasons.markCancellationReversed"),
      ).toBe(1);
      expect(failureContexts()).toEqual([
        [
          "subscription_webhook_failure_context",
          {
            diagnostic_version: 1,
            webhook_phase: "subscription_updated",
            request_id: requestId,
            web_build_commit: build,
          },
        ],
      ]);
    });

    it("omits the recovery step after a successful recovery in a later phase", async () => {
      mockCardRecovery();
      const scheduleFailure = new Error("PRIVATE_SCHEDULE");
      const { after } = await import("next/server");
      jest.mocked(after).mockImplementationOnce(() => {
        throw scheduleFailure;
      });
      const { POST } = await import("../route");
      await expect(POST(makeWebhookRequest({ requestId }))).rejects.toBe(
        scheduleFailure,
      );

      expect(recoveryProgress()).toEqual({
        ...defaultUpdated,
        invoicePayments: 1,
      });
      expect(failureContexts()).toEqual([
        [
          "subscription_webhook_failure_context",
          {
            diagnostic_version: 1,
            webhook_phase: "schedule_flush",
            request_id: requestId,
            web_build_commit: build,
          },
        ],
      ]);
    });

    it("keeps concurrent recovery steps request-local", async () => {
      mockCardRecovery();
      const payFailure = new Error("PRIVATE_PAY");
      let payEntered!: () => void;
      const payStarted = new Promise<void>((resolve) => {
        payEntered = resolve;
      });
      let rejectPay!: (error: Error) => void;
      mockPayInvoice.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectPay = reject;
            payEntered();
          }),
      );
      const { POST } = await import("../route");
      const paymentRequest = "iad1::payqa-1794168000000-abcdef123456";
      const pendingPayment = expect(
        POST(makeWebhookRequest({ requestId: paymentRequest })),
      ).rejects.toBe(payFailure);
      await payStarted;

      // A second delivery fails earlier while the first is still paying.
      const lookupFailure = new Error("PRIVATE_LOOKUP");
      mockRetrieveSubscription.mockRejectedValueOnce(lookupFailure as never);
      const lookupRequest = "iad1::subqa-1794168000000-abcdef123456";
      await expect(
        POST(makeWebhookRequest({ requestId: lookupRequest })),
      ).rejects.toBe(lookupFailure);
      rejectPay(payFailure);
      await pendingPayment;

      expect(mockPayInvoice).toHaveBeenCalledTimes(1);
      expect(failureContexts()).toEqual([
        recoveryContext(
          "customer_updated",
          "resolve_subscription",
          lookupRequest,
        ),
        recoveryContext("customer_updated", "pay_invoice", paymentRequest),
      ]);
    });
  });

  it("records reversals against the event's attempt and occurrence time", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_reversed",
      type: "customer.subscription.updated",
      created: 1_800_000_000,
      data: {
        previous_attributes: { cancel_at_period_end: true },
        object: {
          id: "sub_123",
          customer: "cus_123",
          cancel_at_period_end: false,
          metadata: { hackerai_cancellation_reason_id: "reason_123" },
        },
      },
    });
    const { POST } = await import("../route");
    expect((await POST(makeWebhookRequest())).status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "cancellationReasons.markCancellationReversed",
      expect.objectContaining({
        cancellationReasonId: "reason_123",
        stripeSubscriptionId: "sub_123",
        stripeCustomerId: "cus_123",
        reversedAt: 1_800_000_000_000,
      }),
    );
  });

  it("propagates a retryable failure when cancellation completion persistence fails", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_scheduled",
      type: "customer.subscription.updated",
      created: 1_800_000_010,
      data: {
        previous_attributes: { cancel_at_period_end: false },
        object: {
          id: "sub_123",
          customer: "cus_123",
          cancel_at_period_end: true,
          canceled_at: 1_800_000_000,
          metadata: { hackerai_cancellation_reason_id: "reason_123" },
          items: { data: [] },
        },
      },
    });
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_123",
      metadata: { workOSOrganizationId: "org_123" },
    } as never);
    mockListMemberships.mockResolvedValue({
      autoPagination: jest.fn().mockResolvedValue([{ userId: "user_123" }]),
    } as never);
    mockConvexMutation.mockImplementation((name) =>
      name === "cancellationReasons.markCancellationCompleted"
        ? Promise.reject(new Error("Unavailable"))
        : Promise.resolve({ alreadyProcessed: false }),
    );
    const { POST } = await import("../route");
    await expect(POST(makeWebhookRequest())).rejects.toThrow("Unavailable");
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "cancellationReasons.markCancellationCompleted",
      expect.objectContaining({
        cancellationReasonId: "reason_123",
        completedAt: 1_800_000_000_000,
      }),
    );
  });

  describe("Pro $29-only included usage allowance", () => {
    const periodEnd = 1_803_000_000;

    it.each([
      {
        label: "live $29/month Pro price ID",
        price: {
          id: HACKERAI_PRO_29_MONTHLY_PRICE_ID,
          lookup_key: "pro-monthly-plan",
          currency: "usd",
          unit_amount: 2900,
          type: "recurring",
          recurring: {
            interval: "month",
            interval_count: 1,
            usage_type: "licensed",
          },
        },
        amountPaid: 2900,
        expectedAllocation: PRO_29_MONTHLY_INCLUDED_USAGE_POINTS,
      },
      {
        label: "test-mode $29/month Pro price object",
        price: {
          id: "price_test_pro_29",
          lookup_key: "pro-monthly-plan",
          currency: "usd",
          unit_amount: 2900,
          type: "recurring",
          recurring: {
            interval: "month",
            interval_count: 1,
            usage_type: "licensed",
          },
        },
        amountPaid: 2900,
        expectedAllocation: PRO_29_MONTHLY_INCLUDED_USAGE_POINTS,
      },
      {
        label: "grandfathered $25/month Pro price",
        price: {
          id: "price_1S0pbLFAn4ulhcn18Ld9qiRm",
          lookup_key: null,
          currency: "usd",
          unit_amount: 2500,
          type: "recurring",
          recurring: {
            interval: "month",
            interval_count: 1,
            usage_type: "licensed",
          },
          product: {
            id: "prod_hackerai_pro",
            name: "HackerAI Pro",
            metadata: {},
          },
        },
        amountPaid: 2500,
        expectedAllocation: undefined,
      },
      {
        label: "$288/year ($24/mo) annual Pro price",
        price: {
          id: "price_1UNkGkFAn4ulhcn1f5MAsSQJ",
          lookup_key: "pro-yearly-plan",
          currency: "usd",
          unit_amount: 28800,
          type: "recurring",
          recurring: {
            interval: "year",
            interval_count: 1,
            usage_type: "licensed",
          },
        },
        amountPaid: 28800,
        expectedAllocation: undefined,
      },
    ])(
      "resets included usage for $label with allocation=$expectedAllocation",
      async ({ price, amountPaid, expectedAllocation }) => {
        mockConstructEvent.mockReturnValue({
          id: `evt_pro_${price.id}`,
          type: "invoice.paid",
          data: {
            object: {
              id: `in_${price.id}`,
              customer: "cus_pro_variant",
              amount_paid: amountPaid,
              currency: "usd",
              billing_reason: "subscription_cycle",
              parent: {
                subscription_details: { subscription: "sub_pro_variant" },
              },
              lines: {
                data: [
                  subscriptionInvoiceLine(
                    "sub_pro_variant",
                    price.id,
                    amountPaid,
                  ),
                ],
              },
              status_transitions: { paid_at: 1_800_000_000 },
            },
          },
        });
        mockRetrieveCustomer.mockResolvedValue({
          deleted: false,
          id: "cus_pro_variant",
          metadata: { workOSOrganizationId: "org_pro_variant" },
        });
        mockListMemberships.mockResolvedValue({
          autoPagination: jest
            .fn()
            .mockResolvedValue([{ userId: "user_pro_variant" }]),
        });
        mockRetrieveSubscription.mockResolvedValue({
          id: "sub_pro_variant",
          status: "active",
          latest_invoice: `in_${price.id}`,
          metadata: {},
          items: {
            data: [
              {
                quantity: 1,
                current_period_end: periodEnd,
                price,
              },
            ],
          },
        });
        mockResetRateLimitBucketAfterPayment.mockResolvedValue({
          outcome: "applied",
          recoveredFromPaymentFailure: false,
        });

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);
        expect(mockResetRateLimitBucketAfterPayment).toHaveBeenCalledWith(
          "user_pro_variant",
          "pro",
          expect.objectContaining({
            subscriptionId: "sub_pro_variant",
            invoiceId: `in_${price.id}`,
          }),
          price.recurring.interval === "month" ? periodEnd : undefined,
          expectedAllocation,
        );
      },
    );

    it.each([
      {
        dollars: 20,
        previousPrice: {
          id: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
          lookup_key: null,
        },
        oldCycleAllocationPoints: 200_000,
      },
      {
        dollars: 29,
        previousPrice: {
          id: "price_test_pro_29",
          lookup_key: "pro-monthly-plan",
        },
        oldCycleAllocationPoints: PRO_29_MONTHLY_INCLUDED_USAGE_POINTS,
      },
    ])(
      "carries the $$dollars/mo Pro cycle into a Pro+ upgrade",
      async ({ dollars, previousPrice, oldCycleAllocationPoints }) => {
        mockConstructEvent.mockReturnValue({
          id: "evt_upgrade_from_pro_29",
          type: "customer.subscription.updated",
          created: 1_800_000_050,
          data: {
            previous_attributes: {
              items: {
                data: [
                  {
                    price: {
                      ...previousPrice,
                      currency: "usd",
                      unit_amount: dollars * 100,
                      type: "recurring",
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
            object: {
              id: "sub_upgrade_29",
              customer: "cus_upgrade_29",
              status: "active",
              latest_invoice: "in_upgrade_29",
              metadata: {},
              items: {
                data: [
                  {
                    quantity: 1,
                    current_period_end: periodEnd,
                    price: {
                      id: "price_pro_plus_60",
                      lookup_key: "pro-plus-monthly-plan",
                      currency: "usd",
                      unit_amount: 6000,
                      type: "recurring",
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
          },
        });
        mockRetrieveCustomer.mockResolvedValue({
          deleted: false,
          id: "cus_upgrade_29",
          metadata: { workOSOrganizationId: "org_upgrade_29" },
        });
        mockListMemberships.mockResolvedValue({
          autoPagination: jest
            .fn()
            .mockResolvedValue([{ userId: "user_upgrade_29" }]),
        });
        mockRetrieveInvoice.mockResolvedValue({
          id: "in_upgrade_29",
          status: "open",
        });

        const { POST } = await import("../route");
        expect((await POST(makeWebhookRequest())).status).toBe(200);
        expect(mockStashTierChangeBucketState).toHaveBeenCalledWith(
          "user_upgrade_29",
          "pro",
          expect.objectContaining({
            oldCycleAllocationPoints,
          }),
        );
        expect(
          mockStashTierChangeBucketState.mock.calls[0][2],
        ).not.toHaveProperty("targetPeriodEndSeconds");
      },
    );

    it("passes targetPeriodEndSeconds when stashing an annual-to-monthly tier upgrade", async () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const newMonthlyPeriodEnd = nowSeconds + 30 * 24 * 60 * 60;
      mockConstructEvent.mockReturnValue({
        id: "evt_annual_to_monthly_upgrade",
        type: "customer.subscription.updated",
        created: nowSeconds,
        data: {
          previous_attributes: {
            items: {
              data: [
                {
                  quantity: 1,
                  price: {
                    id: "price_pro_yearly_288",
                    lookup_key: "pro-yearly-plan",
                    currency: "usd",
                    unit_amount: 28800,
                    type: "recurring",
                    recurring: {
                      interval: "year",
                      interval_count: 1,
                      usage_type: "licensed",
                    },
                  },
                },
              ],
            },
          },
          object: {
            id: "sub_annual_to_monthly",
            customer: "cus_annual_to_monthly",
            status: "active",
            latest_invoice: "in_annual_to_monthly",
            metadata: {},
            items: {
              data: [
                {
                  quantity: 1,
                  current_period_start: nowSeconds,
                  current_period_end: newMonthlyPeriodEnd,
                  price: {
                    id: "price_pro_plus_60",
                    lookup_key: "pro-plus-monthly-plan",
                    currency: "usd",
                    unit_amount: 6000,
                    type: "recurring",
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
        },
      });
      mockRetrieveCustomer.mockResolvedValue({
        deleted: false,
        id: "cus_annual_to_monthly",
        metadata: { workOSOrganizationId: "org_annual_to_monthly" },
      });
      mockListMemberships.mockResolvedValue({
        autoPagination: jest
          .fn()
          .mockResolvedValue([{ userId: "user_annual_to_monthly" }]),
      });
      mockRetrieveInvoice.mockResolvedValue({
        id: "in_annual_to_monthly",
        status: "open",
      });

      const { POST } = await import("../route");
      expect((await POST(makeWebhookRequest())).status).toBe(200);
      expect(mockStashTierChangeBucketState).toHaveBeenCalledWith(
        "user_annual_to_monthly",
        "pro",
        expect.objectContaining({
          targetPeriodEndSeconds: newMonthlyPeriodEnd,
        }),
      );
    });
  });
});
