import { NextRequest, NextResponse } from "next/server";
import { workos } from "@/app/api/workos";
import { getUserID } from "@/lib/auth/get-user-id";
import { rejectUnsafeRequest } from "@/lib/security/same-origin-request";

async function listOpenSessionIds(userId: string): Promise<string[]> {
  const page = await workos.userManagement.listSessions(userId);
  const sessions = await page.autoPagination();
  return sessions
    .filter(({ status }) => status !== "expired" && status !== "revoked")
    .map(({ id }) => id);
}

export async function POST(req: NextRequest) {
  const rejection = rejectUnsafeRequest(req);
  if (rejection) return rejection;
  try {
    // Get the current user ID
    const userId = await getUserID(req);

    const sessionIds = await listOpenSessionIds(userId);
    const results = await Promise.allSettled(
      sessionIds.map((sessionId) =>
        workos.userManagement.revokeSession({ sessionId }),
      ),
    );

    // A session that ended meanwhile also rejects, so check what is left
    // instead of reading the errors.
    if (results.some((result) => result.status === "rejected")) {
      const stillOpen = new Set(await listOpenSessionIds(userId));
      const remaining = sessionIds.filter((id) => stillOpen.has(id)).length;
      if (remaining > 0) {
        console.error(
          `Failed to revoke ${remaining} of ${sessionIds.length} sessions`,
        );
        return NextResponse.json(
          { error: "Some devices are still logged in. Please try again." },
          { status: 502 },
        );
      }
    }

    return NextResponse.json({
      success: true,
      message: "All sessions revoked successfully",
      revokedSessions: sessionIds.length,
    });
  } catch (error) {
    console.error("Failed to revoke all sessions:", error);
    return NextResponse.json(
      { error: "Failed to revoke all sessions" },
      { status: 500 },
    );
  }
}
