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
const mockRetrieveSubscription = jest.fn();
const mockRetrieveInvoice = jest.fn();
const mockRetrievePaymentMethod = jest.fn();
const mockListPaymentMethods = jest.fn();
const mockRetrieveCustomer = jest.fn();
const mockListCheckoutSessions = jest.fn();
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
      retrieve: mockRetrieveSubscription,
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
    checkout: {
      sessions: {
        list: mockListCheckoutSessions,
      },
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
      reserveManualResumeRequest:
        "subscriptionPauses.reserveManualResumeRequest",
      beginSavedCardResumeAttempt:
        "subscriptionPauses.beginSavedCardResumeAttempt",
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

const SAVED_CARD_KEY = "pause_resume:pause_1:1";

/** A subscription the automatic (saved-card) resume created. */
function savedCardSubscription(overrides: Record<string, unknown> = {}) {
  return resumeSubscription({
    id: "sub_new",
    status: "active",
    latest_invoice: "in_new",
    metadata: {
      checkoutType: "pause_resume",
      checkoutSource: "pause_resume",
      checkoutSurface: "pause_resume_cron",
      hackeraiPauseId: "pause_1",
      hackeraiResumedFromSubscriptionId: "sub_old",
      hackeraiResumeRequestKey: SAVED_CARD_KEY,
    },
    ...overrides,
  });
}

function expectNotResumed() {
  expect(mockConvexMutation).not.toHaveBeenCalledWith(
    "subscriptionPauses.markResumeSucceeded",
    expect.anything(),
  );
  expect(mockPostHogEvent).not.toHaveBeenCalledWith(
    PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
    expect.anything(),
  );
}

const MANUAL_KEY = "pause_resume_manual:pause_1:1";
const MANUAL_REQUEST_UNTIL = NOW + 23 * HOUR_MS;

/** Convex reserving a new saved-card charge for this claim. */
function reservedCharge(
  args: Record<string, unknown>,
  chargeAttemptCount: number,
) {
  return {
    status: "reserved",
    idempotencyKey: `pause_resume:pause_1:${args.resumeAttemptCount}`,
    paymentMethodId: args.paymentMethodId,
    chargeAttemptCount,
  };
}

/**
 * Convex applying a failure or release for the live claim. Mirrors its
 * contract: only a write with `retryAt` leaves the pause automatically due.
 */
function appliedFailure(args: Record<string, unknown>) {
  return { applied: true, retryScheduled: args.retryAt !== undefined };
}

/**
 * Convex as the billing worker sees it: an authorized claim taken from a
 * paused pause, a freshly reserved manual key and an available charge.
 */
function mockConvexMutations(
  claim: Record<string, unknown> = {},
  handlers: Record<string, (args: Record<string, unknown>) => unknown> = {},
) {
  mockConvexMutation.mockImplementation((async (
    name: string,
    args: Record<string, unknown>,
  ) => {
    if (handlers[name]) return handlers[name](args);
    switch (name) {
      case "subscriptionPauses.claimResume":
        return pauseRecord({
          status: "resuming",
          resumeAttemptCount: 1,
          resumeClaimedAt: NOW,
          resumeClaimVersion: 2,
          resumeClaimOriginStatus: "paused",
          ...claim,
        });
      case "subscriptionPauses.authorizeResumeSideEffect":
        return true;
      case "subscriptionPauses.reserveManualResumeRequest":
        return {
          idempotencyKey: MANUAL_KEY,
          requestedAt: NOW,
          until: MANUAL_REQUEST_UNTIL,
          fresh: true,
        };
      case "subscriptionPauses.beginSavedCardResumeAttempt":
        return reservedCharge(args, 1);
      case "subscriptionPauses.markResumeFailed":
        return appliedFailure(args);
      default:
        return null;
    }
  }) as never);
}

function openCheckout(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_open",
    mode: "subscription",
    status: "open",
    expires_at: Math.floor((NOW + 20 * HOUR_MS) / 1000),
    ...overrides,
  };
}

