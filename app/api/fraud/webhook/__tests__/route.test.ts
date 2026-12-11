import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import Stripe from "stripe";

const mockConstructEvent = jest.fn();
const mockListCheckoutSessions = jest.fn();
const mockExpireCheckoutSession = jest.fn();
const mockListSubscriptions = jest.fn();
const mockCancelSubscription = jest.fn();
const mockListPaymentMethods = jest.fn();
const mockDetachPaymentMethod = jest.fn();
const mockUpdateCustomer = jest.fn();
const mockRetrieveCharge = jest.fn();
const mockUpdateCharge = jest.fn();
const mockCreateRefund = jest.fn();
const mockConvexMutation = jest.fn();
const mockResolveUserIdsFromCustomer = jest.fn();

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: init?.headers,
      json: async () => body,
    })),
  },
}));

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    webhooks: { constructEvent: mockConstructEvent },
    checkout: {
      sessions: {
        list: mockListCheckoutSessions,
        expire: mockExpireCheckoutSession,
      },
    },
    subscriptions: {
      list: mockListSubscriptions,
      cancel: mockCancelSubscription,
    },
    paymentMethods: {
      list: mockListPaymentMethods,
      detach: mockDetachPaymentMethod,
    },
    customers: { update: mockUpdateCustomer },
    charges: {
      retrieve: mockRetrieveCharge,
      update: mockUpdateCharge,
    },
    refunds: { create: mockCreateRefund },
  },
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation: mockConvexMutation }),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    extraUsage: {
      claimWebhookProcessing: "extraUsage.claimWebhookProcessing",
      markFraudCleanupStarted: "extraUsage.markFraudCleanupStarted",
      markFraudWebhookReviewRequired:
        "extraUsage.markFraudWebhookReviewRequired",
      markWebhookHandled: "extraUsage.markWebhookHandled",
      finalizeWebhookProcessing: "extraUsage.finalizeWebhookProcessing",
    },
    userSuspensions: { upsertActive: "userSuspensions.upsertActive" },
  },
}));

jest.mock("@/lib/billing/resolve-customer-users", () => ({
  resolveUserIdsFromCustomer: mockResolveUserIdsFromCustomer,
}));

jest.mock("@/lib/billing/stripe-webhook-logging", () => ({
  logStripeWebhookMissingSignature: jest.fn(),
  logStripeWebhookSignatureVerificationFailed: jest.fn(),
}));

const missingCustomerError = {
  type: "StripeInvalidRequestError",
  code: "resource_missing",
  message: "No such customer: 'cus_deleted'",
};

const transientStripeError = {
  type: "StripeAPIError",
  code: "api_error",
  message: "Stripe is temporarily unavailable",
};

const subscriptionLock = new Stripe.errors.StripeRateLimitError({
  type: "rate_limit_error",
  code: "lock_timeout",
  statusCode: 429,
  message: "The subscription is locked",
});

type CustomerBoundary =
  "subscriptions.list" | "paymentMethods.list" | "customers.update";

function makeRequest() {
  return {
    text: jest.fn().mockResolvedValue("signed-body"),
    headers: {
      get: jest.fn((name: string) =>
        name === "stripe-signature" ? "sig_test" : null,
      ),
    },
  } as any;
}

function rejectBoundary(boundary: CustomerBoundary, error: unknown) {
  if (boundary === "subscriptions.list") {
    mockListSubscriptions.mockRejectedValue(error as never);
  } else if (boundary === "paymentMethods.list") {
    mockListPaymentMethods.mockRejectedValue(error as never);
  } else {
    mockUpdateCustomer.mockRejectedValue(error as never);
  }
}

