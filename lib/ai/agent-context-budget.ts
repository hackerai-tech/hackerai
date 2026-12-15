import { MAX_OUTPUT_TOKENS } from "./output-limits";
import { getMaxTokensForSubscription } from "@/lib/token-limits";
import { isExpandedAgentContextEligible } from "@/lib/experiments/agent-model-context";
import type { ChatMode, SelectedModel, SubscriptionTier } from "@/types";

/**
 * Context policy for one top-level Agent run. Resolve it once at entry and use
 * it for history loading, message preparation, provider requests, retries and
 * compaction so those stages cannot disagree about the budget.
 *
 * - `baseline`: the subscription budget (276K paid, 256K before compaction).
 * - `expanded`: permanent explicit Pro/Max policy (route half-window).
 * - `paid_480k`: paid Auto/Fast policy (480K compaction trigger).
 */
export type AgentContextPolicy = "baseline" | "expanded" | "paid_480k";

const isPaidSubscription = (subscription: SubscriptionTier) =>
  subscription === "pro" ||
  subscription === "pro-plus" ||
  subscription === "ultra" ||
  subscription === "team";

/**
 * The single policy decision for a top-level Agent run. Subagents do not call
 * this: their records carry a routed model key rather than the parent selector.
 */
export function getAgentContextPolicy({
  subscription,
  mode,
  selectedModelOverride,
}: {
  subscription: SubscriptionTier;
  mode: ChatMode;
  selectedModelOverride: SelectedModel | undefined;
}): AgentContextPolicy {
  if (isExpandedAgentContextEligible(subscription, mode, selectedModelOverride))
    return "expanded";
  return mode === "agent" &&
    isPaidSubscription(subscription) &&
    (selectedModelOverride === undefined ||
      selectedModelOverride === "auto" ||
      selectedModelOverride === "hackerai-fast")
    ? "paid_480k"
    : "baseline";
}

// Conservative operating budget, inspired by Hermes's half-window default.
// The existing compaction reserve is applied on top of this budget. This is
// not a promise that the independent serialized-byte guard will allow it all.
export const MAX_AGENT_CONTEXT_TOKENS = Math.floor(
  (1_048_576 - MAX_OUTPUT_TOKENS) * 0.5,
);

// Paid Auto/Fast target: compaction triggers at exactly 480K after the existing 20K
// reserve. It is capped by verified route capacity minus the output reserve and
// deliberately does not use the half-window heuristic above.
export const PAID_AGENT_CONTEXT_MAX_TOKENS = 500_000;

// Verified against https://openrouter.ai/api/v1/models on 2026-10-18.
// Use the smaller advertised top_provider.context_length where it differs.
// Exact IDs deliberately fail closed for new models and custom endpoints.
const MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  // Inference.net /v1/models reports the same window on both Cyber revisions.
  "deepseek-v4.1-flash-1214-cyber": 1_040_000,
  "deepseek-v4.1-flash-1017-cyber": 1_040_000,
  "deepseek/deepseek-v4.1-flash": 1_048_576,
  "deepseek/deepseek-v4.1-flash-1017": 1_048_576,
  "deepseek/deepseek-v4.1-flash-20261017": 1_048_576,
  "deepseek/deepseek-v4.1-flash-1214": 1_048_576,
  "deepseek/deepseek-v4.1-flash-20261214": 1_048_576,
  "deepseek/deepseek-v4-flash": 1_048_575,
  "deepseek/deepseek-v4-pro-0813": 1_024_000,
  "z-ai/glm-5.3": 1_048_576,
  "z-ai/glm-5.3-flash": 1_048_576,
  "x-ai/grok-4.5": 500_000,
  "x-ai/grok-4.6": 500_000,
  "amazon/ergo-1.0": 1_048_568,
};

// App-side recovery models outside OpenRouter's `models` list. The route must
// also fit them: Max Ergo recovers on Grok 4.6, so it compacts at Grok's point.
const APP_RECOVERY_MODEL_IDS: Readonly<Record<string, readonly string[]>> = {
  "amazon/ergo-1.0": ["x-ai/grok-4.6"],
};

// Grok 4.6 doubles prompt, output, and cache-read pricing at 200K input tokens.
// Capping the context budget at 195K triggers compaction at 175.5K (10%
// reserve), leaving headroom for tool schemas and single-step growth below 200K.
export const GROK_4_6_PRICE_CLIFF_BUDGET_TOKENS = 195_000;
const MODEL_PRICE_CLIFF_BUDGET_CAPS: Readonly<Record<string, number>> = {
  "x-ai/grok-4.6": GROK_4_6_PRICE_CLIFF_BUDGET_TOKENS,
};