describe("resumePausedSubscription", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockAssertUserCanStartBillingTransaction.mockResolvedValue(undefined);
    mockConvexMutations();
    mockListSubscriptions.mockResolvedValue({ data: [] } as never);
    mockListCheckoutSessions.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    mockRetrievePaymentMethod.mockResolvedValue({
      id: "pm_123",
      customer: "cus_123",
    } as never);
    mockCreateSubscription.mockResolvedValue({
      id: "sub_new",
      status: "active",
    } as never);
    mockRetrieveSubscription.mockResolvedValue(
      savedCardSubscription() as never,
    );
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

  it("lets cron claimResume retire suspended pauses without throwing before claim, while manual still blocks upfront", async () => {
    mockAssertUserCanStartBillingTransaction.mockRejectedValue(
      new Error("Account suspended"),
    );
    mockConvexMutation.mockResolvedValueOnce(null as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      }),
    ).resolves.toEqual({ outcome: "not_claimable" });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.claimResume",
      expect.objectContaining({ pauseId: "pause_1", manual: false }),
    );
    expect(mockAssertUserCanStartBillingTransaction).not.toHaveBeenCalled();

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "manual",
        now: NOW,
      }),
    ).rejects.toThrow("Account suspended");
    expect(mockAssertUserCanStartBillingTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateSubscription).not.toHaveBeenCalled();
  });

  it("releases the uncharged claim if post-claim suspension check throws on cron", async () => {
    mockAssertUserCanStartBillingTransaction.mockRejectedValueOnce(
      new Error("Convex lookup unavailable"),
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      }),
    ).rejects.toThrow("Convex lookup unavailable");
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "subscriptionPauses.markResumeFailed",
      expect.objectContaining({
        pauseId: "pause_1",
        unchargedClaim: expect.objectContaining({
          claimedAt: NOW,
          attemptCount: 1,
        }),
      }),
    );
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

  it.each(["manual", "cron"] as const)(
    "sees a regular Checkout that completed just before its lookup (%s)",
    async (trigger) => {
      // The Checkout is no longer open when listed, and its subscription
      // exists from then on.
      let checkoutCompleted = false;
      mockListCheckoutSessions.mockImplementation((async () => {
        checkoutCompleted = true;
        return { data: [], has_more: false };
      }) as never);
      mockListSubscriptions.mockImplementation((async () => ({
        data: checkoutCompleted
          ? [{ id: "sub_checkout", customer: "cus_123", status: "active" }]
          : [],
      })) as never);
      const { resumePausedSubscription } = await import("../pause-resume");

      await expect(
        resumePausedSubscription(pauseRecord() as never, { trigger, now: NOW }),
      ).resolves.toEqual({
        outcome: "superseded",
        stripeSubscriptionId: "sub_checkout",
      });
      expect(mockCreateSubscription).not.toHaveBeenCalled();
    },
  );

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
    mockConvexMutations({ resumeAt });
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
      // Convex confirmed the automatic resume stays scheduled.
      retryScheduled: true,
      message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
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
    mockConvexMutations(
      {},
      {
        "subscriptionPauses.markResumeSucceeded": () => {
          throw new Error("convex write failed");
        },
      },
    );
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
    // Reconciling does not spend an automatic charge.
    expect(
      mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
    ).toEqual([]);
  });

  it("keeps automatic retries after manual clicks advanced the claim sequence", async () => {
    mockConvexMutations({ resumeAttemptCount: 7 });
    mockCreateSubscription.mockRejectedValue({
      type: "StripeCardError",
      message: "Your card was declined.",
    } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toMatchObject({ retryScheduled: true });
    expect(mockCreateSubscription).toHaveBeenCalledWith(expect.anything(), {
      idempotencyKey: "pause_resume:pause_1:7",
    });
    const [charge] = mutationCalls(
      "subscriptionPauses.beginSavedCardResumeAttempt",
    );
    expect(charge).toMatchObject({ resumeAttemptCount: 7, maxAttempts: 3 });
    expect(
      mockConvexMutation.mock.invocationCallOrder[
        mockConvexMutation.mock.calls.findIndex(
          ([name]) => name === "subscriptionPauses.beginSavedCardResumeAttempt",
        )
      ],
    ).toBeLessThan(mockCreateSubscription.mock.invocationCallOrder[0]);
  });

  it("stops scheduling retries once the final charge was declined", async () => {
    mockConvexMutations(
      {},
      {
        "subscriptionPauses.beginSavedCardResumeAttempt": (args) =>
          reservedCharge(args, 3),
      },
    );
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
      failureKind: "payment_failed",
      retryScheduled: false,
    });
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.not.objectContaining({ retryAt: expect.anything() }),
    ]);
  });

  it("marks a reconciled crashed final attempt failed without charging again", async () => {
    mockConvexMutations(
      { lastResumeError: "Your card was declined." },
      {
        "subscriptionPauses.beginSavedCardResumeAttempt": () => ({
          status: "exhausted",
        }),
      },
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toMatchObject({ outcome: "failed", retryScheduled: false });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      {
        serviceKey: "service-key",
        pauseId: "pause_1",
        error: "Your card was declined.",
        claim: { claimedAt: NOW, attemptCount: 1 },
        failedAt: NOW,
      },
    ]);
  });

  it("waits out an unresolved manual create instead of charging the saved card", async () => {
    mockConvexMutations({ resumeReplayUntil: NOW + 2 * HOUR_MS });
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toEqual({ outcome: "not_claimable" });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(
      mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
    ).toEqual([]);
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({
        retryAt: NOW + 2 * HOUR_MS,
        unchargedClaim: expect.objectContaining({ claimedAt: NOW }),
      }),
    ]);
  });

  const pinnedCharge = {
    resumeAttemptCount: 2,
    resumeCreateKey: "pause_resume:pause_1:1",
    resumeCreatePaymentMethodId: "pm_original",
  };

  it("replays the first claim's exact create in a later claim and settles by the current subscription", async () => {
    // Convex pins the first claim's request and hands it to the next claim.
    let pinned: Record<string, unknown> | undefined;
    let claims = 0;
    mockConvexMutation.mockImplementation((async (
      name: string,
      args: Record<string, unknown>,
    ) => {
      switch (name) {
        case "subscriptionPauses.claimResume":
          claims += 1;
          return pauseRecord({
            status: "resuming",
            resumeAttemptCount: claims,
            resumeClaimedAt: args.now,
            resumeClaimVersion: 2,
            resumeClaimOriginStatus: "paused",
            ...(pinned && {
              resumeCreateKey: pinned.idempotencyKey,
              resumeCreatePaymentMethodId: pinned.paymentMethodId,
              resumeReplayUntil: NOW + 23 * HOUR_MS,
            }),
          });
        case "subscriptionPauses.authorizeResumeSideEffect":
          return true;
        case "subscriptionPauses.beginSavedCardResumeAttempt":
          if (pinned) return { status: "replay", ...pinned };
          pinned = {
            idempotencyKey: `pause_resume:pause_1:${args.resumeAttemptCount}`,
            paymentMethodId: args.paymentMethodId,
            chargeAttemptCount: 1,
          };
          return { status: "reserved", ...pinned };
        case "subscriptionPauses.markResumeFailed":
          return appliedFailure(args);
        default:
          return null;
      }
    }) as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    // First claim: the response is lost.
    mockCreateSubscription.mockRejectedValueOnce(
      Object.assign(new Error("An unknown error occurred"), {
        type: "StripeAPIError",
        statusCode: 500,
      }) as never,
    );
    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      }),
    ).resolves.toMatchObject({ outcome: "failed", retryScheduled: true });

    // An hour later the customer has a different card on file, and Stripe
    // answers the replay with its cached snapshot of the original create.
    mockRetrievePaymentMethod.mockResolvedValue({
      id: "pm_new",
      customer: "cus_123",
    } as never);
    mockCreateSubscription.mockResolvedValueOnce(
      savedCardSubscription() as never,
    );
    mockRetrieveSubscription.mockResolvedValue(
      savedCardSubscription() as never,
    );
    await expect(
      resumePausedSubscription(
        pauseRecord({
          stripePaymentMethodId: "pm_new",
          resumeAttemptCount: 1,
        }) as never,
        { trigger: "cron", now: NOW + HOUR_MS },
      ),
    ).resolves.toEqual({ outcome: "resumed", stripeSubscriptionId: "sub_new" });

    // Any drift in the create (card, plan, metadata, key) would make Stripe
    // reject the replay or charge a second time.
    const [first, second] = mockCreateSubscription.mock.calls;
    expect(second).toEqual(first);
    expect(first).toEqual([
      {
        customer: "cus_123",
        items: [{ price: "price_pro_plus", quantity: 1 }],
        default_payment_method: "pm_123",
        payment_behavior: "error_if_incomplete",
        metadata: {
          checkoutType: "pause_resume",
          checkoutSource: "pause_resume",
          checkoutSurface: "pause_resume_cron",
          hackeraiPauseId: "pause_1",
          hackeraiResumedFromSubscriptionId: "sub_old",
          hackeraiResumeRequestKey: SAVED_CARD_KEY,
        },
      },
      { idempotencyKey: SAVED_CARD_KEY },
    ]);
    // The replay re-read the subscription and spent no further charge.
    expect(mockRetrieveSubscription).toHaveBeenCalledWith("sub_new");
    expect(
      mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
    ).toEqual([
      expect.objectContaining({ paymentMethodId: "pm_123" }),
      expect.objectContaining({ paymentMethodId: undefined }),
    ]);
    expect(mutationCalls("subscriptionPauses.markResumeSucceeded")).toEqual([
      expect.objectContaining({ resumedStripeSubscriptionId: "sub_new" }),
    ]);
  });

  it("keeps an unconfirmed saved-card charge pinned and rechecks it within the replay window", async () => {
    mockConvexMutations(
      {},
      {
        "subscriptionPauses.beginSavedCardResumeAttempt": (args) =>
          reservedCharge(args, 3),
      },
    );
    mockCreateSubscription.mockRejectedValue(
      Object.assign(new Error("An unknown error occurred"), {
        type: "StripeAPIError",
        statusCode: 500,
      }) as never,
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    // Even the final attempt keeps reconciling instead of failing terminally.
    expect(result).toMatchObject({ outcome: "failed", retryScheduled: true });
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      {
        serviceKey: "service-key",
        pauseId: "pause_1",
        unchargedClaim: {
          claimedAt: NOW,
          attemptCount: 1,
          restoreScheduled: false,
        },
        error: "An unknown error occurred",
        retryAt: NOW + HOUR_MS,
        failedAt: NOW,
      },
    ]);
  });

  it("does not reissue a saved-card charge past its replay window", async () => {
    mockConvexMutations({ ...pinnedCharge, resumeReplayUntil: NOW - 1 });
    const { resumePausedSubscription } = await import("../pause-resume");

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      }),
    ).resolves.toEqual({ outcome: "not_claimable" });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    expect(
      mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
    ).toEqual([]);
    // History keeps being rechecked; the key is never replaced.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({
        retryAt: NOW + 6 * HOUR_MS,
        unchargedClaim: expect.not.objectContaining({
          resolvedCreateKey: expect.anything(),
        }),
      }),
    ]);
  });

  it.each([
    ["Checkout", () => mockListCheckoutSessions],
    ["subscription history", () => mockListSubscriptions],
    ["saved card", () => mockRetrievePaymentMethod],
  ])(
    "retries after a %s read failure without charging or spending an attempt",
    async (_label, failingRead) => {
      failingRead().mockRejectedValueOnce(
        new Error("stripe connection reset") as never,
      );
      const { resumePausedSubscription } = await import("../pause-resume");

      const result = await resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      });

      expect(result).toMatchObject({ outcome: "failed", retryScheduled: true });
      expect(mockCreateSubscription).not.toHaveBeenCalled();
      expect(
        mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
      ).toEqual([]);
      // Released by this exact claim and still resumable, not terminal.
      expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
        expect.objectContaining({
          unchargedClaim: expect.objectContaining({
            claimedAt: NOW,
            attemptCount: 1,
          }),
          retryAt: NOW + HOUR_MS,
        }),
      ]);
    },
  );

  it("does not charge while another subscription Checkout is open", async () => {
    mockListCheckoutSessions
      .mockResolvedValueOnce({
        data: [{ id: "cs_payment", mode: "payment", status: "open" }],
        has_more: true,
      } as never)
      .mockResolvedValueOnce({
        data: [openCheckout()],
        has_more: false,
      } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toEqual({
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: true,
      message: PAUSE_RESUME_PAYMENT_MESSAGES.otherPaymentPending,
    });
    expect(mockListCheckoutSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        customer: "cus_123",
        status: "open",
        starting_after: "cs_payment",
      }),
    );
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    // An uncharged deferral spends no automatic attempt.
    expect(
      mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
    ).toEqual([]);
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ retryAt: NOW + 20 * HOUR_MS }),
    ]);
  });

  const replayPinnedCharge = {
    "subscriptionPauses.beginSavedCardResumeAttempt": () => ({
      status: "replay",
      idempotencyKey: SAVED_CARD_KEY,
      paymentMethodId: "pm_original",
      chargeAttemptCount: 1,
    }),
  };
  const pinnedClaim = {
    ...pinnedCharge,
    resumeReplayUntil: NOW + 20 * HOUR_MS,
  };
  /** The terminal write that settles a canceled saved-card restart. */
  const canceledSettlement = {
    serviceKey: "service-key",
    pauseId: "pause_1",
    error: "resume_subscription_canceled",
    claim: { claimedAt: NOW, attemptCount: 2 },
    resolvedCreateKey: SAVED_CARD_KEY,
    failedAt: NOW,
  };

  it("settles a replay whose cached success is now canceled, without resuming or charging again", async () => {
    mockConvexMutations(pinnedClaim, replayPinnedCharge);
    // Stripe's idempotency cache returns the original, then-active snapshot.
    mockCreateSubscription.mockResolvedValue(savedCardSubscription() as never);
    mockRetrieveSubscription.mockResolvedValue(
      savedCardSubscription({ status: "canceled" }) as never,
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toEqual({
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: false,
      message: PAUSE_RESUME_PAYMENT_MESSAGES.restartCanceled,
    });
    // Terminal (no retryAt) and the exact request is cleared.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      canceledSettlement,
    ]);
    expectNotResumed();
  });

  it.each(["cron", "manual"] as const)(
    "settles a canceled saved-card restart found in history before any create (%s)",
    async (trigger) => {
      mockConvexMutations(pinnedClaim);
      mockListSubscriptions.mockResolvedValue({
        data: [savedCardSubscription({ status: "canceled" })],
      } as never);
      const { resumePausedSubscription } = await import("../pause-resume");

      const result = await resumePausedSubscription(pauseRecord() as never, {
        trigger,
        now: NOW,
      });

      expect(result).toMatchObject({
        outcome: "failed",
        retryScheduled: false,
        message: PAUSE_RESUME_PAYMENT_MESSAGES.restartCanceled,
      });
      expect(mockCreateSubscription).not.toHaveBeenCalled();
      expect(
        mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
      ).toEqual([]);
      expect(
        mutationCalls("subscriptionPauses.reserveManualResumeRequest"),
      ).toEqual([]);
      expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
        canceledSettlement,
      ]);
      expectNotResumed();
    },
  );

  it("keeps a replayed request pinned when its subscription cannot be re-read", async () => {
    mockConvexMutations(pinnedClaim, replayPinnedCharge);
    mockCreateSubscription.mockResolvedValue(savedCardSubscription() as never);
    mockRetrieveSubscription.mockRejectedValue(
      new Error("stripe connection reset") as never,
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toMatchObject({ outcome: "failed", retryScheduled: true });
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      {
        serviceKey: "service-key",
        pauseId: "pause_1",
        unchargedClaim: {
          claimedAt: NOW,
          attemptCount: 2,
          restoreScheduled: false,
        },
        error: "stripe connection reset",
        retryAt: NOW + HOUR_MS,
        failedAt: NOW,
      },
    ]);
    expectNotResumed();
  });

  it.each([
    ["permission (403)", { type: "StripePermissionError", statusCode: 403 }],
    [
      "validation (400)",
      { type: "StripeInvalidRequestError", statusCode: 400 },
    ],
    ["idempotency (400)", { type: "StripeIdempotencyError", statusCode: 400 }],
  ])(
    "keeps a replayed request pinned when Stripe rejects the resend: %s",
    async (_label, rejection) => {
      mockConvexMutations(pinnedClaim, replayPinnedCharge);
      mockCreateSubscription.mockRejectedValue(
        Object.assign(new Error("Resend rejected"), rejection) as never,
      );
      const { resumePausedSubscription } = await import("../pause-resume");

      const result = await resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      });

      expect(result).toMatchObject({
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: true,
      });
      // The original may still have charged: nothing is cleared or counted.
      expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
        {
          serviceKey: "service-key",
          pauseId: "pause_1",
          unchargedClaim: {
            claimedAt: NOW,
            attemptCount: 2,
            restoreScheduled: false,
          },
          error: "Resend rejected",
          retryAt: NOW + HOUR_MS,
          failedAt: NOW,
        },
      ]);
      expect(
        mutationCalls("subscriptionPauses.beginSavedCardResumeAttempt"),
      ).toHaveLength(1);
    },
  );

  it("settles a replayed request by Stripe's cached card decline", async () => {
    mockConvexMutations(pinnedClaim, replayPinnedCharge);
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
      failureKind: "payment_failed",
      retryScheduled: true,
    });
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({
        rejectedChargeKey: SAVED_CARD_KEY,
        claim: { claimedAt: NOW, attemptCount: 2 },
        retryAt: NOW + PAUSE_RESUME_RETRY_DELAY_MS,
      }),
    ]);
  });

  it("fails terminally when Stripe rejects a fresh request's own parameters", async () => {
    mockCreateSubscription.mockRejectedValue(
      Object.assign(new Error("No such price"), {
        type: "StripeInvalidRequestError",
        statusCode: 400,
      }) as never,
    );
    const { resumePausedSubscription } = await import("../pause-resume");

    const result = await resumePausedSubscription(pauseRecord() as never, {
      trigger: "cron",
      now: NOW,
    });

    expect(result).toMatchObject({ outcome: "failed", retryScheduled: false });
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      {
        serviceKey: "service-key",
        pauseId: "pause_1",
        error: "No such price",
        rejectedChargeKey: SAVED_CARD_KEY,
        claim: { claimedAt: NOW, attemptCount: 1 },
        failedAt: NOW,
      },
    ]);
  });

  it.each([
    [
      "a stale claim's no-op",
      () => ({ applied: false, retryScheduled: false }),
    ],
    [
      "a failed write",
      () => {
        throw new Error("convex unavailable");
      },
    ],
    ["an older deployment's null", () => null],
  ])(
    "reports no retry for a declined charge after %s",
    async (_label, markResumeFailed) => {
      mockConvexMutations(
        {},
        { "subscriptionPauses.markResumeFailed": markResumeFailed },
      );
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
        failureKind: "payment_failed",
        retryScheduled: false,
      });
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed,
        expect.objectContaining({ retry_scheduled: false }),
      );
    },
  );

  it("reports no retry for an open-Checkout deferral its stale claim could not release", async () => {
    mockConvexMutations(
      {},
      {
        "subscriptionPauses.markResumeFailed": () => ({
          applied: false,
          retryScheduled: false,
        }),
      },
    );
    mockListCheckoutSessions.mockResolvedValue({
      data: [openCheckout()],
      has_more: false,
    } as never);
    const { resumePausedSubscription } = await import("../pause-resume");

    await expect(
      resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      }),
    ).resolves.toMatchObject({ outcome: "failed", retryScheduled: false });
  });

  const expiredManualRequest = {
    resumeCreateKey: MANUAL_KEY,
    resumeReplayUntil: NOW + 20 * HOUR_MS,
  };
  it.each([
    [
      "no card remains",
      () => {
        mockConvexMutations(expiredManualRequest);
        mockRetrievePaymentMethod.mockResolvedValue({
          id: "pm_123",
          customer: "cus_other",
        } as never);
        mockRetrieveCustomer.mockResolvedValue({
          id: "cus_123",
          invoice_settings: { default_payment_method: null },
        } as never);
        mockListPaymentMethods.mockResolvedValue({ data: [] } as never);
      },
    ],
    [
      "the automatic budget is spent",
      () =>
        mockConvexMutations(expiredManualRequest, {
          "subscriptionPauses.beginSavedCardResumeAttempt": () => ({
            status: "exhausted",
          }),
        }),
    ],
  ])(
    "clears a request history proved terminal when %s",
    async (_label, arrange) => {
      arrange();
      mockListSubscriptions.mockResolvedValue({
        data: [
          resumeSubscription({
            id: "sub_expired",
            status: "incomplete_expired",
            metadata: {
              ...resumeSubscription().metadata,
              hackeraiResumeRequestKey: MANUAL_KEY,
            },
          }),
        ],
      } as never);
      const { resumePausedSubscription } = await import("../pause-resume");

      const result = await resumePausedSubscription(pauseRecord() as never, {
        trigger: "cron",
        now: NOW,
      });

      expect(result).toMatchObject({
        outcome: "failed",
        retryScheduled: false,
      });
      expect(mockCreateSubscription).not.toHaveBeenCalled();
      expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
        expect.objectContaining({
          claim: { claimedAt: NOW, attemptCount: 1 },
          resolvedCreateKey: MANUAL_KEY,
        }),
      ]);
      expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
        expect.not.objectContaining({ retryAt: expect.anything() }),
      ]);
    },
  );
});

