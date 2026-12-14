import "server-only";

import { api } from "@/convex/_generated/api";
import {
  EVIDENCE_HOLD_CODE,
  evidenceHoldError,
} from "@/convex/lib/evidenceHolds";
import { getConvexClient } from "@/lib/db/convex-client";
import { logger } from "@/lib/logger";

/** The 403 body for a deletion an evidence hold refuses. */
export function evidenceHoldResponse(): Response {
  const { message } = evidenceHoldError().data as { message: string };
  return new Response(
    JSON.stringify({ code: EVIDENCE_HOLD_CODE, error: message }),
    { status: 403, headers: { "Content-Type": "application/json" } },
  );
}

/**
 * A 403 when an evidence hold forbids deleting the account or its cloud
 * workspace, else null. Call before stopping runs or touching external
 * storage. Account deletion repeats the check inside Convex.
 */
export async function getEvidenceHoldRefusal(
  userId: string,
): Promise<Response | null> {
  const held = await getConvexClient().query(
    api.evidenceHolds.isHeldForBackend,
    { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, userId },
  );
  return held ? evidenceHoldResponse() : null;
}

export type EvidenceDeletionClaim = { release: () => Promise<void> };

/**
 * Recheck holds atomically and claim the account just before deleting its
 * data outside Convex, such as terminating Cloud sandboxes. Throws the
 * evidence-hold ConvexError (see isEvidenceHoldError) when held. While the
 * claim is live an operator cannot place a hold, so release it in `finally`;
 * a release that fails is logged and the claim expires on its own.
 */
export async function claimEvidenceDeletion(
  userId: string,
): Promise<EvidenceDeletionClaim> {
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;
  const claimId = await getConvexClient().mutation(
    api.evidenceHolds.claimDeletionForBackend,
    { serviceKey, userId },
  );
  return {
    release: async () => {
      try {
        await getConvexClient().mutation(
          api.evidenceHolds.releaseDeletionClaimForBackend,
          { serviceKey, userId, claimId },
        );
      } catch (error) {
        logger.warn("evidence_deletion_claim_release_failed", {
          event: "evidence_deletion_claim_release_failed",
          user_id: userId,
          error_name: error instanceof Error ? error.name : "UnknownError",
        });
      }
    },
  };
}
