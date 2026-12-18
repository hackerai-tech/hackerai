import { posthogCaptureUrl } from "./posthog-capture-url";

export const CHECKOUT_RECOVERY_CLICK_EVENT = "checkout_recovery_email_clicked";
const DEDUPE_KEY = "hackerai:checkout-recovery-click:v1";

/**
 * Match the CTA link built by `checkoutRecoveryResumeUrl` on the current page.
 * Email clients may drop the hash, so only the root path and the three exact
 * UTM values count.
 */
function readCheckoutRecoveryLanding() {
  if (/bot|crawler|spider|slurp|headless|preview/i.test(navigator.userAgent))
    return null;
  const { pathname, search } = window.location;
  if (pathname !== "/") return null;
  const params = new URLSearchParams(search);
  const exactly = (key: string, value: string) => {
    const values = params.getAll(key);
    return values.length === 1 && values[0] === value;
  };
  if (
    !exactly("utm_source", "hackerai") ||
    !exactly("utm_medium", "email") ||
    (!exactly("utm_campaign", "checkout_recovery") &&
      !exactly("utm_campaign", "checkout_auth_immediate"))
  )
    return null;
  const selectedPlan = params.get("selectedPlan");
  return {
    early: exactly("utm_campaign", "checkout_auth_immediate"),
    scope:
      selectedPlan === "monthly" || selectedPlan === "yearly"
        ? "team"
        : "individual",
  };
}

/**
 * Start one best-effort request for a consented arrival from the checkout
 * recovery email, outside the SDK so a sign-in redirect cannot lose it. Call
 * only with analytics permission. Returns true once this tab has handled it.
 */
export function sendCheckoutRecoveryClick({
  token,
  apiHost,
  userId,
}: {
  token: string | undefined;
  apiHost: string;
  userId: string | undefined;
}): boolean {
  if (typeof window === "undefined") return false;
  const landing = readCheckoutRecoveryLanding();
  const url = posthogCaptureUrl(apiHost);
  if (!landing || !token || !url) return false;
  const { scope, early } = landing;
  const key = early ? DEDUPE_KEY + ":immediate" : DEDUPE_KEY;
  try {
    if (window.sessionStorage.getItem(key) === "1") return true;
    window.sessionStorage.setItem(key, "1");
  } catch {
    // The caller's ref still guards this document.
  }
  try {
    const body = JSON.stringify({
      api_key: token,
      batch: [
        {
          uuid: crypto.randomUUID(),
          event: early
            ? "checkout_auth_immediate_email_clicked"
            : CHECKOUT_RECOVERY_CLICK_EVENT,
          properties: {
            token,
            // Signed out: a one-off ID; the arrival is not linked to a person.
            distinct_id: userId ?? crypto.randomUUID(),
            recovery_plan_scope: scope,
            recovery_click_version: 1,
            $process_person_profile: false,
            $geoip_disable: true,
          },
          timestamp: new Date().toISOString(),
        },
      ],
      sent_at: new Date().toISOString(),
    });
    void Promise.resolve(
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        mode: "cors",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        redirect: "error",
        // Survives the immediate sign-in redirect; never retried.
        keepalive: true,
      }),
    ).catch(() => {});
  } catch {
    // Optional telemetry must not interrupt the page.
  }
  return true;
}
