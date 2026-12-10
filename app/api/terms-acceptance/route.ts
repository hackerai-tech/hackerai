import type { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { CURRENT_TERMS_VERSION } from "@/lib/legal/terms-acceptance";
import {
  getPendingTermsAcceptanceForUser,
  getTermsRequirementForUser,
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

/** `503 { requirement: null }` means unknown; clients must not treat it as accepted. */
export async function GET(req: NextRequest) {
  try {
    const { userId, accountCreatedAt } = await getUserIDAndPro(req);
    const requirement = await getTermsRequirementForUser({
      userId,
      accountCreatedAt,
      signal: req.signal,
    });
    return Response.json(
      { requirement, termsVersion: CURRENT_TERMS_VERSION },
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
    if (input.termsVersion !== CURRENT_TERMS_VERSION) {
      // The page showed an older version; the client reloads the current one.
      return Response.json(
        { code: "stale_terms_version", termsVersion: CURRENT_TERMS_VERSION },
        { status: 409, headers: NO_STORE },
      );
    }
    const requirement = await getPendingTermsAcceptanceForUser({
      userId,
      accountCreatedAt,
    });
    if (requirement === "none") {
      return Response.json({ requirement }, { headers: NO_STORE });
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
    return Response.json({ requirement: "none" }, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error, "record_failed");
  }
}