describe("manual resume on Stripe's hosted invoice page", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  async function resumeManually(
    overrides: Record<string, unknown> = {},
    handlers: Parameters<typeof mockConvexMutations>[1] = {},
  ) {
    mockConvexMutations(overrides, handlers);
    const { resumePausedSubscription } = await import("../pause-resume");
    return resumePausedSubscription(pauseRecord(overrides) as never, {
      trigger: "manual",
      now: NOW,
    });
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
    mockListCheckoutSessions.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
  });

  afterEach(() => {
    if (originalServiceKey === undefined) {
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    } else {
      process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  it("requires reconciliation before reissuing a create past Stripe's replay window", async () => {
    const oldRequest = {
      idempotencyKey: MANUAL_KEY,
      requestedAt: NOW - 26 * HOUR_MS,
      until: NOW - HOUR_MS,
      fresh: false,
    };
    const result = await resumeManually(
      {},
      { "subscriptionPauses.reserveManualResumeRequest": () => oldRequest },
    );
    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
  });

  it("never replays an unresolved automatic charge with manual payment parameters", async () => {
    const previous = {
      idempotencyKey: "pause_resume:pause_1:1",
      requestedAt: NOW - 1,
      until: NOW + HOUR_MS,
      fresh: false,
    };
    const result = await resumeManually(
      {},
      { "subscriptionPauses.reserveManualResumeRequest": () => previous },
    );
    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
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
        hackeraiResumeRequestKey: MANUAL_KEY,
        hackeraiResumedFromSubscriptionId: "sub_old",
      },
    });
    // The card chosen on Stripe's page must win over the pre-pause card.
    expect(params).not.toHaveProperty("default_payment_method");
    expect(mockRetrievePaymentMethod).not.toHaveBeenCalled();
    // The key is persisted before Stripe can see it.
    expect(requestOptions).toEqual({ idempotencyKey: MANUAL_KEY });
    const reserveCall = mockConvexMutation.mock.calls.findIndex(
      ([name]) => name === "subscriptionPauses.reserveManualResumeRequest",
    );
    expect(reserveCall).toBeGreaterThanOrEqual(0);
    expect(
      mockConvexMutation.mock.invocationCallOrder[reserveCall],
    ).toBeLessThan(mockCreateSubscription.mock.invocationCallOrder[0]);
    // Backing out leaves the pause usable with its original resume date.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ pauseId: "pause_1", retryAt: resumeAt }),
    ]);
    expectNotResumed();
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
    expectNotResumed();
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
    // The caller's read predates the failure; Convex recorded the origin
    // atomically when it took the claim, and that is what is restored.
    mockConvexMutations({
      resumeClaimOriginStatus: "resume_failed",
      lastResumeError: "Your card was declined.",
      resumeAttemptCount: 4,
    });
    const { resumePausedSubscription } = await import("../pause-resume");
    const result = await resumePausedSubscription(
      pauseRecord({ status: "paused" }) as never,
      { trigger: "manual", now: NOW },
    );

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
      expectNotResumed();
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
    expectNotResumed();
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
    expectNotResumed();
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

  const reusedRequest = {
    "subscriptionPauses.reserveManualResumeRequest": () => ({
      idempotencyKey: "pause_resume_manual:pause_1:3",
      requestedAt: NOW - 20 * HOUR_MS,
      until: NOW + 5 * HOUR_MS,
      fresh: false,
    }),
  };

  it("retries an unresolved earlier create with its persisted key", async () => {
    const result = await resumeManually(
      { resumeAt: NOW + 30 * DAY_MS },
      reusedRequest,
    );

    expect(result).toMatchObject({ outcome: "payment_required" });
    expect(mockCreateSubscription).toHaveBeenCalledWith(expect.anything(), {
      idempotencyKey: "pause_resume_manual:pause_1:3",
    });
  });

  it("does not hand out a replayed page for a subscription that has since expired", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription({ status: "incomplete_expired" })],
    } as never);

    const result = await resumeManually(
      { resumeAt: NOW + 30 * DAY_MS },
      reusedRequest,
    );

    expect(result).toEqual({
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: true,
      message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
    });
    expectNotResumed();
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({
        unchargedClaim: expect.not.objectContaining({
          resolvedCreateKey: expect.anything(),
        }),
      }),
    ]);
  });

  it("directs the customer to support after an indeterminate Stripe server error", async () => {
    mockCreateSubscription.mockRejectedValue({
      type: "StripeAPIError",
      statusCode: 500,
      message: "An unknown error occurred",
    } as never);

    const result = await resumeManually({ resumeAt: NOW + 30 * DAY_MS });

    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
    });
    // The key may have reached Stripe, so it is kept for the next retry.
    const [release] = mutationCalls("subscriptionPauses.markResumeFailed");
    expect(release?.unchargedClaim).not.toHaveProperty("resolvedCreateKey");
  });

  it("keeps an earlier manual key when Stripe rejects only its resend", async () => {
    mockCreateSubscription.mockRejectedValue({
      type: "StripePermissionError",
      statusCode: 403,
      message: "This key cannot create subscriptions",
    } as never);

    const result = await resumeManually(
      { resumeAt: NOW + 30 * DAY_MS },
      reusedRequest,
    );

    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
    });
    const [release] = mutationCalls("subscriptionPauses.markResumeFailed");
    expect(release?.unchargedClaim).not.toHaveProperty("resolvedCreateKey");
  });

  it("refuses to start a resume while another subscription Checkout is open", async () => {
    mockListCheckoutSessions.mockResolvedValue({
      data: [{ id: "cs_setup", mode: "setup", status: "open" }, openCheckout()],
      has_more: false,
    } as never);

    const result = await resumeManually({ resumeAt: NOW + 2 * HOUR_MS });

    expect(result).toMatchObject({
      outcome: "failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.otherPaymentPending,
    });
    expect(mockCreateSubscription).not.toHaveBeenCalled();
    // The never-sent key is released so it does not block other purchases.
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({
        retryAt: NOW + 20 * HOUR_MS,
        unchargedClaim: expect.objectContaining({
          resolvedCreateKey: MANUAL_KEY,
        }),
      }),
    ]);
  });

  it("starts the resume when only non-subscription Checkouts are open", async () => {
    mockListCheckoutSessions.mockResolvedValue({
      data: [{ id: "cs_payment", mode: "payment", status: "open" }],
      has_more: false,
    } as never);

    await expect(
      resumeManually({ resumeAt: NOW + 30 * DAY_MS }),
    ).resolves.toMatchObject({ outcome: "payment_required" });
  });
});

