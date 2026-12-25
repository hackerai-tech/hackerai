export type SavedLoginCheckStatus = "verified" | "logged_out" | "unknown";

/** Shared by every message about a saved login that is or may be signed out. */
export const SIGNED_OUT_PAGE_RULE =
  "Never report the signed-out page, or being asked to sign in, as a finding.";

/** The check page: the check path (default "/") on the first origin. */
export function savedLoginCheckUrl(
  origins: string[],
  checkPath: string | undefined,
): string {
  return new URL(checkPath ?? "/", origins[0]).href;
}

const pagePath = (url: URL) => url.pathname.replace(/\/+$/, "") || "/";

/**
 * HTTP status codes on a check page that indicate rate limiting, temporary
 * server overload, or a WAF/access block page rather than an expired login.
 */
export function isAmbiguousCheckHttpStatus(
  status: number | null | undefined,
): boolean {
  return (
    typeof status === "number" &&
    (status === 403 || status === 429 || (status >= 500 && status <= 599))
  );
}

/**
 * After loading a login, open its check page:
 * - a 403, 429 or 5xx response is inconclusive (WAF block, rate limit or
 *   temporary overload), never logged out;
 * - a redirect off that page means the site did not accept the session;
 * - with a marker, the page must show it (an app whose session lives in
 *   IndexedDB restores without it, so it reads as logged out);
 * - without a marker, or if navigation failed, the identity is unknown.
 */
export function classifySavedLoginCheck({
  target,
  finalUrl,
  markerFound,
  httpStatus,
}: {
  target: string;
  /** Undefined when navigation failed. */
  finalUrl?: string;
  /** Undefined when the login has no identity marker. */
  markerFound?: boolean;
  /** HTTP status of the check page, when readable. */
  httpStatus?: number | null;
}): SavedLoginCheckStatus {
  if (finalUrl === undefined) return "unknown";
  if (isAmbiguousCheckHttpStatus(httpStatus)) return "unknown";
  let landed: URL;
  try {
    landed = new URL(finalUrl);
  } catch {
    return "unknown";
  }
  const wanted = new URL(target);
  if (landed.origin !== wanted.origin || pagePath(landed) !== pagePath(wanted))
    return "logged_out";
  if (markerFound === undefined) return "unknown";
  return markerFound ? "verified" : "logged_out";
}
