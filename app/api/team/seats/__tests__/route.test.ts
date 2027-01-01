import path from "node:path";
import { PATCH, POST } from "../route";
import { workos } from "../../../workos";
import { stripe } from "../../../stripe";
import { requireAdminOrg } from "../../team-auth";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";
import {
  acquireTeamInvitationLock,
  TeamInvitationLockUnavailableError,
} from "@/lib/billing/team-invitation-lock";
import {
  addTeamSeats,
  getVacantSeats,
  removeVacantSeats,
  restoreVacantSeats,
  takeTeamSeats,
} from "@/lib/rate-limit";

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    })),
  },
}));

jest.mock("../../team-auth", () => ({
  requireAdminOrg: jest.fn(),
}));

jest.mock("@/lib/suspensions", () => ({
  hasActiveSuspensionForUser: jest.fn(),
}));

jest.mock("../../../workos", () => ({
  workos: {
    organizations: { getOrganization: jest.fn() },
    userManagement: {
      listOrganizationMemberships: jest.fn(),
      listInvitations: jest.fn(),
    },
  },
}));

jest.mock("../../../stripe", () => ({
  stripe: {
    subscriptions: { list: jest.fn(), update: jest.fn() },
    prices: { retrieve: jest.fn() },
    invoices: {
      createPreview: jest.fn(),
      list: jest.fn(),
      retrieve: jest.fn(),
      finalizeInvoice: jest.fn(),
    },
    invoiceItems: { list: jest.fn(), update: jest.fn() },
  },
}));

jest.mock("@/lib/billing/team-invitation-lock", () => ({
  acquireTeamInvitationLock: jest.fn(),
  TeamInvitationLockUnavailableError: class extends Error {},
}));

jest.mock("@/lib/rate-limit", () => ({
  POINTS_PER_DOLLAR: 10_000,
  TEAM_SEAT_POINTS: 400_000,
  addTeamSeats: jest.fn(),
  getVacantSeats: jest.fn(),
  removeVacantSeats: jest.fn(),
  restoreVacantSeats: jest.fn(),
  takeTeamSeats: jest.fn(),
}));

// Jest maps @workos-inc/node to an app mock; use the installed SDK paginator so
// fixtures follow its real page traversal (and its `limit` short-circuit).
const { AutoPaginatable } = jest.requireActual(
  path.join(process.cwd(), "node_modules/@workos-inc/node/lib/index.cjs"),
) as typeof import("@workos-inc/node");

/** Serve WorkOS list pages; `failure` rejects the fetch of that page index. */
function workosList<T>(pages: T[][], failure?: { page: number; error: Error }) {
  const fetchPage = async ({ after }: { after?: string | null }) => {
    const page = after ? Number(after) : 0;
    if (failure?.page === page) throw failure.error;
    return {
      object: "list" as const,
      data: pages[page],
      listMetadata: {
        after: page + 1 < pages.length ? String(page + 1) : null,
      },
    };
  };
  return async (options?: object) =>
    new AutoPaginatable(await fetchPage({}), fetchPage, options);
}

const mockRequireAdminOrg = requireAdminOrg as jest.MockedFunction<
  typeof requireAdminOrg
>;
const mockHasActiveSuspension =
  hasActiveSuspensionForUser as jest.MockedFunction<
    typeof hasActiveSuspensionForUser
  >;
const mockGetOrganization = workos.organizations
  .getOrganization as jest.MockedFunction<
  typeof workos.organizations.getOrganization
>;
const mockListMemberships = workos.userManagement
  .listOrganizationMemberships as jest.MockedFunction<
  typeof workos.userManagement.listOrganizationMemberships
>;
const mockListInvitations = workos.userManagement
  .listInvitations as jest.MockedFunction<
  typeof workos.userManagement.listInvitations
>;
const mockListSubscriptions = stripe.subscriptions.list as jest.MockedFunction<
  typeof stripe.subscriptions.list
>;
const mockUpdateSubscription = stripe.subscriptions
  .update as jest.MockedFunction<typeof stripe.subscriptions.update>;
const mockRetrievePrice = stripe.prices.retrieve as jest.MockedFunction<
  typeof stripe.prices.retrieve
>;
const mockCreatePreview = stripe.invoices.createPreview as jest.MockedFunction<
  typeof stripe.invoices.createPreview
>;

const mockListInvoiceItems = stripe.invoiceItems.list as jest.MockedFunction<
  typeof stripe.invoiceItems.list
>;
const mockUpdateInvoiceItem = stripe.invoiceItems.update as jest.MockedFunction<
  typeof stripe.invoiceItems.update
