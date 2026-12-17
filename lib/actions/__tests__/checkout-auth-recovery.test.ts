/**
 * @jest-environment node
 */
import {
  beforeAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mockGetBillingStatusContext = jest.fn<() => Promise<unknown>>();
const mockGetVariant = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockHasActiveSuspension = jest.fn<(userId: string) => Promise<boolean>>();
const mockCanceledRenewalAtRisk = jest.fn<() => Promise<boolean>>();
const mockHasConflictingResume = jest.fn<() => Promise<boolean>>();
let mockStripe: unknown;

jest.mock("@/app/api/stripe", () => ({
  get stripe() {
    return mockStripe;
  },
}));
jest.mock("@/lib/actions/billing-context", () => ({
  getBillingStatusContext: () => mockGetBillingStatusContext(),
}));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogFeatureFlagVariantForUser: (...args: unknown[]) =>
    mockGetVariant(...args),
}));
jest.mock("@/lib/suspensions", () => ({
  hasActiveSuspensionForUser: (userId: string) =>
    mockHasActiveSuspension(userId),
}));
jest.mock("@/lib/billing/canceled-renewal-invoice", () => ({
  hasRecentCanceledRenewalAtRisk: () => mockCanceledRenewalAtRisk(),
}));
jest.mock("@/lib/billing/pause-resume-purchase", () => ({
  hasConflictingResume: () => mockHasConflictingResume(),
}));

// Imported after the module mocks are registered.
let retry: typeof import("../../billing/checkout-auth-retry");
let actions: typeof import("../checkout-auth-recovery");
beforeAll(async () => {
  retry = await import("../../billing/checkout-auth-retry");
  actions = await import("../checkout-auth-recovery");
});
const getCheckoutAuthRecovery = () => actions.getCheckoutAuthRecovery();
const continueCheckoutAuthRecovery = (attempt: string, userId = "user_1") =>
  retry.verifyCheckoutAuthRetry({
    attempt,
    userId,
    organizationId: "org_1",
    customerId: "cus_1",
    plan: "pro-plus-monthly-plan",
    priceId: "price_plus",
  });

const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_failed";

type State = {
  session: Record<string, any>;
  intent: Record<string, any>;
  linkedSessionId: string;
};

function baseState(): State {
  const created = Math.floor(Date.now() / 1000) - 600;
  return {
    session: {
      id: "cs_failed",
      mode: "subscription",
      status: "open",
      payment_status: "unpaid",
      customer: "cus_1",
      livemode: false,
      created,
      expires_at: created + 86400,
      url: CHECKOUT_URL,
      currency: "usd",
      amount_subtotal: 6000,
      amount_total: 6000,
      success_url: "https://app.example/c/chat_1?refresh=entitlements",
      cancel_url: "https://app.example/c/chat_1#pricing",
      metadata: {
        userId: "user_1",
        workOSOrganizationId: "org_1",
        requestedPlan: "pro-plus-monthly-plan",
        checkoutType: "new_subscription",
      },
      line_items: {
        has_more: false,
        data: [
          {
            quantity: 1,
            currency: "usd",
            amount_subtotal: 6000,
            amount_total: 6000,
            price: { id: "price_plus" },
          },
        ],
      },
    },
    intent: {
      id: "pi_1",
      customer: "cus_1",
      livemode: false,
      created: created + 60,
      status: "requires_payment_method",
      currency: "usd",
      amount: 6000,
      amount_received: 0,
      last_payment_error: { code: "payment_intent_authentication_failure" },
      latest_charge: null,
    },
    linkedSessionId: "cs_failed",
  };
}

let state: State;
const sessionsList = jest.fn(async (params: Record<string, unknown>) =>
  params.status === "open" && state.session.status !== "open"
    ? { data: [], has_more: false }
    : params.payment_intent
      ? { data: [{ id: state.linkedSessionId }], has_more: false }
      : { data: [state.session], has_more: false },
);

