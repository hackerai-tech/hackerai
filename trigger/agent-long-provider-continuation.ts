/**
 * Trigger Sessions replaces a session's dead run by re-triggering its saved
 * base payload with `continuation: true`, the session's `sessionId`, the dead
 * run's `previousRunId`, and `messages`, `message` and `trigger` set to
 * undefined (Trigger v4.9.10 `ensureRunForSession`). JSON drops those keys, so
 * the replacement carries no input and owns no work: agent-long keeps no
 * Trigger session state to resume. App flags never select this path.
 */
export function isInputlessProviderContinuation(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const p = payload as Record<string, unknown>;
  return (
    p.continuation === true &&
    typeof p.sessionId === "string" &&
    p.sessionId.length > 0 &&
    typeof p.previousRunId === "string" &&
    /^run_[a-z0-9]{20,40}$/.test(p.previousRunId) &&
    p.messages === undefined &&
    p.message === undefined &&
    p.trigger === undefined
  );
}
