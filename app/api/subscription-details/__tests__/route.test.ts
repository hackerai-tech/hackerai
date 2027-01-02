import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "@jest/globals";
import { transferableAbortController } from "node:util";
import { webcrypto } from "node:crypto";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";

const mockGetUserIDAndPro = jest.fn();
const mockGetUser = jest.fn();
const mockListOrganizationMemberships = jest.fn();
const mockGetOrganization = jest.fn();
const mockListCustomers = jest.fn();
const mockListPrices = jest.fn();
const mockListSubscriptions = jest.fn();
const mockCreatePreview = jest.fn();
const mockRetrieveInvoice = jest.fn();
const mockPaymentIntent = jest.fn();
const mockUpdateSubscription = jest.fn();
const mockRetrieveSubscription = jest.fn();
const mockReserve = jest.fn();
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({ set: mockReserve }),
}));
const mockPostHogEvent = jest.fn();
const mockPostHogFlush = jest.fn();
const mockHasActiveSuspensionForUser =
  jest.fn<typeof import("@/lib/suspensions").hasActiveSuspensionForUser>();
const mockGetConvexClient =
  jest.fn<typeof import("@/lib/db/convex-client").getConvexClient>();

jest.mock("next/server", () => ({
  after: jest.fn((callback: () => void) => callback()),
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      json: async () => body,
    })),
  },
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    error: jest.fn(),
    event: mockPostHogEvent,
    flush: mockPostHogFlush,
  },
}));

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: mockGetUserIDAndPro,
}));

jest.mock("@/lib/suspensions", () => ({
  hasActiveSuspensionForUser: mockHasActiveSuspensionForUser,
}));

// Only the transport tests below reach these, through the actual suspension helper.
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: mockGetConvexClient,
}));
jest.mock("convex/browser", () =>
  jest.requireActual(
    "../../../../node_modules/convex/dist/cjs/browser/index.js",
  ),
);

jest.mock("../../workos", () => ({
  workos: {
    userManagement: {
      getUser: mockGetUser,
      listOrganizationMemberships: mockListOrganizationMemberships,
    },
    organizations: {
      getOrganization: mockGetOrganization,
    },
  },
}));

jest.mock("../../stripe", () => ({
  stripe: {
    customers: {
      list: mockListCustomers,
    },
    prices: {
      list: mockListPrices,
    },
    subscriptions: {
      list: mockListSubscriptions,
      update: mockUpdateSubscription,
      retrieve: mockRetrieveSubscription,
    },
    invoices: {
      createPreview: mockCreatePreview,
      retrieve: mockRetrieveInvoice,
    },
    paymentIntents: { retrieve: mockPaymentIntent },
    products: {
      retrieve: jest.fn(),
    },
  },
}));

function makeRequest(body: Record<string, unknown> = {}) {
  return {
    url: "https://hackerai.example/api/subscription-details",
    headers: new Headers({
      origin: "https://hackerai.example",
      "content-type": "application/json",
    }),
    json: jest.fn().mockResolvedValue(body),
  } as any;
}

/** An active Pro subscription whose Ultra change previews and confirms. */
function arrangeProToUltraChange() {
  mockListPrices.mockResolvedValueOnce({
    data: [
      {
        id: "price_ultra",
        unit_amount: 10000,
        recurring: { interval: "month", interval_count: 1 },
        currency: "usd",
      },
    ],
  } as never);
  mockListSubscriptions.mockResolvedValueOnce({
    data: [
      {
        id: "sub_123",
        status: "active",
        latest_invoice: { id: "in_previous" },
        metadata: { existing: "metadata" },
        default_payment_method: null,
        items: {
          data: [
            {
              id: "si_123",
              price: {
                id: "price_pro",
                lookup_key: "pro-plus-monthly-plan",
                unit_amount: 2000,
                product: "prod_pro",
                recurring: { interval: "month" },
              },
            },
          ],
        },
        current_period_start: 1_700_000_000,
        current_period_end: 1_702_592_000,
      },
    ],
  } as never);
  mockCreatePreview.mockResolvedValueOnce({
    amount_due: 8000,
    lines: {
      data: [{ amount: 10000 }, { amount: -2000 }],
    },
  } as never);
  mockUpdateSubscription.mockResolvedValueOnce({
    id: "sub_123",
    latest_invoice: "in_success",
    items: { data: [{ price: { id: "price_ultra" } }] },
  } as never);
  mockRetrieveInvoice.mockResolvedValue({
    id: "in_success",
    status: "paid",
  } as never);
}

