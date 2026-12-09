import type { SubscriptionTier } from "@/types";

/** All known paid entitlement slugs, grouped by tier (highest first). */
const TIER_ENTITLEMENTS: ReadonlyArray<{
  tier: SubscriptionTier;
  slugs: readonly string[];
}> = [
  {
    tier: "ultra",
    slugs: ["ultra-plan", "ultra-monthly-plan", "ultra-yearly-plan"],
  },
  { tier: "team", slugs: ["team-plan"] },
  {
    tier: "pro-plus",
    slugs: ["pro-plus-plan", "pro-plus-monthly-plan", "pro-plus-yearly-plan"],
  },
  {
    tier: "pro",
    slugs: ["pro-plan", "pro-monthly-plan", "pro-yearly-plan"],
  },
];

/**
 * Safely coerce a raw entitlements value (from a JWT or session) into a
 * typed string array.
 */
export function parseEntitlements(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((e: unknown): e is string => typeof e === "string")
    : [];
}

/**
 * Resolve the highest subscription tier present in an entitlements list.
 * Returns `"free"` when no paid entitlement matches.
 */
export function resolveSubscriptionTier(
  entitlements: readonly string[],
): SubscriptionTier {
  for (const { tier, slugs } of TIER_ENTITLEMENTS) {
    if (slugs.some((s) => entitlements.includes(s))) {
      return tier;
    }
  }
  return "free";
}

/**
 * The canonical entitlement slug for a paid tier, for callers whose limits are
 * keyed by entitlement slugs. Free has no entitlement.
 */
export function entitlementForTier(tier: SubscriptionTier): string | null {
  const entry = TIER_ENTITLEMENTS.find((candidate) => candidate.tier === tier);
  return entry?.slugs[0] ?? null;
}

export function hasPaidEntitlement(entitlements: readonly string[]): boolean {
  return resolveSubscriptionTier(entitlements) !== "free";
}

/**
 * Whether this deployment can sell plans. Server and Convex only, for the same
 * reason as selfHostedPlan; the root layout passes the result to the client.
 */
export function isBillingConfigured(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return Boolean(env.STRIPE_SECRET_KEY?.trim());
}

/** Plans SELF_HOSTED_PLAN may choose. Team needs a billed organization. */
const SELF_HOSTED_TIERS: readonly SubscriptionTier[] = [
  "free",
  "pro",
  "pro-plus",
  "ultra",
];

/**
 * The plan for accounts whose token has no paid entitlement, on a self-hosted
 * install that opted in with SELF_HOSTED_PLAN (setup and .env.local.example
 * set it to pro; an unrecognized value also means pro).
 *
 * Both conditions are required so one lost variable cannot hand out paid
 * plans: a hosted deployment whose STRIPE_SECRET_KEY goes missing still has no
 * SELF_HOSTED_PLAN, so its Free accounts stay Free. Returns null when Stripe
 * is configured, where paid access comes only from WorkOS/Stripe entitlements.
 *
 * Call this only from server and Convex code. Browser bundles never contain
 * STRIPE_SECRET_KEY, so a client call would always see an unbilled deployment.
 */
export function selfHostedPlan(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SubscriptionTier | null {
  if (isBillingConfigured(env)) return null;
  const requested = env.SELF_HOSTED_PLAN?.trim();
  if (!requested) return null;
  return SELF_HOSTED_TIERS.find((tier) => tier === requested) ?? "pro";
}
