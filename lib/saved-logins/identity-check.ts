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
 * After loading a login, open its check page:
 * - a redirect off that page means the site did not accept the session;
 * - with a marker, the page must show it (an app whose session lives in
 *   IndexedDB restores without it, so it reads as logged out);
 * - without a marker, or if navigation failed, the identity is unknown.
 */
export function classifySavedLoginCheck({
  target,
  finalUrl,
  markerFound,
}: {
  target: string;
  /** Undefined when navigation failed. */
  finalUrl?: string;
  /** Undefined when the login has no identity marker. */
  markerFound?: boolean;
}): SavedLoginCheckStatus {
  if (finalUrl === undefined) return "unknown";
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
