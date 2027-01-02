import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { createAgentSteerInbox, type AgentSteer } from "@/lib/chat/agent-steer";
import { isMissingConvexFunctionError } from "@/lib/utils/convex-errors";

// A slow read delays the next model step; an unread steer is queued later.
const CLAIM_TIMEOUT_MS = 2_000;

/**
 * Follow-ups sent to a run that no saved response shows yet, whether or not
 * the Agent has read them. Claims none. Throws when they cannot be read.
 */
export const readOpenRunSteers = async (run: {
  userId: string;
  chatId: string;
  runId: string;
}): Promise<AgentSteer[]> =>
  (
    await getConvexClient(AbortSignal.timeout(CLAIM_TIMEOUT_MS)).query(
      api.agentSteers.peekPendingForBackend,
      { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, ...run },
    )
  ).steers;

export type RunUserWords = {
  words: Array<{
    text: string;
    createdAt: number;
    editedAt?: number;
    /** The user took it back before the run read it. */
    withdrawn?: boolean;
  }>;
  complete: boolean;
};

/**
 * What the user has told a run so far, in order, including replies to its
 * questions and browser notes. Throws when it cannot be read, also from a
 * backend without this function.
 */
export const readRunUserWords = (run: {
  userId: string;
  chatId: string;
  runId: string;
}): Promise<RunUserWords> =>
  getConvexClient(AbortSignal.timeout(CLAIM_TIMEOUT_MS)).query(
    api.agentSteers.listRunUserWordsForBackend,
    { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, ...run },
  );

/** The parent Agent run's inbox for follow-ups sent while it works. */
export function createRunSteerInbox({
  userId,
  chatId,
  runId,
  onError,
  onClaimed,
  onClaimSuccess,
}: {
  userId: string;
  chatId: string;
  runId: string;
  onError?: (error: unknown) => void;
  onClaimed?: (steers: AgentSteer[]) => void;
  onClaimSuccess?: () => void;
}) {
  let useClaimFallback = false;

  return createAgentSteerInbox({
    claim: async () => {
      const payload = {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId,
        chatId,
        runId,
      };
      const client = getConvexClient(AbortSignal.timeout(CLAIM_TIMEOUT_MS));

      if (!useClaimFallback) {
        try {
          const peek = await client.query(
            api.agentSteers.peekPendingForBackend,
            payload,
          );
          if (!peek.needsClaim) {
            return peek.steers;
          }
        } catch (error) {
          // Deploy-skew / rollback guard: Convex Production redacts missing
          // public function errors to `[Request ID: ...] Server Error`, so
          // fall through to `claimForBackend` on any peek error (bounded by
          // the shared 2s timeout) and stick permanently when unredacted text
          // confirms the function is absent.
          if (isMissingConvexFunctionError(error)) {
            useClaimFallback = true;
          }
        }
      }

      return client.mutation(api.agentSteers.claimForBackend, payload);
    },
    onError,
    onClaimed,
    onClaimSuccess,
  });
}
