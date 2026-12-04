import { stripe } from "@/app/api/stripe";
import { workos } from "@/app/api/workos";
import {
  resolveBillingBackedEntitlement,
  type BillingEntitlementClients,
} from "@/lib/auth/billing-backed-entitlements";
import {
  parseRecoveryRecord,
  RECOVERED_TTL_SECONDS,
  recoveryRecordKey,
  type RecoveryRecord,
} from "@/lib/auth/entitlement-recovery-record";
import { logger } from "@/lib/logger";
import { createRedisClient } from "@/lib/rate-limit/redis";
import type { SubscriptionTier } from "@/types";

/**
 * WorkOS issues paid entitlements in the AuthKit token from its Stripe sync.
 * When that sync is stale, a paying member would otherwise stay Free in both
 * the UI and API authorization. This module is the one place that upgrades a
 * Free token from billing truth, so `/api/entitlements` and server
 * authorization always read the same record.
 *
 * Records live in Redis, keyed by user and organization, and only server code
 * writes them after verifying the membership, organization customer and an
 * eligible subscription. Convex upload actions read the same verified record
 * (entitlement-recovery-record.ts). The tradeoff is bounded staleness instead
 * of a provider lookup per request: cancellation, refund or membership removal
 * can keep a recovered tier for up to RECOVERED_TTL_SECONDS, and a new purchase
 * can wait up to that long for API authorization unless `/api/entitlements`
 * rechecks it first (at most once per ENTITLEMENT_API_RECHECK_MS).
 */
const VERIFIED_FREE_TTL_SECONDS = 10 * 60;
// Provider failures fail closed, then wait before another lookup.
const LOOKUP_FAILURE_TTL_SECONDS = 60;
const LOOKUP_TIMEOUT_MS = 5_000;

/** `/api/entitlements` rechecks billing when its shared record is older. */
export const ENTITLEMENT_API_RECHECK_MS = 60_000;

export type EntitlementRecoveryStore = {
  get(key: string): Promise<unknown>;
  set(
    key: string,
    value: RecoveryRecord,
    opts: { ex: number },
  ): Promise<unknown>;
};

export type EntitlementRecoveryDeps = {
  store: EntitlementRecoveryStore | null;
  clients: BillingEntitlementClients;
  now: () => number;
  lookupTimeoutMs: number;
};

const billingClients: BillingEntitlementClients = {
  workos: {
    userManagement: {
      listOrganizationMemberships: async (input) => {
        const memberships =
          await workos.userManagement.listOrganizationMemberships(input);
        return { data: memberships.data };
      },
    },
    organizations: {
      getOrganization: async (organizationId) => {
        const organization =
          await workos.organizations.getOrganization(organizationId);
        return { stripeCustomerId: organization.stripeCustomerId };
      },
    },
  },
  stripe: {
    subscriptions: {
      list: async (input) => {
        const page = await stripe.subscriptions.list(input);
        return {
          has_more: page.has_more,
          data: page.data.map((subscription) => ({
            id: subscription.id,
            status: subscription.status,
            customer:
              typeof subscription.customer === "string"
                ? subscription.customer
                : subscription.customer.id,
            metadata: subscription.metadata,
            items: {
              data: subscription.items.data.map((item) => ({
                price: {
                  id: item.price.id,
                  lookup_key: item.price.lookup_key,
                  product:
                    typeof item.price.product === "string"
                      ? item.price.product
                      : item.price.product?.id,
                },
              })),
            },
          })),
        };
      },
    },
  },
};

const defaultDeps = (): EntitlementRecoveryDeps => ({
  store: createRedisClient(),
  clients: billingClients,
  now: Date.now,
  lookupTimeoutMs: LOOKUP_TIMEOUT_MS,
});

// One billing lookup per user and organization per server instance at a time.
const inflightLookups = new Map<string, Promise<SubscriptionTier>>();

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Billing entitlement lookup timed out")),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function lookupAndRecord(
  key: string,
  userId: string,
  organizationId: string,
  store: EntitlementRecoveryStore,
  deps: EntitlementRecoveryDeps,
): Promise<SubscriptionTier> {
  let record: RecoveryRecord;
  try {
    const resolved = await withTimeout(
      resolveBillingBackedEntitlement(
        { userId, organizationId },
        deps.clients,
        { verification: "exact" },
      ),
      deps.lookupTimeoutMs,
    );
    record = {
      tier: resolved.subscription,
      checkedAt: deps.now(),
      outcome: "verified",
    };
  } catch (error) {
    logger.warn("Billing entitlement recovery lookup failed", {
      event: "auth.billing_entitlement_recovery_failed",
      error_name: error instanceof Error ? error.name : typeof error,
    });
    record = { tier: "free", checkedAt: deps.now(), outcome: "lookup_failed" };
  }

  const ttl =
    record.outcome === "lookup_failed"
      ? LOOKUP_FAILURE_TTL_SECONDS
      : record.tier === "free"
        ? VERIFIED_FREE_TTL_SECONDS
        : RECOVERED_TTL_SECONDS;
  try {
    await store.set(key, record, { ex: ttl });
  } catch (error) {
    // Server authorization and Convex read only the shared record. Returning a
    // tier it does not hold would let the UI grant access they then refuse.
    logger.warn("Billing entitlement recovery record write failed", {
      event: "auth.billing_entitlement_recovery_record_write_failed",
      error_name: error instanceof Error ? error.name : typeof error,
    });
    return "free";
  }
  return record.tier;
}

/**
 * Resolve the tier both the UI and server authorization act on. A paid token
 * is used as issued. A Free token with an organization uses the shared
 * billing-backed record, looking it up only when it is missing or older than
 * `maxRecordAgeMs`. Without a shared store, or when it fails, the token tier
 * stands so a store outage cannot fan out to WorkOS and Stripe.
 */
export async function resolveAuthorizedSubscription(
  {
    userId,
    organizationId,
    tokenSubscription,
    maxRecordAgeMs,
  }: {
    userId: string;
    organizationId?: string;
    tokenSubscription: SubscriptionTier;
    maxRecordAgeMs?: number;
  },
  deps: EntitlementRecoveryDeps = defaultDeps(),
): Promise<SubscriptionTier> {
  if (tokenSubscription !== "free" || !organizationId) {
    return tokenSubscription;
  }
  const { store } = deps;
  if (!store) return tokenSubscription;

  const key = recoveryRecordKey(userId, organizationId);
  let record: RecoveryRecord | null;
  try {
    record = parseRecoveryRecord(await store.get(key));
  } catch {
    return tokenSubscription;
  }
  if (
    record &&
    (maxRecordAgeMs === undefined ||
      deps.now() - record.checkedAt < maxRecordAgeMs)
  ) {
    return record.tier;
  }

  const inflight = inflightLookups.get(key);
  if (inflight) return inflight;
  const lookup = (async () => {
    try {
      return await lookupAndRecord(key, userId, organizationId, store, deps);
    } finally {
      inflightLookups.delete(key);
    }
  })();
  inflightLookups.set(key, lookup);
  return lookup;
}
