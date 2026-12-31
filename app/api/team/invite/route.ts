import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { workos } from "../../workos";
import { stripe } from "../../stripe";
import { requireAdminOrg } from "../team-auth";
import {
  acquireTeamInvitationLock,
  TeamInvitationLockUnavailableError,
  type TeamInvitationLock,
} from "@/lib/billing/team-invitation-lock";
import { recordPendingTeamSeats } from "@/lib/billing/added-team-seats";
import { listFullTeamSeats } from "@/lib/rate-limit";
import { planLookupKeyToTier } from "@/lib/analytics/paid-funnel";
import { isBillingEntitlementSubscriptionStatus } from "@/lib/auth/billing-backed-entitlements";

const activeTeamSeats = async (
  stripeCustomerId: string,
): Promise<{
  quantity: number;
  subscriptions: Stripe.Subscription[];
} | null> => {
  let startingAfter: string | undefined;
  let quantity = 0;
  const subscriptions: Stripe.Subscription[] = [];

  do {
    const page = await stripe.subscriptions.list({
      customer: stripeCustomerId,
      status: "all",
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const subscription of page.data) {
      if (!isBillingEntitlementSubscriptionStatus(subscription.status)) {
        continue;
      }
      for (const item of subscription.items.data) {
        if (
          planLookupKeyToTier(item.price.lookup_key ?? undefined) !== "team"
        ) {
          continue;
        }
        if (
          typeof item.quantity !== "number" ||
          !Number.isSafeInteger(item.quantity) ||
          item.quantity <= 0
        ) {
          return null;
        }
        quantity += item.quantity;
        subscriptions.push(subscription);
      }
    }
    if (!page.has_more) break;
    const lastSubscriptionId = page.data.at(-1)?.id;
    if (!lastSubscriptionId || lastSubscriptionId === startingAfter) {
      throw new Error("Stripe subscription pagination did not advance");
    }
    startingAfter = lastSubscriptionId;
  } while (true);

  return subscriptions.length > 0 && Number.isSafeInteger(quantity)
    ? { quantity, subscriptions }
    : null;
};

export const POST = async (req: NextRequest) => {
  let invitationLock: TeamInvitationLock | null = null;
  try {
    const guard = await requireAdminOrg(req);
    if (!guard.ok) return guard.response;
    const { userId, organizationId } = guard;

    const body = await req.json();
    const { email } = body;

    if (!email || typeof email !== "string") {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }

    invitationLock = await acquireTeamInvitationLock(organizationId);
    if (!invitationLock) {
      return NextResponse.json(
        {
          error: "Another invitation is being processed",
          message: "Please retry after the current invitation finishes.",
        },
        { status: 409 },
      );
    }

    // Get organization to access Stripe customer ID
    const organization =
      await workos.organizations.getOrganization(organizationId);

    const teamSeats = organization.stripeCustomerId
      ? await activeTeamSeats(organization.stripeCustomerId)
      : null;
    if (teamSeats === null) {
      return NextResponse.json(
        { error: "Active Team subscription required" },
        { status: 403 },
      );
    }

    const { quantity, subscriptions } = teamSeats;

    // Count current members and pending invitations across every page only
    // after billing has established an eligible Team seat allocation.
    const [currentMembers, allInvitations] = await Promise.all([
      workos.userManagement
        .listOrganizationMemberships({
          organizationId,
        })
        .then((page) => page.autoPagination()),
      workos.userManagement
        .listInvitations({
          organizationId,
        })
        .then((page) => page.autoPagination()),
    ]);

    const pendingInvitationsCount = allInvitations.filter(
      (invitation) => invitation.state === "pending",
    ).length;

    const totalSeatsInUse = currentMembers.length + pendingInvitationsCount;

    if (totalSeatsInUse >= quantity) {
      return NextResponse.json(
        {
          error: "Seat limit reached",
          details: `You have ${currentMembers.length} members and ${pendingInvitationsCount} pending invitations (${totalSeatsInUse} total) with ${quantity} seats. Please upgrade to add more members.`,
        },
        { status: 400 },
      );
    }

    // Check if user is already a member
    try {
      const users = await workos.userManagement.listUsers({
        email,
        limit: 1,
      });

      if (users.data.length > 0) {
        const invitedUser = users.data[0];

        // Check if already a member
        const existingMembership =
          await workos.userManagement.listOrganizationMemberships({
            userId: invitedUser.id,
            organizationId,
          });

        if (existingMembership.data.length > 0) {
          return NextResponse.json(
            { error: "User is already a member of this organization" },
            { status: 400 },
          );
        }
      }
    } catch {
      console.log("User lookup failed, will send invitation anyway");
    }

    // The new member may take a seat that was only just bought. Record those
    // first, so they are not mistaken for full ones.
    const memberUserIds = currentMembers.map((member) => member.userId);
    for (const subscription of subscriptions) {
      await recordPendingTeamSeats(subscription, organizationId, memberUserIds);
    }
    await listFullTeamSeats(organizationId, memberUserIds, quantity);

    // Always send an invitation for explicit consent
    // This works for both existing and new users
    await invitationLock.assertOwned();
    await workos.userManagement.sendInvitation({
      email,
      organizationId,
      inviterUserId: userId,
      roleSlug: "member",
    });

    return NextResponse.json({
      success: true,
      message: "Invitation sent successfully",
    });
  } catch (error: unknown) {
    if (error instanceof TeamInvitationLockUnavailableError) {
      return NextResponse.json(
        { error: "Team invitation service temporarily unavailable" },
        { status: 503 },
      );
    }
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to invite team member:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  } finally {
    if (invitationLock) {
      try {
        await invitationLock.release();
      } catch (error) {
        console.error("Failed to release team invitation lock:", error);
      }
    }
  }
};

export const DELETE = async (req: NextRequest) => {
  try {
    const guard = await requireAdminOrg(req);
    if (!guard.ok) return guard.response;
    const { organizationId } = guard;

    const { searchParams } = new URL(req.url);
    const invitationId = searchParams.get("id");

    if (!invitationId) {
      return NextResponse.json(
        { error: "Invitation ID is required" },
        { status: 400 },
      );
    }

    // Get the invitation to verify it belongs to the organization
    const invitation = await workos.userManagement.getInvitation(invitationId);

    if (invitation.organizationId !== organizationId) {
      return NextResponse.json(
        { error: "Invitation not found in your organization" },
        { status: 404 },
      );
    }

    // Revoke the invitation
    await workos.userManagement.revokeInvitation(invitationId);

    return NextResponse.json({
      success: true,
      message: "Invitation revoked successfully",
    });
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to revoke invitation:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
};
