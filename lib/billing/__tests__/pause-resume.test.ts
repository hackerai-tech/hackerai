import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { PAID_FUNNEL_EVENTS } from "@/lib/analytics/paid-funnel";
import { PAUSE_RESUME_PAYMENT_MESSAGES } from "@/lib/billing/pause-resume-payment";
import { PAUSE_RESUME_RETRY_DELAY_MS } from "@/lib/billing/retention-offers";

const mockListSubscriptions = jest.fn();
const mockCreateSubscription = jest.fn();
const mockRetrieveInvoice = jest.fn();
const mockRetrievePaymentMethod = jest.fn();
const mockListPaymentMethods = jest.fn();
const mockRetrieveCustomer = jest.fn();
const mockConvexMutation = jest.fn();
const mockConvexQuery = jest.fn();
const mockPostHogEvent = jest.fn();
const mockPostHogError = jest.fn();
const mockAssertUserCanStartBillingTransaction = jest.fn();

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    subscriptions: {
      list: mockListSubscriptions,
      create: mockCreateSubscription,
    },
    invoices: {
      retrieve: mockRetrieveInvoice,
    },
    paymentMethods: {
      retrieve: mockRetrievePaymentMethod,
      list: mockListPaymentMethods,
    },
    customers: {
      retrieve: mockRetrieveCustomer,
    },
  },
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    mutation: mockConvexMutation,
    query: mockConvexQuery,
  }),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    subscriptionPauses: {
      getActivePauseForUser: "subscriptionPauses.getActivePauseForUser",
      claimResume: "subscriptionPauses.claimResume",
      authorizeResumeSideEffect: "subscriptionPauses.authorizeResumeSideEffect",
      markPauseSuperseded: "subscriptionPauses.markPauseSuperseded",
      markResumeFailed: "subscriptionPauses.markResumeFailed",
      markResumeSucceeded: "subscriptionPauses.markResumeSucceeded",
    },
  },
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: mockPostHogEvent,
    info: jest.fn(),
    warn: jest.fn(),
    error: mockPostHogError,
  },
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanStartBillingTransaction:
    mockAssertUserCanStartBillingTransaction,
}));

const NOW = 1_795_000_000_000;

function pauseRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "pause_1",
    userId: "user_123",
    organizationId: "org_123",
    stripeCustomerId: "cus_123",
    stripeSubscriptionId: "sub_old",
    stripePriceId: "price_pro_plus",
    stripePriceLookupKey: "pro-plus-monthly-plan",
    subscriptionTier: "pro-plus",
    quantity: 1,
    stripePaymentMethodId: "pm_123",
    reasonCategory: "not_using_enough",
    pauseMonths: 2,
    requestedAt: NOW - 90 * 86_400_000,
    pauseEffectiveAt: NOW - 60 * 86_400_000,
    resumeAt: NOW,
    status: "paused",
    resumeAttemptCount: 0,
    ...overrides,
  };
}

const HOSTED_URL = "https://invoice.stripe.com/i/acct_1/test_resume";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** First invoice of a resume subscription, open on Stripe's hosted page. */
function resumeInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "in_resume",
    customer: "cus_123",
    status: "open",
    billing_reason: "subscription_create",
    collection_method: "charge_automatically",
    amount_remaining: 6000,
    hosted_invoice_url: HOSTED_URL,
    parent: { subscription_details: { subscription: "sub_pending" } },
    ...overrides,
  };
}

/** A subscription this pause's "Resume now" flow created. */
function resumeSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_pending",
    customer: "cus_123",
    status: "incomplete",
    created: Math.floor(NOW / 1000),
    latest_invoice: "in_resume",
    metadata: {
      checkoutType: "pause_resume",
      checkoutSource: "pause_resume",
      checkoutSurface: "account_settings",
      hackeraiPauseId: "pause_1",
      hackeraiResumedFromSubscriptionId: "sub_old",
    },
    items: { data: [{ quantity: 1, price: { id: "price_pro_plus" } }] },
    ...overrides,
  };
}

function mutationCalls(name: string) {
  return mockConvexMutation.mock.calls
    .filter(([mutation]) => mutation === name)
    .map(([, args]) => args as Record<string, unknown>);
}