describe("POST /api/subscription-details", () => {
  it("rejects a sibling-origin plan change before authentication", async () => {
    const request = makeRequest({ plan: "pro-monthly-plan", confirm: true });
    request.headers.set("origin", "https://evil.hackerai.example");
    request.headers.set("content-type", "text/plain");

    const { POST } = await import("../route");
    expect((await POST(request)).status).toBe(403);
    expect(mockGetUserIDAndPro).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockReserve.mockReset().mockResolvedValue("OK" as never);
    mockHasActiveSuspensionForUser.mockResolvedValue(false);

    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user_123",
      subscription: "team",
      organizationId: "org_team",
    } as never);
    mockGetUser.mockResolvedValue({
      id: "user_123",
      email: "billing@example.com",
    } as never);
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          role: { slug: "admin" },
        },
      ],
    } as never);
    mockGetOrganization.mockResolvedValue({
      id: "org_team",
      stripeCustomerId: "cus_team",
    } as never);
    mockListCustomers.mockResolvedValue({
      data: [
        {
          id: "cus_team",
          email: "billing@example.com",
          metadata: { workOSOrganizationId: "org_team" },
        },
      ],
    } as never);
    mockListPrices.mockResolvedValue({
      data: [
        {
          id: "price_team",
          unit_amount: 3000,
        },
      ],
    } as never);
    mockListSubscriptions.mockResolvedValue({ data: [] } as never);
  });

  it.each([28800, 25200])(
    "validates Pro annual price %i before plan preview or changes",
    async (amount) => {
      mockListPrices.mockResolvedValue({
        data: [
          {
            id: "price_pro_yearly",
            lookup_key: "pro-yearly-plan",
            active: true,
            billing_scheme: "per_unit",
            type: "recurring",
            unit_amount: amount,
            currency: "usd",
            recurring: {
              interval: "year",
              interval_count: 1,
              usage_type: "licensed",
            },
          },
        ],
      } as never);
      const { POST } = await import("../route");
      const response = await POST(makeRequest({ plan: "pro-yearly-plan" }));
      expect(response.status).toBe(amount === 28800 ? 200 : 503);
      if (amount === 28800) {
        expect(await response.json()).toMatchObject({ totalDue: 288 });
      } else {
        expect(mockCreatePreview).not.toHaveBeenCalled();
        expect(mockUpdateSubscription).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["pro-plus-monthly-plan", "pro-plus-yearly-plan"])(
    "accepts %s as a target plan",
    async (plan) => {
      const { POST } = await import("../route");

      const response = await POST(makeRequest({ plan }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.totalDue).toBe(30);
      expect(mockListPrices).toHaveBeenCalledWith({
        lookup_keys: [plan],
      });
    },
  );

  it("allows organization owners to manage billing", async () => {
    mockListOrganizationMemberships.mockResolvedValueOnce({
      data: [
        {
          organizationId: "org_team",
          role: { slug: "owner" },
        },
      ],
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeRequest({ plan: "pro-monthly-plan" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.totalDue).toBe(30);
    expect(mockListPrices).toHaveBeenCalledWith({
      lookup_keys: ["pro-monthly-plan"],
    });
  });

  it("scopes membership and billing lookup to the active organization", async () => {
    const { POST } = await import("../route");

    const response = await POST(makeRequest({ plan: "pro-monthly-plan" }));

    expect(response.status).toBe(200);
    expect(mockListOrganizationMemberships).toHaveBeenCalledWith({
      userId: "user_123",
      organizationId: "org_team",
      statuses: ["active"],
    });
    expect(mockGetOrganization).toHaveBeenCalledWith("org_team");
  });

  it("rejects billing changes when there is no active organization", async () => {
    mockGetUserIDAndPro.mockResolvedValueOnce({
      userId: "user_123",
      subscription: "free",
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeRequest({ plan: "pro-monthly-plan" }));
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: "No active organization" });
    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockListCustomers).not.toHaveBeenCalled();
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  it("rejects billing changes without an active membership in the session organization", async () => {
    mockListOrganizationMemberships.mockResolvedValueOnce({
      data: [],
    } as never);

    const { POST } = await import("../route");
    const response = await POST(makeRequest({ plan: "pro-monthly-plan" }));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body).toEqual({ error: "No organization found" });
    expect(mockListOrganizationMemberships).toHaveBeenCalledWith({
      userId: "user_123",
      organizationId: "org_team",
      statuses: ["active"],
    });
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockListCustomers).not.toHaveBeenCalled();
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  it("rejects non-owner, non-admin members from managing billing", async () => {
    mockListOrganizationMemberships.mockResolvedValueOnce({
      data: [
        {
          organizationId: "org_team",
          role: { slug: "member" },
        },
      ],
    } as never);

    const { POST } = await import("../route");

    const response = await POST(makeRequest({ plan: "pro-monthly-plan" }));
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toEqual({
      error: "Only organization admins or owners can manage billing",
    });
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockListPrices).not.toHaveBeenCalled();
  });

  it.each([
    ["below the minimum", 1, "Quantity must be a finite integer of at least 2"],
    ["non-integer", 2.5, "Quantity must be a finite integer of at least 2"],
    ["non-finite", Infinity, "Quantity must be a finite integer of at least 2"],
    ["non-number", "999", "Quantity must be a finite integer of at least 2"],
    ["too large", 1000, "Maximum 999 seats allowed"],
  ])("rejects %s team quantities", async (_name, quantity, error) => {
    const { POST } = await import("../route");

    const response = await POST(
      makeRequest({ plan: "team-monthly-plan", quantity }),
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error });
    expect(mockListSubscriptions).not.toHaveBeenCalled();
    expect(mockCreatePreview).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  it.each(["team-monthly-plan", "team-yearly-plan", "pro-monthly-plan"])(
    "leaves a Team's seats to the seat settings when asked for %s",
    async (plan) => {
      mockListSubscriptions.mockResolvedValueOnce({
        data: [
          {
            id: "sub_team",
            status: "active",
            metadata: {},
            items: {
              data: [
                {
                  id: "si_team",
                  quantity: 5,
                  price: {
                    id: "price_team",
                    lookup_key: "team-monthly-plan",
                    recurring: { interval: "month" },
                  },
                },
              ],
            },
          },
        ],
      } as never);

      const { POST } = await import("../route");
      const response = await POST(
        makeRequest({
          plan,
          confirm: true,
          ...(plan.startsWith("team") && { quantity: 2 }),
        }),
      );

      expect(response.status).toBe(409);
      expect(mockCreatePreview).not.toHaveBeenCalled();
      expect(mockUpdateSubscription).not.toHaveBeenCalled();
    },
  );

  it("defaults omitted team quantity to two seats", async () => {
    const { POST } = await import("../route");

    const response = await POST(makeRequest({ plan: "team-monthly-plan" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.quantity).toBe(2);
    expect(body.nextInvoiceAmount).toBe(60);
    expect(mockListSubscriptions).toHaveBeenCalledWith({
      customer: "cus_team",
      status: "active",
      limit: 1,
    });
  });

  function pendingFixture() {
    const plan = "ultra-monthly-plan";
    const metadata = {
      checkoutAttemptId: "ca_original",
      checkoutType: "subscription_change",
      userId: "user_123",
    };
    const price = {
      id: "price_ultra",
      active: true,
      lookup_key: plan,
      currency: "usd",
      recurring: { interval: "month", interval_count: 1 },
    };
    const invoice = {
      id: "in_pending",
      customer: "cus_team",
      status: "open",
      billing_reason: "subscription_update",
      collection_method: "charge_automatically",
      currency: "usd",
      amount_paid: 0,
      amount_due: 14000,
      amount_remaining: 14000,
      hosted_invoice_url: "https://invoice.stripe.com/i/test",
      parent: { subscription_details: { subscription: "sub_123", metadata } },
      lines: {
        data: [
          {
            amount: 20000,
            quantity: 1,
            parent: {
              subscription_item_details: {
                subscription: "sub_123",
                subscription_item: "si_1",
              },
            },
            pricing: { price_details: { price: price.id } },
          },
        ],
      },
      payments: {
        data: [
          {
            status: "open",
            is_default: true,
            invoice: "in_pending",
            amount_requested: 14000,
            payment: { type: "payment_intent", payment_intent: "pi_1" },
          },
        ],
      },
    };
    const subscription = {
      id: "sub_123",
      customer: "cus_team",
      status: "active",
      collection_method: "charge_automatically",
      items: {
        data: [
          {
            id: "si_1",
            quantity: 1,
            price: {
              id: "price_old",
              lookup_key: "pro-plus-monthly-plan",
              currency: "usd",
            },
          },
        ],
      },
      latest_invoice: invoice,
      pending_update: {
        metadata,
        expires_at: Math.floor(Date.now() / 1000) + 600,
        subscription_items: [{ id: "si_1", quantity: 1, price }],
      },
    };
    const intent = {
      id: "pi_1",
      customer: "cus_team",
      amount: 14000,
      amount_received: 0,
      currency: "usd",
      status: "requires_action",
    };
    mockPaymentIntent.mockResolvedValue(intent as never);
    mockListSubscriptions.mockResolvedValue({ data: [subscription] } as never);
    mockListPrices.mockResolvedValue({ data: [price] } as never);
    const offer = {
      invoiceId: invoice.id,
      plan,
      amountRemaining: 14000,
      expiresAt: subscription.pending_update.expires_at * 1000,
      fromTier: "pro-plus",
      action: "authenticate",
    };
    return { subscription, invoice, intent, offer, plan };
  }

  it("uses the original invoice after interrupted verification, including a repeat confirm", async () => {
    const { subscription, invoice, offer, plan } = pendingFixture();
    const { POST } = await import("../route");
    mockListSubscriptions.mockResolvedValueOnce({
      data: [
        {
          ...subscription,
          pending_update: null,
          latest_invoice: "in_previous",
        },
      ],
    } as never);
    mockCreatePreview.mockResolvedValueOnce({
      amount_due: 14000,
      lines: invoice.lines,
    } as never);
    mockUpdateSubscription.mockResolvedValueOnce({
      ...subscription,
      latest_invoice: invoice.id,
    } as never);
    mockRetrieveInvoice.mockResolvedValueOnce(invoice as never);
    for (const body of [
      { plan, confirm: true },
      { plan },
      { plan, resumeUltra: offer },
      { plan, confirm: true },
    ]) {
      const response = await POST(makeRequest(body));
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.pendingUltraUpgrade).toEqual(offer);
      if (body.confirm || body.resumeUltra) {
        expect(json.requiresPayment).toBe(true);
        expect(json.invoiceUrl).toBe(invoice.hosted_invoice_url);
      } else expect(json.invoiceUrl).toBeUndefined();
    }
    expect(mockReserve).toHaveBeenCalledTimes(1);
    expect(mockUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(mockCreatePreview).toHaveBeenCalledTimes(1);
    expect(mockPostHogEvent).not.toHaveBeenCalledWith(
      "checkout_succeeded",
      expect.anything(),
    );
  });

  it.each([
    "paid",
    "void",
    "expired",
    "replaced",
    "changed amount",
    "renewal",
    "payer",
    "blocked",
    "processing",
    "overlap",
    "ambiguous customer",
    "wrong price",
    "removed",
    "unknown attempt",
    "changed target",
  ])("fails closed without another update for a %s recovery", async (state) => {
    const { subscription, invoice, intent, offer, plan } = pendingFixture();
    switch (state) {
      case "paid":
      case "void":
        invoice.status = state;
        break;
      case "expired":
        subscription.pending_update.expires_at = 1;
        break;
      case "replaced":
        offer.invoiceId = "in_previous";
        break;
      case "changed amount":
        offer.amountRemaining--;
        break;
      case "renewal":
        invoice.billing_reason = "subscription_cycle";
        break;
      case "payer":
        subscription.pending_update.metadata.userId = "other";
        break;
      case "blocked":
        Object.assign(intent, {
          latest_charge: { status: "failed", outcome: { type: "blocked" } },
        });
        break;
      case "processing":
        intent.status = "processing";
        break;
      case "ambiguous customer":
        mockListCustomers.mockResolvedValueOnce({
          data: ["cus_team", "cus_other"].map((id) => ({
            id,
            email: "billing@example.com",
            metadata: { workOSOrganizationId: "org_team" },
          })),
        } as never);
        break;
      case "overlap":
        mockListSubscriptions.mockResolvedValueOnce({
          data: [subscription, subscription],
        } as never);
        break;
      case "wrong price":
        invoice.lines.data[0].pricing.price_details.price = "other";
        break;
      case "removed":
        Object.assign(subscription, { pending_update: null });
        break;
      case "unknown attempt":
        intent.status = "requires_payment_method";
        break;
      case "changed target":
        offer.plan = "ultra-yearly-plan";
        break;
    }
    const { POST } = await import("../route");
    const response = await POST(makeRequest({ plan, resumeUltra: offer }));
    expect(response.status).toBe(409);
    expect(await response.json()).not.toHaveProperty("invoiceUrl");
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    expect(mockCreatePreview).not.toHaveBeenCalled();
  });

  it.each([
    ["payment_intent_authentication_failure", "retry_authentication"],
    ["card_declined", "payment_method"],
  ])(
    "classifies %s from the invoice payment when the card must be resubmitted",
    async (code, action) => {
      const { intent, plan } = pendingFixture();
      Object.assign(intent, {
        status: "requires_payment_method",
        last_payment_error: { code },
      });
      const { POST } = await import("../route");
      expect(await (await POST(makeRequest({ plan }))).json()).toMatchObject({
        pendingUltraUpgrade: { action },
      });
    },
  );

  it("does not mutate the subscription when the reservation is unavailable", async () => {
    const { POST } = await import("../route");
    arrangeProToUltraChange();
    mockReserve.mockRejectedValueOnce(new Error("timeout") as never);
    const response = await POST(
      makeRequest({ plan: "ultra-monthly-plan", confirm: true }),
    );
    expect(response.status).toBe(503);
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
    mockUpdateSubscription.mockReset();
  });

  it("serializes concurrent tabs but permits a fresh confirmation after a failed Stripe request", async () => {
    const { POST } = await import("../route");
    const confirm = (checkoutAttemptId: string) =>
      POST(
        makeRequest({
          plan: "ultra-monthly-plan",
          confirm: true,
          checkoutAttemptId,
        }),
      );
    let heldUntil = 0;
    let now = 0;
    const claims = new Map<string, number>();
    mockReserve.mockImplementation(
      async (
        key: string,
        _token: string,
        options: { nx: boolean; ex: number },
      ) => {
        if (options.nx && now < (claims.get(key) ?? 0)) return null;
        heldUntil = now + options.ex;
        claims.set(key, heldUntil);
        return "OK";
      },
    );
    mockUpdateSubscription.mockRejectedValueOnce({ statusCode: 500 } as never);
    arrangeProToUltraChange();
    arrangeProToUltraChange();
    const attempts = await Promise.all([
      confirm("ca_first"),
      confirm("ca_other"),
    ]);
    expect(attempts.map((x) => x.status).sort()).toEqual([409, 503]);
    expect(mockUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(heldUntil).toBeGreaterThan(0);
    expect(heldUntil).toBeLessThanOrEqual(180);
    now = heldUntil + 1;
    arrangeProToUltraChange();
    const retry = await confirm("ca_first");
    expect((await retry.json()).success).toBe(true);
    const keys = mockUpdateSubscription.mock.calls.map(
      (call) => (call[2] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(new Set(keys).size).toBe(2);
    mockUpdateSubscription.mockReset();
  });

  it.each([true, false])(
    "reconciles payment during confirmation against the applied subscription (applied=%s)",
    async (applied) => {
      const { POST } = await import("../route");
      arrangeProToUltraChange();
      const pending = {
        id: "sub_123",
        latest_invoice: "in_success",
        pending_update: {},
        items: { data: [{ price: { id: "price_pro" } }] },
      };
      mockUpdateSubscription
        .mockReset()
        .mockResolvedValueOnce(pending as never);
      mockRetrieveSubscription.mockResolvedValueOnce(
        (applied
          ? {
              ...pending,
              pending_update: null,
              items: { data: [{ price: { id: "price_ultra" } }] },
            }
          : pending) as never,
      );
      const response = await POST(
        makeRequest({ plan: "ultra-monthly-plan", confirm: true }),
      );
      expect(response.status).toBe(applied ? 200 : 409);
      expect((await response.json()).success === true).toBe(applied);
      expect(mockUpdateSubscription).toHaveBeenCalledTimes(1);
    },
  );

  const currentPeriod = {
    current_period_start: 1_800_000_000,
    current_period_end: 1_802_592_000,
  };
  const stalePeriod = {
    current_period_start: 1_700_000_000,
    current_period_end: 1_702_592_000,
  };

  it.each([
    {
      scenario: "from the item when the subscription has none",
      itemPeriod: currentPeriod,
      subscriptionFields: {},
      interval: "month",
      nextInvoiceDate: 1_802_592_000,
    },
    {
      scenario: "from the item over a different subscription period",
      itemPeriod: currentPeriod,
      subscriptionFields: stalePeriod,
      interval: "month",
      nextInvoiceDate: 1_802_592_000,
    },
    {
      scenario: "from the subscription when the item has none",
      itemPeriod: {},
      subscriptionFields: currentPeriod,
      interval: "month",
      nextInvoiceDate: 1_802_592_000,
    },
    {
      scenario: "without a next invoice date when annual restarts the cycle",
      itemPeriod: currentPeriod,
      subscriptionFields: {},
      interval: "year",
      nextInvoiceDate: null,
    },
    {
      scenario: "without a next invoice date when it cancels at period end",
      itemPeriod: currentPeriod,
      subscriptionFields: { cancel_at_period_end: true },
      interval: "month",
      nextInvoiceDate: null,
    },
    {
      scenario: "without a next invoice date when it has a cancellation date",
      itemPeriod: currentPeriod,
      subscriptionFields: { cancel_at: 1_802_592_000 },
      interval: "month",
      nextInvoiceDate: null,
    },
  ])(
    "returns the current period $scenario",
    async ({ itemPeriod, subscriptionFields, interval, nextInvoiceDate }) => {
      mockListPrices.mockResolvedValueOnce({
        data: [
          {
            id: "price_target",
            unit_amount: 6000,
            recurring: { interval, interval_count: 1 },
            currency: "usd",
          },
        ],
      } as never);
      mockListSubscriptions.mockResolvedValueOnce({
        data: [
          {
            id: "sub_123",
            status: "active",
            metadata: {},
            default_payment_method: null,
            items: {
              data: [
                {
                  id: "si_123",
                  price: {
                    id: "price_pro",
                    lookup_key: "pro-monthly-plan",
                    recurring: { interval: "month", interval_count: 1 },
                  },
                  ...itemPeriod,
                },
              ],
            },
            ...subscriptionFields,
          },
        ],
      } as never);
      mockCreatePreview.mockResolvedValueOnce({
        amount_due: 1750,
        lines: { data: [{ amount: 3000 }, { amount: -1250 }] },
      } as never);

      const { POST } = await import("../route");
      const response = await POST(
        makeRequest({ plan: `pro-plus-${interval}ly-plan` }),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        currentPeriodStart: 1_800_000_000,
        currentPeriodEnd: 1_802_592_000,
        nextInvoiceDate,
        nextInvoiceAmount: 60,
      });
    },
  );

  it.each([
    [false, { cancel_at_period_end: true }, "invoice_upcoming_none", 409],
    [true, { cancel_at: 1_802_592_000 }, "invoice_upcoming_none", 409],
    [true, {}, "invoice_upcoming_none", 503],
    [true, { cancel_at_period_end: true }, "api_error", 503],
  ] as const)(
    "fails closed on invoice preview errors (confirm=%s, subscription=%j, code=%s) with HTTP %i",
    async (confirm, cancellation, code, status) => {
      mockListSubscriptions.mockResolvedValueOnce({
        data: [
          {
            id: "sub_active",
            status: "active",
            items: {
              data: [
                { id: "si_active", price: { lookup_key: "pro-monthly-plan" } },
              ],
            },
            ...cancellation,
          },
        ],
      } as never);
      mockCreatePreview.mockRejectedValueOnce({ code } as never);

      const { POST } = await import("../route");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const response = await POST(
          makeRequest({ plan: "pro-plus-monthly-plan", confirm }),
        );
        expect(warn.mock.calls).toEqual(
          status === 409
            ? [["billing_preview_no_invoice_with_scheduled_cancellation"]]
            : [],
        );

        expect(mockCreatePreview).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(status);
        expect((await response.json()).error).toContain(
          status === 409
            ? "Refresh your billing details"
            : "Unable to calculate the charge",
        );
        expect(mockUpdateSubscription).not.toHaveBeenCalled();
        expect(mockReserve).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("persists subscription-change attribution in metadata and analytics", async () => {
    arrangeProToUltraChange();

    const { POST } = await import("../route");

    const response = await POST(
      makeRequest({
        plan: "ultra-monthly-plan",
        confirm: true,
        checkoutAttemptId: "ca_paid_limit_123",
        source: "limit_pressure",
        surface: "pricing_dialog",
        reason: "monthly_exhausted",
        limitType: "monthly",
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      "sub_123",
      expect.objectContaining({
        metadata: expect.objectContaining({
          existing: "metadata",
          checkoutAttemptId: "ca_paid_limit_123",
          checkoutSource: "limit_pressure",
          checkoutSurface: "pricing_dialog",
          checkoutReason: "monthly_exhausted",
          checkoutLimitType: "monthly",
          checkoutType: "subscription_change",
        }),
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^ultra:sub_123:in_previous:ca_/),
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "checkout_started",
      expect.objectContaining({
        from_tier: "pro-plus",
        eventUuid: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        checkout_attempt_id: "ca_paid_limit_123",
        checkout_type: "subscription_change",
        source: "limit_pressure",
        surface: "pricing_dialog",
        reason: "monthly_exhausted",
        limit_type: "monthly",
        $insert_id: "checkout_started:ca_paid_limit_123",
      }),
    );
    expect(mockPostHogEvent).toHaveBeenCalledWith(
      "checkout_succeeded",
      expect.objectContaining({
        checkout_attempt_id: "ca_paid_limit_123",
        checkout_type: "subscription_change",
        source: "limit_pressure",
        surface: "pricing_dialog",
        reason: "monthly_exhausted",
        limit_type: "monthly",
      }),
    );
  });

  describe("suspension read transport recovery", () => {
    const deployment = "https://fixture.convex.cloud";
    const secret = "synthetic-suspension-read-credential";
    const restoreGlobals: (() => void)[] = [];
    const originalFetch = globalThis.fetch;
    let actualHasActiveSuspension: typeof import("@/lib/suspensions").hasActiveSuspensionForUser;
    let createServiceConvexClient: typeof import("@/lib/db/service-client").createServiceConvexClient;
    let consoleSpies: { mockRestore(): void }[] = [];

    const connectionReset = (): never => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read reset"), { code: "ECONNRESET" }),
      });
    };
    const convexResult = (value: unknown) => () =>
      new Response(JSON.stringify({ status: "success", value, logLines: [] }));
    const convexRejection = () =>
      new Response(
        JSON.stringify({
          status: "error",
          errorMessage: "Access denied",
          logLines: [],
        }),
      );

    /** Serve each suspension read in order through the actual service client. */
    function serveSuspensionReads(outcomes: (() => Response)[]) {
      const reads: { path: string; userId: unknown }[] = [];
      globalThis.fetch = jest.fn<typeof fetch>(async (_input, init) => {
        const { path, args } = JSON.parse(String(init?.body));
        reads.push({ path, userId: args[0].userId });
        const outcome = outcomes[reads.length - 1];
        if (!outcome) throw new Error("Unexpected extra suspension read");
        return outcome();
      });
      return reads;
    }

    function makeAbortableRequest(
      body: Record<string, unknown>,
      signal = new AbortController().signal,
    ) {
      return Object.assign(makeRequest(body), { signal });
    }

    beforeAll(async () => {
      // Loaded after jest.mock registration so the client uses the native SDK.
      ({ createServiceConvexClient } = await import("@/lib/db/service-client"));
      // Native SDK primitives, as in the service-query-recovery suite.
      const nativeAbort = transferableAbortController();
      const { Response: FetchResponse } = jest.requireActual<{
        Response: typeof Response;
      }>("next/dist/compiled/@edge-runtime/primitives/fetch");
      for (const [name, value] of Object.entries({
        Response: FetchResponse,
        AbortController: nativeAbort.constructor,
        AbortSignal: nativeAbort.signal.constructor,
        crypto: webcrypto,
      })) {
        const original = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { value, configurable: true });
        restoreGlobals.push(() => {
          if (original) Object.defineProperty(globalThis, name, original);
          else delete (globalThis as Record<string, unknown>)[name];
        });
      }
      // The helper reads its service key at load; never leak the fixture key.
      const priorKey = process.env.CONVEX_SERVICE_ROLE_KEY;
      try {
        process.env.CONVEX_SERVICE_ROLE_KEY = secret;
        actualHasActiveSuspension =
          jest.requireActual<typeof import("@/lib/suspensions")>(
            "@/lib/suspensions",
          ).hasActiveSuspensionForUser;
      } finally {
        if (priorKey === undefined) delete process.env.CONVEX_SERVICE_ROLE_KEY;
        else process.env.CONVEX_SERVICE_ROLE_KEY = priorKey;
      }
    });

    afterAll(() => {
      for (const restore of restoreGlobals.reverse()) restore();
    });

    beforeEach(() => {
      consoleSpies = (["error", "warn", "info"] as const).map((level) =>
        jest.spyOn(console, level).mockImplementation(() => {}),
      );
      mockHasActiveSuspensionForUser.mockImplementation(
        actualHasActiveSuspension,
      );
      mockGetConvexClient.mockImplementation((signal) =>
        createServiceConvexClient(deployment, signal && { signal }),
      );
      arrangeProToUltraChange();
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      for (const spy of consoleSpies) spy.mockRestore();
      // Unconsumed one-time Stripe fixtures must not reach later tests.
      for (const mock of [
        mockListPrices,
        mockListSubscriptions,
        mockCreatePreview,
        mockUpdateSubscription,
      ])
        mock.mockReset();
    });

    it.each([false, true])(
      "recovers one reset suspension read and runs the confirm=%s handler once",
      async (confirm) => {
        const reads = serveSuspensionReads([
          connectionReset,
          convexResult(null),
        ]);
        const request = makeAbortableRequest({
          plan: "ultra-monthly-plan",
          confirm,
        });

        const { POST } = await import("../route");
        const response = await POST(request);

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject(
          confirm
            ? { success: true, subscriptionId: "sub_123" }
            : { totalDue: 80, proratedCredit: 20 },
        );
        expect(reads).toEqual([
          { path: "userSuspensions:getActiveByUser", userId: "user_123" },
          { path: "userSuspensions:getActiveByUser", userId: "user_123" },
        ]);
        expect(request.json).toHaveBeenCalledTimes(1);
        expect(mockGetUserIDAndPro).toHaveBeenCalledTimes(1);
        expect(mockCreatePreview).toHaveBeenCalledTimes(1);
        expect(mockUpdateSubscription).toHaveBeenCalledTimes(confirm ? 1 : 0);
      },
    );

    it("keeps an active suspension blocking the change after a recovered read", async () => {
      const reads = serveSuspensionReads([
        connectionReset,
        convexResult({
          status: "active",
          category: "policy",
          source: "manual",
          source_id: "fixture",
        }),
      ]);
      const request = makeAbortableRequest({
        plan: "ultra-monthly-plan",
        confirm: true,
      });

      const { POST } = await import("../route");
      const response = await POST(request);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: BILLING_ERRORS.accountSuspended,
      });
      expect(reads).toHaveLength(2);
      expect(mockGetUserIDAndPro).toHaveBeenCalledTimes(1);
      expect(mockGetUser).not.toHaveBeenCalled();
      expect(mockListCustomers).not.toHaveBeenCalled();
      expect(mockUpdateSubscription).not.toHaveBeenCalled();
    });

    it.each([
      {
        failure: "a second reset exhausts the read",
        outcomes: () => [connectionReset, connectionReset],
        reads: 2,
      },
      {
        failure: "Convex rejects the recovered read",
        outcomes: () => [connectionReset, convexRejection],
        reads: 2,
      },
      {
        failure: "the request is aborted during the failed read",
        outcomes: (stop: AbortController) => [
          () => {
            stop.abort();
            return connectionReset();
          },
        ],
        reads: 1,
      },
    ])(
      "fails closed before billing when $failure",
      async ({ outcomes, reads: expectedReads }) => {
        const stop = new AbortController();
        const reads = serveSuspensionReads(outcomes(stop));
        const request = makeAbortableRequest(
          { plan: "ultra-monthly-plan", confirm: true },
          stop.signal,
        );

        const { POST } = await import("../route");
        const response = await POST(request);

        expect(response.status).toBe(500);
        expect(reads).toHaveLength(expectedReads);
        expect(request.json).toHaveBeenCalledTimes(1);
        expect(mockGetUserIDAndPro).toHaveBeenCalledTimes(1);
        expect(mockGetUser).not.toHaveBeenCalled();
        expect(mockUpdateSubscription).not.toHaveBeenCalled();
      },
    );
  });
});
