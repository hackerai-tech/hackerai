import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";

const mockRedirectToBillingPortal = jest.fn();
const mockOpenRenewalInvoice = jest.fn();
const mockAfter = jest.fn<(callback: () => Promise<void>) => void>();
const mockFlush = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { flush: mockFlush },
}));
jest.mock("@/lib/actions/renewal-invoice", () => ({
  __esModule: true,
  default: mockOpenRenewalInvoice,
}));
const mockGetSubscriptionCancellationStatus = jest.fn();
const mockKeepSubscription = jest.fn();
const mockCancelSubscription = jest.fn();

jest.mock("@/lib/actions/billing-portal", () => ({
  __esModule: true,
  default: mockRedirectToBillingPortal,
}));

jest.mock("@/lib/actions/subscription-status", () => ({
  __esModule: true,
  default: mockGetSubscriptionCancellationStatus,
}));

jest.mock("@/lib/actions/keep-subscription", () => ({
  __esModule: true,
  default: mockKeepSubscription,
}));

jest.mock("@/lib/actions/cancel-subscription", () => ({
  __esModule: true,
  default: mockCancelSubscription,
}));

jest.mock("next/server", () => ({
  after: (callback: () => Promise<void>) => mockAfter(callback),
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    }),
  },
}));

function request(body: unknown) {
  return {
    url: "https://hackerai.example/api/billing/test",
    headers: new Headers({
      origin: "https://hackerai.example",
      "content-type": "application/json",
    }),
    json: async () => body,
  };
}

function unreadableJsonRequest() {
  return {
    ...request(null),
    json: async () => {
      throw new SyntaxError("Invalid JSON");
    },
  };
}

function bodylessRequest() {
  const result = request(null);
  result.headers.delete("content-type");
  return result;
}

