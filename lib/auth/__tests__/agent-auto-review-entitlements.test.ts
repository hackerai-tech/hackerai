import { resolveCurrentAgentEntitlementContext } from "@/lib/auth/agent-auto-review-entitlements";
import { HACKERAI_PRO_20_MONTHLY_PRICE_ID } from "@/lib/billing/included-usage";

type Clients = NonNullable<
  Parameters<typeof resolveCurrentAgentEntitlementContext>[1]
>;

const createClients = ({
  memberships = [{}],
  stripeCustomerId = "cus_1",
  subscriptions = [],
}: {
  memberships?: unknown[];
  stripeCustomerId?: string | null;
  subscriptions?: Array<{
    id?: string;
    status: string;
    customer?: string;
    items: {
      data: Array<{
        price?: { id?: string; lookup_key?: string | null; product?: string };
      }>;
    };
  }>;
} = {}) =>
  ({
    workos: {
      userManagement: {
        listOrganizationMemberships: jest.fn(async () => ({
          data: memberships,
        })),
      },
      organizations: {
        getOrganization: jest.fn(async () => ({ stripeCustomerId })),
      },
    },
    stripe: {
      subscriptions: {
        list: jest.fn(async () => ({
          data: subscriptions.map((subscription, index) => ({
            id: subscription.id ?? `sub_${index}`,
            ...subscription,
          })),
          has_more: false,
        })),
      },
    },
  }) satisfies Clients;

describe("getCurrentAgentEntitlementContext on a deployment without Stripe", () => {
  const billedKey = process.env.STRIPE_SECRET_KEY;
  afterEach(() => {
    process.env.STRIPE_SECRET_KEY = billedKey;
    delete process.env.SELF_HOSTED_PLAN;
    delete process.env.SELF_HOSTED_MODE;
  });

  // Admission gives Free tokens this plan, so a differing answer here cancels
  // the run as an authorization mismatch after a user reply or approval.
  it("revalidates as the self-hosted plan without billing lookups", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.SELF_HOSTED_PLAN = "pro";
    process.env.SELF_HOSTED_MODE = "true";
    const clients = createClients();

    await expect(
      resolveCurrentAgentEntitlementContext({ userId: "user_1" }, clients),
    ).resolves.toEqual({ subscription: "pro" });
    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).resolves.toEqual({ subscription: "pro", organizationId: "org_1" });
    expect(clients.workos.organizations.getOrganization).not.toHaveBeenCalled();
    expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("drops the organization once the user is no longer a member", async () => {
    // Queued organization work must not dispatch for a removed member.
    delete process.env.STRIPE_SECRET_KEY;
    process.env.SELF_HOSTED_PLAN = "pro";
    process.env.SELF_HOSTED_MODE = "true";

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        createClients({ memberships: [] }),
      ),
    ).resolves.toEqual({ subscription: "pro" });
  });

  it("keeps billing truth when only the Stripe key is missing", async () => {
    delete process.env.STRIPE_SECRET_KEY;

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1" },
        createClients(),
      ),
    ).resolves.toEqual({ subscription: "free" });
  });
});

