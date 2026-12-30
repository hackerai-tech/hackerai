import type { SubscriptionTier } from "@/types";

/** Schedules are available on every paid plan. */
export function canUseSchedules(subscription: SubscriptionTier): boolean {
  return subscription !== "free";
}
