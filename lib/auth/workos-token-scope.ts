import { decodeJwt } from "jose";

/** The account, session and organization AuthKit has committed in this tab. */
export type WorkOSSessionScope = {
  userId: string;
  sessionId?: string | null;
  organizationId?: string | null;
};

/**
 * Admit a token to Convex only if it is unexpired and was issued for the
 * current UI scope. Convex verifies its signature; an expired token for this
 * session is not a usable fallback.
 */
export function tokenMatchesWorkOSSession(
  token: string,
  scope: WorkOSSessionScope,
): boolean {
  try {
    const claims = decodeJwt(token);
    return (
      typeof claims.exp === "number" &&
      Number.isFinite(claims.exp) &&
      claims.exp > Date.now() / 1000 &&
      claims.sub === scope.userId &&
      (!scope.sessionId || claims.sid === scope.sessionId) &&
      (claims.org_id ?? null) === (scope.organizationId ?? null)
    );
  } catch {
    return false;
  }
}