describe("POST /api/fraud/webhook", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_FRAUD_WEBHOOK_SECRET = "whsec_test";
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_role_test";

    mockConstructEvent.mockReturnValue({
      id: "evt_dispute",
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_fraudulent",
          reason: "fraudulent",
          amount: 4200,
          charge: "ch_disputed",
          created: 1_788_000_000,
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_disputed",
      customer: "cus_deleted",
    } as never);
    mockResolveUserIdsFromCustomer.mockResolvedValue({
      userIds: ["user_opaque"],
      orgId: "org_opaque",
    } as never);
    mockListSubscriptions.mockResolvedValue({ data: [] } as never);
    mockListCheckoutSessions.mockResolvedValue({
      data: [],
      has_more: false,
    } as never);
    mockExpireCheckoutSession.mockResolvedValue({ id: "cs_expired" } as never);
    mockListPaymentMethods.mockResolvedValue({ data: [] } as never);
    mockUpdateCustomer.mockResolvedValue({ id: "cus_deleted" } as never);
    mockUpdateCharge.mockResolvedValue({ id: "ch_disputed" } as never);
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing") {
        return { state: "acquired" };
      }
      if (operation === "extraUsage.markFraudCleanupStarted") {
        return { allowed: true };
      }
      return undefined;
    });

    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("leaves subscription events for their own endpoint", async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: "evt_invoice",
      type: "invoice.paid",
      data: { object: { id: "in_test" } },
    });

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(200);
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockRetrieveCharge).not.toHaveBeenCalled();
  });

  it("keeps an unmapped customer retryable without completing or cleaning up", async () => {
    mockResolveUserIdsFromCustomer.mockResolvedValueOnce({
      userIds: [],
      orgId: null,
      reason: "missing_workos_organization_metadata",
    } as never);

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(500);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.markFraudWebhookReviewRequired",
      expect.any(Object),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.markFraudCleanupStarted",
      expect.any(Object),
    );
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockListPaymentMethods).not.toHaveBeenCalled();
    expect(mockUpdateCustomer).not.toHaveBeenCalled();
  });

  it.each([
    ["claim_held", 503],
    ["already_processed", 200],
  ] as const)(
    "responds to %s without running side effects",
    async (state, status) => {
      mockConvexMutation.mockResolvedValueOnce({ state } as never);

      const { POST } = await import("../route");
      const response = await POST(makeRequest());

      expect(response.status).toBe(status);
      expect(mockConvexMutation).toHaveBeenCalledTimes(1);
      expect(mockRetrieveCharge).not.toHaveBeenCalled();
      expect(mockUpdateCustomer).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.finalizeWebhookProcessing",
        expect.any(Object),
      );
    },
  );

  it("keeps a completed handler retryable when claim finalization fails", async () => {
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing") {
        return { state: "acquired" };
      }
      if (operation === "extraUsage.markFraudCleanupStarted")
        return { allowed: true };
      if (operation === "extraUsage.finalizeWebhookProcessing") {
        throw new Error("transient storage failure");
      }
      return undefined;
    });

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(500);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.markWebhookHandled",
      expect.objectContaining({ eventId: "evt_dispute" }),
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.finalizeWebhookProcessing",
      expect.objectContaining({ eventId: "evt_dispute" }),
    );
  });

  it("retries finalization without repeating customer cleanup", async () => {
    let claims = 0;
    let finalizations = 0;
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing") {
        claims += 1;
        return { state: claims === 1 ? "acquired" : "handler_completed" };
      }
      if (operation === "extraUsage.markFraudCleanupStarted")
        return { allowed: true };
      if (
        operation === "extraUsage.finalizeWebhookProcessing" &&
        ++finalizations === 1
      ) {
        throw new Error("transient storage failure");
      }
      return undefined;
    });

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(500);
    expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
    expect((await POST(makeRequest())).status).toBe(200);
    expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
    expect(
      mockConvexMutation.mock.calls.filter(
        ([operation]) => operation === "extraUsage.markWebhookHandled",
      ),
    ).toHaveLength(1);
    expect(
      mockConvexMutation.mock.calls.filter(
        ([operation]) => operation === "extraUsage.finalizeWebhookProcessing",
      ),
    ).toHaveLength(2);
  });

  it("does not finalize when recording handler completion fails", async () => {
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing")
        return { state: "acquired" };
      if (operation === "extraUsage.markFraudCleanupStarted")
        return { allowed: true };
      if (operation === "extraUsage.markWebhookHandled")
        throw new Error("storage failure");
      return undefined;
    });

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(500);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.finalizeWebhookProcessing",
      expect.any(Object),
    );
  });

  it("does not undo a support-resolved source when a stale claim is retried", async () => {
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing")
        return { state: "acquired" };
      if (operation === "userSuspensions.upsertActive") return null;
      return undefined;
    });

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.claimWebhookProcessing",
      expect.objectContaining({
        eventId: "evt_dispute",
        sourceId: "dp_fraudulent",
      }),
    );
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "userSuspensions.upsertActive",
      expect.objectContaining({
        sourceId: "dp_fraudulent",
        preserveResolved: true,
      }),
    );
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockListPaymentMethods).not.toHaveBeenCalled();
    expect(mockUpdateCustomer).not.toHaveBeenCalled();
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.markWebhookHandled",
      expect.any(Object),
    );
  });

  it("queues a shared customer for review when one member was restored", async () => {
    mockResolveUserIdsFromCustomer.mockResolvedValue({
      userIds: ["held_user", "restored_user"],
      orgId: "org_opaque",
    } as never);
    mockConvexMutation.mockImplementation(
      async (operation: unknown, args: any) => {
        if (operation === "extraUsage.claimWebhookProcessing")
          return { state: "acquired" };
        if (operation === "userSuspensions.upsertActive")
          return args.userId === "restored_user" ? null : "suspension_id";
        return undefined;
      },
    );

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reviewRequired: true });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.markFraudWebhookReviewRequired",
      expect.objectContaining({
        customerId: "cus_deleted",
        reason: "mixed_support_resolution",
      }),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.markFraudCleanupStarted",
      expect.any(Object),
    );
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockListPaymentMethods).not.toHaveBeenCalled();
    expect(mockUpdateCustomer).not.toHaveBeenCalled();
  });

  it("does not repeat cleanup when the completion record fails", async () => {
    let claims = 0;
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing")
        return { state: ++claims === 1 ? "acquired" : "review_required" };
      if (operation === "extraUsage.markFraudCleanupStarted")
        return { allowed: true };
      if (operation === "extraUsage.markWebhookHandled")
        throw new Error("storage failure");
      return undefined;
    });

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(500);
    expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
    const retry = await POST(makeRequest());
    expect(retry.status).toBe(503);
    expect(await retry.json()).toMatchObject({ reviewRequired: true });
    expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
    expect(mockUpdateCustomer).toHaveBeenCalledTimes(1);
  });

  it.each(["fraudulent", "duplicate"])(
    "acknowledges a %s dispute only after durable review for its deleted customer",
    async (reason) => {
      mockConstructEvent.mockImplementation(() => ({
        id: "evt_dispute",
        type: "charge.dispute.created",
        data: {
          object: {
            id: "dp_fraudulent",
            reason,
            amount: 4200,
            charge: "ch_disputed",
            created: 1_788_000_000,
          },
        },
      }));
      mockResolveUserIdsFromCustomer.mockResolvedValue({
        userIds: [],
        orgId: null,
        reason: "customer_deleted",
      } as never);
      let reviewRecorded = false;
      mockConvexMutation.mockImplementation(async (operation: unknown) => {
        if (operation === "extraUsage.claimWebhookProcessing") {
          return reviewRecorded
            ? { state: "review_required", acknowledgeReview: true }
            : { state: "acquired" };
        }
        if (operation === "extraUsage.markFraudWebhookReviewRequired") {
          reviewRecorded = true;
          return null;
        }
        throw new Error("Unexpected fraud mutation");
      });

      const { POST } = await import("../route");
      const response = await POST(makeRequest());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        received: true,
        reviewRequired: true,
      });
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.markFraudWebhookReviewRequired",
        expect.objectContaining({
          eventId: "evt_dispute",
          claimToken: expect.any(String),
          customerId: "cus_deleted",
          reason: "deleted_customer_dispute",
        }),
      );
      expect((await POST(makeRequest())).status).toBe(200);
      expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
      expect(mockResolveUserIdsFromCustomer).toHaveBeenCalledTimes(1);
      expect(
        mockConvexMutation.mock.calls.map(([operation]) => operation),
      ).toEqual([
        "extraUsage.claimWebhookProcessing",
        "extraUsage.markFraudWebhookReviewRequired",
        "extraUsage.claimWebhookProcessing",
      ]);
      expect(mockListCheckoutSessions).not.toHaveBeenCalled();
      expect(mockListSubscriptions).not.toHaveBeenCalled();
      expect(mockListPaymentMethods).not.toHaveBeenCalled();
      expect(mockUpdateCustomer).not.toHaveBeenCalled();
      expect(mockUpdateCharge).not.toHaveBeenCalled();
    },
  );

  it("keeps a deleted-customer dispute retryable when recording review fails", async () => {
    mockResolveUserIdsFromCustomer.mockResolvedValue({
      userIds: [],
      orgId: null,
      reason: "customer_deleted",
    } as never);
    mockConvexMutation.mockImplementation(async (operation: unknown) => {
      if (operation === "extraUsage.claimWebhookProcessing")
        return { state: "acquired" };
      if (operation === "extraUsage.markFraudWebhookReviewRequired")
        throw new Error("storage failure");
      throw new Error("Unexpected fraud mutation");
    });

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Review record failed" });
    expect(mockListSubscriptions).not.toHaveBeenCalled();
  });

  describe("early fraud warning for a deleted customer", () => {
    const warningEvent = {
      id: "evt_efw",
      type: "radar.early_fraud_warning.created",
      data: {
        object: {
          id: "issfr_deleted",
          charge: "ch_efw",
          fraud_type: "made_with_stolen_card",
          created: 1_788_000_000,
        },
      },
    };

    beforeEach(() => {
      mockConstructEvent.mockReturnValue(warningEvent);
      mockRetrieveCharge.mockResolvedValue({
        id: "ch_efw",
        customer: "cus_deleted",
        amount: 4200,
        amount_refunded: 0,
      } as never);
      mockCreateRefund.mockResolvedValue({ id: "re_efw" } as never);
      mockResolveUserIdsFromCustomer.mockResolvedValue({
        userIds: [],
        orgId: null,
        reason: "customer_deleted",
      } as never);
    });

    function expectNoCustomerCleanup() {
      expect(mockListCheckoutSessions).not.toHaveBeenCalled();
      expect(mockListSubscriptions).not.toHaveBeenCalled();
      expect(mockListPaymentMethods).not.toHaveBeenCalled();
      expect(mockUpdateCustomer).not.toHaveBeenCalled();
      expect(mockUpdateCharge).not.toHaveBeenCalled();
    }

    it("records warning review after a terminal refund response and does not refund again", async () => {
      mockCreateRefund.mockRejectedValueOnce({
        statusCode: 400,
        code: "charge_not_refundable",
      } as never);
      let reviewRecorded = false;
      mockConvexMutation.mockImplementation(async (operation: unknown) => {
        if (operation === "extraUsage.claimWebhookProcessing") {
          return reviewRecorded
            ? { state: "review_required" }
            : { state: "acquired" };
        }
        if (operation === "extraUsage.markFraudWebhookReviewRequired") {
          reviewRecorded = true;
          return null;
        }
        throw new Error("Unexpected fraud mutation");
      });

      const { POST } = await import("../route");
      for (let delivery = 0; delivery < 2; delivery++) {
        const response = await POST(makeRequest());
        expect(response.status).toBe(503);
        expect(response.headers).toEqual({ "Retry-After": "600" });
        expect(await response.json()).toEqual({
          error: "Manual review required",
          reviewRequired: true,
        });
      }

      expect(mockCreateRefund).toHaveBeenCalledTimes(1);
      expect(mockCreateRefund).toHaveBeenCalledWith(
        { charge: "ch_efw", reason: "fraudulent", amount: 4200 },
        { idempotencyKey: "efw-refund:issfr_deleted:4200" },
      );
      expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
      expect(mockResolveUserIdsFromCustomer).toHaveBeenCalledTimes(1);
      expect(
        mockConvexMutation.mock.calls.map(([operation]) => operation),
      ).toEqual([
        "extraUsage.claimWebhookProcessing",
        "extraUsage.markFraudWebhookReviewRequired",
        "extraUsage.claimWebhookProcessing",
      ]);
      const { claimToken } = mockConvexMutation.mock.calls[0]![1] as {
        claimToken: string;
      };
      expect(claimToken).toEqual(expect.any(String));
      expect(mockConvexMutation).toHaveBeenNthCalledWith(
        2,
        "extraUsage.markFraudWebhookReviewRequired",
        {
          serviceKey: "service_role_test",
          eventId: "evt_efw",
          claimToken,
          customerId: "cus_deleted",
          reason: "deleted_customer_early_fraud_warning",
        },
      );
      expect(mockCreateRefund.mock.invocationCallOrder[0]).toBeLessThan(
        mockConvexMutation.mock.invocationCallOrder[1]!,
      );
      expectNoCustomerCleanup();
    });

    it("stays retryable without cleanup when recording review fails", async () => {
      mockConvexMutation.mockImplementation(async (operation: unknown) => {
        if (operation === "extraUsage.claimWebhookProcessing")
          return { state: "acquired" };
        if (operation === "extraUsage.markFraudWebhookReviewRequired")
          throw new Error("storage failure");
        throw new Error("Unexpected fraud mutation");
      });

      const { POST } = await import("../route");
      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Review record failed" });
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.markFraudWebhookReviewRequired",
        expect.objectContaining({
          reason: "deleted_customer_early_fraud_warning",
        }),
      );
      expectNoCustomerCleanup();
    });

    it("keeps other unmapped warning customers retryable without review", async () => {
      mockResolveUserIdsFromCustomer.mockResolvedValue({
        userIds: [],
        orgId: "org_opaque",
        reason: "no_active_memberships",
      } as never);

      const { POST } = await import("../route");
      const response = await POST(makeRequest());

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Handler failed" });
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.markFraudWebhookReviewRequired",
        expect.any(Object),
      );
      expectNoCustomerCleanup();
    });
  });

  describe("early fraud warning for a Link charge", () => {
    const cardOnlyReport = {
      statusCode: 400,
      param: "fraud_details",
      message:
        "fraud_details is only applicable to charges with 'card' as the source",
    };
    const linkWarningEvent = {
      id: "evt_efw_link",
      type: "radar.early_fraud_warning.created",
      data: {
        object: {
          id: "issfr_link",
          charge: "ch_link",
          fraud_type: "made_with_stolen_card",
          created: 1_788_000_000,
        },
      },
    };

    function mockWarningCharge(paymentMethodDetails?: { type: string }) {
      mockRetrieveCharge.mockResolvedValue({
        id: "ch_link",
        customer: "cus_link",
        amount: 4200,
        amount_refunded: 0,
        payment_method_details: paymentMethodDetails,
      } as never);
    }

    function expectNoAccountBlock() {
      expect(mockDetachPaymentMethod).not.toHaveBeenCalled();
      expect(mockUpdateCustomer).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.markWebhookHandled",
        expect.any(Object),
      );
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.finalizeWebhookProcessing",
        expect.any(Object),
      );
    }

    beforeEach(() => {
      mockConstructEvent.mockReturnValue(linkWarningEvent);
      mockWarningCharge({ type: "link" });
      mockCreateRefund.mockResolvedValue({ id: "re_link" } as never);
      mockListPaymentMethods.mockResolvedValue({
        data: [{ id: "pm_link" }],
        has_more: false,
      } as never);
    });

    it("queues durable review after cleanup starts when Radar rejects the Link report", async () => {
      mockUpdateCharge.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError(cardOnlyReport) as never,
      );
      let status = "none";
      mockConvexMutation.mockImplementation(async (operation: unknown) => {
        if (operation === "extraUsage.claimWebhookProcessing") {
          if (status === "none") {
            status = "pending";
            return { state: "acquired" };
          }
          return { state: status };
        }
        if (operation === "userSuspensions.upsertActive") return "suspension";
        if (operation === "extraUsage.markFraudCleanupStarted") {
          status = "cleanup_started";
          return { allowed: true };
        }
        if (
          operation === "extraUsage.markFraudWebhookReviewRequired" &&
          status === "cleanup_started"
        ) {
          status = "review_required";
          return null;
        }
        throw new Error("Unexpected fraud mutation");
      });

      const { POST } = await import("../route");
      for (let delivery = 0; delivery < 2; delivery++) {
        const response = await POST(makeRequest());
        expect(response.status).toBe(503);
        expect(response.headers).toEqual({ "Retry-After": "600" });
        expect(await response.json()).toEqual({
          error: "Manual review required",
          reviewRequired: true,
        });
      }

      expect(mockCreateRefund).toHaveBeenCalledTimes(1);
      expect(mockCreateRefund).toHaveBeenCalledWith(
        { charge: "ch_link", reason: "fraudulent", amount: 4200 },
        { idempotencyKey: "efw-refund:issfr_link:4200" },
      );
      expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
      expect(mockUpdateCharge).toHaveBeenCalledTimes(1);
      expect(mockUpdateCharge).toHaveBeenCalledWith("ch_link", {
        fraud_details: { user_report: "fraudulent" },
      });
      expect(
        mockConvexMutation.mock.calls.map(([operation]) => operation),
      ).toEqual([
        "extraUsage.claimWebhookProcessing",
        "userSuspensions.upsertActive",
        "extraUsage.markFraudCleanupStarted",
        "extraUsage.markFraudWebhookReviewRequired",
        "extraUsage.claimWebhookProcessing",
      ]);
      const { claimToken } = mockConvexMutation.mock.calls[0]![1] as {
        claimToken: string;
      };
      expect(mockConvexMutation).toHaveBeenNthCalledWith(
        4,
        "extraUsage.markFraudWebhookReviewRequired",
        {
          serviceKey: "service_role_test",
          eventId: "evt_efw_link",
          claimToken,
          customerId: "cus_link",
          reason: "link_radar_report_unsupported",
        },
      );
      const order = mockConvexMutation.mock.invocationCallOrder;
      expect(mockCreateRefund.mock.invocationCallOrder[0]).toBeLessThan(
        order[1]!,
      );
      expect(order[2]).toBeLessThan(
        mockListCheckoutSessions.mock.invocationCallOrder[0]!,
      );
      expect(mockListSubscriptions.mock.invocationCallOrder[0]).toBeLessThan(
        mockUpdateCharge.mock.invocationCallOrder[0]!,
      );
      expect(mockUpdateCharge.mock.invocationCallOrder[0]).toBeLessThan(
        order[3]!,
      );
      expect(mockListPaymentMethods).not.toHaveBeenCalled();
      expectNoAccountBlock();
    });

    it.each([
      ["a card charge", { type: "card" }, cardOnlyReport, true],
      ["a charge without a method type", undefined, cardOnlyReport, true],
      [
        "another fraud_details rejection",
        { type: "link" },
        { ...cardOnlyReport, message: "Invalid fraud_details" },
        true,
      ],
      [
        "an unanchored message",
        { type: "link" },
        { ...cardOnlyReport, message: `Error: ${cardOnlyReport.message}` },
        true,
      ],
      [
        "a message with additional detail",
        { type: "link" },
        {
          ...cardOnlyReport,
          message: `${cardOnlyReport.message} for this account`,
        },
        true,
      ],
      [
        "another param",
        { type: "link" },
        { ...cardOnlyReport, param: "charge" },
        true,
      ],
      [
        "another status",
        { type: "link" },
        { ...cardOnlyReport, statusCode: 402 },
        true,
      ],
      [
        "a lookalike non-SDK error",
        { type: "link" },
        { ...cardOnlyReport, type: "StripeInvalidRequestError" },
        false,
      ],
    ] as const)(
      "keeps %s retryable without review when the report fails",
      async (_label, paymentMethodDetails, raw, genuine) => {
        mockWarningCharge(paymentMethodDetails);
        mockUpdateCharge.mockRejectedValue(
          (genuine
            ? new Stripe.errors.StripeInvalidRequestError(raw)
            : raw) as never,
        );

        const { POST } = await import("../route");
        const response = await POST(makeRequest());

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "Handler failed" });
        expect(mockCreateRefund).toHaveBeenCalledTimes(1);
        expect(mockUpdateCharge).toHaveBeenCalledTimes(1);
        expect(mockConvexMutation).toHaveBeenCalledWith(
          "extraUsage.markFraudCleanupStarted",
          expect.any(Object),
        );
        expect(mockConvexMutation).not.toHaveBeenCalledWith(
          "extraUsage.markFraudWebhookReviewRequired",
          expect.any(Object),
        );
        expectNoAccountBlock();
      },
    );

    describe("fraudulent Link dispute", () => {
      const linkDisputeEvent = {
        id: "evt_dispute_link",
        type: "charge.dispute.created",
        data: {
          object: {
            id: "dp_link",
            reason: "fraudulent",
            amount: 4200,
            charge: "ch_link",
            created: 1_788_000_000,
          },
        },
      };

      beforeEach(() => {
        mockConstructEvent.mockReturnValue(linkDisputeEvent);
      });

      it("queues durable review when Radar rejects the Link report", async () => {
        mockUpdateCharge.mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError(cardOnlyReport) as never,
        );
        let status = "none";
        mockConvexMutation.mockImplementation(async (operation: unknown) => {
          if (operation === "extraUsage.claimWebhookProcessing") {
            if (status === "none") {
              status = "pending";
              return { state: "acquired" };
            }
            return { state: status };
          }
          if (operation === "userSuspensions.upsertActive") return "suspension";
          if (operation === "extraUsage.markFraudCleanupStarted") {
            status = "cleanup_started";
            return { allowed: true };
          }
          if (
            operation === "extraUsage.markFraudWebhookReviewRequired" &&
            status === "cleanup_started"
          ) {
            status = "review_required";
            return null;
          }
          throw new Error("Unexpected fraud mutation");
        });

        const { POST } = await import("../route");
        for (let delivery = 0; delivery < 2; delivery++) {
          const response = await POST(makeRequest());
          expect(response.status).toBe(503);
          expect(response.headers).toEqual({ "Retry-After": "600" });
          expect(await response.json()).toEqual({
            error: "Manual review required",
            reviewRequired: true,
          });
        }

        expect(mockCreateRefund).not.toHaveBeenCalled();
        expect(mockRetrieveCharge).toHaveBeenCalledTimes(1);
        expect(mockUpdateCharge).toHaveBeenCalledTimes(1);
        expect(mockUpdateCharge).toHaveBeenCalledWith("ch_link", {
          fraud_details: { user_report: "fraudulent" },
        });
        expect(
          mockConvexMutation.mock.calls.map(([operation]) => operation),
        ).toEqual([
          "extraUsage.claimWebhookProcessing",
          "userSuspensions.upsertActive",
          "extraUsage.markFraudCleanupStarted",
          "extraUsage.markFraudWebhookReviewRequired",
          "extraUsage.claimWebhookProcessing",
        ]);
        const { claimToken } = mockConvexMutation.mock.calls[0]![1] as {
          claimToken: string;
        };
        expect(mockConvexMutation).toHaveBeenNthCalledWith(
          2,
          "userSuspensions.upsertActive",
          expect.objectContaining({
            category: "dispute_fraudulent",
            sourceId: "dp_link",
            stripeCustomerId: "cus_link",
            stripeChargeId: "ch_link",
          }),
        );
        expect(mockConvexMutation).toHaveBeenNthCalledWith(
          4,
          "extraUsage.markFraudWebhookReviewRequired",
          {
            serviceKey: "service_role_test",
            eventId: "evt_dispute_link",
            claimToken,
            customerId: "cus_link",
            reason: "link_radar_report_unsupported",
          },
        );
        const order = mockConvexMutation.mock.invocationCallOrder;
        expect(mockListSubscriptions.mock.invocationCallOrder[0]).toBeLessThan(
          mockUpdateCharge.mock.invocationCallOrder[0]!,
        );
        expect(mockUpdateCharge.mock.invocationCallOrder[0]).toBeLessThan(
          order[3]!,
        );
        expect(mockListPaymentMethods).not.toHaveBeenCalled();
        expectNoAccountBlock();
      });

      it.each([
        ["a card charge", { type: "card" }, cardOnlyReport],
        ["a charge without a method type", undefined, cardOnlyReport],
        [
          "another fraud_details rejection",
          { type: "link" },
          { ...cardOnlyReport, message: "Invalid fraud_details" },
        ],
      ] as const)(
        "keeps %s retryable without review when the report fails",
        async (_label, paymentMethodDetails, raw) => {
          mockWarningCharge(paymentMethodDetails);
          mockUpdateCharge.mockRejectedValue(
            new Stripe.errors.StripeInvalidRequestError(raw) as never,
          );

          const { POST } = await import("../route");
          const response = await POST(makeRequest());

          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({ error: "Handler failed" });
          expect(mockCreateRefund).not.toHaveBeenCalled();
          expect(mockUpdateCharge).toHaveBeenCalledTimes(1);
          expect(mockConvexMutation).not.toHaveBeenCalledWith(
            "extraUsage.markFraudWebhookReviewRequired",
            expect.any(Object),
          );
          expectNoAccountBlock();
        },
      );

      it("completes the Link block unchanged when Radar accepts the report", async () => {
        const { POST } = await import("../route");
        expect((await POST(makeRequest())).status).toBe(200);
        expect(mockCreateRefund).not.toHaveBeenCalled();
        expect(mockUpdateCharge).toHaveBeenCalledTimes(1);
        expect(mockDetachPaymentMethod).toHaveBeenCalledWith("pm_link");
        expect(mockUpdateCustomer).toHaveBeenCalledWith("cus_link", {
          metadata: expect.objectContaining({
            blocked: "true",
            blocked_reason: "dispute_fraudulent:dp_link",
          }),
        });
        expect(mockConvexMutation).not.toHaveBeenCalledWith(
          "extraUsage.markFraudWebhookReviewRequired",
          expect.any(Object),
        );
        expect(mockConvexMutation).toHaveBeenCalledWith(
          "extraUsage.finalizeWebhookProcessing",
          expect.objectContaining({ eventId: "evt_dispute_link" }),
        );
      });
    });

    it("applies the standard billing hold to a non-fraudulent Link dispute", async () => {
      mockConstructEvent.mockReturnValue({
        id: "evt_dispute_link_hold",
        type: "charge.dispute.created",
        data: {
          object: {
            id: "dp_link_hold",
            reason: "product_not_received",
            amount: 4200,
            charge: "ch_link",
            created: 1_788_000_000,
          },
        },
      });
      mockUpdateCharge.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError(cardOnlyReport) as never,
      );

      const { POST } = await import("../route");
      expect((await POST(makeRequest())).status).toBe(200);
      expect(mockUpdateCharge).not.toHaveBeenCalled();
      expect(mockDetachPaymentMethod).toHaveBeenCalledWith("pm_link");
      expect(mockUpdateCustomer).not.toHaveBeenCalled();
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.markFraudWebhookReviewRequired",
        expect.any(Object),
      );
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.finalizeWebhookProcessing",
        expect.objectContaining({ eventId: "evt_dispute_link_hold" }),
      );
    });

    it("completes the Link block unchanged when Radar accepts the report", async () => {
      const { POST } = await import("../route");
      expect((await POST(makeRequest())).status).toBe(200);
      expect(mockCreateRefund).toHaveBeenCalledTimes(1);
      expect(mockUpdateCharge).toHaveBeenCalledTimes(1);
      expect(mockDetachPaymentMethod).toHaveBeenCalledWith("pm_link");
      expect(mockUpdateCustomer).toHaveBeenCalledWith("cus_link", {
        metadata: expect.objectContaining({
          blocked: "true",
          blocked_reason: "early_fraud_warning:made_with_stolen_card",
        }),
      });
      expect(mockConvexMutation).not.toHaveBeenCalledWith(
        "extraUsage.markFraudWebhookReviewRequired",
        expect.any(Object),
      );
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.finalizeWebhookProcessing",
        expect.objectContaining({ eventId: "evt_efw_link" }),
      );
    });
  });

  it.each([
    "lookup_failed",
    "legacy_user_metadata",
    "missing_workos_organization_metadata",
    "no_active_memberships",
  ])("keeps a %s user lookup retryable before cleanup", async (reason) => {
    mockResolveUserIdsFromCustomer.mockResolvedValue({
      userIds: [],
      orgId: null,
      reason,
    } as never);

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(500);
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "userSuspensions.upsertActive",
      expect.any(Object),
    );
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.markWebhookHandled",
      expect.any(Object),
    );
  });

  it.each<CustomerBoundary>([
    "subscriptions.list",
    "paymentMethods.list",
    "customers.update",
  ])(
    "treats a missing customer at %s as terminal and completes the dispute",
    async (boundary) => {
      rejectBoundary(boundary, missingCustomerError);

      const { POST } = await import("../route");
      const response = await POST(makeRequest());

      expect(response.status).toBe(200);
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "userSuspensions.upsertActive",
        expect.objectContaining({
          userId: "user_opaque",
          category: "dispute_fraudulent",
          sourceId: "dp_fraudulent",
          stripeCustomerId: "cus_deleted",
        }),
      );
      expect(mockUpdateCharge).toHaveBeenCalledWith("ch_disputed", {
        fraud_details: { user_report: "fraudulent" },
      });
      expect(mockConvexMutation).toHaveBeenCalledWith(
        "extraUsage.finalizeWebhookProcessing",
        expect.objectContaining({ eventId: "evt_dispute" }),
      );

      const suspensionCall = mockConvexMutation.mock.calls.findIndex(
        ([operation]) => operation === "userSuspensions.upsertActive",
      );
      expect(suspensionCall).toBeGreaterThanOrEqual(0);
      expect(
        mockConvexMutation.mock.invocationCallOrder[suspensionCall],
      ).toBeLessThan(mockListSubscriptions.mock.invocationCallOrder[0]!);
    },
  );

  it.each<CustomerBoundary>([
    "subscriptions.list",
    "paymentMethods.list",
    "customers.update",
  ])("keeps a transient error at %s retriable", async (boundary) => {
    rejectBoundary(boundary, transientStripeError);

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(500);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "userSuspensions.upsertActive",
      expect.any(Object),
    );
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.finalizeWebhookProcessing",
      expect.any(Object),
    );
  });

  it("reports the charge before detaching the customer's other cards", async () => {
    mockListPaymentMethods.mockResolvedValue({
      data: [{ id: "pm_other_card" }],
      has_more: false,
    } as never);

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(200);

    // Stripe only blocks cards still attached when the charge is reported.
    expect(mockDetachPaymentMethod).toHaveBeenCalledWith("pm_other_card");
    expect(mockUpdateCharge.mock.invocationCallOrder[0]).toBeLessThan(
      mockDetachPaymentMethod.mock.invocationCallOrder[0]!,
    );
  });

  it("stops before detaching cards when the fraud report fails", async () => {
    mockUpdateCharge.mockRejectedValue(transientStripeError as never);
    mockListPaymentMethods.mockResolvedValue({
      data: [{ id: "pm_other_card" }],
      has_more: false,
    } as never);

    const { POST } = await import("../route");
    expect((await POST(makeRequest())).status).toBe(500);
    expect(mockDetachPaymentMethod).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.markWebhookHandled",
      expect.any(Object),
    );
  });

  it("fetches every cleanup page before mutating Stripe state", async () => {
    mockListSubscriptions
      .mockResolvedValueOnce({
        data: [{ id: "sub_first_page" }],
        has_more: true,
      } as never)
      .mockResolvedValueOnce({
        data: [{ id: "sub_second_page" }],
        has_more: false,
      } as never);
    mockListPaymentMethods
      .mockResolvedValueOnce({
        data: [{ id: "pm_first_page" }],
        has_more: true,
      } as never)
      .mockResolvedValueOnce({
        data: [{ id: "pm_second_page" }],
        has_more: false,
      } as never);

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockListSubscriptions).toHaveBeenNthCalledWith(2, {
      customer: "cus_deleted",
      status: "all",
      limit: 100,
      starting_after: "sub_first_page",
    });
    expect(mockCancelSubscription).toHaveBeenCalledWith("sub_first_page");
    expect(mockCancelSubscription).toHaveBeenCalledWith("sub_second_page");
    expect(mockListSubscriptions.mock.invocationCallOrder[1]).toBeLessThan(
      mockCancelSubscription.mock.invocationCallOrder[0]!,
    );

    expect(mockListPaymentMethods).toHaveBeenNthCalledWith(2, {
      customer: "cus_deleted",
      limit: 100,
      starting_after: "pm_first_page",
    });
    expect(mockDetachPaymentMethod).toHaveBeenCalledWith("pm_first_page");
    expect(mockDetachPaymentMethod).toHaveBeenCalledWith("pm_second_page");
    expect(mockListPaymentMethods.mock.invocationCallOrder[1]).toBeLessThan(
      mockDetachPaymentMethod.mock.invocationCallOrder[0]!,
    );
  });

  it("skips an already-canceled subscription during early warning cleanup", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_efw_cleanup",
      type: "radar.early_fraud_warning.created",
      data: {
        object: {
          id: "issfr_cleanup",
          charge: "ch_efw",
          fraud_type: "fraudulent",
          created: 1_788_000_000,
        },
      },
    });
    mockRetrieveCharge.mockResolvedValue({
      id: "ch_efw",
      customer: "cus_deleted",
      amount: 4200,
      amount_refunded: 0,
    } as never);
    mockCreateRefund.mockResolvedValueOnce({ id: "re_efw_cleanup" } as never);
    mockListSubscriptions
      .mockResolvedValueOnce({
        data: [{ id: "sub_canceled", status: "canceled" }],
        has_more: true,
      } as never)
      .mockResolvedValueOnce({
        data: [
          { id: "sub_active", status: "active", cancel_at_period_end: true },
        ],
        has_more: false,
      } as never);
    mockCancelSubscription.mockImplementationOnce(async (id) => {
      if (id === "sub_canceled") {
        throw subscriptionLock;
      }
    });

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockListSubscriptions).toHaveBeenNthCalledWith(2, {
      customer: "cus_deleted",
      status: "all",
      limit: 100,
      starting_after: "sub_canceled",
    });
    expect(mockCancelSubscription.mock.calls).toEqual([["sub_active"]]);
    expect(mockUpdateCharge).toHaveBeenCalledWith("ch_efw", {
      fraud_details: { user_report: "fraudulent" },
    });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "extraUsage.finalizeWebhookProcessing",
      expect.objectContaining({
        eventId: "evt_efw_cleanup",
        requireHandled: true,
      }),
    );
  });

  it("keeps the event unfinalized when cancellation fails", async () => {
    mockListSubscriptions.mockResolvedValueOnce({
      data: [{ id: "sub_active", status: "active" }],
      has_more: false,
    } as never);
    mockCancelSubscription.mockRejectedValueOnce(subscriptionLock as never);

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Handler failed" });
    expect(mockCancelSubscription.mock.calls).toEqual([["sub_active"]]);
    expect(mockUpdateCharge).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalledWith(
      "extraUsage.finalizeWebhookProcessing",
      expect.any(Object),
    );
  });

  it("applies a non-fraudulent billing hold before terminal cleanup", async () => {
    mockConstructEvent.mockReturnValue({
      id: "evt_dispute_non_fraudulent",
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_duplicate",
          reason: "duplicate",
          amount: 4200,
          charge: "ch_disputed",
          created: 1_788_000_000,
        },
      },
    });
    mockListCheckoutSessions
      .mockResolvedValueOnce({
        data: [{ id: "cs_open_after_dispute" }],
        has_more: true,
      } as never)
      .mockResolvedValueOnce({
        data: [{ id: "cs_open_second_page" }],
        has_more: false,
      } as never);
    mockListSubscriptions.mockRejectedValue(missingCustomerError as never);

    const { POST } = await import("../route");
    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(mockConvexMutation).toHaveBeenCalledWith(
      "userSuspensions.upsertActive",
      expect.objectContaining({
        category: "dispute_billing_hold",
        sourceId: "dp_duplicate",
      }),
    );
    expect(mockUpdateCustomer).not.toHaveBeenCalled();
    expect(mockUpdateCharge).not.toHaveBeenCalled();
    expect(mockExpireCheckoutSession).toHaveBeenCalledWith(
      "cs_open_after_dispute",
    );
    expect(mockExpireCheckoutSession).toHaveBeenCalledWith(
      "cs_open_second_page",
    );
    expect(mockListCheckoutSessions).toHaveBeenNthCalledWith(2, {
      customer: "cus_deleted",
      status: "open",
      limit: 100,
      starting_after: "cs_open_after_dispute",
    });
    expect(mockListCheckoutSessions.mock.invocationCallOrder[1]).toBeLessThan(
      mockExpireCheckoutSession.mock.invocationCallOrder[0]!,
    );

    const suspensionCall = mockConvexMutation.mock.calls.findIndex(
      ([operation]) => operation === "userSuspensions.upsertActive",
    );
    expect(
      mockConvexMutation.mock.invocationCallOrder[suspensionCall],
    ).toBeLessThan(mockListSubscriptions.mock.invocationCallOrder[0]!);
  });
});