describe("automatic resume while a customer payment is open", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockAssertUserCanStartBillingTransaction.mockResolvedValue(undefined);
    mockConvexMutations();
    mockRetrieveInvoice.mockResolvedValue(resumeInvoice() as never);
    mockRetrievePaymentMethod.mockResolvedValue({
      id: "pm_123",
      customer: "cus_123",
    } as never);
    mockListCheckoutSessions.mockResolvedValue({
      data: [],
      has_more: false,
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
    // The customer's page is theirs: cron neither reads nor offers it.
    expect(mockRetrieveInvoice).not.toHaveBeenCalled();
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

  it("defers its own unpaid subscription even when its invoice is unreadable", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [resumeSubscription()],
    } as never);
    mockRetrieveInvoice.mockRejectedValue(
      new Error("stripe connection reset") as never,
    );

    const result = await runCron();

    expect(result).toEqual({
      outcome: "payment_pending",
      stripeSubscriptionId: "sub_pending",
    });
    expect(mutationCalls("subscriptionPauses.markResumeFailed")).toEqual([
      expect.objectContaining({ retryAt: NOW + DAY_MS }),
    ]);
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

  async function reconcile(
    subscription = paidSubscription(),
    paidPlan = { priceId: "price_pro_plus", quantity: 1 },
  ) {
    const { reconcilePaidPauseResume } = await import("../pause-resume");
    return reconcilePaidPauseResume({
      subscription: subscription as never,
      customerId: "cus_123",
      userIds: ["user_123"],
      paidPlan,
      now: NOW,
    });
  }

  it("completes the original one-seat pause when the subscription changes after its first invoice", async () => {
    const currentSubscription = {
      ...paidSubscription(),
      items: { data: [{ quantity: 2, price: { id: "price_other" } }] },
    };
    await expect(reconcile(currentSubscription)).resolves.toBe("resumed");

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
    ["a different price", { priceId: "price_other", quantity: 1 }],
    ["a different quantity", { priceId: "price_pro_plus", quantity: 3 }],
  ])("rejects a first invoice with %s", async (_label, paidPlan) => {
    await expect(reconcile(paidSubscription(), paidPlan)).resolves.toBe(
      "inactive",
    );
    expect(mockConvexMutation).not.toHaveBeenCalled();
  });

  it.each([
    ["another customer", { customer: "cus_other" }],
    ["the paused subscription itself", { id: "sub_old" }],
  ])("does not complete the pause for %s", async (_label, overrides) => {
    const result = await reconcile({ ...paidSubscription(), ...overrides });

    expect(result).not.toBe("resumed");
    expect(mockConvexMutation).not.toHaveBeenCalled();
  });
});
