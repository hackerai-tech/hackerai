import {
  describe,
  expect,
  it,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";

const mockCreateBillingPortalSession = jest.fn();
const mockGetBillingActionContext = jest.fn();
const mockPostHogError = jest.fn();
const mockPostHogEvent = jest.fn();
const mockAssertUserCanStartBillingTransaction = jest.fn();
const mockAfter = jest.fn<(callback: () => Promise<void>) => void>();
const mockFlush = jest.fn();
const mockSubscriptions = jest.fn();
const mockHeaders = jest.fn();
const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv };
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_BRANCH_URL;
  delete process.env.VERCEL_URL;
  mockHeaders.mockResolvedValue(new Headers() as never);
});
afterEach(() => {
  process.env = originalEnv;
});

jest.mock("next/server", () => ({ after: mockAfter }));
jest.mock("next/headers", () => ({ headers: mockHeaders }));

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    subscriptions: { list: mockSubscriptions },
    billingPortal: {
      sessions: {
        create: mockCreateBillingPortalSession,
      },
    },
  },
}));

jest.mock("@/lib/actions/billing-context", () => ({
  getBillingActionContext: mockGetBillingActionContext,
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanStartBillingTransaction:
    mockAssertUserCanStartBillingTransaction,
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    error: mockPostHogError,
    event: mockPostHogEvent,
    flush: mockFlush,
  },
}));