>;
const mockAcquireLock = acquireTeamInvitationLock as jest.MockedFunction<
  typeof acquireTeamInvitationLock
>;
const mockListInvoices = stripe.invoices.list as jest.MockedFunction<
  typeof stripe.invoices.list
>;
const mockRetrieveInvoice = stripe.invoices.retrieve as jest.MockedFunction<
  typeof stripe.invoices.retrieve
>;
const mockFinalizeInvoice = stripe.invoices
  .finalizeInvoice as jest.MockedFunction<
  typeof stripe.invoices.finalizeInvoice
>;
const mockAddSeats = addTeamSeats as jest.MockedFunction<typeof addTeamSeats>;
const mockGetVacantSeats = getVacantSeats as jest.MockedFunction<
  typeof getVacantSeats
>;
const mockRemoveSeats = removeVacantSeats as jest.MockedFunction<
  typeof removeVacantSeats
>;
const mockRestoreSeats = restoreVacantSeats as jest.MockedFunction<
  typeof restoreVacantSeats
>;
const mockTakeSeats = takeTeamSeats as jest.MockedFunction<
  typeof takeTeamSeats
>;
const teamLock = { assertOwned: jest.fn(), release: jest.fn() };

// Ten days into a 30-day period.
const DAY_SECONDS = 24 * 60 * 60;
const PERIOD_START = 1_790_000_000;
const PERIOD_END = PERIOD_START + 30 * DAY_SECONDS;
const NOW_SECONDS = PERIOD_START + 10 * DAY_SECONDS;

const request = (quantity: number) =>
  ({ json: async () => ({ quantity }) }) as never;

const member = (id: string) => ({ id, userId: `user_${id}` });
const invitation = (id: string, state: string) => ({ id, state });

// Six purchased seats; three active members and two pending invitations, with
// part of each list (and non-pending invitations) only on the second page.
const SUBSCRIBED_SEATS = 6;
const membersAcrossPages = [[member("m1"), member("m2")], [member("m3")]];
const invitationsAcrossPages = [
  [invitation("i1", "pending"), invitation("i_accepted", "accepted")],
  [invitation("i2", "pending"), invitation("i_revoked", "revoked")],
];

