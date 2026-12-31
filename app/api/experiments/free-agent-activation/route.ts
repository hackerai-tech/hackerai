import type { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";

const NO_STORE = { "Cache-Control": "private, no-store" };

// Older open tabs block Ask edits on an unknown status (including a 404).
// A successful null clears the gate and stops their focus refreshes.
export async function GET(req: NextRequest) {
  try {
    await getUserIDAndPro(req);
    return Response.json({ status: null }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ChatSDKError) {
      const response = error.toResponse();
      response.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
      return response;
    }
    return Response.json({ status: null }, { status: 503, headers: NO_STORE });
  }
}
