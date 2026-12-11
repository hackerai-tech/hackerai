import { NextRequest, NextResponse } from "next/server";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import { requireTeamOrg } from "../../team-auth";
import { stringifyRedactedError } from "@/lib/utils/error-redaction";

export type TeamExtraUsageStatusResponse = {
  enabled: boolean;
  balanceDollars: number;
  autoReloadEnabled: boolean;
  monthlyCapDollars: number | null;
  monthlySpentDollars: number;
  memberDisabled: boolean;
  memberMonthlyLimitDollars: number | null;
  memberMonthlySpentDollars: number;
  isAdmin: boolean;
};

/**
 * GET /api/team/extra-usage/status
 * Returns the team pool status and the caller's own member cap/spend for the
 * Usage tab. Accessible to any active team member without exposing other
 * members' usage or identities.
 */
export const GET = async (req: NextRequest) => {
  try {
    const guard = await requireTeamOrg(req);
    if (!guard.ok) return guard.response;

    const state = await getConvexClient().query(
      api.teamExtraUsage.getTeamExtraUsageStateForBackend,
      {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        organizationId: guard.organizationId,
        userId: guard.userId,
      },
    );

    const payload: TeamExtraUsageStatusResponse = {
      enabled: state.enabled,
      balanceDollars: state.balanceDollars,
      autoReloadEnabled: state.autoReloadEnabled,
      monthlyCapDollars: state.monthlyCapDollars ?? null,
      monthlySpentDollars: state.monthlySpentDollars,
      memberDisabled: state.memberDisabled,
      memberMonthlyLimitDollars: state.memberMonthlyLimitDollars ?? null,
      memberMonthlySpentDollars: state.memberMonthlySpentDollars,
      isAdmin: guard.membership.role?.slug === "admin",
    };

    return NextResponse.json(payload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error: unknown) {
    console.error(
      "Failed to fetch team extra-usage status:",
      stringifyRedactedError(error),
    );
    return NextResponse.json(
      { error: "Unable to load team extra usage" },
      { status: 500 },
    );
  }
};
