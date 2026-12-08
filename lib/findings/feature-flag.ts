import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";

const FLAG_TIMEOUT_MS = 1_000;

/**
 * The rollout decision for a finding feature. Fail closed: an empty user id,
 * an unavailable or slow evaluation, or anything but an explicit true hides
 * the feature. Assignment reads never emit exposure events; each feature
 * captures exposure only where its controls are actually shown.
 */
export async function isFindingFeatureEnabled(
  flagKey: string,
  userId: string,
): Promise<boolean> {
  // An empty id would evaluate the flag for a shared anonymous identity.
  if (typeof userId !== "string" || !userId.trim()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        getPostHogBooleanFlagDecisionForUser(flagKey, userId, undefined, {
          sendFeatureFlagEvents: false,
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), FLAG_TIMEOUT_MS);
        }),
      ])) === true
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
