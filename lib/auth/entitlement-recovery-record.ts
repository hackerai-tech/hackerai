import type { SubscriptionTier } from "../../types";
import {
  entitlementForTier,
  hasPaidEntitlement,
  parseEntitlements,
  selfHostedPlan,
} from "./entitlements";

/**
 * The shared billing-entitlement recovery record. Next.js writes it after a
 * verified billing lookup (lib/auth/entitlement-recovery.ts); Convex upload
 * actions only read it. Keep this module free of provider SDKs and path
 * aliases so the Convex Node runtime can bundle it.
 */
export const RECOVERY_RECORD_KEY_PREFIX = "auth:billing-entitlement:v1";
/** Lifetime of a verified record, enforced by Redis TTL and by readers. */
export const RECOVERED_TTL_SECONDS = 10 * 60;
// Writers and readers run on different hosts.
const MAX_CLOCK_SKEW_MS = 60_000;

const TIERS: Record<SubscriptionTier, true> = {
  free: true,
  pro: true,
  "pro-plus": true,
  team: true,
  ultra: true,
};

export type RecoveryRecord = {
  tier: SubscriptionTier;
  checkedAt: number;
  outcome: "verified" | "lookup_failed";
};

export type RecoveryRecordReader = {
  get(key: string): Promise<unknown>;
};

export const recoveryRecordKey = (userId: string, organizationId: string) =>
  `${RECOVERY_RECORD_KEY_PREFIX}:${userId}:${organizationId}`;

export function parseRecoveryRecord(raw: unknown): RecoveryRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const { tier, checkedAt, outcome } = raw as Record<string, unknown>;
  if (
    typeof tier !== "string" ||
    !Object.prototype.hasOwnProperty.call(TIERS, tier)
  ) {
    return null;
  }
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return null;
  if (outcome !== "verified" && outcome !== "lookup_failed") return null;
  return { tier: tier as SubscriptionTier, checkedAt, outcome };
}

/**
 * Returns the paid tier a current, verified record grants, or null. Absent,
 * malformed, expired, failed-lookup and Free records, and read failures, all
 * grant nothing.
 */
export async function readVerifiedRecoveredTier(
  reader: RecoveryRecordReader | null,
  { userId, organizationId }: { userId: string; organizationId: string },
  now: number,
): Promise<SubscriptionTier | null> {
  if (!reader) return null;
  let record: RecoveryRecord | null;
  try {
    record = parseRecoveryRecord(
      await reader.get(recoveryRecordKey(userId, organizationId)),
    );
  } catch {
    return null;
  }
  if (!record || record.outcome !== "verified" || record.tier === "free") {
    return null;
  }
  const ageMs = now - record.checkedAt;
  if (ageMs >= RECOVERED_TTL_SECONDS * 1000 || ageMs < -MAX_CLOCK_SKEW_MS) {
    return null;
  }
  return record.tier;
}

/** The Upstash Redis configured for this runtime, or null when absent. */
async function configuredRedisReader(): Promise<RecoveryRecordReader | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const { Redis } = await import("@upstash/redis");
    return new Redis({ url, token });
  } catch {
    return null;
  }
}

/**
 * Entitlements for a signed identity (WorkOS JWT claims: `subject`, `org_id`,
 * `entitlements`). A paid token is used as issued. On a deployment without
 * Stripe, a Free token gets the self-hosted plan. Otherwise a Free token in an
 * organization is supplemented only by that user's verified record for that
 * signed organization; nothing here calls WorkOS or Stripe.
 */
export async function resolveSignedIdentityEntitlements(
  identity: { subject: string; org_id?: unknown; entitlements?: unknown },
  {
    reader,
    now = Date.now,
  }: { reader?: RecoveryRecordReader | null; now?: () => number } = {},
): Promise<string[]> {
  const tokenEntitlements = parseEntitlements(identity.entitlements);
  if (hasPaidEntitlement(tokenEntitlements)) return tokenEntitlements;
  // A deployment without Stripe has no billing records to read.
  const selfHostedTier = selfHostedPlan();
  if (selfHostedTier) {
    const entitlement = entitlementForTier(selfHostedTier);
    return entitlement
      ? [...tokenEntitlements, entitlement]
      : tokenEntitlements;
  }
  const organizationId = identity.org_id;
  if (typeof organizationId !== "string" || !organizationId) {
    return tokenEntitlements;
  }

  const tier = await readVerifiedRecoveredTier(
    reader === undefined ? await configuredRedisReader() : reader,
    { userId: identity.subject, organizationId },
    now(),
  );
  const recovered = tier ? entitlementForTier(tier) : null;
  return recovered ? [...tokenEntitlements, recovered] : tokenEntitlements;
}
