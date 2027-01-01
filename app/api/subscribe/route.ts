import { v5 as uuidv5 } from "uuid";
import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { rejectUnsafeRequest } from "@/lib/security/same-origin-request";
import { flushInfluencerAnalytics } from "@/lib/influencers/analytics";
import {
  attributeInfluencer,
  partnerTrackingAllowed,
} from "@/lib/influencers/attribution";
import { stripe } from "../stripe";
import { workos } from "../workos";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { buildWorkOSOrganizationName } from "@/lib/auth/workos-organization-name";
import { NextRequest, NextResponse, after } from "next/server";
import { getSuspensionMessage } from "@/lib/suspensionMessage";
import { phLogger } from "@/lib/posthog/server";
import { logger } from "@/lib/logger";
import { ChatSDKError } from "@/lib/errors";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import type Stripe from "stripe";
import {
  REFERRAL_COOKIE_CREATED_AT_NAME,
  REFERRAL_COOKIE_NAME,
  getReferralRewardConfig,
  isValidReferralCode,
} from "@/lib/referrals/config";
import {
  PAID_FUNNEL_EVENTS,
  checkoutStartedInsertId,
  createCheckoutAttemptId,
  normalizePaidFunnelLabel,
  normalizeCheckoutAttemptId,
  paidFunnelTierFromUnknown,
  paidFunnelProperties,
  planLookupKeyToTier,
} from "@/lib/analytics/paid-funnel";
import { checkoutStartedEventUuid } from "@/lib/analytics/paid-funnel-server";
import {
  PRO_MONTHLY_PRICE_LOOKUP_KEY,
  isCurrentProMonthlyPrice,
} from "@/lib/pricing/pro-monthly";
import {
  PRO_YEARLY_PRICE_LOOKUP_KEY,
  isCurrentProYearlyPrice,
} from "@/lib/pricing/pro-yearly";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";
import {
  hasConflictingResume,
  RESUME_PURCHASE_CONFLICT,
} from "@/lib/billing/pause-resume-purchase";
import { hasRecentCanceledRenewalAtRisk } from "@/lib/billing/canceled-renewal-invoice";
import { verifyCheckoutAuthRetry } from "@/lib/billing/checkout-auth-retry";
import { PROMOTIONS_CONSENT_UNAVAILABLE_KEY } from "@/lib/billing/checkout-recovery";

function canManageOrganizationBilling(
  membership: Awaited<
    ReturnType<typeof workos.userManagement.listOrganizationMemberships>
  >["data"][number],
) {
  return membership.role?.slug === "admin" || membership.role?.slug === "owner";
}

function parseCreatedAtMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function clearReferralCookies(response: NextResponse) {
  response.cookies.delete(REFERRAL_COOKIE_NAME);
  response.cookies.delete(REFERRAL_COOKIE_CREATED_AT_NAME);
}

function sanitizeReturnPath(raw: unknown, baseUrl: string): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/";
  }
  try {
    const baseOrigin = new URL(baseUrl).origin;
    const resolved = new URL(trimmed, baseOrigin);
    if (resolved.origin !== baseOrigin) return "/";
    if (
      resolved.pathname === "/" ||
      /^\/c\/[A-Za-z0-9_-]{1,128}$/.test(resolved.pathname)
    ) {
      return resolved.pathname;
    }
    return "/";
  } catch {
    return "/";
  }
}

function isReusableCheckoutSession(
  session: Stripe.Checkout.Session,
  {
    organizationId,
    requestedPlan,
    resolvedPriceLookupKey,
    priceId,
    quantity,
    successUrl,
    cancelUrl,
    renewalMessage,
    requireTaxIdCollection,
  }: {
    organizationId: string;
    requestedPlan: string;
    resolvedPriceLookupKey: string;
    priceId: string;
    quantity: number;
    successUrl: string;
    cancelUrl: string;
    renewalMessage: string;
    requireTaxIdCollection: boolean;
  },
): boolean {
  if (!session.url) return false;
  // Leave the buyer enough time to finish paying.
  if (session.expires_at * 1000 - Date.now() < MIN_REUSABLE_CHECKOUT_MS)
    return false;
  // A lookup key can move to a new Price while an open session keeps the old
  // one, so compare the Price itself. Metadata only records the lookup key.
  const items = session.line_items;
  if (
    !items ||
    items.has_more ||
    items.data.length !== 1 ||
    items.data[0].price?.id !== priceId
  )
    return false;
  // Stripe doesn't let us update the submit text on an open session.
  if (session.custom_text?.submit?.message !== renewalMessage) return false;
  if (requireTaxIdCollection && !session.tax_id_collection?.enabled)
    return false;
  if (session.success_url !== successUrl || session.cancel_url !== cancelUrl)
    return false;
  if (session.metadata?.workOSOrganizationId !== organizationId) return false;
  if (session.metadata?.requestedPlan !== requestedPlan) return false;
  const previousResolvedPriceLookupKey =
    session.metadata?.resolvedPriceLookupKey;
  if (
    previousResolvedPriceLookupKey
      ? previousResolvedPriceLookupKey !== resolvedPriceLookupKey
      : resolvedPriceLookupKey !== requestedPlan
  ) {
    return false;
  }
  const checkoutQuantity = session.metadata?.checkoutQuantity;
  return checkoutQuantity
    ? checkoutQuantity === String(quantity)
    : quantity === 1;
}

