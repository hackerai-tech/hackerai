import {
  canUseExtraUsage,
  normalizeMaxModelForSubscription,
  type ChatMode,
  type ExtraUsageConfig,
  type SelectedModel,
  type SubscriptionTier,
} from "@/types";

export const AGENT_RUN_SPEND_CAP_REASON = "agent_run_spend_cap" as const;
export const AGENT_RUN_SPEND_CAP_FINISH_REASON = "agent-run-spend-cap" as const;

export const AGENT_RUN_SPEND_CAP_BASES = [
  "fixed_5_dollars",
  // A run a schedule started; see SCHEDULED_RUN_CAP_DOLLARS.
  "scheduled_run",
] as const;

export type AgentRunSpendCapBasis = (typeof AGENT_RUN_SPEND_CAP_BASES)[number];

export interface AgentRunSpendCap {
  capDollars: number;
  basis: AgentRunSpendCapBasis;
}

export interface AgentRunSpendCapHit {
  runCostDollars: number;
  runCapDollars: number;
  monthlyRemainingDollars: number;
  capBasis: AgentRunSpendCapBasis;
  premiumContinuationAllowed: boolean;
}

export function isAgentRunSpendCapBasis(
  value: unknown,
): value is AgentRunSpendCapBasis {
  return (
    typeof value === "string" &&
    (AGENT_RUN_SPEND_CAP_BASES as readonly string[]).includes(value)
  );
}

export function canContinueProAgentRunWithPremium(
  extraUsageConfig: ExtraUsageConfig | undefined,
): boolean {
  return canUseExtraUsage(extraUsageConfig);
}

export function resolveAgentRunSpendCapContinuationModel(args: {
  finishReason: string | null | undefined;
  isAutoContinue: boolean | undefined;
  mode: ChatMode;
  subscription: SubscriptionTier;
  selectedModelOverride: SelectedModel | undefined;
  extraUsageConfig: ExtraUsageConfig | undefined;
  maxIncluded?: boolean;
}): SelectedModel | undefined {
  return (
    normalizeMaxModelForSubscription(
      args.selectedModelOverride,
      args.subscription,
      {
        extraUsageAvailable: canContinueProAgentRunWithPremium(
          args.extraUsageConfig,
        ),
        maxIncluded: args.maxIncluded,
      },
    ) ?? undefined
  );
}
