import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { after, NextRequest } from "next/server";
import { terminateCloudSandboxesForUser } from "@/lib/ai/tools/utils/cloud-sandbox";
import {
  assertNoCloudResumeFailureHold,
  CloudWorkspaceUnavailableError,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { getActiveTriggerRunsForUser } from "@/lib/db/actions";
import { cancelSubagentsForUserDeletion } from "@/lib/db/subagents";
import { closeAndCancelAgentResources } from "@/lib/api/agent-deletion-cleanup";
import { phLogger } from "@/lib/posthog/server";
import {
  claimEvidenceDeletion,
  evidenceHoldResponse,
  getEvidenceHoldRefusal,
} from "@/lib/evidence-holds";
import { isEvidenceHoldError } from "@/convex/lib/evidenceHolds";
import { ChatSDKError } from "@/lib/errors";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";

export const maxDuration = 60;
const SANDBOX_DELETION_REASON = "terminal-sandbox-deleted";
const RECOVERY_HOLD_ERROR =
  "To protect files in a Cloud workspace that may need recovery, sandbox deletion is blocked. Please contact HackerAI Support for help.";

// `resume_failure_hold` comes from either the preflight or the cleanup claim,
// so a reason identifies the 409 source family, not the phase that produced it.
type ResetConflictReason =
  | "active_agent_runs_cap"
  | "active_subagent_runs_cap"
  | "resume_failure_hold"
  | "recovery_pending";

function conflictResponse(
  reason: ResetConflictReason,
  body: Record<string, string>,
): Response {
  // Vercel attaches console output to the routed request, so fixed fields are
  // enough to attribute a 409. Diagnostics must never change the response.
  try {
    console.info(
      JSON.stringify({
        event: "cloud_workspace_reset_conflict",
        version: 1,
        reason,
      }),
    );
  } catch {}
  return new Response(JSON.stringify(body), {
    status: 409,
    headers: { "Content-Type": "application/json" },
  });
}

export async function POST(req: NextRequest) {
  try {
    const { userId, subscription } = await getUserIDAndPro(req);

    if (!userId) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Only allow subscribed users to delete sandboxes
    if (subscription === "free") {
      return new Response(JSON.stringify({ error: "Subscription required" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }

    // A banned or held account's workspace is kept as evidence of the
    // misuse; it cannot be copied before deletion.
    await assertUserCanAccessChatHistory(userId);
    const holdRefusal = await getEvidenceHoldRefusal(userId);
    if (holdRefusal) return holdRefusal;

    // Check before stopping runs. The cleanup claim repeats this atomically.
    await assertNoCloudResumeFailureHold(userId);

    const activeAgentResources = await getActiveTriggerRunsForUser({ userId });
    if (activeAgentResources.hasMore) {
      return conflictResponse("active_agent_runs_cap", {
        error:
          "Too many active Agent runs to stop safely. Please retry deletion.",
      });
    }

    const childCancellation = await cancelSubagentsForUserDeletion(
      userId,
      SANDBOX_DELETION_REASON,
    );
    if (childCancellation.hasMore) {
      return conflictResponse("active_subagent_runs_cap", {
        error:
          "Too many active validation runs to stop safely. Please retry deletion.",
      });
    }

    await closeAndCancelAgentResources(
      [
        ...activeAgentResources.runs,
        ...childCancellation.triggerRunIds.map((triggerRunId) => ({
          chatId: "subagent",
          triggerRunId,
        })),
      ],
      SANDBOX_DELETION_REASON,
    );
    // A cleanup emits fewer events than PostHog's batch threshold. Flush on
    // success or failure without delaying the response for telemetry.
    after(() => phLogger.flush());
    // Recheck holds atomically before the workspace is destroyed; an operator
    // cannot place a hold until the claim is released.
    const deletionClaim = await claimEvidenceDeletion(userId);
    try {
      await terminateCloudSandboxesForUser(userId);
    } finally {
      await deletionClaim.release();
    }

    // Cleanup counts and provider details are operational telemetry. A 204 is
    // sufficient for the client to confirm that the requested deletion
    // completed without exposing internal sandbox topology.
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof ChatSDKError) return error.toResponse();
    // A hold placed after the early check is caught by the deletion claim.
    if (isEvidenceHoldError(error)) return evidenceHoldResponse();
    const cleanupFailure =
      CloudWorkspaceUnavailableError.getCleanupClaimFailureReason(error);
    if (
      cleanupFailure === "resume_failure_hold" ||
      cleanupFailure === "recovery_pending"
    ) {
      return conflictResponse(cleanupFailure, {
        code: "workspace_recovery_hold",
        error: RECOVERY_HOLD_ERROR,
      });
    }
    console.error("Error deleting sandboxes:", error);
    return new Response(
      JSON.stringify({ error: "Failed to delete sandboxes" }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
}