describe("redirectToBillingPortal", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_BASE_URL = "https://hackerai.co";
    mockGetBillingActionContext.mockResolvedValue({
      organizationId: "org_123",
      user: { id: "user_123" },
      stripeCustomerId: "cus_123",
    } as never);
    mockAssertUserCanStartBillingTransaction.mockResolvedValue(undefined);
  });

  describe("renewal attribution", () => {
    const invoice = {
      id: "in_renewal",
      customer: "cus_123",
      status: "open",
      amount_remaining: 2500,
      collection_method: "charge_automatically",
      billing_reason: "subscription_cycle",
      parent: { subscription_details: { subscription: "sub_renewal" } },
    };
    const subscription = {
      id: "sub_renewal",
      customer: "cus_123",
      status: "past_due",
      collection_method: "charge_automatically",
      latest_invoice: invoice,
    };
    beforeEach(() => {
      mockCreateBillingPortalSession.mockResolvedValue({
        id: "bps_recovery",
        url: "https://billing.stripe.com/session",
      } as never);
    });

    async function open() {
      const { default: redirect } = await import("../billing-portal");
      await expect(
        redirect("payment_method", {
          surface: "chat_notice",
          renewalInvoiceId: "in_renewal",
        }),
      ).resolves.toBe("https://billing.stripe.com/session");
      expect(mockSubscriptions).not.toHaveBeenCalled();
      await mockAfter.mock.calls[0][0]();
      expect(mockFlush).toHaveBeenCalled();
      expect(mockPostHogEvent).toHaveBeenCalledTimes(1);
      expect(mockPostHogEvent).toHaveBeenCalledWith(
        "payment_update_opened",
        expect.objectContaining({
          surface: "chat_notice",
          stripe_customer_id: "cus_123",
          $insert_id: "payment_update_opened:bps_recovery:user_123",
        }),
      );
      return mockPostHogEvent.mock.calls[0][1];
    }

    it("verifies the displayed renewal after returning the portal URL", async () => {
      mockSubscriptions.mockResolvedValue({
        data: [subscription],
        has_more: false,
      } as never);
      expect(await open()).toMatchObject({
        stripe_invoice_id: "in_renewal",
        stripe_subscription_id: "sub_renewal",
      });
      expect(mockSubscriptions.mock.calls[0][0]).toMatchObject({
        customer: "cus_123",
        expand: ["data.latest_invoice"],
      });
      expect(mockCreateBillingPortalSession.mock.calls[0][0]).toEqual({
        customer: "cus_123",
        return_url:
          "https://hackerai.co/?billing-recovery-return=1&refresh=entitlements",
        flow_data: { type: "payment_method_update" },
      });
    });

    it.each([
      [
        "a different invoice",
        {
          data: [
            { ...subscription, latest_invoice: { ...invoice, id: "in_new" } },
          ],
        },
      ],
      [
        "another customer",
        {
          data: [
            {
              ...subscription,
              latest_invoice: { ...invoice, customer: "cus_other" },
            },
          ],
        },
      ],
      [
        "a paid invoice",
        {
          data: [
            { ...subscription, latest_invoice: { ...invoice, status: "paid" } },
          ],
        },
      ],
      [
        "overlapping subscriptions",
        { data: [subscription, { ...subscription, status: "active" }] },
      ],
      ["partial history", { data: [subscription], has_more: true }],
      ["a failed lookup", null],
    ] as const)(
      "keeps the open unattributed for %s",
      async (_reason, result) => {
        if (result)
          mockSubscriptions.mockResolvedValue({
            has_more: false,
            ...result,
          } as never);
        else
          mockSubscriptions.mockRejectedValue(
            new Error("unavailable") as never,
          );
        const event = await open();
        expect(event).not.toHaveProperty("stripe_invoice_id");
        expect(event).not.toHaveProperty("stripe_subscription_id");
      },
    );
  });

  it("returns the Stripe billing portal URL", async () => {
    mockCreateBillingPortalSession.mockResolvedValue({
      url: "https://billing.stripe.com/session",
    } as never);

    const { default: redirectToBillingPortal } =
      await import("../billing-portal");

    await expect(redirectToBillingPortal()).resolves.toBe(
      "https://billing.stripe.com/session",
    );

    expect(mockCreateBillingPortalSession).toHaveBeenCalledWith({
      customer: "cus_123",
      return_url: "https://hackerai.co",
    });
    expect(mockPostHogError).not.toHaveBeenCalled();
  });

  it("opens the portal directly in payment method update mode", async () => {
    mockCreateBillingPortalSession.mockResolvedValue({
      id: "bps_recovery",
      url: "https://billing.stripe.com/payment-method",
    } as never);

    const { default: redirectToBillingPortal } =
      await import("../billing-portal");

    await expect(redirectToBillingPortal("payment_method")).resolves.toBe(
      "https://billing.stripe.com/payment-method",
    );

    expect(mockCreateBillingPortalSession).toHaveBeenCalledWith({
      customer: "cus_123",
      return_url:
        "https://hackerai.co/?billing-recovery-return=1&refresh=entitlements",
      flow_data: { type: "payment_method_update" },
    });
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "payment_update_opened",
      expect.objectContaining({
        userId: "user_123",
        org_id: "org_123",
        stripe_customer_id: "cus_123",
        stripe_billing_portal_session_id: "bps_recovery",
        surface: "account_settings",
        paid_funnel_event_version: 1,
        $insert_id: "payment_update_opened:bps_recovery:user_123",
      }),
    );
  });

  it.each([
    ["hackerai-git-recovery.vercel.app", "hackerai-git-recovery.vercel.app"],
    [undefined, "hackerai-build.vercel.app"],
  ])(
    "returns Preview recovery to its own deployment (%s)",
    async (branchUrl, expectedHost) => {
      process.env.VERCEL_ENV = "preview";
      process.env.VERCEL_URL = "hackerai-build.vercel.app";
      if (branchUrl) process.env.VERCEL_BRANCH_URL = branchUrl;
      process.env.NEXT_PUBLIC_BASE_URL = "https://stale-preview.vercel.app";
      mockCreateBillingPortalSession.mockResolvedValue({
        id: "bps_preview",
        url: "https://billing.stripe.com/session",
      } as never);
      const { default: openPortal } = await import("../billing-portal");
      await openPortal("payment_method", { returnPath: "/c/test-chat" });
      expect(mockCreateBillingPortalSession).toHaveBeenCalledWith(
        expect.objectContaining({
          return_url: `https://${expectedHost}/c/test-chat?billing-recovery-return=1&refresh=entitlements`,
        }),
      );
    },
  );

  it("keeps the configured public origin in Production", async () => {
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_BRANCH_URL = "hackerai-git-main.vercel.app";
    process.env.VERCEL_URL = "hackerai-build.vercel.app";
    mockCreateBillingPortalSession.mockResolvedValue({
      url: "https://billing.stripe.com/session",
    } as never);
    const { default: openPortal } = await import("../billing-portal");
    await openPortal();
    expect(mockCreateBillingPortalSession).toHaveBeenCalledWith({
      customer: "cus_123",
      return_url: "https://hackerai.co",
    });
  });

  it.each([
    ["hackerai-build.vercel.app", "hackerai-build.vercel.app"],
    ["hackerai-git-recovery.vercel.app", "hackerai-git-recovery.vercel.app"],
    ["untrusted.example", "hackerai-git-recovery.vercel.app"],
  ])(
    "preserves the authenticated Preview host only when trusted (%s)",
    async (host, expectedHost) => {
      process.env.VERCEL_ENV = "preview";
      process.env.VERCEL_URL = "hackerai-build.vercel.app";
      process.env.VERCEL_BRANCH_URL = "hackerai-git-recovery.vercel.app";
      mockHeaders.mockResolvedValue(new Headers({ host }) as never);
      mockCreateBillingPortalSession.mockResolvedValue({
        id: "bps_preview",
        url: "https://billing.stripe.com/session",
      } as never);
      const { default: openPortal } = await import("../billing-portal");
      await openPortal("payment_method", { returnPath: "/c/test-chat" });
      expect(mockCreateBillingPortalSession).toHaveBeenCalledWith(
        expect.objectContaining({
          return_url: `https://${expectedHost}/c/test-chat?billing-recovery-return=1&refresh=entitlements`,
        }),
      );
    },
  );

  it("logs the action stage when Stripe session creation fails", async () => {
    const error = new Error("Stripe unavailable");
    mockCreateBillingPortalSession.mockRejectedValue(error as never);

    const { default: redirectToBillingPortal } =
      await import("../billing-portal");

    await expect(redirectToBillingPortal()).rejects.toThrow(
      "Stripe unavailable",
    );

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_portal_action_failed",
      expect.objectContaining({
        event: "billing_portal_action_failed",
        stage: "stripe_session_create",
        userId: "user_123",
        org_id: "org_123",
        stripe_customer_id: "cus_123",
        error,
      }),
    );
  });

  it("does not log expected billing context failures", async () => {
    const error = new Error("Only admins or owners can manage billing");
    mockGetBillingActionContext.mockRejectedValue(error as never);

    const { default: redirectToBillingPortal } =
      await import("../billing-portal");

    await expect(redirectToBillingPortal()).rejects.toThrow(
      "Only admins or owners can manage billing",
    );

    expect(mockCreateBillingPortalSession).not.toHaveBeenCalled();
    expect(mockPostHogError).not.toHaveBeenCalled();
  });

  it("logs unexpected billing context failures", async () => {
    const error = new Error("Failed to fetch organization details");
    mockGetBillingActionContext.mockRejectedValue(error as never);

    const { default: redirectToBillingPortal } =
      await import("../billing-portal");

    await expect(redirectToBillingPortal()).rejects.toThrow(
      "Failed to fetch organization details",
    );

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_portal_action_failed",
      expect.objectContaining({
        event: "billing_portal_action_failed",
        stage: "billing_context",
        error,
      }),
    );
  });

  it("logs the action stage when Stripe returns no portal URL", async () => {
    mockCreateBillingPortalSession.mockResolvedValue({} as never);

    const { default: redirectToBillingPortal } =
      await import("../billing-portal");

    await expect(redirectToBillingPortal()).rejects.toThrow(
      "Failed to create billing portal session",
    );

    expect(mockPostHogError).toHaveBeenCalledWith(
      "billing_portal_action_failed",
      expect.objectContaining({
        event: "billing_portal_action_failed",
        stage: "missing_session_url",
        userId: "user_123",
        org_id: "org_123",
        stripe_customer_id: "cus_123",
        error: expect.any(Error),
      }),
    );
  });
});