describe("getCurrentAgentEntitlementContext", () => {
  it("keeps an unscoped run on the free entitlement", async () => {
    const clients = createClients();

    await expect(
      resolveCurrentAgentEntitlementContext({ userId: "user_1" }, clients),
    ).resolves.toEqual({ subscription: "free" });
    expect(
      clients.workos.userManagement.listOrganizationMemberships,
    ).not.toHaveBeenCalled();
  });

  it("fails the comparison context when organization membership was removed", async () => {
    const clients = createClients({ memberships: [] });

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).resolves.toEqual({ subscription: "free" });
  });

  it("resolves the highest current eligible Stripe-backed tier", async () => {
    const clients = createClients({
      subscriptions: [
        {
          status: "active",
          items: {
            data: [{ price: { lookup_key: "pro-monthly-plan" } }],
          },
        },
        {
          status: "trialing",
          items: {
            data: [{ price: { lookup_key: "ultra-yearly-plan" } }],
          },
        },
        {
          status: "canceled",
          items: {
            data: [{ price: { lookup_key: "team-yearly-plan" } }],
          },
        },
      ],
    });

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).resolves.toEqual({
      subscription: "ultra",
      organizationId: "org_1",
    });
  });

  it("recognizes the grandfathered Pro price without a lookup key", async () => {
    const clients = createClients({
      subscriptions: [
        {
          status: "active",
          items: {
            data: [
              {
                price: {
                  id: HACKERAI_PRO_20_MONTHLY_PRICE_ID,
                  lookup_key: null,
                },
              },
            ],
          },
        },
      ],
    });

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).resolves.toEqual({ subscription: "pro", organizationId: "org_1" });
  });

  it("does not grant Pro for an unrecognized price without a lookup key", async () => {
    const clients = createClients({
      subscriptions: [
        {
          status: "active",
          items: {
            data: [{ price: { id: "price_unknown", lookup_key: null } }],
          },
        },
      ],
    });

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).resolves.toEqual({ subscription: "free", organizationId: "org_1" });
  });

  it.each([
    ["trialing", "prod_Swj3ieGCSAzTtj", "pro"],
    ["active", "prod_Swj3ieGCSAzTtj", "pro"],
    ["canceled", "prod_Swj3ieGCSAzTtj", "free"],
    ["trialing", "prod_unknown", "free"],
  ])(
    "resolves a lookup-less legacy price with %s status on %s as %s",
    async (status, product, subscription) => {
      const clients = createClients({
        subscriptions: [
          {
            status,
            items: {
              data: [
                {
                  price: {
                    id: "price_legacy_yearly",
                    lookup_key: null,
                    product,
                  },
                },
              ],
            },
          },
        ],
      });
      await expect(
        resolveCurrentAgentEntitlementContext(
          { userId: "user_1", organizationId: "org_1" },
          clients,
        ),
      ).resolves.toEqual({ subscription, organizationId: "org_1" });
    },
  );

  it.each([
    [
      "a membership naming another organization",
      { memberships: [{ organizationId: "org_2" }] },
    ],
    [
      "a subscription for another customer",
      {
        subscriptions: [
          {
            status: "active",
            customer: "cus_other",
            items: { data: [{ price: { lookup_key: "ultra-monthly-plan" } }] },
          },
        ],
      },
    ],
  ])(
    "does not approve from %s even though the query was scoped",
    async (_case, overrides) => {
      const clients = createClients(overrides);

      await expect(
        resolveCurrentAgentEntitlementContext(
          { userId: "user_1", organizationId: "org_1" },
          clients,
        ),
      ).resolves.toMatchObject({ subscription: "free" });
    },
  );

  it("propagates provider failures so automatic approval fails closed", async () => {
    const clients = createClients();
    clients.workos.userManagement.listOrganizationMemberships = jest.fn(
      async () => {
        throw new Error("WorkOS unavailable");
      },
    );

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).rejects.toThrow("WorkOS unavailable");
  });

  it("checks later Stripe pages before resolving the current tier", async () => {
    const clients = createClients();
    clients.stripe.subscriptions.list = jest
      .fn()
      .mockResolvedValueOnce({
        data: [
          {
            id: "sub_page_1",
            status: "canceled",
            items: { data: [] },
          },
        ],
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: "sub_page_2",
            status: "active",
            items: {
              data: [{ price: { lookup_key: "pro-plus-monthly-plan" } }],
            },
          },
        ],
        has_more: false,
      });

    await expect(
      resolveCurrentAgentEntitlementContext(
        { userId: "user_1", organizationId: "org_1" },
        clients,
      ),
    ).resolves.toEqual({
      subscription: "pro-plus",
      organizationId: "org_1",
    });
    expect(clients.stripe.subscriptions.list).toHaveBeenNthCalledWith(2, {
      customer: "cus_1",
      status: "all",
      limit: 100,
      starting_after: "sub_page_1",
    });
  });
});
