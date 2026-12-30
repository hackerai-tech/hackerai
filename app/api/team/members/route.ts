import { NextRequest, NextResponse } from "next/server";
import { workos } from "../../workos";
import { stripe } from "../../stripe";
import { getTeamMemberUsage, addOrgRemovedUsage } from "@/lib/rate-limit";
import {
  acquireTeamInvitationLock,
  TeamInvitationLockUnavailableError,
} from "@/lib/billing/team-invitation-lock";
import { requireTeamOrg } from "../team-auth";

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; statusCode?: unknown };
  return candidate.status === 404 || candidate.statusCode === 404;
}

export const GET = async (req: NextRequest) => {
  try {
    const guard = await requireTeamOrg(req);
    if (!guard.ok) return guard.response;
    const { userId, organizationId, membership } = guard;
    const isAdmin = membership.role?.slug === "admin";

    // Get organization details, all members, and pending invitations in parallel.
    // Traverse every page: seat counts and the roster must cover the whole org.
    const [organization, allMembers, allInvitations] = await Promise.all([
      workos.organizations.getOrganization(organizationId),
      workos.userManagement
        .listOrganizationMemberships({
          organizationId,
          statuses: ["active"],
        })
        .then((page) => page.autoPagination()),
      workos.userManagement
        .listInvitations({
          organizationId,
        })
        .then((page) => page.autoPagination()),
    ]);

    const currentSeats = allMembers.length;

    // Fetch member user profiles and Stripe seat/billing metadata in parallel.
    const [membersWithDetails, stripeMeta] = await Promise.all([
      Promise.all(
        allMembers.map(async (member) => {
          const user = await workos.userManagement.getUser(member.userId);
          return {
            id: member.id,
            userId: member.userId,
            email: user.email,
            firstName: user.firstName || "",
            lastName: user.lastName || "",
            role: member.role?.slug || "member",
            createdAt: member.createdAt,
            isCurrentUser: member.userId === userId,
          };
        }),
      ),
      (async (): Promise<{
        totalSeats: number;
        billingPeriod: "monthly" | "yearly" | null;
      }> => {
        let totalSeats = currentSeats;
        let billingPeriod: "monthly" | "yearly" | null = null;
        if (!organization.stripeCustomerId) {
          return { totalSeats, billingPeriod };
        }
        try {
          const subscriptions = await stripe.subscriptions.list({
            customer: organization.stripeCustomerId,
            status: "active",
            limit: 1,
          });

          if (subscriptions.data.length > 0) {
            const stripeSubscription = subscriptions.data[0];
            const item = stripeSubscription.items.data[0];
            totalSeats = item?.quantity || currentSeats;

            // Stripe embeds price.recurring on subscription items; only call
            // prices.retrieve when recurring metadata is missing.
            const embeddedInterval = item?.price?.recurring?.interval;
            const interval =
              embeddedInterval ??
              (item?.price?.id
                ? (await stripe.prices.retrieve(item.price.id)).recurring
                    ?.interval
                : undefined);
            if (interval === "year") {
              billingPeriod = "yearly";
            } else if (interval === "month") {
              billingPeriod = "monthly";
            }
          }
        } catch (error) {
          console.error("Failed to fetch Stripe subscription:", error);
          // Continue with default values
        }
        return { totalSeats, billingPeriod };
      })(),
    ]);

    const { totalSeats, billingPeriod } = stripeMeta;

    // Get pending invitations (only those not yet accepted/revoked/expired)
    const invitationsWithDetails = allInvitations
      .filter((invitation) => invitation.state === "pending")
      .map((invitation) => ({
        id: invitation.id,
        email: invitation.email,
        role: "member",
        status: "pending" as const,
        invitedAt: invitation.createdAt,
        expiresAt: invitation.expiresAt,
      }));

    const pendingInvitationsCount = invitationsWithDetails.length;
    const availableSeats = Math.max(
      0,
      totalSeats - (currentSeats + pendingInvitationsCount),
    );

    return NextResponse.json({
      members: membersWithDetails,
      invitations: invitationsWithDetails,
      teamInfo: {
        teamId: organization.id,
        teamName: organization.name,
        currentSeats,
        totalSeats,
        availableSeats,
        billingPeriod,
      },
      isAdmin,
    });
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to fetch team data:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
};

export const DELETE = async (req: NextRequest) => {
  try {
    const guard = await requireTeamOrg(req);
    if (!guard.ok) return guard.response;
    const { userId, organizationId, membership: userMembership } = guard;

    const { searchParams } = new URL(req.url);
    const membershipId = searchParams.get("id");

    if (!membershipId) {
      return NextResponse.json(
        { error: "Membership ID is required" },
        { status: 400 },
      );
    }

    // Look up the membership first. Keep this catch scoped to the lookup so a
    // later WorkOS 404 cannot be mistaken for an invitation ID.
    let membershipToDelete;
    try {
      membershipToDelete =
        await workos.userManagement.getOrganizationMembership(membershipId);
    } catch (error) {
      // Only a genuine not-found response can mean the supplied ID belongs to
      // an invitation. Propagate timeouts, rate limits, and server errors so we
      // do not mask a failed membership lookup as a missing invitation.
      if (!isNotFoundError(error)) throw error;

      // Pending invitations are an admin-only resource. The dedicated invite
      // endpoint enforces the same policy; retain it here for legacy callers.
      if (userMembership.role?.slug !== "admin") {
        return NextResponse.json(
          { error: "Only admins can revoke invitations" },
          { status: 403 },
        );
      }

      let invitation;
      try {
        invitation = await workos.userManagement.getInvitation(membershipId);
      } catch (inviteError) {
        if (!isNotFoundError(inviteError)) throw inviteError;
        return NextResponse.json(
          { error: "Member or invitation not found" },
          { status: 404 },
        );
      }

      // Verify it belongs to the same organization
      if (invitation.organizationId !== organizationId) {
        return NextResponse.json(
          { error: "Invitation not found in your organization" },
          { status: 404 },
        );
      }

      // A revocation failure is not a lookup miss and must reach the outer
      // handler instead of being reported as a successfully absent invitation.
      await workos.userManagement.revokeInvitation(membershipId);

      return NextResponse.json({ success: true });
    }

    // Verify it belongs to the same organization
    if (membershipToDelete.organizationId !== organizationId) {
      return NextResponse.json(
        { error: "Member not found in your organization" },
        { status: 404 },
      );
    }

    // Check if this is the last admin; another admin may be on any page
    const allMembers = await workos.userManagement
      .listOrganizationMemberships({
        organizationId,
        statuses: ["active"],
      })
      .then((page) => page.autoPagination());

    const adminCount = allMembers.filter(
      (m) => m.role?.slug === "admin",
    ).length;

    // Allow non-admins to remove themselves (leave team)
    const isSelfRemoval = membershipToDelete.userId === userId;
    const isRemoverAdmin = userMembership.role?.slug === "admin";

    if (isSelfRemoval) {
      // If you're an admin trying to leave
      if (membershipToDelete.role?.slug === "admin" && adminCount <= 1) {
        return NextResponse.json(
          {
            error: "Cannot leave as the last admin",
            details:
              "You must have at least one admin in the organization. Please promote another member to admin before leaving.",
          },
          { status: 400 },
        );
      }
      // Non-admins can always leave
    } else {
      // Removing another member - only admins can do this
      if (!isRemoverAdmin) {
        return NextResponse.json(
          { error: "Only admins can remove other members" },
          { status: 403 },
        );
      }

      // Admins can't remove other admins if it's the last one
      if (membershipToDelete.role?.slug === "admin" && adminCount <= 1) {
        return NextResponse.json(
          {
            error: "Cannot remove the last admin",
            details:
              "You must have at least one admin in the organization. Please promote another member to admin before removing this user.",
          },
          { status: 400 },
        );
      }
    }

    // A seat change prices vacant seats from recorded usage, so it must not run
    // between the removal and the record. Removing access never waits on Redis:
    // seat changes refuse to run while the lock is unavailable.
    const teamLock = await acquireTeamInvitationLock(organizationId).catch(
      (error) => {
        if (error instanceof TeamInvitationLockUnavailableError) return;
        throw error;
      },
    );
    if (teamLock === null) {
      return NextResponse.json(
        { error: "Another team change is in progress. Please try again." },
        { status: 409 },
      );
    }
    try {
      // Snapshot consumed credits before deletion (bucket is still accessible)
      const usage = await getTeamMemberUsage(membershipToDelete.userId);

      // Delete the membership first — only record debt if deletion succeeds
      await workos.userManagement.deleteOrganizationMembership(membershipId);

      // Record removed member's consumed credits to org counter
      // so the next new member inherits the "used seat" debt
      await addOrgRemovedUsage(
        organizationId,
        membershipToDelete.userId,
        usage,
      );
    } finally {
      await teamLock?.release().catch((error) => {
        console.error("Failed to release team lock:", error);
      });
    }

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to remove team member:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
};
