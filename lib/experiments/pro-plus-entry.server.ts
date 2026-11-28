import { after, type NextRequest } from "next/server";
import { v5 as uuidv5 } from "uuid";
import { stripe } from "@/app/api/stripe";
import { workos } from "@/app/api/workos";
import PostHogClient from "@/app/posthog";
import { phLogger } from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  ANALYTICS_CONSENT_COOKIE_NAME,
  countryCodeFromHeaders,
  getAnalyticsConsentDecision,
} from "@/lib/privacy/analytics-consent";
import {
  PRO_PLUS_ENTRY_ASSIGNED_EVENT,
  PRO_PLUS_ENTRY_FLAG,
  isProPlusEntryVariant,
  proPlusEntryProperties,
} from "./pro-plus-entry";

type Account = { email: string; createdAt: string };

async function hasBillingHistory(userId: string, email: string) {
  const [memberships, customers] = await Promise.all([
    workos.userManagement.listOrganizationMemberships({
      userId,
      statuses: ["active", "inactive", "pending"],
      limit: 100,
    }),
    stripe.customers.list({ email, limit: 100 }),
  ]);
  if (memberships.listMetadata?.after || customers.has_more) return true;

  const organizations = await Promise.all(
    memberships.data.map(({ organizationId }) =>
      workos.organizations.getOrganization(organizationId),
    ),
  );
  const customerIds = new Set(customers.data.map(({ id }) => id));
  for (const { stripeCustomerId } of organizations) {
    if (stripeCustomerId) customerIds.add(stripeCustomerId);
  }
  for (const customer of customerIds) {
    const subscriptions = await stripe.subscriptions.list({
      customer,
      status: "all",
      limit: 1,
    });
    if (subscriptions.data.length) return true;
  }
  return false;
}

function enrollmentStart(payload: unknown) {
  const config = typeof payload === "string" ? JSON.parse(payload) : payload;
  if (config?.version !== 1 || typeof config.enrollmentStartAt !== "string")
    return NaN;
  return Date.parse(config.enrollmentStartAt);
}

/**
 * Persist an account's first assignment. Disabling the flag stops new
 * enrollment; existing assignments stay stable across surfaces and retries.
 */
export async function resolveProPlusEntryVariant(
  request: NextRequest,
  { userId, subscription }: { userId: string; subscription: string },
  account?: Account,
) {
  if (subscription !== "free") return;
  const redis = createRedisClient();
  if (!redis) return;

  const { analyticsAllowed } = getAnalyticsConsentDecision({
    cookieValue: request.cookies.get(ANALYTICS_CONSENT_COOKIE_NAME)?.value,
    countryCode: countryCodeFromHeaders(request.headers),
    failClosed: process.env.NODE_ENV === "production",
  });
  const assignmentKey = `pricing:${PRO_PLUS_ENTRY_FLAG}:${userId}`;
  let variant: unknown = await redis.get(assignmentKey);
  if (variant === null && analyticsAllowed) {
    const result = await PostHogClient()?.getFeatureFlagResult(
      PRO_PLUS_ENTRY_FLAG,
      userId,
      { sendFeatureFlagEvents: false },
    );
    if (!result?.enabled || !isProPlusEntryVariant(result.variant)) return;
    const start = enrollmentStart(result.payload);
    if (!Number.isFinite(start) || start > Date.now()) return;

    const user = account ?? (await workos.userManagement.getUser(userId));
    const createdAt = Date.parse(user.createdAt);
    if (!Number.isFinite(createdAt) || createdAt < start || !user.email) return;
    if (await hasBillingHistory(userId, user.email)) return;

    const stored = await redis.set(assignmentKey, result.variant, { nx: true });
    variant = stored ? result.variant : await redis.get(assignmentKey);
    if (variant === null) throw new Error("Missing pricing assignment");
  }
  if (variant === null) return;
  if (!isProPlusEntryVariant(variant))
    throw new Error("Invalid pricing assignment");

  if (analyticsAllowed) {
    phLogger.event(PRO_PLUS_ENTRY_ASSIGNED_EVENT, {
      userId,
      eventUuid: uuidv5(assignmentKey, uuidv5.URL),
      ...proPlusEntryProperties(variant),
      $geoip_disable: true,
      $process_person_profile: false,
    });
    after(() => phLogger.flush());
  }
  return variant;
}
