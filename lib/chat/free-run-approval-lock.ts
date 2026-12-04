import type { AgentToolApprovalRequester } from "@/types";

/**
 * A free run gives up its concurrency lock while it waits for approval, so
 * another free run can start. An approval takes the lock back while it
 * revalidates. Any other outcome (denial, expiry, a closed session) used to
 * continue without it, and in Full access most tools then run with no further
 * approval. This wrapper takes the lock back after such an outcome before the
 * tool returns. If it cannot, the run is stopped instead of continuing
 * unlocked.
 */
export const reacquireFreeRunLockAfterDecision = (
  requester: AgentToolApprovalRequester | undefined,
  {
    lockReleased,
    reacquire,
    stopRun,
  }: {
    /** True when the run currently holds no free-run lock. */
    lockReleased: () => boolean;
    reacquire: () => Promise<void>;
    stopRun: () => void;
  },
): AgentToolApprovalRequester | undefined =>
  requester &&
  (async (request) => {
    const decision = await requester(request);
    if (decision.approved || !lockReleased()) return decision;
    try {
      await reacquire();
      return decision;
    } catch {
      stopRun();
      return {
        approved: false,
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        reason:
          "Another free Agent run started while this one waited for approval, so this run stopped.",
      };
    }
  });
