import type { SubscriptionTier } from "@/types";

/** Schedules are available on every paid plan. */
export function canUseSchedules(subscription: SubscriptionTier): boolean {
  return subscription !== "free";
}

const PLAN_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * For Agent tool calls, which check the user's current plan rather than the
 * tier the run started with. A slow or failed lookup counts as unavailable,
 * so an outage returns "unavailable" instead of delaying or failing the run.
 */
export async function canAgentUseSchedules(
  currentPlan: Promise<SubscriptionTier | undefined>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tier = await Promise.race([
      currentPlan,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PLAN_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return tier !== undefined && canUseSchedules(tier);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
