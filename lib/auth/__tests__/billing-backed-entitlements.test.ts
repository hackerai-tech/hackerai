import {
  resolveBillingBackedEntitlement,
  type BillingEntitlementClients,
  type BillingSubscriptionRecord,
} from "@/lib/auth/billing-backed-entitlements";

const USER = "user_1";
const ORG = "org_1";
const CUSTOMER = "cus_1";

const membership = (overrides: Record<string, unknown> = {}) => ({
  userId: USER,
  organizationId: ORG,
  status: "active",
  ...overrides,
});

const proPlusSubscription = (
  overrides: Partial<BillingSubscriptionRecord> & Record<string, unknown> = {},
): BillingSubscriptionRecord => {
  const subscription = {
    id: "sub_1",
    status: "active",
    customer: CUSTOMER,
    metadata: { workOSOrganizationId: ORG },
    cancel_at_period_end: false,
    items: { data: [{ price: { lookup_key: "pro-plus-monthly-plan" } }] },
    ...overrides,
  };
  return subscription;
};

function createClients({
  memberships = [membership()],
  stripeCustomerId = CUSTOMER,
  subscriptions = [proPlusSubscription()],
}: {
  memberships?: unknown[];
  stripeCustomerId?: string | null;
  subscriptions?: BillingSubscriptionRecord[];
} = {}) {
  return {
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
        list: jest.fn(async () => ({ data: subscriptions, has_more: false })),
      },
    },
  } satisfies BillingEntitlementClients;
}

const resolve = (clients: BillingEntitlementClients) =>
  resolveBillingBackedEntitlement(
    { userId: USER, organizationId: ORG },
    clients,
  );

describe("resolveBillingBackedEntitlement with exact verification", () => {
  it("recovers Pro+ for the member's organization customer", async () => {
    const clients = createClients();

    await expect(resolve(clients)).resolves.toEqual({
      subscription: "pro-plus",
      organizationId: ORG,
    });
    expect(
      clients.workos.userManagement.listOrganizationMemberships,
    ).toHaveBeenCalledWith({
      userId: USER,
      organizationId: ORG,
      statuses: ["active"],
    });
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledWith({
      customer: CUSTOMER,
      status: "all",
      limit: 100,
    });
  });

  it("keeps access through the paid period after cancellation is scheduled", async () => {
    const clients = createClients({
      subscriptions: [proPlusSubscription({ cancel_at_period_end: true })],
    });

    await expect(resolve(clients)).resolves.toMatchObject({
      subscription: "pro-plus",
    });
  });

  it.each([
    ["past_due", "pro-plus"],
    ["trialing", "pro-plus"],
    ["canceled", "free"],
    ["incomplete", "free"],
    ["incomplete_expired", "free"],
    ["unpaid", "free"],
    ["paused", "free"],
  ])("resolves a %s subscription as %s", async (status, subscription) => {
    const clients = createClients({
      subscriptions: [proPlusSubscription({ status })],
    });

    await expect(resolve(clients)).resolves.toMatchObject({ subscription });
  });

  it.each([
    ["no active membership", []],
    [
      "another organization's membership",
      [membership({ organizationId: "org_2" })],
    ],
    ["another user's membership", [membership({ userId: "user_2" })]],
    ["an inactive membership", [membership({ status: "inactive" })]],
    ["a membership without identifiers", [{}]],
  ])(
    "does not consult billing for %s",
    async (_case, memberships: unknown[]) => {
      const clients = createClients({ memberships });

      await expect(resolve(clients)).resolves.toEqual({ subscription: "free" });
      expect(
        clients.workos.organizations.getOrganization,
      ).not.toHaveBeenCalled();
      expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
    },
  );

  it("does not resolve an unscoped session from billing", async () => {
    const clients = createClients();

    await expect(
      resolveBillingBackedEntitlement({ userId: USER }, clients),
    ).resolves.toEqual({
      subscription: "free",
    });
    expect(
      clients.workos.userManagement.listOrganizationMemberships,
    ).not.toHaveBeenCalled();
  });

  it("stays free when the organization has no linked Stripe customer", async () => {
    const clients = createClients({ stripeCustomerId: null });

    await expect(resolve(clients)).resolves.toEqual({
      subscription: "free",
      organizationId: ORG,
    });
    expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it.each([
    ["another customer", { customer: "cus_other" }],
    ["an expanded other customer", { customer: { id: "cus_other" } }],
    ["no customer", { customer: undefined }],
    ["another organization", { metadata: { workOSOrganizationId: "org_2" } }],
  ])(
    "ignores a subscription that belongs to %s",
    async (_case, overrides: Partial<BillingSubscriptionRecord>) => {
      const clients = createClients({
        subscriptions: [proPlusSubscription(overrides)],
      });

      await expect(resolve(clients)).resolves.toMatchObject({
        subscription: "free",
      });
    },
  );

  it("accepts a legacy subscription without organization metadata", async () => {
    const clients = createClients({
      subscriptions: [proPlusSubscription({ metadata: {} })],
    });

    await expect(resolve(clients)).resolves.toMatchObject({
      subscription: "pro-plus",
    });
  });

  it("propagates a Stripe failure instead of resolving free", async () => {
    const clients = createClients();
    clients.stripe.subscriptions.list.mockRejectedValueOnce(
      new Error("Stripe unavailable"),
    );

    await expect(resolve(clients)).rejects.toThrow("Stripe unavailable");
  });
});