function getErrorString(error: unknown, key: string): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function isPromotionsConsentUnavailable(error: unknown): boolean {
  return (
    getErrorString(error, "type") === "StripeInvalidRequestError" &&
    (getErrorString(error, "param")?.startsWith("consent_collection") ||
      getErrorString(error, "message")?.includes("consent_collection") ||
      false)
  );
}

function getEnvironment(): string {
  return process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown";
}

const MIN_REUSABLE_CHECKOUT_MS = 30 * 60_000;
// Bounds the Stripe writes for a customer with an old backlog; the next
// checkout closes more.
const MAX_SUPERSEDED_CHECKOUTS = 25;
const PERSONAL_PLANS = new Set([
  "pro-monthly-plan",
  "pro-yearly-plan",
  "pro-plus-monthly-plan",
  "pro-plus-yearly-plan",
  "ultra-monthly-plan",
  "ultra-yearly-plan",
]);

/** An unpaid personal plan checkout this user opened for this organization. */
function isOwnPersonalCheckout(
  session: Stripe.Checkout.Session,
  userId: string,
  organizationId: string,
): boolean {
  const metadata = session.metadata;
  return (
    session.mode === "subscription" &&
    session.payment_status === "unpaid" &&
    metadata?.checkoutType === "new_subscription" &&
    metadata.userId === userId &&
    metadata.workOSOrganizationId === organizationId &&
    PERSONAL_PLANS.has(metadata.requestedPlan)
  );
}

const CHECKOUT_SESSION_PAGE_SIZE = 100;
const MAX_CHECKOUT_SESSION_PAGES = 5;
const WORKOS_UPDATE_RETRY_DELAY_MS = process.env.NODE_ENV === "test" ? 0 : 250;
const STRIPE_LOCK_TIMEOUT_RETRY_DELAY_MS =
  process.env.NODE_ENV === "test" ? 0 : 500;

function isWorkOSRequestTimeout(error: unknown): boolean {
  return error instanceof Error && /request timeout/i.test(error.message);
}

async function attachStripeCustomerToOrganization({
  organizationId,
  customerId,
  userId,
  requestId,
}: {
  organizationId: string;
  customerId: string;
  userId: string;
  requestId: string;
}): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await workos.organizations.updateOrganization({
        organization: organizationId,
        stripeCustomerId: customerId,
      });
      return;
    } catch (error) {
      if (!isWorkOSRequestTimeout(error) || attempt === 2) throw error;

      logger.warn("Retrying timed-out WorkOS organization update", {
        event: "billing.workos_organization_update_retry_scheduled",
        request_id: requestId,
        service: "hackerai-web",
        environment: getEnvironment(),
        route: "/api/subscribe",
        user_id: userId,
        organization_id: organizationId,
        stripe_customer_id: customerId,
        attempt,
        next_attempt: attempt + 1,
        retry_delay_ms: WORKOS_UPDATE_RETRY_DELAY_MS,
        workos_error_name: error instanceof Error ? error.name : typeof error,
      });
      await new Promise((resolve) =>
        setTimeout(resolve, WORKOS_UPDATE_RETRY_DELAY_MS),
      );
    }
  }
}

async function retrieveStripeCustomer({
  customerId,
  organizationId,
  userId,
  requestId,
}: {
  customerId: string;
  organizationId: string;
  userId: string;
  requestId: string;
}): Promise<Stripe.Customer | Stripe.DeletedCustomer> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await stripe.customers.retrieve(customerId);
    } catch (error) {
      const stripeErrorCode = getErrorString(error, "code");
      if (stripeErrorCode !== "lock_timeout" || attempt === 2) throw error;

      logger.warn("Retrying Stripe customer retrieval after lock timeout", {
        event: "billing.stripe_customer_retrieve_retry_scheduled",
        request_id: requestId,
        service: "hackerai-web",
        environment: getEnvironment(),
        route: "/api/subscribe",
        user_id: userId,
        organization_id: organizationId,
        stripe_customer_id: customerId,
        stripe_error_code: stripeErrorCode,
        stripe_request_id: getErrorString(error, "requestId"),
        attempt,
        next_attempt: attempt + 1,
        retry_delay_ms: STRIPE_LOCK_TIMEOUT_RETRY_DELAY_MS,
      });
      await new Promise((resolve) =>
        setTimeout(resolve, STRIPE_LOCK_TIMEOUT_RETRY_DELAY_MS),
      );
    }
  }

  throw new Error("Stripe customer retrieval exhausted without a result");
}

