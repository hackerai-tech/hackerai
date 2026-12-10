import type { DatabaseReader } from "../_generated/server";

/**
 * Evidence holds keep a banned or flagged account's records for three years,
 * the usual limitation period for claims about misuse. Scheduled cleanups skip
 * the rows of a held account. An account is held by:
 *
 * - any suspension (user_suspensions row) while it is active, and for three
 *   years after it is resolved. Suspensions are never purged, so every past
 *   ban still counts.
 * - a new-payer review that flagged it (abuse or suspicious), for three years
 *   after the review. That review is kept for as long as it holds the account.
 *
 * Only scheduled cleanups consult this. Banned accounts cannot delete their own
 * data (see bannedUserDeletionGuard.ts); deletions requested by flagged or
 * formerly banned accounts are not covered yet.
 */
export const EVIDENCE_HOLD_YEARS = 3;
// The newest records decide; a longer history is unusual.
const MAX_HOLD_SOURCES = 100;

/** Three calendar years after `from`, in UTC. */
export function evidenceHoldEndsAt(from: number): number {
  const end = new Date(from);
  end.setUTCFullYear(end.getUTCFullYear() + EVIDENCE_HOLD_YEARS);
  return end.getTime();
}

export async function isUnderEvidenceHold(
  db: DatabaseReader,
  userId: string,
  now: number,
): Promise<boolean> {
  const suspensions = await db
    .query("user_suspensions")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .order("desc")
    .take(MAX_HOLD_SOURCES);
  if (
    suspensions.some(
      (suspension) =>
        suspension.status === "active" ||
        evidenceHoldEndsAt(suspension.resolved_at ?? suspension.updated_at) >
          now,
    )
  )
    return true;

  const reviews = await db
    .query("new_payer_reviews")
    .withIndex("by_user", (q) => q.eq("user_id", userId))
    .order("desc")
    .take(MAX_HOLD_SOURCES);
  return reviews.some(
    (review) =>
      (review.verdict === "abuse" || review.verdict === "suspicious") &&
      evidenceHoldEndsAt(review.reviewed_at) > now,
  );
}

/** Checks each account once per cleanup batch. */
export function evidenceHoldChecker(db: DatabaseReader, now: number) {
  const holds = new Map<string, Promise<boolean>>();
  return (userId: string): Promise<boolean> => {
    let held = holds.get(userId);
    if (!held) {
      held = isUnderEvidenceHold(db, userId, now);
      holds.set(userId, held);
    }
    return held;
  };
}
