/**
 * Origin navigation lock for isolated saved-login browser sessions.
 * Protected sessions may only navigate to the login's origins plus any
 * user-declared scope origins. All non-http(s) schemes and cross-origin URLs
 * are refused fail-closed.
 */

const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/;

export class ProtectedNavigationBlockedError extends Error {
  readonly blockedOrigin: string | null;

  constructor(blockedOrigin: string | null) {
    super(
      blockedOrigin
        ? `Navigation blocked: ${blockedOrigin} is outside the allowed origins for this protected session.`
        : "Navigation blocked: URL is outside the allowed origins for this protected session.",
    );
    this.name = "ProtectedNavigationBlockedError";
    this.blockedOrigin = blockedOrigin;
  }
}

/** Normalizes an http(s) URL or origin to lowercase scheme://host[:port], or null. */
export function normalizeAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed.origin.toLowerCase();
}

/** Deduplicated list of normalized origins from login origins and user-declared scope. */
export function buildProtectedOriginSet(
  loginOrigins: readonly string[],
  userDeclaredScope: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of [...loginOrigins, ...userDeclaredScope]) {
    const origin = normalizeAllowedOrigin(raw);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      ordered.push(origin);
    }
  }
  return ordered;
}

/** Parses an http(s) URL safely without accepting control chars or userinfo. */
export function parseProtectedHttpUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed;
}

/** Strips query and fragment, returning origin + pathname (safe for logs and transitions). */
export function stripUrlQueryAndFragment(raw: string): string | null {
  const parsed = parseProtectedHttpUrl(raw);
  if (!parsed) return null;
  return `${parsed.origin.toLowerCase()}${parsed.pathname || "/"}`;
}

/** True only when `url` is an http(s) URL whose exact origin is in `allowedOrigins`. */
export function isProtectedUrlAllowed(
  url: string,
  allowedOrigins: readonly string[],
  options: { allowAboutBlank?: boolean } = {},
): boolean {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return false;
  if (options.allowAboutBlank && trimmed.toLowerCase() === "about:blank") {
    return true;
  }
  const parsed = parseProtectedHttpUrl(trimmed);
  if (!parsed) return false;
  const origin = parsed.origin.toLowerCase();
  return allowedOrigins.some(
    (allowed) => normalizeAllowedOrigin(allowed) === origin,
  );
}

/** Validates a navigation target against `allowedOrigins`, throwing if blocked. */
export function assertProtectedNavigationAllowed(
  url: string,
  allowedOrigins: readonly string[],
): string {
  const parsed = parseProtectedHttpUrl(url);
  if (!parsed) {
    throw new ProtectedNavigationBlockedError(null);
  }
  const origin = parsed.origin.toLowerCase();
  if (
    !allowedOrigins.some(
      (allowed) => normalizeAllowedOrigin(allowed) === origin,
    )
  ) {
    throw new ProtectedNavigationBlockedError(origin);
  }
  return parsed.toString();
}
