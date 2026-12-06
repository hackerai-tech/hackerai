export const REPORT_FINDING_LIMIT = 12;
export const REPORT_HISTORY_LIMIT = 20;

/** A repeat is an entry in the previous completed snapshot of this schedule. */
export function groupReportEntries<Id extends string>(
  ids: readonly Id[],
  previous: readonly { findingId: Id }[],
) {
  const seen = new Set(previous.map(({ findingId }) => findingId));
  return [...new Set(ids)].map((findingId) => ({
    findingId,
    repeated: seen.has(findingId),
  }));
}
