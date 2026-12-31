import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  beforeEach,
  afterAll,
} from "@jest/globals";
import { GRANDFATHERED_PRO_MONTHLY_PRICE_ID } from "../../lib/pricing/pro-monthly";
import { GRANDFATHERED_PRO_YEARLY_PRICE_ID } from "../../lib/pricing/pro-yearly";
import {
  HACKERAI_PRO_20_MONTHLY_PRICE_ID,
  PENTESTGPT_PRO_20_MONTHLY_PRICE_ID,
} from "../../lib/billing/included-usage";
import { extraUsagePointsToDollars } from "../lib/extraUsagePricing";

jest.mock("../lib/serviceFunctions", () => ({
  action: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => ({
  v: {
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    union: jest.fn(() => "union"),
    null: jest.fn(() => "null"),
    boolean: jest.fn(() => "boolean"),
    literal: jest.fn(() => "literal"),
  },
}));
jest.mock("../lib/logger", () => ({
  convexLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const mockListOrganizationMemberships = jest.fn();
const mockGetOrganization = jest.fn();
jest.mock("@workos-inc/node", () => ({
  WorkOS: jest.fn().mockImplementation(() => ({
    userManagement: {
      listOrganizationMemberships: mockListOrganizationMemberships,
    },
    organizations: {
      getOrganization: mockGetOrganization,
    },
  })),
}));

const mockCheckoutSessionCreate = jest.fn();
const mockBillingPortalSessionCreate = jest.fn();
const mockCustomerRetrieve = jest.fn();
const mockSubscriptionsList = jest.fn();
const mockPaymentMethodRetrieve = jest.fn();
const mockInvoicesCreate = jest.fn();
const mockInvoicesRetrieve = jest.fn();
const mockInvoiceItemsCreate = jest.fn();
const mockInvoicesFinalize = jest.fn();
const mockInvoicesPay = jest.fn();
const mockInvoicesVoid = jest.fn();
const mockInvoicesDelete = jest.fn();
jest.mock("stripe", () => {
  const Stripe = jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: mockCheckoutSessionCreate,
      },
    },
    billingPortal: {
      sessions: {
        create: mockBillingPortalSessionCreate,
      },
    },
    customers: {
      retrieve: mockCustomerRetrieve,
    },
    subscriptions: {
      list: mockSubscriptionsList,
    },
    paymentMethods: {
      retrieve: mockPaymentMethodRetrieve,
    },
    invoices: {
      create: mockInvoicesCreate,
      retrieve: mockInvoicesRetrieve,
      finalizeInvoice: mockInvoicesFinalize,
      pay: mockInvoicesPay,
      voidInvoice: mockInvoicesVoid,
      del: mockInvoicesDelete,
    },
    invoiceItems: {
      create: mockInvoiceItemsCreate,
    },
  }));
  (Stripe as any).errors = {
    StripeError: class StripeError extends Error {},
  };
  return { __esModule: true, default: Stripe };
});

const ORIGINAL_STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const ORIGINAL_WORKOS_API_KEY = process.env.WORKOS_API_KEY;
const ORIGINAL_SERVICE_KEY = process.env.CONVEX_SERVICE_ROLE_KEY;
const SERVICE_KEY = "test-service-key";

beforeAll(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.WORKOS_API_KEY = "workos_test";
  process.env.CONVEX_SERVICE_ROLE_KEY = SERVICE_KEY;
});

afterAll(() => {
  if (ORIGINAL_STRIPE_SECRET_KEY === undefined) {
    delete process.env.STRIPE_SECRET_KEY;
  } else {
    process.env.STRIPE_SECRET_KEY = ORIGINAL_STRIPE_SECRET_KEY;
  }
  if (ORIGINAL_WORKOS_API_KEY === undefined) {
    delete process.env.WORKOS_API_KEY;
  } else {
    process.env.WORKOS_API_KEY = ORIGINAL_WORKOS_API_KEY;
  }
  if (ORIGINAL_SERVICE_KEY === undefined) {
    delete process.env.CONVEX_SERVICE_ROLE_KEY;
  } else {
    process.env.CONVEX_SERVICE_ROLE_KEY = ORIGINAL_SERVICE_KEY;
  }
});

function makeCtx(
  userId = "user_member",
  organizationId?: string,
  entitlements?: string[],
) {
  return {
    auth: {
      getUserIdentity: jest.fn(async () => ({
        subject: userId,
        org_id: organizationId,
        entitlements,
      })),
    },
    runQuery: jest.fn(async () => null),
    // Bundle checkouts reserve monthly allowance first; the cap itself is
    // covered against real mutation handlers in extraUsageBundles.test.ts.
    runMutation: jest.fn(async (_reference: unknown, args: any) =>
      args && "checkoutAttemptId" in args && "stripeCustomerId" in args
        ? {
            status: "reserved",
            reused: false,
            mayCreate: true,
            createAttempts: 1,
            reservationId: "reservation_fixture",
            periodMonth: "2026-11",
            policyVersion: "bundle-cap-v1",
            checkoutAttemptId: args.checkoutAttemptId,
            createdAt: 0,
            stripeCustomerId: args.stripeCustomerId,
            applicationOrigin: args.applicationOrigin,
            returnPath: args.returnPath,
            cap: { policyVersion: "bundle-cap-v1" },
          }
        : args && "reservationId" in args
          ? true
          : null,
    ),
  };
}

async function callCreatePurchaseSession(
  ctx: any,
  overrides: Record<string, unknown> = {},
) {
  const { createPurchaseSession } = await import("../extraUsageActions");
  return (createPurchaseSession as any).handler(ctx, {
    amountDollars: 15,
    baseUrl: "https://hackerai.co/settings",
    ...overrides,
  });
}

