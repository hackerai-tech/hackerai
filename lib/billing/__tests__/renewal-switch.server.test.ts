import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockFlagState = jest.fn<() => Promise<string>>();
const mockEvaluate = jest.fn<() => Promise<unknown>>();
const mockSuspended = jest.fn<() => Promise<boolean>>();
const mockRetrieveCustomer = jest.fn<() => Promise<unknown>>();
const mockResuming = jest.fn<() => Promise<boolean>>();
const mockAtRisk = jest.fn<() => Promise<boolean>>();

jest.mock("@/app/api/stripe", () => ({
  stripe: { customers: { retrieve: mockRetrieveCustomer } },
}));
jest.mock("@/lib/billing/retention-offers.server", () => ({
  getRetentionOfferFlagState: mockFlagState,
}));
jest.mock("@/lib/billing/retention-offer-evaluation", () => ({
  evaluateRetentionOffersForUser: mockEvaluate,
}));
jest.mock("@/lib/suspensions", () => ({
  hasActiveSuspensionForUser: mockSuspended,
}));
jest.mock("@/lib/billing/pause-resume-purchase", () => ({
  hasConflictingResume: mockResuming,
}));
jest.mock("@/lib/billing/canceled-renewal-invoice", () => ({
  hasRecentCanceledRenewalAtRisk: mockAtRisk,
}));

const { evaluateRenewalSwitch } =
  require("../renewal-switch.server") as typeof import("../renewal-switch.server");

const evaluation = (overrides: Record<string, unknown> = {}) => ({
  subscription: { tier: "ultra" },
  downgrade: { eligible: true, timing: "now" },
  downgradeTarget: {
    priceId: "price_pp",
    lookupKey: "pro-plus-monthly-plan",
    unitAmountDollars: 60,
    currency: "usd",
  },
  ...overrides,
});
const evaluate = () =>
  evaluateRenewalSwitch({ userId: "user_1", stripeCustomerId: "cus_1" });

describe("evaluateRenewalSwitch", () => {
  beforeEach(() => {
    mockFlagState.mockResolvedValue("enabled");
    mockEvaluate.mockReset().mockResolvedValue(evaluation());
    mockSuspended.mockResolvedValue(false);
    mockRetrieveCustomer.mockResolvedValue({ id: "cus_1", metadata: {} });
    mockResuming.mockResolvedValue(false);
    mockAtRisk.mockResolvedValue(false);
  });

  it("offers Pro+ at its live price for a failed Ultra renewal", async () => {
    await expect(evaluate()).resolves.toMatchObject({
      eligible: true,
      offer: {
        targetPlan: "pro-plus-monthly-plan",
        targetAmountDollars: 60,
        currency: "usd",
      },
    });
  });

  it.each(["disabled", "unavailable"])(
    "makes no billing lookups while the flag is %s",
    async (state) => {
      mockFlagState.mockResolvedValue(state);
      await expect(evaluate()).resolves.toEqual({
        eligible: false,
        reason: `flag_${state}`,
      });
      expect(mockEvaluate).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "a healthy Ultra plan",
      { downgrade: { eligible: true, timing: "period_end" } },
    ],
    ["a failed Pro+ renewal", { subscription: { tier: "pro-plus" } }],
    ["a target without a live price", { downgradeTarget: undefined }],
  ])("does not offer the switch for %s", async (_label, overrides) => {
    mockEvaluate.mockResolvedValue(evaluation(overrides));
    await expect(evaluate()).resolves.toMatchObject({ eligible: false });
  });

  it("passes on why the renewal cannot be switched", async () => {
    mockEvaluate.mockResolvedValue(
      evaluation({
        downgrade: { eligible: false, reason: "unpaid_renewal_unresolved" },
      }),
    );
    await expect(evaluate()).resolves.toEqual({
      eligible: false,
      reason: "unpaid_renewal_unresolved",
    });
  });

  // Accepting cancels Ultra first, so checkout must not refuse them afterwards.
  it.each([
    ["account_suspended", () => mockSuspended.mockResolvedValue(true)],
    [
      "customer_blocked",
      () =>
        mockRetrieveCustomer.mockResolvedValue({
          metadata: { blocked: "true" },
        }),
    ],
    [
      "customer_blocked",
      () => mockRetrieveCustomer.mockResolvedValue({ deleted: true }),
    ],
    ["resume_in_progress", () => mockResuming.mockResolvedValue(true)],
    ["previous_renewal_needs_review", () => mockAtRisk.mockResolvedValue(true)],
  ])(
    "withholds the switch when checkout would refuse: %s",
    async (reason, arrange) => {
      arrange();
      await expect(evaluate()).resolves.toEqual({ eligible: false, reason });
    },
  );
});
