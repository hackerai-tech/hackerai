import {
  resolveBillingBackedEntitlement,
  type BillingBackedEntitlement,
  type BillingEntitlementClients,
} from "@/lib/auth/billing-backed-entitlements";
import { selfHostedPlan } from "@/lib/auth/entitlements";

export type AgentEntitlementClients = BillingEntitlementClients;

export type CurrentAgentEntitlementContext = BillingBackedEntitlement;

/**
 * Reloads the billing-backed entitlement context used immediately before an
 * Auto review approval. Any lookup failure propagates so the caller fails
 * closed to the human approval path.
 *
 * The Convex adapter does not return each subscription's customer, so this
 * path relies on the provider query scoping and rejects contradicting records.
 */
export async function resolveCurrentAgentEntitlementContext(
  input: { userId: string; organizationId?: string },
  clients: AgentEntitlementClients,
): Promise<CurrentAgentEntitlementContext> {
  // Match run admission, which gives Free tokens the self-hosted plan. The
  // organization is echoed so revalidation compares equal to the run start.
  const selfHostedTier = selfHostedPlan();
  if (selfHostedTier) {
    return input.organizationId
      ? { subscription: selfHostedTier, organizationId: input.organizationId }
      : { subscription: selfHostedTier };
  }
  return resolveBillingBackedEntitlement(input, clients, {
    verification: "scoped_query",
  });
}
