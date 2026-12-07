import { isFindingFeatureEnabled } from "./feature-flag";

export const FINDING_HUNTS_FLAG = "finding_variant_hunts_v1";

/**
 * Fail closed: an unavailable or slow evaluation hides hunt history and new
 * hunts. Exposure is captured only when the hunt controls are actually shown.
 */
export async function isFindingHuntsEnabled(userId: string): Promise<boolean> {
  return isFindingFeatureEnabled(FINDING_HUNTS_FLAG, userId);
}
