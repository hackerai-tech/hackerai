"use client";

import { useQuery } from "convex/react";
import useSWR from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { RefreshCw } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import type { TeamExtraUsageStatusResponse } from "@/app/api/team/extra-usage/status/route";
import type { SubscriptionTier } from "@/types";

interface OnDemandUsageCardProps {
  subscription: SubscriptionTier;
}

const TEAM_EXTRA_USAGE_REFRESH_MS = 60_000;

const fetchTeamExtraUsageStatus =
  async (): Promise<TeamExtraUsageStatusResponse> => {
    const response = await fetch("/api/team/extra-usage/status", {
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error("Unable to load team extra usage");
    }
    return (await response.json()) as TeamExtraUsageStatusResponse;
  };

const OnDemandUsageCard = ({ subscription }: OnDemandUsageCardProps) => {
  const { user, loading: authLoading } = useAuth();
  const isTeam = subscription === "team";

  const extraUsageSettings = useQuery(
    api.extraUsage.getExtraUsageSettings,
    isTeam ? "skip" : {},
  );
  const userCustomization = useQuery(
    api.userCustomization.getUserCustomization,
    isTeam ? "skip" : {},
  );

  const {
    data: teamStatus,
    error: teamStatusError,
    isLoading: isFetchingTeamStatus,
  } = useSWR(
    isTeam && user && !authLoading
      ? (["team-extra-usage-status", user.id, subscription] as const)
      : null,
    fetchTeamExtraUsageStatus,
    {
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
      refreshInterval: TEAM_EXTRA_USAGE_REFRESH_MS,
      onError: (error: unknown) => {
        console.error("Failed to fetch team extra usage status:", error);
      },
    },
  );

  const handleOpenExtraUsage = () => {
    openSettingsDialog("Extra Usage");
  };

  if (isTeam) {
    // SWR also reports a retry after a failed first load as loading. Keep the
    // error on screen until a request succeeds.
    const isTeamLoading =
      authLoading || (isFetchingTeamStatus && !teamStatusError);
    const hasMemberCap = teamStatus?.memberMonthlyLimitDollars != null;
    const primarySpentDollars = hasMemberCap
      ? teamStatus.memberMonthlySpentDollars
      : (teamStatus?.monthlySpentDollars ?? 0);
    const primaryLimitDollars = hasMemberCap
      ? teamStatus.memberMonthlyLimitDollars
      : (teamStatus?.monthlyCapDollars ?? null);

    return (
      <div className="rounded-lg border bg-card p-4 space-y-3">
        <p className="text-xs text-muted-foreground">On-Demand Usage (Team)</p>
        {teamStatus ? (
          teamStatus.enabled ? (
            teamStatus.memberDisabled ? (
              <>
                <div className="flex items-baseline gap-1.5">
                  <span className="text-2xl font-semibold tabular-nums text-muted-foreground">
                    Paused
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Your team admin has paused your access to team extra usage.
                </p>
                <div className="text-xs text-muted-foreground">
                  Team pool: ${teamStatus.balanceDollars.toFixed(2)} balance
                </div>
              </>
            ) : (
              <>
                <div className="flex items-baseline gap-1.5">
                  <span className="text-2xl font-semibold tabular-nums">
                    ${primarySpentDollars.toFixed(2)}
                  </span>
                  {primaryLimitDollars != null ? (
                    <span className="text-sm text-muted-foreground">
                      / ${primaryLimitDollars.toFixed(2)}
                    </span>
                  ) : (
                    <span className="text-sm text-muted-foreground">
                      / No limit
                    </span>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {hasMemberCap
                    ? "Your monthly share of team extra usage."
                    : "Shared team extra usage beyond plan limits."}
                </p>
                <div className="text-xs text-muted-foreground">
                  {hasMemberCap ? "Team pool: " : ""}$
                  {teamStatus.balanceDollars.toFixed(2)} balance
                  {teamStatus.autoReloadEnabled && (
                    <span> · Auto-reload on</span>
                  )}
                </div>
              </>
            )
          ) : (
            <>
              <div className="flex items-baseline gap-1.5">
                <span className="text-2xl font-semibold tabular-nums text-muted-foreground">
                  Off
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Pay for extra usage beyond your team plan limits.
              </p>
              {teamStatus.isAdmin ? (
                <div className="flex items-center gap-3">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleOpenExtraUsage}
                    className="h-7 text-xs"
                    aria-label="Set up team extra usage"
                  >
                    Set Limit
                  </Button>
                  <span className="text-xs text-muted-foreground">Off</span>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Managed by your team admin.
                </p>
              )}
            </>
          )
        ) : isTeamLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-3">
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            <span>Loading...</span>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground py-3">
            Unable to load team extra usage.
          </p>
        )}
      </div>
    );
  }

  const extraUsageEnabled = userCustomization?.extra_usage_enabled ?? false;
  const monthlyCapDollars = extraUsageSettings?.monthlyCapDollars;
  const monthlySpentDollars = extraUsageSettings?.monthlySpentDollars ?? 0;
  const balanceDollars = extraUsageSettings?.balanceDollars ?? 0;

  return (
    <div className="rounded-lg border bg-card p-4 space-y-3">
      <p className="text-xs text-muted-foreground">On-Demand Usage</p>
      {extraUsageEnabled ? (
        <>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-semibold tabular-nums">
              ${monthlySpentDollars.toFixed(2)}
            </span>
            {monthlyCapDollars != null ? (
              <span className="text-sm text-muted-foreground">
                / ${monthlyCapDollars.toFixed(2)}
              </span>
            ) : (
              <span className="text-sm text-muted-foreground">/ No limit</span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Pay for extra usage beyond your plan limits.
          </p>
          <div className="text-xs text-muted-foreground">
            ${balanceDollars.toFixed(2)} balance
            {extraUsageSettings?.autoReloadEnabled && (
              <span> · Auto-reload on</span>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-semibold tabular-nums text-muted-foreground">
              Off
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Pay for extra usage beyond your plan limits.
          </p>
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={handleOpenExtraUsage}
              className="h-7 text-xs"
              aria-label="Set up extra usage"
            >
              Set Limit
            </Button>
            <span className="text-xs text-muted-foreground">Off</span>
          </div>
        </>
      )}
    </div>
  );
};

export { OnDemandUsageCard };
