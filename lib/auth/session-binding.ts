/**
 * A one-way, purpose-bound proof of one WorkOS sign-in session, so a
 * Desktop connection and a server request can be compared for "same signed-in
 * session" without storing or passing the raw session ID.
 *
 * Inputs are only ever a session ID the caller already validated: the `sid`
 * claim of the Convex-verified access token, or AuthKit's `sessionId` from the
 * sealed session cookie. Never a client-supplied value. The digest is stored
 * on server-only rows and compared on the server; it is never returned by a
 * public query or written to logs.
 *
 * Shared by Convex and Next, so it depends only on Web Crypto. Relative
 * imports only: Convex bundles this module too.
 */

// Domain separation: this digest can never equal a hash of the same session
// ID made for another purpose.
const DOMAIN = "hackerai/desktop-auto-continue/auth-session/v1\u0000";
// WorkOS session IDs are short opaque identifiers; anything larger is not one.
const MAX_SESSION_ID_LENGTH = 256;

const toHex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * The binding for a validated session ID, or undefined when there is none.
 * Undefined never matches anything, so callers fail closed.
 */
export async function authSessionBinding(
  sessionId: unknown,
): Promise<string | undefined> {
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.length > MAX_SESSION_ID_LENGTH
  )
    return undefined;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(DOMAIN + sessionId),
  );
  return toHex(digest);
}

/** Positive equality only: two absent bindings never match. */
export const sameAuthSession = (
  left: string | undefined,
  right: string | undefined,
): boolean => left !== undefined && right !== undefined && left === right;
