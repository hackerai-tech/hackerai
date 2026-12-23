import type { NextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import PostHogClient from "@/app/posthog";
import { getPostHogFlagWithoutExposure } from "@/lib/posthog/flag-assignment";
import {
  ANALYTICS_CONSENT_COOKIE_NAME,
  countryCodeFromHeaders,
  getAnalyticsConsentDecision,
} from "@/lib/privacy/analytics-consent";

const assignment = (enabled: boolean) =>
  Response.json(
    { enabled },
    { headers: { "Cache-Control": "private, no-store" } },
  );

// The client SDK runs with flag evaluation disabled. Evaluate for the session
// owner here, and only count exposure when the enabled UI is actually mounted.
export async function GET(request: NextRequest) {
  try {
    // Feature assignment is optional analytics processing. Keep it disabled
    // until the same consent policy used by the other server experiments has
    // resolved, including the production fail-closed country fallback.
    const consent = getAnalyticsConsentDecision({
      cookieValue: request.cookies.get(ANALYTICS_CONSENT_COOKIE_NAME)?.value,
      countryCode: countryCodeFromHeaders(request.headers),
      failClosed: process.env.NODE_ENV === "production",
    });
    if (!consent.analyticsAllowed) return assignment(false);
    const userId = await getUserID(request);
    const client = PostHogClient();
    if (!client) return assignment(false);
    return assignment(
      (await getPostHogFlagWithoutExposure(
        client,
        "desktop-workflow-shortcuts-v1",
        userId,
      )) === true,
    );
  } catch {
    return assignment(false);
  }
}
