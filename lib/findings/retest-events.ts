/**
 * Client-only, in-memory signal that a finding's retest history changed in this
 * tab: a retest write tool part finished successfully. Mounted retest views for
 * that finding refresh at once instead of waiting for focus or remount.
 * Carries only the finding ID; it is never persisted or sent anywhere.
 */
type FindingRetestListener = (findingId: string) => void;

const listeners = new Set<FindingRetestListener>();

export function notifyFindingRetestChanged(findingId: string): void {
  for (const listener of [...listeners]) listener(findingId);
}

/** Returns an unsubscribe function. */
export function subscribeFindingRetestChanges(
  listener: FindingRetestListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
