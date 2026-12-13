import type { IncludedUsageDebit } from "@/types";

/**
 * Total settled points can span renewals, but only the newest cycle can
 * still receive a refund. Keep its share separate from the total cost.
 */
export function mergeIncludedDebits(
  held: IncludedUsageDebit | undefined,
  next: IncludedUsageDebit | undefined,
): IncludedUsageDebit | undefined {
  if (!next) return held;
  if (held?.cycleId !== next.cycleId) return next;
  return {
    cycleId: next.cycleId,
    remainingPoints: held.remainingPoints + next.remainingPoints,
  };
}