async function listOpenCheckoutSessions(
  customerId: string,
): Promise<Stripe.Checkout.Session[]> {
  const open: Stripe.Checkout.Session[] = [];
  let startingAfter: string | undefined;

  for (let page = 0; page < MAX_CHECKOUT_SESSION_PAGES; page += 1) {
    const sessions = await stripe.checkout.sessions.list({
      customer: customerId,
      status: "open",
      limit: CHECKOUT_SESSION_PAGE_SIZE,
      expand: ["data.line_items"],
      ...(startingAfter && { starting_after: startingAfter }),
    });
    open.push(...sessions.data);
    startingAfter = sessions.data.at(-1)?.id;
    if (!sessions.has_more || !startingAfter) break;
  }

  return open;
}

const handleSubscribe = async (req: NextRequest) => {
  const rejection = rejectUnsafeRequest(req, { jsonBody: true });
  if (rejection) return rejection;
  const requestId = req.headers.get("x-vercel-id") ?? "unknown";
  let shouldClearReferralCookies = false;
  const json = (body: unknown, init?: ResponseInit) => {
    const response = NextResponse.json(body, init);
    if (shouldClearReferralCookies) {
      clearReferralCookies(response);
    }
    return response;
  };

  try {
    const body = await req.json().catch(() => ({}));
    const requestedPlan: string | undefined = body?.plan;
    const isAuthRetry = body?.authRecoveryAttempt !== undefined;
    const staleRecovery = () =>
      json(
        {
          error:
            "This checkout changed. Check your billing status before trying again.",
          code: "checkout_auth_recovery_stale",
        },
        { status: 409 },
      );
    const requestedQuantity: number | undefined = body?.quantity;
    const requestedReturnPath: unknown = body?.returnPath;
    const checkoutAttemptId =
      normalizeCheckoutAttemptId(body?.checkoutAttemptId) ??
      createCheckoutAttemptId();
    const checkoutSource = normalizePaidFunnelLabel(body?.source);
    const checkoutSurface = normalizePaidFunnelLabel(body?.surface);
    const checkoutReason = normalizePaidFunnelLabel(body?.reason);
    const checkoutLimitType = normalizePaidFunnelLabel(
      body?.limitType ?? body?.limit_type,
    );
    const fromTier = paidFunnelTierFromUnknown(body?.fromTier);
    const posthogSessionId = req.headers.get("x-posthog-session-id");
    // Get user ID and subscription state from authenticated session
    const { userId, subscription, organizationId, freeQuotaSubject } =
      await getUserIDAndPro(req);

    if (await hasActiveSuspensionForUser(userId)) {
      return json({ error: BILLING_ERRORS.accountSuspended }, { status: 403 });
    }

    // Get user details from WorkOS to create a personal organization.
    const user = await workos.userManagement.getUser(userId);
    const allowedPlans = new Set([
      "pro-monthly-plan",
      "pro-plus-monthly-plan",
      "ultra-monthly-plan",
      "pro-yearly-plan",
      "pro-plus-yearly-plan",
      "ultra-yearly-plan",
      "team-monthly-plan",
      "team-yearly-plan",
    ]);
    const subscriptionLevel =
      typeof requestedPlan === "string" && allowedPlans.has(requestedPlan)
        ? (requestedPlan as
            | "pro-monthly-plan"
            | "pro-plus-monthly-plan"
            | "ultra-monthly-plan"
            | "pro-yearly-plan"
            | "pro-plus-yearly-plan"
            | "ultra-yearly-plan"
            | "team-monthly-plan"
            | "team-yearly-plan")
        : "pro-monthly-plan";
    const resolvedPriceLookupKey = subscriptionLevel;
    if (
      isAuthRetry &&
      (subscription !== "free" ||
        requestedPlan !== subscriptionLevel ||
        ![
          "pro-monthly-plan",
          "pro-plus-monthly-plan",
          "ultra-monthly-plan",
        ].includes(subscriptionLevel) ||
        (requestedQuantity !== undefined && requestedQuantity !== 1) ||
        typeof body.authRecoveryAttempt !== "string" ||
        !/^(?:i\.)?[A-Za-z0-9_-]{43}$/.test(body.authRecoveryAttempt))
    )
      return staleRecovery();

    await attributeInfluencer(req, {
      userId,
      email: user.email,
      identity: freeQuotaSubject,
      subscription,
      createdAt: user.createdAt,
    });
    const orgName = buildWorkOSOrganizationName(user);
    const referralConfig = getReferralRewardConfig();
    const referralCode = req.cookies.get(REFERRAL_COOKIE_NAME)?.value;
    const validReferralCode = isValidReferralCode(referralCode)
      ? referralCode
      : undefined;
    const canRecordReferralCheckoutSession = subscription === "free";

    if (validReferralCode && subscription !== "free") {
      shouldClearReferralCookies = true;
    }

    if (
      referralConfig.enabled &&
      validReferralCode &&
      canRecordReferralCheckoutSession
    ) {
      try {
        const attribution = await getConvexClient().mutation(
          api.referrals.attributeReferredSignup,
          {
            serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
            referredUserId: userId,
            referralCode: validReferralCode,
            starterBonusUnits: 0,
            referredIdentityHash: freeQuotaSubject,
            userCreatedAtMs: parseCreatedAtMs(user.createdAt),
            maxUserAgeDays: referralConfig.attributionMaxUserAgeDays,
            source: "subscribe_route_referral_cookie",
          },
        );

        if (attribution.status === "attributed") {
          const referrerSubscriptionTier = (
            attribution as { referrerSubscriptionTier?: string }
          ).referrerSubscriptionTier;

          phLogger.event("referred_signup_attributed", {
            userId,
            referrer_user_id: attribution.referrerUserId,
            referrer_subscription_tier: referrerSubscriptionTier,
            referral_code: validReferralCode,
            starter_bonus_awarded: attribution.starterBonusAwarded,
            starter_bonus_units: 0,
            source: "subscribe_route",
          });
        }
      } catch (error) {
        phLogger.warn("referral_attribution_failed_before_checkout", {
          userId,
          referral_code: validReferralCode,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Quantity is only used for team plans, defaults to 1 for individual plans
    const quantity =
      requestedQuantity && requestedQuantity >= 1 ? requestedQuantity : 1;

    // Check if user already has an organization
    const existingMemberships =
      await workos.userManagement.listOrganizationMemberships({
        userId,
        statuses: ["active"],
        ...(organizationId && { organizationId }),
      });

    let organization;

    if (organizationId && existingMemberships.data.length === 0) {
      return json(
        {
          error: "Select an active organization before subscribing",
          code: "organization_selection_required",
        },
        { status: 409 },
      );
    }

    if (existingMemberships.data && existingMemberships.data.length > 0) {
      // The authenticated active organization scopes multi-organization users.
      // Without one, only a single unambiguous membership is safe to select.
      if (!organizationId && existingMemberships.data.length > 1) {
        return json(
          {
            error: "Select an active organization before subscribing",
            code: "organization_selection_required",
          },
          { status: 409 },
        );
      }
      const membership = existingMemberships.data[0];
      if (!canManageOrganizationBilling(membership)) {
        return json(
          { error: "Only organization admins or owners can manage billing" },
          { status: 403 },
        );
      }

      organization = await workos.organizations.getOrganization(
        membership.organizationId,
      );
    } else {
      if (isAuthRetry) return staleRecovery();
      // Create new organization for the user
      organization = await workos.organizations.createOrganization({
        name: orgName,
      });

      await workos.userManagement.createOrganizationMembership({
        organizationId: organization.id,
        userId,
        roleSlug: "admin",
      });
    }

    // Retrieve price ID from Stripe
    // The client selects only a logical plan. Stripe resolves that allowlisted
    // lookup key; Pro Prices are checked against the displayed public amounts.
    let price;

    try {
      price = await stripe.prices.list({
        lookup_keys: [resolvedPriceLookupKey],
      });

      // Check if price data exists and has at least one item
      if (!price.data || price.data.length === 0) {
        console.error(
          `No price found for lookup key: ${resolvedPriceLookupKey}. This is likely because the products and prices have not been created yet.`,
        );
        return json(
          {
            error: "Subscription plan not found",
            details: `No price found for plan: ${subscriptionLevel}`,
          },
          { status: 404 },
        );
      }
    } catch (error) {
      console.error(
        `Error retrieving price from Stripe for lookup key: ${resolvedPriceLookupKey}.`,
        error,
      );
      return json(
        { error: "Error retrieving price from Stripe" },
        { status: 500 },
      );
    }

    const selectedPrice = price.data.find(
      (candidate) => candidate.lookup_key === resolvedPriceLookupKey,
    );
    if (!selectedPrice) {
      return json({ error: "Subscription plan not found" }, { status: 404 });
    }
    if (
      resolvedPriceLookupKey === PRO_MONTHLY_PRICE_LOOKUP_KEY &&
      !isCurrentProMonthlyPrice(selectedPrice)
    ) {
      logger.error("Pro monthly Stripe Price is misconfigured", undefined, {
        event: "billing.pro_monthly_price_invalid",
        request_id: requestId,
        service: "hackerai-web",
        environment: getEnvironment(),
        route: "/api/subscribe",
        stripe_price_id: selectedPrice.id,
        stripe_price_lookup_key: selectedPrice.lookup_key,
      });
      return json(
        { error: "Pro monthly price is unavailable" },
        { status: 503 },
      );
    }

    if (
      resolvedPriceLookupKey === PRO_YEARLY_PRICE_LOOKUP_KEY &&
      !isCurrentProYearlyPrice(selectedPrice)
    ) {
      logger.error("Pro yearly Stripe Price is misconfigured", undefined, {
        event: "billing.pro_yearly_price_invalid",
        request_id: requestId,
        service: "hackerai-web",
        environment: getEnvironment(),
        route: "/api/subscribe",
        stripe_price_id: selectedPrice.id,
        stripe_price_lookup_key: selectedPrice.lookup_key,
      });
      return json(
        { error: "Pro yearly price is unavailable" },
        { status: 503 },
      );
    }

    // Check if organization already has a Stripe customer
    let customer;
    let shouldAttachCustomerToOrganization = false;

    if (organization.stripeCustomerId) {
      const existingCustomer = await retrieveStripeCustomer({
        customerId: organization.stripeCustomerId,
        organizationId: organization.id,
        userId,
        requestId,
      });

      if ("deleted" in existingCustomer && existingCustomer.deleted) {
        return json(
          { error: "Billing account is no longer available" },
          { status: 409 },
        );
      }

      customer = existingCustomer;
    } else {
      if (isAuthRetry) return staleRecovery();
      // Try to find existing customer by email and organization metadata
      const existingCustomers = await stripe.customers.list({
        email: user.email,
        limit: 10, // Get more to check metadata
      });

      // Look for a customer with matching organization ID in metadata
      const matchingCustomer = existingCustomers.data.find(
        (c) => c.metadata.workOSOrganizationId === organization.id,
      );

      if (matchingCustomer) {
        customer = matchingCustomer;
        shouldAttachCustomerToOrganization = true;
      }
    }

    if (customer) {
      // Reject blocked customers (flagged by fraud webhook)
      if (customer.metadata.blocked === "true") {
        return json(
          {
            error: getSuspensionMessage(customer.metadata.blocked_reason),
          },
          { status: 403 },
        );
      }

      if (
        isAuthRetry &&
        customer.metadata.workOSOrganizationId !== organization.id
      )
        return staleRecovery();
      if (!customer.metadata.workOSOrganizationId) {
        customer = await stripe.customers.update(customer.id, {
          metadata: {
            ...customer.metadata,
            workOSOrganizationId: organization.id,
          },
        });
      }
    }

    const newCustomer = !customer;
    if (!customer) {
      // Create new Stripe customer
      customer = await stripe.customers.create({
        email: user.email,
        metadata: {
          workOSOrganizationId: organization.id,
        },
      });

      shouldAttachCustomerToOrganization = true;
    }

    if (shouldAttachCustomerToOrganization) {
      // Update WorkOS organization with Stripe customer ID
      // This will allow WorkOS to automatically add entitlements to the access token
      await attachStripeCustomerToOrganization({
        organizationId: organization.id,
        customerId: customer.id,
        userId,
        requestId,
      });
    }

    // The old renewal can still be payable after an immediate cancellation.
    // Do not take a second Checkout payment until its final state is known.
    if (await hasRecentCanceledRenewalAtRisk(stripe, customer.id)) {
      return json(
        {
          error:
            "A recent subscription payment is still being resolved. Contact support before starting another subscription so you are not charged twice.",
          code: "recent_renewal_payment_needs_review",
        },
        { status: 409 },
      );
    }

    if (!newCustomer && (await hasConflictingResume(stripe, customer.id))) {
      return json(RESUME_PURCHASE_CONFLICT, { status: 409 });
    }

    // Shared Preview configuration can point at another branch. Use Vercel's
    // deployment identity so checkout returns to the branch that opened it.
    const isVercelPreview =
      process.env.VERCEL_ENV === "preview" && process.env.VERCEL === "1";
    const trustedPreviewHosts = [
      process.env.VERCEL_BRANCH_URL,
      process.env.VERCEL_URL,
    ];
    const requestHost = req.nextUrl?.host;
    const previewHost = isVercelPreview
      ? requestHost && trustedPreviewHosts.includes(requestHost)
        ? requestHost
        : (process.env.VERCEL_BRANCH_URL ?? process.env.VERCEL_URL)
      : undefined;
    const baseUrl = previewHost
      ? `https://${previewHost}`
      : process.env.NEXT_PUBLIC_BASE_URL;
    if (!baseUrl) {
      return json(
        { error: "NEXT_PUBLIC_BASE_URL is not configured" },
        { status: 500 },
      );
    }

    // Build success and cancel URLs with a refresh hint so the client can refresh
    // entitlements exactly when returning from checkout/billing portal.
    const isTeamPlan =
      subscriptionLevel === "team-monthly-plan" ||
      subscriptionLevel === "team-yearly-plan";
    const returnPath = sanitizeReturnPath(requestedReturnPath, baseUrl);
    // Team welcome dialog is mounted on /, while personal checkouts resume
    // directly in the active chat when started from /c/[id].
    const successUrl = new URL(isTeamPlan ? "/" : returnPath, baseUrl);
    successUrl.searchParams.set("refresh", "entitlements");

    // Add team welcome param for team plans
    if (isTeamPlan) {
      successUrl.searchParams.set("team-welcome", "true");
    }

    const cancelUrl = new URL(returnPath, baseUrl);
    cancelUrl.hash = isTeamPlan ? "team-pricing-seat-selection" : "pricing";

    if (freeQuotaSubject && subscription === "free") {
      const attribution = await getConvexClient().query(
        api.influencers.getAttribution,
        {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          identity: freeQuotaSubject,
        },
      );
      if (attribution) {
        // Existing billing customers cannot acquire new influencer attribution.
        const history = await stripe.subscriptions.list({
          customer: customer.id,
          status: "all",
          limit: 1,
        });
        if (history.data.length === 0) {
          await getConvexClient().mutation(api.influencers.bindCustomer, {
            serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
            identity: freeQuotaSubject,
            customerId: customer.id,
          });
        }
      }
    }

    const renewalCadence =
      selectedPrice.recurring?.interval === "year" ? "yearly" : "monthly";
    const renewalMessage = `Renews ${renewalCadence} until cancelled. Cancel anytime in Settings.`;
    // Recheck the authenticated payer and exact failed attempt on click.
    // Never let a stale retry fall through to normal session creation or reuse.
    const recovery = isAuthRetry
      ? await verifyCheckoutAuthRetry({
          userId,
          organizationId: organization.id,
          customerId: customer.id,
          attempt: body.authRecoveryAttempt,
          plan: subscriptionLevel,
          priceId: selectedPrice.id,
        })
      : null;
    if (isAuthRetry && !recovery) return staleRecovery();
    // A verified retry already proved it holds the customer's only open session.
    const openSessions = recovery
      ? []
      : await listOpenCheckoutSessions(customer.id);
    let session = recovery
      ? recovery.status === "open"
        ? recovery.session
        : undefined
      : openSessions.find((candidate) =>
          isReusableCheckoutSession(candidate, {
            organizationId: organization.id,
            requestedPlan: subscriptionLevel,
            resolvedPriceLookupKey,
            priceId: selectedPrice.id,
            quantity,
            successUrl: successUrl.toString(),
            cancelUrl: cancelUrl.toString(),
            renewalMessage,
            requireTaxIdCollection: isTeamPlan,
          }),
        );
    const reusedCheckoutSession = Boolean(session);

    if (!session) {
      // Keyed replacement creates must be byte-for-byte equivalent across
      // tabs. Keep the per-click ID in request analytics only.
      const metadata = {
        userId,
        workOSOrganizationId: organization.id,
        requestedPlan: subscriptionLevel,
        resolvedPriceLookupKey,
        checkoutQuantity: String(quantity),
        checkoutType: "new_subscription",
        ...(recovery
          ? {
              checkoutAttemptId: `ca_${uuidv5("checkout-auth:" + recovery.sessionId, uuidv5.URL)}`,
              checkoutSource: "checkout_auth_recovery",
              checkoutSurface: "pricing_dialog",
            }
          : {
              checkoutAttemptId,
              ...(checkoutSource && { checkoutSource }),
              ...(checkoutSurface && { checkoutSurface }),
              ...(checkoutReason && { checkoutReason }),
              ...(checkoutLimitType && { checkoutLimitType }),
            }),
      };
      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        customer: customer.id,
        billing_address_collection: "auto",
        ...(isTeamPlan && {
          tax_id_collection: { enabled: true },
          customer_update: {
            name: "auto",
            address: "auto",
          },
        }),
        line_items: [
          {
            price: selectedPrice.id,
            quantity: quantity,
          },
        ],
        mode: "subscription",
        success_url: recovery?.successUrl ?? successUrl.toString(),
        cancel_url: recovery?.cancelUrl ?? cancelUrl.toString(),
        metadata,
        subscription_data: { metadata },
        custom_text: {
          submit: {
            message: renewalMessage,
          },
        },
        integration_identifier: "hackerai_pricing_kqtmxvra",
      };
      // Concurrent tabs retrying the same expired session may only open one
      // replacement. Stripe refuses competing parameters under the same key.
      const create = (params: Stripe.Checkout.SessionCreateParams) =>
        recovery
          ? stripe.checkout.sessions.create(params, {
              idempotencyKey: `checkout-auth:${recovery.sessionId}:${params.consent_collection ? "consent" : "fallback"}`,
            })
          : stripe.checkout.sessions.create(params);
      try {
        // Stripe shows a promotions checkbox only where opt-in is required.
        // A recorded decline suppresses lifecycle reminders across checkouts.
        session = await create({
          ...sessionParams,
          consent_collection: { promotions: "auto" },
        });
      } catch (error) {
        // Stripe refuses the checkbox until the account accepts its
        // promotional email terms. Never let that block a purchase.
        if (!isPromotionsConsentUnavailable(error)) throw error;
        logger.warn("Checkout promotions consent unavailable", {
          event: "billing.checkout_promotions_consent_unavailable",
          request_id: requestId,
          service: "hackerai-web",
          environment: getEnvironment(),
          route: "/api/subscribe",
          checkout_attempt_id: checkoutAttemptId,
        });
        // Without the checkbox nobody could decline, so the expiry webhook
        // must not treat this session as consent to a reminder.
        session = await create({
          ...sessionParams,
          metadata: {
            ...sessionParams.metadata,
            [PROMOTIONS_CONSENT_UNAVAILABLE_KEY]: "true",
          },
        });
      }
    } else if (!recovery) {
      const previousCheckoutAttemptId = session.metadata?.checkoutAttemptId;
      session = await stripe.checkout.sessions.update(session.id, {
        metadata: {
          ...session.metadata,
          userId,
          workOSOrganizationId: organization.id,
          requestedPlan: subscriptionLevel,
          resolvedPriceLookupKey,
          checkoutQuantity: String(quantity),
          checkoutAttemptId,
          ...(checkoutSource && { checkoutSource }),
          ...(checkoutSurface && { checkoutSurface }),
          ...(checkoutReason && { checkoutReason }),
          ...(checkoutLimitType && { checkoutLimitType }),
          checkoutType: "new_subscription",
        },
      });
      logger.warn("Reused an open Stripe Checkout Session", {
        event: "billing.checkout_session_reused",
        request_id: requestId,
        service: "hackerai-web",
        environment: getEnvironment(),
        route: "/api/subscribe",
        user_id: userId,
        organization_id: organization.id,
        checkout_attempt_id: checkoutAttemptId,
        stripe_customer_id: customer.id,
        stripe_checkout_session_id: session.id,
        previous_checkout_attempt_id: previousCheckoutAttemptId,
        requested_plan: subscriptionLevel,
        quantity,
        checkout_source: checkoutSource,
        checkout_surface: checkoutSurface,
        checkout_reason: checkoutReason,
        checkout_limit_type: checkoutLimitType,
      });
    }

    // A resume may have started during Checkout creation. Resume checks open
    // Checkout sessions too. Retire this session before exposing its URL.
    let resumeConflict: boolean;
    try {
      resumeConflict =
        !newCustomer && (await hasConflictingResume(stripe, customer.id));
    } catch (error) {
      // Withhold the URL. Another tab may already have received a reused
      // session or the same idempotently created recovery replacement.
      if (!reusedCheckoutSession && !recovery) {
        try {
          await stripe.checkout.sessions.expire(session.id);
        } catch {
          logger.warn("Could not expire an unreturned Checkout Session", {
            event: "billing.checkout_session_expire_failed",
            request_id: requestId,
            route: "/api/subscribe",
            stripe_checkout_session_id: session.id,
          });
        }
      }
      throw error;
    }
    if (resumeConflict) {
      await stripe.checkout.sessions.expire(session.id);
      return json(RESUME_PURCHASE_CONFLICT, { status: 409 });
    }

    // Keep one payable personal checkout per customer. Leftover sessions could
    // each be paid, and bank verification recovery needs exactly one. Only
    // close sessions listed before this one existed, so two concurrent requests
    // never close each other's checkout. The buyer already has a working URL,
    // so a failure here is logged and Stripe still expires the session itself.
    const currentSessionId = session.id;
    const superseded = PERSONAL_PLANS.has(subscriptionLevel)
      ? openSessions
          .filter(
            (candidate) =>
              candidate.id !== currentSessionId &&
              isOwnPersonalCheckout(candidate, userId, organization.id),
          )
          .slice(0, MAX_SUPERSEDED_CHECKOUTS)
      : [];
    if (superseded.length > 0) {
      after(async () => {
        const results = await Promise.allSettled(
          superseded.map(({ id }) => stripe.checkout.sessions.expire(id)),
        );
        const failed = results.filter(
          ({ status }) => status === "rejected",
        ).length;
        if (failed > 0)
          logger.warn("Could not expire superseded Checkout Sessions", {
            event: "billing.checkout_superseded_expire_failed",
            request_id: requestId,
            route: "/api/subscribe",
            stripe_checkout_session_id: currentSessionId,
            superseded_count: superseded.length,
            failed_count: failed,
          });
      });
    }

    if (
      !reusedCheckoutSession &&
      referralConfig.enabled &&
      canRecordReferralCheckoutSession
    ) {
      try {
        const referralSession = await getConvexClient().mutation(
          api.referrals.recordReferralCheckoutSession,
          {
            serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
            referredUserId: userId,
            stripeCustomerId: customer.id,
            stripeCheckoutSessionId: session.id,
            requestedPlan: subscriptionLevel,
          },
        );

        if (referralSession?.recorded) {
          const referrerSubscriptionTier = (
            referralSession as { referrerSubscriptionTier?: string }
          ).referrerSubscriptionTier;

          phLogger.event("referral_stripe_checkout_session_created", {
            userId,
            referrer_user_id: referralSession.referrerUserId,
            referrer_subscription_tier: referrerSubscriptionTier,
            referral_code: referralSession.referralCode,
            checkout_attempt_id: checkoutAttemptId,
            stripe_customer_id: customer.id,
            stripe_checkout_session_id: session.id,
            requested_plan: subscriptionLevel,
          });
        }
      } catch (error) {
        phLogger.warn("referral_checkout_session_record_failed", {
          userId,
          stripe_customer_id: customer.id,
          stripe_checkout_session_id: session.id,
          requested_plan: subscriptionLevel,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (
      freeQuotaSubject &&
      subscription === "free" &&
      partnerTrackingAllowed(req)
    ) {
      const checkoutStartedAt = Date.now();
      after(async () => {
        try {
          const client = getConvexClient();
          await client.mutation(api.influencerAnalytics.recordCheckout, {
            serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
            identity: freeQuotaSubject,
            attemptId: session.id,
            timestamp: checkoutStartedAt,
            plan: resolvedPriceLookupKey,
            interval: selectedPrice.recurring?.interval ?? "unknown",
          });
          await flushInfluencerAnalytics(client);
        } catch {
          console.warn("Influencer checkout analytics unavailable");
        }
      });
    }

    phLogger.event(
      PAID_FUNNEL_EVENTS.checkoutStarted,
      paidFunnelProperties({
        userId,
        eventUuid: checkoutStartedEventUuid(checkoutAttemptId),
        org_id: organization.id,
        checkout_attempt_id: checkoutAttemptId,
        checkout_type: "new_subscription",
        from_tier: fromTier,
        to_tier: planLookupKeyToTier(subscriptionLevel),
        plan: resolvedPriceLookupKey,
        requested_plan: subscriptionLevel,
        stripe_price_lookup_key: resolvedPriceLookupKey,
        billing_interval: selectedPrice.recurring?.interval,
        billing_interval_count: selectedPrice.recurring?.interval_count,
        quantity,
        surface: checkoutSurface,
        source: checkoutSource,
        reason: checkoutReason,
        limit_type: checkoutLimitType,
        checkout_amount_dollars:
          selectedPrice.unit_amount != null
            ? (selectedPrice.unit_amount * quantity) / 100
            : undefined,
        charged_amount_dollars:
          selectedPrice.unit_amount != null
            ? (selectedPrice.unit_amount * quantity) / 100
            : undefined,
        currency: selectedPrice.currency,
        stripe_customer_id: customer.id,
        stripe_checkout_session_id: session.id,
        stripe_checkout_session_reused: reusedCheckoutSession,
        stripe_price_id: selectedPrice.id,
        $session_id: posthogSessionId ?? undefined,
        $insert_id: checkoutStartedInsertId(checkoutAttemptId),
        $set: {
          last_checkout_started_at: new Date().toISOString(),
        },
      }),
    );
    after(() => phLogger.flush());

    return json({
      url: session.url,
      checkoutAttemptId,
    });
  } catch (error: unknown) {
    if (error instanceof ChatSDKError) {
      return json(
        {
          error: error.message,
          code: `${error.type}:${error.surface}`,
        },
        { status: error.statusCode },
      );
    }

    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    const stripeErrorCode = getErrorString(error, "code");
    const stripeRequestId = getErrorString(error, "requestId");
    logger.error(
      "Subscription checkout request failed",
      error instanceof Error ? error : undefined,
      {
        event: "billing.subscribe_request_failed",
        request_id: requestId,
        service: "hackerai-web",
        environment: getEnvironment(),
        route: "/api/subscribe",
        stripe_error_code: stripeErrorCode,
        stripe_request_id: stripeRequestId,
      },
    );

    if (stripeErrorCode === "customer_max_subscriptions") {
      return json(
        {
          error:
            "A checkout is already pending. Please resume it or contact support if the problem continues.",
        },
        { status: 409 },
      );
    }

    return json({ error: errorMessage }, { status: 500 });
  }
};

export const POST = withServiceQueryRecovery(handleSubscribe);

export const runtime = "nodejs";