describe("resumePausedSubscription", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockAssertUserCanStartBillingTransaction.mockResolvedValue(undefined);
    mockConvexMutation.mockImplementation((async (
      name: string,
      args: Record<string, unknown>,
    ) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 1,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
          id: args.pauseId,
        });
      }
      if (name === "subscriptionPauses.authorizeResumeSideEffect") {
        return true;
      }
      return null;
    }) as never);
    mockListSubscriptions.mockResolvedValue({ data: [] } as never);
    mockRetrievePaymentMethod.mockResolvedValue({
      id: "pm_123",
      customer: "cus_123",
    } as never);
    mockCreateSubscription.mockResolvedValue({
      id: "sub_new",
      status: "active",
    } as never);
  });

  afterEach(() => {
    if (originalServiceKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  it("re-creates the subscription with the saved card and marks the pause resumed", async () => {
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toEqual({
      outcome: "resumed",
      stripeSubscriptionId: "sub_new",
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.claimResume",
      expect.objectContaining({ pauseId: "pause_1", manual: false, now: NOW }),
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.authorizeResumeSideEffect",
      expect.objectContaining({
        pauseId: "pause_1",
        resumeClaimedAt: NOW,
        resumeAttemptCount: 1,
      }),
    );
    expect(mockCreateSubscription).toHaveBeenCalledWith(
      {
        customer: "cus_123",
        items: [{ price: "price_pro_plus", quantity: 1 }],
        default_payment_method: "pm_123",
        payment_behavior: "error_if_incomplete",
        metadata: expect.objectContaining({
          checkoutType: "pause_resume",
          checkoutSource: "pause_resume",
          hackeraiPauseId: "pause_1",
          hackeraiResumedFromSubscriptionId: "sub_old",
        }),
      },
      { idempotencyKey: "pause_resume:pause_1:1" },
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.objectContaining({
        pauseId: "pause_1",
        resumedStripeSubscriptionId: "sub_new",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
      expect.objectContaining({
        userId: "user_123",
        resume_trigger: "cron",
        stripe_subscription_id: "sub_new",
      }),
    );
  });

  it("does nothing when the pause cannot be claimed", async () => {
    mockConvexMutation.mockResolvedValue(null as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      }),
    ).resolves.toEqual({ outcome: "not_claimable" });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
  });

  it.each(["manual", "cron"] as const)(
    "stops a %s resume before contacting Stripe when deletion wins authorization",
    async (trigger) => {
      mockConvexMutation.mockImplementation((async (name: string) => {
        if (name === "subscriptionPauses.claimResume") {
          return pauseRecord({
            status: "resuming",
            resumeAttemptCount: 1,
            resumeClaimedAt: NOW,
            resumeClaimVersion: 2,
          });
        }
        if (name === "subscriptionPauses.authorizeResumeSideEffect") {
          return false;
        }
        return null;
      }) as never);
      const { resumePausedSubscription } = await import("../pause-resume");

      await expect(
        resumePausedSubscription(pauseRecord() as never, {
          trigger,
          now: NOW,
        }),
      ).resolves.toEqual({ outcome: "not_claimable" });
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "subscriptionPauses.authorizeResumeSideEffect",
        expect.objectContaining({ pauseId: "pause_1" }),
      );
      expect(mockListSubscriptions).not.toHaveBeenCalled();
      expect(mockRetrieveInvoice).not.toHaveBeenCalled();
      expect(mockRetrievePaymentMethod).not.toHaveBeenCalled();
      expect(mockCreateSubscription).not.toHaveBeenCalled();
    },
  );

  it("marks the pause superseded when the customer already has a live subscription", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [{ id: "sub_manual", customer: "cus_123", status: "active" }],
    } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "manual",
        now: NOW,
      }),
    ).resolves.toEqual({
      outcome: "superseded",
      stripeSubscriptionId: "sub_manual",
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markPauseSuperseded",
      expect.objectContaining({
        pauseId: "pause_1",
        stripeSubscriptionId: "sub_manual",
      }),
    );
    expect(mockCreateSubscription).not.toHaveBeenCalled();
  });

  it("falls back to the customer's default card when the saved one is gone", async () => {
    mockRetrievePaymentMethod.mockRejectedValue({
      type: "StripeInvalidRequestError",
      code: "resource_missing",
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_123",
      invoice_settings: { default_payment_method: "pm_default" },
    } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(mockCreateSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ default_payment_method: "pm_default" }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  it("fails permanently without a payment method", async () => {
    mockRetrievePaymentMethod.mockResolvedValue({
      id: "pm_123",
      customer: "cus_other",
    } as never);
    mockRetrieveCustomer.mockResolvedValue({
      id: "cus_123",
      invoice_settings: { default_payment_method: null },
    } as never);
    mockListPaymentMethods.mockResolvedValue({ data: [] } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toMatchObject({
      outcome: "failed",
      failureKind: "no_payment_method",
      retryScheduled: false,
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markResumeFailed",
      expect.objectContaining({
        pauseId: "pause_1",
        error: "no_payment_method",
      }),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeFailed",
      expect.objectContaining({ retryAt: expect.any(Number) }),
    );
  });

  it("schedules a retry after a card decline on the automatic path", async () => {
    mockCreateSubscription.mockRejectedValue({
      type: "StripeCardError",
      message: "Your card was declined.",
    } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toMatchObject({
      outcome: "failed",
      failureKind: "payment_failed",
      retryScheduled: true,
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markResumeFailed",
      expect.objectContaining({
        pauseId: "pause_1",
        retryAt: NOW + PAUSE_RESUME_RETRY_DELAY_MS,
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed,
      expect.objectContaining({
        failure_kind: "payment_failed",
        retry_scheduled: true,
      }),
    );
    expect(mockPostHogError).not.toHaveBeenCalled();
  });

  it("keeps the pause and its scheduled resume when a manual attempt fails", async () => {
    const resumeAt = NOW + 30 * DAY_MS;
    mockConvexMutation.mockImplementation((async (name: string) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 1,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
          resumeAt,
        });
      }
      return name === "subscriptionPauses.authorizeResumeSideEffect"
        ? true
        : null;
    }) as never);
    mockCreateSubscription.mockRejectedValue(
      new Error("stripe connection reset") as never,
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(
      pauseRecord({ resumeAt }) as never,
      { trigger: "manual", now: NOW },
    );

    expect(result).toEqual({
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: false,
      message: PAUSE_RESUME_PAYMENT_MESSAGES.resumeFailed,
    });
    // Restored as paused with its original automatic resume, not terminal.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ pauseId: "pause_1", retryAt: resumeAt }),
    ]);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.anything(),
    );
  });

  it("still reports resumed when the Convex bookkeeping write fails after creation", async () => {
    mockConvexMutation.mockImplementation((async (name: string) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 1,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
        });
      }
      if (name === "subscriptionPauses.authorizeResumeSideEffect") {
        return true;
      }
      if (name === "subscriptionPauses.markResumeSucceeded") {
        throw new Error("convex write failed");
      }
      return null;
    }) as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toEqual({
      outcome: "resumed",
      stripeSubscriptionId: "sub_new",
    });
    expect(mockCreateSubscription).toHaveBeenCalledTimes(1);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeFailed",
      expect.anything(),
    );
    expect(mockPostHogError).toHaveBeenCalledWith(
      "subscription_pause_resume_state_update_failed",
      expect.objectContaining({ stripe_subscription_id: "sub_new" }),
    );
  });

  it("reconciles a subscription created by an earlier attempt as resumed", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_from_earlier_attempt",
          customer: "cus_123",
          status: "active",
          items: { data: [{ price: { id: "price_pro_plus" }, quantity: 1 }] },
          metadata: {
            hackeraiPauseId: "pause_1",
            checkoutType: "pause_resume",
          },
        },
      ],
    } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toEqual({
      outcome: "resumed",
      stripeSubscriptionId: "sub_from_earlier_attempt",
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.objectContaining({
        pauseId: "pause_1",
        resumedStripeSubscriptionId: "sub_from_earlier_attempt",
      }),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markPauseSuperseded",
      expect.anything(),
    );
  });
});