describe("blocked-chat payment portal return", () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_BASE_URL = "https://preview.example.com";
  });
  it("returns to the same chat with an actual entitlement refresh", async () => {
    process.env.NEXT_PUBLIC_BASE_URL = "https://preview.example.com";
    mockGetBillingActionContext.mockResolvedValue({
      organizationId: "org_test",
      user: { id: "user_test" },
      stripeCustomerId: "cus_test",
    } as never);
    mockCreateBillingPortalSession.mockResolvedValue({
      id: "bps_test",
      url: "https://billing.stripe.com/test",
    } as never);
    const { default: openPortal } = await import("../billing-portal");
    await openPortal("payment_method", {
      surface: "blocked_chat",
      returnPath: "/c/test-chat",
    });
    expect(mockCreateBillingPortalSession).toHaveBeenLastCalledWith({
      customer: "cus_test",
      return_url:
        "https://preview.example.com/c/test-chat?billing-recovery-return=1&refresh=entitlements",
      flow_data: { type: "payment_method_update" },
    });
    expect(mockPostHogEvent).toHaveBeenLastCalledWith(
      "payment_update_opened",
      expect.objectContaining({ surface: "blocked_chat" }),
    );
  });
  it.each(["//evil.example", "/\\evil.example", "https://evil.example"])(
    "does not redirect to an external return path %s",
    async (returnPath) => {
      const { default: openPortal } = await import("../billing-portal");
      await openPortal("payment_method", {
        surface: "blocked_chat",
        returnPath,
      });
      expect(mockCreateBillingPortalSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          return_url:
            "https://preview.example.com/?billing-recovery-return=1&refresh=entitlements",
        }),
      );
    },
  );
});
