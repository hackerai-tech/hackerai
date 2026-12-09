import { authkit } from "@workos-inc/authkit-nextjs";
import { NextRequest, NextResponse } from "next/server";
import {
  isEndedSessionRefreshError,
  isInvalidRefreshTokenError,
} from "@/lib/auth/expected-auth-errors";
import { createIntercomMessengerIdentity } from "@/lib/intercom/messenger";

const PRIVATE_NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
} as const;

export async function GET(req: NextRequest) {
  try {
    const { session } = await authkit(req);
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: PRIVATE_NO_STORE_HEADERS },
      );
    }

    const identity = await createIntercomMessengerIdentity(session.user);
    return NextResponse.json(
      { identity },
      { headers: PRIVATE_NO_STORE_HEADERS },
    );
  } catch (error) {
    if (
      isEndedSessionRefreshError(error) ||
      isInvalidRefreshTokenError(error)
    ) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: PRIVATE_NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      { identity: null },
      { status: 503, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }
}