function installStripe() {
  mockStripe = {
    checkout: { sessions: { list: sessionsList } },
    paymentIntents: {
      list: async () => ({ data: [state.intent], has_more: false }),
    },
    customers: {
      retrieve: async () => ({
        id: "cus_1",
        livemode: false,
        metadata: { workOSOrganizationId: "org_1" },
      }),
    },
    subscriptions: { list: async () => ({ data: [], has_more: false }) },
    prices: {
      list: async () => ({
        has_more: false,
        data: [
          {
            id: "price_plus",
            active: true,
            livemode: false,
            lookup_key: "pro-plus-monthly-plan",
            currency: "usd",
            unit_amount: 6000,
            billing_scheme: "per_unit",
            type: "recurring",
            recurring: {
              interval: "month",
              interval_count: 1,
              usage_type: "licensed",
            },
          },
        ],
      }),
    },
  };
}

const ORIGINAL_ENV = { ...process.env };

async function readAttempt(): Promise<string> {
  const view = await getCheckoutAuthRecovery();
  if (!view) throw new Error("expected an eligible recovery");
  return view.attempt;
}

describe("checkout authentication recovery actions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...ORIGINAL_ENV,
      NEXT_PUBLIC_BASE_URL: "https://app.example",
    };
    delete process.env.VERCEL_ENV;
    state = baseState();
    installStripe();
    mockGetBillingStatusContext.mockResolvedValue({
      organizationId: "org_1",
      user: { id: "user_1" },
      stripeCustomerId: "cus_1",
    });
    mockGetVariant.mockResolvedValue("test");
    mockHasActiveSuspension.mockResolvedValue(false);
    mockCanceledRenewalAtRisk.mockResolvedValue(false);
    mockHasConflictingResume.mockResolvedValue(false);
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it("reads the payer's recovery without exposing Stripe identifiers or URLs", async () => {
    const view = await getCheckoutAuthRecovery();

    expect(view).toEqual({
      variant: "test",
      plan: "pro-plus-monthly-plan",
      amountCents: 6000,
      attempt: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      status: "open",
    });
    expect(JSON.stringify(view)).not.toMatch(
      /cs_|cus_|pi_|price_|org_|user_|stripe\.com|app\.example/,
    );
    expect(mockGetVariant).toHaveBeenCalledWith(
      "checkout-auth-recovery",
      "user_1",
      { sendFeatureFlagEvents: false },
    );
    // The attempt is stable for unchanged Stripe state.
    await expect(readAttempt()).resolves.toBe(view?.attempt);
  });

  it("continues to the open hosted Checkout URL for the same attempt in the test arm", async () => {
    const attempt = await readAttempt();
    await expect(continueCheckoutAuthRecovery(attempt)).resolves.toMatchObject({
      url: CHECKOUT_URL,
    });
  });

  it("assigns control without offering a redirect", async () => {
    mockGetVariant.mockResolvedValue("control");
    const view = await getCheckoutAuthRecovery();
    expect(view?.variant).toBe("control");
    await expect(
      continueCheckoutAuthRecovery(view!.attempt),
    ).resolves.toBeNull();
  });

  it.each([
    ["the flag is off", false],
    ["the flag is unavailable", undefined],
    ["an unknown variant is served", "holdout"],
  ])("does no Stripe work when %s", async (_case, variant) => {
    mockGetVariant.mockResolvedValue(variant);
    await expect(getCheckoutAuthRecovery()).resolves.toBeNull();
    expect(sessionsList).not.toHaveBeenCalled();
  });

  it("returns null for a user without billing context", async () => {
    mockGetBillingStatusContext.mockResolvedValue(null);
    await expect(getCheckoutAuthRecovery()).resolves.toBeNull();
    expect(mockGetVariant).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    [
      "billing context is rejected",
      () =>
        mockGetBillingStatusContext.mockRejectedValue(
          new Error("Only admins or owners can manage billing"),
        ),
    ],
    [
      "the account is suspended",
      () => mockHasActiveSuspension.mockResolvedValue(true),
    ],
    [
      "a canceled renewal payment is unresolved",
      () => mockCanceledRenewalAtRisk.mockResolvedValue(true),
    ],
    [
      "a pause resume conflicts",
      () => mockHasConflictingResume.mockResolvedValue(true),
    ],
    [
      "a guardrail read fails",
      () =>
        mockHasConflictingResume.mockRejectedValue(
          new Error("Convex unavailable"),
        ),
    ],
    [
      "Stripe is unavailable",
      () => sessionsList.mockRejectedValueOnce(new Error("Stripe unavailable")),
    ],
    [
      "the session belongs to another user",
      () => (state.session.metadata.userId = "user_2"),
    ],
    [
      "the session belongs to another organization",
      () => (state.session.metadata.workOSOrganizationId = "org_2"),
    ],
    [
      "the success URL uses another origin",
      () =>
        (state.session.success_url =
          "https://evil.example/?refresh=entitlements"),
    ],
    [
      "the cancel URL uses an untrusted path",
      () => (state.session.cancel_url = "https://app.example/settings#pricing"),
    ],
  ])("hides the recovery when %s", async (_case, arrange) => {
    arrange();
    await expect(getCheckoutAuthRecovery()).resolves.toBeNull();
  });

  it("trusts only the deployment's own origin on Vercel Preview", async () => {
    Object.assign(process.env, {
      VERCEL_ENV: "preview",
      VERCEL: "1",
      VERCEL_BRANCH_URL: "branch.example",
    });
    await expect(getCheckoutAuthRecovery()).resolves.toBeNull();

    state.session.success_url = "https://branch.example/?refresh=entitlements";
    state.session.cancel_url = "https://branch.example/#pricing";
    await expect(getCheckoutAuthRecovery()).resolves.toMatchObject({
      status: "open",
    });
  });

  it.each<[string, () => void]>([
    [
      "the user started a newer session",
      () => {
        state.session = {
          ...state.session,
          id: "cs_newer",
          url: "https://checkout.stripe.com/c/pay/cs_newer",
        };
        state.linkedSessionId = "cs_newer";
      },
    ],
    [
      "the Price moved for the same session",
      () => (state.session.line_items.data[0].price.id = "price_moved"),
    ],
    [
      "the payment is now processing",
      () => (state.intent.status = "processing"),
    ],
    [
      "authentication is now pending again",
      () => (state.intent.status = "requires_action"),
    ],
    [
      "the session was paid",
      () =>
        Object.assign(state.session, {
          status: "complete",
          payment_status: "paid",
        }),
    ],
    [
      "the user moved to the control arm",
      () => mockGetVariant.mockResolvedValue("control"),
    ],
    [
      "the session URL is not hosted Stripe Checkout",
      () =>
        (state.session.url =
          "https://checkout.stripe.com.evil.example/c/pay/cs_failed"),
    ],
    [
      "the session URL is not HTTPS",
      () => (state.session.url = "http://checkout.stripe.com/c/pay/cs_failed"),
    ],
  ])("does not redirect after %s", async (_case, change) => {
    const attempt = await readAttempt();
    change();
    await expect(continueCheckoutAuthRecovery(attempt)).resolves.toBeNull();
  });

  it("rejects attempts it did not issue without reading Stripe", async () => {
    await expect(continueCheckoutAuthRecovery("cs_failed")).resolves.toBeNull();
    await expect(
      continueCheckoutAuthRecovery(CHECKOUT_URL),
    ).resolves.toBeNull();
    await expect(
      continueCheckoutAuthRecovery(123 as unknown as string),
    ).resolves.toBeNull();
    expect(sessionsList).not.toHaveBeenCalled();

    await expect(
      continueCheckoutAuthRecovery("A".repeat(43)),
    ).resolves.toBeNull();
  });

  it("requires a fresh decision before an open retry can become a replacement", async () => {
    const openAttempt = await readAttempt();
    Object.assign(state.session, {
      status: "expired",
      url: null,
      expires_at: Math.floor(Date.now() / 1000) - 30,
    });
    const expiredAttempt = await readAttempt();
    await expect(continueCheckoutAuthRecovery(openAttempt)).resolves.toBeNull();
    await expect(
      continueCheckoutAuthRecovery(expiredAttempt),
    ).resolves.toMatchObject({ status: "expired" });
  });

  it("binds the attempt to the authenticated payer", async () => {
    const attempt = await readAttempt();
    mockGetBillingStatusContext.mockResolvedValue({
      organizationId: "org_1",
      user: { id: "user_2" },
      stripeCustomerId: "cus_1",
    });
    state.session.metadata.userId = "user_2";
    await expect(
      continueCheckoutAuthRecovery(attempt, "user_2"),
    ).resolves.toBeNull();
    await expect(
      continueCheckoutAuthRecovery(await readAttempt(), "user_2"),
    ).resolves.toMatchObject({ status: "open" });
  });
});
