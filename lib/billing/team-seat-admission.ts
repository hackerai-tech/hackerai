import { workos } from "@/app/api/workos";
import { ChatSDKError } from "@/lib/errors";
import { nextTeamSeat, takeTeamSeats } from "@/lib/rate-limit";

/**
 * Before a Team member's first request, give them the best vacant seat and its
 * included usage. Membership is checked live, because a removed member's
 * session keeps naming the Team for a few minutes and must not take a seat.
 */
export async function ensureTeamSeat(
  userId: string,
  organizationId: string,
): Promise<void> {
  if (!(await nextTeamSeat(userId, organizationId))) return;

  const memberships = await workos.userManagement.listOrganizationMemberships({
    userId,
    organizationId,
    statuses: ["active"],
  });
  if (memberships.data.length === 0) {
    throw new ChatSDKError(
      "forbidden:chat",
      "You're no longer a member of this team. Refresh the page to continue.",
    );
  }
  await takeTeamSeats(organizationId, [userId]);
}
