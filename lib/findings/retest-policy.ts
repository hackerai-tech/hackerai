import { isFindingFeatureEnabled } from "./feature-flag";

/**
 * Agent finding retests temporarily reuse the dormant rollout key created for
 * the superseded HTTP replay experiment. Only the key is legacy; the gated
 * behavior is the generic Agent retest history and tools.
 */
export const FINDING_RETESTS_FLAG = "http_finding_retests_v1";

/**
 * Fail closed: an unavailable or slow evaluation hides retest history and the
 * Agent retest tools.
 */
export async function isFindingRetestsEnabled(
  userId: string,
): Promise<boolean> {
  return isFindingFeatureEnabled(FINDING_RETESTS_FLAG, userId);
}