/** Smallest pricing-tier cap across a route, or undefined if none applies. */
export function getRoutePriceCliffBudgetCap(
  modelId: string,
  fallbackModelIds: readonly string[] = [],
): number | undefined {
  const members = [
    modelId,
    ...fallbackModelIds,
    ...(Object.hasOwn(APP_RECOVERY_MODEL_IDS, modelId)
      ? APP_RECOVERY_MODEL_IDS[modelId]
      : []),
  ];
  let cap: number | undefined;
  for (const id of members) {
    if (!Object.hasOwn(MODEL_PRICE_CLIFF_BUDGET_CAPS, id)) continue;
    const memberCap = MODEL_PRICE_CLIFF_BUDGET_CAPS[id];
    cap = cap === undefined ? memberCap : Math.min(cap, memberCap);
  }
  return cap;
}

/** Smallest verified capacity across a route, or undefined if any is unknown. */
function getVerifiedRouteCapacity(
  modelId: string,
  fallbackModelIds: readonly string[],
): number | undefined {
  const capacities = [
    modelId,
    ...fallbackModelIds,
    ...(Object.hasOwn(APP_RECOVERY_MODEL_IDS, modelId)
      ? APP_RECOVERY_MODEL_IDS[modelId]
      : []),
  ].map((id) =>
    Object.hasOwn(MODEL_CONTEXT_WINDOWS, id)
      ? MODEL_CONTEXT_WINDOWS[id]
      : undefined,
  );
  if (!capacities.every((capacity) => capacity !== undefined)) return undefined;
  return Math.min(...capacities);
}

/** Verified window minus the output reserve, or undefined if unverified. */
export function getVerifiedModelInputCapacity(
  modelId: string,
): number | undefined {
  const capacity = getVerifiedRouteCapacity(modelId, []);
  return capacity === undefined ? undefined : capacity - MAX_OUTPUT_TOKENS;
}

const appliesToRun = (
  policy: AgentContextPolicy,
  mode: ChatMode | undefined,
  subscription: SubscriptionTier | undefined,
): boolean =>
  mode === "agent" &&
  (policy === "expanded" ||
    (policy === "paid_480k" &&
      subscription !== undefined &&
      subscription !== "free"));

export function getAgentContextBudget({
  policy,
  enabled,
  mode,
  subscription,
  modelId,
  fallbackModelIds = [],
}: {
  policy?: AgentContextPolicy;
  /** Shorthand for the `expanded` policy, retained for existing callers. */
  enabled?: boolean;
  mode?: ChatMode;
  subscription?: SubscriptionTier;
  modelId: string;
  fallbackModelIds?: readonly string[];
}): number {
  const baseline = getMaxTokensForSubscription(subscription, { mode });
  const priceCliffCap = getRoutePriceCliffBudgetCap(modelId, fallbackModelIds);
  const applyPriceCliffCap = (budget: number) =>
    priceCliffCap !== undefined ? Math.min(budget, priceCliffCap) : budget;
  const resolved = policy ?? (enabled ? "expanded" : "baseline");
  if (!appliesToRun(resolved, mode, subscription)) {
    return applyPriceCliffCap(baseline);
  }
  // OpenRouter may transparently serve any route member. Budget for the
  // smallest member before sending, rather than learning about it on overflow.
  const capacity = getVerifiedRouteCapacity(modelId, fallbackModelIds);
  if (capacity === undefined) return applyPriceCliffCap(baseline);
  const usable = capacity - MAX_OUTPUT_TOKENS;
  const computed =
    resolved === "paid_480k"
      ? Math.min(PAID_AGENT_CONTEXT_MAX_TOKENS, usable)
      : Math.min(MAX_AGENT_CONTEXT_TOKENS, Math.floor(usable * 0.5));
  return applyPriceCliffCap(computed);
}

/** Load enough history before routing; prepareStep enforces the actual model. */
export function getAgentHistoryBudget(
  subscription: SubscriptionTier,
  mode: ChatMode | undefined,
  policy: AgentContextPolicy = "baseline",
): number {
  if (!appliesToRun(policy, mode, subscription))
    return getMaxTokensForSubscription(subscription, { mode });
  return policy === "paid_480k"
    ? PAID_AGENT_CONTEXT_MAX_TOKENS
    : MAX_AGENT_CONTEXT_TOKENS;
}
