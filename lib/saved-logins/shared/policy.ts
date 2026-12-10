import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";

export const SAVED_TEST_LOGINS_FLAG = "saved_test_logins_v1";
const FLAG_TIMEOUT_MS = 1_000;

/**
 * Fail closed: an unavailable or slow evaluation hides saved logins and
 * loads none. Assignment reads never emit exposure events; each surface
 * records its own exposure when it renders.
 */
export async function isSavedTestLoginsEnabled(
  userId: string,
): Promise<boolean> {
  if (!hasSavedLoginRuntimeIsolation() || !userId.trim()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        getPostHogBooleanFlagDecisionForUser(
          SAVED_TEST_LOGINS_FLAG,
          userId,
          undefined,
          { sendFeatureFlagEvents: false },
        ),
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
