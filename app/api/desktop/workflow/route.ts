import type { NextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import PostHogClient from "@/app/posthog";
import { getPostHogFlagWithoutExposure } from "@/lib/posthog/flag-assignment";
import {
  ANALYTICS_CONSENT_COOKIE_NAME,
  countryCodeFromHeaders,
  getAnalyticsConsentDecision,
} from "@/lib/privacy/analytics-consent";

/**
 * Pages loaded before `status` existed read only `enabled`. Newer pages slow
 * their checks after "off" and keep their last value on "error":
 * - "off": PostHog answered that this user does not have the feature.
 * - "error": the session or flag lookup failed, so there is no answer.
 * - "unconfirmed": disabled, but not by an explicit answer for this user.
 */
type Status = "on" | "off" | "unconfirmed" | "error";

const assignment = (status: Status) =>
  Response.json(
    { enabled: status === "on", status },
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
    if (!consent.analyticsAllowed) return assignment("unconfirmed");
    const userId = await getUserID(request);
    const client = PostHogClient();
    if (!client) return assignment("unconfirmed");
    // posthog-node resolves `undefined` both for a failed request and for a
    // flag PostHog left out, which is how a switched-off flag arrives. Only a
    // failed request emits an error, and only that may keep the feature on.
    let failed = false;
    client.on("error", () => {
      failed = true;
    });
    const flag = await getPostHogFlagWithoutExposure(
      client,
      "desktop-workflow-shortcuts-v1",
      userId,
    );
    if (flag === undefined) return assignment(failed ? "error" : "unconfirmed");
    return assignment(flag === true ? "on" : "off");
  } catch {
    return assignment("error");
  }
}
