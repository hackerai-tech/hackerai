import {
  hasActiveOrganizationMembership,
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
  // Match run admission, which gives Free tokens the self-hosted plan.
  // Organization-bound work still needs an active membership, as on billed
  // deployments; without one the organization is dropped so the caller sees a
  // changed context.
  const selfHostedTier = selfHostedPlan();
  if (selfHostedTier) {
    const { userId, organizationId } = input;
    return organizationId &&
      (await hasActiveOrganizationMembership(
        { userId, organizationId },
        clients,
        "scoped_query",
      ))
      ? { subscription: selfHostedTier, organizationId }
      : { subscription: selfHostedTier };
  }
  return resolveBillingBackedEntitlement(input, clients, {
    verification: "scoped_query",
  });
}
