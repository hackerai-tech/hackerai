import { isFindingFeatureEnabled } from "./feature-flag";

export const FINDING_PROJECT_OCCURRENCES_FLAG =
  "finding_project_occurrences_v1";

/**
 * Fail closed: an unavailable or slow evaluation keeps finding comparison and
 * report access inside the current chat. Evaluated once per run, so one run
 * never compares against the project and then writes for the chat alone.
 */
export async function isFindingProjectOccurrencesEnabled(
  userId: string,
): Promise<boolean> {
  return isFindingFeatureEnabled(FINDING_PROJECT_OCCURRENCES_FLAG, userId);
}