describe("/api/team/seats", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, "now").mockReturnValue(NOW_SECONDS * 1000);
    mockAcquireLock.mockResolvedValue(teamLock);
    teamLock.assertOwned.mockResolvedValue(undefined);
    teamLock.release.mockResolvedValue(undefined);
    mockListInvoices.mockReturnValue([] as never);
    mockGetVacantSeats.mockResolvedValue([]);
    mockRemoveSeats.mockResolvedValue(true);
    mockRestoreSeats.mockResolvedValue(undefined);
    mockTakeSeats.mockResolvedValue(undefined);
    mockListInvoiceItems.mockResolvedValue({ data: [] } as never);
    mockRequireAdminOrg.mockResolvedValue({
      ok: true,
      userId: "user_admin",
      organizationId: "org_team",
      membership: { role: { slug: "admin" } },
    } as never);
    mockHasActiveSuspension.mockResolvedValue(false);
    mockGetOrganization.mockResolvedValue({
      id: "org_team",
      stripeCustomerId: "cus_team",
    } as never);
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_team",
          default_payment_method: null,
          items: {
            data: [
              {
                id: "si_team",
                quantity: SUBSCRIBED_SEATS,
                current_period_start: PERIOD_START,
                current_period_end: PERIOD_END,
                price: { id: "price_team" },
              },
            ],
          },
        },
      ],
    } as never);
    mockListMemberships.mockImplementation(
      workosList(membersAcrossPages) as never,
    );
    mockListInvitations.mockImplementation(
      workosList(invitationsAcrossPages) as never,
    );
    mockRetrievePrice.mockResolvedValue({
      unit_amount: 4000,
      currency: "usd",
      product: "prod_team",
      recurring: { interval: "month" },
    } as never);
    mockUpdateSubscription.mockResolvedValue({ latest_invoice: null } as never);
    mockRetrieveInvoice.mockReset();
    mockFinalizeInvoice.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("POST rejects a preview below members and invitations on later pages", async () => {
    const response = await POST(request(4));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Cannot reduce seats below current usage",
      details:
        "You have 5 seats in use. Remove members or revoke invites before reducing seats.",
    });
    expect(mockCreatePreview).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  it("PATCH rejects a reduction below members and invitations on later pages", async () => {
    const response = await PATCH(request(4));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Cannot reduce seats below current usage",
      details:
        "You have 3 members and 2 pending invites (5 total). Remove members or revoke invites before reducing seats.",
    });
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  it("PATCH reduces seats to exactly the paginated active usage", async () => {
    const response = await PATCH(request(5));

    expect(response.status).toBe(200);
    expect(mockUpdateSubscription).toHaveBeenCalledTimes(1);
    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      "sub_team",
      expect.objectContaining({
        items: [{ id: "si_team", quantity: 5 }],
        proration_behavior: "create_prorations",
      }),
    );
    expect(mockUpdateSubscription.mock.calls[0][1]).not.toHaveProperty(
      "add_invoice_items",
    );
  });

  it("PATCH gives up seats that were bought before their webhook arrived", async () => {
    const line = (amount: number, quantity: number) => ({
      amount,
      quantity,
      pricing: { price_details: { price: "price_team" } },
      parent: { subscription_item_details: { proration: true } },
      period: { start: NOW_SECONDS, end: PERIOD_END },
    });
    mockListInvoices.mockReturnValue([
      {
        id: "in_increase",
        billing_reason: "subscription_update",
        lines: { data: [line(-8_000, 3), line(16_000, 6)] },
      },
    ] as never);
    const vacant: Awaited<ReturnType<typeof getVacantSeats>> = [];
    mockAddSeats.mockImplementation(async (_orgId, invoiceId, added) => {
      for (let i = 0; i < added.seats; i++) {
        vacant.push({
          id: `${invoiceId}_${i}`,
          allocationPoints: added.allocationPoints,
          remainingPoints: added.allocationPoints,
          refreshesAtMs: 0,
          usedUntilMs: NOW_SECONDS * 1000,
        });
      }
    });
    mockGetVacantSeats.mockImplementation(async () => vacant);

    const response = await PATCH(request(5));

    expect(response.status).toBe(200);
    expect(vacant).toHaveLength(3);
    expect(mockRemoveSeats).toHaveBeenCalledWith("org_team", [vacant[0]]);
  });

  it("PATCH changes nothing when recent seat purchases are unreadable", async () => {
    mockListInvoices.mockImplementation(() => {
      throw new Error("Stripe unavailable");
    });
    jest.spyOn(console, "error").mockImplementation(() => {});

    const response = await PATCH(request(5));

    expect(response.status).toBe(500);
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  describe("when a removed member had already used the vacant seat", () => {
    // Half the allowance used in a third of the month: 5 of the 20 days left
    // are withheld from the $26.67 credit.
    const seat = {
      id: "seat_half",
      allocationPoints: 400_000,
      remainingPoints: 200_000,
      refreshesAtMs: 0,
      usedUntilMs: NOW_SECONDS * 1000,
    };
    const adjustment = { type: "seat_usage_adjustment" };

    beforeEach(() => {
      // The two invited seats keep the ones with nothing left.
      mockGetVacantSeats.mockResolvedValue([
        { ...seat, id: "seat_empty_1", remainingPoints: 0 },
        seat,
        { ...seat, id: "seat_empty_2", remainingPoints: 0 },
      ]);
      mockCreatePreview.mockResolvedValue({
        amount_due: 0,
        starting_balance: 0,
        lines: {
          data: [
            { amount: -16_000, period: { start: NOW_SECONDS } },
            { amount: 13_333, period: { start: NOW_SECONDS } },
            // Still pending from an earlier reduction.
            { amount: -9_000, period: { start: PERIOD_START } },
          ],
        },
      } as never);
    });

    it("PATCH withholds the used part of Stripe's credit in the same update", async () => {
      const steps: string[] = [];
      mockRemoveSeats.mockImplementation(async () => {
        steps.push("remove");
        return true;
      });
      mockUpdateSubscription.mockImplementation((async () => {
        steps.push("stripe");
        return { latest_invoice: null };
      }) as never);
      mockListInvoiceItems.mockResolvedValue({
        data: [
          { id: "ii_proration", metadata: {} },
          { id: "ii_adjustment", metadata: adjustment },
        ],
      } as never);

      const response = await PATCH(request(5));

      expect(response.status).toBe(200);
      expect(mockUpdateSubscription).toHaveBeenCalledWith("sub_team", {
        items: [{ id: "si_team", quantity: 5 }],
        proration_behavior: "create_prorations",
        proration_date: NOW_SECONDS,
        add_invoice_items: [
          {
            quantity: 1,
            discountable: false,
            metadata: adjustment,
            price_data: {
              currency: "usd",
              product: "prod_team",
              unit_amount: 667,
            },
            period: {
              start: { type: "timestamp", timestamp: NOW_SECONDS },
              end: { type: "timestamp", timestamp: PERIOD_END },
            },
          },
        ],
      });
      expect(mockRemoveSeats).toHaveBeenCalledWith("org_team", [seat]);
      expect(steps).toEqual(["remove", "stripe"]);
      expect(mockRestoreSeats).not.toHaveBeenCalled();
      expect(mockUpdateInvoiceItem).toHaveBeenCalledWith("ii_adjustment", {
        description: "Included usage already used on removed seats",
      });
      expect(teamLock.release).toHaveBeenCalledTimes(1);
    });

    it("POST previews the same split without credits from an earlier change", async () => {
      const response = await POST(request(5));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        proratedCredit: 20,
        usedSeatAllowance: 6.67,
        proratedPerSeat: 26.67,
      });
      expect(mockRemoveSeats).not.toHaveBeenCalled();
    });

    it("PATCH credits a full seat when a member who has not started takes the used one", async () => {
      let vacant = [seat];
      mockTakeSeats.mockImplementation(async (_orgId, userIds) => {
        if (userIds.includes("user_m3")) vacant = [];
      });
      mockGetVacantSeats.mockImplementation(async () => vacant);

      const response = await PATCH(request(5));

      expect(response.status).toBe(200);
      expect(mockUpdateSubscription.mock.calls[0][1]).not.toHaveProperty(
        "add_invoice_items",
      );
      expect(mockRemoveSeats).toHaveBeenCalledWith("org_team", []);
    });

    it("PATCH changes nothing when usage moved after pricing", async () => {
      mockRemoveSeats.mockResolvedValue(false);

      const response = await PATCH(request(5));

      expect(response.status).toBe(409);
      expect(mockUpdateSubscription).not.toHaveBeenCalled();
    });

    it.each([
      { name: "definite rejection", statusCode: 400, restored: true },
      // The seats may be gone, and the same usage must not be deducted twice.
      { name: "unknown outcome", statusCode: undefined, restored: false },
    ])(
      "PATCH restores the usage after a $name: $restored",
      async ({ statusCode, restored }) => {
        mockUpdateSubscription.mockRejectedValue(
          Object.assign(new Error("Stripe error"), { statusCode }),
        );
        jest.spyOn(console, "error").mockImplementation(() => {});

        const response = await PATCH(request(5));

        expect(response.status).toBe(500);
        expect(mockRestoreSeats.mock.calls).toEqual(
          restored ? [["org_team", [seat]]] : [],
        );
        expect(teamLock.release).toHaveBeenCalledTimes(1);
      },
    );

    it("PATCH reports a completed reduction even when labeling it fails", async () => {
      mockListInvoiceItems.mockRejectedValue(new Error("Stripe unavailable"));
      jest.spyOn(console, "error").mockImplementation(() => {});

      const response = await PATCH(request(5));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        newQuantity: 5,
      });
    });

    it.each([
      ["POST", POST],
      ["PATCH", PATCH],
    ])(
      "%s refuses to price the credit when usage is unreadable",
      async (_, handler) => {
        mockGetVacantSeats.mockRejectedValue(new Error("Redis unavailable"));
        jest.spyOn(console, "error").mockImplementation(() => {});

        const response = await handler(request(5));

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
          error: "Unable to calculate the seat credit. Please try again.",
        });
        expect(mockUpdateSubscription).not.toHaveBeenCalled();
      },
    );
  });

  it("POST shows what adding a seat collects while a reduction credit is pending", async () => {
    // The pending credit waits for the renewal, so it does not cover this.
    mockCreatePreview.mockResolvedValue({
      amount_due: 0,
      starting_balance: -500,
      total: -6_333,
      lines: {
        data: [
          { amount: -16_000, period: { start: NOW_SECONDS } },
          {
            amount: 18_667,
            discount_amounts: [{ amount: 0 }],
            period: { start: NOW_SECONDS },
          },
          { amount: -9_000, period: { start: PERIOD_START } },
        ],
      },
    } as never);

    const response = await POST(request(7));

    await expect(response.json()).resolves.toMatchObject({
      isIncrease: true,
      totalDue: 21.67,
      proratedCredit: 0,
      // Two thirds of the month is left, so a new seat gets two thirds of $40.
      newSeatAllowance: 26.67,
      fullSeatAllowance: 40,
    });
  });

  it.each([
    {
      name: "another team change holds the lock",
      lock: async () => null,
      status: 409,
    },
    {
      name: "the lock service is down",
      lock: async () => {
        throw new TeamInvitationLockUnavailableError();
      },
      status: 503,
    },
  ])("PATCH changes nothing while $name", async ({ lock, status }) => {
    mockAcquireLock.mockImplementation(lock);

    const response = await PATCH(request(5));

    expect(response.status).toBe(status);
    expect(mockListMemberships).not.toHaveBeenCalled();
    expect(mockUpdateSubscription).not.toHaveBeenCalled();
  });

  it.each([
    { list: "membership", failMembers: true },
    { list: "invitation", failMembers: false },
  ])(
    "PATCH does not change the subscription when a later $list page fails",
    async ({ failMembers }) => {
      const failure = { page: 1, error: new Error("WorkOS page unavailable") };
      if (failMembers) {
        mockListMemberships.mockImplementation(
          workosList(membersAcrossPages, failure) as never,
        );
      } else {
        mockListInvitations.mockImplementation(
          workosList(invitationsAcrossPages, failure) as never,
        );
      }
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      try {
        const response = await PATCH(request(4));

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
          error: "WorkOS page unavailable",
        });
        expect(mockUpdateSubscription).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it("POST uses subscription item current_period_end instead of drifting anchor calculation", async () => {
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: "sub_team",
          billing_cycle_anchor: PERIOD_START - 31 * DAY_SECONDS,
          default_payment_method: null,
          items: {
            data: [
              {
                id: "si_team",
                quantity: SUBSCRIBED_SEATS,
                current_period_start: PERIOD_START,
                current_period_end: PERIOD_END,
                price: { id: "price_team" },
              },
            ],
          },
        },
      ],
    } as never);
    mockCreatePreview.mockResolvedValue({
      amount_due: 2_667,
      starting_balance: 0,
      total: 2_667,
      lines: {
        data: [
          {
            amount: 2_667,
            discount_amounts: [{ amount: 0 }],
            period: { start: NOW_SECONDS },
          },
        ],
      },
    } as never);

    const response = await POST(request(7));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      isIncrease: true,
      currentPeriodEnd: PERIOD_END,
    });
  });

  it("PATCH seat increase expands invoice payments payment_intent (Stripe v22) when paid", async () => {
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_team",
      latest_invoice: "in_seat_add_paid",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_seat_add_paid",
      status: "paid",
      hosted_invoice_url: "https://invoice.stripe.com/i/paid",
    } as never);

    const response = await PATCH(request(8));

    expect(mockRetrieveInvoice).toHaveBeenCalledWith("in_seat_add_paid", {
      expand: ["payments.data.payment.payment_intent"],
    });
    expect(mockFinalizeInvoice).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      message: "Successfully added 2 seats. Your new total is 8 seats.",
      newQuantity: 8,
    });
  });

  it("PATCH seat increase finalizes draft invoice and detects requires_action via invoice.payments", async () => {
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_team",
      latest_invoice: "in_seat_add_3ds",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_seat_add_3ds",
      status: "draft",
      hosted_invoice_url: "https://invoice.stripe.com/i/draft",
    } as never);
    mockFinalizeInvoice.mockResolvedValue({
      id: "in_seat_add_3ds",
      status: "open",
      hosted_invoice_url: "https://invoice.stripe.com/i/3ds",
      payments: {
        data: [
          {
            is_default: true,
            payment: {
              type: "payment_intent",
              payment_intent: {
                id: "pi_seat_add_3ds",
                status: "requires_action",
              },
            },
          },
        ],
      },
    } as never);

    const response = await PATCH(request(7));

    expect(mockRetrieveInvoice).toHaveBeenCalledWith("in_seat_add_3ds", {
      expand: ["payments.data.payment.payment_intent"],
    });
    expect(mockFinalizeInvoice).toHaveBeenCalledWith("in_seat_add_3ds", {
      expand: ["payments.data.payment.payment_intent"],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: false,
      requiresPayment: true,
      invoiceUrl: "https://invoice.stripe.com/i/3ds",
      message:
        "Payment requires additional authentication. Please complete the verification.",
    });
  });

  it("PATCH seat increase returns payment attention response for unpaid invoice without requires_action", async () => {
    mockUpdateSubscription.mockResolvedValue({
      id: "sub_team",
      latest_invoice: "in_seat_add_open",
    } as never);
    mockRetrieveInvoice.mockResolvedValue({
      id: "in_seat_add_open",
      status: "open",
      hosted_invoice_url: "https://invoice.stripe.com/i/open",
      payments: {
        data: [
          {
            is_default: true,
            payment: {
              type: "payment_intent",
              payment_intent: {
                id: "pi_seat_add_open",
                status: "requires_payment_method",
              },
            },
          },
        ],
      },
    } as never);

    const response = await PATCH(request(7));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: false,
      requiresPayment: true,
      invoiceUrl: "https://invoice.stripe.com/i/open",
      message: "Payment requires attention. Please complete payment.",
    });
  });
});
