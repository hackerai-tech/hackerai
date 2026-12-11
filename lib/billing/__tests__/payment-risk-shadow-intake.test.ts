import { matchesPaymentRiskPreview } from "../payment-risk-shadow-preview";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockRetrieveInvoice = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRetrieveIntent = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveOwner = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockTrigger = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockMutation = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    invoices: { retrieve: mockRetrieveInvoice },
    paymentIntents: { retrieve: mockRetrieveIntent },
  },
}));
jest.mock("@/lib/billing/resolve-customer-users", () => ({
  resolveUserIdsFromCustomer: mockResolveOwner,
}));
jest.mock("@trigger.dev/sdk", () => ({ tasks: { trigger: mockTrigger } }));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexUrl: () => "https://fixture.convex.cloud",
  getConvexClient: () => ({ mutation: mockMutation }),
}));
jest.mock("@/convex/_generated/api", () => ({
  api: {
    paymentRiskShadow: { recordPayment: "paymentRiskShadow.recordPayment" },
  },
}));

const observe = async (
  args: Parameters<
    typeof import("../payment-risk-shadow-intake").observeAutoReloadPayment
  >[0],
) =>
  (await import("../payment-risk-shadow-intake")).observeAutoReloadPayment(
    args,
  );

// Synthetic identifiers only. 10:00 Chicago (CDT) on 2026-07-10.
const PAID_SECONDS = Date.parse("2026-07-10T15:00:00Z") / 1000;
const canonicalInvoice = {
  livemode: true,
  id: "in_synthetic1",
  status: "paid",
  currency: "usd",
  amount_paid: 1_000,
  amount_paid_off_stripe: 0,
  metadata: { type: "extra_usage_auto_reload", userId: "user_synthetic" },
  customer: "cus_synthetic",
  parent: null,
  status_transitions: { paid_at: PAID_SECONDS },
  payments: {
    data: [
      {
        is_default: true,
        payment: { type: "payment_intent", payment_intent: "pi_synthetic" },
      },
    ],
  },
};
const succeededIntent = {
  status: "succeeded",
  currency: "usd",
  amount_received: 1_000,
  customer: "cus_synthetic",
};

describe("observeAutoReloadPayment", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.VERCEL_ENV = "production";
    process.env.CONVEX_SERVICE_ROLE_KEY = "synthetic-service-key";
    mockRetrieveInvoice.mockResolvedValue(canonicalInvoice);
    mockRetrieveIntent.mockResolvedValue(succeededIntent);
    mockResolveOwner.mockResolvedValue({
      userIds: ["user_synthetic"],
      orgId: "org_synthetic",
    });
    mockMutation.mockResolvedValue({ payment: "recorded", review: "due" });
    mockTrigger.mockResolvedValue({ id: "run_synthetic" });
  });

  it("records Stripe's canonical payment and queues the due day once by key", async () => {
    await expect(
      observe({ invoiceId: "in_synthetic1", source: "live" }),
    ).resolves.toBe("review_queued");

    expect(mockRetrieveIntent).toHaveBeenCalledWith("pi_synthetic");
    expect(mockMutation).toHaveBeenCalledWith(
      "paymentRiskShadow.recordPayment",
      {
        serviceKey: "synthetic-service-key",
        source: "live",
        userId: "user_synthetic",
        organizationId: "org_synthetic",
        stripeCustomerId: "cus_synthetic",
        stripeInvoiceId: "in_synthetic1",
        paidAt: PAID_SECONDS * 1000,
        amountCents: 1_000,
      },
    );
    expect(mockTrigger).toHaveBeenCalledWith(
      "payment-risk-shadow-review",
      {
        convexUrl: "https://fixture.convex.cloud",
        stripeCustomerId: "cus_synthetic",
        chicagoDay: "2026-07-10",
      },
      expect.objectContaining({
        idempotencyKey:
          "payment-risk-shadow:auto-reload-burst-v1:cus_synthetic:2026-07-10",
      }),
    );
  });

  it("queues a proof for the Preview deployment that verified the test invoice", async () => {
    process.env.VERCEL_ENV = "preview";
    const branch = "test/shadow";
    const previousBranch = process.env.VERCEL_GIT_COMMIT_REF;
    process.env.VERCEL_GIT_COMMIT_REF = branch;
    try {
      mockRetrieveInvoice.mockResolvedValue({
        ...canonicalInvoice,
        livemode: false,
      });
      await expect(
        observe({ invoiceId: canonicalInvoice.id, source: "live" }),
      ).resolves.toBe("review_queued");
      const day = mockTrigger.mock.calls[0][1] as Parameters<
        typeof matchesPaymentRiskPreview
      >[0];
      expect(
        matchesPaymentRiskPreview(
          day,
          branch,
          process.env.CONVEX_SERVICE_ROLE_KEY!,
        ),
      ).toBe(true);
    } finally {
      if (previousBranch === undefined)
        delete process.env.VERCEL_GIT_COMMIT_REF;
      else process.env.VERCEL_GIT_COMMIT_REF = previousBranch;
    }
  });

  it.each([
    ["none", "counted"],
    ["existing", "review_existing"],
    ["suppressed_adjacent", "review_suppressed_adjacent"],
  ])("queues nothing when the day's review is %s", async (review, status) => {
    mockMutation.mockResolvedValue({ payment: "recorded", review });
    await expect(
      observe({ invoiceId: "in_synthetic1", source: "live" }),
    ).resolves.toBe(status);
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a test invoice in Production",
      () =>
        mockRetrieveInvoice.mockResolvedValue({
          ...canonicalInvoice,
          livemode: false,
        }),
      "environment_mismatch",
    ],
    [
      "an invoice no longer paid",
      () =>
        mockRetrieveInvoice.mockResolvedValue({
          ...canonicalInvoice,
          status: "void",
        }),
      "not_paid",
    ],
    [
      "a payment that did not succeed",
      () =>
        mockRetrieveIntent.mockResolvedValue({
          ...succeededIntent,
          status: "processing",
        }),
      "payment_not_succeeded",
    ],
    [
      "a shared (team) customer",
      () =>
        mockResolveOwner.mockResolvedValue({
          userIds: ["user_synthetic", "user_teammate"],
          orgId: "org_synthetic",
        }),
      "not_personal_owner",
    ],
    [
      "a customer owned by another account",
      () =>
        mockResolveOwner.mockResolvedValue({
          userIds: ["user_other"],
          orgId: "org_synthetic",
        }),
      "not_personal_owner",
    ],
  ])("records nothing for %s", async (_name, arrange, status) => {
    arrange();
    await expect(
      observe({ invoiceId: "in_synthetic1", source: "live" }),
    ).resolves.toBe(status);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  it("verifies a cohort without writing until executed, and honors its cutoff", async () => {
    const paidAt = PAID_SECONDS * 1000;
    await expect(
      observe({
        invoiceId: "in_synthetic1",
        source: "cohort",
        cutoff: paidAt + 1,
        execute: false,
      }),
    ).resolves.toBe("qualified");
    await expect(
      observe({
        invoiceId: "in_synthetic1",
        source: "cohort",
        cutoff: paidAt,
        execute: true,
      }),
    ).resolves.toBe("after_cutoff");
    expect(mockMutation).not.toHaveBeenCalled();

    await observe({
      invoiceId: "in_synthetic1",
      source: "cohort",
      cutoff: paidAt + 1,
      execute: true,
    });
    expect(mockMutation).toHaveBeenCalledWith(
      "paymentRiskShadow.recordPayment",
      expect.objectContaining({ source: "cohort", cutoff: paidAt + 1 }),
    );
  });
});