describe("manual resume on Stripe's hosted invoice page", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  function claimWith(overrides: Record<string, unknown> = {}) {
    mockConvexMutation.mockImplementation((async (name: string) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 1,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
          ...overrides,
        });
      }
      return name === "subscriptionPauses.authorizeResumeSideEffect"
        ? true
        : null;
    }) as never);
  }

  async function resumeManually(overrides: Record<string, unknown> = {}) {
    claimWith(overrides);
    const { resumePausedSubscription } = await import("../pause-resume");
    return resumePausedSubscription(pauseRecord(overrides) as never, {
      trigger: "manual",
      now: NOW,
    });
  }

  function expectNoResumeSuccess() {
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.anything(),
    );
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
      expect.anything(),
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockAssertUserCanStartBillingTransaction.mockResolvedValue(undefined);
    mockListSubscriptions.mockResolvedValue({ data: [] } as never);
    mockCreateSubscription.mockResolvedValue(
      resumeSubscription({ latest_invoice: resumeInvoice() }) as never,
    );
    mockRetrieveInvoice.mockResolvedValue(resumeInvoice() as never);
  });

  afterEach(() => {
    if (originalServiceKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  it("asks the customer to confirm the original plan without charging the saved card", async () => {
    const resumeAt = NOW + 30 * DAY_MS;

    const result = await resumeManually({ resumeAt });

    expect(result).toEqual({
      outcome: "payment_required",
      stripeSubscriptionId: "sub_pending",
      paymentUrl: HOSTED_URL,
    });
    expect(mockCreateSubscription).toHaveBeenCalledTimes(1);
    const [params, requestOptions] = mockCreateSubscription.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(params).toEqual({
      customer: "cus_123",
      items: [{ price: "price_pro_plus", quantity: 1 }],
      collection_method: "charge_automatically",
      payment_behavior: "default_incomplete",
      payment_settings: {
        payment_method_types: ["card"],
        save_default_payment_method: "on_subscription",
      },
      expand: ["latest_invoice"],
      metadata: {
        checkoutType: "pause_resume",
        checkoutSource: "pause_resume",
        checkoutSurface: "account_settings",
        hackeraiPauseId: "pause_1",
        hackeraiResumedFromSubscriptionId: "sub_old",
      },
    });
    // The card chosen on Stripe's page must win over the pre-pause card.
    expect(params).not.toHaveProperty("default_payment_method");
    expect(mockRetrievePaymentMethod).not.toHaveBeenCalled();
    expect(requestOptions).toEqual({
      idempotencyKey: "pause_resume_manual:pause_1:initial",
    });
    // Backing out leaves the pause usable with its original resume date.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ pauseId: "pause_1", retryAt: resumeAt }),
    ]);
    expectNoResumeSuccess();
  });

  it("re-opens the same unpaid invoice on a repeated click instead of creating another subscription", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription()],
    } as never);

    const result = await resumeManually({
      resumeAt: NOW + 30 * DAY_MS,
      resumeAttemptCount: 2,
    });

    expect(result).toEqual({
      outcome: "payment_required",
      stripeSubscriptionId: "sub_pending",
      paymentUrl: HOSTED_URL,
    });
    expect(mockRetrieveInvoice).toHaveBeenCalledWith("in_resume");
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expectNoResumeSuccess();
  });

  it("starts a fresh payment once Stripe has expired an abandoned one", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        resumeSubscription({
          id: "sub_expired",
          status: "incomplete_expired",
          created: Math.floor((NOW - 2 * DAY_MS) / 1000),
        }),
      ],
    } as never);

    const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

    expect(result).toMatchObject({
      outcome: "payment_required",
      stripeSubscriptionId: "sub_pending",
    });
    expect(mockCreateSubscription).toHaveBeenCalledTimes(1);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markPauseSuperseded",
      expect.anything(),
    );
  });

  it("defers an imminent automatic resume only until the open invoice expires", async () => {
    const resumeAt = NOW + 2 * HOUR_MS;

    await resumeManually({ resumeAt });

    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ retryAt: NOW + DAY_MS }),
    ]);
  });

  it("keeps a terminal resume failure terminal while the customer decides", async () => {
    const result = await resumeManually({
      status: "resume_failed",
      lastResumeError: "Your card was declined.",
      resumeAttemptCount: 3,
    });

    expect(result).toMatchObject({ outcome: "payment_required" });
    const [release] = mutationCalls("subscriptionPauses.markResumeFailed");
    expect(release).toEqual(
      expect.objectContaining({
        pauseId: "pause_1",
        error: "Your card was declined.",
      }),
    );
    // No retryAt: an abandoned page must not re-enable automatic charges.
    expect(release).not.toHaveProperty("retryAt");
  });

  it.each([
    "http://invoice.stripe.com/i/acct_1/test_resume",
    "https://invoice.stripe.com.evil.example/i/test",
    "https://user@invoice.stripe.com/i/test",
    "https://pay.evil.example/i/test",
    null,
  ])(
    "refuses to hand the browser an untrusted payment URL (%s)",
    async (url) => {
      mockCreateSubscription.mockResolvedValue(
        resumeSubscription({
          latest_invoice: resumeInvoice({ hosted_invoice_url: url }),
        }) as never,
      );

      const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

      expect(result).toEqual({
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: true,
        message: PAUSE_RESUME_PAYMENT_MESSAGES.paymentPageUnavailable,
      });
      expectNoResumeSuccess();
    },
  );

  it.each([
    ["void", { status: "void" }],
    ["already-zero", { amount_remaining: 0 }],
    ["another customer's", { customer: "cus_other" }],
    ["renewal", { billing_reason: "subscription_cycle" }],
  ])("refuses a %s invoice as the resume payment", async (_label, invoice) => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription()],
    } as never);
    mockRetrieveInvoice.mockResolvedValue(resumeInvoice(invoice) as never);

    const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.paymentPageUnavailable,
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expectNoResumeSuccess();
  });

  it("reports a paid invoice whose subscription is still settling as pending", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription()],
    } as never);
    mockRetrieveInvoice.mockResolvedValue(
      resumeInvoice({ status: "paid", amount_remaining: 0 }) as never,
    );

    const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

    expect(result).toEqual({
      outcome: "payment_pending",
      stripeSubscriptionId: "sub_pending",
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expectNoResumeSuccess();
  });

  it("completes immediately only when Stripe reports nothing left to pay", async () => {
    mockCreateSubscription.mockResolvedValue(
      resumeSubscription({
        id: "sub_credit",
        status: "active",
        latest_invoice: resumeInvoice({ status: "paid", amount_remaining: 0 }),
      }) as never,
    );

    const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

    expect(result).toEqual({
      outcome: "resumed",
      stripeSubscriptionId: "sub_credit",
    });
    expect(mutationCalls("subscriptionPauses.markResumeSucceeded")).toEqual([
      expect.objectContaining({ resumedStripeSubscriptionId: "sub_credit" }),
    ]);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeFailed",
      expect.anything(),
    );
  });

  it("returns the paid result when the hosted payment already completed", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription({ id: "sub_paid", status: "active" })],
    } as never);

    const result = await resumeManually();

    expect(result).toEqual({
      outcome: "resumed",
      stripeSubscriptionId: "sub_paid",
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
      expect.objectContaining({
        resume_trigger: "manual",
        $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumed}:pause_1`,
      }),
    );
  });

  it("does not offer a second plan's invoice while another plan is active", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        resumeSubscription(),
        {
          id: "sub_other",
          customer: "cus_123",
          status: "active",
          metadata: {},
        },
      ],
    } as never);

    const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.otherPlanActive,
    });
    // Superseding now would leave this pause's open invoice payable.
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markPauseSuperseded",
      expect.anything(),
    );
    expect(mockCreateSubscription).not.toHaveBeenCalled();
  });
});

describe("automatic resume while a customer payment is open", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockAssertUserCanStartBillingTransaction.mockResolvedValue(undefined);
    mockConvexMutation.mockImplementation((async (name: string) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 1,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
        });
      }
      return name === "subscriptionPauses.authorizeResumeSideEffect"
        ? true
        : null;
    }) as never);
    mockRetrieveInvoice.mockResolvedValue(resumeInvoice() as never);
    mockRetrievePaymentMethod.mockResolvedValue({
      id: "pm_123",
      customer: "cus_123",
    } as never);
  });

  afterEach(() => {
    if (originalServiceKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  async function runCron() {
    const { resumePausedSubscription } = await import("../pause-resume");
    return resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });
  }

  it("waits for the customer's open invoice instead of charging the saved card", async () => {
    const createdAt = NOW - 3 * HOUR_MS;
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription({ created: Math.floor(createdAt / 1000) })],
    } as never);

    const result = await runCron();

    expect(result).toEqual({
      outcome: "payment_pending",
      stripeSubscriptionId: "sub_pending",
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(mockRetrievePaymentMethod).not.toHaveBeenCalled();
    // Next automatic attempt only after Stripe can no longer collect it.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ retryAt: createdAt + DAY_MS }),
    ]);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.anything(),
    );
  });

  it("does not spin hourly when Stripe is late to expire the invoice", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        resumeSubscription({
          created: Math.floor((NOW - 2 * DAY_MS) / 1000),
        }),
      ],
    } as never);

    await runCron();

    const [release] = mutationCalls("subscriptionPauses.markResumeFailed");
    expect(release?.retryAt).toBeGreaterThanOrEqual(NOW + 6 * HOUR_MS);
  });

  it("neither supersedes nor duplicates another incomplete subscription", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_foreign_incomplete",
          customer: "cus_123",
          status: "incomplete",
          created: Math.floor(NOW / 1000),
          metadata: {},
        },
      ],
    } as never);

    const result = await runCron();

    expect(result).toMatchObject({
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: true,
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markPauseSuperseded",
      expect.anything(),
    );
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ retryAt: NOW + DAY_MS }),
    ]);
  });

  it("never reconciles this pause's own unpaid subscription as resumed", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription()],
    } as never);
    mockRetrieveInvoice.mockResolvedValue(
      resumeInvoice({ status: "void" }) as never,
    );

    const result = await runCron();

    expect(result).not.toMatchObject({ outcome: "resumed" });
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.anything(),
    );
    expect(mockCreateSubscription).not.toHaveBeenCalled();
  });
});

describe("reconcilePaidPauseResume", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  const paidSubscription = () =>
    resumeSubscription({ id: "sub_paid", status: "active" });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockConvexQuery.mockResolvedValue(pauseRecord() as never);
    mockConvexMutation.mockImplementation((async (name: string) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 2,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
        });
      }
      return name === "subscriptionPauses.authorizeResumeSideEffect"
        ? true
        : null;
    }) as never);
  });

  afterEach(() => {
    if (originalServiceKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  async function reconcile(subscription = paidSubscription()) {
    const { reconcilePaidPauseResume } = await import("../pause-resume");
    return reconcilePaidPauseResume({
      subscription: subscription as never,
      customerId: "cus_123",
      userIds: ["user_123"],
      now: NOW,
    });
  }

  it("completes the pause from its paid first invoice through the serialized claim", async () => {
    await expect(reconcile()).resolves.toBe("resumed");

    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.claimResume",
      expect.objectContaining({ pauseId: "pause_1", manual: true }),
    );
    expect(mutationCalls("subscriptionPauses.markResumeSucceeded")).toEqual([
      expect.objectContaining({
        pauseId: "pause_1",
        resumedStripeSubscriptionId: "sub_paid",
      }),
    ]);
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
      expect.objectContaining({
        resume_trigger: "manual",
        stripe_subscription_id: "sub_paid",
        $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumed}:pause_1`,
      }),
    );
    // Reconciling a payment is not a new billing transaction.
    expect(mockAssertUserCanStartBillingTransaction).not.toHaveBeenCalled();
    expect(mockListSubscriptions).not.toHaveBeenCalled();
  });

  it("ignores a redelivered payment once the pause is no longer active", async () => {
    mockConvexQuery.mockResolvedValue(null as never);

    await expect(reconcile()).resolves.toBe("inactive");

    expect(mockConvexMutation).not.toHaveBeenCalled();
  });

  it("throws so Stripe redelivers while another worker holds the claim", async () => {
    mockConvexMutation.mockResolvedValue(null as never);

    await expect(reconcile()).rejects.toThrow("in progress");

    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.anything(),
    );
  });

  it("does not complete a pause that account deletion canceled", async () => {
    mockConvexQuery
      .mockResolvedValueOnce(pauseRecord() as never)
      .mockResolvedValueOnce(null as never);
    mockConvexMutation.mockImplementation((async (name: string) => {
      if (name === "subscriptionPauses.claimResume") {
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 2,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
        });
      }
      return false;
    }) as never);

    await expect(reconcile()).resolves.toBe("inactive");

    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "subscriptionPauses.markResumeSucceeded",
      expect.anything(),
    );
  });

  it.each([
    [
      "a different price",
      { items: { data: [{ quantity: 1, price: { id: "price_other" } }] } },
    ],
    [
      "a different quantity",
      { items: { data: [{ quantity: 3, price: { id: "price_pro_plus" } }] } },
    ],
    ["another customer", { customer: "cus_other" }],
    ["an unpaid status", { status: "incomplete" }],
    ["the paused subscription itself", { id: "sub_old" }],
  ])("does not complete the pause for %s", async (_label, overrides) => {
    const result = await reconcile({ ...paidSubscription(), ...overrides });

    expect(result).not.toBe("resumed");
    expect(mockConvexMutation).not.toHaveBeenCalled();
  });
});
