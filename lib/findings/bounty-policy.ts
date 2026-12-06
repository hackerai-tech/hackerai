import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";

export const FINDING_BOUNTY_REPORT_FLAG = "finding_bounty_report_v1";
const FLAG_TIMEOUT_MS = 1_000;

/**
 * Fail closed: an unavailable or slow evaluation hides the bug bounty report
 * and its Agent tool. Assignment reads never emit exposure events; exposure
 * is captured only when the export menu item is actually shown.
 */
export async function isFindingBountyReportEnabled(
  userId: string,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        getPostHogBooleanFlagDecisionForUser(
          FINDING_BOUNTY_REPORT_FLAG,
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
