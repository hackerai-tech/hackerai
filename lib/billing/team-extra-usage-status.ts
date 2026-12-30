import { canUseExtraUsage } from "@/types/chat";

export const TEAM_EXTRA_USAGE_STATUS_SWR_KEY = "team-extra-usage-status";

export type TeamExtraUsageStatusResponse = {
  enabled: boolean;
  balanceDollars: number;
  autoReloadEnabled: boolean;
  monthlyCapDollars: number | null;
  monthlySpentDollars: number;
  memberDisabled: boolean;
  memberMonthlyLimitDollars: number | null;
  memberMonthlySpentDollars: number;
  monthlyRemainingDollars?: number | null;
  isAdmin: boolean;
};

export const isTeamExtraUsageStatusKey = (key: unknown): boolean =>
  Array.isArray(key) && key[0] === TEAM_EXTRA_USAGE_STATUS_SWR_KEY;

export const fetchTeamExtraUsageStatus =
  async (): Promise<TeamExtraUsageStatusResponse> => {
    const response = await fetch("/api/team/extra-usage/status", {
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error("Unable to load team extra usage");
    }
    return (await response.json()) as TeamExtraUsageStatusResponse;
  };

const getFallbackMonthlyRemainingDollars = (
  status: TeamExtraUsageStatusResponse,
): number | undefined => {
  const teamRemaining =
    status.monthlyCapDollars != null
      ? Math.max(0, status.monthlyCapDollars - status.monthlySpentDollars)
      : undefined;
  const memberRemaining =
    status.memberMonthlyLimitDollars != null
      ? Math.max(
          0,
          status.memberMonthlyLimitDollars - status.memberMonthlySpentDollars,
        )
      : undefined;

  if (teamRemaining === undefined && memberRemaining === undefined) {
    return undefined;
  }

  return Math.min(
    teamRemaining ?? Number.POSITIVE_INFINITY,
    memberRemaining ?? Number.POSITIVE_INFINITY,
  );
};

/**
 * Mirrors backend `buildExtraUsageConfig` + `canUseExtraUsage` for team users
 * so the model selector reflects whether shared team extra usage can fund Max.
 */
export const isTeamExtraUsageAvailable = (
  status: TeamExtraUsageStatusResponse | null | undefined,
): boolean => {
  if (!status || !status.enabled || status.memberDisabled) {
    return false;
  }

  const monthlyRemainingDollars =
    status.monthlyRemainingDollars !== undefined
      ? (status.monthlyRemainingDollars ?? undefined)
      : getFallbackMonthlyRemainingDollars(status);

  return canUseExtraUsage({
    enabled: true,
    balanceDollars: status.balanceDollars,
    autoReloadEnabled: status.autoReloadEnabled,
    monthlyRemainingDollars,
  });
};