describe("billing API routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(["https://evil.hackerai.example", "https://other.example", null])(
    "rejects billing mutations from origin %s before side effects",
    async (origin) => {
      const unsafe = request({
        cancellationReason: { reasonCategory: "other" },
      });
      if (origin) unsafe.headers.set("origin", origin);
      else unsafe.headers.delete("origin");

      const { POST: cancel } = await import("../cancel/route");
      const { POST: keep } = await import("../keep/route");
      expect((await cancel(unsafe as never)).status).toBe(403);
      expect((await keep(unsafe as never)).status).toBe(403);
      expect(mockCancelSubscription).not.toHaveBeenCalled();
      expect(mockKeepSubscription).not.toHaveBeenCalled();
    },
  );

  it("rejects a simple text/plain cancellation even when its body is JSON", async () => {
    const unsafe = request({ cancellationReason: { reasonCategory: "other" } });
    unsafe.headers.set("content-type", "text/plain");

    const { POST } = await import("../cancel/route");
    expect((await POST(unsafe as never)).status).toBe(415);
    expect(mockCancelSubscription).not.toHaveBeenCalled();
  });

  it("returns a retryable conflict instead of reporting success for an overlapping keep", async () => {
    mockKeepSubscription.mockRejectedValue(
      new Error(BILLING_ERRORS.subscriptionChangeInProgress) as never,
    );
    const { POST } = await import("../keep/route");
    const response = await POST(request(null) as never);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: BILLING_ERRORS.subscriptionChangeInProgress,
    });
  });

  it("returns the server-selected invoice payment page", async () => {
    mockOpenRenewalInvoice.mockResolvedValue(
      "https://invoice.stripe.com/i/current" as never,
    );
    const { POST } = await import("../renewal-invoice/route");
    const response = await POST(request(null) as never);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      url: "https://invoice.stripe.com/i/current",
    });
  });

  it.each([
    ["Only admins or owners can manage billing", 403],
    ["User not authenticated", 401],
    ["No payable renewal invoice found. Check your billing status.", 409],
  ])(
    "preserves invoice authorization and eligibility errors",
    async (message, status) => {
      mockOpenRenewalInvoice.mockRejectedValue(new Error(message) as never);
      const { POST } = await import("../renewal-invoice/route");
      expect((await POST(request(null) as never)).status).toBe(status);
    },
  );

  it.each(["pricing_dialog", "chat_notice"])(
    "accepts %s as an authorized portal recovery surface",
    async (surface) => {
      mockRedirectToBillingPortal.mockResolvedValue(
        "https://billing.stripe.com/session" as never,
      );
      const { POST } = await import("../portal/route");
      expect(
        (
          await POST(
            request({
              flow: "payment_method",
              surface,
              renewalInvoiceId: "in_recovery",
              returnPath: "/c/test",
            }) as never,
          )
        ).status,
      ).toBe(200);
      expect(mockRedirectToBillingPortal).toHaveBeenCalledWith(
        "payment_method",
        {
          surface,
          renewalInvoiceId: "in_recovery",
          returnPath: "/c/test",
        },
      );
    },
  );

  it.each(["portal", "renewal-invoice"] as const)(
    "flushes %s handoff telemetry after successful and failed responses",
    async (route) => {
      const action =
        route === "portal"
          ? mockRedirectToBillingPortal
          : mockOpenRenewalInvoice;
      const { POST } =
        route === "portal"
          ? await import("../portal/route")
          : await import("../renewal-invoice/route");
      action.mockResolvedValue("https://billing.example/test" as never);
      expect((await POST(request(null) as never)).status).toBe(200);
      expect(mockFlush).not.toHaveBeenCalled();
      await mockAfter.mock.calls[0][0]();
      expect(mockFlush).toHaveBeenCalledTimes(1);

      jest.clearAllMocks();
      action.mockRejectedValue(
        new Error("Only admins or owners can manage billing") as never,
      );
      expect((await POST(request(null) as never)).status).toBe(403);
      expect(mockFlush).not.toHaveBeenCalled();
      await mockAfter.mock.calls[0][0]();
      expect(mockFlush).toHaveBeenCalledTimes(1);
    },
  );

  it("returns a billing portal URL", async () => {
    mockRedirectToBillingPortal.mockResolvedValue(
      "https://billing.stripe.com/session" as never,
    );
    const { POST } = await import("../portal/route");

    const response = await POST(bodylessRequest() as never);

    await expect(response.json()).resolves.toEqual({
      url: "https://billing.stripe.com/session",
    });
    expect(response.status).toBe(200);
  });

  it("maps expected billing errors to JSON responses", async () => {
    mockRedirectToBillingPortal.mockRejectedValue(
      new Error("Only admins or owners can manage billing") as never,
    );
    const { POST } = await import("../portal/route");

    const response = await POST(request(null) as never);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Only admins or owners can manage billing",
    });
  });

  it("passes payment method update mode to the billing portal action", async () => {
    mockRedirectToBillingPortal.mockResolvedValue(
      "https://billing.stripe.com/payment-method" as never,
    );
    const { POST } = await import("../portal/route");

    const response = await POST(request({ flow: "payment_method" }) as never);

    expect(response.status).toBe(200);
    expect(mockRedirectToBillingPortal).toHaveBeenCalledWith(
      "payment_method",
      {},
    );
  });

  it("rejects unsupported billing portal flows", async () => {
    const { POST } = await import("../portal/route");

    const response = await POST(request({ flow: "cancel" }) as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid billing portal flow",
    });
    expect(mockRedirectToBillingPortal).not.toHaveBeenCalled();
  });

  it("returns subscription cancellation status with private short-TTL cache headers when healthy", async () => {
    mockGetSubscriptionCancellationStatus.mockResolvedValue({
      hasActiveSubscription: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: 1_782_444_800_000,
      subscriptionStatus: "active",
    } as never);
    const { GET } = await import("../subscription-status/route");

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=180");
    expect(response.headers.get("Vary")).toBe("Cookie");
    await expect(response.json()).resolves.toEqual({
      hasActiveSubscription: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: 1_782_444_800_000,
      subscriptionStatus: "active",
    });
  });

  it.each([
    "https://hackerai.example/api/billing/subscription-status?fresh=1",
    "https://hackerai.example/api/billing/subscription-status?billing-recovery-return=1",
  ])("bypasses HTTP cache on %s", async (url) => {
    mockGetSubscriptionCancellationStatus.mockResolvedValue({
      hasActiveSubscription: true,
      cancelAtPeriodEnd: false,
      subscriptionStatus: "active",
    } as never);
    const { GET } = await import("../subscription-status/route");

    const response = await GET({ url } as never);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
  });

  it.each([
    { subscriptionStatus: "past_due", renewalPaymentRequired: true },
    { subscriptionStatus: "active", upgradeLookupUnavailable: true },
  ])("never caches unresolved billing status %j", async (billing) => {
    mockGetSubscriptionCancellationStatus.mockResolvedValue({
      hasActiveSubscription: true,
      cancelAtPeriodEnd: false,
      ...billing,
    } as never);
    const { GET } = await import("../subscription-status/route");

    const response = await GET({
      url: "https://hackerai.example/api/billing/subscription-status",
    } as never);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
  });

  it("keeps a subscription through a stable POST endpoint", async () => {
    mockKeepSubscription.mockResolvedValue({
      kept: true,
      cancelAtPeriodEnd: false,
      alreadyKept: false,
    } as never);
    const { POST } = await import("../keep/route");

    const response = await POST(request(null) as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      kept: true,
      cancelAtPeriodEnd: false,
      alreadyKept: false,
    });
  });

  it("passes cancellation reason input to the cancellation action", async () => {
    mockCancelSubscription.mockResolvedValue({
      canceled: true,
      cancelAtPeriodEnd: true,
      alreadyScheduled: false,
    } as never);
    const { POST } = await import("../cancel/route");

    const response = await POST(
      request({
        cancellationReason: {
          reasonCategory: "too_expensive",
          reasonSubcategory: "too_expensive_low_frequency",
          reasonDetails: "Budget changed",
        },
      }) as never,
    );

    expect(response.status).toBe(200);
    expect(mockCancelSubscription).toHaveBeenCalledWith({
      cancellationReason: {
        reasonCategory: "too_expensive",
        reasonSubcategory: "too_expensive_low_frequency",
        reasonDetails: "Budget changed",
      },
    });
  });

  it("returns a validation error for malformed cancellation bodies", async () => {
    const { POST } = await import("../cancel/route");
    const malformedBodies = [
      null,
      {},
      { cancellationReason: null },
      { cancellationReason: [] },
    ];

    for (const body of malformedBodies) {
      const response = await POST(request(body) as never);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Please select the main cancellation reason",
      });
    }

    const unreadableResponse = await POST(unreadableJsonRequest() as never);

    expect(unreadableResponse.status).toBe(400);
    await expect(unreadableResponse.json()).resolves.toEqual({
      error: "Please select the main cancellation reason",
    });
    expect(mockCancelSubscription).not.toHaveBeenCalled();
  });
});

describe("billing portal recovery options", () => {
  beforeEach(() => jest.clearAllMocks());
  it("forwards a blocked-chat return path", async () => {
    mockRedirectToBillingPortal.mockResolvedValue(
      "https://billing.stripe.com/test" as never,
    );
    const { POST } = await import("../portal/route");
    expect(
      (
        await POST(
          request({
            flow: "payment_method",
            surface: "blocked_chat",
            returnPath: "/c/test",
          }) as never,
        )
      ).status,
    ).toBe(200);
    expect(mockRedirectToBillingPortal).toHaveBeenCalledWith("payment_method", {
      surface: "blocked_chat",
      returnPath: "/c/test",
    });
  });
  it.each([
    { surface: "arbitrary" },
    { returnPath: "https://evil.example" },
    { returnPath: "//evil.example" },
    { returnPath: 123 },
    { returnPath: "/" + "a".repeat(401) },
  ])("rejects invalid options %j", async (body) => {
    const { POST } = await import("../portal/route");
    expect((await POST(request(body) as never)).status).toBe(400);
    expect(mockRedirectToBillingPortal).not.toHaveBeenCalled();
  });
});