async function callCreateBillingPortalSession(ctx: any) {
  const { createBillingPortalSession } = await import("../extraUsageActions");
  return (createBillingPortalSession as any).handler(ctx, {
    flow: "payment_method",
    baseUrl: "https://hackerai.example/settings",
  });
}

async function callDeductWithAutoReload(
  ctx: any,
  args: {
    userId: string;
    amountPoints: number;
    usageSettlementId?: string;
    settlementOperationId?: string;
  },
) {
  const { deductWithAutoReload } = await import("../extraUsageActions");
  return (deductWithAutoReload as any).handler(ctx, {
    serviceKey: SERVICE_KEY,
    ...args,
  });
}

it("redacts credentials in balance lookup diagnostics without changing the failure", async () => {
  const { convexLogger } = await import("../lib/logger");
  const failure = new Error(
    "HTTP 503 access_token=FAKE_ACCESS client_secret=FAKE_CLIENT refreshToken=FAKE_REFRESH convex_service_role_key=FAKE_SERVICE stripe_secret_key=FAKE_STRIPE posthog_api_key=FAKE_POSTHOG Authorization: Bearer FAKE_AUTH",
  );
  const ctx = makeCtx();
  ctx.runQuery.mockResolvedValueOnce(null).mockRejectedValueOnce(failure);
  await expect(
    callDeductWithAutoReload(ctx, { userId: "user_member", amountPoints: 10 }),
  ).rejects.toBe(failure);
  const calls = jest.mocked(convexLogger.error).mock.calls;
  const entry = calls.find(
    ([event]) => event === "extra_usage_balance_backend_query_failed",
  );
  expect(entry).toBeDefined();
  expect(JSON.stringify(entry)).not.toContain("FAKE_");
  expect(JSON.stringify(entry)).toContain("HTTP 503");
  expect(ctx.runMutation).not.toHaveBeenCalled();
});

const isOneTransactionSettlement = (args: object) =>
  "settlementOperationId" in args && !("settlementDebitSequence" in args);

const claimedAutoReload = (amountDollars: number) => ({
  status: "operation",
  operationId: "reload_op",
  executorId: "reload_executor",
  amountDollars,
  startedAt: Date.now(),
  claimed: true,
  paymentAllowed: true,
});

function makeAutoReloadMutationMock({
  amountDollars,
  initialDeduct,
  finalDeduct = initialDeduct,
  creditBalance = amountDollars,
}: {
  amountDollars: number;
  initialDeduct: Record<string, unknown>;
  finalDeduct?: Record<string, unknown>;
  creditBalance?: number;
}) {
  let deductCalls = 0;
  return jest.fn(async (_mutation: unknown, mutationArgs: any) => {
    if ("candidateOperationId" in mutationArgs) {
      return claimedAutoReload(amountDollars);
    }
    if ("stripeInvoiceId" in mutationArgs && "operationId" in mutationArgs) {
      return true;
    }
    if ("outcome" in mutationArgs) return true;
    if ("amountDollars" in mutationArgs) {
      return { newBalance: creditBalance, alreadyProcessed: false };
    }
    if ("success" in mutationArgs && !("amountPoints" in mutationArgs)) {
      return null;
    }
    deductCalls++;
    return deductCalls === 1 ? initialDeduct : finalDeduct;
  });
}

/** An admin of a Team, listed first, who also has a personal organization. */
function arrangeTeamAndPersonalOrganizations({
  personalCustomer = "cus_personal",
  personalPlan = "pro-monthly-plan",
}: { personalCustomer?: string; personalPlan?: string } = {}) {
  const customers: Record<string, string | undefined> = {
    org_team: "cus_team",
    org_personal: personalCustomer || undefined,
  };
  const plans: Record<string, string> = {
    cus_team: "team-monthly-plan",
    cus_personal: personalPlan,
  };
  mockListOrganizationMemberships.mockImplementation((async ({
    organizationId,
  }: {
    organizationId?: string;
  }) => ({
    data: Object.keys(customers)
      .filter((id) => !organizationId || id === organizationId)
      .map((id) => ({
        organizationId: id,
        status: "active",
        role: { slug: "admin" },
      })),
  })) as never);
  mockGetOrganization.mockImplementation((async (id: string) => ({
    stripeCustomerId: customers[id],
  })) as never);
  mockSubscriptionsList.mockImplementation((async ({
    customer,
  }: {
    customer: string;
  }) => ({
    data: plans[customer]
      ? [
          {
            default_payment_method: `pm_${customer}`,
            items: { data: [{ price: { lookup_key: plans[customer] } }] },
          },
        ]
      : [],
  })) as never);
}

