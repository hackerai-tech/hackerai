import type { NextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { isSavedTestLoginsEnabled } from "@/lib/saved-logins/shared/policy";

// Feature gate only. Logins are listed, chosen and deleted through the
// user's own Convex functions (metadata only). Envelopes move only between
// the Trigger worker and Convex: no route reads, writes or downloads them.
export async function GET(req: NextRequest) {
  try {
    const userId = await getUserID(req);
    return Response.json(
      { enabled: await isSavedTestLoginsEnabled(userId) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    return Response.json(
      { enabled: false },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
}
