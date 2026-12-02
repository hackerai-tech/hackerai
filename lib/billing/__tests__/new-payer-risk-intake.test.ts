import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockRetrieveInvoice = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRetrieveIntent = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockListCharges = jest.fn<(...args: unknown[]) => unknown>();
const mockGetUser = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockTrigger = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    invoices: { retrieve: mockRetrieveInvoice },
    paymentIntents: { retrieve: mockRetrieveIntent },
    charges: { list: mockListCharges },
  },
}));
jest.mock("@/app/api/workos", () => ({
  workos: { userManagement: { getUser: mockGetUser } },
}));
jest.mock("@trigger.dev/sdk", () => ({ tasks: { trigger: mockTrigger } }));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexUrl: () => "https://convex.example",
}));

// Imported after the mocks above; static imports are not hoisted below them.
const queueNewPayerRiskScore = async (
  args: Parameters<
    typeof import("../new-payer-risk-intake").queueNewPayerRiskScore
  >[0],
) => (await import("../new-payer-risk-intake")).queueNewPayerRiskScore(args);

const CHARGE_SECONDS = 1_796_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const paidInvoice = (amountPaid: number) => ({
  amount_paid: amountPaid,
  payments: {
    data: [
      {
        is_default: true,
        payment: { type: "payment_intent", payment_intent: "pi_1" },
      },
    ],
  },
});

describe("queueNewPayerRiskScore", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("schedules one score a day after the charge with that payment's facts", async () => {
    mockRetrieveInvoice.mockResolvedValue(paidInvoice(10_000));
    mockRetrieveIntent.mockResolvedValue({
      latest_charge: {
        status: "succeeded",
        created: CHARGE_SECONDS,
        amount: 10_000,
        outcome: { risk_level: "elevated" },
        payment_method_details: { card: { wallet: { type: "google_pay" } } },
      },
    });
    mockListCharges.mockReturnValue({
      // All pages, as Stripe's auto-pagination returns them.
      autoPagingToArray: async () => [
        {
          status: "failed",
          payment_method_details: { card: { fingerprint: "a" } },
        },
        {
          status: "failed",
          payment_method_details: { card: { fingerprint: "b" } },
        },
        {
          status: "failed",
          payment_method_details: { card: { fingerprint: "a" } },
        },
      ],
    });
    mockGetUser.mockResolvedValue({ createdAt: "2026-11-30T10:00:00.000Z" });

    await expect(
      queueNewPayerRiskScore({
        invoiceId: "in_1",
        customerId: "cus_1",
        userId: "user_1",
      }),
    ).resolves.toBe("queued");

    // Declines are read from the day before this charge, excluding it.
    expect(mockListCharges).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "cus_1",
        created: { gte: CHARGE_SECONDS - DAY_MS / 1000, lt: CHARGE_SECONDS },
      }),
    );
    expect(mockTrigger).toHaveBeenCalledWith(
      "new-payer-risk-score",
      {
        convexUrl: "https://convex.example",
        userId: "user_1",
        stripeCustomerId: "cus_1",
        stripeInvoiceId: "in_1",
        payment: {
          paidAt: CHARGE_SECONDS * 1000,
          amountCents: 10_000,
          riskLevel: "elevated",
          wallet: "google_pay",
          declinedCardsBefore: 2,
          declinedCardsCapped: false,
          signedUpAt: Date.parse("2026-11-30T10:00:00.000Z"),
        },
      },
      expect.objectContaining({
        delay: new Date(CHARGE_SECONDS * 1000 + DAY_MS),
        idempotencyKey: "new-payer-risk:in_1",
      }),
    );
  });

  it("marks the declined-card count as a lower bound when the charge cap is reached", async () => {
    mockRetrieveInvoice.mockResolvedValue(paidInvoice(2_000));
    mockRetrieveIntent.mockResolvedValue({
      latest_charge: {
        status: "succeeded",
        created: CHARGE_SECONDS,
        amount: 2_000,
      },
    });
    const autoPagingToArray = jest.fn(async (options: { limit: number }) =>
      Array.from({ length: options.limit }, () => ({
        status: "failed",
        payment_method_details: { card: { fingerprint: "same_card" } },
      })),
    );
    mockListCharges.mockReturnValue({ autoPagingToArray });
    mockGetUser.mockResolvedValue({ createdAt: "2026-11-30T10:00:00.000Z" });

    await queueNewPayerRiskScore({
      invoiceId: "in_capped",
      customerId: "cus_1",
      userId: "user_1",
    });

    expect(autoPagingToArray).toHaveBeenCalledWith({ limit: 1_000 });
    expect(mockTrigger).toHaveBeenCalledWith(
      "new-payer-risk-score",
      expect.objectContaining({
        payment: expect.objectContaining({
          declinedCardsBefore: 1,
          declinedCardsCapped: true,
        }),
      }),
      expect.anything(),
    );
  });

  it("schedules nothing for a paid start that charged nothing", async () => {
    mockRetrieveInvoice.mockResolvedValue(paidInvoice(0));

    await expect(
      queueNewPayerRiskScore({
        invoiceId: "in_trial",
        customerId: "cus_1",
        userId: "user_1",
      }),
    ).resolves.toBe("no_charge");
    expect(mockRetrieveIntent).not.toHaveBeenCalled();
    expect(mockTrigger).not.toHaveBeenCalled();
  });
});
