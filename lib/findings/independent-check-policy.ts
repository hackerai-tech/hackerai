import { FINDING_INDEPENDENT_CHECK_FLAG } from "@/lib/ai/subagents/finding-validation-gate";
import { isFindingFeatureEnabled } from "./feature-flag";

export { FINDING_INDEPENDENT_CHECK_FLAG };

/** Fail closed: an unavailable or slow evaluation starts no check. */
export async function isFindingIndependentCheckEnabled(
  userId: string,
): Promise<boolean> {
  return isFindingFeatureEnabled(FINDING_INDEPENDENT_CHECK_FLAG, userId);
}
