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
import { selfHostedPlan } from "@/lib/auth/entitlements";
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
// The Redis client sets no per-command deadline. A stalled record read or
// write fails closed after this, so it cannot hold the in-flight lookup (and
// every request joining it) open.
const STORE_TIMEOUT_MS = 2_000;

/** `/api/entitlements` rechecks billing when its shared record is older. */
export const ENTITLEMENT_API_RECHECK_MS = 60_000;

export type EntitlementRecoveryStore = {
  get(key: string): Promise<unknown>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
};

/**
 * Write a recovery record only when it is newer (by `checkedAt`) than the one
 * stored, atomically in Redis. A timed-out write cannot be cancelled and may
 * still land after a later lookup on this or another server instance recorded
 * its result; ordering by lookup time keeps that newer record. Returns 1 when
 * written, 0 when the absolute expiry already passed, or the newer stored
 * record when one won the race.
 * The absolute expiry is derived from the record's original check time. A
 * timed-out command that reaches Redis after that instant therefore cannot
 * recreate stale access with a fresh TTL.
 * KEYS[1] record key; ARGV[1] record JSON, ARGV[2] its checkedAt,
 * ARGV[3] absolute expiry in milliseconds.
 */
export const WRITE_IF_NEWER_SCRIPT = `local current = redis.call('GET', KEYS[1])
if current then
  local ok, record = pcall(cjson.decode, current)
  if ok and type(record) == 'table' and type(record.checkedAt) == 'number' and record.checkedAt >= tonumber(ARGV[2]) then
    return current
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PXAT', tonumber(ARGV[3]))
return redis.call('EXISTS', KEYS[1])`;