describe("extraUsageActions billing authorization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCheckoutSessionCreate.mockResolvedValue({
      id: "cs_test",
      url: "https://checkout.stripe.test/session",
    } as never);
    mockBillingPortalSessionCreate.mockResolvedValue({
      url: "https://billing.stripe.test/session",
    } as never);
    mockGetOrganization.mockResolvedValue({
      stripeCustomerId: "cus_team",
    } as never);
  });

  it("prices a bundle server-side and rejects mismatched credit values", async () => {
    const previousAllowlist = process.env.EXTRA_USAGE_BUNDLES_USER_IDS;
    process.env.EXTRA_USAGE_BUNDLES_USER_IDS = "user_member";
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "owner" },
        },
        {
          organizationId: "org_personal",
          status: "active",
          role: { slug: "owner" },
        },
      ],
    } as never);
    mockSubscriptionsList.mockResolvedValue({
      data: [
        { items: { data: [{ price: { lookup_key: "team-monthly" } }] } },
        { items: { data: [{ price: { lookup_key: "pro-monthly" } }] } },
      ],
    } as never);
    try {
      const result = await callCreatePurchaseSession(
        makeCtx("user_member", "org_personal"),
        {
          amountDollars: 250,
          bundleId: "usage-250-v1",
        },
      );
      expect(result.url).toBeTruthy();
      expect(mockGetOrganization).toHaveBeenCalledWith("org_personal");
      expect(mockListOrganizationMemberships).toHaveBeenCalledWith({
        userId: "user_member",
        organizationId: "org_personal",
        statuses: ["active"],
      });
      expect(mockSubscriptionsList).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 100 }),
      );
      expect(mockCheckoutSessionCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [
            expect.objectContaining({
              price_data: expect.objectContaining({ unit_amount: 20000 }),
            }),
          ],
          metadata: expect.objectContaining({
            amountDollars: "250",
            paidAmountDollars: "200",
            bundleId: "usage-250-v1",
            bundleReservationId: "reservation_fixture",
            bundleCapPeriod: "2026-11",
          }),
        }),
        { idempotencyKey: "extra_usage_bundle:reservation_fixture" },
      );
      for (const priceId of [
        GRANDFATHERED_PRO_MONTHLY_PRICE_ID,
        GRANDFATHERED_PRO_YEARLY_PRICE_ID,
        HACKERAI_PRO_20_MONTHLY_PRICE_ID,
        PENTESTGPT_PRO_20_MONTHLY_PRICE_ID,
      ]) {
        mockSubscriptionsList.mockResolvedValue({
          data: [
            { items: { data: [{ price: { id: priceId, lookup_key: null } }] } },
          ],
        } as never);
        expect(
          (
            await callCreatePurchaseSession(
              makeCtx("user_member", "org_personal"),
              {
                amountDollars: 250,
                bundleId: "usage-250-v1",
              },
            )
          ).url,
        ).toBeTruthy();
      }
      mockCheckoutSessionCreate.mockClear();
      expect(
        (
          await callCreatePurchaseSession(
            makeCtx("user_member", "org_personal"),
            {
              amountDollars: 1000,
              bundleId: "usage-250-v1",
            },
          )
        ).url,
      ).toBeNull();
      expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
      mockSubscriptionsList.mockResolvedValue({
        data: [
          { items: { data: [{ price: { lookup_key: "team-monthly" } }] } },
        ],
      } as never);
      expect(
        await callCreatePurchaseSession(
          makeCtx("user_member", "org_personal"),
          {
            amountDollars: 250,
            bundleId: "usage-250-v1",
          },
        ),
      ).toEqual({
        url: null,
        error: "An active paid subscription is required",
      });
      expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
      mockGetOrganization.mockClear();
      expect(
        (
          await callCreatePurchaseSession(
            makeCtx("user_member", "org_unrelated"),
            { amountDollars: 250, bundleId: "usage-250-v1" },
          )
        ).url,
      ).toBeNull();
      expect(
        (
          await callCreatePurchaseSession(makeCtx(), {
            amountDollars: 250,
            bundleId: "usage-250-v1",
          })
        ).url,
      ).toBeNull();
      mockListOrganizationMemberships.mockResolvedValue({
        data: [
          {
            organizationId: "org_personal",
            status: "active",
            role: { slug: "member" },
          },
        ],
      } as never);
      expect(
        (
          await callCreatePurchaseSession(
            makeCtx("user_member", "org_personal"),
            { amountDollars: 250, bundleId: "usage-250-v1" },
          )
        ).url,
      ).toBeNull();
      expect(mockGetOrganization).not.toHaveBeenCalled();
      expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
    } finally {
      if (previousAllowlist === undefined)
        delete process.env.EXTRA_USAGE_BUNDLES_USER_IDS;
      else process.env.EXTRA_USAGE_BUNDLES_USER_IDS = previousAllowlist;
    }
  });

  it("blocks Checkout creation while the account has an active dispute hold", async () => {
    const ctx = makeCtx("user_suspended");
    ctx.runQuery.mockResolvedValueOnce({
      status: "active",
      category: "dispute_billing_hold",
    });

    const result = await callCreatePurchaseSession(ctx);

    expect(result).toEqual({
      url: null,
      error:
        "Billing is disabled while this account has an active payment dispute or fraud hold. Contact support before making another payment.",
    });
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
  });

  it("rejects a non-admin active org member before creating a Checkout session", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "member" },
        },
      ],
    } as never);

    const result = await callCreatePurchaseSession(makeCtx());

    expect(mockListOrganizationMemberships).toHaveBeenCalledWith({
      userId: "user_member",
      statuses: ["active"],
    });
    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
    expect(result).toEqual({
      url: null,
      error: "No Stripe customer found. Please subscribe first.",
    });
  });

  it("rejects a return path that resolves outside the application origin", async () => {
    const result = await callCreatePurchaseSession(makeCtx(), {
      baseUrl: "https://hackerai.co",
      returnPath: "/\\evil.example",
    });

    expect(result).toEqual({ url: null, error: "Invalid return path" });
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
  });

  it("rejects a caller-controlled external application origin", async () => {
    const result = await callCreatePurchaseSession(makeCtx(), {
      baseUrl: "https://evil.example",
    });

    expect(result).toEqual({ url: null, error: "Invalid base URL" });
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
  });

  it("rejects a similarly named Vercel project outside the exact allowlist", async () => {
    const result = await callCreatePurchaseSession(makeCtx(), {
      baseUrl: "https://attacker-hackerai.vercel.app",
    });

    expect(result).toEqual({ url: null, error: "Invalid base URL" });
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
  });

  it("rejects a non-admin active org member before creating a Billing Portal session", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "member" },
        },
      ],
    } as never);

    const result = await callCreateBillingPortalSession(makeCtx());

    expect(mockGetOrganization).not.toHaveBeenCalled();
    expect(mockBillingPortalSessionCreate).not.toHaveBeenCalled();
    expect(result).toEqual({ url: null, error: "No billing account found" });
  });

  it("uses an active admin membership when creating a Checkout session", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);

    const result = await callCreatePurchaseSession(makeCtx("user_admin"));

    expect(mockGetOrganization).toHaveBeenCalledWith("org_team");
    expect(mockCheckoutSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "cus_team",
        metadata: expect.objectContaining({
          userId: "user_admin",
        }),
      }),
    );
    expect(result).toEqual({
      url: "https://checkout.stripe.test/session",
      checkoutSessionId: "cs_test",
    });
  });

  it("never sells personal credits to a Team session", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);

    const result = await callCreatePurchaseSession(
      makeCtx("user_admin", "org_team", ["team-plan"]),
    );

    expect(result).toEqual({
      url: null,
      error: expect.stringContaining("team admin"),
    });
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
  });

  it("bills the personal account of someone who also manages a Team", async () => {
    arrangeTeamAndPersonalOrganizations();
    mockPaymentMethodRetrieve.mockImplementation((async (id: string) => ({
      card: { last4: id === "pm_cus_personal" ? "1111" : "9999" },
    })) as never);
    const ctx = makeCtx("user_admin", "org_personal");

    await callCreatePurchaseSession(ctx);
    await callCreateBillingPortalSession(ctx);
    const { getPaymentStatus } = await import("../extraUsageActions");
    const paymentStatus = await (getPaymentStatus as any).handler(ctx, {});

    expect(mockCheckoutSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_personal" }),
    );
    expect(mockBillingPortalSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_personal" }),
    );
    expect(paymentStatus).toMatchObject({ paymentMethodLast4: "1111" });
  });

  it("never falls back to the Team's account for a personal purchase", async () => {
    arrangeTeamAndPersonalOrganizations({ personalCustomer: "" });

    const result = await callCreatePurchaseSession(
      makeCtx("user_admin", "org_personal"),
    );

    expect(result).toEqual({
      url: null,
      error: "No Stripe customer found. Please subscribe first.",
    });
    expect(mockCheckoutSessionCreate).not.toHaveBeenCalled();
  });

  it("records the purchase row after creating a Checkout session", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);

    const ctx = makeCtx("user_admin");
    const result = await callCreatePurchaseSession(ctx);
    const { internal } = await import("../_generated/api");

    expect(ctx.runMutation).toHaveBeenCalledWith(
      internal.extraUsage.recordPurchaseCreated,
      expect.objectContaining({
        userId: "user_admin",
        amountDollars: 15,
        stripeCheckoutSessionId: "cs_test",
      }),
    );
    expect(result).toEqual({
      url: "https://checkout.stripe.test/session",
      checkoutSessionId: "cs_test",
    });
  });

  it("returns a resumable direct-purchase Checkout session to the stopped task", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);

    await callCreatePurchaseSession(makeCtx("user_admin"), {
      baseUrl: "https://hackerai.co",
      returnPath: "/chat-123?view=task",
      resumeAfterPurchase: true,
      enableExtraUsageAfterPurchase: true,
    });

    expect(mockCheckoutSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        success_url:
          "https://hackerai.co/api/extra-usage/confirm?session_id={CHECKOUT_SESSION_ID}",
        cancel_url: "https://hackerai.co/chat-123?view=task",
        metadata: expect.objectContaining({
          returnPath: "/chat-123?view=task",
          resumeAfterPurchase: "true",
          enableExtraUsageAfterPurchase: "true",
        }),
      }),
    );
  });

  it("still returns the Checkout session when purchase recording fails", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);

    const ctx = makeCtx("user_admin");
    ctx.runMutation.mockRejectedValueOnce(new Error("Convex unavailable"));

    const result = await callCreatePurchaseSession(ctx);

    expect(result).toEqual({
      url: "https://checkout.stripe.test/session",
      checkoutSessionId: "cs_test",
    });
  });
});

