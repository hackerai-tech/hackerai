import { after, NextRequest } from "next/server";
import {
  json,
  extractErrorMessage,
  isRateLimitError,
} from "@/lib/api/response";
import {
  parseEntitlements,
  resolveSubscriptionTier,
} from "@/lib/auth/entitlements";
import {
  ENTITLEMENT_API_RECHECK_MS,
  resolveAuthorizedSubscriptionWithin,
} from "@/lib/auth/entitlement-recovery";
import { workos } from "@/app/api/workos";

// The automatic client aborts after 5 s (GlobalState's
// ENTITLEMENT_REFRESH_TIMEOUT_MS). Answer within this budget so the refreshed
// session cookie still reaches it; billing that is not verified by then is
// reported as a provisional result to recheck.
const RESPONSE_BUDGET_MS = 3_500;

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  try {
    // Get the session cookie
    const sessionCookie = req.cookies.get("wos-session")?.value;

    if (!sessionCookie) {
      return json({ error: "No session cookie found" }, { status: 401 });
    }

    // Load the original session
    const session = workos.userManagement.loadSealedSession({
      cookiePassword: process.env.WORKOS_COOKIE_PASSWORD!,
      sessionData: sessionCookie,
    });

    // First authenticate to get user and organization info
    const authResult = await session.authenticate();

    let organizationId = authResult.authenticated
      ? authResult.organizationId
      : undefined;

    if (authResult.authenticated && !organizationId) {
      const memberships =
        await workos.userManagement.listOrganizationMemberships({
          userId: authResult.user.id,
          statuses: ["active"],
        });
      const activeMemberships = await memberships.autoPagination();

      if (activeMemberships.length === 1) {
        organizationId = activeMemberships[0].organizationId;
      } else if (activeMemberships.length > 1) {
        // There is no trustworthy active organization in the session. Refuse
        // to pick an arbitrarily ordered membership and let the client retain
        // its current entitlement state until the user selects an organization.
        return json(
          {
            error: "Organization selection required",
            code: "organization_selection_required",
          },
          { status: 409 },
        );
      }
    }

    // A session-selected organization is authoritative. The single-membership
    // fallback preserves paid access for legacy unscoped sessions without
    // silently switching users who belong to multiple organizations.
    const refreshResult = organizationId
      ? await session.refresh({ organizationId })
      : await session.refresh();

    // A transient WorkOS failure (rate limit, timeout, 5xx, network) is
    // reported in the result rather than thrown. The session is still valid,
    // so answer with a retryable status instead of a Free tier.
    if (!refreshResult.authenticated && refreshResult.retryable === true) {
      const rateLimited =
        String(refreshResult.reason) === "rate_limit_exceeded";
      return json(
        {
          error: rateLimited ? "Rate limited" : "Session refresh unavailable",
          entitlements: [],
          subscription: "free",
        },
        {
          status: rateLimited ? 429 : 503,
          ...(refreshResult.retryAfter !== undefined
            ? { headers: { "Retry-After": String(refreshResult.retryAfter) } }
            : {}),
        },
      );
    }

    const { sealedSession, entitlements } = refreshResult as any;

    const allEntitlements = parseEntitlements(entitlements);
    const tokenSubscription = resolveSubscriptionTier(allEntitlements);
    // `entitlements` stays the refreshed token's claims; `subscription` is the
    // tier server authorization applies, including a billing-backed recovery
    // of a stale Free token in the refreshed session's organization.
    const resolvedOrganizationId = refreshResult.authenticated
      ? refreshResult.organizationId
      : undefined;
    const authorized = refreshResult.authenticated
      ? await resolveAuthorizedSubscriptionWithin({
          userId: refreshResult.user.id,
          organizationId: resolvedOrganizationId,
          tokenSubscription,
          maxRecordAgeMs: ENTITLEMENT_API_RECHECK_MS,
          responseBudgetMs: RESPONSE_BUDGET_MS - (Date.now() - startedAt),
          // A lookup outlasting the budget must still record its result for
          // the client's recheck; the platform may otherwise freeze it.
          keepAlive: (work) => after(work),
        })
      : { tier: tokenSubscription };

    // Name the organization the refreshed session resolved, so a client whose
    // session was unscoped can move its access token into that organization;
    // server authorization reads recovered tiers per organization.
    // `recheckAfterMs` marks a provisional Free tier: billing could not be
    // verified, so the client keeps Free access and may ask again after it.
    const response = json({
      entitlements: allEntitlements,
      subscription: authorized.tier,
      ...(resolvedOrganizationId
        ? { organizationId: resolvedOrganizationId }
        : {}),
      ...(authorized.recheckAfterMs !== undefined
        ? { recheckAfterMs: authorized.recheckAfterMs }
        : {}),
    });

    // Set the updated refresh session data in a cookie
    if (sealedSession) {
      response.cookies.set("wos-session", sealedSession, {
        httpOnly: true,
        sameSite: "lax",
        secure: true,
      });
    }

    return response;
  } catch (error) {
    // On WorkOS rate limits, return a 429 so the client knows to retry
    // rather than silently downgrading the user to free tier
    if (isRateLimitError(error)) {
      return json(
        { error: "Rate limited", entitlements: [], subscription: "free" },
        { status: 429 },
      );
    }

    const normalized = extractErrorMessage(error).toLowerCase();
    const should401 =
      normalized.includes("invalid_grant") ||
      normalized.includes("session has already ended");

    if (!should401) {
      // Keep auth errors quiet, log only unexpected cases
      console.error("Error refreshing session:", error);
    }

    return json(
      { error: should401 ? "Unauthorized" : "Failed to refresh session" },
      { status: should401 ? 401 : 500 },
    );
  }
}
