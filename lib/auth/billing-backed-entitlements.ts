import { planLookupKeyToTier } from "@/lib/analytics/paid-funnel";
import { HACKERAI_PRO_20_MONTHLY_PRICE_ID } from "@/lib/billing/included-usage";
import type { SubscriptionTier } from "@/types";

// A canceled-at-period-end subscription stays "active" until the paid period
// ends, so it keeps access. Delinquent statuses do not restore paid resources;
// the webhook's credit hold and every downstream gate use the same boundary.
export const isBillingEntitlementSubscriptionStatus = (
  status: string,
): boolean => status === "active" || status === "trialing";

// Legacy annual Pro prices have no lookup key. Their Stripe product still
// identifies the tier; never infer paid access from an arbitrary product name.
const HACKERAI_PRO_PRODUCT_ID = "prod_Swj3ieGCSAzTtj";

const TIER_RANK: Record<SubscriptionTier, number> = {
  free: 0,
  pro: 1,
  "pro-plus": 2,
  team: 3,
  ultra: 4,
};

export type BillingSubscriptionRecord = {
  id: string;
  status: string;
  customer?: string | { id: string } | null;
  metadata?: Record<string, string> | null;
  items: {
    data: Array<{
      price?: {
        id?: string;
        lookup_key?: string | null;
        product?: string;
      } | null;
    }>;
  };
};

export type BillingEntitlementClients = {
  workos: {
    userManagement: {
      listOrganizationMemberships(input: {
        userId: string;
        organizationId: string;
        statuses: ["active"];
      }): Promise<{ data: unknown[] }>;
    };
    organizations: {
      getOrganization(organizationId: string): Promise<{
        stripeCustomerId?: string | null;
      }>;
    };
  };
  stripe: {
    subscriptions: {
      list(input: {
        customer: string;
        status: "all";
        limit: number;
        starting_after?: string;
      }): Promise<{
        has_more: boolean;
        data: BillingSubscriptionRecord[];
      }>;
    };
  };
};

/**
 * `exact` requires each provider record to identify the requested user,
 * organization and Stripe customer. `scoped_query` trusts the provider query
 * filters and rejects only records that contradict them; it exists for callers
 * whose adapters do not yet return those identifiers.
 */
export type BillingRecordVerification = "exact" | "scoped_query";

export type BillingBackedEntitlement = {
  subscription: SubscriptionTier;
  organizationId?: string;
};

const fieldMatches = (
  record: Record<string, unknown>,
  field: string,
  expected: string,
  verification: BillingRecordVerification,
) =>
  record[field] === expected ||
  (verification === "scoped_query" && record[field] === undefined);

function isRequestedActiveMembership(
  membership: unknown,
  userId: string,
  organizationId: string,
  verification: BillingRecordVerification,
): boolean {
  if (!membership || typeof membership !== "object") return false;
  const record = membership as Record<string, unknown>;
  return (
    fieldMatches(record, "userId", userId, verification) &&
    fieldMatches(record, "organizationId", organizationId, verification) &&
    fieldMatches(record, "status", "active", verification)
  );
}

function belongsToOrganizationCustomer(
  subscription: BillingSubscriptionRecord,
  stripeCustomerId: string,
  organizationId: string,
  verification: BillingRecordVerification,
): boolean {
  const customerId =
    typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer?.id;
  if (customerId !== stripeCustomerId) {
    if (verification === "exact" || customerId !== undefined) return false;
  }
  // Checkout records the WorkOS organization on the subscription. Legacy
  // subscriptions may lack it, but one naming another organization is never
  // evidence for this one.
  const namedOrganizationId = subscription.metadata?.workOSOrganizationId;
  return (
    namedOrganizationId === undefined || namedOrganizationId === organizationId
  );
}

function priceTier(
  price: BillingSubscriptionRecord["items"]["data"][number]["price"],
): SubscriptionTier | null {
  return (
    planLookupKeyToTier(price?.lookup_key ?? undefined) ??
    (price?.id === HACKERAI_PRO_20_MONTHLY_PRICE_ID ||
    price?.product === HACKERAI_PRO_PRODUCT_ID
      ? "pro"
      : null)
  );
}

/** Whether WorkOS reports the user as an active member of the organization. */
export async function hasActiveOrganizationMembership(
  { userId, organizationId }: { userId: string; organizationId: string },
  clients: Pick<BillingEntitlementClients, "workos">,
  verification: BillingRecordVerification = "exact",
): Promise<boolean> {
  const memberships =
    await clients.workos.userManagement.listOrganizationMemberships({
      userId,
      organizationId,
      statuses: ["active"],
    });
  return memberships.data.some((membership) =>
    isRequestedActiveMembership(
      membership,
      userId,
      organizationId,
      verification,
    ),
  );
}

/**
 * Resolves the paid tier from billing truth: an active WorkOS membership in the
 * organization, that organization's linked Stripe customer and its current
 * eligible subscriptions. Provider failures propagate so callers fail closed.
 */
export async function resolveBillingBackedEntitlement(
  { userId, organizationId }: { userId: string; organizationId?: string },
  clients: BillingEntitlementClients,
  { verification = "exact" }: { verification?: BillingRecordVerification } = {},
): Promise<BillingBackedEntitlement> {
  if (!organizationId) return { subscription: "free" };

  if (
    !(await hasActiveOrganizationMembership(
      { userId, organizationId },
      clients,
      verification,
    ))
  ) {
    return { subscription: "free" };
  }

  const organization =
    await clients.workos.organizations.getOrganization(organizationId);
  const stripeCustomerId = organization.stripeCustomerId;
  if (!stripeCustomerId) {
    return { subscription: "free", organizationId };
  }

  let subscription: SubscriptionTier = "free";
  let startingAfter: string | undefined;
  do {
    const page = await clients.stripe.subscriptions.list({
      customer: stripeCustomerId,
      status: "all",
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const candidate of page.data) {
      if (!isBillingEntitlementSubscriptionStatus(candidate.status)) continue;
      if (
        !belongsToOrganizationCustomer(
          candidate,
          stripeCustomerId,
          organizationId,
          verification,
        )
      ) {
        continue;
      }
      for (const item of candidate.items.data) {
        const tier = priceTier(item.price);
        if (tier && TIER_RANK[tier] > TIER_RANK[subscription]) {
          subscription = tier;
        }
      }
    }
    if (!page.has_more) break;
    const lastSubscriptionId = page.data.at(-1)?.id;
    if (!lastSubscriptionId || lastSubscriptionId === startingAfter) {
      throw new Error("Stripe subscription pagination did not advance");
    }
    startingAfter = lastSubscriptionId;
  } while (true);

  return { subscription, organizationId };
}
