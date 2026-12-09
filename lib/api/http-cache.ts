import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";

export const PRIVATE_REVALIDATE_CACHE_CONTROL = "private, no-cache";
export const PRIVATE_SHORT_CACHE_CONTROL = "private, max-age=300";

/**
 * Computes a deterministic weak ETag for a JSON-serializable payload.
 * Weak ETags survive transparent edge transfer compression (gzip/brotli).
 */
export function computeWeakETag(body: unknown): string {
  const serialized = JSON.stringify(body) ?? "null";
  const hash = createHash("sha256")
    .update(serialized)
    .digest("base64url")
    .slice(0, 22);
  return `W/"${hash}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
}

/**
 * Evaluates an `If-None-Match` header against a computed ETag using
 * RFC 9110 weak comparison.
 */
export function matchesIfNoneMatch(
  ifNoneMatch: string | null | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const normalizedTarget = stripWeakPrefix(etag);
  const tags = trimmed.match(/(?:W\/)?"[^"]*"/g);
  if (!tags) return false;

  return tags.some((tag) => stripWeakPrefix(tag) === normalizedTarget);
}

/**
 * Returns a user-scoped JSON response with `ETag`, `Cache-Control: private, no-cache`,
 * and `Vary: Cookie`, answering `304 Not Modified` with an empty body when
 * `If-None-Match` matches.
 *
 * SECURITY: Callers MUST complete authentication and authorization BEFORE
 * calling this helper so unauthenticated requests can never probe ETags.
 */
export function privateConditionalJsonResponse(
  req: Pick<NextRequest, "headers">,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  const etag = computeWeakETag(body);
  const headers: Record<string, string> = {
    ...extraHeaders,
    "Cache-Control": PRIVATE_REVALIDATE_CACHE_CONTROL,
    Vary: "Cookie",
    ETag: etag,
  };

  const ifNoneMatch = req.headers?.get?.("if-none-match");
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }

  return Response.json(body, { status: 200, headers });
}
