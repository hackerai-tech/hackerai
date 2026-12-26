import { decodeJwt } from "jose";

/** The account, session and organization AuthKit has committed in this tab. */
export type WorkOSSessionScope = {
  userId: string;
  sessionId?: string | null;
  organizationId?: string | null;
};

// For 30s WorkOS answers a repeated refresh with the token it already issued:
// https://workos.com/docs/authkit/session-resilience
const REQUESTED_TOKEN_MARGIN_MS = 30_000;

/**
 * Admit a token to Convex only if it is unexpired and was issued for the
 * current UI scope. Convex verifies its signature; an expired token for this
 * session is not a usable fallback.
 *
 * On a clock that is minutes fast, every token looks expired when it arrives.
 * With `requestedAfter`, a local time before the request that just returned
 * this token, one that looks expired is admitted while less time than its own
 * lifetime has passed since then.
 */
export function tokenMatchesWorkOSSession(
  token: string,
  scope: WorkOSSessionScope,
  requestedAfter?: number,
): boolean {
  try {
    const claims = decodeJwt(token);
    if (
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.sub !== scope.userId ||
      (scope.sessionId && claims.sid !== scope.sessionId) ||
      (claims.org_id ?? null) !== (scope.organizationId ?? null)
    ) {
      return false;
    }
    const now = Date.now();
    if (claims.exp > now / 1000) return true;
    if (requestedAfter === undefined || typeof claims.iat !== "number") {
      return false;
    }
    const lifetimeMs = (claims.exp - claims.iat) * 1000;
    const elapsedMs = now - requestedAfter;
    return elapsedMs >= 0 && elapsedMs < lifetimeMs - REQUESTED_TOKEN_MARGIN_MS;
  } catch {
    return false;
  }
}
