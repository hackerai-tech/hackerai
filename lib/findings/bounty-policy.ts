import { isFindingFeatureEnabled } from "./feature-flag";

export const FINDING_BOUNTY_REPORT_FLAG = "finding_bounty_report_v1";

/**
 * Fail closed: an unavailable or slow evaluation hides the bug bounty report
 * and its Agent tool. Exposure is captured only when the export menu item is
 * actually shown.
 */
export async function isFindingBountyReportEnabled(
  userId: string,
): Promise<boolean> {
  return isFindingFeatureEnabled(FINDING_BOUNTY_REPORT_FLAG, userId);
}