describe("deductWithAutoReload", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCustomerRetrieve.mockResolvedValue({
      deleted: false,
      metadata: {},
      invoice_settings: {},
    } as never);
    mockSubscriptionsList.mockResolvedValue({
      data: [{ default_payment_method: "pm_card" }],
    } as never);
    mockInvoicesCreate.mockResolvedValue({
      id: "in_auto",
      status: "draft",
    } as never);
    mockInvoicesRetrieve.mockResolvedValue({
      id: "in_auto",
      status: "open",
    } as never);
    mockInvoiceItemsCreate.mockResolvedValue({ id: "ii_auto" } as never);
    mockInvoicesFinalize.mockResolvedValue({
      id: "in_auto",
      status: "open",
    } as never);
    mockInvoicesPay.mockResolvedValue({
      id: "in_auto",
      status: "paid",
      payment_intent: "pi_auto",
    } as never);
    mockInvoicesVoid.mockResolvedValue({
      id: "in_auto",
      status: "void",
    } as never);
    mockInvoicesDelete.mockResolvedValue({
      id: "in_auto",
      deleted: true,
    } as never);
  });

  describe("with an operation ID", () => {
    const charge = {
      userId: "user_member",
      amountPoints: 10,
      usageSettlementId: "settlement",
      settlementOperationId: "settlement:step:1",
    };
    const charged = {
      success: true,
      newBalanceDollars: 3,
      insufficientFunds: false,
      monthlyCapExceeded: false,
      autoReloadTriggered: false,
    };

    it("settles with a single database call and keeps the support log line", async () => {
      const { convexLogger } = await import("../lib/logger");
      const ctx: any = {
        runQuery: jest.fn(),
        runMutation: jest.fn(async () => ({
          needsTopUp: false,
          debitAttempted: true,
          result: charged,
        })),
      };
      expect(await callDeductWithAutoReload(ctx, charge)).toEqual(charged);
      expect(ctx.runQuery).not.toHaveBeenCalled();
      expect(ctx.runMutation.mock.calls).toEqual([[expect.anything(), charge]]);
      expect(convexLogger.info).toHaveBeenCalledWith(
        "deduct_with_auto_reload",
        {
          user_id: "user_member",
          settlement_operation_id: "settlement:step:1",
          amount_points: 10,
          usage_settlement_id: "settlement",
          success: true,
          new_balance_dollars: 3,
          insufficient_funds: false,
          monthly_cap_exceeded: false,
          auto_reload_triggered: false,
          duration_ms: expect.any(Number),
        },
      );
    });

    it("does not log a second charge for a repeated operation", async () => {
      const { convexLogger } = await import("../lib/logger");
      const ctx: any = {
        runQuery: jest.fn(),
        runMutation: jest.fn(async () => ({
          needsTopUp: false,
          debitAttempted: false,
          result: charged,
        })),
      };
      expect(await callDeductWithAutoReload(ctx, charge)).toEqual(charged);
      expect(convexLogger.info).not.toHaveBeenCalled();
    });

    it("never tries another debit when the settlement outcome is unknown", async () => {
      const failure = new Error("connection lost");
      const ctx: any = {
        runQuery: jest.fn(),
        runMutation: jest.fn(async () => {
          throw failure;
        }),
      };
      await expect(callDeductWithAutoReload(ctx, charge)).rejects.toBe(failure);
      expect(ctx.runMutation).toHaveBeenCalledTimes(1);
      expect(ctx.runQuery).not.toHaveBeenCalled();
    });

    it("keeps the operation ID when a possible top-up is not needed", async () => {
      const calls: any[] = [];
      const ctx: any = {
        runQuery: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
          balanceDollars: 3,
          balancePoints: 20_000,
          enabled: true,
          autoReloadEnabled: false,
          autoReloadOperationPending: false,
        }),
        runMutation: jest.fn(async (_ref: unknown, args: any) => {
          calls.push(args);
          if (isOneTransactionSettlement(args)) return { needsTopUp: true };
          if ("result" in args) return null;
          if ("operation_id" in args) return { claimed: true, result: null };
          return { ...charged, newBalancePoints: 20_000 };
        }),
      };
      expect(await callDeductWithAutoReload(ctx, charge)).toMatchObject({
        success: true,
      });
      expect(calls).toEqual([
        charge,
        expect.objectContaining({ operation_id: "settlement:step:1" }),
        expect.objectContaining({
          settlementOperationId: "settlement:step:1",
          settlementDebitSequence: 0,
        }),
        expect.objectContaining({
          operation_id: "settlement:step:1",
          result: expect.objectContaining({ success: true }),
        }),
      ]);
    });

    it("debits again after a top-up under the same operation ID", async () => {
      mockListOrganizationMemberships.mockResolvedValue({
        data: [
          {
            organizationId: "org_team",
            status: "active",
            role: { slug: "admin" },
          },
        ],
      } as never);
      mockGetOrganization.mockResolvedValue({
        stripeCustomerId: "cus_team",
      } as never);
      const topUp = makeAutoReloadMutationMock({
        amountDollars: 15,
        initialDeduct: {
          ...charged,
          success: false,
          newBalancePoints: 0,
          newBalanceDollars: 0,
          insufficientFunds: true,
        },
        finalDeduct: { ...charged, newBalancePoints: 20_000 },
      });
      const calls: any[] = [];
      const ctx: any = {
        runQuery: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
          balanceDollars: 0,
          balancePoints: 0,
          enabled: true,
          autoReloadEnabled: true,
          autoReloadThresholdPoints: 0,
          autoReloadAmountDollars: 15,
          autoReloadOperationPending: false,
        }),
        runMutation: jest.fn(async (ref: unknown, args: any) => {
          calls.push(args);
          if (isOneTransactionSettlement(args)) return { needsTopUp: true };
          if ("operation_id" in args)
            return "result" in args || "auto_reload_operation_id" in args
              ? null
              : { claimed: true, result: null };
          return topUp(ref, args);
        }),
      };
      expect(await callDeductWithAutoReload(ctx, charge)).toMatchObject({
        success: true,
        autoReloadTriggered: true,
        autoReloadResult: { success: true, chargedAmountDollars: 15 },
      });
      expect(mockInvoicesPay).toHaveBeenCalledTimes(1);
      const debits = calls.slice(1).filter((args) => "amountPoints" in args);
      expect(debits).toEqual(
        [0, 1].map((settlementDebitSequence) => ({
          ...charge,
          serviceKey: SERVICE_KEY,
          settlementDebitSequence,
        })),
      );
      expect(calls.at(-1)).toMatchObject({
        operation_id: charge.settlementOperationId,
        result: { success: true },
      });
    });
  });

  it("releases the reload executor if receipt linkage fails before Stripe", async () => {
    const failure = new Error("deletion fence started");
    const ctx: any = {
      runQuery: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
        balanceDollars: 0,
        balancePoints: 0,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdPoints: 10000,
        autoReloadAmountDollars: 15,
        monthlyRemainingDollars: 100,
      }),
      runMutation: jest.fn(async (_ref: unknown, args: any) => {
        if (isOneTransactionSettlement(args)) return { needsTopUp: true };
        if ("auto_reload_operation_id" in args) throw failure;
        if ("operation_id" in args) return { claimed: true, result: null };
        if ("candidateOperationId" in args)
          return {
            status: "operation",
            operationId: "reload-op",
            executorId: "executor",
            amountDollars: 15,
            claimed: true,
            paymentAllowed: true,
          };
        if ("outcome" in args) return true;
        return {
          success: false,
          newBalancePoints: 0,
          newBalanceDollars: 0,
          insufficientFunds: true,
          monthlyCapExceeded: false,
        };
      }),
    };
    await expect(
      callDeductWithAutoReload(ctx, {
        userId: "user_member",
        amountPoints: 10,
        settlementOperationId: "settlement-link-failure",
      }),
    ).rejects.toBe(failure);
    expect(ctx.runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operationId: "reload-op",
        executorId: "executor",
        outcome: "executor_released",
      }),
    );
    expect(mockInvoicesCreate).not.toHaveBeenCalled();
    expect(mockInvoicesPay).not.toHaveBeenCalled();
  });

  it("does not charge auto-reload while the account is suspended", async () => {
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        status: "active",
        category: "dispute_billing_hold",
      })),
      runMutation: jest.fn(),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_suspended",
      amountPoints: 100_000,
    });

    expect(result).toMatchObject({
      success: false,
      autoReloadTriggered: false,
      autoReloadResult: { success: false, reason: "account_suspended" },
    });
    expect(ctx.runMutation).not.toHaveBeenCalled();
    expect(mockInvoicesCreate).not.toHaveBeenCalled();
    expect(mockInvoicesPay).not.toHaveBeenCalled();
  });

  it("attempts auto-reload when the request is larger than the current balance", async () => {
    mockListOrganizationMemberships.mockResolvedValue({ data: [] } as never);
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: extraUsagePointsToDollars(200_000),
        balancePoints: 200_000,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdDollars: 1,
        autoReloadThresholdPoints: 10_000,
        autoReloadAmountDollars: 15,
        monthlyRemainingDollars: 100,
      })),
      runMutation: makeAutoReloadMutationMock({
        amountDollars: 11.5,
        initialDeduct: {
          success: false,
          newBalancePoints: 200_000,
          newBalanceDollars: 23,
          insufficientFunds: true,
          monthlyCapExceeded: false,
        },
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 300_000,
    });

    expect(mockListOrganizationMemberships).toHaveBeenCalledWith({
      userId: "user_member",
      statuses: ["active"],
    });
    expect(ctx.runMutation).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
      success: false,
      insufficientFunds: true,
      autoReloadTriggered: true,
      autoReloadResult: { success: false, reason: "no_stripe_customer" },
    });
  });

  it("does not auto-reload when the monthly cap cannot cover the request", async () => {
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: 0,
        balancePoints: 0,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdDollars: 5,
        autoReloadThresholdPoints: 50_000,
        autoReloadAmountDollars: 50,
        monthlyRemainingDollars: 1,
      })),
      runMutation: jest.fn(async () => ({
        success: false,
        newBalancePoints: 0,
        newBalanceDollars: 0,
        insufficientFunds: false,
        monthlyCapExceeded: true,
      })),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 20_000,
    });

    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(ctx.runMutation).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      success: false,
      monthlyCapExceeded: true,
      autoReloadTriggered: false,
    });
  });

  it("charges enough to cover the requested deduction when it exceeds the reload target", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);
    mockGetOrganization.mockResolvedValue({
      stripeCustomerId: "cus_team",
    } as never);
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: extraUsagePointsToDollars(200_000),
        balancePoints: 200_000,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdDollars: 1,
        autoReloadThresholdPoints: 10_000,
        autoReloadAmountDollars: 15,
        monthlyRemainingDollars: 100,
      })),
      runMutation: makeAutoReloadMutationMock({
        amountDollars: 11.5,
        initialDeduct: {
          success: false,
          newBalancePoints: 200_000,
          newBalanceDollars: 23,
          insufficientFunds: true,
          monthlyCapExceeded: false,
        },
        finalDeduct: {
          success: true,
          newBalancePoints: 0,
          newBalanceDollars: 0,
          insufficientFunds: false,
          monthlyCapExceeded: false,
        },
        creditBalance: 34.5,
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 300_000,
    });

    expect(mockInvoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1150 }),
      { idempotencyKey: "reload_op:item" },
    );
    expect(mockInvoicesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ operationId: "reload_op" }),
      }),
      { idempotencyKey: "reload_op:invoice" },
    );
    expect(mockInvoicesFinalize).toHaveBeenCalledWith(
      "in_auto",
      {},
      { idempotencyKey: "reload_op:finalize" },
    );
    expect(mockInvoicesPay).toHaveBeenCalledWith(
      "in_auto",
      { payment_method: "pm_card" },
      { idempotencyKey: "reload_op:pay" },
    );
    expect(ctx.runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        idempotencyKey: "personal_auto_reload:reload_op",
        stripeInvoiceId: "in_auto",
      }),
    );
    expect(result).toMatchObject({
      success: true,
      autoReloadTriggered: true,
      autoReloadResult: { success: true, chargedAmountDollars: 11.5 },
    });
  });

  it.each([
    { personalPlan: "pro-monthly-plan", charged: ["cus_personal"] },
    // Without a personal plan, nothing shows which account should pay.
    { personalPlan: "", charged: [] },
  ])(
    "never tops up a personal balance from a Team's account (personal plan: '$personalPlan')",
    async ({ personalPlan, charged }) => {
      arrangeTeamAndPersonalOrganizations({ personalPlan });
      const insufficient = {
        success: false,
        newBalancePoints: 0,
        newBalanceDollars: 0,
        insufficientFunds: true,
        monthlyCapExceeded: false,
      };
      const ctx: any = {
        runQuery: jest.fn(async () => ({
          balanceDollars: 0,
          balancePoints: 0,
          enabled: true,
          autoReloadEnabled: true,
          autoReloadThresholdDollars: 5,
          autoReloadThresholdPoints: 50_000,
          autoReloadAmountDollars: 15,
          monthlyRemainingDollars: 100,
        })),
        runMutation: makeAutoReloadMutationMock({
          amountDollars: 15,
          initialDeduct: insufficient,
          finalDeduct: {
            ...insufficient,
            success: true,
            insufficientFunds: false,
          },
        }),
      };

      const result = await callDeductWithAutoReload(ctx, {
        userId: "user_admin",
        amountPoints: 10_000,
      });

      expect(
        mockInvoicesCreate.mock.calls.map(
          ([invoice]) => (invoice as { customer: string }).customer,
        ),
      ).toEqual(charged);
      expect(result.autoReloadResult).toMatchObject({
        success: charged.length > 0,
      });
    },
  );

  it("uses the minimum charge when a request is underfunded by less than one dollar", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);
    mockGetOrganization.mockResolvedValue({
      stripeCustomerId: "cus_team",
    } as never);
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: extraUsagePointsToDollars(295_000),
        balancePoints: 295_000,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdDollars: 1,
        autoReloadThresholdPoints: 10_000,
        autoReloadAmountDollars: 15,
        monthlyRemainingDollars: 100,
      })),
      runMutation: makeAutoReloadMutationMock({
        amountDollars: 1,
        initialDeduct: {
          success: false,
          newBalancePoints: 295_000,
          newBalanceDollars: extraUsagePointsToDollars(295_000),
          insufficientFunds: true,
          monthlyCapExceeded: false,
        },
        finalDeduct: {
          success: true,
          newBalancePoints: 3_695,
          newBalanceDollars: extraUsagePointsToDollars(3_695),
          insufficientFunds: false,
          monthlyCapExceeded: false,
        },
        creditBalance: extraUsagePointsToDollars(295_000) + 1,
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 300_000,
    });

    expect(mockInvoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 100 }),
      { idempotencyKey: "reload_op:item" },
    );
    expect(result).toMatchObject({
      success: true,
      autoReloadTriggered: true,
      autoReloadResult: { success: true, chargedAmountDollars: 1 },
    });
  });

  it("credits and clears a persisted paid invoice without a PaymentIntent", async () => {
    mockInvoicesRetrieve.mockResolvedValueOnce({
      id: "in_paid_recovery",
      status: "paid",
    } as never);
    const deductResult = {
      success: true,
      newBalancePoints: 200_000,
      newBalanceDollars: extraUsagePointsToDollars(200_000),
      insufficientFunds: false,
      monthlyCapExceeded: false,
    };
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: deductResult.newBalanceDollars,
        balancePoints: deductResult.newBalancePoints,
        enabled: true,
        autoReloadEnabled: false,
        autoReloadThresholdPoints: 10_000,
        autoReloadOperationPending: true,
      })),
      runMutation: jest.fn(async (_mutation: unknown, mutationArgs: any) => {
        if ("amountPoints" in mutationArgs) return deductResult;
        if ("candidateOperationId" in mutationArgs) {
          return {
            status: "operation",
            operationId: "paid-recovery-op",
            executorId: "paid-recovery-executor",
            amountDollars: 15,
            stripeInvoiceId: "in_paid_recovery",
            claimed: true,
            paymentAllowed: false,
            paymentBlockedReason: "auto_reload_disabled",
          };
        }
        if ("amountDollars" in mutationArgs) {
          return { newBalance: 38, alreadyProcessed: true };
        }
        if ("outcome" in mutationArgs) return true;
        return null;
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 10_000,
    });

    expect(ctx.runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        amountDollars: 15,
        idempotencyKey: "personal_auto_reload:paid-recovery-op",
        stripeInvoiceId: "in_paid_recovery",
      }),
    );
    expect(ctx.runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operationId: "paid-recovery-op",
        outcome: "success",
      }),
    );
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(mockInvoicesPay).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      newBalanceDollars: deductResult.newBalanceDollars,
      autoReloadTriggered: true,
      autoReloadResult: { success: true, chargedAmountDollars: 15 },
    });
  });

  it("does not pay a persisted unpaid invoice when reload is no longer needed", async () => {
    mockInvoicesRetrieve.mockResolvedValueOnce({
      id: "in_stale_open",
      status: "open",
    } as never);
    const deductResult = {
      success: true,
      newBalancePoints: 200_000,
      newBalanceDollars: extraUsagePointsToDollars(200_000),
      insufficientFunds: false,
      monthlyCapExceeded: false,
    };
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: deductResult.newBalanceDollars,
        balancePoints: deductResult.newBalancePoints,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdPoints: 10_000,
        autoReloadOperationPending: true,
      })),
      runMutation: jest.fn(async (_mutation: unknown, mutationArgs: any) => {
        if ("amountPoints" in mutationArgs) return deductResult;
        if ("candidateOperationId" in mutationArgs) {
          return {
            status: "operation",
            operationId: "stale-open-op",
            executorId: "stale-open-executor",
            amountDollars: 15,
            stripeInvoiceId: "in_stale_open",
            claimed: true,
            paymentAllowed: false,
            paymentBlockedReason: "not_needed",
          };
        }
        if ("outcome" in mutationArgs) return true;
        throw new Error(
          `Unexpected mutation args: ${JSON.stringify(mutationArgs)}`,
        );
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 10_000,
    });

    expect(mockInvoicesPay).not.toHaveBeenCalled();
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(mockInvoicesVoid).toHaveBeenCalledWith(
      "in_stale_open",
      {},
      { idempotencyKey: "stale-open-op:void-stale" },
    );
    expect(ctx.runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operationId: "stale-open-op",
        outcome: "released",
      }),
    );
    expect(result).toMatchObject({
      success: true,
      autoReloadTriggered: true,
      autoReloadResult: { success: false, reason: "not_needed" },
    });
  });

  it("retires an undersized id-less operation and retries once for the current request", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);
    mockGetOrganization.mockResolvedValue({
      stripeCustomerId: "cus_team",
    } as never);
    let deductCalls = 0;
    let claimCalls = 0;
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: 0,
        balancePoints: 0,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdPoints: 10_000,
        autoReloadAmountDollars: 15,
        autoReloadOperationPending: true,
      })),
      runMutation: jest.fn(async (_mutation: unknown, mutationArgs: any) => {
        if ("candidateOperationId" in mutationArgs) {
          claimCalls++;
          return claimCalls === 1
            ? {
                status: "operation",
                operationId: "undersized-idless-op",
                executorId: "undersized-idless-executor",
                amountDollars: 1,
                claimed: true,
                paymentAllowed: false,
                paymentBlockedReason: "reload_amount_insufficient",
              }
            : {
                status: "operation",
                operationId: "correctly-sized-op",
                executorId: "correctly-sized-executor",
                amountDollars: 34.5,
                claimed: true,
                paymentAllowed: true,
              };
        }
        if (
          "stripeInvoiceId" in mutationArgs &&
          "operationId" in mutationArgs
        ) {
          return true;
        }
        if ("outcome" in mutationArgs) return true;
        if ("amountDollars" in mutationArgs) {
          return { newBalance: 34.5, alreadyProcessed: false };
        }
        if ("success" in mutationArgs) return null;
        if ("amountPoints" in mutationArgs) {
          deductCalls++;
          return deductCalls === 1
            ? {
                success: false,
                newBalancePoints: 0,
                newBalanceDollars: 0,
                insufficientFunds: true,
                monthlyCapExceeded: false,
              }
            : {
                success: true,
                newBalancePoints: 0,
                newBalanceDollars: 0,
                insufficientFunds: false,
                monthlyCapExceeded: false,
              };
        }
        throw new Error(
          `Unexpected mutation args: ${JSON.stringify(mutationArgs)}`,
        );
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 300_000,
    });

    expect(claimCalls).toBe(2);
    expect(ctx.runMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operationId: "undersized-idless-op",
        outcome: "released",
      }),
    );
    expect(mockInvoicesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          operationId: "correctly-sized-op",
        }),
      }),
      { idempotencyKey: "correctly-sized-op:invoice" },
    );
    expect(mockInvoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 3450 }),
      { idempotencyKey: "correctly-sized-op:item" },
    );
    expect(result).toMatchObject({
      success: true,
      autoReloadTriggered: true,
      autoReloadResult: { success: true, chargedAmountDollars: 34.5 },
    });
  });

  it("retries once when a parallel run consumes a successful reload before deduction", async () => {
    mockListOrganizationMemberships.mockResolvedValue({
      data: [
        {
          organizationId: "org_team",
          status: "active",
          role: { slug: "admin" },
        },
      ],
    } as never);
    mockGetOrganization.mockResolvedValue({ stripeCustomerId: "cus_team" });
    mockInvoicesCreate
      .mockResolvedValueOnce({ id: "in_parallel_1", status: "draft" } as never)
      .mockResolvedValueOnce({ id: "in_parallel_2", status: "draft" } as never);
    mockInvoicesFinalize
      .mockResolvedValueOnce({ id: "in_parallel_1", status: "open" } as never)
      .mockResolvedValueOnce({ id: "in_parallel_2", status: "open" } as never);
    mockInvoicesPay
      .mockResolvedValueOnce({ id: "in_parallel_1", status: "paid" } as never)
      .mockResolvedValueOnce({ id: "in_parallel_2", status: "paid" } as never);
    let deductCalls = 0;
    let claimCalls = 0;
    const ctx: any = {
      runQuery: jest.fn(async () => ({
        balanceDollars: 0,
        balancePoints: 0,
        enabled: true,
        autoReloadEnabled: true,
        autoReloadThresholdPoints: 10_000,
        autoReloadAmountDollars: 15,
        autoReloadOperationPending: false,
      })),
      runMutation: jest.fn(async (_mutation: unknown, mutationArgs: any) => {
        if ("candidateOperationId" in mutationArgs) {
          claimCalls++;
          return {
            status: "operation",
            operationId: `parallel-op-${claimCalls}`,
            executorId: `parallel-executor-${claimCalls}`,
            amountDollars: 15,
            claimed: true,
            paymentAllowed: true,
          };
        }
        if (
          "stripeInvoiceId" in mutationArgs &&
          "operationId" in mutationArgs
        ) {
          return true;
        }
        if ("outcome" in mutationArgs) return true;
        if ("amountDollars" in mutationArgs) {
          return { newBalance: 15, alreadyProcessed: false };
        }
        if ("success" in mutationArgs) return null;
        if ("amountPoints" in mutationArgs) {
          deductCalls++;
          return deductCalls < 3
            ? {
                success: false,
                newBalancePoints: 0,
                newBalanceDollars: 0,
                insufficientFunds: true,
                monthlyCapExceeded: false,
              }
            : {
                success: true,
                newBalancePoints: 30_434,
                newBalanceDollars: extraUsagePointsToDollars(30_434),
                insufficientFunds: false,
                monthlyCapExceeded: false,
              };
        }
        throw new Error(
          `Unexpected mutation args: ${JSON.stringify(mutationArgs)}`,
        );
      }),
    };

    const result = await callDeductWithAutoReload(ctx, {
      userId: "user_member",
      amountPoints: 100_000,
    });

    expect(claimCalls).toBe(2);
    expect(deductCalls).toBe(3);
    expect(mockInvoicesPay).toHaveBeenNthCalledWith(
      1,
      "in_parallel_1",
      { payment_method: "pm_card" },
      { idempotencyKey: "parallel-op-1:pay" },
    );
    expect(mockInvoicesPay).toHaveBeenNthCalledWith(
      2,
      "in_parallel_2",
      { payment_method: "pm_card" },
      { idempotencyKey: "parallel-op-2:pay" },
    );
    expect(result).toMatchObject({
      success: true,
      autoReloadResult: { success: true, chargedAmountDollars: 15 },
    });
  });
});