export type EntitlementRecoveryDeps = {
  store: EntitlementRecoveryStore | null;
  clients: BillingEntitlementClients;
  now: () => number;
  lookupTimeoutMs: number;
  /** Deadline for one record read or write; defaults to STORE_TIMEOUT_MS. */
  storeTimeoutMs?: number;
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
const inflightLookups = new Map<string, Promise<AuthorizedSubscription>>();

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  operation = "Billing entitlement lookup",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${operation} timed out`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The tier to authorize. `recheckAfterMs` marks a provisional Free answer:
 * billing could not be verified (store, provider or deadline failure), so the
 * caller keeps Free access and may ask again after that delay. Verified Free
 * and token-derived tiers carry no recheck.
 */
export type AuthorizedSubscription = {
  tier: SubscriptionTier;
  recheckAfterMs?: number;
};

const FAILURE_RECHECK_MS = LOOKUP_FAILURE_TTL_SECONDS * 1000;
const MIN_RECHECK_MS = 1_000;
const MAX_RECORD_CLOCK_SKEW_MS = 60_000;

function recordLifetimeMs(record: RecoveryRecord): number {
  if (record.outcome === "lookup_failed") return FAILURE_RECHECK_MS;
  return (
    (record.tier === "free"
      ? VERIFIED_FREE_TTL_SECONDS
      : RECOVERED_TTL_SECONDS) * 1000
  );
}

function recordIsAccepted(
  record: RecoveryRecord,
  now: number,
  maxRecordAgeMs?: number,
): boolean {
  const ageMs = now - record.checkedAt;
  const acceptedAgeMs = Math.min(
    maxRecordAgeMs ?? Infinity,
    recordLifetimeMs(record),
  );
  return ageMs >= -MAX_RECORD_CLOCK_SKEW_MS && ageMs < acceptedAgeMs;
}

async function lookupAndRecord(
  key: string,
  userId: string,
  organizationId: string,
  store: EntitlementRecoveryStore,
  deps: EntitlementRecoveryDeps,
  maxRecordAgeMs?: number,
): Promise<AuthorizedSubscription> {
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
  let written: unknown;
  const expiresAt = record.checkedAt + ttl * 1000;
  try {
    written = await withTimeout(
      store.eval(
        WRITE_IF_NEWER_SCRIPT,
        [key],
        [JSON.stringify(record), String(record.checkedAt), String(expiresAt)],
      ),
      deps.storeTimeoutMs ?? STORE_TIMEOUT_MS,
      "Billing entitlement record write",
    );
  } catch (error) {
    // Server authorization and Convex read only the shared record. Returning a
    // tier it does not hold would let the UI grant access they then refuse.
    logger.warn("Billing entitlement recovery record write failed", {
      event: "auth.billing_entitlement_recovery_record_write_failed",
      error_name: error instanceof Error ? error.name : typeof error,
    });
    return { tier: "free", recheckAfterMs: FAILURE_RECHECK_MS };
  }
  if (written !== 1) {
    // A newer lookup already recorded its result; answer with what the
    // shared record holds, as every other reader does.
    const current = parseRecoveryRecord(
      typeof written === "string" ? safeJsonParse(written) : written,
    );
    return current && recordIsAccepted(current, deps.now(), maxRecordAgeMs)
      ? answerFromRecord(current, deps.now())
      : { tier: "free", recheckAfterMs: FAILURE_RECHECK_MS };
  }
  return answerFromRecord(record, deps.now());
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** The answer a recorded lookup gives: its tier, or provisional Free. */
function answerFromRecord(
  record: RecoveryRecord,
  now: number,
): AuthorizedSubscription {
  if (record.outcome === "verified") return { tier: record.tier };
  // A recent failure blocks lookups until its record expires.
  return {
    tier: "free",
    recheckAfterMs: Math.max(
      MIN_RECHECK_MS,
      FAILURE_RECHECK_MS - (now - record.checkedAt),
    ),
  };
}

type AuthorizationInput = {
  userId: string;
  organizationId?: string;
  tokenSubscription: SubscriptionTier;
  maxRecordAgeMs?: number;
};

async function resolveAuthorization(
  {
    userId,
    organizationId,
    tokenSubscription,
    maxRecordAgeMs,
  }: AuthorizationInput,
  deps: EntitlementRecoveryDeps,
): Promise<AuthorizedSubscription> {
  if (tokenSubscription === "free") {
    // A deployment without Stripe has no billing to look up.
    const selfHostedTier = selfHostedPlan();
    if (selfHostedTier) return { tier: selfHostedTier };
  }
  if (tokenSubscription !== "free" || !organizationId) {
    return { tier: tokenSubscription };
  }
  const { store } = deps;
  // Without a configured store recovery cannot work, so there is nothing to
  // recheck.
  if (!store) return { tier: tokenSubscription };

  const key = recoveryRecordKey(userId, organizationId);
  let record: RecoveryRecord | null;
  try {
    record = parseRecoveryRecord(
      await withTimeout(
        store.get(key),
        deps.storeTimeoutMs ?? STORE_TIMEOUT_MS,
        "Billing entitlement record read",
      ),
    );
  } catch {
    return { tier: tokenSubscription, recheckAfterMs: FAILURE_RECHECK_MS };
  }
  if (record && recordIsAccepted(record, deps.now(), maxRecordAgeMs)) {
    return answerFromRecord(record, deps.now());
  }

  const inflight = inflightLookups.get(key);
  if (inflight) return inflight;
  const lookup = (async () => {
    try {
      return await lookupAndRecord(
        key,
        userId,
        organizationId,
        store,
        deps,
        maxRecordAgeMs,
      );
    } finally {
      inflightLookups.delete(key);
    }
  })();
  inflightLookups.set(key, lookup);
  return lookup;
}

/**
 * Resolve the tier both the UI and server authorization act on. A paid token
 * is used as issued. On a self-hosted install without Stripe that set
 * SELF_HOSTED_MODE=true and a valid SELF_HOSTED_PLAN, a Free token gets that plan.
 * A Free token with an organization
 * uses the shared billing-backed record, looking it up only when it is
 * missing or older than `maxRecordAgeMs`. Without a shared store, or when it
 * fails, the token tier stands so a store outage cannot fan out to WorkOS and
 * Stripe.
 */
export async function resolveAuthorizedSubscription(
  input: AuthorizationInput,
  deps: EntitlementRecoveryDeps = defaultDeps(),
): Promise<SubscriptionTier> {
  return (await resolveAuthorization(input, deps)).tier;
}

/**
 * The same resolution for `/api/entitlements`, answered within
 * `responseBudgetMs` so the route can still return its refreshed session to a
 * client with an end-to-end deadline. When the budget expires first the token
 * tier stands provisionally; the lookup continues and records its result for
 * the recheck (bounded by the lookup and store timeouts). `keepAlive` receives
 * the work before the budget starts, so a platform hook such as Next's
 * `after` keeps that lookup (and its in-flight deduplication) running after
 * the response is sent.
 */
export async function resolveAuthorizedSubscriptionWithin(
  {
    responseBudgetMs,
    keepAlive,
    ...input
  }: AuthorizationInput & {
    responseBudgetMs: number;
    keepAlive?: (work: Promise<unknown>) => void;
  },
  deps: EntitlementRecoveryDeps = defaultDeps(),
): Promise<AuthorizedSubscription> {
  const work = resolveAuthorization(input, deps).catch(
    (): AuthorizedSubscription => ({
      tier: input.tokenSubscription,
      recheckAfterMs: FAILURE_RECHECK_MS,
    }),
  );
  keepAlive?.(work);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<AuthorizedSubscription>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              tier: input.tokenSubscription,
              // By then the lookup and its record write have settled.
              recheckAfterMs: Math.max(
                MIN_RECHECK_MS,
                deps.lookupTimeoutMs +
                  (deps.storeTimeoutMs ?? STORE_TIMEOUT_MS),
              ),
            }),
          Math.max(0, responseBudgetMs),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
