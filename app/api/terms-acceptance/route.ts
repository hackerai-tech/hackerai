import type { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { TERMS_RELEASE } from "@/lib/legal/terms-acceptance";
import {
  getEnforcedTermsStatus,
  getTermsAcceptanceStatus,
  recordTermsAcceptance,
} from "@/lib/legal/terms-acceptance.server";

const NO_STORE = { "Cache-Control": "private, no-store" };

const errorResponse = (error: unknown, event: string) => {
  if (error instanceof ChatSDKError) {
    const response = error.toResponse();
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
  console.error(`[terms-acceptance] ${event}`, error);
  return Response.json(
    { requirement: null },
    { status: 503, headers: NO_STORE },
  );
};

/**
 * `503 { requirement: null }` means unknown and is never treated as accepted.
 * `accepted` is true only for a stored receipt of `termsVersion`. Clients
 * compare `termsVersion` with their own before acting on the result.
 */
export async function GET(req: NextRequest) {
  try {
    const { userId, accountCreatedAt } = await getUserIDAndPro(req);
    const { requirement, accepted } = await getEnforcedTermsStatus({
      userId,
      accountCreatedAt,
      signal: req.signal,
    });
    return Response.json(
      { requirement, accepted, termsVersion: TERMS_RELEASE.version },
      { headers: NO_STORE },
    );
  } catch (error) {
    return errorResponse(error, "status_unavailable");
  }
}

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    body = undefined;
  }
  const input = (body && typeof body === "object" ? body : {}) as Record<
    string,
    unknown
  >;
  try {
    const { userId, accountCreatedAt } = await getUserIDAndPro(req);
    if (input.termsVersion !== TERMS_RELEASE.version) {
      // The page showed an older version; the client reloads the current one.
      return Response.json(
        { code: "stale_terms_version", termsVersion: TERMS_RELEASE.version },
        { status: 409, headers: NO_STORE },
      );
    }
    const { requirement, accepted } = await getTermsAcceptanceStatus({
      userId,
      accountCreatedAt,
    });
    if (requirement === "none") {
      return Response.json({ requirement, accepted }, { headers: NO_STORE });
    }
    const authorizedTestingConfirmed =
      input.authorizedTestingConfirmed === true;
    if (requirement === "new_account" && !authorizedTestingConfirmed) {
      throw new ChatSDKError(
        "bad_request:api",
        "Confirm you'll only test systems you're authorized to test.",
      );
    }
    await recordTermsAcceptance({
      userId,
      kind: requirement,
      authorizedTestingConfirmed,
      surface: input.surface === "desktop" ? "desktop" : "web",
    });
    return Response.json(
      { requirement: "none", accepted: true },
      { headers: NO_STORE },
    );
  } catch (error) {
    return errorResponse(error, "record_failed");
  }
}
